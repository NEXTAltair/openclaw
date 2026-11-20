import { sanitizeRunStatusText } from "../../agents/run-status-text.js";
import type { ControlledSubagentRunsReadContext } from "../../agents/subagents/registry/subagent-control-scope.js";
import type { SubagentExecutionObservation } from "../../agents/subagents/registry/subagent-execution-observation.js";
import {
  hasSubagentRunEnded,
  isYieldedSubagentRun,
} from "../../agents/subagents/registry/subagent-run-liveness.js";
import { resolveSubagentCleanupStatus } from "../../agents/subagents/registry/subagent-session-metrics.js";
import { formatDurationCompact } from "../../infra/format-time/format-duration.ts";
import { formatRunLabel } from "./subagents-utils.js";

const WAIT_LABELS = new Map([
  ["approval", "approval"],
  ["user_input", "input"],
  ["agent_messages", "agent messages"],
  ["children", "child tasks"],
]);

export function formatExecutionObservation(observation: SubagentExecutionObservation): string {
  switch (observation.state) {
    case "running": {
      const tool = sanitizeRunStatusText(observation.currentTool?.name, { maxChars: 60 });
      return tool ? `running ${tool}` : "running";
    }
    case "queued":
      return "queued";
    case "waiting":
      return `waiting for ${WAIT_LABELS.get(observation.wait?.kind ?? "") ?? "external work"}`;
    case "finished":
      return "finished";
    default:
      return "current activity unavailable";
  }
}

export function buildSubagentsStatusLine(params: {
  context: ControlledSubagentRunsReadContext;
  verboseEnabled: boolean;
}): string | undefined {
  const { context, verboseEnabled } = params;
  if (context.runs.length === 0) {
    return undefined;
  }
  const now = Date.now();
  const relevantRuns = context.runs.filter(
    (entry) =>
      context.list.view.active.includes(entry) ||
      resolveSubagentCleanupStatus(entry) === "pending" ||
      entry.delivery?.status === "suspended",
  );
  // A finished parent still waiting on executing children is active work, not settlement debt.
  // Ended children that only await delivery or cleanup leave the parent in settlement.
  const settling = relevantRuns.filter(
    (entry) =>
      hasSubagentRunEnded(entry) &&
      !isYieldedSubagentRun(entry) &&
      (context.list.activeDescendants.get(entry.childSessionKey) ?? 0) === 0,
  );
  const pending = settling.filter(
    (entry) => resolveSubagentCleanupStatus(entry) === "pending",
  ).length;
  const held = relevantRuns.filter((entry) => entry.delivery?.status === "suspended").length;
  const active = relevantRuns.length - settling.length;
  const done = context.runs.filter(
    (entry) => !relevantRuns.includes(entry) && hasSubagentRunEnded(entry),
  ).length;
  if (relevantRuns.length === 0) {
    return verboseEnabled && done > 0 ? `🤖 Subagents: 0 active · ${done} done` : undefined;
  }
  const detailLines = relevantRuns.slice(0, 3).map((entry) => {
    const pendingDescendants = context.list.pendingDescendants.get(entry.childSessionKey) ?? 0;
    const startedAt = entry.execution.startedAt ?? entry.sessionStartedAt ?? entry.createdAt;
    const durationMs = Math.max(
      0,
      (entry.execution.endedAt && pendingDescendants === 0 ? entry.execution.endedAt : now) -
        startedAt,
    );
    const duration = formatDurationCompact(durationMs, { spaced: true }) ?? "0s";
    const label = formatRunLabel(entry, { maxLength: 56 });
    const executionText = formatExecutionObservation(context.getExecutionObservation(entry));
    const settlementText =
      hasSubagentRunEnded(entry) && !isYieldedSubagentRun(entry)
        ? ` · delivery ${entry.delivery?.status ?? "unknown"}${entry.delivery?.disposition ? ` (${entry.delivery.disposition})` : ""} · cleanup ${resolveSubagentCleanupStatus(entry)}`
        : "";
    const descendantText =
      pendingDescendants > 0
        ? ` · ${pendingDescendants} child${pendingDescendants === 1 ? "" : "ren"} pending`
        : "";
    return `  • ${label} · ${duration} · ${executionText}${settlementText}${descendantText}`;
  });

  const summary = `🤖 Subagents: ${active} active${pending > 0 ? ` · ${pending} settlement pending` : ""}${held > 0 ? ` · ${held} delivery held` : ""}${done > 0 ? ` · ${done} done` : ""}`;
  return [summary, ...detailLines].join("\n");
}
