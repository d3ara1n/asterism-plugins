import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Execution } from "@asterism-app/builtin-api/contracts";
import type { SessionRecord } from "@asterism-app/sdk/contracts";
import { formatTrialFailure } from "./trial-outcome.ts";

function executionRecord(
  id: string,
  sequence: number,
  resourceId: string,
  termination?: { reason: "completed" } | { reason: "cancelled" } | { reason: "failed"; origin: "model" | "software"; code: string; message: string; retryable: boolean },
): SessionRecord {
  return {
    id,
    sessionId: "s-1",
    sequence,
    parentId: null,
    contract: { id: Execution.id },
    context: null,
    data: {
      type: "block",
      block: {
        responseId: `resp-${sequence}`,
        requestParentId: null,
        ordinal: 0,
        complete: termination?.reason !== "failed",
        continuation: null,
        phantom: false,
        source: { model: "openai/gpt-5", adapter: "openai", scope: "main" },
        kind: "text",
        text: "",
        ...(termination
          ? {
            completion: {
              usage: null,
              finishReason: null,
              rawFinishReason: null,
              providerResponseId: null,
              termination,
            },
          }
          : {}),
      },
    } as never,
    createdAt: `2026-12-16T00:00:0${sequence}.000Z`,
    source: { plugin: "asterism.builtin", resource: { sessionId: "s-1", id: resourceId, kind: "asterism.builtin/agent" } },
  };
}

describe("formatTrialFailure", () => {
  it("returns null for completed and limited trials even when earlier retried failures exist", () => {
    const records = [
      executionRecord("r1", 1, "agent-1", {
        reason: "failed",
        origin: "model",
        code: "provider_error",
        message: "HTTP 503 Service Unavailable",
        retryable: true,
      }),
      executionRecord("r2", 2, "agent-1", { reason: "completed" }),
    ];

    assert.equal(formatTrialFailure("completed", records, "agent-1"), null);
    assert.equal(formatTrialFailure("limited", records, "agent-1"), null);
  });

  it("returns a cancellation message for cancelled trials", () => {
    assert.equal(
      formatTrialFailure("cancelled", [], "agent-1"),
      "Agent trial was cancelled before completion.",
    );
  });

  it("extracts the last failed termination for the primary agent and ignores child agent failures", () => {
    const records = [
      executionRecord("r1", 1, "agent-1", {
        reason: "failed",
        origin: "model",
        code: "provider_error",
        message: "First transient error",
        retryable: true,
      }),
      executionRecord("r2", 2, "agent-1", {
        reason: "failed",
        origin: "model",
        code: "rate_limit",
        message: "HTTP 429 Too Many Requests",
        retryable: false,
      }),
      executionRecord("r3", 3, "subagent-1", {
        reason: "failed",
        origin: "software",
        code: "other_error",
        message: "Child failure should not override primary agent failure",
        retryable: false,
      }),
    ];

    assert.equal(
      formatTrialFailure("failed", records, "agent-1"),
      "Agent trial failed (model/rate_limit): HTTP 429 Too Many Requests",
    );
  });

  it("falls back to a generic failure message when no termination block was recorded", () => {
    assert.equal(
      formatTrialFailure("failed", [], "agent-1"),
      "Agent trial ended with reason 'failed'.",
    );
  });
});
