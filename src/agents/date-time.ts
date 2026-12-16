import { execFileSync } from "node:child_process";
import { resolveDateTimestampMs } from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { PersistedUserTurnMessage } from "../sessions/user-turn-input.types.js";
import { formatZonedTimestamp, resolveReportedTimeZone } from "../infra/format-time/format-datetime.js";
import { formatDurationCompact } from "../infra/format-time/format-duration.js";
import { normalizeInputProvenance } from "../sessions/input-provenance.js";

type ResolvedTimeFormat = "12" | "24";

let cachedTimeFormat: ResolvedTimeFormat | undefined;
let dateStampFormatter: { timeZone: string; formatter: Intl.DateTimeFormat } | undefined;
let userTimeFormatter:
  | { timeZone: string; format: ResolvedTimeFormat; formatter: Intl.DateTimeFormat }
  | undefined;

export function resolveUserTimezone(configured?: string): string {
  const trimmed = configured?.trim();
  if (trimmed) {
    try {
      getDateStampFormatter(trimmed);
      return trimmed;
    } catch {}
  }
  const host = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return host?.trim() || "UTC";
}

export function resolveUserTimeFormat(preference?: "auto" | "12" | "24"): ResolvedTimeFormat {
  if (preference === "12" || preference === "24") {
    return preference;
  }
  if (cachedTimeFormat) {
    return cachedTimeFormat;
  }
  cachedTimeFormat = detectSystemTimeFormat() ? "24" : "12";
  return cachedTimeFormat;
}

function getDateStampFormatter(timeZone: string): Intl.DateTimeFormat {
  if (dateStampFormatter?.timeZone === timeZone) {
    return dateStampFormatter.formatter;
  }
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  dateStampFormatter = { timeZone, formatter };
  return formatter;
}

export function formatDateStamp(nowMs: number, timeZone: string): string {
  const timestampMs = resolveDateTimestampMs(nowMs);
  const date = new Date(timestampMs);
  const parts = getDateStampFormatter(timeZone).formatToParts(date);
  const year = parts.find((part) => part.type === "year")?.value;
  const month = parts.find((part) => part.type === "month")?.value;
  const day = parts.find((part) => part.type === "day")?.value;
  return `${year}-${month}-${day}`;
}

export const TEMPORAL_CONTEXT_HEADING = "## Temporal Context";

export function readSenderArrival(message?: PersistedUserTurnMessage) {
  const timezone = resolveReportedTimeZone(
    asOptionalRecord(message?.["__openclaw"]?.transport)?.senderTimeZone,
  );
  return timezone && message ? { timezone, timestamp: message.timestamp } : undefined;
}

export type TemporalContextSnapshotParams = {
  configuredTimezone?: string;
  userMessage?: PersistedUserTurnMessage;
  sessionStatusAvailable: boolean;
  /** The observation clock used for this prompt build. Defaults to Date.now(). */
  observationTimestampMs?: number;
  /** Trusted admission/event time for the current real-user message. */
  currentUserTimestampMs?: number;
  /** Trusted event time for the previous real-user message. */
  previousUserTimestampMs?: number;
  /** Host-owned message metadata; never parse timestamps from message text. */
  conversation?: { currentMessage?: unknown; history: readonly unknown[] };
};

/** Read a trusted timestamp field without inspecting message content. */
export function resolveTrustedMessageTimestampMs(message: unknown): number | undefined {
  if (!message || typeof message !== "object") {
    return undefined;
  }
  const timestamp = (message as { timestamp?: unknown }).timestamp;
  // Agent transcript timestamps are milliseconds, unlike raw connector timestamps.
  return typeof timestamp === "number" && Number.isFinite(new Date(timestamp).getTime())
    ? timestamp
    : undefined;
}

/** True only for user-role messages eligible to establish human conversation time. */
export function isRealHumanUserMessage(message: unknown): boolean {
  if (!message || typeof message !== "object") {
    return false;
  }
  const record = message as Record<string, unknown>;
  if (
    record.role !== "user" ||
    record.display === false ||
    record.excludeFromContext === true ||
    Boolean(record.operatorMessage)
  ) {
    return false;
  }
  const provenance = normalizeInputProvenance(record.provenance);
  return record.provenance === undefined || provenance?.kind === "external_user";
}

/** Return the latest eligible user event strictly before the current event. */
export function resolvePreviousRealUserTimestampMs(
  messages: readonly unknown[],
  currentUserTimestampMs?: number,
): number | undefined {
  const current =
    typeof currentUserTimestampMs === "number" && Number.isSafeInteger(currentUserTimestampMs)
      ? currentUserTimestampMs
      : undefined;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (!isRealHumanUserMessage(message)) {
      continue;
    }
    const timestampMs = resolveTrustedMessageTimestampMs(message);
    // A missing or reversed latest event must not silently select an older user.
    return timestampMs !== undefined && (current === undefined || timestampMs < current)
      ? timestampMs
      : undefined;
  }
  return undefined;
}

/** Original-metadata time of the human turn before an admitted human turn. */
export function resolvePreviousHumanTurnTimestampMs(
  currentMessage: unknown,
  history: () => readonly unknown[],
): number | undefined {
  const currentUserTimestampMs = isRealHumanUserMessage(currentMessage)
    ? resolveTrustedMessageTimestampMs(currentMessage)
    : undefined;
  return currentUserTimestampMs === undefined
    ? undefined
    : resolvePreviousRealUserTimestampMs(history(), currentUserTimestampMs);
}

function formatTrustedTemporalTimestamp(timestampMs: number, timeZone: string): string | undefined {
  return formatZonedTimestamp(new Date(timestampMs), {
    timeZone,
    displaySeconds: true,
    displayWeekday: true,
  });
}

/** Build a bounded current-turn temporal snapshot from trusted clocks and event metadata. */
export function buildTemporalContextText(params: TemporalContextSnapshotParams): string {
  const arrival = readSenderArrival(params.userMessage);
  const userTimezone = arrival?.timezone ?? resolveUserTimezone(params.configuredTimezone);
  const observationTimestampMs =
    typeof params.observationTimestampMs === "number" &&
    Number.isSafeInteger(params.observationTimestampMs)
      ? params.observationTimestampMs
      : Date.now();
  const currentTimestamp = params.conversation
    ? isRealHumanUserMessage(params.conversation.currentMessage)
      ? resolveTrustedMessageTimestampMs(params.conversation.currentMessage)
      : undefined
    : params.currentUserTimestampMs;
  const currentUserTimestampMs =
    typeof currentTimestamp === "number" &&
    Number.isSafeInteger(currentTimestamp) &&
    currentTimestamp <= observationTimestampMs
      ? currentTimestamp
      : undefined;
  const previousTimestamp = params.conversation
    ? currentUserTimestampMs === undefined
      ? undefined
      : resolvePreviousRealUserTimestampMs(params.conversation.history, currentUserTimestampMs)
    : params.previousUserTimestampMs;
  const previousUserTimestampMs =
    typeof previousTimestamp === "number" &&
    Number.isSafeInteger(previousTimestamp) &&
    previousTimestamp <= observationTimestampMs &&
    currentUserTimestampMs !== undefined &&
    previousTimestamp < currentUserTimestampMs
      ? previousTimestamp
      : undefined;
  const observationTime = formatTrustedTemporalTimestamp(observationTimestampMs, userTimezone);
  const currentUserTime =
    currentUserTimestampMs !== undefined
      ? formatTrustedTemporalTimestamp(currentUserTimestampMs, userTimezone)
      : undefined;
  const previousUserTime =
    previousUserTimestampMs !== undefined
      ? formatTrustedTemporalTimestamp(previousUserTimestampMs, userTimezone)
      : undefined;
  const lines = [
    TEMPORAL_CONTEXT_HEADING,
    `Current date: ${formatDateStamp(arrival?.timestamp ?? observationTimestampMs, userTimezone)}`,
    `Time zone: ${userTimezone}`,
    ...(arrival ? ["This is the sender's date at message arrival. Interpret relative dates from this day."] : []),
    ...(observationTime ? [`Current time: ${observationTime} (observation clock)`] : []),
    `Current user message: ${currentUserTime ? `${currentUserTime} (event time)` : "unavailable (not a human turn or missing/invalid timestamp)"}`,
    ...(currentUserTimestampMs !== undefined
      ? [
          `Message age at observation: ${formatDurationCompact(observationTimestampMs - currentUserTimestampMs, { spaced: true }) ?? "0s"}`,
        ]
      : []),
    `Previous user message: ${previousUserTime ? `${previousUserTime} (event time; available history)` : "unavailable in available history"}`,
    ...(currentUserTimestampMs !== undefined && previousUserTimestampMs !== undefined
      ? [
          `Elapsed since previous user message: ${formatDurationCompact(currentUserTimestampMs - previousUserTimestampMs, { spaced: true })}`,
        ]
      : []),
    ...(params.sessionStatusAvailable ? ["For the exact current time, use `session_status`."] : []),
  ];
  return lines.join("\n");
}

function normalizeTimestamp(
  raw: unknown,
): { timestampMs: number; timestampUtc: string } | undefined {
  if (raw == null) {
    return undefined;
  }
  let timestampMs: number | undefined;

  if (raw instanceof Date) {
    timestampMs = raw.getTime();
  } else if (typeof raw === "number" && Number.isFinite(raw)) {
    timestampMs = raw < 1_000_000_000_000 ? Math.round(raw * 1000) : Math.round(raw);
  } else if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) {
      return undefined;
    }
    if (/^\d+(\.\d+)?$/.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isFinite(num)) {
        timestampMs = Math.round(num * (trimmed.includes(".") || trimmed.length < 13 ? 1000 : 1));
      }
    } else {
      const parsed = Date.parse(trimmed);
      if (!Number.isNaN(parsed)) {
        timestampMs = parsed;
      }
    }
  }

  if (timestampMs === undefined || !Number.isSafeInteger(timestampMs)) {
    return undefined;
  }
  try {
    return { timestampMs, timestampUtc: new Date(timestampMs).toISOString() };
  } catch {
    return undefined;
  }
}

export function withNormalizedTimestamp<T extends Record<string, unknown>>(
  value: T,
  rawTimestamp: unknown,
): T & { timestampMs?: number; timestampUtc?: string } {
  const normalized = normalizeTimestamp(rawTimestamp);
  if (!normalized) {
    return value;
  }
  return {
    ...value,
    timestampMs:
      typeof value.timestampMs === "number" && Number.isFinite(value.timestampMs)
        ? value.timestampMs
        : normalized.timestampMs,
    timestampUtc:
      typeof value.timestampUtc === "string" && value.timestampUtc.trim()
        ? value.timestampUtc
        : normalized.timestampUtc,
  };
}

function detectSystemTimeFormat(): boolean {
  try {
    if (process.platform === "darwin") {
      const result = execFileSync("defaults", ["read", "-g", "AppleICUForce24HourTime"], {
        encoding: "utf8",
        timeout: 500,
        stdio: ["pipe", "pipe", "pipe"],
      }).trim();
      if (result === "1" || result === "0") {
        return result === "1";
      }
    } else if (process.platform === "win32") {
      const result = execFileSync(
        "powershell",
        ["-Command", "(Get-Culture).DateTimeFormat.ShortTimePattern"],
        { encoding: "utf8", timeout: 1000 },
      ).trim();
      if (result.startsWith("H") || result.startsWith("h")) {
        return result.startsWith("H");
      }
    }
  } catch {}

  const formatter = new Intl.DateTimeFormat(undefined, { hour: "numeric" });
  return formatter.resolvedOptions().hour12 === false;
}

function ordinalSuffix(day: number): string {
  if (day >= 11 && day <= 13) {
    return "th";
  }
  return ["th", "st", "nd", "rd"][day % 10] ?? "th";
}

export function formatUserTime(
  date: Date,
  timeZone: string,
  format: ResolvedTimeFormat,
): string | undefined {
  const use24Hour = format === "24";
  try {
    let formatter =
      userTimeFormatter?.timeZone === timeZone && userTimeFormatter.format === format
        ? userTimeFormatter.formatter
        : undefined;
    if (!formatter) {
      formatter = new Intl.DateTimeFormat("en-US", {
        timeZone,
        weekday: "long",
        year: "numeric",
        month: "long",
        day: "numeric",
        hour: use24Hour ? "2-digit" : "numeric",
        minute: "2-digit",
        hourCycle: use24Hour ? "h23" : "h12",
      });
      userTimeFormatter = { timeZone, format, formatter };
    }
    const parts = formatter.formatToParts(date);
    const map: Record<string, string> = {};
    for (const part of parts) {
      if (part.type !== "literal") {
        map[part.type] = part.value;
      }
    }
    if (!map.weekday || !map.year || !map.month || !map.day || !map.hour || !map.minute) {
      return undefined;
    }
    const dayNum = Number.parseInt(map.day, 10);
    const suffix = ordinalSuffix(dayNum);
    const timePart = use24Hour
      ? `${map.hour}:${map.minute}`
      : `${map.hour}:${map.minute} ${map.dayPeriod}`;
    return `${map.weekday}, ${map.month} ${dayNum}${suffix}, ${map.year} - ${timePart}`;
  } catch {
    return undefined;
  }
}
