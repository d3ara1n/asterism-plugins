import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { compareHarborJobs, listHarborJobs, readHarborJob } from "./jobs.ts";

function writeTrial(jobDir: string, trialName: string, taskName: string, reward: number | null, options: { error?: string; withAtif?: boolean; cost?: number } = {}) {
  const dir = join(jobDir, trialName);
  mkdirSync(join(dir, "agent"), { recursive: true });
  writeFileSync(join(dir, "result.json"), JSON.stringify({
    task_name: taskName,
    started_at: "2026-12-15T00:00:00.000Z",
    finished_at: "2026-12-15T00:00:10.000Z",
    verifier_result: reward === null ? null : { rewards: { reward } },
    exception_info: options.error ? { exception_type: options.error } : null,
  }));
  if (options.withAtif !== false) {
    writeFileSync(join(dir, "agent", "trajectory.json"), JSON.stringify({
      schema_version: "ATIF-v1.8",
      session_id: trialName,
      agent: { name: "asterism", version: "0.1.0" },
      steps: [{ step_id: 1, source: "user", message: "task" }],
      final_metrics: {
        total_prompt_tokens: 100,
        total_completion_tokens: 50,
        total_cached_tokens: 10,
        total_cost_usd: options.cost ?? 0.01,
        total_steps: 1,
      },
    }));
  }
}

describe("Harbor jobs scanner, submission audit, and A/B comparator", () => {
  it("audits complete vs incomplete jobs and computes paired task deltas", () => {
    const root = mkdtempSync(join(tmpdir(), "asterism-harbor-jobs-"));
    try {
      const baseDir = join(root, "job-baseline");
      mkdirSync(baseDir, { recursive: true });
      writeFileSync(join(baseDir, "config.json"), JSON.stringify({
        datasets: [{ name: "terminal-bench/terminal-bench-2-1" }],
        agents: [{ name: "asterism", model_name: "openai/gpt-5" }],
        environment: { type: "modal" },
        n_attempts: 1,
      }));
      writeTrial(baseDir, "t1", "task-a", 1, { cost: 0.02 });
      writeTrial(baseDir, "t2", "task-b", 0, { cost: 0.03 });

      const candDir = join(root, "job-candidate");
      mkdirSync(candDir, { recursive: true });
      writeFileSync(join(candDir, "config.json"), JSON.stringify({
        datasets: [{ name: "terminal-bench/terminal-bench-2-1" }],
        agents: [{ name: "asterism", model_name: "openai/gpt-5" }],
        environment: { type: "modal" },
        n_attempts: 1,
      }));
      writeTrial(candDir, "t1", "task-a", 1, { cost: 0.01 });
      writeTrial(candDir, "t2", "task-b", 1, { cost: 0.02 });

      const brokenDir = join(root, "job-broken");
      mkdirSync(brokenDir, { recursive: true });
      writeFileSync(join(brokenDir, "config.json"), JSON.stringify({ n_attempts: 2 }));
      writeTrial(brokenDir, "t1", "task-a", null, { error: "AgentTimeoutError", withAtif: false });

      const summaries = listHarborJobs(root);
      assert.equal(summaries.length, 3);

      const base = readHarborJob(root, "job-baseline")!;
      const cand = readHarborJob(root, "job-candidate")!;
      const broken = readHarborJob(root, "job-broken")!;

      assert.equal(base.audit.ready, true);
      assert.equal(cand.audit.ready, true);
      assert.equal(broken.audit.ready, false);
      assert.ok(broken.audit.issues.some(msg => msg.includes("missing a readable ATIF")));
      assert.ok(broken.audit.issues.some(msg => msg.includes("Expected 2 attempts")));

      const cmp = compareHarborJobs(base, cand);
      assert.equal(cmp.sharedTasks, 2);
      assert.equal(cmp.improved, 1);
      assert.equal(cmp.regressed, 0);
      assert.equal(cmp.tied, 1);
      assert.ok(Math.abs((cmp.accuracyDelta ?? 0) - 0.5) < 1e-9);
      assert.ok(Math.abs((cmp.costDeltaUsd ?? 0) - (-0.02)) < 1e-9);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
