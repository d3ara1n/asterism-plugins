import { decodeExecution, type AgentTurnEndReason } from "@asterism-app/builtin-api/contracts";
import type { SessionRecord } from "@asterism-app/sdk/contracts";

/**
 * Derive the terminal failure message for a Harbor trial when the Agent turn did not complete normally.
 * Returns null for "completed" and "limited" so completed or budget-capped trials exit 0 for verifier grading.
 */
export function formatTrialFailure(
  reason: AgentTurnEndReason,
  records: readonly SessionRecord[],
  agentId: string,
): string | null {
  if (reason === "completed" || reason === "limited") return null;
  if (reason === "cancelled") return "Agent trial was cancelled before completion.";

  let failure: { origin: string; code: string; message: string } | null = null;
  for (const record of records) {
    if (record.source?.resource?.id !== agentId) continue;
    const decoded = decodeExecution(record);
    if (decoded?.status !== "known") continue;
    const termination = decoded.data.block.completion?.termination;
    if (termination?.reason === "failed") {
      failure = {
        origin: termination.origin,
        code: termination.code,
        message: termination.message.trim(),
      };
    }
  }

  if (!failure) return "Agent trial ended with reason 'failed'.";
  const label = `${failure.origin}/${failure.code}`;
  return failure.message ? `Agent trial failed (${label}): ${failure.message}` : `Agent trial failed (${label}).`;
}
