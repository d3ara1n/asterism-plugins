import { test } from "node:test";
import assert from "node:assert/strict";
import { encodeReport, readReport, modelName, summarize, type Row } from "../src/report.ts";
const pass: Row = { task: "a", trial: "1", session: "s", error: null, reason: "completed", path: "", reward: 1, observed: [], seconds: 1, commands: 1, tokens: null };
const pilot = { suite: "pilot", phase: "finished", manifest: { a: "x", b: "y", c: "z" }, rows: [pass,
  { ...pass, trial: "2", task: "b", reward: 0 as const }, { ...pass, trial: "3", task: "c", reward: null, error: "VerifierTimeoutError" }] } as const;
test("verifier timeout stays in the denominator but is not a failed assertion", () => {
  assert.deepEqual(summarize({ ...pilot, rows: [...pilot.rows] }), { passed: 1, errors: 1, failed: 1, total: 3, accuracy: 1/3 });
});
test("partial, interrupted and duplicated trials never produce an overall score", () => {
  for (const rows of [pilot.rows.slice(0,2), [pass,pass,...pilot.rows.slice(2)], [pass,{...pass,trial:"2"},pilot.rows[2]],
    [pass, pilot.rows[1], { ...pilot.rows[2], trial: "1" }]]) assert.equal(summarize({ ...pilot, rows }).accuracy, null);
  assert.equal(summarize({ ...pilot, phase: "cancelled", rows: [...pilot.rows] }).accuracy, null);
});
test("each of the 89 tasks must actually have five attempts", () => {
  const tasks = Array.from({ length: 89 }, (_, index) => `task-${index}`);
  const rows = tasks.flatMap(task => Array.from({length:5}, (_, i) => ({...pass, task, trial:`${task}-${i}`})));
  const run = {suite:"full" as const, phase:"finished" as const, manifest:Object.fromEntries(tasks.map(task=>[task,"rev"])), rows};
  assert.equal(summarize(run).accuracy, 1);
  rows[0]!.task = "task-1";
  assert.equal(summarize(run).accuracy, null);
});

test("remove nested routing prefixes without changing an unqualified model name", () => {
  assert.equal(modelName("relay/pttt/gpt-astra"), "gpt-astra");
  assert.equal(modelName("gpt-astra"), "gpt-astra");
});

test("reload an exported report and recompute its summary instead of trusting stored aggregates", () => {
  const serialized = encodeReport({ ...pilot, rows: [...pilot.rows], job: "job", host: "dev", model: "gpt-astra", thinking: null,
    started: 1, ended: 10, task: "c", session: null, detail: "", directory: "", revision: "sha256:test", limits: { build: 1, agent: 1, verifier: 1 } });
  const data = JSON.parse(serialized);
  data.summary.accuracy = 1;
  assert.equal(summarize(readReport(JSON.stringify(data))).accuracy, 1/3);
});
