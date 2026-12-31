import {
  FILE_LEASES_MAX,
  InMemoryFileLeaseStore,
  InMemoryWorkTracker,
  WorkTrackerError,
  type CodeHostEvent,
  type FileLeaseState,
  type Project,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  FILE_LEASE_MAX_AGE_MS,
  FileLeases,
  behindLeaseWords,
  blockingLease,
  changedFileLease,
  leaseBlocks,
  leasedPaths,
} from "./file-leases";
import { PullRequestTickets } from "./pull-requests";
import { TicketService } from "./tickets";

const NOW = new Date("2026-12-13T12:00:00.000Z");
const holder = (ticketId: string, ...paths: string[]) => ({
  ticketId,
  ticketKey: `AI-${ticketId}`,
  paths,
});

describe("changedFileLease (AI-1168)", () => {
  it("GivenChangedFiles_WhenNarrowed_ThenTheyAreSortedDedupedAndSharedDocsLeftOut", () => {
    expect(
      changedFileLease(["b.ts", "a.ts", "b.ts", "docs/features/x.md", "docs/security/y.md"]),
    ).toEqual(["a.ts", "b.ts"]);
  });
  it("GivenOnlySharedDocs_WhenNarrowed_ThenTheDocsAreTheLease", () => {
    expect(changedFileLease(["docs/features/x.md"])).toEqual(["docs/features/x.md"]);
  });
  it("GivenNoFilesTooManyOrANonPathName_WhenNarrowed_ThenTheLeaseStays", () => {
    expect(changedFileLease([])).toBeNull();
    expect(changedFileLease(Array.from({ length: 101 }, (_, i) => `f${i}.ts`))).toBeNull();
    expect(changedFileLease(["a.ts", "my file.ts"])).toBeNull();
  });
});

describe("behindLeaseWords (AI-1391)", () => {
  const setup = async (waiting: number) => {
    const tracker = new InMemoryWorkTracker(() => NOW);
    const leases = new FileLeases(new InMemoryFileLeaseStore(), () => NOW);
    const { id: projectId } = await tracker.createProject({ name: "AI", key: "AI", repos: [] });
    const make = (title: string, touches: string[]) =>
      tracker.createTicket(projectId, { title, touches }, "andy");
    const red = await make("Red PR", ["a.ts"]);
    for (let i = 0; i < waiting; i++) {
      const t = await make(`Waits ${i}`, ["a.ts"]);
      const stage = { to: "ready" as const, forced: true, reason: null };
      await tracker.updateTicket(projectId, t.id, { stage }, "andy");
    }
    await make("Not Ready yet", ["a.ts"]);
    await leases.acquire(projectId, { ticketId: red.id, ticketKey: red.key, paths: ["a.ts"] });
    return { tracker, leases, red };
  };

  it("GivenManyTicketsBehindALease_WhenWorded_ThenTheCountIsWholeAndFiveAreNamed", async () => {
    const { tracker, leases, red } = await setup(7);
    expect(await behindLeaseWords(tracker, leases, red)).toBe(
      " 7 tickets wait on its files: AI-2, AI-3, AI-4, AI-5, AI-6 and 2 more.",
    );
    expect(await behindLeaseWords(tracker, leases, red, true)).toMatch(
      /^ 7 tickets waited on its files \(released now\): AI-2,/,
    );
  });

  it("GivenNoTicketBehindOrAFailedRead_WhenWorded_ThenNothingIsSaid", async () => {
    const { tracker, leases, red } = await setup(0);
    expect(await behindLeaseWords(tracker, leases, red)).toBe("");
    vi.spyOn(console, "log").mockImplementation(() => {});
    const failing = { held: () => Promise.reject(new Error("store down")) };
    expect(await behindLeaseWords(tracker, failing, red)).toBe("");
  });
});

describe("FileLeases", () => {
  let store: InMemoryFileLeaseStore;
  let clock: Date;
  let leases: FileLeases;

  beforeEach(() => {
    store = new InMemoryFileLeaseStore();
    clock = NOW;
    leases = new FileLeases(store, () => clock);
  });

  it("GivenAnOpenPrsChangedFiles_WhenNarrowed_ThenOnlyTicketsEditingThoseFilesWait", async () => {
    await leases.acquire("ai", holder("1", "apps/web/src/**", "apps/api/src/**"));
    clock = new Date(NOW.getTime() + 60_000);
    expect(await leases.narrow("ai", "1", ["apps/web/src/pages/Chat.tsx"])).toBe(true);
    const [held] = await leases.held("ai");
    expect(held?.paths).toEqual(["apps/web/src/pages/Chat.tsx"]);
    // The lease keeps its start time, so it still expires 7 days after the build began.
    expect(held?.takenAt).toBe(NOW.toISOString());
    expect((await leases.acquire("ai", holder("2", "apps/api/src/merge.ts"))).taken).toBe(true);
    expect((await leases.acquire("ai", holder("3", "apps/web/src/pages/C*.tsx"))).taken).toBe(
      false,
    );
    // The same files again change nothing.
    expect(await leases.narrow("ai", "1", ["apps/web/src/pages/Chat.tsx"])).toBe(false);
  });

  it("GivenNoLeaseOrAnUnknownOne_WhenNarrowed_ThenNothingIsTaken", async () => {
    expect(await leases.narrow("ai", "1", ["a.ts"])).toBe(false);
    expect(await leases.held("ai")).toEqual([]);
    await leases.acquire("ai", holder("2"));
    expect(await leases.narrow("ai", "2", ["a.ts"])).toBe(false);
    expect((await leases.held("ai"))[0]?.paths).toEqual([]);
  });

  it("GivenATicketTouchingAppsWebBoard_WhenItStarts_ThenItHoldsALeaseOnThatPath", async () => {
    const out = await leases.acquire("ai", holder("1", "apps/web/board.tsx"));
    expect(out.taken).toBe(true);
    expect(await leases.held("ai")).toEqual([
      {
        ticketId: "1",
        ticketKey: "AI-1",
        paths: ["apps/web/board.tsx"],
        takenAt: NOW.toISOString(),
      },
    ]);
  });

  it("GivenALeaseOnAppsWebBoard_WhenAnotherTicketTouchingAppsWebAsks_ThenRefusedNamingTheOverlap", async () => {
    await leases.acquire("ai", holder("1", "apps/web/board.tsx"));
    const out = await leases.acquire("ai", holder("2", "apps/web/b*.tsx"));
    expect(out).toMatchObject({
      taken: false,
      heldBy: { ticketKey: "AI-1" },
      reason: "AI-1 holds a file lease on `apps/web/board.tsx`, which overlaps `apps/web/b*.tsx`",
    });
    expect((await leases.held("ai")).map((l) => l.ticketId)).toEqual(["1"]);
  });

  it("GivenALeaseOnAppsWeb_WhenAnotherTicketTouchingAppsWebBoardAsks_ThenRefused", async () => {
    await leases.acquire("ai", holder("1", "apps/web/b*.tsx"));
    expect((await leases.acquire("ai", holder("2", "apps/web/board.tsx"))).taken).toBe(false);
  });

  it("GivenSiblingPaths_WhenBothAsk_ThenBothHeld", async () => {
    await leases.acquire("ai", holder("1", "apps/web/board.tsx"));
    // A shared string prefix that isn't a path prefix doesn't overlap.
    expect((await leases.acquire("ai", holder("2", "apps/web/boards.tsx"))).taken).toBe(true);
    expect((await leases.acquire("ai", holder("3", "apps/api/s*.ts"))).taken).toBe(true);
    expect((await leases.acquire("other", holder("4", "apps/web/board.tsx"))).taken).toBe(true);
  });

  it("GivenEmptyOrProseTouches_WhenAsked_ThenTheLeaseIsTakenButBlocksNothing", async () => {
    // AI-1002 (ADR-0335): unknown paths would overlap every lease for the life of a PR.
    expect((await leases.acquire("ai", holder("1"))).taken).toBe(true);
    expect((await leases.acquire("ai", holder("2", "docs/x.md"))).taken).toBe(true);
    expect((await leases.acquire("ai", holder("3", "merge path"))).taken).toBe(true);
    expect((await leases.acquire("ai", holder("4"))).taken).toBe(true);
    expect((await leases.held("ai")).map((l) => l.ticketId)).toEqual(["1", "2", "3", "4"]);
    // Known paths still block each other.
    expect((await leases.acquire("ai", holder("5", "docs/**/x*.md"))).taken).toBe(false);
  });

  it("GivenTheTicketsOwnLease_WhenItAsksAgain_ThenRenewedWithTheNewPaths", async () => {
    await leases.acquire("ai", holder("1", "apps/web/b*.tsx"));
    await leases.acquire("ai", holder("1", "apps/web/b*.tsx", "packages/domain/s*.ts"));
    expect(await leases.held("ai")).toMatchObject([
      { ticketId: "1", paths: ["apps/web/b*.tsx", "packages/domain/s*.ts"] },
    ]);
  });

  it("GivenAHeldLease_WhenReleased_ThenAnOverlappingTicketCanTakeIt", async () => {
    await leases.acquire("ai", holder("1", "apps/web/board.tsx"));
    expect(await leases.release("ai", "1")).toBe(true);
    expect(await leases.release("ai", "1")).toBe(false);
    expect((await leases.acquire("ai", holder("2", "apps/web/b*.tsx"))).taken).toBe(true);
  });

  it("GivenTwoSchedulersAskingAtOnce_WhenTheirPathsOverlap_ThenExactlyOneHoldsALease", async () => {
    const outs = await Promise.all([
      leases.acquire("ai", holder("1", "apps/web/board.tsx")),
      new FileLeases(store, () => clock).acquire("ai", holder("2", "apps/web/b*.tsx")),
    ]);
    expect(outs.filter((o) => o.taken)).toHaveLength(1);
    expect(await leases.held("ai")).toHaveLength(1);
  });

  it("GivenAWriteLandingBetweenReadAndPut_WhenAcquiring_ThenItReReadsAndSeesTheNewLease", async () => {
    const real = store.put.bind(store);
    let raced = false;
    vi.spyOn(store, "put").mockImplementation(async (next: FileLeaseState, ifVersion: number) => {
      if (!raced) {
        raced = true;
        // Another scheduler's lease lands first.
        await real(
          {
            projectId: "ai",
            leases: [{ ...holder("9", "apps/**/b*.tsx"), takenAt: NOW.toISOString() }],
            version: 0,
          },
          0,
        );
      }
      return real(next, ifVersion);
    });
    const out = await leases.acquire("ai", holder("1", "apps/web/b*.tsx"));
    expect(out).toMatchObject({ taken: false, heldBy: { ticketId: "9" } });
  });

  it("GivenAStoreThatKeepsChanging_WhenAcquiring_ThenItGivesUpWithTheConflict", async () => {
    vi.spyOn(store, "put").mockRejectedValue(new WorkTrackerError("conflict", "changed"));
    await expect(leases.acquire("ai", holder("1", "apps/web/b*.tsx"))).rejects.toMatchObject({
      code: "conflict",
    });
    expect(store.put).toHaveBeenCalledTimes(5);
  });

  it("GivenALeaseOlderThanTheMaxAge_WhenAnOverlappingTicketAsks_ThenTheExpiredLeaseIsDropped", async () => {
    await leases.acquire("ai", holder("1", "apps/web/b*.tsx"));
    clock = new Date(NOW.getTime() + FILE_LEASE_MAX_AGE_MS + 1);
    expect(await leases.held("ai")).toEqual([]);
    expect((await leases.acquire("ai", holder("2", "apps/web/b*.tsx"))).taken).toBe(true);
    expect((await store.get("ai")).leases.map((l) => l.ticketId)).toEqual(["2"]);
  });

  it("GivenTheProjectAtItsLeaseCap_WhenAnotherTicketAsks_ThenRefused", async () => {
    for (let i = 0; i < FILE_LEASES_MAX; i++) await leases.acquire("ai", holder(`${i}`, `a/${i}`));
    const out = await leases.acquire("ai", holder("new", "b"));
    expect(out).toMatchObject({ taken: false, heldBy: null });
  });
});

describe("blockingLease and leasedPaths", () => {
  const lease = { ...holder("1", "apps/web/b*.tsx"), takenAt: NOW.toISOString() };

  it("GivenAnotherTicketsOverlappingLease_WhenChecked_ThenThatLease", () => {
    expect(blockingLease({ id: "2", touches: ["apps/web/board.tsx"] }, [lease])).toBe(lease);
    expect(blockingLease({ id: "2", touches: ["apps/api/s*.ts"] }, [lease])).toBeNull();
    // The ticket's own lease never blocks it.
    expect(blockingLease({ id: "1", touches: ["apps/web/b*.tsx"] }, [lease])).toBeNull();
  });

  it("GivenALeaseOverlappingOnlyOnSharedDocs_WhenChecked_ThenItDoesntBlock", () => {
    // AI-1089: the lease check and the running-build check share one list.
    const docs = {
      ...holder("3", "scripts/x.mjs", "docs/features/pr.md", "docs/security/**"),
      takenAt: NOW.toISOString(),
    };
    expect(
      blockingLease({ id: "2", touches: ["apps/api/y.ts", "docs/features/**"] }, [docs]),
    ).toBeNull();
    expect(blockingLease({ id: "2", touches: ["scripts/x.mjs"] }, [docs])).toBe(docs);
  });

  it("GivenUnknownTouchesOnEitherSide_WhenChecked_ThenNoLeaseBlocks", () => {
    // AI-1002: the Dec 20 stall: prose touches overlapped every open PR's lease.
    expect(blockingLease({ id: "2", touches: [] }, [lease])).toBeNull();
    expect(
      blockingLease({ id: "2", touches: ["merge path", "GitHub adapter"] }, [lease]),
    ).toBeNull();
    const wholeRepo = { ...holder("3"), takenAt: NOW.toISOString() };
    const prose = {
      ...holder("4", "scheduler", "agent task start path"),
      takenAt: NOW.toISOString(),
    };
    expect(blockingLease({ id: "2", touches: ["apps/api/s*.ts"] }, [wholeRepo, prose])).toBeNull();
    expect(leaseBlocks(wholeRepo)).toBe(false);
    expect(leaseBlocks(prose)).toBe(false);
    expect(leaseBlocks(lease)).toBe(true);
  });

  it("GivenPaths_WhenShown_ThenTheFirstThreeOrTheWholeRepo", () => {
    expect(leasedPaths([])).toBe("the whole repo");
    expect(leasedPaths(["a", "b", "c", "d", "e"])).toBe("`a`, `b`, `c` and 2 more");
    expect(leasedPaths(["a`b"])).toBe("`ab`");
  });
});

describe("PullRequestTickets and file leases", () => {
  let tracker: InMemoryWorkTracker;
  let leases: FileLeases;
  let prs: PullRequestTickets;
  let project: Project;

  const prEvent = (state: "merged" | "closed", intoDefaultBranch = true) =>
    ({
      kind: "pull_request",
      deliveryId: "d-1",
      projectId: project.id,
      repo: "albernhagen/andy-intelligence",
      action: "closed",
      receivedAt: NOW.toISOString(),
      pullRequest: {
        number: 70,
        state,
        draft: false,
        title: "AI-1: Board",
        bodyFirstLine: "",
        fromFork: false,
        intoDefaultBranch,
        headRef: "AI-1/board",
        headSha: "abc",
        baseRef: intoDefaultBranch ? "main" : "epic",
        url: "https://github.com/albernhagen/andy-intelligence/pull/70",
      },
    }) satisfies Extract<CodeHostEvent, { kind: "pull_request" }>;

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    tracker = new InMemoryWorkTracker(() => NOW);
    const service = new TicketService(tracker);
    leases = new FileLeases(new InMemoryFileLeaseStore(), () => NOW);
    prs = new PullRequestTickets(service, tracker, { leases });
    project = await tracker.createProject({ name: "AI", key: "AI" });
    const t = await service.create(
      project.id,
      {
        type: "feature",
        title: "Board",
        body: "Andy can't see tickets.",
        acceptanceCriteria: ["WHEN Andy opens the board THE SYSTEM SHALL list tickets"],
        size: "S",
        sizeReason: "one screen",
      },
      "andy",
    );
    await service.move(project.id, t.id, "in_progress", "andy", { force: true, reason: "setup" });
    await leases.acquire(project.id, {
      ticketId: t.id,
      ticketKey: t.key,
      paths: ["apps/web/b*.tsx"],
    });
  });

  it.each(["merged", "closed"] as const)(
    "GivenAHeldLease_WhenTheTicketsPullRequestIs%s_ThenTheLeaseIsReleased",
    async (state) => {
      const out = await prs.apply(prEvent(state), project);
      expect(out.releasedLease).toBe(true);
      expect(await leases.held(project.id)).toEqual([]);
    },
  );

  it("GivenAPullRequestIntoAnotherBranch_WhenItMerges_ThenTheLeaseIsKept", async () => {
    await prs.apply(prEvent("merged", false), project);
    expect(await leases.held(project.id)).toHaveLength(1);
  });
});
