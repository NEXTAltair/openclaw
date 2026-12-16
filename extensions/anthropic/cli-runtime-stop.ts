import type { CliBackendExecuteContextV2 } from "openclaw/plugin-sdk/cli-backend";

/** Host-internal, like the forwarded auth credential and not part of the plugin SDK. */
export type ClaudeCliExecuteContext = CliBackendExecuteContextV2 & {
  prepareCredentialUse?: () => Promise<void>;
  /** Host-internal: plugin `before_agent_finalize` review of the answer native is about to stop on. */
  reviewFinalAnswer?: (request: {
    lastAssistantMessage?: string;
    stopHookActive: boolean;
  }) => Promise<{ action: "continue" } | { action: "revise"; reason: string }>;
};
export async function reviewClaudeStop(
  review:
    | ((request: {
        lastAssistantMessage?: string;
        stopHookActive: boolean;
      }) => Promise<{ action: "continue" } | { action: "revise"; reason: string }>)
    | undefined,
  input: Record<string, unknown>,
  signal: AbortSignal,
) {
  if (!review || signal.aborted) {
    return {};
  }
  try {
    const outcome = await review({
      ...(typeof input.last_assistant_message === "string"
        ? { lastAssistantMessage: input.last_assistant_message }
        : {}),
      stopHookActive: input.stop_hook_active === true,
    });
    return outcome.action === "revise" ? { decision: "block", reason: outcome.reason } : {};
  } catch {
    // Review is advisory; failure must not hold the answer back.
    return {};
  }
}
