import {
  InMemoryRunStore,
  InMemoryTicketCostStore,
  MAX_COSTED_TICKETS,
  type Run,
  type RunStore,
  type TicketCostStore,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  BUILD_RETRY_MS,
  COST_FULL_READ_MS,
  FILL_REUSE_MS,
  MAX_COST_BUILD_RUNS,
  MAX_COST_FILLS,
  TicketCosts,
  recordCostsOnRunEnd,
} from "./ticket-costs";

const usage = {
  inputTokens: 100,
  outputTokens: 10,
  cacheReadTokens: 20,
  cacheWriteTokens: 5,
  turns: 1,
  wallMs: 1000,
};
let clock = new Date("2026-12-01T12:00:00.000Z");
const now = () => clock;

async function setup(over: { store?: TicketCostStore; runs?: RunStore } = {}) {
  const raw = over.runs ?? new InMemoryRunStore();
  const store = over.store ?? new InMemoryTicketCostStore(now);
  const costs = new TicketCosts(store, raw, now);
  const runs = recordCostsOnRunEnd(raw, costs, now);
  const start = (ticketId: string | null, provider: Run["route"]["provider"] = "claude-sub") =>
    raw.create({
      projectId: "ai",
      ticketId,
      step: "refine",
      route: { harness: "claude-code", provider, model: "sonnet" },
      tier: null,
      deadline: null,
      prompt: "p",
    });
  const end = (run: Run, costUsd: number | null, on: RunStore = runs) =>
    on.update(
      run.id,
      { status: "succeeded", endedAt: "2026-12-01T11:00:00.000Z", costUsd, usage },
      ["queued"],
    );
  return { raw, store, costs, runs, start, end };
}

describe("ticket costs (AI-455)", () => {
  beforeEach(() => {
    clock = new Date("2026-12-01T12:00:00.000Z");
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  it("GivenATaskEndsWithNoEndTime_WhenTheWriteLands_ThenItGetsOneAndTheBuildCountsIt", async () => {
    const { raw, runs, start, end } = await setup();
    await end(await start("t1"), 2);
    const failed = await start("t1");
    const ended = await runs.update(failed.id, { status: "failed", error: "x" }, ["queued"]);
    expect(ended.endedAt).toBe(now().toISOString());

    // A fresh store, as at a project's first read: the build finds both tasks by their end time.
    const rebuilt = new TicketCosts(new InMemoryTicketCostStore(now), raw, now);
    const { byTicket, complete } = await rebuilt.forProject("ai");
    expect(complete).toBe(true);
    expect(byTicket.get("t1")).toMatchObject({ completedRuns: 2, unknownRuns: 1 });
  });

  it("GivenATicketsTaskEnds_WhenTheRunStoreWriteLands_ThenTheTicketsTotalsAreStored", async () => {
    const { runs, store, start, end } = await setup();
    await end(await start("t1"), 1.5);
    await end(await start("t1", "claude-api"), 0.25);
    expect(await runs.listForTicket("ai", "t1")).toHaveLength(2);

    expect(await store.list("ai", 10)).toEqual([
      {
        projectId: "ai",
        ticketId: "t1",
        updatedAt: now().toISOString(),
        paidCostUsd: 0.25,
        subscriptionCostUsd: 1.5,
        tokensIn: 250,
        tokensOut: 20,
        completedRuns: 2,
        unknownRuns: 0,
      },
    ]);
  });

  it("GivenATaskThatFailsWithNoCost_WhenItEnds_ThenItIsStoredAsUnknownNotZero", async () => {
    const { runs, store, start } = await setup();
    const run = await start("t1");
    await runs.update(run.id, { status: "failed", endedAt: now().toISOString() }, ["queued"]);

    expect((await store.list("ai", 10))[0]).toMatchObject({ completedRuns: 1, unknownRuns: 1 });
  });

  it("GivenAWriteThatDoesNotEndATaskOrTouchItsCost_WhenItLands_ThenNothingIsStored", async () => {
    const { runs, store, start } = await setup();
    const active = await start("t1");
    await runs.update(active.id, { status: "running", startedAt: now().toISOString() }, ["queued"]);
    expect(await store.list("ai", 10)).toEqual([]);

    await runs.update(active.id, { status: "succeeded", costUsd: 1 }, ["running"]);
    const put = vi.spyOn(store, "put");
    await runs.update(active.id, { summary: "done" }, ["succeeded"]);
    expect(put).not.toHaveBeenCalled();
  });

  it("GivenATaskWithNoTicket_WhenItEnds_ThenNothingIsStored", async () => {
    const { store, start, end } = await setup();
    await end(await start(null), 1);

    expect(await store.list("ai", 10)).toEqual([]);
  });

  it("GivenTheCostStoreFails_WhenATaskEnds_ThenTheRunWriteStillSucceeds", async () => {
    const store = new InMemoryTicketCostStore(now);
    vi.spyOn(store, "put").mockRejectedValue(new Error("store down"));
    const { start, end } = await setup({ store });

    const ended = await end(await start("t1"), 1);

    expect(ended.status).toBe("succeeded");
  });

  it("GivenPastTasksAndNothingStored_WhenAProjectIsFirstRead_ThenItsTotalsAreBuiltOnce", async () => {
    const { raw, store, costs, start, end } = await setup();
    await end(await start("t1"), 1, raw);
    await end(await start("t1"), 2, raw);
    await end(await start("t2", "claude-api"), 0.5, raw);
    await end(await start(null), 9, raw);
    await start("t3");
    const listed = vi.spyOn(raw, "listEndedBetween");

    const first = await costs.forProject("ai");
    const second = await costs.forProject("ai");

    expect(first.complete).toBe(true);
    expect([...first.byTicket.keys()].sort()).toEqual(["t1", "t2"]);
    expect(first.byTicket.get("t1")).toMatchObject({ subscriptionCostUsd: 3, completedRuns: 2 });
    expect(first.byTicket.get("t2")).toMatchObject({ paidCostUsd: 0.5, completedRuns: 1 });
    expect(second.byTicket.size).toBe(2);
    expect(listed).toHaveBeenCalledTimes(1);
    expect(listed).toHaveBeenCalledWith(
      "ai",
      expect.any(String),
      now().toISOString(),
      MAX_COST_BUILD_RUNS,
    );
    expect(await store.getBuild("ai")).toMatchObject({ complete: true });
  });

  it("GivenTheBuildReadReachesItsCap_WhenAProjectIsRead_ThenItIsBuiltAndSaysIncomplete", async () => {
    const { raw, costs, start, end } = await setup();
    await end(await start("t1"), 1, raw);
    const all = raw.listEndedBetween.bind(raw);
    vi.spyOn(raw, "listEndedBetween").mockImplementation(async (...args) => ({
      ...(await all(...args)),
      complete: false,
    }));

    const read = await costs.forProject("ai");

    expect(read.byTicket.get("t1")).toMatchObject({ subscriptionCostUsd: 1 });
    expect(read.complete).toBe(false);
    expect((await costs.forProject("ai")).complete).toBe(false);
  });

  it("GivenATaskEndedSinceTheBuildRead_WhenTheBuildWritesFewerTasks_ThenTheNewerTotalsStay", async () => {
    const { raw, store, costs, start, end } = await setup();
    await end(await start("t1"), 1, raw);
    const all = raw.listEndedBetween.bind(raw);
    vi.spyOn(raw, "listEndedBetween").mockImplementation(async (...args) => {
      const read = await all(...args);
      // A second task ends, and is recorded, between the build's read and its writes.
      const later = await start("t1");
      await end(later, 2, raw);
      await costs.record(later);
      return read;
    });

    await costs.forProject("ai");

    expect((await store.list("ai", 10))[0]).toMatchObject({
      subscriptionCostUsd: 3,
      completedRuns: 2,
    });
  });

  it("GivenTheBuildFails_WhenAProjectIsReadAgain_ThenItWaitsAMinuteBeforeTryingAgain", async () => {
    const { raw, costs, start, end } = await setup();
    await end(await start("t1"), 1, raw);
    const listed = vi
      .spyOn(raw, "listEndedBetween")
      .mockRejectedValueOnce(new Error("unavailable"));

    const failed = await costs.forProject("ai");
    const tooSoon = await costs.forProject("ai");
    expect(listed).toHaveBeenCalledTimes(1);
    clock = new Date(clock.getTime() + BUILD_RETRY_MS);
    const retried = await costs.forProject("ai");

    expect(failed).toMatchObject({ complete: false });
    expect(failed.byTicket.size).toBe(0);
    expect(tooSoon).toMatchObject({ complete: false });
    expect(retried.complete).toBe(true);
    expect(retried.byTicket.size).toBe(1);
    expect(listed).toHaveBeenCalledTimes(2);
  });

  it("GivenSeveralFirstReadsAtOnce_WhenTheProjectIsUnbuilt_ThenOneBuildServesThemAll", async () => {
    const { raw, costs, start, end } = await setup();
    await end(await start("t1"), 1, raw);
    const listed = vi.spyOn(raw, "listEndedBetween");

    const reads = await Promise.all([1, 2, 3, 4].map(() => costs.forProject("ai")));

    expect(listed).toHaveBeenCalledTimes(1);
    expect(reads.map((r) => r.byTicket.size)).toEqual([1, 1, 1, 1]);
    expect(reads.every((r) => r.complete)).toBe(true);
  });

  it("GivenAnIncompleteBuild_WhenTicketsWithNoRecordAreAsked_ThenTheyAreTotalledFromTheirTasksAndStored", async () => {
    const { raw, store, costs, start, end } = await setup();
    await end(await start("old"), 4, raw);
    await end(await start("new"), 1, raw);
    const all = raw.listEndedBetween.bind(raw);
    // The capped build sees only the newest task: `old` gets no record.
    vi.spyOn(raw, "listEndedBetween").mockImplementation(async (...args) => {
      const read = await all(...args);
      return { runs: read.runs.filter((r) => r.ticketId === "new"), complete: false };
    });
    expect((await costs.forProject("ai")).byTicket.has("old")).toBe(false);
    const perTicket = vi.spyOn(raw, "listForTicket");

    const asked = await costs.forTickets("ai", ["old", "new", "idle", "old"]);
    const again = await costs.forTickets("ai", ["old", "new", "idle"]);

    expect(asked.complete).toBe(true);
    expect(asked.byTicket.get("old")).toMatchObject({ subscriptionCostUsd: 4, completedRuns: 1 });
    expect(asked.byTicket.get("idle")).toMatchObject({ completedRuns: 0 });
    expect(again.byTicket.get("old")).toMatchObject({ subscriptionCostUsd: 4 });
    // `old` and `idle` once each: the second read finds their records.
    expect(perTicket).toHaveBeenCalledTimes(2);
    expect((await store.list("ai", 10)).map((c) => c.ticketId).sort()).toEqual([
      "idle",
      "new",
      "old",
    ]);
  });

  it("GivenMoreMissingTicketsThanTheFillCap_WhenAsked_ThenOnlyTheCapIsReadAndItSaysIncomplete", async () => {
    const { raw, store, costs } = await setup();
    await store.markBuilt("ai", false);
    const perTicket = vi.spyOn(raw, "listForTicket");
    const ids = Array.from({ length: MAX_COST_FILLS + 3 }, (_, i) => `t${i}`);

    const first = await costs.forTickets("ai", ids);
    const second = await costs.forTickets("ai", ids);

    expect(first.complete).toBe(false);
    expect(first.byTicket.size).toBe(MAX_COST_FILLS);
    expect(second.complete).toBe(true);
    expect(perTicket).toHaveBeenCalledTimes(MAX_COST_FILLS + 3);
  });

  it("GivenAFilledTicketTheListNeverReturns_WhenAskedAgain_ThenItIsNotReadAgainForAWhile", async () => {
    const { raw, store, costs, runs, start, end } = await setup();
    await store.markBuilt("ai", false);
    // A project past the read cap: the list never returns t1's record.
    vi.spyOn(store, "list").mockResolvedValue([]);
    await end(await start("t1"), 1, raw);
    const perTicket = vi.spyOn(raw, "listForTicket");

    await costs.forTickets("ai", ["t1"]);
    const again = await costs.forTickets("ai", ["t1"]);
    expect(again.byTicket.get("t1")).toMatchObject({ subscriptionCostUsd: 1 });
    expect(perTicket).toHaveBeenCalledTimes(1);

    // Another task ends on the ticket: the remembered total is dropped.
    await end(await start("t1"), 2, runs);
    expect((await costs.forTickets("ai", ["t1"])).byTicket.get("t1")).toMatchObject({
      subscriptionCostUsd: 3,
    });

    // Past the reuse time it is read again.
    perTicket.mockClear();
    clock = new Date(clock.getTime() + FILL_REUSE_MS);
    await costs.forTickets("ai", ["t1"]);
    expect(perTicket).toHaveBeenCalledTimes(1);
  });

  it("GivenKeptRecords_WhenReadAgain_ThenOnlyTheChangedOnesAreFetchedUntilTheFullReadIsDue", async () => {
    // AI-957: Now, the roadmap and the board re-read every record on every change.
    const { raw, store, costs, runs, start, end } = await setup();
    await end(await start("t1"), 1, raw);
    await costs.forProject("ai");
    const list = vi.spyOn(store, "list");
    const changed = vi.spyOn(store, "listUpdatedSince");

    clock = new Date(clock.getTime() + 10 * 60_000);
    await end(await start("t2"), 2, runs);
    const read = await costs.forProject("ai");

    expect(list).not.toHaveBeenCalled();
    expect(changed).toHaveBeenCalledTimes(1);
    expect([...read.byTicket.keys()].sort()).toEqual(["t1", "t2"]);
    expect(read.byTicket.get("t2")).toMatchObject({ subscriptionCostUsd: 2 });

    clock = new Date(clock.getTime() + COST_FULL_READ_MS);
    await costs.forProject("ai");
    expect(list).toHaveBeenCalledTimes(1);
  });

  it("GivenAnIncompleteBuild_WhenReadAgain_ThenTheMarkerAndListAreReadAgain", async () => {
    const { store, costs } = await setup();
    await store.markBuilt("ai", false);
    expect((await costs.forProject("ai")).complete).toBe(false);
    // Another instance completes the build: the next read sees it, not a kept marker.
    await store.markBuilt("ai", true);
    expect((await costs.forProject("ai")).complete).toBe(true);
  });

  it("GivenTooManyChanges_WhenReadAgain_ThenTheWholeListIsRead", async () => {
    const { raw, store, costs, start, end } = await setup();
    await end(await start("t1"), 1, raw);
    await costs.forProject("ai");
    vi.spyOn(store, "listUpdatedSince").mockResolvedValue({ costs: [], complete: false });
    const list = vi.spyOn(store, "list");

    expect((await costs.forProject("ai")).byTicket.has("t1")).toBe(true);
    expect(list).toHaveBeenCalledTimes(1);
  });

  it("GivenAFillTheStoreDropsAsOlder_WhenAskedAgain_ThenItIsNotReused", async () => {
    const { raw, store, costs, start, end } = await setup();
    await store.markBuilt("ai", false);
    vi.spyOn(store, "list").mockResolvedValue([]);
    await end(await start("t1"), 1, raw);
    // A task ended while the fill was reading: the store holds a newer record and drops the put.
    vi.spyOn(store, "put").mockResolvedValue(false);
    const perTicket = vi.spyOn(raw, "listForTicket");

    await costs.forTickets("ai", ["t1"]);
    await costs.forTickets("ai", ["t1"]);

    expect(perTicket).toHaveBeenCalledTimes(2);
  });

  it("GivenACompleteProject_WhenTicketsAreAsked_ThenNoTicketIsReadOnItsOwn", async () => {
    const { raw, costs, start, end } = await setup();
    await end(await start("t1"), 1, raw);
    const perTicket = vi.spyOn(raw, "listForTicket");

    const asked = await costs.forTickets("ai", ["t1", "t2"]);

    expect(asked.complete).toBe(true);
    expect(asked.byTicket.has("t2")).toBe(false);
    expect(perTicket).not.toHaveBeenCalled();
  });

  it("GivenAFillFails_WhenTicketsAreAsked_ThenWhatIsStoredComesBackIncomplete", async () => {
    const { raw, store, costs } = await setup();
    await store.markBuilt("ai", false);
    vi.spyOn(raw, "listForTicket").mockRejectedValue(new Error("unavailable"));

    const asked = await costs.forTickets("ai", ["t1"]);

    expect(asked).toMatchObject({ complete: false });
    expect(asked.byTicket.size).toBe(0);
  });

  it("GivenAsManyStoredRecordsAsTheReadCap_WhenAProjectIsRead_ThenItSaysIncomplete", async () => {
    const store = new InMemoryTicketCostStore(now);
    await store.markBuilt("ai", true);
    const full = Array.from({ length: MAX_COSTED_TICKETS }, (_, i) => ({
      projectId: "ai",
      ticketId: `t${i}`,
      updatedAt: now().toISOString(),
      paidCostUsd: 0,
      subscriptionCostUsd: 0,
      tokensIn: 0,
      tokensOut: 0,
      completedRuns: 1,
      unknownRuns: 1,
    }));
    vi.spyOn(store, "list").mockResolvedValue(full);
    const { costs } = await setup({ store });

    expect((await costs.forProject("ai")).complete).toBe(false);
  });
});
