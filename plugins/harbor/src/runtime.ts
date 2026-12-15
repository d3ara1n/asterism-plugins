import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import {
  Agent, AgentTurnEnded, CancelAgent, CreateAgent, SubmitAgentInput, decodeExecution, type AgentTurnEndReason,
} from "@asterism-app/builtin-api/contracts";
import { agentCreations } from "@asterism-app/builtin-api/runtime";
import { definePlugin, implementCall, implementEntry, PluginApiError, type ResourceRef } from "@asterism-app/sdk/runtime";
import {
  CompareJobs, HarborSettings, HarborTrialEntry, InspectEnvironment, ListJobs, ns, ReadJob, StartJob, StopJob, UploadJob,
} from "./contracts.ts";
import { buildAtifTrajectory } from "./atif.ts";
import { compareHarborJobs, listHarborJobs, readHarborJob } from "./jobs.ts";
import { detectHarborCli, HarborCliRunner } from "./runner.ts";

const directoryCreationId = "asterism.builtin/directory.create";
const terminalCreationId = "asterism.builtin/terminal.create";

function writeJsonAtomic(filePath: string, value: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  renameSync(tmp, filePath);
}

function defaultJobsDir(configured: string): string {
  return configured.trim() ? resolve(configured.trim()) : join(homedir(), ".harbor", "jobs");
}

function extractFinalText(records: readonly import("@asterism-app/sdk/contracts").SessionRecord[], agentId: string, endNodeId: string | null): string | null {
  const endIndex = endNodeId ? records.findIndex(record => record.id === endNodeId) : records.length - 1;
  const slice = endIndex >= 0 ? records.slice(0, endIndex + 1) : records;
  const parts: string[] = [];
  for (const record of slice) {
    if (record.source?.resource?.id !== agentId) continue;
    const decoded = decodeExecution(record);
    if (decoded?.status === "known" && decoded.data.block.kind === "text" && !decoded.data.block.phantom) {
      parts.push(decoded.data.block.text);
    }
  }
  return parts.length ? parts.join("\n\n") : null;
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
      entries: [
        implementEntry(HarborTrialEntry, async (input, context) => {
          const startedAt = Date.now();
          const cwd = resolve(input.cwd);
          const extraCreations = [...new Set(input.creations.map(id => id.trim()).filter(Boolean))];
          let agentRef!: ResourceRef;
          const initialResourceIds = new Set<string>();

          const sessionId = await plugin.sessions.create(`harbor:${randomBytes(12).toString("base64url")}`, async preparation => {
            const preparedAgent = await preparation.prepare(CreateAgent, {
              selection: { agent: input.agent, model: input.model, thinking: input.thinking },
            });
            const preparedDirectory = await agentCreations.prepare(plugin, directoryCreationId, preparation, {
              path: cwd,
              mode: "existing",
            });
            const preparedExtras = await Promise.all(extraCreations.map(id =>
              agentCreations.prepare(plugin, id, preparation, id === terminalCreationId ? { cwd } : {})));
            return {
              title: `Harbor · ${input.instruction.trim().slice(0, 64) || "Trial"}`,
              initialize(workspace) {
                agentRef = workspace.create(preparedAgent);
                initialResourceIds.add(agentRef.id);
                const dir = workspace.create(preparedDirectory);
                initialResourceIds.add(dir.id);
                workspace.link(agentRef.id, dir.id);
                for (const extra of preparedExtras) {
                  const created = workspace.create(extra);
                  initialResourceIds.add(created.id);
                  workspace.link(agentRef.id, created.id);
                }
                workspace.setInitialLayout({
                  islands: [{ objectId: agentRef.id }],
                  focusedObjectId: agentRef.id,
                  canvasVisible: false,
                });
              },
            };
          }, { signal: context.signal });

          context.open(sessionId);
          const session = plugin.session(sessionId);

          if (!context.wait) {
            await session.invoke(SubmitAgentInput, agentRef, {
              submissionId: randomBytes(12).toString("base64url").slice(0, 16),
              parts: [{ kind: "text", text: input.instruction }],
              mode: "follow",
              sender: { kind: "user" },
            });
            return {
              sessionId,
              agentId: agentRef.id,
              reason: "started" as const,
              text: null,
              trajectoryPath: null,
              steps: 0,
              resourcesCreated: [],
              usage: {
                requests: 0,
                toolCalls: 0,
                inputTokens: null,
                outputTokens: null,
                totalTokens: null,
                reasoningTokens: null,
                cacheReadTokens: null,
                cacheWriteTokens: null,
                durationMs: Math.max(0, Date.now() - startedAt),
                models: [],
              },
            };
          }

          let resolveEnd!: (value: { reason: AgentTurnEndReason; position: string | null }) => void;
          const end = new Promise<{ reason: AgentTurnEndReason; position: string | null }>(resolve => { resolveEnd = resolve; });
          const subscription = plugin.ipc.events.subscribe(
            AgentTurnEnded,
            { source: { sessionId, resourceId: agentRef.id }, signal: context.signal },
            ({ data }) => {
              if (data.settled) resolveEnd({ reason: data.reason, position: data.position.nodeId });
            },
          );
          const onAbort = () => {
            void session.invoke(CancelAgent, agentRef, {}).catch(() => {});
          };
          context.signal.addEventListener("abort", onAbort, { once: true });

          let reason: AgentTurnEndReason = "cancelled";
          let endNodeId: string | null = null;
          try {
            await subscription.ready;
            context.signal.throwIfAborted();
            await session.invoke(SubmitAgentInput, agentRef, {
              submissionId: randomBytes(12).toString("base64url").slice(0, 16),
              parts: [{ kind: "text", text: input.instruction }],
              mode: "follow",
              sender: { kind: "user" },
            });
            const outcome = await Promise.race([
              end,
              subscription.closed.then(async () => {
                await session.invoke(CancelAgent, agentRef, {}).catch(() => {});
                return { reason: "cancelled" as const, position: session.snapshot().position.nodeId };
              }),
            ]);
            reason = outcome.reason;
            endNodeId = outcome.position;
          } finally {
            context.signal.removeEventListener("abort", onAbort);
            subscription.close();
          }

          const snapshot = session.snapshot();
          const records = snapshot.records.all({ scope: "timeline" });
          const resourcesCreated = snapshot.resources.all()
            .filter(item => !initialResourceIds.has(item.ref.id))
            .map(item => item.ref.kind);
          const text = extractFinalText(records, agentRef.id, endNodeId);

          const { trajectory, usage } = buildAtifTrajectory({
            sessionId,
            agentId: agentRef.id,
            instruction: input.instruction,
            agentName: input.agentName,
            agentVersion: input.agentVersion,
            modelName: input.modelLabel ?? input.model ?? null,
            thinking: input.thinking,
            role: input.agent,
            reason,
            records,
            endNodeId,
            durationMs: Date.now() - startedAt,
            resourcesCreated,
          });

          const trajectoryPath = input.trajectoryPath ? resolve(input.trajectoryPath) : null;
          if (trajectoryPath) writeJsonAtomic(trajectoryPath, trajectory);
          if (input.metadataPath) {
            writeJsonAtomic(resolve(input.metadataPath), {
              sessionId,
              agentId: agentRef.id,
              reason,
              steps: trajectory.steps.length,
              resourcesCreated,
              usage: { ...usage, models: [...usage.models] },
              trajectoryPath,
            });
          }

          return {
            sessionId,
            agentId: agentRef.id,
            reason,
            text,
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
            "--agent-import-path",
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
          if (config.headlessBundlePath.trim()) {
            args.push("--ak", `headless_bundle_path=${resolve(config.headlessBundlePath.trim())}`);
          }
          if (config.configPath.trim()) {
            args.push("--ak", `config_path=${resolve(config.configPath.trim())}`);
          }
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
