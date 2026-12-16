import { expect, it, vi } from "vitest";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createSubagentRunRecord } from "../subagent-test-fixtures.test-helpers.js";
import { subagentRuns } from "../subagents/registry/subagent-registry-memory.js";
import { persistRegistryFixture } from "../subagents/registry/subagent-registry-state.fixture.test-support.js";
import { clearSubagentRunsReadCacheForTest } from "../subagents/registry/subagent-registry-state.js";
import { createSubagentsTool } from "./subagents-tool.js";

const ownerKey = "agent:main:main";
const createRun = (overrides: Parameters<typeof createSubagentRunRecord>[0]) =>
  createSubagentRunRecord({
    childSessionKey: `agent:main:subagent:${overrides.runId}`,
    requesterSessionKey: ownerKey,
    requesterAgentId: "main",
    ...overrides,
  });
const persistedRun = (overrides: Parameters<typeof createRun>[0]) =>
  createRun({
    generation: 1,
    completion: { required: false },
    delivery: { status: "not_required" },
    ...overrides,
  });
const createTool = () => createSubagentsTool({ agentSessionKey: ownerKey, config: {} });
const withRegistry = (run: () => Promise<void>, persisted = false) =>
  withOpenClawTestState(
    {
      scenario: "minimal",
      ...(persisted ? { env: { OPENCLAW_TEST_READ_SUBAGENT_RUNS_FROM_SQLITE: "1" } } : {}),
    },
    async () => {
      try {
        await run();
      } finally {
        vi.restoreAllMocks();
        vi.useRealTimers();
        subagentRuns.clear();
        clearSubagentRunsReadCacheForTest();
      }
    },
  );

it("lists the persisted pause age of a yielded leaf, never of a parent with a persisted-only announced child", async () => {
  await withRegistry(async () => {
    const now = Date.UTC(2026, 9, 5, 12, 0, 0);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    const pausedAt = now - (43 * 3_600_000 + 12 * 60_000);
    const pausedRun = (runId: string) =>
      persistedRun({
        runId,
        pauseReason: "sessions_yield",
        execution: { status: "terminal", startedAt: pausedAt - 60_000, endedAt: pausedAt },
      });
    const leaf = pausedRun("parked-leaf");
    const orchestrator = pausedRun("waiting-orchestrator");
    const announcedChild = persistedRun({
      runId: "announced-child",
      requesterSessionKey: orchestrator.childSessionKey,
      expectsCompletionMessage: true,
      execution: { status: "running", startedAt: now - 60_000 },
    });
    persistRegistryFixture(
      new Map([leaf, orchestrator, announcedChild].map((run) => [run.runId, run])),
    );
    clearSubagentRunsReadCacheForTest();
    const tool = createTool();
    const list = await tool.execute("list", { action: "list", recentMinutes: 60 });
    const details = list.details as {
      active: Array<{ runId: string; pausedForMs?: number }>;
      text: string;
    };
    const listed = details.active.find((run) => run.runId === leaf.runId);
    expect(listed?.pausedForMs).toBe(43 * 3_600_000 + 12 * 60_000);
    expect(details.text).toContain("waiting for external continuation, paused 1d 19h");
    expect(details.active.find((run) => run.runId === orchestrator.runId)).not.toHaveProperty(
      "pausedForMs",
    );
  }, true);
});

it("recovers only controlled intentional non-delivery through the tool without changing delivery", async () => {
  await withRegistry(async () => {
    const run = createRun({
      runId: "suppressed-cleanup",
      generation: 1,
      execution: {
        status: "terminal",
        startedAt: 1_000,
        endedAt: 2_000,
        outcome: { status: "ok" },
      },
      suppressCompletionDelivery: true,
      completion: { required: true, resultText: "retained result", capturedAt: 2_000 },
      delivery: { status: "suspended", disposition: "intentional_non_delivery" },
    });
    subagentRuns.set(run.runId, run);
    const tool = createTool();
    expect(
      (await tool.execute("cleanup", { action: "cleanup", runId: run.runId })).details,
    ).toMatchObject({
      status: "ok",
      cleanupStatus: "completed",
      deliveryStatus: "suspended",
    });
    expect(subagentRuns.get(run.runId)).toMatchObject({
      cleanupCompletedAt: expect.any(Number),
      delivery: run.delivery,
      completion: run.completion,
    });
    const forbidden = createRun({
      ...run,
      runId: "uncontrolled",
      requesterSessionKey: "agent:main:other",
    });
    subagentRuns.set(forbidden.runId, forbidden);
    expect(
      (await tool.execute("cleanup", { action: "cleanup", runId: forbidden.runId })).details,
    ).toMatchObject({ status: "forbidden" });
    expect(subagentRuns.get(forbidden.runId)?.cleanupCompletedAt).toBeUndefined();
  });
});
