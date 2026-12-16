import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import {
  Agent, AgentTurnEnded, CancelAgent, ConversationEntry, SubmitAgentInput, decodeExecution,
  type AgentTurnEndReason,
} from "@asterism-app/builtin-api/contracts";
import { definePlugin, implementCall, implementHeadlessCommand, PluginApiError, type ResourceRef } from "@asterism-app/sdk/runtime";
import {
  CompareJobs, HarborSettings, HarborTrialCommand, InspectEnvironment, ListJobs, ns, ReadJob, StartJob, StopJob, UploadJob,
} from "./contracts.ts";
import { buildAtifTrajectory } from "./atif.ts";
import { compareHarborJobs, listHarborJobs, readHarborJob } from "./jobs.ts";
import { detectHarborCli, HarborCliRunner } from "./runner.ts";
import { formatTrialFailure } from "./trial-outcome.ts";

function writeJsonAtomic(filePath: string, value: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  renameSync(tmp, filePath);
}

function defaultJobsDir(configured: string): string {
  return configured.trim() ? resolve(configured.trim()) : join(homedir(), ".harbor", "jobs");
}

export default definePlugin({
  namespace: ns,
  setup(plugin) {
    const settings = plugin.config(HarborSettings);
    const runner = new HarborCliRunner();
    plugin.lifetime.defer(() => runner.stop());

    const pythonAgentDir = dirname(plugin.assets.path("python/asterism_harbor/__init__.py"));
    const pythonRootDir = dirname(pythonAgentDir);
    const pluginPackageDir = dirname(pythonRootDir);

    return {
      headlessCommands: [
        implementHeadlessCommand(HarborTrialCommand, async (input, context) => {
          const startedAt = Date.now();
          const cwd = resolve(input.cwd);
          const extraCreations = [...new Set(input.creations.map(id => id.trim()).filter(Boolean))];

          // Reuse builtin ConversationEntry for session topology assembly without duplicating resource wiring.
          const { sessionId, agentId } = await plugin.ipc.entries.invoke(ConversationEntry, {
            selection: { agent: input.agent, model: input.model, thinking: input.thinking },
            resources: {
              directories: [cwd],
              ...(extraCreations.length ? { creations: extraCreations } : {}),
            },
          }, { signal: context.signal });

          const session = plugin.session(sessionId);
          const agentRef: ResourceRef = { sessionId, id: agentId, kind: Agent.kind };
          const initialResourceIds = new Set(session.snapshot().resources.all().map(item => item.ref.id));

          // Always run evaluation trials with interactive: false so even desktop-attached runs stay unattended.
          type Boundary = { reason: AgentTurnEndReason; position: string | null; inputId: string | null };
          let resolveEnd!: (value: Boundary) => void;
          let rejectEnd!: (error: unknown) => void;
          const end = new Promise<Boundary>((resolve, reject) => { resolveEnd = resolve; rejectEnd = reject; });
          const endedSub = plugin.ipc.events.subscribe(
            AgentTurnEnded,
            { source: { sessionId, resourceId: agentId } },
            ({ data }) => {
              if (data.settled) resolveEnd({ reason: data.reason, position: data.position.nodeId, inputId: data.inputId });
            },
          );
          const onAbort = () => { void session.invoke(CancelAgent, agentRef, {}).catch(rejectEnd); };
          let outcome: Boundary;
          try {
            await endedSub.ready;
            context.signal.throwIfAborted();
            await session.invoke(SubmitAgentInput, agentRef, {
              submissionId: randomBytes(12).toString("base64url").slice(0, 16),
              parts: [{ kind: "text", text: input.instruction }],
              mode: "follow",
              sender: { kind: "user" },
              interactive: false,
            }, { signal: context.signal });
            if (context.signal.aborted) onAbort();
            else context.signal.addEventListener("abort", onAbort, { once: true });
            const settled = await Promise.race([end, endedSub.closed]);
            if (!("inputId" in settled)) {
              throw new PluginApiError("unavailable", "Execution ended without an observable history boundary.");
            }
            outcome = settled;
          } finally {
            context.signal.removeEventListener("abort", onAbort);
            endedSub.close();
          }

          const snapshot = session.snapshot();
          const records = snapshot.records.all({ scope: "timeline" });
          const startIndex = outcome.inputId ? records.findIndex(record => record.id === outcome.inputId) + 1 : 0;
          const endIndex = outcome.position ? records.findIndex(record => record.id === outcome.position) : records.length - 1;
          const turnRecords = endIndex >= startIndex ? records.slice(Math.max(0, startIndex), endIndex + 1) : [];
          const texts: string[] = [];
          for (const record of turnRecords) {
            if (record.source?.resource?.id !== agentId) continue;
            const decoded = decodeExecution(record);
            if (decoded?.status === "known" && decoded.data.block.kind === "text" && !decoded.data.block.phantom) {
              texts.push(decoded.data.block.text);
            }
          }
          const finalText = texts.length ? texts.join("\n\n") : null;
          const failureMessage = formatTrialFailure(outcome.reason, turnRecords, agentId);
          const resourcesCreated = snapshot.resources.all()
            .filter(item => !initialResourceIds.has(item.ref.id))
            .map(item => item.ref.kind);

          const { trajectory, usage } = buildAtifTrajectory({
            sessionId,
            agentId,
            instruction: input.instruction,
            agentName: input.agentName,
            agentVersion: input.agentVersion,
            modelName: input.modelLabel ?? input.model ?? null,
            thinking: input.thinking,
            role: input.agent,
            reason: outcome.reason,
            records,
            endNodeId: outcome.position,
            durationMs: Date.now() - startedAt,
            resourcesCreated,
          });

          const trajectoryPath = input.trajectoryPath ? resolve(input.trajectoryPath) : null;
          if (trajectoryPath) writeJsonAtomic(trajectoryPath, trajectory);
          if (input.metadataPath) {
            writeJsonAtomic(resolve(input.metadataPath), {
              sessionId,
              agentId,
              reason: outcome.reason,
              ...(failureMessage ? { error: failureMessage } : {}),
              steps: trajectory.steps.length,
              resourcesCreated,
              usage: { ...usage, models: [...usage.models] },
              trajectoryPath,
            });
          }

          if (failureMessage) {
            throw new PluginApiError(
              "unavailable",
              failureMessage,
              outcome.reason === "cancelled" ? "trial_cancelled" : "trial_failed",
            );
          }

          return {
            sessionId,
            agentId,
            reason: outcome.reason,
            text: finalText,
            trajectoryPath,
            steps: trajectory.steps.length,
            resourcesCreated,
            usage: { ...usage, models: [...usage.models] },
          };
        }),
      ],
      calls: [
        implementCall(InspectEnvironment, async () => {
          const config = settings.get();
          const cli = detectHarborCli(config.harborCommand);
          return {
            harborAvailable: cli.available,
            harborVersion: cli.version,
            jobsDir: defaultJobsDir(config.jobsDir),
            pythonAgentDir: pythonRootDir,
            active: runner.snapshot(),
          };
        }),
        implementCall(ListJobs, async () => {
          const jobsDir = defaultJobsDir(settings.get().jobsDir);
          return listHarborJobs(jobsDir);
        }),
        implementCall(ReadJob, async ({ name }) => {
          const jobsDir = defaultJobsDir(settings.get().jobsDir);
          return readHarborJob(jobsDir, name);
        }),
        implementCall(CompareJobs, async ({ baseline, candidate }) => {
          const jobsDir = defaultJobsDir(settings.get().jobsDir);
          const baseJob = readHarborJob(jobsDir, baseline);
          const candJob = readHarborJob(jobsDir, candidate);
          if (!baseJob || !candJob) throw new PluginApiError("not_found", "Both baseline and candidate jobs must exist.");
          return compareHarborJobs(baseJob, candJob);
        }),
        implementCall(StartJob, async input => {
          const config = settings.get();
          const jobsDir = defaultJobsDir(config.jobsDir);
          const args = [
            "run",
            input.targetKind === "dataset" ? "-d" : "-t",
            input.target,
            "-a",
            "asterism_harbor.agent:AsterismAgent",
            "-m",
            input.model,
            "-e",
            input.environment,
            "-k",
            String(input.attempts),
            "-n",
            String(input.concurrency),
            "--jobs-dir",
            jobsDir,
            "--ak",
            `role=${input.role}`,
            "--ak",
            `harbor_plugin_path=${pluginPackageDir}`,
          ];
          if (config.headlessBundlePath) {
            args.push("--ak", `headless_bundle_path=${resolve(config.headlessBundlePath)}`);
          } else if (!process.env.ASTERISM_HEADLESS_BUNDLE?.trim()) {
            throw new PluginApiError("invalid_argument", "Set the headless runtime archive (.tgz) path in Harbor settings.");
          }
          if (!config.configPath || !config.builtinConfigPath) {
            throw new PluginApiError("invalid_argument", "Set both host and Builtin configuration paths in Harbor settings.");
          }
          args.push("--ak", `config_path=${resolve(config.configPath)}`, "--ak", `builtin_config_path=${resolve(config.builtinConfigPath)}`);
          if (input.thinking) args.push("--ak", `reasoning_effort=${input.thinking}`);
          if (input.creations.length) args.push("--ak", `creations=${input.creations.join(",")}`);
          if (config.extraPlugins.length) args.push("--ak", `extra_plugins=${config.extraPlugins.join(",")}`);
          if (input.jobName) args.push("--job-name", input.jobName);
          return runner.start("run", `${input.target} · ${input.model}`, config.harborCommand, args, { pythonPath: pythonRootDir });
        }),
        implementCall(StopJob, async () => {
          runner.stop();
          return null;
        }),
        implementCall(UploadJob, async ({ name, isPublic }) => {
          const config = settings.get();
          const jobsDir = defaultJobsDir(config.jobsDir);
          const job = readHarborJob(jobsDir, name);
          if (!job) throw new PluginApiError("not_found", `Harbor job not found: ${name}`);
          const args = ["upload", job.dir, ...(isPublic ? ["--public"] : [])];
          return runner.start("upload", `${name} (${isPublic ? "public" : "private"})`, config.harborCommand, args);
        }),
      ],
    };
  },
});
