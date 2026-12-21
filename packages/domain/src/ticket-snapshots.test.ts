import { InMemoryTicketSnapshotStore, InMemoryWorkTracker, type Ticket } from "@andy/contracts";
import { countReads } from "@andy/contracts/testing";
import { describe, expect, it, vi } from "vitest";
import {
  SNAPSHOT_FULL_READ_MS,
  SNAPSHOT_MAX_PROJECTS,
  ProjectTickets,
  TicketSnapshots,
  isFullList,
  listFromSnapshots,
  matchesTicketFilter,
} from "./ticket-snapshots";
import { PROJECT_CACHE_MAX_AGE_MS } from "./project-versions";

async function setup(tickets: number) {
  const raw = new InMemoryWorkTracker();
  await raw.createProject({ name: "Andy Intelligence", key: "AI" });
  const made: Ticket[] = [];
  for (let i = 0; i < tickets; i++) {
    made.push(await raw.createTicket("ai", { title: `T${i}`, type: "chore" }, "andy"));
  }
  const counted = countReads(raw);
  let now = 0;
  const snapshots = new TicketSnapshots(counted.store, () => now);
  return { raw, counted, snapshots, made, tick: (ms: number) => (now += ms) };
}

describe("TicketSnapshots (AI-317)", () => {
  it("GivenAColdStart_WhenRead_ThenEveryTicketIsReadOnceAndSortedByRank", async () => {
    const s = await setup(20);
    const tickets = await s.snapshots.tickets("ai", 1);
    expect(tickets).toEqual(await s.raw.listTickets("ai"));
    expect(s.counted.reads()).toBe(20);
  });

  it("GivenAColdStart_WhenFiveCallersReadAtOnce_ThenTheyShareOneFullRead", async () => {
    // AI-797: concurrent first reads each read every ticket (66 of 95 full reads in a day).
    vi.spyOn(console, "log").mockImplementation(() => {});
    const s = await setup(20);
    const all = await Promise.all([1, 2, 3, 4, 5].map(() => s.snapshots.tickets("ai", 1)));
    for (const t of all) expect(t).toHaveLength(20);
    expect(s.counted.reads()).toBe(20);
    // Once done, a later full read (past the age cap) runs again rather than reusing it.
    s.tick(SNAPSHOT_FULL_READ_MS);
    await s.snapshots.tickets("ai", 1);
    expect(s.counted.reads()).toBe(40);
    vi.restoreAllMocks();
  });

  it("GivenASharedFullRead_WhenACallerArrivesWithANewerVersion_ThenItSeesItsOwnWrite", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const s = await setup(5);
    const first = s.snapshots.tickets("ai", 1);
    // A write lands while the first full read is under way; its caller asks at version 2.
    s.tick(1000);
    const made = await s.raw.createTicket("ai", { title: "Mine", type: "chore" }, "andy");
    const second = await s.snapshots.tickets("ai", 2);
    await first;
    expect(second.map((t) => t.id)).toContain(made.id);
    vi.restoreAllMocks();
  });

  it("GivenASnapshotAnHourOld_WhenRead_ThenOnlyChangesAreReadAndFullReadsAreLogged", async () => {
    // AI-709: the hourly full read was about a quarter of all reads; it is six-hourly now.
    const lines: string[] = [];
    const log = vi
      .spyOn(console, "log")
      .mockImplementation((l: unknown) => void lines.push(String(l)));
    const s = await setup(20);
    await s.snapshots.tickets("ai", 1);
    s.tick(60 * 60_000);
    await s.snapshots.tickets("ai", 2);
    expect(SNAPSHOT_FULL_READ_MS).toBeGreaterThanOrEqual(6 * 60 * 60_000);
    // One full read, the first: the read an hour later was of changes only.
    const full = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(full).toEqual([
      expect.objectContaining({
        message: "project tickets read in full",
        projectId: "ai",
        tickets: 20,
        reason: "first read on this instance, or dropped past the project cap",
      }),
    ]);
    log.mockRestore();
  });

  it("GivenTheSameVersion_WhenReadAgain_ThenNothingIsRead", async () => {
    const s = await setup(20);
    await s.snapshots.tickets("ai", 1);
    s.counted.reset();
    await s.snapshots.tickets("ai", 1);
    expect(s.counted.reads()).toBe(0);
  });

  it("GivenTenTicketsChanged_WhenReadAtTheNewVersion_ThenOnlyTheyAreReadWhateverTheProjectSize", async () => {
    const reads: number[] = [];
    for (const size of [20, 300]) {
      // Tickets made two minutes apart, then ten edited an hour after the last.
      const clock = { at: Date.parse("2026-11-01T00:00:00.000Z") };
      const raw = new InMemoryWorkTracker(() => new Date(clock.at));
      await raw.createProject({ name: "A", key: "AI" });
      for (let i = 0; i < size; i++) {
        clock.at += 2 * 60_000;
        await raw.createTicket("ai", { title: `T${i}` }, "andy");
      }
      const counted = countReads(raw);
      const snapshots = new TicketSnapshots(counted.store, () => 0);
      await snapshots.tickets("ai", 1);
      clock.at += 60 * 60_000;
      for (const t of (await raw.listTickets("ai")).slice(0, 10)) {
        await raw.updateTicket("ai", t.id, { fields: { title: `${t.title}!` } }, "andy");
      }
      counted.reset();
      const after = await snapshots.tickets("ai", 2);
      reads.push(counted.reads());
      expect(after).toEqual(await raw.listTickets("ai"));
    }
    // The ten changed tickets, plus the newest one seen before (inside the overlap window).
    expect(reads).toEqual([11, 11]);
  });

  it("GivenAWriteThatDidNotBumpTheVersion_WhenReadPastTheCacheMaxAge_ThenTheChangeShows", async () => {
    const s = await setup(5);
    await s.snapshots.tickets("ai", 1);
    const renamed = await s.raw.updateTicket(
      "ai",
      s.made[0]!.id,
      { fields: { title: "Edited outside the app" } },
      "andy",
    );
    s.tick(PROJECT_CACHE_MAX_AGE_MS - 1);
    expect((await s.snapshots.tickets("ai", 1)).find((t) => t.id === renamed.id)?.title).toBe("T0");
    s.tick(1);
    expect((await s.snapshots.tickets("ai", 1)).find((t) => t.id === renamed.id)).toEqual(renamed);
  });

  it("GivenAProjectReadWhileEmpty_WhenItsFirstTicketLandsAtANewVersion_ThenTheTicketShows", async () => {
    // A new project's board polls before its first ticket exists: the snapshot has no newest
    // `updatedAt` to read changes since, so the next version reads every ticket instead of
    // throwing "Invalid time value" (every poll 500'd: "Updates delayed").
    const s = await setup(0);
    expect(await s.snapshots.tickets("ai", 1)).toEqual([]);
    const made = await s.raw.createTicket("ai", { title: "First", type: "chore" }, "andy");
    expect((await s.snapshots.tickets("ai", 2)).map((t) => t.id)).toEqual([made.id]);
  });

  it("GivenASnapshotPastItsFullReadAge_WhenRead_ThenEveryTicketIsReadAgain", async () => {
    const s = await setup(20);
    await s.snapshots.tickets("ai", 1);
    s.tick(SNAPSHOT_FULL_READ_MS);
    s.counted.reset();
    await s.snapshots.tickets("ai", 2);
    expect(s.counted.reads()).toBe(20);
  });

  it("GivenMoreProjectsThanTheCap_WhenRead_ThenTheLeastRecentlyReadIsReadInFullAgain", async () => {
    const raw = new InMemoryWorkTracker();
    for (let i = 0; i <= SNAPSHOT_MAX_PROJECTS; i++) {
      await raw.createProject({ name: `P${i}`, key: `P${i}` });
    }
    await raw.createTicket("p0", { title: "Only" }, "andy");
    const counted = countReads(raw);
    const snapshots = new TicketSnapshots(counted.store);
    for (let i = 0; i <= SNAPSHOT_MAX_PROJECTS; i++) await snapshots.tickets(`p${i}`, 1);
    counted.reset();
    await snapshots.tickets("p1", 1);
    expect(counted.reads()).toBe(0);
    await snapshots.tickets("p0", 1);
    expect(counted.reads()).toBe(1);
  });

  it("GivenEachFilter_WhenMatched_ThenItAgreesWithListTickets", async () => {
    const s = await setup(6);
    await s.raw.updateTicket("ai", s.made[0]!.id, { fields: { archived: true } }, "andy");
    await s.raw.updateTicket("ai", s.made[1]!.id, { fields: { needsAttention: true } }, "andy");
    await s.raw.updateTicket(
      "ai",
      s.made[2]!.id,
      { stage: { to: "done", forced: true, reason: null } },
      "andy",
    );
    await s.raw.updateTicket("ai", s.made[3]!.id, { fields: { upNextRank: "0001" } }, "andy");
    const all = await s.raw.listTickets("ai");
    for (const filter of [
      {},
      { archived: true },
      { archived: false },
      { needsAttention: true },
      { stage: "done" as const },
      { stage: "backlog" as const, archived: false },
      { upNext: true as const },
    ]) {
      expect(all.filter((t) => matchesTicketFilter(t, filter))).toEqual(
        await s.raw.listTickets("ai", filter),
      );
    }
  });
});

describe("ProjectTickets (AI-318)", () => {
  it("GivenVersionsAndSnapshots_WhenListedTwiceAtOneVersion_ThenTheSecondListReadsOnlyTheVersion", async () => {
    const s = await setup(20);
    const versions = { get: vi.fn().mockResolvedValue(3) };
    const tickets = new ProjectTickets(s.counted.store, versions, s.snapshots);
    expect(await tickets.list("ai")).toEqual(await s.raw.listTickets("ai"));
    s.counted.reset();

    await tickets.list("ai");

    expect(s.counted.reads()).toBe(0);
    expect(versions.get).toHaveBeenCalledTimes(2);
  });

  it("GivenTheVersionReadFails_WhenListed_ThenEveryTicketIsReadAndTheFailureLogged", async () => {
    const s = await setup(20);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const versions = { get: vi.fn().mockRejectedValue(new Error("unavailable")) };
    const tickets = new ProjectTickets(s.counted.store, versions, s.snapshots);

    expect(await tickets.list("ai")).toHaveLength(20);

    expect(s.counted.reads()).toBe(20);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("project-tickets"));
    error.mockRestore();
  });

  it("GivenNoSnapshots_WhenListed_ThenEveryTicketIsRead", async () => {
    const s = await setup(20);
    const tickets = new ProjectTickets(s.counted.store);

    await tickets.list("ai");

    expect(s.counted.reads()).toBe(20);
  });
});

describe("listFromSnapshots (AI-813)", () => {
  async function served() {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const s = await setup(30);
    await s.raw.updateTicket(
      "ai",
      s.made[0]!.id,
      { stage: { to: "ready", forced: true, reason: null } },
      "andy",
    );
    await s.raw.updateTicket("ai", s.made[1]!.id, { fields: { archived: true } }, "andy");
    const versions = { get: vi.fn().mockResolvedValue(1) };
    const tickets = new ProjectTickets(s.counted.store, versions, s.snapshots);
    const tracker = listFromSnapshots(s.counted.store, tickets);
    return { ...s, tracker };
  }

  it("GivenAWarmSnapshot_WhenFullListsAreAsked_ThenTheyReadNothingAndMatchTheStore", async () => {
    const s = await served();
    await s.tracker.listTickets("ai");
    s.counted.reset();
    for (const filter of [{}, { archived: false }, { stage: undefined }, { archived: undefined }]) {
      expect(await s.tracker.listTickets("ai", filter), JSON.stringify(filter)).toEqual(
        await s.raw.listTickets("ai", filter),
      );
    }
    expect(s.counted.reads()).toBe(0);
    vi.restoreAllMocks();
  });

  it("GivenAnyNarrowFilter_WhenListed_ThenItIsAStoreQueryEvenWhenTheSnapshotIsWarm", async () => {
    // Dispatch and sweeps decide from these lists: they keep reading the store (no lag).
    const s = await served();
    await s.tracker.listTickets("ai");
    const narrow = [
      { stage: "ready" as const },
      { parentId: s.made[2]!.id },
      { archived: true },
      { stage: "ready" as const, archived: false },
    ];
    for (const filter of narrow) {
      s.counted.reset();
      expect(await s.tracker.listTickets("ai", filter)).toEqual(
        await s.raw.listTickets("ai", filter),
      );
      expect(s.counted.reads(), JSON.stringify(filter)).toBeGreaterThan(0);
    }
    vi.restoreAllMocks();
  });

  it("GivenAnAttentionFilter_WhenListedWarm_ThenItComesFromTheSnapshotWithNoRead", async () => {
    // AI-949: the store reads every ticket for this filter (no index), about 930 per Autopilot
    // pass; the snapshot answers it, fresh as of the project's last change.
    const s = await served();
    await s.raw.updateTicket("ai", s.made[3]!.id, { fields: { needsAttention: true } }, "andy");
    await s.raw.updateTicket("ai", s.made[4]!.id, { fields: { upNextRank: "0001" } }, "andy");
    await s.tracker.listTickets("ai");
    expect(await s.raw.listTickets("ai", { needsAttention: true })).toHaveLength(1);
    for (const filter of [
      { needsAttention: true },
      { needsAttention: false, archived: false as const },
      // AI-957: the refine dispatcher lists Up next after every agent task.
      { upNext: true as const },
    ]) {
      s.counted.reset();
      expect(await s.tracker.listTickets("ai", filter)).toEqual(
        await s.raw.listTickets("ai", filter),
      );
      expect(s.counted.reads(), JSON.stringify(filter)).toBe(0);
    }
    vi.restoreAllMocks();
  });

  it("GivenTwoCallers_WhenOneChangesItsList_ThenTheOtherAndTheSnapshotAreUntouched", async () => {
    const s = await served();
    const mine = await s.tracker.listTickets("ai");
    mine.reverse();
    mine.length = 1;
    expect(await s.tracker.listTickets("ai")).toEqual(await s.raw.listTickets("ai"));
    vi.restoreAllMocks();
  });

  it("GivenFilters_WhenCheckedForAFullList_ThenOnlyNoneOrNotArchivedCount", () => {
    expect(isFullList({})).toBe(true);
    expect(isFullList({ archived: false })).toBe(true);
    expect(isFullList({ stage: undefined, milestoneId: undefined })).toBe(true);
    expect(isFullList({ archived: true })).toBe(false);
    expect(isFullList({ stage: "done" })).toBe(false);
    expect(isFullList({ milestoneId: "m1" })).toBe(false);
    expect(isFullList({ upNext: true })).toBe(false);
    expect(isFullList({ queued: true })).toBe(false);
  });
});

describe("stored ticket snapshots (AI-903)", () => {
  const T0 = Date.parse("2026-12-13T10:00:00.000Z");

  /** Tickets made at T0 and one 10 minutes later; one shared clock for tracker and snapshots. */
  async function stored(tickets = 20) {
    let now = T0;
    const raw = new InMemoryWorkTracker(() => new Date(now));
    await raw.createProject({ name: "Andy Intelligence", key: "AI" });
    for (let i = 0; i < tickets; i++) {
      await raw.createTicket("ai", { title: `T${i}`, type: "chore" }, "andy");
    }
    now += 10 * 60_000;
    await raw.createTicket("ai", { title: "Late", type: "chore" }, "andy");
    const counted = countReads(raw);
    const store = new InMemoryTicketSnapshotStore();
    const instance = () => new TicketSnapshots(counted.store, () => now, store);
    return { raw, counted, store, instance, tick: (ms: number) => (now += ms) };
  }

  it("GivenAStoredSnapshot_WhenANewInstanceReads_ThenItReadsOnlyWhatChangedSince", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const s = await stored();
    await s.instance().tickets("ai", 1);
    expect(s.counted.reads()).toBe(21);
    expect((await s.store.get("ai"))?.tickets).toHaveLength(21);
    // A deploy: a new instance, a few minutes and one more ticket later.
    s.tick(5 * 60_000);
    const made = await s.raw.createTicket("ai", { title: "After", type: "chore" }, "andy");
    s.counted.reset();

    const tickets = await s.instance().tickets("ai", 2);

    expect(tickets).toEqual(await s.raw.listTickets("ai"));
    expect(tickets.map((t) => t.id)).toContain(made.id);
    // Only the tickets changed since the stored newest (less the overlap): "Late" and "After".
    expect(s.counted.reads()).toBe(2);
    vi.restoreAllMocks();
  });

  it("GivenAStoredSnapshotSixHoursOld_WhenANewInstanceReads_ThenEveryTicketIsReadAndStored", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const s = await stored();
    await s.instance().tickets("ai", 1);
    s.tick(SNAPSHOT_FULL_READ_MS);
    s.counted.reset();

    await s.instance().tickets("ai", 1);

    expect(s.counted.reads()).toBe(21);
    expect((await s.store.get("ai"))?.fullReadAt).toBe(
      new Date(T0 + 10 * 60_000 + SNAPSHOT_FULL_READ_MS).toISOString(),
    );
    vi.restoreAllMocks();
  });

  it("GivenAStoreThatFails_WhenRead_ThenEveryTicketIsReadAndTheReadSucceeds", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const s = await stored();
    vi.spyOn(s.store, "get").mockRejectedValue(new Error("down"));
    vi.spyOn(s.store, "put").mockRejectedValue(new Error("down"));

    expect(await s.instance().tickets("ai", 1)).toHaveLength(21);
    expect(s.counted.reads()).toBe(21);
    vi.restoreAllMocks();
  });

  it("GivenAWarmInstance_WhenTicketsKeepChanging_ThenItStoresAgainAtMostEveryTenMinutes", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const s = await stored();
    const snapshots = s.instance();
    await snapshots.tickets("ai", 1);
    const put = vi.spyOn(s.store, "put");
    for (let v = 2; v <= 12; v++) {
      s.tick(60_000);
      await s.raw.createTicket("ai", { title: `V${v}`, type: "chore" }, "andy");
      await snapshots.tickets("ai", v);
    }
    // Eleven changes over eleven minutes: stored once, ten minutes after the full read.
    expect(put).toHaveBeenCalledTimes(1);
    expect((await s.store.get("ai"))?.tickets).toHaveLength(31);
    vi.restoreAllMocks();
  });

  it("GivenAColdInstanceWithAStoredSnapshot_WhenUpNextIsListed_ThenItReadsNoUpNextTicket", async () => {
    // AI-1040: every ticket change dispatches, and dispatch listed Up next (about 180 documents
    // for AI) on each instance that hadn't loaded the project yet.
    vi.spyOn(console, "log").mockImplementation(() => {});
    const s = await stored();
    for (const t of (await s.raw.listTickets("ai")).slice(0, 15)) {
      await s.raw.updateTicket("ai", t.id, { fields: { upNextRank: t.rank } }, "andy");
    }
    s.tick(2 * 60_000);
    await s.raw.createTicket("ai", { title: "Newest", type: "chore" }, "andy");
    await s.instance().tickets("ai", 1);
    s.tick(60_000);
    const versions = { get: vi.fn().mockResolvedValue(2) };
    const tracker = listFromSnapshots(
      s.counted.store,
      new ProjectTickets(s.counted.store, versions, s.instance()),
    );
    s.counted.reset();

    const upNext = await tracker.listTickets("ai", { upNext: true });

    expect(upNext).toEqual(await s.raw.listTickets("ai", { upNext: true }));
    expect(upNext).toHaveLength(15);
    // The changes since the stored copy (less the overlap): "Newest" only, then nothing.
    expect(s.counted.reads()).toBe(1);
    s.counted.reset();
    await tracker.listTickets("ai", { upNext: true });
    expect(s.counted.reads()).toBe(0);
    vi.restoreAllMocks();
  });

  it("GivenNothingStored_WhenUpNextIsListedCold_ThenItIsTheNarrowQueryAndTheMissIsRemembered", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const s = await stored();
    const t = (await s.raw.listTickets("ai"))[0]!;
    await s.raw.updateTicket("ai", t.id, { fields: { upNextRank: t.rank } }, "andy");
    const get = vi.spyOn(s.store, "get");
    const snapshots = s.instance();
    const tracker = listFromSnapshots(
      s.counted.store,
      new ProjectTickets(s.counted.store, { get: vi.fn().mockResolvedValue(1) }, snapshots),
    );

    expect(await tracker.listTickets("ai", { upNext: true })).toHaveLength(1);
    expect(await tracker.listTickets("ai", { upNext: true })).toHaveLength(1);

    // One look at the store per window, and no full read of the project.
    expect(get).toHaveBeenCalledTimes(1);
    expect(snapshots.has("ai")).toBe(false);
    expect(s.counted.reads()).toBe(2);
    vi.restoreAllMocks();
  });
});
