import { modelName } from "./report.ts";
import { decodeExecution } from "@asterism-app/builtin-api/contracts";
import type { SessionRecord } from "@asterism-app/sdk/contracts";

// Materialize the visible conversation at the submitted turn boundary, not the mutable live tail.
export function trace(records: readonly SessionRecord[], agent: string, last: string | null) {
  const end = records.findIndex(record => record.id === last);
  if (end < 0) throw new Error("Missing turn boundary");
  const steps: Record<string, unknown>[] = [];
  for (const record of records.slice(0, end + 1)) {
    if (record.source?.resource?.id !== agent) continue;
    const event = decodeExecution(record);
    if (event?.status !== "known") continue;
    const block = event.data.block;
    if (block.kind === "thinking" || block.phantom) continue;
    const base = { step_id: steps.length + 2, source: "agent", timestamp: record.createdAt, model_name: modelName(block.source.model) };
    if (block.kind === "text") {
      steps.push({ ...base, message: block.text });
      continue;
    }
    const value = block.input?.kind === "structured" ? block.input.value : block.input?.text;
    const args = value && typeof value === "object" && !Array.isArray(value) ? value : { input: value };
    const content = block.outcome?.model.map(part => part.kind === "text" ? part.text : `[${part.kind}]`).join("\n");
    steps.push({ ...base, message: "", tool_calls: [{ tool_call_id: block.callId, function_name: block.name, arguments: args }],
      observation: content === undefined ? null : { results: [{ source_call_id: block.callId, content }] } });
  }
  return steps;
}
