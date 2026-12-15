import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Execution, ToolExecution } from "@asterism-app/builtin-api/contracts";
import type { SessionRecord } from "@asterism-app/sdk/contracts";
import { buildAtifTrajectory } from "./atif.ts";

function record(id: string, sequence: number, contractId: string, data: unknown, resourceId = "agent-1"): SessionRecord {
  return {
    id,
    sessionId: "s-1",
    sequence,
    parentId: null,
    contract: { id: contractId },
    context: null,
    data: data as never,
    createdAt: `2026-12-15T00:00:0${sequence}.000Z`,
    source: { plugin: "asterism.builtin", resource: { sessionId: "s-1", id: resourceId, kind: "asterism.builtin/agent" } },
  };
}

describe("buildAtifTrajectory", () => {
  it("groups response blocks into ATIF-v1.8 steps and aggregates metrics across primary and child agents up to endNodeId", () => {
    const records: SessionRecord[] = [
      record("r1", 1, Execution.id, {
        type: "block",
        block: {
          responseId: "resp-1", requestParentId: null, ordinal: 0, complete: true, continuation: null, phantom: false,
          source: { model: "openai/gpt-5", adapter: "openai", scope: "main" },
          kind: "thinking", text: "Check the workspace first.", summary: "",
        },
      }),
      record("r2", 2, ToolExecution.id, {
        input: {
          responseId: "resp-1", requestParentId: null, ordinal: 1, complete: false, continuation: null, phantom: false,
          source: { model: "openai/gpt-5", adapter: "openai", scope: "main" },
          kind: "toolcall", callId: "call-1", name: "resource_create",
          input: { kind: "structured", value: { creation_id: "asterism.builtin/terminal.create", input: {} } },
          draft: null,
          outcome: null,
          completion: {
            usage: { input: 100, output: 40, total: 140, reasoning: 15, cacheRead: 20, cacheWrite: 0 },
            finishReason: "tool-calls", rawFinishReason: "tool_calls", providerResponseId: "p-1",
          },
        },
        output: { kind: "succeeded", data: { resource_id: "term-1" }, model: [{ kind: "text", text: '{"resource_id":"term-1"}' }] },
      }),
      // Child agent request in the same session should count toward session-wide final_metrics.
      record("r2b", 3, Execution.id, {
        type: "block",
        block: {
          responseId: "sub-1", requestParentId: null, ordinal: 0, complete: true, continuation: null, phantom: false,
          source: { model: "openai/gpt-5", adapter: "openai", scope: "main" },
          kind: "text", text: "Subagent report.",
          completion: {
            usage: { input: 150, output: 50, total: 200, reasoning: null, cacheRead: null, cacheWrite: null },
            finishReason: "stop", rawFinishReason: "stop", providerResponseId: "p-sub",
          },
        },
      }, "subagent-1"),
      record("r3", 4, Execution.id, {
        type: "block",
        block: {
          responseId: "resp-2", requestParentId: "r2", ordinal: 0, complete: true, continuation: null, phantom: false,
          source: { model: "openai/gpt-5", adapter: "openai", scope: "main" },
          kind: "text", text: "Fixed the bug and verified tests.",
          completion: {
            usage: { input: 200, output: 30, total: 230, reasoning: 5, cacheRead: 80, cacheWrite: 0 },
            finishReason: "stop", rawFinishReason: "stop", providerResponseId: "p-2",
          },
        },
      }),
      // Later record beyond endNodeId must be excluded.
      record("r4", 5, Execution.id, {
        type: "block",
        block: {
          responseId: "resp-3", requestParentId: "r3", ordinal: 0, complete: true, continuation: null, phantom: false,
          source: { model: "openai/gpt-5", adapter: "openai", scope: "main" },
          kind: "text", text: "Subsequent interactive follow-up.",
        },
      }),
    ];

    const { trajectory, usage } = buildAtifTrajectory({
      sessionId: "s-1",
      agentId: "agent-1",
      instruction: "Fix the failing build.",
      agentName: "asterism",
      agentVersion: "0.1.0",
      modelName: "openai/gpt-5",
      thinking: "high",
      role: "general",
      reason: "completed",
      records,
      endNodeId: "r3",
      durationMs: 4200,
      resourcesCreated: ["asterism.builtin/terminal"],
    });

    assert.equal(trajectory.schema_version, "ATIF-v1.8");
    assert.equal(trajectory.steps.length, 3);
    assert.equal(trajectory.steps[0]?.source, "user");
    assert.equal(trajectory.steps[1]?.reasoning_content, "Check the workspace first.");
    assert.equal(trajectory.steps[1]?.tool_calls?.[0]?.function_name, "resource_create");
    assert.equal(trajectory.steps[1]?.observation?.results[0]?.source_call_id, "call-1");
    assert.equal(trajectory.steps[1]?.metrics?.prompt_tokens, 100);
    assert.equal(trajectory.steps[2]?.message, "Fixed the bug and verified tests.");
    assert.equal(trajectory.final_metrics.total_prompt_tokens, 450);
    assert.equal(trajectory.final_metrics.total_completion_tokens, 120);
    assert.equal(trajectory.final_metrics.total_cached_tokens, 100);
    assert.equal(trajectory.final_metrics.total_steps, 3);
    assert.equal(usage.requests, 3);
    assert.equal(usage.reasoningTokens, 20);
    assert.deepEqual(trajectory.final_metrics.extra?.resources_created, ["asterism.builtin/terminal"]);
  });
});
