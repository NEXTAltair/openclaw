import { AsyncLocalStorage } from "node:async_hooks";
import type { CliBackendUserInputResult } from "../../plugins/cli-backend.types.js";
import { runAgentHarnessBeforeAgentFinalizeHook } from "../harness/lifecycle-hook-helpers.js";
import type { PreparedCliRunContext } from "./types.js";

function makeFinalizeReview(params: {
  context: PreparedCliRunContext;
  cwd: string;
}) {
  const run = params.context.params;
  return AsyncLocalStorage.bind(
    async (request: { lastAssistantMessage?: string; stopHookActive: boolean }) => {
      const outcome = await runAgentHarnessBeforeAgentFinalizeHook({
        event: {
          runId: run.runId,
          sessionId: run.sessionId,
          ...(run.sessionKey ? { sessionKey: run.sessionKey } : {}),
          provider: run.provider,
          model: params.context.normalizedModel,
          cwd: params.cwd,
          stopHookActive: request.stopHookActive,
          ...(request.lastAssistantMessage
            ? { lastAssistantMessage: request.lastAssistantMessage }
            : {}),
        },
        ctx: {
          ...(run.agentId ? { agentId: run.agentId } : {}),
          sessionId: run.sessionId,
          ...(run.sessionKey ? { sessionKey: run.sessionKey } : {}),
          runId: run.runId,
          workspaceDir: params.context.workspaceDir,
          modelId: params.context.normalizedModel,
        },
      });
      return outcome.action === "revise"
        ? { action: "revise" as const, reason: outcome.reason }
        : { action: "continue" as const };
    },
  );
}

export function cancelUserInput(message: string): CliBackendUserInputResult {
  return { status: "cancelled", message };
}

export function createFinalizeReview(params: Parameters<typeof makeFinalizeReview>[0]) {
  return { reviewFinalAnswer: makeFinalizeReview(params) };
}
