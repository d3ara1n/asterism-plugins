import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { JobComparison, JobDetail, JobSummary, SubmissionAudit, TrialSummary } from "./contracts.ts";

function readJson(file: string): Record<string, unknown> | null {
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function parseDurationSec(startedAt: unknown, finishedAt: unknown): number | null {
  if (typeof startedAt !== "string" || typeof finishedAt !== "string") return null;
  const start = Date.parse(startedAt), end = Date.parse(finishedAt);
  return Number.isFinite(start) && Number.isFinite(end) && end >= start ? (end - start) / 1000 : null;
}

function readTrial(jobDir: string, trialName: string): TrialSummary | null {
  const dir = join(jobDir, trialName);
  const resultFile = join(dir, "result.json");
  const result = readJson(resultFile);
  if (!result) return null;

  const taskName = asString(result.task_name) ?? trialName;
  const verifier = result.verifier_result as Record<string, unknown> | null | undefined;
  const rewards = verifier?.rewards as Record<string, unknown> | null | undefined;
  const reward = asNumber(rewards?.reward);
  const exceptionInfo = result.exception_info as Record<string, unknown> | null | undefined;
  const error = asString(exceptionInfo?.exception_type) ?? asString(exceptionInfo?.exception_message);
  const passed = error ? false : reward === null ? null : reward >= 1;

  const trajectoryPath = join(dir, "agent", "trajectory.json");
  const trajectory = readJson(trajectoryPath);
  const hasTrajectory = trajectory !== null && Array.isArray(trajectory.steps);
  const finalMetrics = trajectory?.final_metrics as Record<string, unknown> | null | undefined;

  const agentResult = result.agent_result as Record<string, unknown> | null | undefined;
  const promptTokens = asNumber(finalMetrics?.total_prompt_tokens) ?? asNumber(agentResult?.n_input_tokens);
  const completionTokens = asNumber(finalMetrics?.total_completion_tokens) ?? asNumber(agentResult?.n_output_tokens);
  const cachedTokens = asNumber(finalMetrics?.total_cached_tokens) ?? asNumber(agentResult?.n_cache_tokens);
  const costUsd = asNumber(finalMetrics?.total_cost_usd) ?? asNumber(agentResult?.cost_usd);
  const steps = hasTrajectory ? (trajectory.steps as unknown[]).length : null;
  const durationSec = parseDurationSec(result.started_at, result.finished_at);

  return {
    trialName,
    taskName,
    path: resultFile,
    reward,
    passed,
    error,
    hasTrajectory,
    trajectoryPath: hasTrajectory ? trajectoryPath : null,
    steps,
    promptTokens,
    completionTokens,
    cachedTokens,
    costUsd,
    durationSec,
  };
}

/** Audit a Harbor job directory for official leaderboard submission readiness. */
export function auditJobForSubmission(trials: readonly TrialSummary[], expectedAttempts?: number | null): SubmissionAudit {
  const byTask = new Map<string, number>();
  let missingTrajectories = 0;
  let erroredTrials = 0;
  let unscoredTrials = 0;
  for (const trial of trials) {
    byTask.set(trial.taskName, (byTask.get(trial.taskName) ?? 0) + 1);
    if (!trial.hasTrajectory) missingTrajectories++;
    if (trial.error) erroredTrials++;
    if (trial.reward === null && !trial.error) unscoredTrials++;
  }
  const counts = [...byTask.values()];
  const minAttemptsPerTask = counts.length ? Math.min(...counts) : 0;
  const maxAttemptsPerTask = counts.length ? Math.max(...counts) : 0;
  const issues: string[] = [];
  if (trials.length === 0) issues.push("Job contains no completed trial results.");
  if (minAttemptsPerTask !== maxAttemptsPerTask) {
    issues.push(`Uneven attempt counts across tasks (min=${minAttemptsPerTask}, max=${maxAttemptsPerTask}).`);
  }
  if (expectedAttempts && minAttemptsPerTask < expectedAttempts) {
    issues.push(`Expected ${expectedAttempts} attempts per task, found at least one task with ${minAttemptsPerTask}.`);
  }
  if (unscoredTrials > 0) issues.push(`${unscoredTrials} trial(s) have no verifier reward and no recorded error.`);
  if (missingTrajectories > 0) issues.push(`${missingTrajectories} trial(s) are missing a readable ATIF trajectory.json.`);
  if (erroredTrials > 0) issues.push(`${erroredTrials} trial(s) ended with an execution error (review before submission).`);

  return {
    ready: issues.length === 0,
    issues,
    totalTrials: trials.length,
    uniqueTasks: byTask.size,
    minAttemptsPerTask,
    maxAttemptsPerTask,
    missingTrajectories,
    erroredTrials,
    unscoredTrials,
  };
}

function summarizeJob(dir: string, name: string): JobDetail | null {
  let stat;
  try { stat = statSync(dir); } catch { return null; }
  if (!stat.isDirectory()) return null;

  const config = readJson(join(dir, "config.json")) ?? readJson(join(dir, "job.json"));
  const entries = readdirSync(dir, { withFileTypes: true });
  const trials: TrialSummary[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const trial = readTrial(dir, entry.name);
    if (trial) trials.push(trial);
  }
  if (!config && trials.length === 0) return null;
  trials.sort((a, b) => a.taskName.localeCompare(b.taskName) || a.trialName.localeCompare(b.trialName));

  let passed = 0, failed = 0, errors = 0;
  let costSum = 0, costComplete = trials.length > 0;
  let tokenSum = 0, tokenComplete = trials.length > 0;

  for (const trial of trials) {
    if (trial.error) errors++;
    else if (trial.reward !== null && trial.reward >= 1) passed++;
    else if (trial.reward !== null) failed++;
    else errors++;

    if (trial.costUsd === null) costComplete = false;
    else costSum += trial.costUsd;

    if (trial.promptTokens === null || trial.completionTokens === null) tokenComplete = false;
    else tokenSum += trial.promptTokens + trial.completionTokens;
  }

  const datasets = config?.datasets as { name?: string }[] | undefined;
  const tasks = config?.tasks as { name?: string }[] | undefined;
  const agents = config?.agents as { name?: string; import_path?: string; model_name?: string }[] | undefined;
  const env = config?.environment as { type?: string } | undefined;
  const expectedAttempts = asNumber(config?.n_attempts) ?? asNumber(config?.n_samples);
  const audit = auditJobForSubmission(trials, expectedAttempts);
  const accuracy = trials.length > 0 ? passed / trials.length : null;

  return {
    name,
    dir,
    modifiedAt: stat.mtimeMs,
    dataset: asString(datasets?.[0]?.name) ?? asString(tasks?.[0]?.name),
    agent: asString(agents?.[0]?.name) ?? asString(agents?.[0]?.import_path),
    model: asString(agents?.[0]?.model_name),
    environment: asString(env?.type),
    totalTrials: trials.length,
    passed,
    failed,
    errors,
    accuracy,
    totalCostUsd: costComplete ? costSum : null,
    totalTokens: tokenComplete ? tokenSum : null,
    audit,
    trials,
  };
}

export function listHarborJobs(jobsDir: string): JobSummary[] {
  if (!existsSync(jobsDir)) return [];
  const results: JobSummary[] = [];
  for (const entry of readdirSync(jobsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const detail = summarizeJob(join(jobsDir, entry.name), entry.name);
    if (!detail) continue;
    const { trials: _trials, ...summary } = detail;
    results.push(summary);
  }
  return results.sort((a, b) => b.modifiedAt - a.modifiedAt);
}

export function readHarborJob(jobsDir: string, name: string): JobDetail | null {
  return summarizeJob(join(jobsDir, name), name);
}

/** Paired task-level A/B comparison between two Harbor jobs (e.g., comparing harness or configuration changes). */
export function compareHarborJobs(baseline: JobDetail, candidate: JobDetail): JobComparison {
  const rateByTask = (trials: readonly TrialSummary[]) => {
    const map = new Map<string, { passed: number; total: number }>();
    for (const trial of trials) {
      const current = map.get(trial.taskName) ?? { passed: 0, total: 0 };
      current.total++;
      if (!trial.error && trial.reward !== null && trial.reward >= 1) current.passed++;
      map.set(trial.taskName, current);
    }
    return map;
  };

  const baseMap = rateByTask(baseline.trials);
  const candMap = rateByTask(candidate.trials);
  const allTasks = [...new Set([...baseMap.keys(), ...candMap.keys()])].sort();

  let sharedTasks = 0, improved = 0, regressed = 0, tied = 0;
  const tasks = allTasks.map(taskName => {
    const b = baseMap.get(taskName);
    const c = candMap.get(taskName);
    const baselineRate = b && b.total > 0 ? b.passed / b.total : null;
    const candidateRate = c && c.total > 0 ? c.passed / c.total : null;
    if (baselineRate === null || candidateRate === null) {
      return { taskName, baselineRate, candidateRate, delta: null, outcome: "incomplete" as const, baselineTrials: b?.total ?? 0, candidateTrials: c?.total ?? 0 };
    }
    sharedTasks++;
    const delta = candidateRate - baselineRate;
    const outcome = delta > 1e-9 ? "improved" as const : delta < -1e-9 ? "regressed" as const : "tied" as const;
    if (outcome === "improved") improved++;
    else if (outcome === "regressed") regressed++;
    else tied++;
    return { taskName, baselineRate, candidateRate, delta, outcome, baselineTrials: b!.total, candidateTrials: c!.total };
  });

  const { trials: _bTrials, ...baseSummary } = baseline;
  const { trials: _cTrials, ...candSummary } = candidate;
  const accuracyDelta = baseline.accuracy !== null && candidate.accuracy !== null ? candidate.accuracy - baseline.accuracy : null;
  const costDeltaUsd = baseline.totalCostUsd !== null && candidate.totalCostUsd !== null ? candidate.totalCostUsd - baseline.totalCostUsd : null;

  return { baseline: baseSummary, candidate: candSummary, sharedTasks, improved, regressed, tied, accuracyDelta, costDeltaUsd, tasks };
}
