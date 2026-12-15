import { z } from "zod";
import { pluginNamespace, defineCreation, defineCall, defineTool, defineImplementation } from "@asterism-app/sdk/contracts";

export const ns = pluginNamespace("asterism.harbor");
export const card = { width: 320, height: 170 };
const identity = z.strictObject({ job: z.string(), trial: z.string() });
export const Environment = ns.resource("environment", identity);
export const Create = defineCreation(Environment, { id: ns.name("create"), schema: identity });
export const View = ns.data("view", identity);
import { options, report } from "./report.ts";
export const Start = defineCall(ns.name("start"), { scope: "plugin", input: options, output: report });
export const Stop = defineCall(ns.name("stop"), { scope: "plugin", input: z.string(), output: z.null() });
export const Read = defineCall(ns.name("read"), { scope: "plugin", input: z.string().nullable(), output: report.nullable() });
export const Catalog = defineCall(ns.name("catalog"), { scope: "plugin", input: z.null(), output: z.object({
  models: z.array(z.object({ model: z.string(), levels: z.array(z.string()) })),
  history: z.array(report.pick({ job: true, suite: true, model: true, started: true })), active: z.string().nullable(),
}) });
export const output = z.object({ stdout: z.string(), stderr: z.string(), exitCode: z.number() });
export const Exec = defineImplementation({
  ...ns.data("output", output.describe("Shell exit code and first 16000 characters of each output stream.")), resource: Environment,
  targetSchema: z.null().describe("The current task container."), effect: "write", execution: "sequential",
  tool: defineTool({ id: ns.name("exec"), name: "exec", guidelines: [],
    description: "Run a Linux shell command in the Harbor task container in the task working directory. Files persist between calls; shell state is local to each command. The Agent trial deadline applies to commands.",
    argsSchema: z.strictObject({ command: z.string().min(1).max(32000).describe("Shell command to execute.") }).describe("A command for the task container."),
  }),
});
export const m = ns.messages("en", {
  reference: { id: "reference", defaultMessage: "Published system result" },
  start: { id: "start", defaultMessage: "Start run" },
  check: { id: "check", defaultMessage: "Quick check · hello-world" },
  pilot: { id: "pilot", defaultMessage: "Terminal-Bench 2.1 · 3 tasks" },
  full: { id: "full", defaultMessage: "Terminal-Bench 2.1 · 89 tasks × 5" },
  suite: { id: "suite", defaultMessage: "Evaluation" },
  model: { id: "model", defaultMessage: "Model" },
  missing: { id: "missing", defaultMessage: "No tool-capable model configured" },
  thinking: { id: "thinking", defaultMessage: "Reasoning" },
  inherit: { id: "inherit", defaultMessage: "Model default" },
  limits: { id: "limits", defaultMessage: "Time limits (×)" },
  build: { id: "build", defaultMessage: "Build" },
  agent: { id: "agent", defaultMessage: "Agent" },
  verifier: { id: "verifier", defaultMessage: "Verification" },
  starting: { id: "starting", defaultMessage: "Preparing" },
  running: { id: "running", defaultMessage: "Working" },
  verifying: { id: "verifying", defaultMessage: "Verifying" },
  stopping: { id: "stopping", defaultMessage: "Stopping" },
  finished: { id: "finished", defaultMessage: "Completed" },
  cancelled: { id: "cancelled", defaultMessage: "Interrupted" },
  error: { id: "error", defaultMessage: "Failed" },
  open: { id: "open", defaultMessage: "Open session" },
  stop: { id: "stop", defaultMessage: "Stop run" },
  back: { id: "back", defaultMessage: "New run" },
  history: { id: "history", defaultMessage: "Recent runs" },
  report: { id: "report", defaultMessage: "Run details" },
  copy: { id: "copy", defaultMessage: "Copy report" },
  copied: { id: "copied", defaultMessage: "Copied" },
  trials: { id: "trials", defaultMessage: "Trials" },
  passed: { id: "passed", defaultMessage: "Passed" },
  failed: { id: "failed", defaultMessage: "Failed tests" },
  errors: { id: "errors", defaultMessage: "Errors" },
  accuracy: { id: "accuracy", defaultMessage: "Local accuracy" },
  noScore: { id: "noScore", defaultMessage: "Incomplete" },
  confirm: { id: "confirm", defaultMessage: "Start all 445 trials" },
  review: { id: "review", defaultMessage: "Review run" },
  cancel: { id: "cancel", defaultMessage: "Back" },
  budget: { id: "budget", defaultMessage: "445 model-driven trials · Local results only" },
  environment: { id: "environment", defaultMessage: "Harbor environment" },
  exec: { id: "exec", defaultMessage: "Run command" },
  commands: { id: "commands", defaultMessage: "Commands" },
  elapsed: { id: "elapsed", defaultMessage: "Elapsed" },
  next: { id: "next", defaultMessage: "Next" },
  previous: { id: "previous", defaultMessage: "Previous" },
});
