import { AgentToolReport, agentChangeReportType } from "@asterism-app/builtin-api/contracts";
import { present } from "@asterism-app/sdk/contracts";
import { defineModule, definePlugin, implementTool } from "@asterism-app/sdk/runtime";
import { applyPatch, summarize } from "./apply.ts";
import { ApplyPatch, namespace } from "./contract.ts";

const tool = implementTool(ApplyPatch, {
  async call(directory, text, { signal }) {
    const { changes, ...result } = await applyPatch(directory.path, text, signal);
    if ((result.kind === "succeeded" || result.kind === "partial") && changes?.length) return {
      ...result, reports: changes.map(change => present(AgentToolReport, { ...change, type: agentChangeReportType })),
    };
    return result;
  },
  toModel: summarize,
});

export default definePlugin({ namespace, modules: [defineModule(() => ({ tools: [tool] }))] });
