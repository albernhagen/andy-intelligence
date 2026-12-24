import {
  InMemoryRunStore,
  InMemoryWorkTracker,
  Ticket,
  WAITING_MERGES_MAX,
  type NewTicket,
  type Run,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DomainError, RECENT_EVENTS, TicketService } from "./tickets";
import type { RunCanceller } from "./ticket-service-base";
import { waitingCounts } from "./inbox-order";

/** Andy builds it himself, so he moves it to In progress by hand (AI-679). */
const andysOwn = (): NewTicket => ({ ...readyStory, overrides: { assignee: "me" } });

const readyStory: NewTicket = {
  type: "feature",
  title: "Board",
  body: "Andy can't see tickets.",
  acceptanceCriteria: ["WHEN Andy opens the board THE SYSTEM SHALL list tickets"],
  size: "S",
  sizeReason: "one screen",
};

describe("TicketService", () => {
  let tracker: InMemoryWorkTracker;
  let service: TicketService;
  let projectId: string;

  beforeEach(async () => {
    tracker = new InMemoryWorkTracker();
    service = new TicketService(tracker);
    projectId = (await tracker.createProject({ name: "AI", key: "AI" })).id;
  });

  const rejects = (p: Promise<unknown>, code: DomainError["code"]) =>
    expect(p).rejects.toMatchObject({ name: "DomainError", code });

  it("GivenAChildOfAnEpicAssignedToAndy_WhenWorkersAreListedWithoutTheEpic_ThenTheChildIsAndys", async () => {
    const epic = await service.create(projectId, { title: "Boards", type: "epic" }, "andy");
    await tracker.updateTicket(
      projectId,
      epic.id,
      { fields: { overrides: { assignee: "me" } } },
      "andy",
    );
    const child = await service.create(projectId, { ...readyStory, parentId: epic.id }, "andy");
    const own = await service.create(
      projectId,
      { ...readyStory, parentId: epic.id, overrides: { assignee: "claude-code" } },
      "andy",
    );
    const workers = await service.workersFor([child, own]);
    expect(workers.get(child.id)).toBe("me");
    expect(workers.get(own.id)).toBe("agent");
  });

  it("GivenAnEpicAssignedToAndy_WhenItsOverridesAreEdited_ThenTheDispatcherIsWoken", async () => {
    const dispatchNext = vi.fn(async () => null);
    service = new TicketService(tracker, null, dispatchNext);
    const epic = await service.create(projectId, { title: "Boards", type: "epic" }, "andy");
    const story = await service.create(projectId, readyStory, "andy");
    await service.update(projectId, epic.id, { overrides: {} }, "andy");
    expect(dispatchNext).toHaveBeenCalledWith(projectId);
    dispatchNext.mockClear();
    await service.update(projectId, story.id, { overrides: {} }, "andy");
    await service.update(projectId, epic.id, { title: "Boards v2" }, "andy");
    expect(dispatchNext).not.toHaveBeenCalled();
  });

  it("GivenACompleteStory_WhenCreated_ThenDorMet", async () => {
    expect((await service.create(projectId, readyStory, "andy")).dorStatus).toBe("met");
    expect((await service.create(projectId, { type: "chore", title: "x" }, "andy")).dorStatus).toBe(
      "not_met",
    );
  });

  describe("a new ticket marked urgent (AI-1150)", () => {
    it("GivenUrgent_WhenAndyCreatesIt_ThenItIsUrgentAndTheHistoryRecordsTheMarkAndWho", async () => {
      const t = await service.create(projectId, readyStory, "andy", { urgent: true, upNext: true });

      expect(t).toMatchObject({ urgent: true, upNextRank: expect.any(String) });
      const events = await tracker.listEvents(projectId, t.id);
      expect(events.filter((e) => e.kind === "fields_changed")[0]).toMatchObject({
        actor: "andy",
        data: { diff: { urgent: { from: false, to: true } } },
      });
    });

    it("GivenUrgent_WhenAnAgentCreatesIt_ThenItIsRefusedAndNoTicketIsMade", async () => {
      await rejects(
        service.create(projectId, readyStory, "agent:r1", { urgent: true }),
        "forbidden",
      );
      expect(await tracker.listTickets(projectId)).toEqual([]);
    });

    it("GivenAnOlderDocumentWithoutTheField_WhenRead_ThenItIsNotUrgent", async () => {
      const t = await service.create(projectId, readyStory, "andy");
      const { urgent: _, ...older } = t;
      expect(Ticket.parse(older).urgent).toBe(false);
    });
  });

  describe("a new ticket's parent (AI-130)", () => {
    it("GivenAnEpicKey_WhenCreated_ThenTheEpicsIdIsStored", async () => {
      const epic = await service.create(projectId, { type: "epic", title: "E" }, "andy");
      const t = await service.create(projectId, { title: "A", parentId: epic.key }, "andy");
      expect(t.parentId).toBe(epic.id);
    });

    it("GivenAnEpicId_WhenCreated_ThenThatIdIsStored", async () => {
      const epic = await service.create(projectId, { type: "epic", title: "E" }, "andy");
      const t = await service.create(projectId, { title: "A", parentId: epic.id }, "andy");
      expect(t.parentId).toBe(epic.id);
    });

    it("GivenAParentThatDoesNotExist_WhenCreated_ThenRefusedAndNothingCreated", async () => {
      await expect(
        service.create(projectId, { title: "A", parentId: "AI-99" }, "andy"),
      ).rejects.toMatchObject({
        code: "invalid_reference",
        message: "AI-99 is not in this project",
      });
      expect(await tracker.listTickets(projectId)).toEqual([]);
    });

    it("GivenAParentThatIsNotAnEpic_WhenCreated_ThenRefusedAndNothingCreated", async () => {
      const story = await service.create(projectId, { type: "feature", title: "S" }, "andy");
      await expect(
        service.create(projectId, { title: "A", parentId: story.key }, "andy"),
      ).rejects.toMatchObject({ code: "invalid_reference", message: "AI-1 is not an epic" });
      expect(await tracker.listTickets(projectId)).toHaveLength(1);
    });

    it("GivenAnEpicInAnotherProject_WhenCreated_ThenRefused", async () => {
      const ops = (await tracker.createProject({ name: "Ops", key: "OPS" })).id;
      const epic = await service.create(ops, { type: "epic", title: "E" }, "andy");
      await rejects(
        service.create(projectId, { title: "A", parentId: epic.id }, "andy"),
        "invalid_reference",
      );
    });
  });

  it("GivenAnIncompleteStory_WhenMovedToReady_ThenRejectedWithGaps", async () => {
    const t = await service.create(projectId, { type: "feature", title: "x", body: "y" }, "andy");
    await expect(service.move(projectId, t.id, "ready", "andy")).rejects.toMatchObject({
      code: "dor_not_met",
      details: expect.arrayContaining(["acceptance criteria", "size"]),
    });
  });

  it("GivenFieldsThatCompleteTheDor_WhenUpdated_ThenDorMetAndMoveSucceeds", async () => {
    const t = await service.create(projectId, { type: "feature", title: "x", body: "y" }, "andy");
    const updated = await service.update(projectId, t.id, readyStory, "andy");
    expect(updated.dorStatus).toBe("met");
    expect((await service.move(projectId, t.id, "ready", "andy")).stage).toBe("ready");
  });

  it("GivenASkip_WhenMovedWithoutForce_ThenInvalidTransition", async () => {
    const t = await service.create(projectId, readyStory, "andy");
    await rejects(service.move(projectId, t.id, "done", "andy"), "invalid_transition");
  });

  it("GivenAVerificationOnAMoveByAndy_WhenMovedToDone_ThenItIsNotStored", async () => {
    // ADR-0239: only a verify verdict's move (system, to Done) records how it was verified.
    const t = await service.create(projectId, { type: "chore", title: "x" }, "andy");
    const byAndy = await service.move(projectId, t.id, "done", "andy", {
      force: true,
      verification: "verified",
    });
    expect(byAndy.verification).toBeNull();
  });

  it("GivenAForcedMove_WhenByAndyWithAReason_ThenRecordedInHistory", async () => {
    const t = await service.create(projectId, { type: "chore", title: "x" }, "andy");
    const moved = await service.move(projectId, t.id, "done", "andy", {
      force: true,
      reason: "done outside the system",
    });
    expect(moved.stage).toBe("done");
    expect((await service.history(projectId, t.id)).at(-1)).toMatchObject({
      kind: "stage_changed",
      body: "done outside the system",
      data: { from: "backlog", to: "done", forced: true },
    });
  });

  it("GivenADependentInAnotherProject_WhenTheBlockerReachesDone_ThenOnlyThatProjectIsWoken", async () => {
    const woken: string[] = [];
    service = new TicketService(tracker, null, async (p) => void woken.push(p));
    const ops = await tracker.createProject({ name: "Ops", key: "OPS" });
    await tracker.createProject({ name: "Web", key: "WEB" });
    const blocker = await service.create(projectId, { type: "chore", title: "x" }, "andy");
    const dependent = await tracker.createTicket(
      ops.id,
      { ...readyStory, blockedBy: ["AI-1"] },
      "andy",
    );
    await tracker.updateTicket(
      ops.id,
      dependent.id,
      { stage: { to: "ready", forced: false, reason: null } },
      "andy",
    );

    await service.move(projectId, blocker.id, "done", "andy", { force: true });
    expect(woken).toEqual(["ops"]);
  });

  it("GivenAPrMerges_WhenItsTicketReachesDone_ThenItsOwnProjectIsWokenOnce", async () => {
    // AI-679: the merge path used to wake only other projects.
    const woken: string[] = [];
    service = new TicketService(tracker, null, async (p) => void woken.push(p));
    const blocker = await service.create(projectId, { type: "chore", title: "x" }, "andy");
    await tracker.updateTicket(
      projectId,
      blocker.id,
      { stage: { to: "ready_for_review", forced: true, reason: null } },
      "andy",
    );

    await service.followPullRequest(projectId, blocker.id, "done", "PR merged");
    expect(woken).toEqual([projectId]);
  });

  it("GivenTheDispatchFails_WhenAPrMerges_ThenTheMoveStandsAndTheErrorIsLogged", async () => {
    const logs = vi.spyOn(console, "log").mockImplementation(() => {});
    service = new TicketService(tracker, null, async () => {
      throw new Error("firestore down");
    });
    const t = await service.create(projectId, { type: "chore", title: "x" }, "andy");
    await tracker.updateTicket(
      projectId,
      t.id,
      { stage: { to: "ready_for_review", forced: true, reason: null } },
      "andy",
    );

    expect(await service.followPullRequest(projectId, t.id, "done", "PR merged")).toEqual(["done"]);
    expect(logs.mock.calls.flat().join("\n")).toMatch(/dispatch after a merged PR failed/);
    logs.mockRestore();
  });

  it("GivenADependentInTheSameProject_WhenTheBlockerReachesDoneFromVerifying_ThenItsProjectIsWoken", async () => {
    const woken: string[] = [];
    service = new TicketService(tracker, null, async (p) => void woken.push(p));
    const blocker = await service.create(projectId, { type: "chore", title: "x" }, "andy");
    await tracker.updateTicket(
      projectId,
      blocker.id,
      { stage: { to: "verifying", forced: true, reason: null } },
      "andy",
    );
    const dependent = await tracker.createTicket(
      projectId,
      { ...readyStory, blockedBy: [blocker.key] },
      "andy",
    );
    await tracker.updateTicket(
      projectId,
      dependent.id,
      { stage: { to: "ready", forced: false, reason: null } },
      "andy",
    );
    woken.length = 0;

    await service.move(projectId, blocker.id, "done", "andy", { force: true });
    expect(woken).toEqual([projectId]);
  });

  it("GivenAnAgentsReadyTicket_WhenAndyMovesItToInProgress_ThenRefusedSoItStaysQueued", async () => {
    // AI-679: a hand move left MEDI-13 In progress with no build task and out of the queue.
    const t = await service.create(projectId, readyStory, "andy");
    await service.move(projectId, t.id, "ready", "andy");

    const err = await service.move(projectId, t.id, "in_progress", "andy").catch((e) => e);
    expect(err).toBeInstanceOf(DomainError);
    expect(err.message).toMatch(/build moves it to In progress when it starts/);
    expect((await tracker.getTicket(projectId, t.id))?.stage).toBe("ready");
  });

  it("GivenAndysOwnReadyTicket_WhenHeMovesItToInProgress_ThenItMoves", async () => {
    const t = await service.create(
      projectId,
      { ...readyStory, overrides: { assignee: "me" } },
      "andy",
    );
    await service.move(projectId, t.id, "ready", "andy");

    expect((await service.move(projectId, t.id, "in_progress", "andy")).stage).toBe("in_progress");
  });

  it("GivenTheWakeFails_WhenABlockerReachesDone_ThenTheMoveStillStandsAndTheErrorIsLogged", async () => {
    const logs = vi.spyOn(console, "log").mockImplementation(() => {});
    service = new TicketService(tracker, null, async () => {});
    vi.spyOn(tracker, "listProjects").mockRejectedValue(new Error("firestore down"));
    const blocker = await service.create(projectId, { type: "chore", title: "x" }, "andy");

    const moved = await service.move(projectId, blocker.id, "done", "andy", { force: true });
    expect(moved.stage).toBe("done");
    expect(logs.mock.calls.flat().join("\n")).toMatch(/waking dependent projects failed/);
    logs.mockRestore();
  });

  it("GivenAForcedMove_WhenNotAndy_ThenForbidden", async () => {
    const t = await service.create(projectId, readyStory, "andy");
    await rejects(
      service.move(projectId, t.id, "done", "agent:r1", { force: true, reason: "x" }),
      "forbidden",
    );
    await rejects(service.move(projectId, t.id, "done", "system", { force: true }), "forbidden");
  });

  it("GivenAForcedMove_WhenByAndyWithoutAReason_ThenRecordedAsForcedWithNoBody", async () => {
    const t = await service.create(projectId, { type: "chore", title: "x" }, "andy");
    const moved = await service.move(projectId, t.id, "done", "andy", { force: true });
    expect(moved.stage).toBe("done");
    expect((await service.history(projectId, t.id)).at(-1)).toMatchObject({
      kind: "stage_changed",
      body: null,
      data: { from: "backlog", to: "done", forced: true },
    });
  });

  it("GivenAForcedMove_WhenTheReasonIsBlank_ThenStoredAsNoReason", async () => {
    const t = await service.create(projectId, { type: "chore", title: "x" }, "andy");
    await service.move(projectId, t.id, "done", "andy", { force: true, reason: "  " });
    expect((await service.history(projectId, t.id)).at(-1)).toMatchObject({ body: null });
  });

  it("GivenAnOpenQuestion_WhenAsked_ThenTicketNeedsYouAndCantBeReady", async () => {
    const t = await service.create(projectId, readyStory, "andy");
    const q = await service.ask(projectId, t.id, { text: "Which board?" }, "agent:r1");
    expect(await tracker.getTicket(projectId, t.id)).toMatchObject({
      needsAttention: true,
      dorStatus: "not_met",
    });
    await rejects(service.move(projectId, t.id, "ready", "andy"), "dor_not_met");

    const inbox = await service.needsYou();
    expect(inbox.questions.map((x) => x.id)).toEqual([q.id]);
    expect(inbox.tickets.map((x) => x.id)).toEqual([t.id]);
  });

  // AI-1051: the inbox ranks its decisions by the open tickets each flagged one holds up.
  it("GivenTicketsBlockedByAFlaggedOne_WhenTheInboxIsRead_ThenItListsThemBehindIt", async () => {
    const t = await service.create(projectId, readyStory, "andy");
    await service.ask(projectId, t.id, { text: "Which board?" }, "agent:r1");
    const waiting = await service.create(projectId, { ...readyStory, blockedBy: [t.key] }, "andy");
    const done = await service.create(projectId, { ...readyStory, blockedBy: [t.key] }, "andy");
    await service.move(projectId, done.id, "done", "andy", { force: true });

    const inbox = await service.needsYou();
    expect(inbox.waitingBehind).toEqual({ [t.id]: [{ ticketId: waiting.id, projectId }] });
  });

  it("GivenCancelledArchivedAndOtherProjectWaiters_WhenTheInboxIsRead_ThenOnlyOpenOnesInAnyProjectAreBehindIt", async () => {
    const t = await service.create(projectId, readyStory, "andy");
    await service.ask(projectId, t.id, { text: "Which board?" }, "agent:r1");
    const gone = await service.create(projectId, readyStory, "andy");
    await service.ask(projectId, gone.id, { text: "Which list?" }, "agent:r1");
    const behind = { ...readyStory, blockedBy: [t.key, gone.key] };
    const waiting = await service.create(projectId, behind, "andy");
    const cancelled = await service.create(projectId, behind, "andy");
    await service.cancel(projectId, cancelled.id, "andy");
    const archived = await service.create(projectId, behind, "andy");
    await tracker.updateTicket(projectId, archived.id, { fields: { archived: true } }, "andy");
    const ops = (await tracker.createProject({ name: "Ops", key: "OPS" })).id;
    const elsewhere = await tracker.createTicket(
      ops,
      { type: "feature", title: "Ops waits", blockedBy: [t.key] },
      "andy",
    );
    await tracker.updateTicket(projectId, gone.id, { fields: { archived: true } }, "andy");

    const inbox = await service.needsYou();
    expect(inbox.waitingBehind).toEqual({
      [t.id]: [
        { ticketId: waiting.id, projectId },
        { ticketId: elsewhere.id, projectId: ops },
      ],
    });
  });

  // AI-872: the gate's flag for a PR only Andy merges is his To merge row, not a Needs-you one,
  // but only while the To merge list really shows that PR.
  describe("merge_hold flags", () => {
    let runs: InMemoryRunStore;

    beforeEach(() => {
      runs = new InMemoryRunStore();
      service.setToMergeRuns(runs);
    });

    /** A ticket in review held for PR #<n>, and (unless `run` is false) its build's PR left for Andy. */
    async function held(title: string, n: number, run = true) {
      const t = await service.create(projectId, { type: "chore", title }, "andy");
      await tracker.updateTicket(
        projectId,
        t.id,
        { stage: { to: "ready_for_review", forced: true, reason: null } },
        "andy",
      );
      await service.flag(projectId, t.id, "system", {
        cause: "merge_hold",
        note: `PR #${n} is green and only you merge it (protected_path): .github/x.yml.`,
      });
      if (run) {
        const r = await runs.create({
          projectId,
          ticketId: t.id,
          step: "build",
          route: { harness: "claude-code", provider: "claude-sub", model: "opus" },
          tier: null,
          deadline: null,
          prompt: null,
          maxTurns: null,
        });
        await runs.update(
          r.id,
          {
            status: "succeeded",
            links: { pullRequest: `https://github.com/o/r/pull/${n}` },
            mergeMode: "all-clean",
            mergeVerdict: "wait",
            verdictReasons: ["kept_path"],
          },
          ["queued"],
        );
      }
      return t;
    }

    it("GivenAMergeHoldFlagWhosePrIsToMerge_WhenTheInboxIsRead_ThenTheTicketIsNotInNeedsYou", async () => {
      const hold = await held("Hooks", 7);
      const other = await service.create(projectId, { type: "chore", title: "Stuck" }, "andy");
      await service.flag(projectId, other.id, "system", { cause: "todo", note: "Look at it." });

      expect((await service.needsYou()).tickets.map((x) => x.id)).toEqual([other.id]);

      const q = await service.ask(projectId, hold.id, { text: "Which hook?" }, "agent:r1");
      const inbox = await service.needsYou();
      expect(inbox.questions.map((x) => x.id)).toEqual([q.id]);
      expect(inbox.tickets.map((x) => x.id)).toContain(hold.id);
    });

    it("GivenAMergeHoldFlagTheToMergeListDoesNotShow_WhenTheInboxIsRead_ThenItStaysInNeedsYou", async () => {
      // No build run waiting (a stale flag, or a session PR): the To merge list is empty.
      const stale = await held("Stale", 8, false);
      // The build's PR is another one than the flag names.
      const moved = await held("Moved", 9);
      await service.flag(projectId, moved.id, "system", {
        cause: "merge_hold",
        note: "PR #10 is green and only you merge it (protected_path): .github/x.yml.",
      });

      expect((await service.needsYou()).tickets.map((x) => x.id).sort()).toEqual(
        [stale.id, moved.id].sort(),
      );
    });

    it("GivenMoreTicketsInReviewThanTheToMergeCap_WhenTheInboxIsRead_ThenAHoldPastTheCapStaysInNeedsYou", async () => {
      // The To merge list reads only the first WAITING_MERGES_MAX tickets in review, ranked.
      const shown = await held("First", 1);
      for (let i = 0; i < WAITING_MERGES_MAX; i++) {
        const t = await service.create(projectId, { type: "chore", title: `Filler ${i}` }, "andy");
        await tracker.updateTicket(
          projectId,
          t.id,
          { stage: { to: "ready_for_review", forced: true, reason: null } },
          "andy",
        );
      }
      const past = await held("Last", 99);
      const ids = (await service.needsYou()).tickets.map((x) => x.id);
      expect(ids).toContain(past.id);
      expect(ids).not.toContain(shown.id);
    });

    it("GivenNoRunStoreWired_WhenTheInboxIsRead_ThenAMergeHoldFlagStaysInNeedsYou", async () => {
      const hold = await held("Hooks", 7);
      service.setToMergeRuns(null);

      expect((await service.needsYou()).tickets.map((x) => x.id)).toEqual([hold.id]);
    });
  });

  it("GivenAnEpic_WhenCreatedInOrMovedToUpNext_ThenItIsAccepted", async () => {
    const created = await service.create(projectId, { title: "Boards", type: "epic" }, "andy", {
      upNext: true,
    });
    expect(created.upNextRank).not.toBeNull();
    const idea = await service.create(projectId, { title: "Night", type: "epic" }, "andy");
    const moved = await service.setUpNext(projectId, idea.id, { upNext: true }, "andy");
    expect(moved.upNextRank).not.toBeNull();
  });

  it("GivenTheLastOpenQuestion_WhenAnswered_ThenNeedsYouClearsAndDorRechecked", async () => {
    const t = await service.create(projectId, readyStory, "andy");
    const q = await service.ask(projectId, t.id, { text: "Which board?" }, "agent:r1");
    await service.answer(q.id, "Kanban", "ui", "andy");
    expect(await tracker.getTicket(projectId, t.id)).toMatchObject({
      needsAttention: false,
      dorStatus: "met",
    });
    expect(await service.needsYou()).toEqual({ questions: [], tickets: [], waitingBehind: {} });
  });

  it("GivenTwoOpenQuestionsAndTheDorOtherwiseMet_WhenBothAreAnswered_ThenTheLastAnswerMovesItToReady", async () => {
    const t = await service.create(projectId, readyStory, "andy", { upNext: true });
    const [q1, q2] = await tracker.askQuestions(
      projectId,
      t.id,
      [{ text: "Which board?" }, { text: "Which order?" }],
      "agent:r1",
      "r1",
    );
    await service.answer(q1!.id, "Kanban", "mcp", "andy");
    expect((await tracker.getTicket(projectId, t.id))?.stage).toBe("backlog");

    await service.answer(q2!.id, "By rank", "mcp", "andy");
    expect(await tracker.getTicket(projectId, t.id)).toMatchObject({
      stage: "ready",
      needsAttention: false,
      dorStatus: "met",
    });
    expect((await tracker.listEvents(projectId, t.id)).at(-1)).toMatchObject({
      kind: "stage_changed",
      actor: "system",
      data: { from: "backlog", to: "ready", forced: false },
    });
  });

  it("GivenTheDorIsNotMetOtherwise_WhenTheLastQuestionIsAnswered_ThenItStaysInBacklog", async () => {
    const t = await service.create(projectId, { ...readyStory, size: null }, "andy");
    const q = await service.ask(projectId, t.id, { text: "Which board?" }, "agent:r1");
    await service.answer(q.id, "Kanban", "mcp", "andy");
    expect(await tracker.getTicket(projectId, t.id)).toMatchObject({
      stage: "backlog",
      needsAttention: false,
      dorStatus: "not_met",
    });
  });

  it("GivenAConcurrentEdit_WhenTheLastAnswerTriesToMoveIt_ThenTheAnswerStandsAndTheTicketStaysInBacklog", async () => {
    // A clock that ticks, so the concurrent edit changes updatedAt.
    let ms = Date.parse("2026-11-04T12:00:00.000Z");
    tracker = new InMemoryWorkTracker(() => new Date(ms++));
    service = new TicketService(tracker);
    projectId = (await tracker.createProject({ name: "AI2", key: "AJ" })).id;
    const t = await service.create(projectId, readyStory, "andy", { upNext: true });
    const q = await service.ask(projectId, t.id, { text: "Which board?" }, "agent:r1");
    const original = tracker.updateTicket.bind(tracker);
    tracker.updateTicket = async (p, id, change, actor) => {
      // Someone edits the ticket between the move's read and its write.
      if (change.stage) await original(p, id, { fields: { title: "Board v2" } }, "andy");
      return original(p, id, change, actor);
    };
    vi.spyOn(console, "log").mockImplementation(() => {});
    await expect(service.answer(q.id, "Kanban", "mcp", "andy")).resolves.toMatchObject({
      status: "answered",
    });
    expect(await tracker.getTicket(projectId, t.id)).toMatchObject({
      stage: "backlog",
      title: "Board v2",
    });
  });

  it("GivenATicketPastBacklog_WhenItsLastQuestionIsAnswered_ThenItsStageIsUnchanged", async () => {
    const t = await service.create(projectId, andysOwn(), "andy");
    await service.move(projectId, t.id, "ready", "andy");
    await service.move(projectId, t.id, "in_progress", "andy");
    const q = await service.ask(projectId, t.id, { text: "Which board?" }, "agent:r1");
    await service.answer(q.id, "Kanban", "mcp", "andy");
    expect((await tracker.getTicket(projectId, t.id))?.stage).toBe("in_progress");
  });

  it("GivenATicketKey_WhenFound_ThenItIsReturnedAndUnknownOrMalformedKeysAreNotFound", async () => {
    const t = await service.create(projectId, readyStory, "andy");
    expect((await service.findByKey(t.key)).id).toBe(t.id);
    for (const key of ["AI-999", "ZZ-1", "ai-1", "AI", "../x-1"]) {
      await expect(service.findByKey(key)).rejects.toMatchObject({ code: "not_found" });
    }
  });

  it("GivenATicketWithAnOpenQuestion_WhenStatusIsRead_ThenItShowsReadinessQuestionsAndRecentHistory", async () => {
    const t = await service.create(projectId, readyStory, "andy");
    for (let i = 0; i < RECENT_EVENTS; i++) await service.comment(projectId, t.id, `c${i}`, "andy");
    const q = await service.ask(projectId, t.id, { text: "Which board?" }, "agent:r1");

    const status = await service.status(t.key);
    expect(status.ticket).toMatchObject({ key: t.key, needsAttention: true });
    expect(status.readiness).toEqual({ met: false, missing: ["1 open question answered"] });
    expect(status.questions.map((x) => x.id)).toEqual([q.id]);
    expect(status.recentEvents).toHaveLength(RECENT_EVENTS);
    expect(status.recentEvents.at(-1)?.kind).toBe("fields_changed");
  });

  it("GivenTicketsInSeveralStages_WhenTheOverviewIsRead_ThenCountsAreByProjectAndStage", async () => {
    await tracker.createProject({ name: "Other", key: "OT" });
    const t = await service.create(projectId, readyStory, "andy");
    await service.create(projectId, { type: "chore", title: "x" }, "andy");
    await service.move(projectId, t.id, "ready", "andy");
    await service.ask(projectId, t.id, { text: "Which board?" }, "agent:r1");

    const overview = await service.overview();
    expect(overview.projects).toEqual([
      expect.objectContaining({
        key: "AI",
        ticketsByStage: expect.objectContaining({ backlog: 1, ready: 1, done: 0 }),
      }),
      expect.objectContaining({
        key: "OT",
        ticketsByStage: expect.objectContaining({ backlog: 0 }),
      }),
    ]);
    expect(overview.needsYou).toEqual({ tickets: 1, stale: 0 });
  });

  it("GivenADoneTicketWithAnOpenQuestionAndNoFlag_WhenTheInboxIsCounted_ThenItIsStale", async () => {
    const t = await service.create(projectId, readyStory, "andy");
    await service.move(projectId, t.id, "done", "andy", { force: true, reason: "shipped" });
    // Written straight to the tracker, so nothing sets the flag (AI-347 review).
    await tracker.askQuestion(projectId, t.id, { text: "Still needed?" }, "agent:r1");

    const inbox = await service.needsYou();
    expect(inbox.tickets.map((x) => x.id)).toEqual([t.id]);
    expect(waitingCounts(inbox)).toMatchObject({ total: 1, stale: 1 });
    expect((await service.overview()).needsYou).toEqual({ tickets: 1, stale: 1 });
  });

  describe("cancel and archive", () => {
    let canceller: { cancelForTicket: ReturnType<typeof vi.fn<RunCanceller["cancelForTicket"]>> };

    beforeEach(() => {
      canceller = { cancelForTicket: vi.fn<RunCanceller["cancelForTicket"]>(async () => []) };
      service = new TicketService(tracker, canceller);
    });

    const cancelled = async () => {
      const t = await service.create(projectId, readyStory, "andy");
      return service.cancel(projectId, t.id, "andy");
    };

    it("GivenATicketInAnyStage_WhenAndyCancelsItWithAReason_ThenItIsCancelledAndHistoryRecordsWhoAndWhy", async () => {
      const t = await service.create(projectId, readyStory, "andy");
      await service.move(projectId, t.id, "ready", "andy");
      const result = await service.cancel(projectId, t.id, "andy", " not needed ");
      expect(result.stage).toBe("cancelled");
      expect((await service.history(projectId, t.id)).at(-1)).toMatchObject({
        kind: "stage_changed",
        actor: "andy",
        body: "not needed",
        data: { from: "ready", to: "cancelled", forced: false },
      });
    });

    it("GivenTicketsBlockedByIt_WhenATicketIsCancelled_ThenItLeavesTheirBlockedByWithACommentAndTheQueueRuns", async () => {
      const dispatchNext = vi.fn(async () => null);
      service = new TicketService(tracker, canceller, dispatchNext);
      const blocker = await service.create(projectId, readyStory, "andy");
      const other = await service.create(projectId, readyStory, "andy");
      const waiting = await service.create(
        projectId,
        { ...readyStory, blockedBy: [blocker.key, other.key] },
        "andy",
      );
      dispatchNext.mockClear();
      await service.cancel(projectId, blocker.id, "andy");
      expect((await tracker.getTicket(projectId, waiting.id))?.blockedBy).toEqual([other.key]);
      const last = (await service.history(projectId, waiting.id)).at(-1);
      expect(last).toMatchObject({ kind: "comment", actor: "system" });
      expect(last?.body).toContain(blocker.key);
      expect(dispatchNext).toHaveBeenCalledWith(projectId);
    });

    it("GivenADoneTicketListsIt_WhenATicketIsCancelled_ThenTheDoneTicketIsLeftAlone", async () => {
      const dispatchNext = vi.fn(async () => null);
      service = new TicketService(tracker, canceller, dispatchNext);
      const blocker = await service.create(projectId, readyStory, "andy");
      const finished = await service.create(
        projectId,
        { ...readyStory, blockedBy: [blocker.key] },
        "andy",
      );
      await service.move(projectId, finished.id, "done", "andy", { force: true });
      const before = await service.history(projectId, finished.id);
      dispatchNext.mockClear();
      await service.cancel(projectId, blocker.id, "andy");
      expect((await tracker.getTicket(projectId, finished.id))?.blockedBy).toEqual([blocker.key]);
      expect(await service.history(projectId, finished.id)).toEqual(before);
      expect(dispatchNext).not.toHaveBeenCalled();
    });

    it("GivenACommentFailsForOneDependent_WhenATicketIsCancelled_ThenTheCancelStandsAndOthersAreStillReleased", async () => {
      vi.spyOn(console, "log").mockImplementation(() => {});
      const dispatchNext = vi.fn(async () => null);
      service = new TicketService(tracker, canceller, dispatchNext);
      const blocker = await service.create(projectId, readyStory, "andy");
      const first = await service.create(
        projectId,
        { ...readyStory, blockedBy: [blocker.key] },
        "andy",
      );
      const second = await service.create(
        projectId,
        { ...readyStory, blockedBy: [blocker.key] },
        "andy",
      );
      vi.spyOn(tracker, "addComment").mockRejectedValueOnce(new Error("store down"));
      const result = await service.cancel(projectId, blocker.id, "andy");
      expect(result.stage).toBe("cancelled");
      expect((await tracker.getTicket(projectId, first.id))?.blockedBy).toEqual([]);
      expect((await tracker.getTicket(projectId, second.id))?.blockedBy).toEqual([]);
      expect(dispatchNext).toHaveBeenCalledWith(projectId);
    });

    it("GivenNoReason_WhenAndyCancels_ThenTheStageEventHasNoBody", async () => {
      const t = await cancelled();
      expect((await service.history(projectId, t.id)).at(-1)).toMatchObject({ body: null });
    });

    it("GivenARunInFlight_WhenTheTicketIsCancelled_ThenTheRunIsCancelledFirstAndCommented", async () => {
      const t = await service.create(projectId, readyStory, "andy");
      canceller.cancelForTicket.mockImplementation(async () => {
        // The ticket is unchanged while the run is being stopped.
        expect((await tracker.getTicket(projectId, t.id))?.stage).toBe("backlog");
        return [{ id: "r1", step: "refine", links: {} } as Run];
      });
      await service.cancel(projectId, t.id, "andy");
      expect(canceller.cancelForTicket).toHaveBeenCalledWith(projectId, t.id);
      const events = await service.history(projectId, t.id);
      expect(events.at(-1)).toMatchObject({ kind: "comment", actor: "system" });
      expect(events.at(-1)?.body).toContain("r1");
    });

    it("GivenTheTicketChangesWhileItsRunsStop_WhenCancelled_ThenItIsStillCancelled", async () => {
      const t = await service.create(projectId, readyStory, "andy");
      canceller.cancelForTicket.mockImplementation(async () => {
        await tracker.updateTicket(
          projectId,
          t.id,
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
        return [];
      });
      expect((await service.cancel(projectId, t.id, "andy")).stage).toBe("cancelled");
    });

    it("GivenOpenQuestions_WhenTheTicketIsCancelled_ThenTheyAreWithdrawnAndItLeavesTheInbox", async () => {
      const t = await service.create(projectId, readyStory, "andy");
      const q1 = await service.ask(projectId, t.id, { text: "Which?" }, "agent:r1");
      const q2 = await service.ask(projectId, t.id, { text: "Why?" }, "agent:r1");
      await service.answer(q2.id, "because", "ui", "andy");
      await service.ask(projectId, t.id, { text: "When?" }, "agent:r1");

      const result = await service.cancel(projectId, t.id, "andy");
      expect(result).toMatchObject({ stage: "cancelled", needsAttention: false });
      const statuses = (await tracker.listQuestions({ ticketId: t.id })).map((q) => q.status);
      expect(statuses).toEqual(["withdrawn", "answered", "withdrawn"]);
      expect(await tracker.getQuestion(q1.id)).toMatchObject({ status: "withdrawn" });
      expect(await service.needsYou()).toEqual({ questions: [], tickets: [], waitingBehind: {} });
      const kinds = (await service.history(projectId, t.id)).map((e) => e.kind);
      expect(kinds.filter((k) => k === "question_withdrawn")).toHaveLength(2);
    });

    it("GivenWithdrawnQuestions_WhenTheTicketIsReopened_ThenTheyStayWithdrawn", async () => {
      const t = await service.create(projectId, readyStory, "andy");
      await service.ask(projectId, t.id, { text: "Which?" }, "agent:r1");
      await service.cancel(projectId, t.id, "andy");

      const reopened = await service.move(projectId, t.id, "backlog", "andy");
      expect(reopened.needsAttention).toBe(false);
      expect(await tracker.listQuestions({ ticketId: t.id, status: "open" })).toEqual([]);
      expect(await service.needsYou()).toEqual({ questions: [], tickets: [], waitingBehind: {} });
    });

    it("GivenAQuestionAskedDuringTheCancel_WhenTheTicketIsReopened_ThenItIsWithdrawnAndNeedsYouIsClear", async () => {
      const t = await cancelled();
      // A question that landed between cancel's stage check and its withdraw step.
      const late = await tracker.askQuestion(projectId, t.id, { text: "Late?" }, "agent:r1");
      await tracker.updateTicket(
        projectId,
        t.id,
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

      const reopened = await service.move(projectId, t.id, "backlog", "andy");
      expect(reopened).toMatchObject({ stage: "backlog", needsAttention: false });
      expect(await tracker.getQuestion(late.id)).toMatchObject({ status: "withdrawn" });
      expect(await service.needsYou()).toEqual({ questions: [], tickets: [], waitingBehind: {} });
    });

    it("GivenAQuestionAnsweredWhileCancelling_WhenTheTicketIsCancelled_ThenItStaysAnswered", async () => {
      const t = await service.create(projectId, readyStory, "andy");
      const q = await service.ask(projectId, t.id, { text: "Which?" }, "agent:r1");
      canceller.cancelForTicket.mockImplementation(async () => {
        await tracker.answerQuestion(q.id, "a", "mcp", "andy");
        return [];
      });
      const listed = vi
        .spyOn(tracker, "listQuestions")
        .mockResolvedValueOnce([{ ...q, status: "open" }]);
      expect((await service.cancel(projectId, t.id, "andy")).stage).toBe("cancelled");
      expect(await tracker.getQuestion(q.id)).toMatchObject({ status: "answered" });
      listed.mockRestore();
    });

    it("GivenACancelledTicket_WhenAQuestionIsAsked_ThenInvalidTransitionAndItStaysOutOfTheInbox", async () => {
      const t = await cancelled();
      await rejects(
        service.ask(projectId, t.id, { text: "Late?" }, "agent:r1"),
        "invalid_transition",
      );
      expect(await tracker.listQuestions({ ticketId: t.id })).toEqual([]);
      expect((await tracker.getTicket(projectId, t.id))?.needsAttention).toBe(false);
    });

    it("GivenWithdrawingFailsPartway_WhenTheTicketIsCancelled_ThenItIsCancelledAndOutOfTheInbox", async () => {
      const t = await service.create(projectId, readyStory, "andy");
      await service.ask(projectId, t.id, { text: "Which?" }, "agent:r1");
      vi.spyOn(tracker, "withdrawQuestion").mockRejectedValueOnce(new Error("store down"));
      await expect(service.cancel(projectId, t.id, "andy")).rejects.toThrow("store down");
      expect(await tracker.getTicket(projectId, t.id)).toMatchObject({
        stage: "cancelled",
        needsAttention: false,
      });
      expect(await service.needsYou()).toEqual({ questions: [], tickets: [], waitingBehind: {} });
    });

    it("GivenTheRunCantBeStopped_WhenTheTicketIsCancelled_ThenTheStageIsUnchanged", async () => {
      const t = await service.create(projectId, readyStory, "andy");
      canceller.cancelForTicket.mockRejectedValue(new DomainError("cancel_failed", "no"));
      const q = await service.ask(projectId, t.id, { text: "Which?" }, "agent:r1");
      await rejects(service.cancel(projectId, t.id, "andy"), "cancel_failed");
      expect((await tracker.getTicket(projectId, t.id))?.stage).toBe("backlog");
      expect(await tracker.getQuestion(q.id)).toMatchObject({ status: "open" });
    });

    it("GivenAnAgentOrTheSystem_WhenCancellingOrArchiving_ThenForbidden", async () => {
      const t = await service.create(projectId, readyStory, "andy");
      await rejects(service.cancel(projectId, t.id, "agent:r1"), "forbidden");
      await rejects(service.cancel(projectId, t.id, "system"), "forbidden");
      const c = await service.cancel(projectId, t.id, "andy");
      await rejects(service.archive(projectId, c.id, true, "agent:r1"), "forbidden");
      await rejects(service.archive(projectId, c.id, true, "system"), "forbidden");
      expect(canceller.cancelForTicket).toHaveBeenCalledTimes(1);
    });

    it.each(["agent:r1", "system"])(
      "GivenTheActor%s_WhenAnsweringPromotingOrPickingTheWorker_ThenForbiddenAndNothingChanges",
      async (actor) => {
        const t = await service.create(projectId, readyStory, "andy");
        const q = await service.ask(projectId, t.id, { text: "Which?" }, "agent:r1");
        await rejects(service.answer(q.id, "A", "ui", actor), "forbidden");
        await rejects(service.promoteAssumption(projectId, t.id, "a1", actor), "forbidden");
        await rejects(service.acceptAssumption(projectId, t.id, "a1", actor), "forbidden");
        await rejects(service.setWorker(projectId, t.id, "me", actor), "forbidden");
        expect(await tracker.getQuestion(q.id)).toMatchObject({ status: "open" });
        expect((await tracker.getTicket(projectId, t.id))?.overrides).toEqual({});
      },
    );

    it("GivenTheOwnerAsAUserUid_WhenCancelling_ThenAllowedAndHistoryRecordsTheUid", async () => {
      const t = await service.create(projectId, readyStory, "user:uid-1");
      await service.cancel(projectId, t.id, "user:uid-1", "dup");
      const events = await service.history(projectId, t.id);
      expect(events.map((e) => e.actor)).toEqual(["user:uid-1", "user:uid-1"]);
      expect(events.some((e) => e.actor === "andy")).toBe(false);
    });

    it("GivenACancelledTicket_WhenCancelledAgain_ThenInvalidTransition", async () => {
      const t = await cancelled();
      await rejects(service.cancel(projectId, t.id, "andy"), "invalid_transition");
    });

    it("GivenAnyTicket_WhenMovedOrForcedToCancelled_ThenInvalidTransition", async () => {
      const t = await service.create(projectId, readyStory, "andy");
      await rejects(service.move(projectId, t.id, "cancelled", "andy"), "invalid_transition");
      await rejects(
        service.move(projectId, t.id, "cancelled", "andy", { force: true, reason: "x" }),
        "invalid_transition",
      );
    });

    it("GivenACancelledTicket_WhenAndyReopensIt_ThenItIsInBacklog", async () => {
      const t = await cancelled();
      expect((await service.move(projectId, t.id, "backlog", "andy")).stage).toBe("backlog");
    });

    it("GivenACancelledTicket_WhenAnAgentReopensIt_ThenForbidden", async () => {
      const t = await cancelled();
      await rejects(service.move(projectId, t.id, "backlog", "agent:r1"), "forbidden");
      await rejects(service.move(projectId, t.id, "backlog", "system"), "forbidden");
    });

    it("GivenACancelledTicket_WhenMovedPastBacklog_ThenInvalidTransition", async () => {
      const t = await cancelled();
      await rejects(service.move(projectId, t.id, "ready", "andy"), "invalid_transition");
    });

    it("GivenADoneOrCancelledTicket_WhenAndyArchivesIt_ThenItIsArchivedAndHistoryRecordsIt", async () => {
      const c = await cancelled();
      const d = await service.create(projectId, readyStory, "andy");
      await service.move(projectId, d.id, "done", "andy", { force: true, reason: "shipped" });
      expect((await service.archive(projectId, c.id, true, "andy")).archived).toBe(true);
      expect((await service.archive(projectId, d.id, true, "andy")).archived).toBe(true);
      expect((await service.history(projectId, c.id)).at(-1)).toMatchObject({
        kind: "fields_changed",
        actor: "andy",
        data: { diff: { archived: { from: false, to: true } } },
      });
    });

    it("GivenATicketNotDoneOrCancelled_WhenArchived_ThenInvalidTransition", async () => {
      const t = await service.create(projectId, readyStory, "andy");
      await rejects(service.archive(projectId, t.id, true, "andy"), "invalid_transition");
    });

    it("GivenAnArchivedTicket_WhenUnarchived_ThenItIsVisibleAgain", async () => {
      const t = await cancelled();
      await service.archive(projectId, t.id, true, "andy");
      expect((await service.archive(projectId, t.id, false, "andy")).archived).toBe(false);
    });

    it("GivenAnArchivedCancelledTicket_WhenReopened_ThenItIsUnarchivedInBacklog", async () => {
      const t = await cancelled();
      await service.archive(projectId, t.id, true, "andy");
      const reopened = await service.move(projectId, t.id, "backlog", "andy");
      expect(reopened).toMatchObject({ stage: "backlog", archived: false });
    });

    it("GivenAnArchivedTicketWithAnOpenQuestion_WhenTheInboxAndOverviewAreRead_ThenItIsHidden", async () => {
      const t = await service.create(projectId, readyStory, "andy");
      await service.move(projectId, t.id, "done", "andy", { force: true, reason: "shipped" });
      await service.ask(projectId, t.id, { text: "Still needed?" }, "agent:r1");
      await service.create(projectId, { type: "chore", title: "visible" }, "andy");
      expect((await service.overview()).projects[0]?.ticketsByStage.done).toBe(1);
      expect((await service.needsYou()).tickets).toHaveLength(1);

      await service.archive(projectId, t.id, true, "andy");
      const inbox = await service.needsYou();
      expect(inbox).toEqual({ questions: [], tickets: [], waitingBehind: {} });
      const overview = await service.overview();
      expect(overview.projects[0]?.ticketsByStage).toMatchObject({ backlog: 1, done: 0 });
      expect(overview.needsYou).toEqual({ tickets: 0, stale: 0 });
    });
  });

  it("GivenAReadyTicket_WhenMovedForwardByKey_ThenOneStepAndNotForced", async () => {
    const t = await service.create(projectId, andysOwn(), "andy");
    await service.move(projectId, t.id, "ready", "andy");
    const moved = await service.moveBySession(t.key, "in_progress", "andy");
    expect(moved.stage).toBe("in_progress");
    expect((await tracker.listEvents(projectId, t.id)).at(-1)?.data).toMatchObject({
      forced: false,
    });
  });

  describe("a session's move by key (ADR-0163)", () => {
    const at = async (stage: "in_progress" | "ready_for_review" | "done") => {
      const t = await service.create(projectId, readyStory, "andy", { upNext: true });
      return service.move(projectId, t.id, stage, "andy", { force: true });
    };
    const stageOf = async (id: string) => (await tracker.getTicket(projectId, id))?.stage;

    it("GivenAnInProgressTicket_WhenASessionMovesItToAnEarlierStage_ThenMovedUnforcedAsTheSession", async () => {
      const t = await at("in_progress");
      expect((await service.moveBySession(t.key, "ready", "agent:r1")).stage).toBe("ready");
      expect((await tracker.listEvents(projectId, t.id)).at(-1)).toMatchObject({
        kind: "stage_changed",
        actor: "agent:r1",
        data: { from: "in_progress", to: "ready", forced: false },
      });
    });

    it("GivenATicketOnceInUpNext_WhenASessionMovesItBackToBacklog_ThenItLandsInIdeasAndStartsNoTask", async () => {
      const dispatchNext = vi.fn(async () => null);
      const activeForTicket = vi.fn(async () => []);
      service = new TicketService(
        tracker,
        { cancelForTicket: vi.fn(), activeForTicket },
        dispatchNext,
      );
      const t = await at("in_progress");
      dispatchNext.mockClear();
      const moved = await service.moveBySession(t.key, "backlog", "agent:r1");
      expect(moved).toMatchObject({ stage: "backlog", upNextRank: null, upNextAt: null });
      expect(await tracker.listTickets(projectId, { upNext: true })).toEqual([]);
      expect(dispatchNext).not.toHaveBeenCalled();
    });

    it("GivenAReadyTicket_WhenASessionSkipsAStageForward_ThenRefusedWithTheReasonAndUnchanged", async () => {
      const t = await service.create(projectId, readyStory, "andy");
      await service.move(projectId, t.id, "ready", "andy");
      await expect(service.moveBySession(t.key, "ready_for_review", "agent:r1")).rejects.toThrow(
        "forward is one step at a time",
      );
      await rejects(service.moveBySession(t.key, "done", "agent:r1"), "invalid_transition");
      expect(await stageOf(t.id)).toBe("ready");
    });

    it("GivenAnInProgressTicketWithoutTheDor_WhenASessionMovesItBackToReady_ThenRefusedAndNoBuildIsWoken", async () => {
      const dispatchNext = vi.fn(async () => null);
      service = new TicketService(tracker, null, dispatchNext);
      const t = await service.create(projectId, { type: "feature", title: "x" }, "andy");
      await service.move(projectId, t.id, "in_progress", "andy", { force: true });
      dispatchNext.mockClear();
      await rejects(service.moveBySession(t.key, "ready", "agent:r1"), "dor_not_met");
      expect(await stageOf(t.id)).toBe("in_progress");
      expect(dispatchNext).not.toHaveBeenCalled();
      expect((await service.moveBySession(t.key, "backlog", "agent:r1")).stage).toBe("backlog");
    });

    it("GivenASameStageOrCancelledTarget_WhenASessionMovesTheTicket_ThenRefusedWithItsOwnReason", async () => {
      const t = await at("in_progress");
      await expect(service.moveBySession(t.key, "in_progress", "agent:r1")).rejects.toThrow(
        "is already in in_progress",
      );
      await expect(service.moveBySession(t.key, "cancelled", "agent:r1")).rejects.toThrow(
        "use cancel_ticket",
      );
      expect(await stageOf(t.id)).toBe("in_progress");
    });

    it("GivenADoneOrCancelledTicket_WhenASessionMovesItBack_ThenRefusedAsAndysAndUnchanged", async () => {
      const done = await at("done");
      await expect(service.moveBySession(done.key, "in_progress", "agent:r1")).rejects.toThrow(
        "only Andy can",
      );
      const cancelled = await service.create(projectId, readyStory, "andy");
      await service.cancel(projectId, cancelled.id, "andy");
      await expect(service.moveBySession(cancelled.key, "backlog", "agent:r1")).rejects.toThrow(
        "only Andy can",
      );
      expect(await stageOf(done.id)).toBe("done");
      expect(await stageOf(cancelled.id)).toBe("cancelled");
    });

    it("GivenAnAgentTaskInFlight_WhenASessionMovesTheTicketBack_ThenRefusedWithTheReasonAndUnchanged", async () => {
      const activeForTicket = vi.fn(async () => [{ id: "run-1" } as Run]);
      service = new TicketService(tracker, { cancelForTicket: vi.fn(), activeForTicket });
      const t = await at("in_progress");
      await expect(service.moveBySession(t.key, "backlog", "agent:r1")).rejects.toThrow(
        "agent task run-1 is in flight",
      );
      expect(activeForTicket).toHaveBeenCalledWith(projectId, t.id);
      expect(await stageOf(t.id)).toBe("in_progress");
    });

    it("GivenAnOpenPr_WhenASessionMovesTheTicketBack_ThenRefusedUntilThePrIsClosed", async () => {
      const t = await at("ready_for_review");
      const pr = { number: 7, url: "https://github.com/a/b/pull/7" };
      await tracker.linkPullRequest(projectId, t.id, { ...pr, state: "open" }, "system");
      await expect(service.moveBySession(t.key, "in_progress", "agent:r1")).rejects.toThrow(
        "PR #7 is open",
      );
      expect(await stageOf(t.id)).toBe("ready_for_review");
      await tracker.linkPullRequest(projectId, t.id, { ...pr, state: "closed" }, "system");
      expect((await service.moveBySession(t.key, "in_progress", "agent:r1")).stage).toBe(
        "in_progress",
      );
    });

    it("GivenAnAgentTaskInFlight_WhenAndyForcesTheMoveBack_ThenItMovesAndTheTaskIsNotCancelled", async () => {
      const cancelForTicket = vi.fn(async () => []);
      const activeForTicket = vi.fn(async () => [{ id: "run-1" } as Run]);
      service = new TicketService(tracker, { cancelForTicket, activeForTicket });
      const t = await at("in_progress");
      await service.move(projectId, t.id, "backlog", "andy", { force: true });
      expect(await stageOf(t.id)).toBe("backlog");
      expect(cancelForTicket).not.toHaveBeenCalled();
      expect(activeForTicket).not.toHaveBeenCalled();
    });
  });

  it("GivenAnIncompleteStory_WhenMovedForwardToReady_ThenTheDorStillApplies", async () => {
    const t = await service.create(projectId, { type: "feature", title: "x" }, "andy");
    await rejects(service.moveBySession(t.key, "ready", "andy"), "dor_not_met");
  });

  it("GivenAFlaggedTicket_WhenUnflagged_ThenClearedUnlessAQuestionIsOpen", async () => {
    const t = await service.create(projectId, readyStory, "andy");
    await service.flag(projectId, t.id, "system", { cause: "todo", note: "Test flag." });
    expect((await service.unflag(projectId, t.id, "system")).needsAttention).toBe(false);
    await service.ask(projectId, t.id, { text: "Which?" }, "agent:r1");
    expect((await service.unflag(projectId, t.id, "system")).needsAttention).toBe(true);
  });

  it("GivenATicket_WhenFlagged_ThenNeedsYou", async () => {
    const t = await service.create(projectId, readyStory, "andy");
    expect(
      (await service.flag(projectId, t.id, "system", { cause: "todo", note: "Test flag." }))
        .needsAttention,
    ).toBe(true);
    expect((await service.needsYou()).tickets.map((x) => x.id)).toEqual([t.id]);
  });
});
