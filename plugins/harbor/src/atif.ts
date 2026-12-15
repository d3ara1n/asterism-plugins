import { decodeExecution } from "@asterism-app/builtin-api/contracts";
import type { Json, SessionRecord, Usage } from "@asterism-app/sdk/contracts";

export interface TrialUsageSummary {
  readonly requests: number;
  readonly toolCalls: number;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly totalTokens: number | null;
  readonly reasoningTokens: number | null;
  readonly cacheReadTokens: number | null;
  readonly cacheWriteTokens: number | null;
  readonly durationMs: number;
  readonly models: readonly string[];
}

export interface AtifToolCall {
  readonly tool_call_id: string;
  readonly function_name: string;
  readonly arguments: Record<string, unknown>;
}

export interface AtifObservationResult {
  readonly source_call_id: string | null;
  readonly content: string;
}

export interface AtifStepMetrics {
  readonly prompt_tokens?: number;
  readonly completion_tokens?: number;
  readonly cached_tokens?: number;
  readonly extra?: Record<string, unknown>;
}

export interface AtifStep {
  readonly step_id: number;
  readonly timestamp?: string;
  readonly source: "system" | "user" | "agent";
  readonly model_name?: string;
  readonly reasoning_effort?: string;
  readonly message: string;
  readonly reasoning_content?: string;
  readonly tool_calls?: readonly AtifToolCall[];
  readonly observation?: { readonly results: readonly AtifObservationResult[] };
  readonly metrics?: AtifStepMetrics;
  readonly llm_call_count?: number;
}

export interface AtifTrajectory {
  readonly schema_version: "ATIF-v1.8";
  readonly session_id: string;
  readonly agent: {
    readonly name: string;
    readonly version: string;
    readonly model_name?: string;
    readonly extra?: Record<string, unknown>;
  };
  readonly steps: readonly AtifStep[];
  readonly final_metrics: {
    readonly total_prompt_tokens?: number;
    readonly total_completion_tokens?: number;
    readonly total_cached_tokens?: number;
    readonly total_steps: number;
    readonly extra?: Record<string, unknown>;
  };
  readonly extra?: Record<string, unknown>;
}

export interface BuildAtifOptions {
  readonly sessionId: string;
  readonly agentId: string;
  readonly instruction: string;
  readonly agentName: string;
  readonly agentVersion: string;
  readonly modelName: string | null;
  readonly thinking: string | null;
  readonly role: string;
  readonly reason: string;
  readonly records: readonly SessionRecord[];
  readonly endNodeId: string | null;
  readonly durationMs: number;
  readonly resourcesCreated: readonly string[];
}

function normalizeArguments(input: { kind: "structured"; value: Json } | { kind: "freeform"; text: string } | null): Record<string, unknown> {
  if (!input) return {};
  if (input.kind === "freeform") return { input: input.text };
  if (input.value && typeof input.value === "object" && !Array.isArray(input.value)) {
    return input.value as Record<string, unknown>;
  }
  return { input: input.value };
}

function formatToolOutcome(outcome: { kind: string; model: readonly { kind: string; text?: string }[] } | null): string {
  if (!outcome) return "[unsettled tool call]";
  const text = outcome.model.map(part => (part.kind === "text" && typeof part.text === "string" ? part.text : `[${part.kind}]`)).join("\n");
  return text || `[${outcome.kind}]`;
}

/**
 * Summarize model requests, tool calls, and token usage recorded on timeline execution blocks
 * across the primary Agent and any child/subagent resources created during the trial.
 */
export function summarizeTrialUsage(
  records: readonly SessionRecord[],
  endNodeId: string | null,
  durationMs: number,
): TrialUsageSummary {
  const endIndex = endNodeId ? records.findIndex(record => record.id === endNodeId) : records.length - 1;
  const bounded = endIndex >= 0 ? records.slice(0, endIndex + 1) : records;
  const responses = new Map<string, { model: string; usage: Usage | null }>();
  let toolCalls = 0;
  const modelOrder: string[] = [];
  const seenModels = new Set<string>();

  for (const record of bounded) {
    const decoded = decodeExecution(record);
    if (decoded?.status !== "known") continue;
    const block = decoded.data.block;
    if (block.phantom) continue;
    if (block.kind === "toolcall") toolCalls++;
    const key = `${record.source?.resource?.id ?? ""}:${block.responseId}`;
    const existing = responses.get(key);
    const usage = block.completion?.usage ?? existing?.usage ?? null;
    responses.set(key, { model: block.source.model, usage });
    if (block.source.model && !seenModels.has(block.source.model)) {
      seenModels.add(block.source.model);
      modelOrder.push(block.source.model);
    }
  }

  const allResponses = [...responses.values()];
  const sumComplete = (pick: (u: Usage) => number | null): number | null => {
    if (!allResponses.length) return null;
    let total = 0;
    for (const item of allResponses) {
      const value = item.usage ? pick(item.usage) : null;
      if (value === null) return null;
      total += value;
    }
    return total;
  };
  const sumReported = (pick: (u: Usage) => number | null): number | null => {
    let total = 0;
    let count = 0;
    for (const item of allResponses) {
      const value = item.usage ? pick(item.usage) : null;
      if (value !== null) {
        total += value;
        count++;
      }
    }
    return count > 0 ? total : null;
  };

  return {
    requests: allResponses.length,
    toolCalls,
    inputTokens: sumComplete(u => u.input),
    outputTokens: sumComplete(u => u.output),
    totalTokens: sumComplete(u => u.total),
    reasoningTokens: sumReported(u => u.reasoning),
    cacheReadTokens: sumReported(u => u.cacheRead),
    cacheWriteTokens: sumReported(u => u.cacheWrite),
    durationMs: Math.max(0, Math.round(durationMs)),
    models: modelOrder,
  };
}

/**
 * Materialize an ATIF-v1.8 trajectory from native Asterism execution records.
 * Groups blocks belonging to the same model responseId into one coherent agent step while preserving
 * reasoning content, tool calls, observations, per-turn token counts, and session-wide usage totals.
 */
export function buildAtifTrajectory(options: BuildAtifOptions): { trajectory: AtifTrajectory; usage: TrialUsageSummary } {
  const endIndex = options.endNodeId ? options.records.findIndex(record => record.id === options.endNodeId) : options.records.length - 1;
  const bounded = endIndex >= 0 ? options.records.slice(0, endIndex + 1) : options.records;
  const usage = summarizeTrialUsage(options.records, options.endNodeId, options.durationMs);

  const steps: AtifStep[] = [{
    step_id: 1,
    source: "user",
    message: options.instruction,
  }];

  interface PendingTurn {
    responseId: string;
    timestamp: string;
    modelName: string;
    texts: string[];
    reasonings: string[];
    toolCalls: AtifToolCall[];
    observations: AtifObservationResult[];
    metrics?: AtifStepMetrics;
  }

  let current: PendingTurn | null = null;
  const flush = () => {
    if (!current) return;
    const message = current.texts.join("\n\n");
    const reasoning = current.reasonings.join("\n\n").trim();
    const step: AtifStep = {
      step_id: steps.length + 1,
      timestamp: current.timestamp,
      source: "agent",
      model_name: options.modelName ?? current.modelName,
      ...(options.thinking ? { reasoning_effort: options.thinking } : {}),
      message,
      ...(reasoning ? { reasoning_content: reasoning } : {}),
      ...(current.toolCalls.length ? { tool_calls: current.toolCalls } : {}),
      ...(current.observations.length ? { observation: { results: current.observations } } : {}),
      ...(current.metrics ? { metrics: current.metrics } : {}),
      llm_call_count: 1,
    };
    steps.push(step);
    current = null;
  };

  for (const record of bounded) {
    if (record.source?.resource?.id !== options.agentId) continue;
    const decoded = decodeExecution(record);
    if (decoded?.status !== "known") continue;
    const block = decoded.data.block;
    if (block.phantom) continue;

    if (!current || current.responseId !== block.responseId) {
      flush();
      current = {
        responseId: block.responseId,
        timestamp: record.createdAt,
        modelName: block.source.model,
        texts: [],
        reasonings: [],
        toolCalls: [],
        observations: [],
      };
    }

    if (block.kind === "text") {
      if (block.text) current.texts.push(block.text);
    } else if (block.kind === "thinking") {
      const content = block.text || block.summary;
      if (content) current.reasonings.push(content);
    } else if (block.kind === "toolcall") {
      current.toolCalls.push({
        tool_call_id: block.callId,
        function_name: block.name,
        arguments: normalizeArguments(block.input),
      });
      current.observations.push({
        source_call_id: block.callId,
        content: formatToolOutcome(block.outcome),
      });
    }

    const stepUsage = block.completion?.usage;
    if (stepUsage) {
      const metrics: Record<string, unknown> = {};
      if (stepUsage.input !== null) metrics.prompt_tokens = stepUsage.input;
      if (stepUsage.output !== null) metrics.completion_tokens = stepUsage.output;
      if (stepUsage.cacheRead !== null) metrics.cached_tokens = stepUsage.cacheRead;
      const extra: Record<string, unknown> = {};
      if (stepUsage.reasoning !== null) extra.reasoning_tokens = stepUsage.reasoning;
      if (stepUsage.cacheWrite !== null) extra.cache_write_tokens = stepUsage.cacheWrite;
      if (stepUsage.total !== null) extra.total_tokens = stepUsage.total;
      if (Object.keys(extra).length) metrics.extra = extra;
      if (Object.keys(metrics).length) current.metrics = metrics as AtifStepMetrics;
    }
  }
  flush();

  const resolvedModel = options.modelName ?? usage.models[0] ?? undefined;
  const finalExtra: Record<string, unknown> = {
    total_requests: usage.requests,
    total_tool_calls: usage.toolCalls,
    duration_ms: usage.durationMs,
    reason: options.reason,
    resources_created: [...options.resourcesCreated],
  };
  if (usage.reasoningTokens !== null) finalExtra.total_reasoning_tokens = usage.reasoningTokens;
  if (usage.cacheWriteTokens !== null) finalExtra.total_cache_write_tokens = usage.cacheWriteTokens;

  const trajectory: AtifTrajectory = {
    schema_version: "ATIF-v1.8",
    session_id: options.sessionId,
    agent: {
      name: options.agentName,
      version: options.agentVersion,
      ...(resolvedModel ? { model_name: resolvedModel } : {}),
      extra: {
        role: options.role,
        ...(options.thinking ? { thinking: options.thinking } : {}),
      },
    },
    steps,
    final_metrics: {
      ...(usage.inputTokens !== null ? { total_prompt_tokens: usage.inputTokens } : {}),
      ...(usage.outputTokens !== null ? { total_completion_tokens: usage.outputTokens } : {}),
      ...(usage.cacheReadTokens !== null ? { total_cached_tokens: usage.cacheReadTokens } : {}),
      total_steps: steps.length,
      extra: finalExtra,
    },
    extra: {
      harness: "asterism",
      models_observed: [...usage.models],
    },
  };
  return { trajectory, usage };
}
