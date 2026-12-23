import {
  InMemoryWorkTracker,
  WorkTrackerError,
  type Stage,
  type Ticket,
  type WorkTracker,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DomainError } from "./errors";
import {
  EPIC_SYNC_BACKOFF_MS,
  EPIC_SYNC_FAILED,
  EPIC_SYNC_RETRIES,
  epicStage,
  epicStageFixes,
  epicStateOf,
  recomputeEpicStage,
  stageCounts,
  syncEpicStage,
  syncEpicStages,
} from "./epic-state";
import { TicketService } from "./tickets";

const at = (stage: Stage) => ({ stage });

describe("epicStage (ADR-0164)", () => {
  const open = { stage: "backlog" as Stage, needsCheck: false };

  it("GivenNoTickets_WhenComputed_ThenNotStarted", () => {
    expect(epicStage(open, stageCounts([]))).toBe("backlog");
    expect(epicStateOf(epicStage(open, stageCounts([])))).toBe("not_started");
  });

  it("GivenOnlyCancelledTickets_WhenComputed_ThenNotStarted", () => {
    expect(epicStage(open, stageCounts([at("cancelled"), at("cancelled")]))).toBe("backlog");
  });

  it("GivenTicketsAllInBacklog_WhenComputed_ThenNotStarted", () => {
    expect(epicStage(open, stageCounts([at("backlog"), at("backlog")]))).toBe("backlog");
  });

  it("GivenOneTicketPastBacklog_WhenComputed_ThenInProgress", () => {
    expect(epicStage(open, stageCounts([at("backlog"), at("ready")]))).toBe("in_progress");
    expect(epicStage(open, stageCounts([at("done"), at("backlog")]))).toBe("in_progress");
  });

  it("GivenEveryTicketDoneOrCancelled_WhenComputed_ThenDone", () => {
    expect(epicStage(open, stageCounts([at("done"), at("cancelled"), at("done")]))).toBe("done");
  });

  it("GivenNeedsCheckOn_WhenEveryTicketIsDone_ThenWaitingForTheCheck", () => {
    const flagged = { stage: "in_progress" as Stage, needsCheck: true };
    expect(epicStage(flagged, stageCounts([at("done")]))).toBe("ready_for_review");
    expect(epicStateOf("ready_for_review")).toBe("waiting_for_check");
  });

  it("GivenNeedsCheckOnAndTheOwnerClosedIt_WhenComputed_ThenItStaysDone", () => {
    expect(epicStage({ stage: "done", needsCheck: true }, stageCounts([at("done")]))).toBe("done");
  });

  it("GivenNeedsCheckOff_WhenEveryTicketIsDone_ThenDoneByDefault", () => {
    expect(epicStage({ stage: "in_progress", needsCheck: false }, stageCounts([at("done")]))).toBe(
      "done",
    );
  });
});

describe("syncEpicStages (ADR-0164)", () => {
  let raw: InMemoryWorkTracker;
  let tracker: WorkTracker;
  let service: TicketService;
  let slept: number[];
  let flagged: string[];

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    raw = new InMemoryWorkTracker();
    await raw.createProject({ key: "AI", name: "AI", repos: ["o/r"], autonomy: "gated" });
    slept = [];
    flagged = [];
    tracker = syncEpicStages(raw, undefined, {
      sleep: async (ms) => {
        slept.push(ms);
      },
      onFlagged: async (_projectId, epicId) => {
        flagged.push(epicId);
      },
    });
    service = new TicketService(tracker);
  });

  const newEpic = (title = "Epic", parentId: string | null = null, needsCheck = false) =>
    service.create("ai", { type: "epic", title, parentId, needsCheck }, "andy");
  const newTicket = (parentId: string, title = "Ticket") =>
    service.create("ai", { type: "feature", title, parentId }, "andy");
  const moveTo = (t: Ticket, to: Stage) =>
    tracker.updateTicket("ai", t.id, { stage: { to, forced: false, reason: null } }, "system");
  const get = async (t: Ticket) => (await raw.getTicket("ai", t.id))!;

  it("GivenAnEpicWithNoTickets_WhenRead_ThenItIsNotStarted", async () => {
    const epic = await newEpic();
    expect((await get(epic)).stage).toBe("backlog");
  });

  it("GivenAnEpicInReady_WhenItsFirstTicketIsAdded_ThenItIsPutBackInStepAtOnce", async () => {
    const epic = await newEpic();
    await raw.updateTicket(
      "ai",
      epic.id,
      { stage: { to: "ready", forced: true, reason: null } },
      "andy",
    );
    await newTicket(epic.id);
    expect((await get(epic)).stage).toBe("backlog");
  });

  it("GivenAnEpicsTicketStarts_WhenItMoves_ThenTheEpicIsInProgress", async () => {
    const epic = await newEpic();
    const child = await newTicket(epic.id);
    await moveTo(child, "ready");
    expect((await get(epic)).stage).toBe("in_progress");
  });

  it("GivenTheLastOpenTicket_WhenItReachesDone_ThenTheEpicIsDoneWithAHistoryEntry", async () => {
    const epic = await newEpic();
    const a = await newTicket(epic.id, "A");
    const b = await newTicket(epic.id, "B");
    const c = await newTicket(epic.id, "C");
    await moveTo(a, "done");
    await service.cancel("ai", b.id, "andy");
    expect((await get(epic)).stage).toBe("in_progress");
    await moveTo(c, "done");
    expect((await get(epic)).stage).toBe("done");
    const moves = (await raw.listEvents("ai", epic.id)).filter((e) => e.kind === "stage_changed");
    expect(moves.at(-1)).toMatchObject({
      actor: "system",
      body: "follows its tickets: 2 of 2 done",
      data: { from: "in_progress", to: "done", forced: false },
    });
  });

  it("GivenADoneEpic_WhenATicketIsAdded_ThenItIsInProgressAgain", async () => {
    const epic = await newEpic();
    const a = await newTicket(epic.id);
    await moveTo(a, "done");
    await moveTo(await newTicket(epic.id, "Late"), "ready");
    expect((await get(epic)).stage).toBe("in_progress");
  });

  it("GivenADoneEpic_WhenACancelledTicketIsReopened_ThenItLeavesDone", async () => {
    const epic = await newEpic();
    const a = await newTicket(epic.id, "A");
    const b = await newTicket(epic.id, "B");
    await service.cancel("ai", b.id, "andy");
    await moveTo(a, "done");
    expect((await get(epic)).stage).toBe("done");
    await service.move("ai", b.id, "backlog", "andy");
    expect((await get(epic)).stage).toBe("in_progress");
  });

  it("GivenADoneArchivedEpic_WhenItReopens_ThenItIsUnarchived", async () => {
    const epic = await newEpic();
    const a = await newTicket(epic.id);
    await moveTo(a, "done");
    await service.archive("ai", epic.id, true, "andy");
    await moveTo(await newTicket(epic.id, "Late"), "in_progress");
    expect(await get(epic)).toMatchObject({ stage: "in_progress", archived: false });
  });

  it("GivenTheLastOpenTicket_WhenItIsMovedToAnotherEpic_ThenBothEpicsFollow", async () => {
    const one = await newEpic("One");
    const two = await newEpic("Two");
    const done = await newTicket(one.id, "Done");
    const open = await newTicket(one.id, "Open");
    await moveTo(done, "done");
    await moveTo(open, "in_progress");
    await service.reparentByKey(open.key, two.key, "andy");
    expect((await get(one)).stage).toBe("done");
    expect((await get(two)).stage).toBe("in_progress");
  });

  it("GivenANestedEpic_WhenItsLastTicketIsDone_ThenTheChildAndTheParentAreDone", async () => {
    const parent = await newEpic("Parent");
    const child = await newEpic("Child", parent.id);
    const direct = await newTicket(parent.id, "Direct");
    const deep = await newTicket(child.id, "Deep");
    await moveTo(direct, "done");
    await moveTo(deep, "in_progress");
    expect((await get(child)).stage).toBe("in_progress");
    expect((await get(parent)).stage).toBe("in_progress");
    await moveTo(deep, "done");
    expect((await get(child)).stage).toBe("done");
    expect((await get(parent)).stage).toBe("done");
  });

  it("GivenAnEmptyChildEpic_WhenTheParentsOtherTicketsAreDone_ThenTheParentIsInProgress", async () => {
    const parent = await newEpic("Parent");
    await newEpic("Empty child", parent.id);
    await moveTo(await newTicket(parent.id), "done");
    expect((await get(parent)).stage).toBe("in_progress");
  });

  it("GivenNeedsCheckOn_WhenTheLastTicketIsDone_ThenTheEpicWaitsAndOnlyTheOwnerClosesIt", async () => {
    const epic = await newEpic("Checked", null, true);
    await moveTo(await newTicket(epic.id), "done");
    expect((await get(epic)).stage).toBe("ready_for_review");
    await expect(service.moveBySession(epic.key, "done", "agent:run-1")).rejects.toMatchObject({
      code: "forbidden",
    });
    const closed = await service.moveBySession(epic.key, "done", "user:owner");
    expect(closed.stage).toBe("done");
    expect((await get(epic)).stage).toBe("done");
  });

  it("GivenAClosedCheckedEpic_WhenATicketIsAdded_ThenItReopensAndWaitsAgainLater", async () => {
    const epic = await newEpic("Checked", null, true);
    await moveTo(await newTicket(epic.id), "done");
    await service.moveBySession(epic.key, "done", "andy");
    const late = await newTicket(epic.id, "Late");
    await moveTo(late, "ready");
    expect((await get(epic)).stage).toBe("in_progress");
    await moveTo(late, "done");
    expect((await get(epic)).stage).toBe("ready_for_review");
  });

  it("GivenAWaitingEpic_WhenTheCheckIsTurnedOff_ThenItClosesItself", async () => {
    const epic = await newEpic("Checked", null, true);
    await moveTo(await newTicket(epic.id), "done");
    await service.update("ai", epic.id, { needsCheck: false }, "andy");
    expect((await get(epic)).stage).toBe("done");
  });

  it("GivenAWaitingEpic_WhenAnAgentTurnsTheCheckOff_ThenItIsRefusedAndTheEpicStillWaits", async () => {
    const epic = await newEpic("Checked", null, true);
    await moveTo(await newTicket(epic.id), "done");
    await expect(
      service.update("ai", epic.id, { needsCheck: false }, "agent:run-1"),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(await get(epic)).toMatchObject({ stage: "ready_for_review", needsCheck: true });
  });

  it("GivenANonEpic_WhenNeedsCheckIsSet_ThenItIsRefused", async () => {
    const epic = await newEpic();
    const child = await newTicket(epic.id);
    await expect(service.update("ai", child.id, { needsCheck: true }, "andy")).rejects.toThrow(
      "only an epic waits for the owner's check",
    );
    await expect(
      service.create("ai", { type: "feature", title: "F", needsCheck: true }, "andy"),
    ).rejects.toMatchObject({ code: "invalid_field" });
  });

  it("GivenAClosedEpic_WhenTheOwnerTurnsTheCheckOn_ThenItStaysDone", async () => {
    const epic = await newEpic();
    await moveTo(await newTicket(epic.id), "done");
    await service.update("ai", epic.id, { needsCheck: true }, "andy");
    expect((await get(epic)).stage).toBe("done");
  });

  it("GivenAFeatureWithDoneChildren_WhenItsTypeBecomesEpic_ThenItIsDoneAtOnce", async () => {
    const feature = await service.create("ai", { type: "feature", title: "Later an epic" }, "andy");
    const child = await raw.createTicket("ai", { title: "C", parentId: feature.id }, "andy");
    await raw.updateTicket(
      "ai",
      child.id,
      { stage: { to: "done", forced: true, reason: null } },
      "andy",
    );
    const changed = await service.update("ai", feature.id, { type: "epic" }, "andy");
    expect(changed.stage).toBe("done");
    expect((await get(feature)).stage).toBe("done");
  });

  it("GivenADoneTicketUnderAnEpic_WhenItBecomesAnEmptyEpic_ThenItAndItsParentLeaveDone", async () => {
    const parent = await newEpic("Parent");
    const ticket = await newTicket(parent.id);
    await moveTo(ticket, "done");
    expect((await get(parent)).stage).toBe("done");
    await service.update("ai", ticket.id, { type: "epic" }, "andy");
    expect((await get(ticket)).stage).toBe("backlog");
    expect((await get(parent)).stage).toBe("backlog");
  });

  it("GivenAnEpicWithManyTickets_WhenOneMoves_ThenTheSyncCountsThemAndReadsNone", async () => {
    const epic = await newEpic();
    for (let i = 0; i < 50; i++) {
      await raw.createTicket("ai", { title: `T${i}`, parentId: epic.id }, "andy");
    }
    const [first] = await raw.listTickets("ai", { parentId: epic.id });
    const reads = vi.spyOn(raw, "listTickets");
    const counts = vi.spyOn(raw, "countChildrenByStage");
    await moveTo(first!, "ready");
    expect((await get(epic)).stage).toBe("in_progress");
    expect(reads).not.toHaveBeenCalled();
    expect(counts).toHaveBeenCalledTimes(1);
  });

  it("GivenOtherWritesLandOnTheEpic_WhenItSyncs_ThenItRetriesUpToTheRetryCap", async () => {
    const epic = await newEpic();
    const child = await newTicket(epic.id);
    const update = raw.updateTicket.bind(raw);
    let conflicts = EPIC_SYNC_RETRIES;
    vi.spyOn(raw, "updateTicket").mockImplementation(async (p, id, change, actor) => {
      if (id === epic.id && conflicts-- > 0) throw new WorkTrackerError("conflict", "changed");
      return update(p, id, change, actor);
    });
    await moveTo(child, "ready");
    expect((await get(epic)).stage).toBe("in_progress");
    expect((await get(epic)).needsAttention).toBe(false);
  });

  it("GivenTheSyncFailsTwice_WhenATicketMoves_ThenItRetriesWithBackoffAndNothingIsFlagged", async () => {
    const epic = await newEpic();
    const child = await newTicket(epic.id);
    slept = [];
    vi.spyOn(raw, "countChildrenByStage")
      .mockRejectedValueOnce(new Error("store down"))
      .mockRejectedValueOnce(new Error("store down"));
    await moveTo(child, "ready");
    expect(slept).toEqual([EPIC_SYNC_BACKOFF_MS, EPIC_SYNC_BACKOFF_MS * 2]);
    expect((await get(epic)).stage).toBe("in_progress");
    expect((await get(epic)).needsAttention).toBe(false);
    expect(flagged).toEqual([]);
  });

  it("GivenACancelledEpic_WhenItsTicketsChange_ThenItStaysCancelled", async () => {
    const epic = await newEpic();
    const child = await newTicket(epic.id);
    await service.cancel("ai", epic.id, "andy");
    await moveTo(child, "done");
    expect((await get(epic)).stage).toBe("cancelled");
  });

  it("GivenACancelledEpicWithADoneTicket_WhenReopened_ThenItTakesItsComputedStage", async () => {
    const epic = await newEpic();
    const child = await newTicket(epic.id);
    await service.cancel("ai", epic.id, "andy");
    await moveTo(child, "done");
    const reopened = await service.move("ai", epic.id, "backlog", "andy");
    expect(reopened.stage).toBe("done");
  });

  it("GivenTheSyncFails_WhenATicketMoves_ThenTheMoveStandsAndTheEpicIsFlaggedForAndy", async () => {
    const epic = await newEpic();
    const child = await newTicket(epic.id);
    const log = vi.spyOn(console, "log");
    slept = [];
    const counts = vi.spyOn(raw, "countChildrenByStage").mockRejectedValue(new Error("store down"));
    const moved = await moveTo(child, "ready");
    expect(moved.stage).toBe("ready");
    // AI-865: three retries with a doubling wait, then the flag, then its hook.
    expect(counts).toHaveBeenCalledTimes(EPIC_SYNC_RETRIES + 1);
    expect(slept).toEqual([100, 200, 400]);
    expect(flagged).toEqual([epic.id]);
    expect((await get(epic)).needsYouReason).toMatchObject({ kind: "system", cause: "epic_sync" });
    expect(log.mock.calls.some(([line]) => String(line).includes(EPIC_SYNC_FAILED))).toBe(true);
    expect((await get(epic)).needsAttention).toBe(true);
    const comment = (await raw.listEvents("ai", epic.id)).find((e) => e.kind === "comment");
    expect(comment?.body).toContain("Couldn't put this epic's stage in step");
  });

  it("GivenAWriteThatChangesNoStageOrParent_WhenMade_ThenNoEpicIsRead", async () => {
    const epic = await newEpic();
    const child = await newTicket(epic.id);
    const reads = vi.spyOn(raw, "countChildrenByStage");
    await tracker.updateTicket("ai", child.id, { fields: { title: "Renamed" } }, "andy");
    expect(reads).not.toHaveBeenCalled();
  });
});

describe("epic moves are refused (ADR-0164)", () => {
  let service: TicketService;
  let epic: Ticket;

  beforeEach(async () => {
    const tracker = new InMemoryWorkTracker();
    await tracker.createProject({ key: "AI", name: "AI", repos: ["o/r"], autonomy: "gated" });
    service = new TicketService(syncEpicStages(tracker));
    epic = await service.create("ai", { type: "epic", title: "Epic" }, "andy");
  });

  it("GivenAnEpic_WhenAnyoneMovesIt_ThenItIsRefusedWithTheReason", async () => {
    const refusal = service.move("ai", epic.id, "ready", "andy");
    await expect(refusal).rejects.toBeInstanceOf(DomainError);
    await expect(service.move("ai", epic.id, "ready", "andy")).rejects.toThrow(
      "AI-1 is an epic: its state follows its tickets, so it can't be moved",
    );
  });

  it("GivenAnEpic_WhenTheOwnerForcesAMove_ThenItIsRefusedToo", async () => {
    await expect(
      service.move("ai", epic.id, "done", "andy", { force: true, reason: "done" }),
    ).rejects.toMatchObject({ code: "invalid_transition" });
  });

  it("GivenAnEpic_WhenMoveTicketStepsItForwardOrBack_ThenItIsRefused", async () => {
    await expect(service.moveBySession(epic.key, "ready", "user:owner")).rejects.toThrow(
      "its state follows its tickets",
    );
    // AI-397's backward moves skip `move`, so they are checked too.
    await service.create("ai", { title: "Child", parentId: epic.id }, "andy");
    const child = (await service.findByKey("AI-2"))!;
    await service.move("ai", child.id, "in_progress", "andy", { force: true });
    expect((await service.findByKey(epic.key)).stage).toBe("in_progress");
    await expect(service.moveBySession(epic.key, "backlog", "user:owner")).rejects.toThrow(
      "its state follows its tickets",
    );
  });
});

describe("syncEpicStage and epicStageFixes (the fix-up)", () => {
  const t = (id: string, over: Partial<Ticket>): Ticket =>
    ({
      id,
      key: `AI-${id}`,
      title: id,
      type: "feature",
      parentId: null,
      stage: "backlog",
      needsCheck: false,
      urgent: false,
      archived: false,
      ...over,
    }) as Ticket;

  it("GivenStaleEpics_WhenPlanned_ThenChildEpicsComeBeforeTheirParentsAndCancelledAreLeft", () => {
    const tickets = [
      t("1", { type: "epic", stage: "ready" }),
      t("2", { type: "epic", parentId: "1" }),
      t("3", { parentId: "2", stage: "done" }),
      t("4", { type: "epic", stage: "cancelled" }),
      t("5", { parentId: "4", stage: "done" }),
      t("6", { type: "epic", stage: "done" }),
      t("7", { parentId: "6", stage: "done", archived: true }),
    ];
    expect(epicStageFixes(tickets).map((f) => [f.key, f.from, f.to])).toEqual([
      ["AI-2", "backlog", "done"],
      ["AI-1", "ready", "done"],
    ]);
  });

  it("GivenEpicsInStep_WhenPlanned_ThenNothingToDo", () => {
    expect(
      epicStageFixes([
        t("1", { type: "epic", stage: "done" }),
        t("2", { parentId: "1", stage: "done" }),
      ]),
    ).toEqual([]);
  });

  it("GivenAStaleEpic_WhenSyncedTwice_ThenTheSecondWritesNothing", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const tracker = new InMemoryWorkTracker();
    await tracker.createProject({ key: "AI", name: "AI", repos: ["o/r"], autonomy: "gated" });
    const epic = await tracker.createTicket("ai", { type: "epic", title: "E" }, "andy");
    const child = await tracker.createTicket("ai", { title: "C", parentId: epic.id }, "andy");
    await tracker.updateTicket(
      "ai",
      child.id,
      { stage: { to: "done", forced: true, reason: null } },
      "andy",
    );
    expect((await syncEpicStage(tracker, "ai", epic.id))?.stage).toBe("done");
    expect(await syncEpicStage(tracker, "ai", epic.id)).toBeNull();
  });
});

describe("recomputeEpicStage (AI-865)", () => {
  let raw: InMemoryWorkTracker;
  let tracker: WorkTracker;
  const noWait = async () => {};

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    raw = new InMemoryWorkTracker();
    await raw.createProject({ key: "AI", name: "AI", repos: ["o/r"], autonomy: "gated" });
    tracker = syncEpicStages(raw, undefined, { sleep: noWait });
  });

  /** An epic whose sync failed: its ticket Done, its stage left behind, flagged `epic_sync`. */
  const staleEpic = async (cause: "epic_sync" | "todo" = "epic_sync") => {
    const epic = await raw.createTicket("ai", { type: "epic", title: "E" }, "andy");
    const child = await raw.createTicket("ai", { title: "C", parentId: epic.id }, "andy");
    await raw.updateTicket(
      "ai",
      child.id,
      { stage: { to: "ready", forced: true, reason: null } },
      "andy",
    );
    const reason = { kind: "system" as const, cause, note: "x", at: "2026-12-01T00:00:00.000Z" };
    await raw.updateTicket(
      "ai",
      epic.id,
      { fields: { needsAttention: true, needsYouReason: reason } },
      "system",
    );
    return epic;
  };

  it("GivenAnEpicSyncFlag_WhenPressed_ThenTheStageFollowsItsTicketsAndTheFlagClears", async () => {
    const epic = await staleEpic();
    const after = await recomputeEpicStage(tracker, "ai", epic.id, "andy", noWait);
    expect(after.stage).toBe("in_progress");
    expect(after.needsAttention).toBe(false);
    expect(after.needsYouReason).toBeNull();
  });

  it("GivenAnotherFlag_WhenPressed_ThenOnlyTheStageChanges", async () => {
    const epic = await staleEpic("todo");
    const after = await recomputeEpicStage(tracker, "ai", epic.id, "andy", noWait);
    expect(after.stage).toBe("in_progress");
    expect(after.needsAttention).toBe(true);
  });

  it("GivenTheSyncStillFails_WhenPressed_ThenItThrowsAfterItsRetriesAndTheFlagStays", async () => {
    const epic = await staleEpic();
    const counts = vi.spyOn(raw, "countChildrenByStage").mockRejectedValue(new Error("down"));
    await expect(recomputeEpicStage(tracker, "ai", epic.id, "andy", noWait)).rejects.toThrow(
      "down",
    );
    expect(counts).toHaveBeenCalledTimes(EPIC_SYNC_RETRIES + 1);
    expect((await raw.getTicket("ai", epic.id))?.needsAttention).toBe(true);
  });

  it("GivenATicketThatIsNotAnEpic_WhenPressed_ThenRefused", async () => {
    const t = await raw.createTicket("ai", { title: "T" }, "andy");
    await expect(recomputeEpicStage(tracker, "ai", t.id, "andy", noWait)).rejects.toBeInstanceOf(
      DomainError,
    );
  });
});

describe("syncEpicStages onAllMerged (AI-857)", () => {
  let raw: InMemoryWorkTracker;
  let tracker: WorkTracker;
  let service: TicketService;
  let merged: string[];

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    raw = new InMemoryWorkTracker();
    await raw.createProject({ key: "AI", name: "AI", repos: ["o/r"], autonomy: "gated" });
    merged = [];
    tracker = syncEpicStages(raw, undefined, {
      sleep: async () => {},
      onAllMerged: async (epic) => {
        merged.push(`${epic.key}:${epic.stage}`);
      },
    });
    service = new TicketService(tracker);
  });

  const newEpic = (needsCheck = false) =>
    service.create("ai", { type: "epic", title: "Epic", parentId: null, needsCheck }, "andy");
  const newTicket = (parentId: string) =>
    service.create("ai", { type: "feature", title: "Ticket", parentId }, "andy");
  const moveTo = (t: Ticket, to: Stage) =>
    tracker.updateTicket("ai", t.id, { stage: { to, forced: false, reason: null } }, "system");

  it("GivenAnEpicWithTwoTickets_WhenTheLastOneMerges_ThenTheHookRunsOnce", async () => {
    const epic = await newEpic();
    const a = await newTicket(epic.id);
    const b = await newTicket(epic.id);
    await moveTo(a, "done");
    expect(merged).toEqual([]);
    await moveTo(b, "done");
    expect(merged).toEqual([`${epic.key}:done`]);
  });

  it("GivenAnEpicWaitingForItsCheck_WhenAndyClosesIt_ThenTheHookDoesNotRunAgain", async () => {
    const epic = await newEpic(true);
    const a = await newTicket(epic.id);
    await moveTo(a, "done");
    expect(merged).toEqual([`${epic.key}:ready_for_review`]);
    await tracker.updateTicket(
      "ai",
      epic.id,
      { stage: { to: "done", forced: false, reason: null } },
      "andy",
    );
    expect(merged).toHaveLength(1);
  });

  it("GivenTheHookFails_WhenTheLastTicketMerges_ThenTheWriteStillSucceeds", async () => {
    tracker = syncEpicStages(raw, undefined, {
      onAllMerged: async () => {
        throw new Error("boom");
      },
    });
    service = new TicketService(tracker);
    const epic = await newEpic();
    const a = await newTicket(epic.id);
    await expect(moveTo(a, "done")).resolves.toMatchObject({ stage: "done" });
    expect((await raw.getTicket("ai", epic.id))?.stage).toBe("done");
  });
});
