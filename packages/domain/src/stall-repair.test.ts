import {
  InMemoryRunStore,
  InMemoryStallStore,
  InMemoryWorkTracker,
  STALL_ACTED_READ_MAX,
  type FoundStall,
  type Stage,
  type Ticket,
} from "@andy/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DomainError } from "./errors";
import {
  STALL_COOLDOWN_MS,
  STALL_REPAIR_MAX,
  STALL_STARTS_DAILY_CAP,
  StallRepair,
  stallStep,
} from "./stall-repair";
import { LADDER_HOLD_MS } from "./stall-ladder";
import { PLATFORM_UPDATE_BUG_PREFIX, checkSetLine } from "./platform-update-prs";

/** AI-988: the stall repair starts the matching step, or files a platform fix, and records it. */

const HOUR = 3_600_000;

describe("stall repair", () => {
  let clock: number;
  let tracker: InMemoryWorkTracker;
  let runStore: InMemoryRunStore;
  let stalls: InMemoryStallStore;
  let start: ReturnType<typeof vi.fn<(...args: unknown[]) => Promise<unknown>>>;
  let fileFix: ReturnType<typeof vi.fn<(...args: unknown[]) => Promise<string | null>>>;
  let updatePr: ReturnType<typeof vi.fn<(...args: unknown[]) => Promise<unknown>>>;
  let getPr: ReturnType<typeof vi.fn<(repo: string, n: number) => Promise<unknown>>>;
  let repair: StallRepair;
  let buildsHeld: boolean;
  let waitsOnMain: ReturnType<typeof vi.fn<(...args: unknown[]) => Promise<boolean>>>;

  beforeEach(async () => {
    clock = Date.parse("2026-12-22T08:00:00.000Z");
    const now = () => new Date(clock);
    tracker = new InMemoryWorkTracker(now);
    runStore = new InMemoryRunStore(now);
    stalls = new InMemoryStallStore();
    start = vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({ id: "run-1" }));
    fileFix = vi.fn<(...args: unknown[]) => Promise<string | null>>(async () => "AI-900");
    updatePr = vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({ id: "sync-1" }));
    getPr = vi.fn(async (_repo: string, n: number) => ({
      number: n,
      headRef: "MEDI-1/work",
      state: "open",
      draft: false,
      fromFork: false,
      intoDefaultBranch: true,
    }));
    repair = new StallRepair({
      tracker,
      stalls,
      runs: { start } as never,
      runStore,
      host: { getPullRequest: getPr as never },
      syncs: { updateOwnedPr: updatePr } as never,
      fixer: { stalled: fileFix },
      buildsHeld: async () => buildsHeld,
      waitsOnMain: (...args) => waitsOnMain(...args),
      now,
    });
    buildsHeld = false;
    waitsOnMain = vi.fn(async () => false);
    await tracker.createProject({ name: "Medi", key: "MEDI", repos: ["albernhagen/medi"] });
    await tracker.updateProject("medi", { buildEnabled: true });
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => vi.restoreAllMocks());

  const project = async () => (await tracker.getProject("medi"))!;

  async function ticket(stage: Stage): Promise<Ticket> {
    const t = await tracker.createTicket("medi", { title: "Work", type: "chore" }, "andy");
    return tracker.updateTicket(
      "medi",
      t.id,
      { stage: { to: stage, forced: true, reason: null } },
      "andy",
    );
  }

  const found = (t: Ticket, prNumber: number | null = null): FoundStall => ({
    ticketId: t.id,
    ticketKey: t.key,
    stage: t.stage,
    prNumber,
    idleSince: "2026-12-22T05:00:00.000Z",
    blocked: [],
  });

  async function stalled(list: FoundStall[]) {
    await stalls.record("medi", list, [], new Date(clock).toISOString());
  }

  const linkPr = (t: Ticket, n: number, repo = "albernhagen/medi") =>
    tracker.linkPullRequest(
      "medi",
      t.id,
      { number: n, url: `https://github.com/${repo}/pull/${n}`, state: "open" },
      "system",
    );

  const actionOf = async (t: Ticket) =>
    (await stalls.listOpen("medi")).find((s) => s.ticketId === t.id)?.action ?? null;

  it("GivenAStallInProgressWithNoPr_WhenRepaired_ThenItsBuildStartsAndIsRecorded", async () => {
    const t = await ticket("in_progress");
    await stalled([found(t)]);
    await repair.project(await project());
    expect(start).toHaveBeenCalledWith("medi", t.id, "build");
    expect(await actionOf(t)).toMatchObject({ kind: "started", step: "build", fixKey: null });
    expect(fileFix).not.toHaveBeenCalled();
  });

  it("GivenAStallWithAPr_WhenRepaired_ThenAnUpdateFromMainStarts", async () => {
    const t = await ticket("ready_for_review");
    await linkPr(t, 12);
    await stalled([found(t, 12)]);
    await repair.project(await project());
    expect(getPr).toHaveBeenCalledWith("albernhagen/medi", 12);
    expect(updatePr).toHaveBeenCalledTimes(1);
    expect(updatePr.mock.calls[0]![2]).toMatchObject({ number: 12 });
    expect(await actionOf(t)).toMatchObject({ kind: "started", step: "sync" });
  });

  it("GivenAPrThatWaitsForMainsFix_WhenRepaired_ThenNothingStartsAndItsTicketIsNotFlagged", async () => {
    const t = await ticket("ready_for_review");
    await linkPr(t, 12);
    await stalled([found(t, 12)]);
    waitsOnMain.mockResolvedValue(true);
    await repair.project(await project());
    expect(waitsOnMain).toHaveBeenCalledWith(await project(), expect.anything(), 12);
    expect(updatePr).not.toHaveBeenCalled();
    expect(fileFix).not.toHaveBeenCalled();
    expect((await tracker.getTicket("medi", t.id))?.needsAttention).toBe(false);
    // Nothing is recorded, so the next check after main's fix acts on it at once.
    expect(await actionOf(t)).toBeNull();
    waitsOnMain.mockResolvedValue(false);
    await repair.project(await project());
    expect(updatePr).toHaveBeenCalledTimes(1);
  });

  it("GivenNoStepFits_WhenRepaired_ThenTheTicketIsFlaggedAtOnceAndNoFixIsFiled", async () => {
    const t = await ticket("ready_for_review");
    await stalled([found(t)]);
    await repair.project(await project());
    expect(start).not.toHaveBeenCalled();
    expect(fileFix).not.toHaveBeenCalled();
    const after = await tracker.getTicket("medi", t.id);
    expect(after?.needsAttention).toBe(true);
    expect(after?.needsYouReason).toMatchObject({ kind: "system", cause: "review_no_pr" });
    expect(JSON.stringify(after?.needsYouReason)).toContain("move it to Done");
    expect(JSON.stringify(after?.needsYouReason)).not.toContain("daily cap");
    expect(await actionOf(t)).toMatchObject({ kind: "flagged", step: null, fixKey: null });
  });

  it("GivenAStallWhoseLinkedPrIsOpen_WhenRepaired_ThenItIsNeverFlaggedAsHavingNoPr (AI-1323)", async () => {
    // An App PR's owner: linked to its open PR, but no agent task of its own named the PR.
    const t = await ticket("ready_for_review");
    await tracker.updateTicket(
      "medi",
      t.id,
      { fields: { title: "App PR: Update platform files" } },
      "system",
    );
    await linkPr(t, 477);
    await stalled([found(t)]);
    getPr.mockResolvedValueOnce({ number: 477, headRef: "baseline/update-23954ad" });
    await repair.project(await project());
    const after = await tracker.getTicket("medi", t.id);
    expect(JSON.stringify(after?.needsYouReason)).not.toContain("no PR");
    expect(after?.needsYouReason).toMatchObject({ cause: "stalled" });
    expect(JSON.stringify(after?.needsYouReason)).toContain("PR #477");
    // The unowned PR sweep works an App PR: no update from main on its branch.
    expect(updatePr).not.toHaveBeenCalled();
    expect(fileFix).not.toHaveBeenCalled();
  });

  /** An owner ticket of App PR 477, blocked by `blockedBy`, with the repair told the platform's project. */
  async function waitingOwner(blockedBy: string[]): Promise<Ticket> {
    repair = new StallRepair({
      tracker,
      stalls,
      runs: { start } as never,
      runStore,
      host: { getPullRequest: getPr as never },
      syncs: { updateOwnedPr: updatePr } as never,
      fixer: { stalled: fileFix },
      platformProjectId: "ai",
      now: () => new Date(clock),
    });
    const t = await ticket("ready_for_review");
    await tracker.updateTicket(
      "medi",
      t.id,
      { fields: { title: "App PR: Update platform files", blockedBy } },
      "system",
    );
    await linkPr(t, 477);
    await stalled([found(t)]);
    return t;
  }

  async function platformTicket(title: string, body: string, stage: Stage = "ready") {
    if (!(await tracker.getProject("ai"))) {
      await tracker.createProject({ name: "Andy Intelligence", key: "AI", repos: [] });
    }
    const t = await tracker.createTicket("ai", { title, type: "bug", body }, "system");
    return tracker.updateTicket(
      "ai",
      t.id,
      { stage: { to: stage, forced: true, reason: null } },
      "system",
    );
  }
  const bugTitle = `${PLATFORM_UPDATE_BUG_PREFIX}ci is red in a managed repo`;
  const bugBody = `Red.\n\n${checkSetLine(["ci"])}`;

  it("GivenAnOwnerTicketBlockedByAPlatformBug_WhenItStalls_ThenItWaitsOnItOutOfNeedsYou (AI-1323)", async () => {
    const bug = await platformTicket(bugTitle, bugBody);
    const t = await waitingOwner([bug.key]);
    await repair.project(await project());
    expect((await tracker.getTicket("medi", t.id))?.needsAttention).toBe(false);
    expect(await actionOf(t)).toMatchObject({ kind: "filed", fixKey: bug.key });
    expect(updatePr).not.toHaveBeenCalled();
    expect(fileFix).not.toHaveBeenCalled();
  });

  it("GivenAnOwnerTicketBlockedByAnotherTicketFirst_WhenItStalls_ThenItWaitsOnThePlatformBugOnly (AI-1323)", async () => {
    const other = await platformTicket("Fix bot PR #12", "A grouped platform fix.");
    const bug = await platformTicket(bugTitle, bugBody);
    const t = await waitingOwner([other.key, bug.key]);
    await repair.project(await project());
    expect(await actionOf(t)).toMatchObject({ kind: "filed", fixKey: bug.key });
  });

  it("GivenAnOwnerTicketBlockedByNoOpenPlatformBug_WhenItStalls_ThenItIsNotSilenced (AI-1323)", async () => {
    const other = await platformTicket("Fix bot PR #12", "A grouped platform fix.");
    const closed = await platformTicket(bugTitle, bugBody, "done");
    const t = await waitingOwner([other.key, closed.key, "MEDI-99"]);
    await repair.project(await project());
    const action = await actionOf(t);
    expect(action?.note).not.toContain("waits on");
    expect(action).toMatchObject({ kind: "flagged" });
    expect((await tracker.getTicket("medi", t.id))?.needsAttention).toBe(true);
  });

  it("GivenTheStartIsRefused_WhenRepaired_ThenItFilesAFixAndRecordsTheRefusal", async () => {
    start.mockRejectedValueOnce(new DomainError("run_limit", "MEDI-1 has 3 build tasks"));
    const t = await ticket("in_progress");
    await stalled([found(t)]);
    await repair.project(await project());
    expect((fileFix.mock.calls[0]![1] as { why: string }).why).toContain("its build was refused");
    const action = await actionOf(t);
    expect(action).toMatchObject({ kind: "filed", step: "build", fixKey: "AI-900" });
    expect(action?.note).toContain("MEDI-1 has 3 build tasks");
  });

  it("GivenNoStepFitsInVerifying_WhenRepaired_ThenItIsFlaggedToMoveOutOfVerifying", async () => {
    const t = await ticket("verifying");
    await stalled([found(t)]);
    await repair.project(await project());
    const after = await tracker.getTicket("medi", t.id);
    expect(after?.needsYouReason).toMatchObject({ kind: "system", cause: "verifying_stuck" });
    expect(after?.needsYouReason).not.toHaveProperty("start");
    expect(JSON.stringify(after?.needsYouReason)).toContain("Plan:");
    expect(fileFix).not.toHaveBeenCalled();
  });

  it("GivenACappedBuildAndTheFixCap_WhenRepaired_ThenItIsFlaggedToStartItsBuildAgain", async () => {
    start.mockRejectedValueOnce(new DomainError("run_limit", "MEDI-1 has 3 build tasks"));
    fileFix.mockResolvedValueOnce(null);
    const t = await ticket("in_progress");
    await stalled([found(t)]);
    await repair.project(await project());
    expect((await tracker.getTicket("medi", t.id))?.needsYouReason).toMatchObject({
      cause: "start_failed",
      start: { refusedBy: "cap", step: "build" },
    });
  });

  it("GivenAStalledAgentPr_WhenRepaired_ThenItIsFlaggedOnItsPrAndNoFixIsFiled", async () => {
    getPr.mockResolvedValueOnce({ number: 12, headRef: "agent/MEDI-1/x" });
    const t = await ticket("ready_for_review");
    await linkPr(t, 12);
    await stalled([found(t, 12)]);
    await repair.project(await project());
    expect(updatePr).not.toHaveBeenCalled();
    expect(fileFix).not.toHaveBeenCalled();
    expect((await tracker.getTicket("medi", t.id))?.needsYouReason).toMatchObject({
      cause: "stalled",
    });
    expect(await actionOf(t)).toMatchObject({ kind: "flagged", step: "sync" });
  });

  it("GivenAStalledAgentPrInTheMergeQueue_WhenRepaired_ThenItsNoteSaysItWaitsThereWithItsPosition", async () => {
    const entry = (number: number, lastNote: string | null) => ({ number, lastNote });
    const queue = {
      get: vi.fn(async () => ({
        entries: [entry(11, null), entry(12, "pending: checks_pending")],
      })),
    };
    const queued = new StallRepair({
      tracker,
      stalls,
      runs: { start } as never,
      runStore,
      host: { getPullRequest: getPr as never },
      syncs: { updateOwnedPr: updatePr } as never,
      fixer: { stalled: fileFix },
      queue: queue as never,
      now: () => new Date(clock),
    });
    getPr.mockResolvedValueOnce({ number: 12, headRef: "agent/MEDI-1/x" });
    const t = await ticket("ready_for_review");
    await linkPr(t, 12);
    await stalled([found(t, 12)]);
    await queued.project(await project());
    expect(queue.get).toHaveBeenCalledWith("albernhagen/medi");
    const note = JSON.stringify((await tracker.getTicket("medi", t.id))?.needsYouReason);
    expect(note).toContain(
      "PR #12 waits in the merge queue (position 2 of 2, last waiting on pending: checks_pending)",
    );
    expect(note).not.toContain("update from main was refused");
    expect(fileFix).not.toHaveBeenCalled();
  });

  it("GivenTheMergeQueueCannotBeRead_WhenAnAgentPrStalls_ThenItIsFlaggedWithTheRefusalAsBefore", async () => {
    const queued = new StallRepair({
      tracker,
      stalls,
      runs: { start } as never,
      runStore,
      host: { getPullRequest: getPr as never },
      syncs: { updateOwnedPr: updatePr } as never,
      fixer: { stalled: fileFix },
      queue: { get: () => Promise.reject(new Error("down")) },
      now: () => new Date(clock),
    });
    getPr.mockResolvedValueOnce({ number: 12, headRef: "agent/MEDI-1/x" });
    const t = await ticket("ready_for_review");
    await linkPr(t, 12);
    await stalled([found(t, 12)]);
    await queued.project(await project());
    expect(JSON.stringify((await tracker.getTicket("medi", t.id))?.needsYouReason)).toContain(
      "an agent PR gets no update from main here",
    );
  });

  it("GivenTheLadderOn_WhenAPrStallsBeforeItsLadderEnds_ThenNothingStartsOrIsFlagged", async () => {
    const laddered = new StallRepair({
      tracker,
      stalls,
      runs: { start } as never,
      runStore,
      host: { getPullRequest: getPr as never },
      syncs: { updateOwnedPr: updatePr } as never,
      fixer: { stalled: fileFix },
      ladder: true,
      now: () => new Date(clock),
    });
    getPr.mockResolvedValue({ number: 12, headRef: "agent/MEDI-1/x" });
    const t = await ticket("ready_for_review");
    await linkPr(t, 12);
    await stalled([found(t, 12)]);
    await laddered.project(await project());
    expect((await tracker.getTicket("medi", t.id))?.needsAttention).toBe(false);
    expect(await actionOf(t)).toBeNull();
    // Every ladder step ran: the repair acts as before.
    const at = new Date(clock).toISOString();
    const [stall] = await stalls.listOpen("medi");
    const rungs = (["update_from_main", "fix", "fresh_build", "release_lease"] as const).map(
      (step) => ({ step, outcome: "skipped" as const, note: "", at }),
    );
    await stalls.writeLadder("medi", t.id, null, { stallSince: stall!.firstSeenAt, rungs });
    await laddered.project(await project());
    expect(await actionOf(t)).toMatchObject({ kind: "flagged", step: "sync" });
  });

  it("GivenTheLadderNeverReachesAPrStall_WhenItsHoldRunsOut_ThenTheRepairFlagsIt", async () => {
    const laddered = new StallRepair({
      tracker,
      stalls,
      runs: { start } as never,
      runStore,
      host: { getPullRequest: getPr as never },
      syncs: { updateOwnedPr: updatePr } as never,
      fixer: { stalled: fileFix },
      ladder: true,
      now: () => new Date(clock),
    });
    getPr.mockResolvedValue({ number: 12, headRef: "agent/MEDI-1/x" });
    const t = await ticket("ready_for_review");
    await linkPr(t, 12);
    await stalled([found(t, 12)]);
    // Its checks never settle, so the ladder records no step on it.
    clock += LADDER_HOLD_MS - 1;
    await laddered.project(await project());
    expect(await actionOf(t)).toBeNull();
    clock += 1;
    await laddered.project(await project());
    expect(await actionOf(t)).toMatchObject({ kind: "flagged", step: "sync" });
  });

  it("GivenAMultiRepoProject_WhenAPrStalls_ThenItsUpdateReadsThePrInTheTicketsRepo", async () => {
    const t = await ticket("ready_for_review");
    await linkPr(t, 12, "albernhagen/medi-api");
    await stalled([found(t, 12)]);
    const both = { ...(await project()), repos: ["albernhagen/medi", "albernhagen/medi-api"] };
    await repair.project(both);
    expect(getPr).toHaveBeenCalledWith("albernhagen/medi-api", 12);
    expect(updatePr).toHaveBeenCalledTimes(1);
  });

  it("GivenNoLinkedPrMatches_WhenAPrStalls_ThenNoPrIsReadByNumberAlone", async () => {
    const t = await ticket("ready_for_review");
    await stalled([found(t, 12)]);
    await repair.project(await project());
    expect(getPr).not.toHaveBeenCalled();
    expect(updatePr).not.toHaveBeenCalled();
    expect(await actionOf(t)).toMatchObject({ kind: "filed" });
  });

  it("GivenTheStartRecordFails_WhenRepaired_ThenNothingStarts", async () => {
    const t = await ticket("in_progress");
    await stalled([found(t)]);
    vi.spyOn(stalls, "setAction").mockRejectedValueOnce(new Error("write failed"));
    await repair.project(await project());
    expect(start).not.toHaveBeenCalled();
  });

  it("GivenAStartMade_WhenTheLaterRecordFails_ThenTheNextCheckStartsNothingMore", async () => {
    const t = await ticket("in_progress");
    await stalled([found(t)]);
    // The start is recorded before it is made; a failing write after it loses nothing.
    const write = vi.spyOn(stalls, "setAction");
    await repair.project(await project());
    expect(start).toHaveBeenCalledTimes(1);
    expect(write.mock.invocationCallOrder[0]!).toBeLessThan(start.mock.invocationCallOrder[0]!);
    write.mockRejectedValue(new Error("write failed"));
    clock += HOUR;
    await stalled([found(t)]);
    await repair.project(await project());
    expect(start).toHaveBeenCalledTimes(1);
    expect(await actionOf(t)).toMatchObject({ kind: "started", step: "build" });
  });

  it("GivenTheDailyCap_WhenMoreStallsWait_ThenTheRestWaitWithoutAFixOrFlag", async () => {
    const tickets = await Promise.all(
      Array.from({ length: STALL_STARTS_DAILY_CAP + 1 }, () => ticket("in_progress")),
    );
    await stalled(tickets.map((t) => found(t)));
    await repair.project(await project());
    expect(start).toHaveBeenCalledTimes(STALL_STARTS_DAILY_CAP);
    expect(fileFix).not.toHaveBeenCalled();
    const last = tickets[STALL_STARTS_DAILY_CAP]!;
    expect(await actionOf(last)).toBeNull();
    expect((await tracker.getTicket("medi", last.id))?.needsAttention).toBeFalsy();
    // The next pass, once a day's start has aged out, starts it.
    clock += 25 * HOUR;
    await stalled([found(last)]);
    await repair.project(await project());
    expect(start).toHaveBeenCalledTimes(STALL_STARTS_DAILY_CAP + 1);
  });

  it("GivenTheQuotaStopsNewBuilds_WhenABuildStalls_ThenItWaitsAndStartsOnceTheQuotaResets", async () => {
    const t = await ticket("in_progress");
    await stalled([found(t)]);
    buildsHeld = true;
    await repair.project(await project());
    expect(start).not.toHaveBeenCalled();
    expect(fileFix).not.toHaveBeenCalled();
    expect(await actionOf(t)).toBeNull();
    buildsHeld = false;
    await repair.project(await project());
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("GivenStartsEarlierToday_WhenANewStallWaits_ThenTheCapCountsThem", async () => {
    const first = await Promise.all(
      Array.from({ length: STALL_STARTS_DAILY_CAP }, () => ticket("in_progress")),
    );
    await stalled(first.map((t) => found(t)));
    await repair.project(await project());
    // They moved: their stalls close, but their starts still count for the day.
    clock += HOUR;
    const late = await ticket("in_progress");
    await stalled([found(late)]);
    await repair.project(await project());
    expect(start).toHaveBeenCalledTimes(STALL_STARTS_DAILY_CAP);
    expect(await actionOf(late)).toBeNull();
    expect(fileFix).not.toHaveBeenCalled();
  });

  it("GivenTheActionReadIsCut_WhenRepaired_ThenTheDayCountsAsUsed", async () => {
    vi.spyOn(stalls, "listActedSince").mockResolvedValue(
      Array.from({ length: STALL_ACTED_READ_MAX }, () => ({}) as never),
    );
    const t = await ticket("in_progress");
    await stalled([found(t)]);
    await repair.project(await project());
    expect(start).not.toHaveBeenCalled();
    expect(await actionOf(t)).toMatchObject({ kind: "filed" });
    expect((fileFix.mock.calls[0]![1] as { why: string }).why).toContain("can't be counted");
  });

  it("GivenAStallInItsCooldown_WhenRepairedAgain_ThenNothingMoreStarts", async () => {
    const t = await ticket("in_progress");
    await stalled([found(t)]);
    await repair.project(await project());
    clock += STALL_COOLDOWN_MS - HOUR;
    // It closed and stalled again: its action carries over.
    await stalls.record("medi", [], [], new Date(clock).toISOString());
    await stalled([found(t)]);
    await repair.project(await project());
    expect(start).toHaveBeenCalledTimes(1);
    clock += 2 * HOUR;
    await stalled([found(t)]);
    await repair.project(await project());
    expect(start).toHaveBeenCalledTimes(2);
  });

  it("GivenATicketAlreadyInNeedsYou_WhenRepaired_ThenNothingStartsAndItIsRecorded", async () => {
    const t = await ticket("in_progress");
    await tracker.updateTicket("medi", t.id, { fields: { needsAttention: true } }, "andy");
    await stalled([found(t)]);
    await repair.project(await project());
    expect(start).not.toHaveBeenCalled();
    expect(fileFix).not.toHaveBeenCalled();
    expect(await actionOf(t)).toMatchObject({ kind: "flagged", step: null });
  });

  it("GivenASessionHoldsTheTicket_WhenRepaired_ThenNothingStartsAndNothingIsFlagged", async () => {
    const t = await ticket("ready_for_review");
    await tracker.updateTicket(
      "medi",
      t.id,
      { fields: { overrides: { assignee: "session" } } },
      "andy",
    );
    await stalled([found(t)]);
    expect(await repair.project(await project())).toEqual([]);
    expect(start).not.toHaveBeenCalled();
    expect(fileFix).not.toHaveBeenCalled();
    expect((await tracker.getTicket("medi", t.id))?.needsAttention).toBe(false);
  });

  it("GivenManyStalls_WhenRepaired_ThenAtMostTheCheckCapAreHandled", async () => {
    const tickets = await Promise.all(
      Array.from({ length: STALL_REPAIR_MAX + 2 }, () => ticket("verifying")),
    );
    await stalled(tickets.map((t) => found(t)));
    const done = await repair.project(await project());
    expect(done).toHaveLength(STALL_REPAIR_MAX);
  });

  it("GivenAPausedProject_WhenRepaired_ThenNothingHappens", async () => {
    const t = await ticket("in_progress");
    await stalled([found(t)]);
    await tracker.updateProject("medi", { paused: true });
    expect(await repair.project(await project())).toEqual([]);
    expect(start).not.toHaveBeenCalled();
  });

  it.each([
    [{ state: "closed" }, "isn't open"],
    [{ headRef: "feature/x" }, "isn't a session branch"],
    [{ draft: true }, "a draft"],
    [{ fromFork: true }, "from a fork"],
    [{ intoDefaultBranch: false }, "not into the default branch"],
  ])(
    "GivenAPrNoUpdateFromMainMayTake_WhenRepaired_ThenAndyIsFlaggedWithTheReasonAndNoFixIsFiled",
    async (fields, words) => {
      getPr.mockResolvedValue({
        number: 12,
        headRef: "MEDI-1/work",
        state: "open",
        draft: false,
        fromFork: false,
        intoDefaultBranch: true,
        ...fields,
      });
      updatePr.mockResolvedValue(null);
      const t = await ticket("ready_for_review");
      await linkPr(t, 12);
      await stalled([found(t, 12)]);
      await repair.project(await project());
      expect(updatePr).not.toHaveBeenCalled();
      expect(fileFix).not.toHaveBeenCalled();
      const action = await actionOf(t);
      expect(action).toMatchObject({ kind: "flagged", step: "sync", fixKey: null });
      expect(action?.note).toContain(words);
    },
  );

  it("GivenAnEligiblePrTheUpdateRefuses_WhenRepaired_ThenAPlatformFixIsStillFiled", async () => {
    updatePr.mockResolvedValue(null);
    const t = await ticket("ready_for_review");
    await linkPr(t, 12);
    await stalled([found(t, 12)]);
    await repair.project(await project());
    expect(updatePr).toHaveBeenCalledOnce();
    expect(fileFix).toHaveBeenCalledOnce();
    expect(await actionOf(t)).toMatchObject({ kind: "filed", fixKey: "AI-900" });
  });

  it("GivenATicketWhoseNewestTaskWasARefine_WhenItsStepIsPicked_ThenItIsARefine", () => {
    expect(stallStep({ stage: "in_progress", prNumber: null }, [{ step: "refine" }])).toBe(
      "refine",
    );
    expect(stallStep({ stage: "ready_for_review", prNumber: null }, [])).toBeNull();
  });
});
