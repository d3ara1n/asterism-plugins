import { decodeExecution } from "@asterism-app/builtin-api/contracts";
import type { Json, SessionRecord } from "@asterism-app/sdk/contracts";
import type { SessionUsageSummary } from "@asterism-app/sdk/runtime";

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
    readonly total_cost_usd?: number;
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
  readonly usage: SessionUsageSummary;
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
 * Materialize an ATIF-v1.8 trajectory from native Asterism execution records.
 * Groups blocks belonging to the same model responseId into one coherent agent step while preserving
 * reasoning content, tool calls, observations, per-turn token counts, and session-wide totals (including subagents).
 */
export function buildAtifTrajectory(options: BuildAtifOptions): AtifTrajectory {
  const endIndex = options.endNodeId ? options.records.findIndex(record => record.id === options.endNodeId) : options.records.length - 1;
  const bounded = endIndex >= 0 ? options.records.slice(0, endIndex + 1) : options.records;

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

    const usage = block.completion?.usage;
    if (usage) {
      const metrics: Record<string, unknown> = {};
      if (usage.input !== null) metrics.prompt_tokens = usage.input;
      if (usage.output !== null) metrics.completion_tokens = usage.output;
      if (usage.cacheRead !== null) metrics.cached_tokens = usage.cacheRead;
      const extra: Record<string, unknown> = {};
      if (usage.reasoning !== null) extra.reasoning_tokens = usage.reasoning;
      if (usage.cacheWrite !== null) extra.cache_write_tokens = usage.cacheWrite;
      if (usage.total !== null) extra.total_tokens = usage.total;
      if (Object.keys(extra).length) metrics.extra = extra;
      if (Object.keys(metrics).length) current.metrics = metrics as AtifStepMetrics;
    }
  }
  flush();

  const resolvedModel = options.modelName ?? options.usage.models[0] ?? undefined;
  const finalExtra: Record<string, unknown> = {
    total_requests: options.usage.requests,
    total_tool_calls: options.usage.toolCalls,
    duration_ms: options.usage.durationMs,
    reason: options.reason,
    resources_created: [...options.resourcesCreated],
  };
  if (options.usage.reasoningTokens !== null) finalExtra.total_reasoning_tokens = options.usage.reasoningTokens;
  if (options.usage.cacheWriteTokens !== null) finalExtra.total_cache_write_tokens = options.usage.cacheWriteTokens;

  return {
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
      ...(options.usage.inputTokens !== null ? { total_prompt_tokens: options.usage.inputTokens } : {}),
      ...(options.usage.outputTokens !== null ? { total_completion_tokens: options.usage.outputTokens } : {}),
      ...(options.usage.cacheReadTokens !== null ? { total_cached_tokens: options.usage.cacheReadTokens } : {}),
      ...(options.usage.costUsd !== null ? { total_cost_usd: options.usage.costUsd } : {}),
      total_steps: steps.length,
      extra: finalExtra,
    },
    extra: {
      harness: "asterism",
      models_observed: [...options.usage.models],
    },
  };
}
