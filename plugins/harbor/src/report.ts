import { z } from "zod";

export function modelName(expression: string) {
  return expression.slice(expression.lastIndexOf("/") + 1);
}

export const factors = z.strictObject({ build: z.int().positive(), agent: z.int().positive(), verifier: z.int().positive() });
export const defaults = { build: 2, agent: 1, verifier: 5 };
export const standard = { build: 1, agent: 1, verifier: 1 };
export const suites = { check: { tasks: 1, repeats: 1 }, pilot: { tasks: 3, repeats: 1 }, full: { tasks: 89, repeats: 5 } };
export const options = z.strictObject({ suite: z.enum(["check", "pilot", "full"]), limits: factors,
  model: z.string().min(1), thinking: z.string().nullable() });
export const scored = z.object({ trial: z.string(), task: z.string(), reward: z.union([z.literal(0), z.literal(1)]).nullable(),
  error: z.string().nullable(), path: z.string() });
const row = scored.extend({ session: z.string().nullable(), reason: z.string().nullable(), observed: z.array(z.string()),
  seconds: z.number(), commands: z.number(), tokens: z.number().nullable() });
export const report = options.extend({ job: z.string(), started: z.number(), ended: z.number().nullable(), host: z.string(),
  phase: z.enum(["starting", "running", "verifying", "stopping", "finished", "cancelled", "error"]),
  task: z.string(), session: z.string().nullable(), detail: z.string(), directory: z.string(), revision: z.string(),
  manifest: z.record(z.string(), z.string()), rows: z.array(row) });
export type Report = z.infer<typeof report>;
// Only the validated run is authoritative. Recalculate summary on every export.
export function encodeReport(run: Report) {
  return JSON.stringify({ ...run, summary: summarize(run) }, null, 2);
}

const stored = report.strip();
export function readReport(json: string) {
  const run = stored.parse(JSON.parse(json));
  run.model = modelName(run.model);
  for (const row of run.rows) row.observed = row.observed.map(modelName);
  return run;
}
export type Options = z.infer<typeof options>;
export type Row = z.infer<typeof row>;

export function summarize(run: Pick<Report, "suite" | "phase" | "manifest" | "rows">) {
  const { tasks, repeats } = suites[run.suite];
  const counts = new Map(Object.keys(run.manifest).map(key => [key, 0]));
  const seen = new Set<string>();
  let passed = 0, errors = 0, failed = 0;
  for (const row of run.rows) {
    seen.add(row.trial);
    counts.set(row.task, (counts.get(row.task) ?? NaN) + 1);
    if (row.error || row.reward === null || row.reason !== "completed") errors++;
    else if (row.reward === 1) passed++;
    else failed++;
  }
  const total = tasks * repeats;
  const complete = run.phase === "finished" && counts.size === tasks && seen.size === total &&
    run.rows.length === total && [...counts.values()].every(n => n === repeats);
  const summary = { passed, errors, failed, total, accuracy: complete ? passed / total : null };
  if (!complete || run.suite !== "full") return summary;
  return { ...summary, reference: { agent: "Codex 0.125.0", model: "gpt-5.5", reasoning: "xhigh", accuracy: 0.8315,
    trials: 445, source: "https://github.com/harbor-framework/terminal-bench-2-1/blob/main/leaderboard/submissions/2026-05-01-openai-gpt-5-5-xhigh-codex.json" } };

}
