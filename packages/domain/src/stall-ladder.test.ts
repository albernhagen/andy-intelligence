import {
  InMemoryStallStore,
  InMemoryWorkTracker,
  type FoundStall,
  type HeadCheck,
  type PullRequest,
  type Stage,
  type Stall,
  type Ticket,
  ladderOf,
} from "@andy/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { scanReading } from "./code-scanning";
import {
  LADDER_HOLD_MS,
  LADDER_STARTS_HOURLY_CAP,
  StallLadder,
  ladderHolds,
  ladderOrder,
  mainFixed,
  type StallLadderDeps,
} from "./stall-ladder";

/** AI-1065: the repair ladder runs each step once per stall, in order, before Andy hears of it. */

const HOUR = 3_600_000;
const ladderOfStall = (s: Stall | undefined) => (s ? ladderOf(s) : null);
const REPO = "albernhagen/medi";

const check = (name: string, conclusion: string): HeadCheck => ({
  name,
  status: "completed",
  conclusion: conclusion as HeadCheck["conclusion"],
  sourceId: null,
});

describe("stall ladder", () => {
  let clock: number;
  let tracker: InMemoryWorkTracker;
  let active: string[];
  let builds: object[];
  let stalls: InMemoryStallStore;
  let headChecks: Record<string, HeadCheck[]>;
  let contains: boolean;
  let updateBranch: ReturnType<typeof vi.fn<() => Promise<string>>>;
  let fixStalled: ReturnType<typeof vi.fn<() => Promise<unknown>>>;
  let fresh: ReturnType<typeof vi.fn<(...args: unknown[]) => Promise<unknown>>>;
  let release: ReturnType<typeof vi.fn<() => Promise<boolean>>>;
  let ladder: StallLadder;
  let buildsHeld: boolean;
  let onMain: boolean;

  beforeEach(async () => {
    clock = Date.parse("2026-12-22T08:00:00.000Z");
    const now = () => new Date(clock);
    tracker = new InMemoryWorkTracker(now);
    active = [];
    builds = [];
    stalls = new InMemoryStallStore();
    headChecks = { head: [check("ci", "failure")], tip: [check("ci", "success")] };
    contains = false;
    buildsHeld = false;
    onMain = false;
    updateBranch = vi.fn(async () => "updated");
    fixStalled = vi.fn(async () => ({ id: "fix-1" }));
    fresh = vi.fn(async () => ({ run: { id: "build-2" }, queued: null }));
    release = vi.fn(async () => true);
    const deps: StallLadderDeps = {
      stalls,
      tracker,
      runStore: {
        listActive: async () => active.map((ticketId) => ({ ticketId })) as never,
        listForTicket: async () => builds as never,
      },
      host: {
        listRequiredChecks: async () => [{ name: "ci", sourceId: null }],
        listHeadChecks: async (_repo, sha) => ({ items: headChecks[sha] ?? [], complete: true }),
        branchSha: async () => "tip",
        headContains: async () => contains,
        updateBranch: updateBranch as never,
      },
      fixer: { fixStalled: fixStalled as never },
      freshBuilds: { request: fresh as never },
      leases: { release },
      buildsHeld: async () => buildsHeld,
      waitsOnMain: async () => onMain,
      now,
    };
    ladder = new StallLadder(deps);
    await tracker.createProject({ name: "Medi", key: "MEDI", repos: [REPO] });
    await tracker.updateProject("medi", { buildEnabled: true });
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => vi.restoreAllMocks());

  const project = async () => (await tracker.getProject("medi"))!;

  async function ticket(stage: Stage = "ready_for_review"): Promise<Ticket> {
    const t = await tracker.createTicket("medi", { title: "Work", type: "chore" }, "andy");
    return tracker.updateTicket(
      "medi",
      t.id,
      { stage: { to: stage, forced: true, reason: null } },
      "andy",
    );
  }

  const found = (t: Ticket, n: number, blocked: string[] = []): FoundStall => ({
    ticketId: t.id,
    ticketKey: t.key,
    stage: t.stage,
    prNumber: n,
    idleSince: "2026-12-22T05:00:00.000Z",
    blocked,
  });

  const pr = (n: number): PullRequest =>
    ({
      number: n,
      url: `https://github.com/${REPO}/pull/${n}`,
      headSha: "head",
      baseRef: "main",
      state: "open",
    }) as PullRequest;

  const record = (list: FoundStall[]) =>
    stalls.record("medi", list, [], new Date(clock).toISOString());

  const run = async (prs: [string, number][], may = () => true) =>
    ladder.project(await project(), REPO, new Map(prs.map(([k, n]) => [k, pr(n)])), may);

  const steps = async (t: Ticket) =>
    ladderOfStall((await stalls.listOpen("medi")).find((s) => s.ticketId === t.id))?.rungs ?? [];

  it("GivenARedPrThatWaitsForMainsFix_WhenPassed_ThenNoStepRunsAndItIsNotRebuilt", async () => {
    const t = await ticket();
    await record([found(t, 7)]);
    onMain = true;
    expect(await run([[t.key, 7]])).toEqual([]);
    expect(await steps(t)).toEqual([]);
    onMain = false;
    expect(await run([[t.key, 7]])).not.toEqual([]);
  });

  it("GivenAStalledPr_WhenPassesRunHourly_ThenEachStepRunsOnceInOrderThenNothingMore", async () => {
    const t = await ticket();
    await record([found(t, 7)]);
    const hour = async () => {
      clock += HOUR;
      await record([found(t, 7)]);
      return run([[t.key, 7]]);
    };
    await run([[t.key, 7]]);
    expect(updateBranch).toHaveBeenCalledWith(REPO, 7, "head");
    await hour();
    expect(fixStalled).toHaveBeenCalledTimes(1);
    await hour();
    expect(fresh).toHaveBeenCalledWith("medi", t.id, "autopilot", true);
    await hour();
    expect(release).toHaveBeenCalledTimes(1);
    expect((await steps(t)).map((r) => [r.step, r.outcome])).toEqual([
      ["update_from_main", "started"],
      ["fix", "started"],
      ["fresh_build", "started"],
      ["release_lease", "started"],
    ]);
    // Every step ran: later passes run nothing more on this stall.
    expect(await hour()).toEqual([]);
    expect(updateBranch).toHaveBeenCalledTimes(1);
  });

  it("GivenAStepSkippedOrFailed_WhenTheLadderRuns_ThenItRecordsWhyAndRunsTheNextStep", async () => {
    const t = await ticket();
    await record([found(t, 7)]);
    headChecks.tip = [check("ci", "failure")];
    fixStalled.mockRejectedValueOnce(new Error("GitHub said no"));
    const done = await run([[t.key, 7]]);
    expect(done.map((r) => [r.step, r.outcome])).toEqual([
      ["update_from_main", "skipped"],
      ["fix", "failed"],
      ["fresh_build", "started"],
    ]);
    expect(done[0]!.note).toBe("Main hasn't fixed its failing checks.");
    expect(done[1]!.note).toContain("GitHub said no");
    expect(updateBranch).not.toHaveBeenCalled();
  });

  it("GivenWorkRestarted_WhenTheTicketStallsAgain_ThenItsLadderStartsEmpty", async () => {
    const t = await ticket();
    await record([found(t, 7)]);
    await run([[t.key, 7]]);
    // A task started: the stall check closes the stall.
    clock += HOUR;
    await record([]);
    clock += HOUR;
    await record([found(t, 7)]);
    expect(await steps(t)).toEqual([]);
    await run([[t.key, 7]]);
    expect(updateBranch).toHaveBeenCalledTimes(2);
  });

  it("GivenSeveralStalls_WhenTheLadderRuns_ThenABlockerInReviewGoesFirstAndTheHourlyCapHolds", async () => {
    const a = await ticket("in_progress");
    const b = await ticket("ready_for_review");
    const c = await ticket("ready_for_review");
    await record([found(a, 1, ["MEDI-9", "MEDI-8"]), found(b, 2), found(c, 3, ["MEDI-7"])]);
    const done = await run([
      [a.key, 1],
      [b.key, 2],
      [c.key, 3],
    ]);
    expect(LADDER_STARTS_HOURLY_CAP).toBe(2);
    expect(done.map((r) => r.ticket)).toEqual([c.key, a.key]);
    expect(await steps(b)).toEqual([]);
    // Next pass in the same hour: the cap holds, nothing starts.
    expect(await run([[b.key, 2]])).toEqual([]);
    // Next hour: it resumes, at the same (first) step.
    clock += HOUR + 1;
    await record([found(a, 1, ["MEDI-9", "MEDI-8"]), found(b, 2), found(c, 3, ["MEDI-7"])]);
    const next = await run([[b.key, 2]]);
    expect(next.map((r) => [r.ticket, r.step])).toEqual([[b.key, "update_from_main"]]);
  });

  it("GivenAStalledPrWithGreenChecks_WhenTheLadderRuns_ThenThePrIsNotClosedAndRebuilt", async () => {
    const t = await ticket();
    await record([found(t, 7)]);
    headChecks.head = [check("ci", "success")];
    fixStalled.mockResolvedValueOnce(null);
    const done = await run([[t.key, 7]]);
    expect(done.map((r) => [r.step, r.outcome])).toEqual([
      ["update_from_main", "skipped"],
      ["fix", "skipped"],
      ["fresh_build", "skipped"],
      ["release_lease", "started"],
    ]);
    expect(done[2]!.note).toBe("No required check fails on it: the PR stays.");
    expect(fresh).not.toHaveBeenCalled();
  });

  it("GivenQuotaHoldsNewBuilds_WhenTheRebuildStepIsDue_ThenThePrStaysOpenAndTheStepRunsLater", async () => {
    const t = await ticket();
    await record([found(t, 7)]);
    updateBranch.mockResolvedValue("conflict");
    fixStalled.mockResolvedValue(null);
    buildsHeld = true;
    await run([[t.key, 7]]);
    expect(fresh).not.toHaveBeenCalled();
    expect((await steps(t)).map((r) => r.step)).toEqual(["update_from_main", "fix"]);
    // The stop lasts longer than the ladder's hold: the stall repair still stays off it.
    for (let held = 0; held <= LADDER_HOLD_MS; held += HOUR) {
      clock += HOUR;
      await run([[t.key, 7]]);
      expect(ladderHolds((await stalls.listOpen("medi"))[0]!, new Date(clock))).toBe(true);
    }
    expect(fresh).not.toHaveBeenCalled();
    buildsHeld = false;
    clock += HOUR;
    expect(ladderHolds((await stalls.listOpen("medi"))[0]!, new Date(clock))).toBe(true);
    await run([[t.key, 7]]);
    expect(fresh).toHaveBeenCalledTimes(1);
    expect((await stalls.listOpen("medi"))[0]!.ladder?.heldAt).toBeUndefined();
    // The hold itself still ends when no pass records it.
    expect(ladderHolds((await stalls.listOpen("medi"))[0]!, new Date(clock + LADDER_HOLD_MS))).toBe(
      false,
    );
  });

  it("GivenQuotaHoldsNewBuilds_WhenAGreenPrStalls_ThenItStillReleasesItsLease", async () => {
    const t = await ticket();
    await record([found(t, 7)]);
    headChecks.head = [check("ci", "success")];
    fixStalled.mockResolvedValue(null);
    buildsHeld = true;
    const done = await run([[t.key, 7]]);
    expect(done.map((r) => [r.step, r.outcome])).toEqual([
      ["update_from_main", "skipped"],
      ["fix", "skipped"],
      ["fresh_build", "skipped"],
      ["release_lease", "started"],
    ]);
  });

  it("GivenManyStallsHeldByQuota_WhenAnotherStallsAndTheStopLasts_ThenItIsWorkedAndAllHoldsLast", async () => {
    const held = await Promise.all(Array.from({ length: 5 }, () => ticket()));
    const list = held.map((t, i) => found(t, i + 1, ["MEDI-9"]));
    const prs = held.map((t, i): [string, number] => [t.key, i + 1]);
    await record(list);
    updateBranch.mockResolvedValue("conflict");
    fixStalled.mockResolvedValue(null);
    buildsHeld = true;
    await run(prs);
    clock += HOUR;
    await run(prs);
    const late = await ticket();
    await record([...list, found(late, 6)]);
    const next = await run([...prs, [late.key, 6]]);
    expect(next.map((r) => r.ticket)).toEqual([late.key, late.key]);
    for (let on = 0; on <= LADDER_HOLD_MS; on += HOUR) {
      clock += HOUR;
      await run([...prs, [late.key, 6]]);
    }
    const open = await stalls.listOpen("medi");
    expect(open.filter((s) => ladderHolds(s, new Date(clock)))).toHaveLength(6);
    expect(fresh).not.toHaveBeenCalled();
    // The stop lifts: every one is rebuilt, at most two an hour (lease releases take places too).
    buildsHeld = false;
    for (let i = 0; i < 6; i++) {
      clock += HOUR + 1;
      await run([...prs, [late.key, 6]]);
    }
    expect(new Set(fresh.mock.calls.map((c) => c[1])).size).toBe(6);
  });

  it("GivenHeldPrs_WhenOneTurnsGreenOrLeavesThePass_ThenItIsNoLongerHeld", async () => {
    const all = await Promise.all(Array.from({ length: 5 }, () => ticket()));
    const prs = all.map((t, i): [string, number] => [t.key, i + 1]);
    await record(all.map((t, i) => found(t, i + 1)));
    updateBranch.mockResolvedValue("conflict");
    fixStalled.mockResolvedValue(null);
    buildsHeld = true;
    await run(prs);
    clock += HOUR;
    await run(prs);
    // The last one's PR leaves the pass; the others' checks pass on a re-run.
    headChecks.head = [check("ci", "success")];
    for (let on = 0; on <= LADDER_HOLD_MS; on += HOUR) {
      clock += HOUR;
      await run(prs.slice(0, 4));
    }
    expect(release).toHaveBeenCalledTimes(4);
    expect(fresh).not.toHaveBeenCalled();
    const gone = (await stalls.listOpen("medi")).find((s) => s.ticketId === all[4]!.id)!;
    expect(ladderHolds(gone, new Date(clock))).toBe(false);
  });

  it("GivenHeldPrsThatStayRed_WhenOnlyALaterOneTurnsGreen_ThenItsTurnComesAndItReleasesItsLease", async () => {
    const all = await Promise.all(Array.from({ length: 6 }, () => ticket()));
    const prs = all.map((t, i): [string, number] => [t.key, i + 1]);
    // Fewer tickets wait behind each next one, so the order without turns is 1 to 6.
    await record(
      all.map((t, i) =>
        found(
          t,
          i + 1,
          Array.from({ length: 6 - i }, () => "MEDI-9"),
        ),
      ),
    );
    updateBranch.mockResolvedValue("conflict");
    fixStalled.mockResolvedValue(null);
    buildsHeld = true;
    await run(prs);
    clock += HOUR;
    await run(prs);
    headChecks.green = [check("ci", "success")];
    const open = new Map(
      prs.map(([k, n]) => [k, n === 4 ? { ...pr(n), headSha: "green" } : pr(n)]),
    );
    for (let i = 0; i < 2; i++) {
      clock += HOUR;
      await ladder.project(await project(), REPO, open, () => true);
    }
    expect(release).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledWith("medi", all[3]!.id);
  });

  it("GivenStallsTheLadderCannotWorkAhead_WhenTheQuotaStopLifts_ThenTheHeldRebuildStillRuns", async () => {
    const stuck = await Promise.all(Array.from({ length: 3 }, () => ticket()));
    const t = await ticket();
    const list = [...stuck.map((s, i) => found(s, i + 1, ["MEDI-9"])), found(t, 7)];
    const prs: [string, number][] = [
      ...stuck.map((s, i): [string, number] => [s.key, i + 1]),
      [t.key, 7],
    ];
    for (const s of stuck) {
      await tracker.updateTicket("medi", s.id, { fields: { needsAttention: true } }, "andy");
    }
    await record(list);
    updateBranch.mockResolvedValue("conflict");
    fixStalled.mockResolvedValue(null);
    buildsHeld = true;
    await run(prs);
    buildsHeld = false;
    clock += HOUR;
    await run(prs);
    expect(fresh).toHaveBeenCalledTimes(1);
    expect(fresh).toHaveBeenCalledWith("medi", t.id, "autopilot", true);
  });

  it("GivenAMergeRefusedOverScanAlerts_WhenTheLadderRuns_ThenThePrIsRebuiltAsForAFailedCheck", async () => {
    // AI-1484: the tool's run passed, but GitHub refused this head over its alerts.
    const t = await ticket();
    await record([found(t, 7)]);
    headChecks.head = [check("ci", "success"), check("CodeQL", "success")];
    const reading = scanReading("CodeQL", headChecks.head);
    const scanRefusal = { headSha: "head", tool: "CodeQL", reading };
    builds = [
      { links: { pullRequest: `https://github.com/${REPO}/pull/7` }, prFix: { scanRefusal } },
    ];
    fixStalled.mockResolvedValueOnce(null);
    const done = await run([[t.key, 7]]);
    expect(done.map((r) => [r.step, r.outcome])).toEqual([
      ["update_from_main", "skipped"],
      ["fix", "skipped"],
      ["fresh_build", "started"],
    ]);
  });

  it("GivenAStartedStallClosedOrReopenedWithinTheHour_WhenTheLadderRuns_ThenTheHourlyCapStillCountsIt", async () => {
    const a = await ticket();
    const b = await ticket();
    const c = await ticket();
    const d = await ticket();
    await record([found(a, 1)]);
    expect((await run([[a.key, 1]])).map((r) => r.outcome)).toEqual(["started"]);
    // The update restarted work on A: the stall check closes its stall.
    clock += 60_000;
    await record([found(b, 2)]);
    expect((await run([[b.key, 2]])).map((r) => r.outcome)).toEqual(["started"]);
    // B's stall closes too, and A stalls again: both started steps still count, so nothing starts.
    clock += 60_000;
    await record([found(a, 1), found(c, 3), found(d, 4)]);
    expect(
      await run([
        [a.key, 1],
        [c.key, 3],
        [d.key, 4],
      ]),
    ).toEqual([]);
    expect(updateBranch).toHaveBeenCalledTimes(2);
  });

  it("GivenTwoInstancesRacing_WhenBothRunTheLadder_ThenTheStepRunsOnce", async () => {
    const t = await ticket();
    await record([found(t, 7)]);
    await Promise.all([run([[t.key, 7]]), run([[t.key, 7]])]);
    expect(updateBranch).toHaveBeenCalledTimes(1);
    expect((await steps(t)).map((r) => r.step)).toEqual(["update_from_main"]);
  });

  it("GivenThePassHeld_WhenTheLadderRuns_ThenNothingStarts", async () => {
    const t = await ticket();
    await record([found(t, 7)]);
    expect(await run([[t.key, 7]], () => false)).toEqual([]);
    expect(await steps(t)).toEqual([]);
  });

  it("GivenATaskRunningANeedsYouFlagOrRunningChecks_WhenTheLadderRuns_ThenTheStallIsSkipped", async () => {
    const busy = await ticket();
    const flagged = await ticket();
    const running = await ticket();
    await tracker.updateTicket("medi", flagged.id, { fields: { needsAttention: true } }, "andy");
    active = [busy.id];
    headChecks.head = [{ ...check("ci", "failure"), status: "in_progress", conclusion: null }];
    await record([found(busy, 1), found(flagged, 2), found(running, 3)]);
    const done = await run([
      [busy.key, 1],
      [flagged.key, 2],
      [running.key, 3],
    ]);
    expect(done).toEqual([]);
  });

  it("GivenStalls_WhenOrdered_ThenBlockingTicketsInReviewComeFirst", () => {
    const s = (key: string, stage: Stage, blocked: string[], firstSeenAt: string) =>
      ({ ticketKey: key, stage, blocked, firstSeenAt }) as never;
    const order = ladderOrder([
      s("A", "in_progress", ["X", "Y"], "2026-12-01"),
      s("B", "ready_for_review", [], "2026-11-01"),
      s("C", "ready_for_review", ["X"], "2026-12-02"),
    ]);
    expect(order.map((x: { ticketKey: string }) => x.ticketKey)).toEqual(["C", "A", "B"]);
  });

  it("GivenMainsChecks_WhenJudged_ThenMainFixedACheckOnlyWhenItPassedThere", () => {
    expect(mainFixed([check("ci", "failure")], [check("ci", "success")])).toBe(true);
    expect(mainFixed([check("ci", "failure")], [check("ci", "failure")])).toBe(false);
    expect(mainFixed([], [check("ci", "success")])).toBe(false);
  });
});
