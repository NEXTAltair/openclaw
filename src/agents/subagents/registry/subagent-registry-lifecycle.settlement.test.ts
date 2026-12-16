import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../../config/io.js";
import type { CallGatewayOptions } from "../../../gateway/call.js";
import { shouldPreserveSubagentForMaintenance } from "./subagent-delivery-state.js";
import {
  createLifecycleControllerFixture,
  createRunEntry,
  readLifecycleRun,
} from "./subagent-registry-lifecycle-controller.test-support.js";
import type { SubagentLifecycleOptions } from "./subagent-registry-lifecycle.js";
import { loadSubagentRegistryFromSqlite } from "./subagent-registry-state.fixture.test-support.js";
import { observeRootWork } from "./subagent-registry.browser-cleanup.test-support.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

vi.mock("../../../config/config.js", { spy: true });
vi.mock("../../../context-engine/init.js", () => ({ ensureContextEnginesInitialized: vi.fn() }));
vi.mock("../../runtime-plugins.js", () => import("../../runtime-plugins.test-support.js"));
beforeEach(() => setRuntimeConfigSnapshot({}));
afterEach(() => clearRuntimeConfigSnapshot());

const completionDeliveryMocks = vi.hoisted(() => ({
  blockSubagentCompletionDelivery: vi.fn(),
  mutateRequesterCompletionBatch: vi.fn(),
  ownersByEntry: new Map<object, Pick<SubagentLifecycleOptions, "runs">>(),
}));

const gatewayMocks = vi.hoisted(() => ({
  callGateway: vi.fn(async (_opts: CallGatewayOptions) => ({})),
}));

const helperMocks = vi.hoisted(() => ({
  persistSubagentSessionTiming: vi.fn(async () => {}),
  safeRemoveAttachmentsDir: vi.fn(async () => {}),
  logAnnounceGiveUp: vi.fn(),
}));

const runtimeMocks = vi.hoisted(() => ({
  log: vi.fn(),
}));

const lifecycleEventMocks = vi.hoisted(() => ({
  emitSessionLifecycleEvent: vi.fn(),
}));

const browserLifecycleCleanupMocks = vi.hoisted(() => ({
  cleanupBrowserSessionsForLifecycleEnd: vi.fn<
    typeof import("../../../browser-lifecycle-cleanup.js").cleanupBrowserSessionsForLifecycleEnd
  >(async () => {}),
}));

const bundleMcpRuntimeMocks = vi.hoisted(() => ({
  retireSessionMcpRuntimeForSessionKey: vi.fn(async () => true),
}));

const internalSessionEffectsMocks = vi.hoisted(() => ({
  removeInternalSessionEffectsSession: vi.fn(async () => {}),
}));

vi.mock("../completion/subagent-completion-admission.store.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../completion/subagent-completion-admission.store.js")
  >()),
  blockSubagentCompletionDelivery: completionDeliveryMocks.blockSubagentCompletionDelivery,
  mutateRequesterCompletionBatch: completionDeliveryMocks.mutateRequesterCompletionBatch,
}));

vi.mock("../../../sessions/session-lifecycle-events.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../sessions/session-lifecycle-events.js")>()),
  emitSessionLifecycleEvent: lifecycleEventMocks.emitSessionLifecycleEvent,
}));

vi.mock("../../../browser-lifecycle-cleanup.js", () => ({
  cleanupBrowserSessionsForLifecycleEnd:
    browserLifecycleCleanupMocks.cleanupBrowserSessionsForLifecycleEnd,
}));

// mock-isolation: Keep process-wide MCP runtime ownership outside lifecycle fixtures.
vi.mock("../../agent-bundle-mcp-tools.js", () => ({
  retireSessionMcpRuntime: bundleMcpRuntimeMocks.retireSessionMcpRuntimeForSessionKey,
}));

vi.mock("../../internal-session-effects.js", () => ({
  removeInternalSessionEffectsSession:
    internalSessionEffectsMocks.removeInternalSessionEffectsSession,
}));

vi.mock("../../../runtime.js", () => ({
  defaultRuntime: {
    log: runtimeMocks.log,
  },
}));

vi.mock("../announce/subagent-announce.js", () => ({
  captureSubagentCompletionReply: vi.fn(async () => undefined),
  runSubagentAnnounceFlow: vi.fn(async () => "retryable" as const),
}));

vi.mock("./subagent-registry-cleanup.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./subagent-registry-cleanup.js")>()),
  resolveDeferredCleanupDecision: () => ({ kind: "give-up", reason: "expiry" }),
}));

// mock-isolation: Lifecycle cases control retry timing, persistence, and attachment cleanup without touching real session files.
vi.mock("./subagent-registry-helpers.js", () => ({
  ANNOUNCE_COMPLETION_HARD_EXPIRY_MS: 30 * 60_000,
  ANNOUNCE_EXPIRY_MS: 5 * 60_000,
  GATEWAY_ADMISSION_RETRY_DELAY_MS: 1_000,
  MIN_ANNOUNCE_RETRY_DELAY_MS: 1_000,
  PROVISIONAL_KILL_RECONCILIATION_MS: 5 * 60_000,
  SESSION_DELIVERY_DEADLINE_MS: 30 * 60_000,
  capFrozenResultText: (text: string) => text.trim(),
  logAnnounceGiveUp: helperMocks.logAnnounceGiveUp,
  persistSubagentSessionTiming: helperMocks.persistSubagentSessionTiming,
  resolveAnnounceRetryDelayMs: (retryCount: number) =>
    Math.min(1_000 * 2 ** Math.max(0, retryCount - 1), 8_000),
  safeRemoveAttachmentsDir: helperMocks.safeRemoveAttachmentsDir,
  shouldRemoveSubagentAttachments: (entry: SubagentRunRecord, cleanup = entry.cleanup) =>
    cleanup === "delete" || !entry.retainAttachmentsOnKeep,
  updateSubagentArchiveAtMs: () => false,
}));

function createLifecycleController(params: Parameters<typeof createLifecycleControllerFixture>[0]) {
  return createLifecycleControllerFixture(params, {
    callGateway: async <T = Record<string, unknown>>(opts: CallGatewayOptions): Promise<T> =>
      (await gatewayMocks.callGateway(opts)) as T,
    cleanupBrowserSessionsForLifecycleEnd:
      browserLifecycleCleanupMocks.cleanupBrowserSessionsForLifecycleEnd,
    ownersByEntry: completionDeliveryMocks.ownersByEntry,
  });
}

describe("suppressed cleanup recovery", () => {
  it.each(["suspended", "failed"] as const)(
    "recovers %s bookkeeping without redelivery, deletion, or plugin authority",
    async (status) => {
      const entry = createRunEntry({
        endedAt: 4_000,
        cleanup: "delete",
        expectsCompletionMessage: true,
        suppressCompletionDelivery: status === "failed" ? true : undefined,
        completion: { required: true, resultText: "retained result", capturedAt: 4_000 },
        delivery: {
          status,
          disposition: status === "suspended" ? "intentional_non_delivery" : "retryable",
          lastError: "authority unavailable",
          ...(status === "suspended" ? { suspendedAt: 4_000 } : {}),
        },
      });
      const maybeWakeRequesterAfterAllChildrenSettled = vi.fn(async () => false);
      const controller = createLifecycleController({
        entry,
        maybeWakeRequesterAfterAllChildrenSettled,
      });
      const delivery = structuredClone(entry.delivery);
      const execution = structuredClone(entry.execution);
      vi.spyOn(controller, "shouldSuppressSessionEffects").mockRejectedValue(
        new Error("Plugin state authority is unavailable"),
      );
      const join = observeRootWork();
      try {
        await controller.recoverSuppressedCleanup(readLifecycleRun(entry), () => {});
        await controller.recoverSuppressedCleanup(readLifecycleRun(entry), () => {});
      } finally {
        await join();
      }
      const saved = readLifecycleRun(entry);
      expect(saved.cleanupCompletedAt).toEqual(expect.any(Number));
      expect(saved.delivery).toEqual(delivery);
      expect(saved.execution).toEqual(execution);
      expect(loadSubagentRegistryFromSqlite().get(entry.runId)?.completion?.resultText).toBe(
        "retained result",
      );
      if (status === "suspended") {
        expect(shouldPreserveSubagentForMaintenance(saved)).toBe(true);
      }
      expect(saved.requesterSettleWake).toBeUndefined();
      expect(controller.options.runSubagentAnnounceFlow).not.toHaveBeenCalled();
      expect(maybeWakeRequesterAfterAllChildrenSettled).not.toHaveBeenCalled();
      expect(gatewayMocks.callGateway).not.toHaveBeenCalled();
    },
  );

  it.each(["running", "yielded", "settling"] as const)("refuses %s recovery", async (state) => {
    const entry = createRunEntry({
      ...(state === "running" ? {} : { endedAt: 4_000 }),
      ...(state === "yielded" ? { pauseReason: "sessions_yield" as const } : {}),
      suppressCompletionDelivery: true,
    });
    const controller = createLifecycleController({ entry });
    if (state === "settling") {
      vi.spyOn(controller, "isTerminalTailActive").mockReturnValue(true);
    }
    await expect(
      controller.recoverSuppressedCleanup(readLifecycleRun(entry), () => {}),
    ).rejects.toThrow("still settling");
    expect(readLifecycleRun(entry).cleanupCompletedAt).toBeUndefined();
  });

  it("refuses unresolved transport debt and revoked caller authority", async () => {
    const entry = createRunEntry({ endedAt: 4_000, delivery: { status: "pending" } });
    const controller = createLifecycleController({ entry });
    await expect(
      controller.recoverSuppressedCleanup(readLifecycleRun(entry), () => {}),
    ).rejects.toThrow("intentional non-delivery");
    await expect(
      controller.recoverSuppressedCleanup(readLifecycleRun(entry), () => {
        throw new Error("caller revoked");
      }),
    ).rejects.toThrow("caller revoked");
    expect(readLifecycleRun(entry).cleanupCompletedAt).toBeUndefined();
  });
});
