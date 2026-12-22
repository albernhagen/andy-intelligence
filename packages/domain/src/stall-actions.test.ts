import {
  InMemoryRunStore,
  InMemoryStallStore,
  InMemoryWorkTracker,
  type FoundStall,
  type Project,
  type Stage,
  type Ticket,
} from "@andy/contracts";
import { type Mock, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flagForAndy } from "./needs-you-reason";
import { PlatformFixes, isPlatformFix } from "./platform-fixes";
import { STALL_FIX_DAILY_CAP } from "./stall-fixes";
import {
  STALL_ACTION_COOLDOWN_MS,
  STALL_STARTS_DAILY_CAP,
  StallActions,
  type StallStarter,
  stallDue,
  stallFlagCause,
  stallStep,
} from "./stall-actions";
import { isOwnedPrBranch } from "./sync-runs";
import { TicketService } from "./tickets";

/** AI-988: each stall gets its matching step started, or a platform ticket and a flag. */

const HOUR = 3_600_000;

describe("stallStep", () => {
  it("GivenInProgressWithNoPr_ThenItsBuildOrItsRefineWhenThatWasItsNewestTask", () => {
    expect(stallStep({ stage: "in_progress", prNumber: null }, "build")).toBe("build");
    expect(stallStep({ stage: "in_progress", prNumber: null }, null)).toBe("build");
    expect(stallStep({ stage: "in_progress", prNumber: null }, "refine")).toBe("refine");
  });

  it("GivenReadyForReviewWithAPr_ThenAnUpdateFromMain", () => {
    expect(stallStep({ stage: "ready_for_review", prNumber: 7 }, "build")).toBe("sync");
  });

  it("GivenVerifyingOrAPrInAnotherStage_ThenNoStepFits", () => {
    expect(stallStep({ stage: "verifying", prNumber: null }, "build")).toBeNull();
    expect(stallStep({ stage: "verifying", prNumber: 7 }, "build")).toBeNull();
    expect(stallStep({ stage: "ready_for_review", prNumber: null }, "build")).toBeNull();
  });
});

describe("isOwnedPrBranch", () => {
  it("GivenABuildsAgentBranch_ThenNo_GivenASessionBranch_ThenYes", () => {
    expect(isOwnedPrBranch("agent/AI-988/TmNvNihsLDzeERUNY9V2")).toBe(false);
    expect(isOwnedPrBranch("claude/fix-stalls")).toBe(true);
    expect(isOwnedPrBranch("main")).toBe(false);
  });
});

describe("stallFlagCause", () => {
  it("GivenEachStepOrStage_ThenACauseWhoseActionFitsIt", () => {
    const at = (stage: Stage, prNumber: number | null = null) => ({ stage, prNumber });
    expect(stallFlagCause(at("in_progress"), "build")).toBe("build_cap");
    expect(stallFlagCause(at("in_progress"), "refine")).toBe("refine_cap");
    expect(stallFlagCause(at("ready_for_review", 7), "sync")).toBe("sync_cap");
    expect(stallFlagCause(at("verifying", 7), null)).toBe("verifying_stuck");
    expect(stallFlagCause(at("ready_for_review"), null)).toBe("review_no_pr");
    expect(stallFlagCause(at("ready_for_review", 7), null)).toBe("build_cap");
  });
});

describe("stallDue", () => {
  const now = new Date("2026-12-22T12:00:00.000Z");
  const action = (at: number) => ({
    kind: "started" as const,
    step: "build" as const,
    at: new Date(at).toISOString(),
    fixKey: null,
    refusal: null,
    note: "Started.",
  });

  it("GivenNoActionOrOnePastTheCooldown_ThenDue_ElseNot", () => {
    expect(stallDue({ action: null }, now)).toBe(true);
    expect(stallDue({ action: action(now.getTime() - STALL_ACTION_COOLDOWN_MS) }, now)).toBe(true);
    expect(stallDue({ action: action(now.getTime() - STALL_ACTION_COOLDOWN_MS + 1) }, now)).toBe(
      false,
    );
  });
});

describe("StallActions", () => {
  let clock: number;
  let tracker: InMemoryWorkTracker;
  let runs: InMemoryRunStore;
  let stalls: InMemoryStallStore;
  let start: Mock<StallStarter["start"]>;
  let actions: StallActions;
  let medi: Project;
  let ai: string;

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    clock = Date.parse("2026-12-22T08:00:00.000Z");
    const now = () => new Date(clock);
    tracker = new InMemoryWorkTracker(now);
    runs = new InMemoryRunStore(now);
    stalls = new InMemoryStallStore();
    ai = (await tracker.createProject({ name: "AI", key: "AI", repos: ["a/ai"] })).id;
    const m = await tracker.createProject({ name: "Medi", key: "MEDI", repos: ["a/medi"] });
    medi = await tracker.updateProject(m.id, { buildEnabled: true });
    const service = new TicketService(tracker, null, async () => {}, now);
    const fixes = new PlatformFixes(
      tracker,
      () => service,
      { start: vi.fn(), activeForTicket: async () => [] },
      runs,
      ai,
      now,
    );
    start = vi.fn<StallStarter["start"]>(async () => true);
    actions = new StallActions({
      stalls,
      tracker,
      runs,
      starter: { start },
      fixes,
      now,
    });
  });

  afterEach(() => vi.restoreAllMocks());

  async function stalled(stage: Stage, prNumber: number | null = null): Promise<Ticket> {
    const t = await tracker.createTicket(medi.id, { title: "Work", type: "chore" }, "andy");
    const moved = await tracker.updateTicket(
      medi.id,
      t.id,
      { stage: { to: stage, forced: true, reason: null } },
      "andy",
    );
    const found: FoundStall = {
      ticketId: moved.id,
      ticketKey: moved.key,
      stage,
      prNumber,
      idleSince: new Date(clock - 3 * HOUR).toISOString(),
      blocked: [],
    };
    const known = (await stalls.listOpen(medi.id)).map((s): FoundStall => ({
      ticketId: s.ticketId,
      ticketKey: s.ticketKey,
      stage: s.stage,
      prNumber: s.prNumber,
      idleSince: s.idleSince,
      blocked: s.blocked,
    }));
    await stalls.record(medi.id, [...known, found], [], new Date(clock).toISOString());
    return moved;
  }

  const actionOf = async (t: Ticket) =>
    (await stalls.listOpen(medi.id)).find((s) => s.ticketId === t.id)?.action ?? null;
  const fixTickets = async () => (await tracker.listTickets(ai)).filter(isPlatformFix);

  it("GivenAStallWithAMatchingStepUnderTheCap_WhenActed_ThenItStartsAndIsRecorded", async () => {
    const t = await stalled("in_progress");

    await actions.act(medi);

    expect(start).toHaveBeenCalledWith(
      expect.objectContaining({ id: medi.id }),
      expect.objectContaining({ id: t.id }),
      "build",
      null,
    );
    expect(await actionOf(t)).toMatchObject({ kind: "started", step: "build", fixKey: null });
    expect(await fixTickets()).toEqual([]);
  });

  it("GivenAPrInReview_WhenActed_ThenItsUpdateFromMainStartsWithThePrNumber", async () => {
    const t = await stalled("ready_for_review", 7);

    await actions.act(medi);

    expect(start).toHaveBeenCalledWith(expect.anything(), expect.anything(), "sync", 7);
    expect(await actionOf(t)).toMatchObject({ kind: "started", step: "sync" });
  });

  it("GivenNoStepFits_WhenActed_ThenAPlatformTicketIsFiledFlaggedWithAPlanAndTheTicketWaitsOnIt", async () => {
    const t = await stalled("verifying");

    await actions.act(medi);

    expect(start).not.toHaveBeenCalled();
    const [fix] = await fixTickets();
    expect(fix).toMatchObject({ stage: "ready", needsAttention: true });
    expect(fix!.needsYouReason).toMatchObject({ kind: "system", cause: "platform_fix" });
    expect(JSON.stringify(fix!.needsYouReason)).toContain("Plan:");
    expect(fix!.body).toContain(`${t.key} has sat in Verifying`);
    expect((await tracker.getTicket(medi.id, t.id))!.blockedBy).toEqual([fix!.key]);
    expect(await actionOf(t)).toMatchObject({ kind: "flagged", step: null, fixKey: fix!.key });
  });

  it("GivenTheStartIsRefused_WhenActed_ThenItIsFiledAndFlaggedWithTheRefusalRecorded", async () => {
    start.mockRejectedValueOnce(new Error("the ticket's build cap is reached"));
    const t = await stalled("in_progress");

    await actions.act(medi);

    const [fix] = await fixTickets();
    expect(fix!.body).toContain("the ticket's build cap is reached");
    expect(await actionOf(t)).toMatchObject({
      kind: "flagged",
      step: "build",
      fixKey: fix!.key,
      refusal: "the ticket's build cap is reached",
    });
  });

  it("GivenAPrOnABuildsBranch_WhenTheStarterFindsNoStepFits_ThenItIsFiledAsNoStepNotARefusal", async () => {
    start.mockResolvedValueOnce(false);
    const t = await stalled("ready_for_review", 7);

    await actions.act(medi);

    const [fix] = await fixTickets();
    expect(fix!.body).toContain("no automatic step fits");
    expect(await actionOf(t)).toMatchObject({
      kind: "flagged",
      step: null,
      fixKey: fix!.key,
      refusal: null,
    });
  });

  it("GivenTheActionCannotBeRecorded_WhenActed_ThenNothingStarts", async () => {
    await stalled("in_progress");
    vi.spyOn(stalls, "setAction").mockRejectedValue(new Error("firestore down"));

    await actions.act(medi);

    expect(start).not.toHaveBeenCalled();
  });

  it("GivenARefusedStart_ThenItStillCountsAgainstTheDailyCap", async () => {
    start.mockRejectedValue(new Error("refused"));
    for (let i = 0; i < STALL_STARTS_DAILY_CAP; i++) await stalled("in_progress");
    await actions.act(medi);
    expect(start).toHaveBeenCalledTimes(STALL_STARTS_DAILY_CAP);

    await stalled("in_progress");
    await actions.act(medi);

    expect(start).toHaveBeenCalledTimes(STALL_STARTS_DAILY_CAP);
  });

  it("GivenTheDailyStartCapReached_WhenActed_ThenTheNextStallIsFiledAndFlaggedInstead", async () => {
    const started: Ticket[] = [];
    for (let i = 0; i < STALL_STARTS_DAILY_CAP; i++) started.push(await stalled("in_progress"));
    await actions.act(medi);
    expect(start).toHaveBeenCalledTimes(STALL_STARTS_DAILY_CAP);

    const late = await stalled("in_progress");
    await actions.act(medi);

    expect(start).toHaveBeenCalledTimes(STALL_STARTS_DAILY_CAP);
    expect(await actionOf(late)).toMatchObject({ kind: "flagged", step: "build" });
    expect((await actionOf(late))!.fixKey).not.toBeNull();
  });

  it("GivenAStallActedOn_WhenCheckedAgainWithinTheCooldown_ThenNoSecondStep", async () => {
    const t = await stalled("in_progress");
    await actions.act(medi);
    clock += STALL_ACTION_COOLDOWN_MS - 60_000;

    await actions.act(medi);

    expect(start).toHaveBeenCalledTimes(1);
    clock += 60_000;
    await actions.act(medi);
    expect(start).toHaveBeenCalledTimes(2);
    expect(await actionOf(t)).toMatchObject({ kind: "started" });
  });

  it("GivenAStallThatClosedAndCameBack_WhenActedWithinTheCooldown_ThenNoSecondStep", async () => {
    const t = await stalled("in_progress");
    await actions.act(medi);
    // Moving again closes it; stalled again an hour later it comes back with its last action.
    await stalls.record(medi.id, [], [], new Date(clock + HOUR).toISOString());
    clock += 2 * HOUR;
    await stalls.record(
      medi.id,
      [
        {
          ticketId: t.id,
          ticketKey: t.key,
          stage: "in_progress",
          prNumber: null,
          idleSince: new Date(clock - 3 * HOUR).toISOString(),
          blocked: [],
        },
      ],
      [],
      new Date(clock).toISOString(),
    );

    await actions.act(medi);

    expect(start).toHaveBeenCalledTimes(1);
  });

  it("GivenThePlatformTicketCapReached_WhenNoStepFits_ThenTheStalledTicketItselfIsFlaggedWithAPlan", async () => {
    // Three signatures (stage and step), so each would file its own ticket; the cap is two.
    expect(STALL_FIX_DAILY_CAP).toBe(2);
    await stalled("verifying");
    await stalled("ready_for_review");
    const last = await stalled("in_progress");
    start.mockRejectedValue(new Error("refused"));

    await actions.act(medi);

    expect(await fixTickets()).toHaveLength(STALL_FIX_DAILY_CAP);
    const flagged = (await tracker.getTicket(medi.id, last.id))!;
    expect(flagged.needsAttention).toBe(true);
    expect(JSON.stringify(flagged.needsYouReason)).toContain("Plan: start its build here");
    expect(await actionOf(last)).toMatchObject({
      kind: "flagged",
      fixKey: null,
      refusal: "refused",
    });
  });

  it("GivenAnOpenPlatformTicketForTheSameKind_WhenAnotherStallHasNoStep_ThenItWaitsOnTheSameOne", async () => {
    const a = await stalled("verifying");
    const b = await stalled("verifying");

    await actions.act(medi);

    const [fix] = await fixTickets();
    expect(await fixTickets()).toHaveLength(1);
    expect((await tracker.getTicket(medi.id, a.id))!.blockedBy).toEqual([fix!.key]);
    expect((await tracker.getTicket(medi.id, b.id))!.blockedBy).toEqual([fix!.key]);
  });

  it("GivenAPausedProjectOrAFlaggedTicket_WhenActed_ThenNothingIsDone", async () => {
    const t = await stalled("in_progress");
    expect(await actions.act({ ...medi, paused: true })).toEqual([]);
    await flagForAndy(tracker, t, "build_cap", "Needs you: build gave up.", new Date(clock));
    expect(await actions.act(medi)).toEqual([]);
    expect(start).not.toHaveBeenCalled();
  });
});
