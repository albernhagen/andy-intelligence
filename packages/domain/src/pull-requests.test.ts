import {
  InMemoryWorkTracker,
  type CodeHostEvent,
  type NewTicket,
  type Project,
  type PullRequest,
  type Run,
  type Stage,
  type Ticket,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PullRequestTickets, outcomeOf, ticketKeyFor } from "./pull-requests";
import { TicketService } from "./tickets";

const readyStory: NewTicket = {
  type: "feature",
  title: "Board",
  body: "Andy can't see tickets.",
  acceptanceCriteria: ["WHEN Andy opens the board THE SYSTEM SHALL list tickets"],
  size: "S",
  sizeReason: "one screen",
};

type PrEvent = Extract<CodeHostEvent, { kind: "pull_request" }>;

const prEvent = (action: string, pr: Partial<PullRequest> = {}): PrEvent => ({
  kind: "pull_request",
  deliveryId: "d-1",
  projectId: "ai",
  repo: "albernhagen/andy-intelligence",
  action,
  receivedAt: "2026-11-04T12:00:00.000Z",
  pullRequest: {
    number: 70,
    state: "open",
    draft: false,
    title: "AI-1: something",
    bodyFirstLine: "",
    fromFork: false,
    intoDefaultBranch: true,
    headRef: "AI-1/something",
    headSha: "abc",
    baseRef: "main",
    url: "https://github.com/albernhagen/andy-intelligence/pull/70",
    ...pr,
  },
});

describe("ticketKeyFor", () => {
  it("GivenAKeyInTheBranch_WhenResolved_ThenThatKey", () => {
    expect(ticketKeyFor("AI", { headRef: "AI-14-pr-moves", bodyFirstLine: "" })).toBe("AI-14");
    expect(ticketKeyFor("AI", { headRef: "feat/AI-7", bodyFirstLine: "AI-9" })).toBe("AI-7");
  });

  it("GivenNoKeyInTheBranch_WhenTheBodyLinksTheTicket_ThenTheKeyFromTheLink", () => {
    expect(
      ticketKeyFor("AI", {
        headRef: "m1.x/pr-ticket-moves",
        bodyFirstLine: "https://ai.andybernhagen.com/p/ai/t/AI-14",
      }),
    ).toBe("AI-14");
  });

  it("GivenOtherProjectsKeysOrLookAlikes_WhenResolved_ThenSkipped", () => {
    expect(ticketKeyFor("AI", { headRef: "SHA-256", bodyFirstLine: "OPS-3 then AI-4" })).toBe(
      "AI-4",
    );
    expect(ticketKeyFor("AI", { headRef: "xAI-1", bodyFirstLine: "AI-1x ai-2 AI-" })).toBeNull();
  });
});

describe("outcomeOf", () => {
  it("GivenPullRequestActions_WhenClassified_ThenOpenedMergedClosedOrNothing", () => {
    expect(outcomeOf("opened", { state: "open" })).toBe("opened");
    expect(outcomeOf("ready_for_review", { state: "open" })).toBe("opened");
    expect(outcomeOf("reopened", { state: "open" })).toBe("opened");
    expect(outcomeOf("closed", { state: "merged" })).toBe("merged");
    expect(outcomeOf("closed", { state: "closed" })).toBe("closed");
    expect(outcomeOf("synchronize", { state: "open" })).toBeNull();
    expect(outcomeOf("edited", { state: "open" })).toBeNull();
  });
});

describe("PullRequestTickets", () => {
  let tracker: InMemoryWorkTracker;
  let service: TicketService;
  let prs: PullRequestTickets;
  let project: Project;

  beforeEach(async () => {
    // A ticking clock, so a write that lands mid-walk changes `updatedAt` (a real conflict).
    let tick = Date.parse("2026-11-05T12:00:00.000Z");
    tracker = new InMemoryWorkTracker(() => new Date((tick += 1000)));
    service = new TicketService(tracker);
    prs = new PullRequestTickets(service, tracker);
    project = await tracker.createProject({ name: "AI", key: "AI" });
  });

  /** AI-1 at `stage`, reached by Andy's forced move. */
  async function ticketAt(stage: Stage): Promise<Ticket> {
    const t = await service.create(project.id, readyStory, "andy");
    if (stage === "backlog") return t;
    return service.move(project.id, t.id, stage, "andy", { force: true, reason: "setup" });
  }

  const reload = async (t: Ticket) => (await tracker.getTicket(project.id, t.id))!;
  const systemEvents = async (t: Ticket) =>
    (await tracker.listEvents(project.id, t.id)).filter((e) => e.actor === "system");

  it("GivenAnInProgressTicket_WhenItsPullRequestOpens_ThenReadyForReviewAndLinked", async () => {
    const t = await ticketAt("in_progress");
    const result = await prs.apply(prEvent("opened"), project);
    expect(result).toMatchObject({ result: "linked", ticket: "AI-1", moves: ["ready_for_review"] });
    expect((await reload(t)).stage).toBe("ready_for_review");
    const events = await systemEvents(t);
    expect(events.map((e) => e.kind)).toEqual(["pr_linked", "stage_changed"]);
    expect(events[0]?.data).toMatchObject({ number: 70, state: "open" });
    expect(events[1]).toMatchObject({
      data: { forced: false },
      body: expect.stringContaining("#70"),
    });
  });

  describe("ADR holds (AI-384)", () => {
    const hold = (holder: string) => ({
      holder,
      now: "2026-11-05T12:00:00.000Z",
      expiresAt: "2026-11-12T12:00:00.000Z",
      perHolder: 5,
      perProject: 20,
    });

    it("GivenATicketHoldsAdrNumbers_WhenItsPullRequestMerges_ThenTheyAreReleased", async () => {
      await ticketAt("ready_for_review");
      await tracker.holdAdrNumber(project.id, 160, hold("AI-1"));
      await tracker.holdAdrNumber(project.id, 160, hold("AI-9"));
      const result = await prs.apply(prEvent("closed", { state: "merged" }), project);
      expect(result.releasedAdrs).toEqual([161]);
      expect(await tracker.releaseAdrHolds(project.id, "AI-9")).toEqual([162]);
    });

    it("GivenATicketHoldsAnAdrNumber_WhenItsPullRequestClosesUnmerged_ThenItIsReleased", async () => {
      await ticketAt("ready_for_review");
      await tracker.holdAdrNumber(project.id, 160, hold("AI-1"));
      const result = await prs.apply(prEvent("closed", { state: "closed" }), project);
      expect(result.releasedAdrs).toEqual([161]);
    });

    it("GivenAPullRequestIntoAnotherBranch_WhenItCloses_ThenTheHoldsAreKept", async () => {
      await ticketAt("ready_for_review");
      await tracker.holdAdrNumber(project.id, 160, hold("AI-1"));
      const result = await prs.apply(
        prEvent("closed", { state: "closed", intoDefaultBranch: false }),
        project,
      );
      expect(result.releasedAdrs).toBeUndefined();
      expect(await tracker.releaseAdrHolds(project.id, "AI-1")).toEqual([161]);
    });

    it("GivenATicketHoldsAnAdrNumber_WhenItsPullRequestOpens_ThenItIsKept", async () => {
      await ticketAt("in_progress");
      await tracker.holdAdrNumber(project.id, 160, hold("AI-1"));
      const result = await prs.apply(prEvent("opened"), project);
      expect(result.releasedAdrs).toBeUndefined();
      expect(await tracker.releaseAdrHolds(project.id, "AI-1")).toEqual([161]);
    });

    it("GivenTheReleaseFails_WhenThePullRequestMerges_ThenTheTicketStillMoves", async () => {
      const t = await ticketAt("ready_for_review");
      vi.spyOn(tracker, "releaseAdrHolds").mockRejectedValueOnce(new Error("down"));
      vi.spyOn(console, "log").mockImplementation(() => {});
      await prs.apply(prEvent("closed", { state: "merged" }), project);
      expect((await reload(t)).stage).toBe("done");
    });
  });

  it("GivenAReadyTicket_WhenItsPullRequestOpens_ThenItStepsThroughInProgress", async () => {
    const t = await ticketAt("ready");
    const result = await prs.apply(prEvent("opened"), project);
    expect(result.moves).toEqual(["in_progress", "ready_for_review"]);
    expect((await reload(t)).stage).toBe("ready_for_review");
  });

  it("GivenADraftPullRequest_WhenItOpens_ThenLinkedOnly", async () => {
    const t = await ticketAt("in_progress");
    expect(await prs.apply(prEvent("opened", { draft: true }), project)).toMatchObject({
      moves: [],
    });
    expect((await reload(t)).stage).toBe("in_progress");
  });

  it("GivenABacklogTicketWithoutTheDor_WhenItsPullRequestOpens_ThenReadyForReview", async () => {
    const t = await service.create(project.id, { type: "feature", title: "Bare" }, "andy");
    const result = await prs.apply(prEvent("opened"), project);
    expect(result.moves).toEqual(["ready", "in_progress", "ready_for_review"]);
    expect((await reload(t)).stage).toBe("ready_for_review");
  });

  it("GivenABacklogTicketWithOpenQuestions_WhenItsPullRequestMerges_ThenDoneAndQuestionsWithdrawn", async () => {
    const t = await ticketAt("backlog");
    await service.ask(project.id, t.id, { text: "Which?" }, "agent:r1");
    const result = await prs.apply(prEvent("closed", { state: "merged" }), project);
    expect(result.moves).toEqual(["ready", "in_progress", "ready_for_review", "done"]);
    expect(await reload(t)).toMatchObject({ stage: "done", needsAttention: false });
    expect(await tracker.listQuestions({ ticketId: t.id, status: "open" })).toEqual([]);
    expect(await service.needsYou()).toEqual({ questions: [], tickets: [], waitingBehind: {} });
  });

  it("GivenAFlagFromAnOldClose_WhenItsPullRequestMerges_ThenNeedsYouCleared", async () => {
    const t = await ticketAt("ready_for_review");
    await prs.apply(prEvent("closed", { number: 69, state: "closed" }), project);
    await prs.apply(prEvent("closed", { state: "merged" }), project);
    expect(await reload(t)).toMatchObject({ stage: "done", needsAttention: false });
  });

  describe("couldn't-merge flag (AI-578)", () => {
    let verifying: PullRequestTickets;

    beforeEach(async () => {
      verifying = new PullRequestTickets(service, tracker, { verifying: true });
      project = await tracker.updateProject(project.id, { deployKind: "cloud-run" });
    });

    /** AI-1 in review, flagged `cause` with `note`. */
    async function flaggedInReview(
      cause: "merge_failed" | "sync_stopped" | "merge_hold" | "todo",
      note: string,
    ) {
      const t = await ticketAt("ready_for_review");
      await service.flag(project.id, t.id, "system", { cause, note });
      return t;
    }

    it("GivenAQueueDropOfThisPr_WhenItMergesIntoVerifying_ThenTheFlagIsCleared", async () => {
      const t = await flaggedInReview(
        "merge_failed",
        "Needs you: the merge queue dropped PR #70 (asked by andy): checks failed.",
      );
      const result = await verifying.apply(prEvent("closed", { state: "merged" }), project);
      expect(result).toMatchObject({ moves: ["verifying"], unflagged: true });
      expect(await reload(t)).toMatchObject({ stage: "verifying", needsAttention: false });
    });

    it("GivenAMergeFailedFlagAndAnOpenQuestion_WhenThePrMerges_ThenTheQuestionsStayTheAsk", async () => {
      const t = await flaggedInReview("merge_failed", "Auto-merge of PR #70 failed; it waits.");
      await service.ask(project.id, t.id, { text: "Which?" }, "agent:r1");
      await service.flag(project.id, t.id, "system", {
        cause: "merge_failed",
        note: "Auto-merge of PR #70 failed; it waits.",
      });
      const result = await verifying.apply(prEvent("closed", { state: "merged" }), project);
      expect(result.unflagged).toBe(false);
      expect((await reload(t)).needsYouReason).toMatchObject({ cause: "questions" });
    });

    it("GivenAMergeFailedFlagForAnotherPr_WhenThisPrMerges_ThenTheFlagStays", async () => {
      const t = await flaggedInReview("merge_failed", "Auto-merge of PR #700 failed; it waits.");
      const result = await verifying.apply(prEvent("closed", { state: "merged" }), project);
      expect(result.unflagged).toBeUndefined();
      expect(await reload(t)).toMatchObject({ stage: "verifying", needsAttention: true });
    });

    it("GivenAnUpdateFromMainStopOnThisPr_WhenItMerges_ThenTheConflictFlagIsCleared", async () => {
      // AI-786: a merged PR conflicts with nothing.
      const t = await flaggedInReview(
        "sync_stopped",
        "Update from main stopped on PR #70 (a conflict it couldn't resolve).",
      );
      const result = await verifying.apply(prEvent("closed", { state: "merged" }), project);
      expect(result.unflagged).toBe(true);
      expect((await reload(t)).needsAttention).toBe(false);
    });

    it("GivenAnOnlyYouMergeFlagOnThisPr_WhenItMerges_ThenTheFlagIsCleared", async () => {
      // AI-891: an older note names no PR: it is about the ticket's own.
      const t = await flaggedInReview("merge_hold", "The PR won't auto-merge (protected_path).");
      const result = await verifying.apply(prEvent("closed", { state: "merged" }), project);
      expect(result.unflagged).toBe(true);
      expect((await reload(t)).needsAttention).toBe(false);
    });

    it("GivenAnOnlyYouMergeFlagForAnotherPr_WhenThisPrMerges_ThenTheFlagStays", async () => {
      const t = await flaggedInReview("merge_hold", "PR #700 is green and only you merge it.");
      await verifying.apply(prEvent("closed", { state: "merged" }), project);
      expect((await reload(t)).needsYouReason).toMatchObject({ cause: "merge_hold" });
    });

    it("GivenAnotherCause_WhenThePrMerges_ThenTheFlagStays", async () => {
      const t = await flaggedInReview("todo", "Look at PR #70 again.");
      await verifying.apply(prEvent("closed", { state: "merged" }), project);
      expect((await reload(t)).needsYouReason).toMatchObject({ cause: "todo" });
    });

    it("GivenAPrClosedFlagFromAnotherPr_WhenThisPrMerges_ThenTheFlagStays", async () => {
      const t = await ticketAt("ready_for_review");
      await verifying.apply(prEvent("closed", { number: 69, state: "closed" }), project);
      await verifying.apply(prEvent("opened"), project);
      await verifying.apply(prEvent("closed", { state: "merged" }), project);
      expect((await reload(t)).needsYouReason).toMatchObject({ cause: "pr_closed" });
    });

    it("GivenAMergeFailedFlag_WhenThePrMergesIntoANonDefaultBranch_ThenTheFlagStays", async () => {
      const t = await flaggedInReview(
        "merge_failed",
        "PR #70 merged into feature, but recording it failed.",
      );
      const merged = prEvent("closed", {
        state: "merged",
        baseRef: "feature",
        intoDefaultBranch: false,
      });
      await verifying.apply(merged, project);
      expect((await reload(t)).needsAttention).toBe(true);
    });
  });

  describe("a session's hold (AI-1267)", () => {
    let verifying: PullRequestTickets;

    beforeEach(async () => {
      verifying = new PullRequestTickets(service, tracker, { verifying: true });
      project = await tracker.updateProject(project.id, { deployKind: "cloud-run" });
    });

    /** AI-1 held by a session, with PRs #912 and #952 open. */
    async function heldWithTwoPrs(): Promise<Ticket> {
      const t = await ticketAt("in_progress");
      await service.setWorker(project.id, t.id, "session", "andy");
      await verifying.apply(prEvent("opened", { number: 912 }), project);
      await verifying.apply(prEvent("opened", { number: 952 }), project);
      return t;
    }

    it("GivenTwoOpenPrs_WhenTheFirstMergesIntoVerifying_ThenTheSessionKeepsTheTicket", async () => {
      const t = await heldWithTwoPrs();
      const merged = prEvent("closed", { number: 912, state: "merged" });
      expect(await verifying.apply(merged, project)).toMatchObject({ moves: ["verifying"] });
      expect((await reload(t)).overrides.assignee).toBe("session");
    });

    it("GivenTheOtherPrClosed_WhenTheLastMergesIntoVerifying_ThenThePickClears", async () => {
      const t = await heldWithTwoPrs();
      await verifying.apply(prEvent("closed", { number: 952, state: "closed" }), project);
      await verifying.apply(prEvent("opened", { number: 912 }), project);
      await verifying.apply(prEvent("closed", { number: 912, state: "merged" }), project);
      expect(await reload(t)).toMatchObject({ stage: "verifying" });
      expect((await reload(t)).overrides.assignee).toBeUndefined();
    });

    it("GivenTwoOpenPrs_WhenTheFirstMergesToDone_ThenThePickClears", async () => {
      const t = await heldWithTwoPrs();
      project = await tracker.updateProject(project.id, { deployKind: "none" });
      await verifying.apply(prEvent("closed", { number: 912, state: "merged" }), project);
      expect(await reload(t)).toMatchObject({ stage: "done" });
      expect((await reload(t)).overrides.assignee).toBeUndefined();
    });
  });

  it("GivenARunInFlight_WhenItsPullRequestMerges_ThenTheRunIsCancelledAndCommented", async () => {
    const run = { id: "r1", step: "refine", links: {} } as Run;
    const cancelForTicket = vi.fn(async () => [run]);
    const refineNext = vi.fn(async () => undefined);
    service = new TicketService(tracker, { cancelForTicket }, refineNext);
    prs = new PullRequestTickets(service, tracker);
    const t = await ticketAt("backlog");
    await prs.apply(prEvent("closed", { state: "merged" }), project);
    expect(cancelForTicket).toHaveBeenCalledWith(project.id, t.id);
    expect(refineNext).toHaveBeenCalledWith(project.id);
    const last = (await tracker.listEvents(project.id, t.id)).at(-1);
    expect(last).toMatchObject({ kind: "comment", actor: "system" });
    expect(last?.body).toContain("r1");
    expect((await reload(t)).stage).toBe("done");
  });

  it("GivenAWriteLandsMidWalk_WhenItsPullRequestMerges_ThenTheWalkStillReachesDone", async () => {
    const t = await ticketAt("backlog");
    const update = tracker.updateTicket.bind(tracker);
    let stageWrites = 0;
    tracker.updateTicket = async (projectId, ticketId, change, actor) => {
      if (change.stage && ++stageWrites === 2) {
        // A run report lands between the first and second step.
        await update(
          projectId,
          ticketId,
          {
            fields: {
              needsAttention: true,
              needsYouReason: {
                kind: "system",
                cause: "todo",
                note: "Test flag.",
                at: "2026-01-01T00:00:00.000Z",
              },
            },
          },
          "system",
        );
      }
      return update(projectId, ticketId, change, actor);
    };
    const result = await prs.apply(prEvent("closed", { state: "merged" }), project);
    expect(result.moves).toEqual(["ready", "in_progress", "ready_for_review", "done"]);
    expect(await reload(t)).toMatchObject({ stage: "done", needsAttention: false });
  });

  it("GivenWritesKeepLandingMidWalk_WhenItsPullRequestMerges_ThenItGivesUpWithAConflict", async () => {
    await ticketAt("backlog");
    const update = tracker.updateTicket.bind(tracker);
    tracker.updateTicket = async (projectId, ticketId, change, actor) => {
      if (change.stage)
        await update(projectId, ticketId, { fields: { title: `x${Math.random()}` } }, "andy");
      return update(projectId, ticketId, change, actor);
    };
    await expect(prs.apply(prEvent("closed", { state: "merged" }), project)).rejects.toMatchObject({
      code: "conflict",
    });
  });

  it("GivenAnEpic_WhenItsPullRequestOpensMergesOrCloses_ThenLinkedOnly", async () => {
    const epic = await service.create(project.id, { type: "epic", title: "M1" }, "andy");
    // ADR-0164: nobody moves an epic; the store write stands in for its tickets moving it.
    await tracker.updateTicket(
      project.id,
      epic.id,
      { stage: { to: "in_progress", forced: false, reason: null } },
      "system",
    );
    for (const e of [
      prEvent("opened"),
      prEvent("closed", { state: "merged" }),
      prEvent("closed", { state: "closed" }),
    ]) {
      expect(await prs.apply(e, project)).toMatchObject({ result: "linked", moves: [] });
    }
    expect(await reload(epic)).toMatchObject({ stage: "in_progress", needsAttention: false });
  });

  it("GivenAnInProgressTicket_WhenAPullRequestOpensIntoANonDefaultBranch_ThenLinkedOnly", async () => {
    const t = await ticketAt("in_progress");
    const opened = prEvent("opened", { baseRef: "feature", intoDefaultBranch: false });
    expect(await prs.apply(opened, project)).toMatchObject({ result: "linked", moves: [] });
    expect((await reload(t)).stage).toBe("in_progress");
  });

  it("GivenATicketAlreadyPastReview_WhenAnotherPullRequestOpens_ThenLinkedOnly", async () => {
    const t = await ticketAt("done");
    const result = await prs.apply(prEvent("opened"), project);
    expect(result.moves).toEqual([]);
    expect((await reload(t)).stage).toBe("done");
  });

  it("GivenACancelledTicket_WhenItsPullRequestOpensMergesOrCloses_ThenLinkedOnlyAndNotFlagged", async () => {
    const t = await service.create(project.id, readyStory, "andy");
    await service.cancel(project.id, t.id, "andy");
    for (const e of [
      prEvent("opened"),
      prEvent("closed", { state: "merged" }),
      prEvent("closed", { state: "closed" }),
    ]) {
      expect(await prs.apply(e, project)).toMatchObject({ result: "linked", moves: [] });
    }
    expect(await reload(t)).toMatchObject({ stage: "cancelled", needsAttention: false });
    expect(await service.needsYou()).toEqual({ questions: [], tickets: [], waitingBehind: {} });
  });

  it("GivenADoneTicket_WhenAnotherPullRequestMerges_ThenItStaysDoneWithNoMove", async () => {
    const t = await ticketAt("done");
    const result = await prs.apply(prEvent("closed", { state: "merged" }), project);
    expect(result).toMatchObject({ result: "linked", moves: [] });
    expect((await reload(t)).stage).toBe("done");
  });

  it("GivenAnArchivedDoneTicket_WhenAnotherPullRequestOpens_ThenItStaysArchivedAndDone", async () => {
    const t = await ticketAt("done");
    await service.archive(project.id, t.id, true, "andy");
    expect((await prs.apply(prEvent("opened"), project)).moves).toEqual([]);
    expect(await reload(t)).toMatchObject({ stage: "done", archived: true });
  });

  it("GivenATicketInReview_WhenItsPullRequestMerges_ThenStraightToDoneWithOneStageEvent", async () => {
    const t = await ticketAt("ready_for_review");
    const before = (await tracker.listEvents(project.id, t.id)).length;
    const result = await prs.apply(prEvent("closed", { state: "merged" }), project);
    expect(result).toMatchObject({ outcome: "merged", moves: ["done"] });
    expect((await reload(t)).stage).toBe("done");
    const stageEvents = (await tracker.listEvents(project.id, t.id))
      .slice(before)
      .filter((e) => e.kind === "stage_changed");
    expect(stageEvents.map((e) => e.data)).toEqual([
      expect.objectContaining({ from: "ready_for_review", to: "done" }),
    ]);
    const linked = (await systemEvents(t)).find((e) => e.kind === "pr_linked");
    expect(linked?.data).toMatchObject({ state: "merged", url: expect.stringContaining("/70") });
  });

  it("GivenATicketInReview_WhenMergedIntoANonDefaultBranch_ThenLinkedOnly", async () => {
    const t = await ticketAt("ready_for_review");
    const merged = prEvent("closed", {
      state: "merged",
      baseRef: "feature",
      intoDefaultBranch: false,
    });
    expect(await prs.apply(merged, project)).toMatchObject({ result: "linked", moves: [] });
    expect((await reload(t)).stage).toBe("ready_for_review");
  });

  it("GivenAPullRequestClosedUnmerged_WhenReopened_ThenReadyForReviewAndNeedsYouCleared", async () => {
    const t = await ticketAt("ready_for_review");
    await prs.apply(prEvent("closed", { state: "closed" }), project);
    const result = await prs.apply(prEvent("reopened"), project);
    expect(result).toMatchObject({ moves: ["ready_for_review"], unflagged: true });
    expect(await reload(t)).toMatchObject({ stage: "ready_for_review", needsAttention: false });
  });

  it("GivenAnOpenQuestion_WhenTheClosedPullRequestIsReopened_ThenStillNeedsYou", async () => {
    const t = await ticketAt("ready_for_review");
    await prs.apply(prEvent("closed", { state: "closed" }), project);
    await service.ask(project.id, t.id, { text: "Which?" }, "agent:r1");
    expect(await prs.apply(prEvent("reopened"), project)).toMatchObject({ unflagged: false });
    expect((await reload(t)).needsAttention).toBe(true);
  });

  it("GivenAFlagFromSomethingElse_WhenAPullRequestOpens_ThenTheFlagStays", async () => {
    const t = await ticketAt("in_progress");
    await service.flag(project.id, t.id, "system", { cause: "todo", note: "Test flag." });
    await prs.apply(prEvent("closed", { number: 69, state: "closed" }), project);
    const result = await prs.apply(prEvent("opened"), project);
    expect(result.unflagged).toBeUndefined();
    expect(await reload(t)).toMatchObject({ stage: "ready_for_review", needsAttention: true });
  });

  it("GivenATicketInReview_WhenItsPullRequestClosesUnmerged_ThenInProgressAndNeedsYou", async () => {
    const t = await ticketAt("ready_for_review");
    const result = await prs.apply(prEvent("closed", { state: "closed" }), project);
    expect(result).toMatchObject({ outcome: "closed", moves: ["in_progress"], flagged: true });
    expect(await reload(t)).toMatchObject({ stage: "in_progress", needsAttention: true });
  });

  it("GivenAReplacementPullRequestIsOpen_WhenTheOlderOneCloses_ThenStaysInReviewWithTheOpenLinkAndNoFlag", async () => {
    const t = await ticketAt("in_progress");
    await prs.apply(prEvent("opened", { number: 912, draft: true }), project);
    await prs.apply(prEvent("opened", { number: 952 }), project);
    expect((await reload(t)).stage).toBe("ready_for_review");
    const result = await prs.apply(prEvent("closed", { number: 912, state: "closed" }), project);
    expect(result).toMatchObject({ outcome: "closed", moves: [], flagged: false });
    expect(await reload(t)).toMatchObject({ stage: "ready_for_review", needsAttention: false });
    expect(await tracker.getLatestPullRequest(project.id, t.id)).toMatchObject({
      number: 952,
      state: "open",
    });
  });

  it("GivenTheOnlyOtherPullRequestAlreadyClosed_WhenTheLastOneCloses_ThenInProgressAndNeedsYou", async () => {
    const t = await ticketAt("in_progress");
    await prs.apply(prEvent("opened", { number: 912 }), project);
    await prs.apply(prEvent("closed", { number: 912, state: "closed" }), project);
    await prs.apply(prEvent("opened", { number: 952 }), project);
    const result = await prs.apply(prEvent("closed", { number: 952, state: "closed" }), project);
    expect(result).toMatchObject({ flagged: true });
    expect(await reload(t)).toMatchObject({ stage: "in_progress", needsAttention: true });
  });

  it("GivenAReplacedPullRequestClosed_WhenTheReplacementCloses_ThenInProgressAndNeedsYou", async () => {
    const t = await ticketAt("in_progress");
    await prs.apply(prEvent("opened", { number: 912 }), project);
    await prs.apply(prEvent("opened", { number: 952 }), project);
    await prs.apply(prEvent("closed", { number: 912, state: "closed" }), project);
    const result = await prs.apply(prEvent("closed", { number: 952, state: "closed" }), project);
    expect(result).toMatchObject({ flagged: true });
    expect(await reload(t)).toMatchObject({ stage: "in_progress", needsAttention: true });
  });

  it("GivenAnInProgressTicket_WhenADraftPullRequestCloses_ThenFlaggedWithoutAMove", async () => {
    const t = await ticketAt("in_progress");
    const result = await prs.apply(prEvent("closed", { state: "closed", draft: true }), project);
    expect(result).toMatchObject({ moves: [], flagged: true });
    expect(await reload(t)).toMatchObject({ stage: "in_progress", needsAttention: true });
  });

  it("GivenADoneTicket_WhenAnOldPullRequestCloses_ThenLinkedOnly", async () => {
    const t = await ticketAt("done");
    const result = await prs.apply(prEvent("closed", { state: "closed" }), project);
    expect(result).toMatchObject({ moves: [], flagged: false });
    expect(await reload(t)).toMatchObject({ stage: "done", needsAttention: false });
  });

  it("GivenNoKeyOrAnUnknownTicketOrANoOpAction_WhenApplied_ThenIgnoredAndNothingWritten", async () => {
    const t = await ticketAt("in_progress");
    expect(await prs.apply(prEvent("opened", { headRef: "fix/thing" }), project)).toEqual({
      result: "ignored",
      reason: "no_key",
    });
    expect(await prs.apply(prEvent("opened", { headRef: "AI-99" }), project)).toMatchObject({
      result: "ignored",
      reason: "no_ticket",
    });
    expect(await prs.apply(prEvent("synchronize"), project)).toMatchObject({ reason: "action" });
    expect(await prs.apply(prEvent("opened", { fromFork: true }), project)).toMatchObject({
      result: "ignored",
      reason: "fork",
    });
    expect(await systemEvents(t)).toEqual([]);
  });
});
