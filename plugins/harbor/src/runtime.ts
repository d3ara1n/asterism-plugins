import { randomBytes, randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { AgentInputMessage, AgentTurnEnded, CreateAgent, SubmitAgentInput, CancelAgent, decodeExecution } from "@asterism-app/builtin-api/contracts";
import { thinkingSchema } from "@asterism-app/sdk/contracts";
import { definePlugin, implementResource, implementCreation, implementCall, implementTool, type ResourceRef } from "@asterism-app/sdk/runtime";

import { ns, card, Environment, View, Create, Exec, output, Start, Stop, Read, Catalog } from "./contracts.ts";
import { modelName, readReport, encodeReport, type Report } from "./report.ts";
import { trace } from "./trace.ts";
import { launch } from "./bridge.ts";

function measurements() {
  return { inputId: "", reason: null as string | null, commands: 0, responses: new Map<string, number | null>(), models: new Set<string>() };
}

export default definePlugin({ namespace: ns, setup(plugin) {
  const directory = join(plugin.dir, "reports");
  mkdirSync(directory, { recursive: true });
  const history = new Map<string, Report>();
  function save(run: Report) {
    const file = join(directory, `${run.job}.json`);
    writeFileSync(`${file}.tmp`, encodeReport(run));
    renameSync(`${file}.tmp`, file);
  }
  for (const name of readdirSync(directory).filter(value => /^desktop-[a-f0-9-]+\.json$/.test(value))) {
    const run = readReport(readFileSync(join(directory, name), "utf8"));
    if (`${run.job}.json` !== name) throw new Error("Report identity mismatch");
    if (run.ended === null) { run.phase = "cancelled"; run.ended = Date.now(); save(run); }
    history.set(run.job, run);
  }
  let active: { bridge: ReturnType<typeof launch>; state: Report } | undefined;
  let target: ResourceRef | undefined;
  let stats = measurements();
  plugin.lifetime.defer(() => active?.bridge.cancel());
  const models = () => plugin.languageModels.list().filter(entry => entry.capabilities.tools)
    .map(entry => ({ model: entry.model, levels: [...entry.capabilities.thinkingLevels] }));

  async function evaluate(state: Report, route: string, trial: string, text: string, signal: AbortSignal) {
    let agent!: ResourceRef;
    const session = await plugin.sessions.create(`harbor:${trial}`, async prep => {
      const input = { selection: { agent: "general", model: route,
        thinking: thinkingSchema.nullable().parse(state.thinking) }, unattended: { resourceKind: Environment.kind } };
      const actor = await prep.prepare(CreateAgent, input);
      const resource = await prep.prepare(Create, { trial, job: state.job });
      return { title: `Harbor · ${state.task}`, initialize(workspace) {
        agent = workspace.create(actor);
        workspace.link(agent.id, workspace.create(resource).id);
        workspace.setInitialLayout({ islands: [{ objectId: agent.id }], focusedObjectId: agent.id, canvasVisible: false });
      } };
    }, { signal });
    state.session = session;
    const executor = plugin.session(session);
    const turn = stats;
    const end = Promise.withResolvers<{ reason: string; position: string | null }>();
    const subscription = plugin.ipc.events.subscribe(AgentTurnEnded, { source: { sessionId: session, resourceId: agent.id }, signal }, ({ data }) => {
      if (data.settled && data.inputId === turn.inputId) end.resolve({ reason: data.reason, position: data.position.nodeId });
    });
    try {
      await subscription.ready;
      signal.throwIfAborted();
      target = agent;
      state.phase = "running";
      save(state);
      await executor.invoke(SubmitAgentInput, agent, { submissionId: randomBytes(12).toString("base64url"),
        parts: [{ kind: "text", text }], sender: { kind: "user" }, mode: "follow" });
      const outcome = await Promise.race([end.promise, subscription.closed.then(async () => {
        if (turn.reason) return end.promise;
        await executor.invoke(CancelAgent, agent, {});
        throw new Error("Trial interrupted");
      })]);
      turn.reason = outcome.reason;
      state.phase = "verifying";
      const steps = trace(executor.snapshot().records.all({ scope: "timeline", from: turn.inputId }), agent.id, outcome.position);
      return { ...outcome, session, steps };
    } finally {
      if (target === agent) target = undefined;
      subscription.close();
    }
  }

  return {
    observers: [{ id: "harbor-input", committed({ records }) {
      if (!target) return;
      for (const record of records) {
        const ref = record.source?.resource;
        if (ref?.id !== target.id || ref.sessionId !== target.sessionId) continue;
        const input = AgentInputMessage.decode(record);
        if (input?.status === "known" && input.data.startsTurn && !stats.inputId) stats.inputId = record.id;
        const item = decodeExecution(record);
        if (item?.status !== "known") continue;
        const block = item.data.block;
        stats.models.add(modelName(block.source.model));
        if (block.completion) stats.responses.set(block.responseId, block.completion.usage?.total ?? null);
      }
    } }],
    calls: [implementCall(Catalog, async () => ({ models: models(), active: active?.state.job ?? null,
      history: [...history.values()].sort((a,b) => b.started - a.started).map(({ job, suite, model, started }) => ({ job, suite, model, started })) })),
      implementCall(Read, async job => job ? history.get(job) ?? null : active?.state ?? null),
      implementCall(Stop, async job => {
        if (active?.state.job === job) { active.state.phase = "stopping"; active.bridge.cancel(); }
        return null;
      }), implementCall(Start, async options => {
        if (active) throw new Error("A job is already active");
        const model = models().find(item => item.model === options.model);
        if (!model || (options.thinking && !model.levels.some(level => level === options.thinking))) throw new Error("Model configuration unavailable");
        if (options.suite !== "check" && Object.values(options.limits).some(n => n !== 1)) throw new Error("Use task timeouts");
        const recorded = { ...options, model: modelName(options.model) };
        const state: Report = { ...recorded, host: plugin.application.userAgent, started: Date.now(), ended: null, job: `desktop-${randomUUID()}`,
          phase: "starting", task: "", session: null, detail: "", directory: "", revision: "", manifest: {}, rows: [] };
        let started = state.started, current = "";
        save(state);
        history.set(state.job, state);
        const bridge = launch(dirname(plugin.assets.path("bridge.py")), state.job, recorded, event => {
          if (event.kind === "plan") {
            state.manifest = event.manifest; state.directory = event.directory; state.revision = event.revision;
          } else if (event.kind === "begin") {
            stats = measurements(); current = event.trial; started = Date.now();
            state.task = event.task; state.session = null; state.phase = "starting";
          } else {
            if (current !== event.trial) throw new Error("Trial identity mismatch");
            const totals = [...stats.responses.values()];
            state.rows.push({ trial: event.trial, task: event.task, path: event.path, reward: event.reward, error: event.error,
              session: state.session, reason: stats.reason, observed: [...stats.models], commands: stats.commands,
              tokens: totals.length && totals.every(n => n !== null) ? totals.reduce((sum,n) => sum+n, 0) : null,
              seconds: (Date.now() - started) / 1000 });
          }
          save(state);
        }, (trial, text, signal) => {
          if (trial !== current) throw new Error("Unexpected trial");
          return evaluate(state, options.model, trial, text, signal);
        });
        active = { bridge, state };
        void bridge.result.then(phase => { state.phase = phase; }, error => {
          state.phase = "error"; state.detail = String(error);
        }).finally(() => { state.ended = Date.now(); active = undefined; save(state); });
        return state;
      })],
    resources: [implementResource(Environment, View, {
      card, creation: implementCreation(Create, { create: data => ({ title: "Harbor · Docker", data }) }),
      project: data => data,
      inspect: async (data, object) => ({ ...data, running: active?.state.session === object.ref.sessionId && active.state.phase === "running" }),
    })],
    tools: [implementTool(Exec, { async call(data, _target, { command }, { object, signal }) {
      if (!active || active.state.job !== data.job || active.state.phase !== "running" || object.ref.sessionId !== active.state.session)
        throw new Error("Harbor environment is no longer active");
      stats.commands++;
      return { kind: "succeeded", data: output.parse(await active.bridge.exec(data.trial, command, signal)) };
    } })],
  };
} });
