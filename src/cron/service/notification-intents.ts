import type { ReplyPayload } from "../../auto-reply/reply-payload.js";
import { normalizeOptionalAgentId, parseAgentSessionKey } from "../../routing/session-key.js";
import { tryResolveCronJobEffectiveAgentId } from "../agent-id.js";
import { hasExplicitCronDeliveryTarget } from "../delivery-target-validation.js";
import {
  resolveCronDeliverySessionKey,
  resolveCronSelectedConversation,
} from "../session-target.js";
import type { CronDelivery, CronJob, CronMessageChannel, CronStoredJob } from "../types.js";

export type CronNotificationRouting = { defaultAgentId?: string };

export function captureCronNotificationRouting(
  rawDefaultAgentId: string | undefined,
  configuredDefaultAgentId: string | undefined,
): CronNotificationRouting {
  const defaultAgentId =
    normalizeOptionalAgentId(rawDefaultAgentId) ??
    normalizeOptionalAgentId(configuredDefaultAgentId);
  return defaultAgentId === undefined ? {} : { defaultAgentId };
}

export type CronNotificationJob = Pick<
  CronStoredJob,
  | "id"
  | "name"
  | "agentId"
  | "sessionTarget"
  | "sessionKey"
  | "sourceConversation"
  | "wakeMode"
  | "owner"
> & {
  /**
   * The selected conversation that receives primary-route and safety notices. `null` marks a
   * selection without a captured generation: notices then fail over to the owning agent, never
   * to the creating conversation or a remembered route.
   */
  deliveryConversation?: CronStoredJob["deliveryConversation"] | null;
  state: Pick<
    CronJob["state"],
    "lastRunAtMs" | "lastFailureAlertAtMs" | "lastFailureNotificationId"
  >;
};

export function cronNotificationJob(job: CronStoredJob): CronNotificationJob {
  const deliveryConversation = resolveCronSelectedConversation(job);
  return {
    id: job.id,
    name: job.name,
    agentId: job.agentId,
    sessionTarget: job.sessionTarget,
    sessionKey: job.sessionKey,
    ...(job.sourceConversation && { sourceConversation: { ...job.sourceConversation } }),
    owner: job.owner ? { ...job.owner } : undefined,
    wakeMode: job.wakeMode,
    ...(deliveryConversation !== undefined
      ? { deliveryConversation: deliveryConversation && { ...deliveryConversation } }
      : {}),
    state: {
      lastRunAtMs: job.state.lastRunAtMs,
      lastFailureAlertAtMs: job.state.lastFailureAlertAtMs,
      lastFailureNotificationId: job.state.lastFailureNotificationId,
    },
  };
}

export function resolveCronNotificationQueueOwner(
  job: CronNotificationJob,
  kind: CronNotificationIntent["kind"],
) {
  // A job with a selected conversation must not fall back into its creating or execution
  // session; its owning agent's main session receives the in-app notice instead.
  if (job.deliveryConversation !== undefined) {
    return { agentId: tryResolveCronJobEffectiveAgentId(job), sessionKey: undefined };
  }
  const owner = kind === "auto-disabled" ? job.owner : undefined;
  const ownerSessionKey = owner?.sessionKey?.trim() || undefined;
  const sessionKey =
    kind === "failure-alert"
      ? resolveCronDeliverySessionKey({
          sessionTarget: job.sessionTarget,
          sessionKey: job.sessionKey,
        })
      : (ownerSessionKey ?? job.sessionKey);
  const agentId =
    normalizeOptionalAgentId(owner?.agentId) ??
    normalizeOptionalAgentId(parseAgentSessionKey(ownerSessionKey)?.agentId) ??
    normalizeOptionalAgentId(job.agentId) ??
    normalizeOptionalAgentId(parseAgentSessionKey(sessionKey)?.agentId);
  return { agentId, sessionKey };
}

export type CronFailureAlertRoute = {
  target?: CronDelivery["target"];
  directPolicy?: CronDelivery["directPolicy"];
  channel: CronMessageChannel;
  to?: string;
  mode?: "announce" | "webhook";
  accountId?: string;
  threadId?: string | number;
  alternateRoute: boolean;
};

export function resolveCronFailureAlertSessionRoute(
  job: CronNotificationJob,
  agentId: string,
  route: Pick<
    CronFailureAlertRoute,
    "mode" | "target" | "channel" | "to" | "accountId" | "threadId"
  >,
) {
  const sessionKey = resolveCronDeliverySessionKey({
    sessionTarget: job.sessionTarget,
    sessionKey: job.sessionKey,
  });
  if (route.mode === "webhook" || hasExplicitCronDeliveryTarget(route)) {
    return { sessionKey };
  }
  const source = job.sourceConversation;
  const sourceKey = source?.sessionKey.trim();
  const sourceAgent = parseAgentSessionKey(sourceKey)?.agentId;
  const owner = job.owner;
  const ownerKey = owner?.sessionKey?.trim();
  const sameAgentOwner =
    ownerKey &&
    (!owner?.agentId || owner.agentId === agentId) &&
    parseAgentSessionKey(ownerKey)?.agentId === agentId;
  if (sourceKey && sourceAgent !== agentId) {
    return { sessionKey };
  }
  if (sourceKey) {
    return {
      sessionKey: sourceKey,
      conversationKey: sourceKey,
      sourceConversation: source,
    };
  }
  if (
    job.sessionTarget === "isolated" &&
    sameAgentOwner &&
    (!sessionKey || sessionKey === ownerKey)
  ) {
    return { sessionKey: ownerKey, conversationKey: ownerKey };
  }
  return { sessionKey };
}

export type ResolvedFailureAlert = CronFailureAlertRoute & {
  after: number;
  cooldownMs: number;
  includeSkipped: boolean;
};

type CronFailureAlertNotification = {
  kind: "failure-alert";
  plainOnly?: true;
  job: CronNotificationJob;
  payload: ReplyPayload;
  runAtMs?: number;
  route: CronFailureAlertRoute;
};

export type CronNotificationIntent = { routing?: CronNotificationRouting } & (
  | {
      kind: "auto-disabled";
      job: CronNotificationJob;
      text: string;
      atMs: number;
      skipRepairAfterPost?: true;
    }
  | {
      kind: "failure-repair";
      job: CronNotificationJob;
      text: string;
      fallback: CronFailureAlertNotification;
    }
  | CronFailureAlertNotification
);
