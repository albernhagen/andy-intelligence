import type { BoardTicket, Ticket } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import {
  WORK_VIEWS,
  needsYouParts,
  parseWorkView,
  refineState,
  workViewCounts,
  workViews,
} from "./work-views";

type Over = Partial<Omit<BoardTicket, "summary">> & { summary?: Partial<BoardTicket["summary"]> };

const ticket = (n: number, { summary, ...over }: Over = {}): BoardTicket =>
  ({
    id: `t${n}`,
    projectId: "ai",
    key: `AI-${n}`,
    title: `Ticket ${n}`,
    type: "feature",
    parentId: null,
    stage: "backlog",
    rank: String(n).padStart(10, "0"),
    archived: false,
    needsAttention: false,
    blockedBy: [],
    // Up next by default; the Can pick tests put a ticket in Ideas (`upNextRank: null`).
    upNextRank: "a",
    ...over,
    summary: { openQuestions: 0, run: null, pullRequest: null, worker: "agent", ...summary },
  }) as BoardTicket;

const views = (t: BoardTicket, others: Ticket[] = []) =>
  workViews(t, new Map([t, ...others].map((x) => [x.id, x])));

describe("workViews", () => {
  it("GivenAnOpenQuestion_WhenClassified_ThenItIsInNeedsMe", () => {
    expect(views(ticket(1, { summary: { openQuestions: 2 } }))).toContain("needs-me");
  });

  it("GivenAFlaggedTicket_WhenClassified_ThenItIsInNeedsMe", () => {
    expect(views(ticket(1, { needsAttention: true }))).toContain("needs-me");
  });

  it("GivenAWorkerStillToPick_WhenClassified_ThenItIsInNeedsMeOnly", () => {
    expect(views(ticket(1, { summary: { worker: "ask" } }))).toEqual(["needs-me"]);
  });

  it("GivenAnEpicWithWorkerAsk_WhenClassified_ThenItIsInNoView", () => {
    expect(views(ticket(1, { type: "epic", summary: { worker: "ask" } }))).toEqual([]);
  });

  it("GivenAndyIsTheWorker_WhenClassified_ThenItIsMine", () => {
    expect(views(ticket(1, { summary: { worker: "me" } }))).toEqual(["mine"]);
  });

  it("GivenASessionHoldsIt_WhenClassified_ThenItIsInAgentsNotMineOrNeedsMe", () => {
    expect(views(ticket(1, { summary: { worker: "session" } }))).toEqual(["agents"]);
  });

  it("GivenAnAgentWorker_WhenClassified_ThenItIsInAgents", () => {
    expect(views(ticket(1))).toEqual(["agents"]);
  });

  it("GivenAnEpic_WhenClassified_ThenItIsNeverMineOrAgents", () => {
    expect(views(ticket(1, { type: "epic", summary: { worker: "me" } }))).toEqual([]);
    expect(views(ticket(2, { type: "epic" }))).toEqual([]);
  });

  it("GivenABlockerNotDone_WhenClassified_ThenItIsBlocked", () => {
    const blocker = ticket(2, { stage: "in_progress" });
    expect(views(ticket(1, { blockedBy: ["AI-2"] }), [blocker])).toContain("blocked");
  });

  it("GivenOnlyDoneBlockers_WhenClassified_ThenItIsNotBlocked", () => {
    const done = ticket(2, { stage: "done" });
    expect(views(ticket(1, { blockedBy: ["AI-2"] }), [done])).not.toContain("blocked");
  });

  it("GivenACancelledBlocker_WhenClassified_ThenItIsStillBlocked", () => {
    const cancelled = ticket(3, { stage: "cancelled" });
    expect(views(ticket(1, { blockedBy: ["t3"] }), [cancelled])).toContain("blocked");
  });

  it("GivenReadyForReview_WhenClassified_ThenItIsInReview", () => {
    expect(views(ticket(1, { stage: "ready_for_review" }))).toEqual(["agents", "in-review"]);
  });

  it.each([{ stage: "done" as const }, { stage: "cancelled" as const }, { archived: true }])(
    "GivenAClosedTicket %o_WhenClassified_ThenItIsInNoView",
    (over) => {
      expect(
        views(ticket(1, { ...over, needsAttention: true, stage: over.stage ?? "ready" })),
      ).toEqual([]);
    },
  );
});

describe("can-pick (AI-986)", () => {
  const idea = { upNextRank: null };
  it("GivenAnUnblockedIdea_WhenClassified_ThenAndyCanPickIt", () => {
    expect(views(ticket(1, idea))).toEqual(["can-pick", "agents"]);
  });

  it("GivenAnIdeaWhoseWorkerIsStillToPick_WhenClassified_ThenAndyCanStillPickIt", () => {
    // Moving to Up next needs no worker; the worker choice stays in Needs you.
    expect(views(ticket(1, { ...idea, summary: { worker: "ask" } }))).toEqual([
      "needs-me",
      "can-pick",
    ]);
  });

  it("GivenAnIdeaInUpNextOrBlockedOrWaitingOnAndy_WhenClassified_ThenItIsNotPickable", () => {
    expect(views(ticket(1))).not.toContain("can-pick");
    const blocker = ticket(2, { stage: "in_progress" });
    expect(views(ticket(1, { ...idea, blockedBy: ["AI-2"] }), [blocker])).not.toContain("can-pick");
    expect(views(ticket(1, { ...idea, needsAttention: true }))).not.toContain("can-pick");
    expect(views(ticket(1, { ...idea, type: "epic" }))).not.toContain("can-pick");
  });
});

describe("new (AI-986)", () => {
  const now = Date.parse("2026-12-20T00:00:00Z");
  const at = (iso: string) => ticket(1, { createdAt: iso });
  it("GivenATicketCreatedThisWeek_WhenClassified_ThenItIsNew", () => {
    const t = at("2026-12-14T00:00:01Z");
    expect(workViews(t, new Map([[t.id, t]]), now)).toContain("new");
  });

  it("GivenAnOlderOrUndatedOrClosedTicket_WhenClassified_ThenItIsNotNew", () => {
    for (const t of [
      at("2026-12-13T00:00:00Z"),
      ticket(1),
      ticket(1, { createdAt: "2026-12-19T00:00:00Z", stage: "done" }),
      ticket(1, { createdAt: "2026-12-19T00:00:00Z", type: "epic" }),
    ])
      expect(workViews(t, new Map([[t.id, t]]), now)).not.toContain("new");
  });
});

describe("refineState (AI-986)", () => {
  it("GivenBacklogTickets_WhenRead_ThenEachSaysWhereRefineIs", () => {
    expect(refineState(ticket(1, { summary: { openQuestions: 1 } }))).toBe("needs-you");
    expect(refineState(ticket(1, { needsAttention: true }))).toBe("needs-you");
    const run = { id: "r", step: "refine", status: "running", startedAt: null, createdAt: "" };
    expect(refineState(ticket(1, { summary: { run } as never }))).toBe("refining");
    expect(refineState(ticket(1, { dorStatus: "met" }))).toBe("refined");
    expect(refineState(ticket(1, { upNextRank: null }))).toBe("not-refined");
  });

  it("GivenATicketPastBacklog_WhenRead_ThenItHasNoRefineState", () => {
    expect(refineState(ticket(1, { stage: "ready", dorStatus: "met" }))).toBeNull();
  });
});

describe("workViewCounts", () => {
  it("GivenABoard_WhenCounted_ThenEachViewCountsItsOpenTickets", () => {
    const tickets = [
      ticket(1, { summary: { openQuestions: 1 } }),
      ticket(2, { summary: { worker: "me" } }),
      ticket(3, { stage: "ready_for_review" }),
      ticket(4, { stage: "done" }),
    ];
    const byId = new Map(tickets.map((t) => [t.id, t]));
    expect(workViewCounts(tickets, byId)).toEqual({
      "needs-me": 1,
      "can-pick": 0,
      new: 0,
      mine: 1,
      agents: 2,
      blocked: 0,
      "in-review": 1,
    });
  });
});

describe("needsYouParts", () => {
  it("GivenATicketWithTwoQuestions_WhenCounted_ThenItIsOneTicket", () => {
    expect(needsYouParts([ticket(1, { summary: { openQuestions: 2 } })])).toEqual({
      tickets: 1,
      stale: 0,
      toPickWorker: 0,
    });
  });

  it("GivenADoneTicketWithAQuestion_WhenCounted_ThenItCountsAndIsStale", () => {
    const done = ticket(1, { stage: "done", summary: { openQuestions: 1 } });
    expect(needsYouParts([done])).toEqual({ tickets: 1, stale: 1, toPickWorker: 0 });
  });

  it("GivenADoneFlaggedTicketWithoutQuestions_WhenCounted_ThenItIsLeftOutLikeTheInbox", () => {
    const done = ticket(1, { stage: "done", needsAttention: true });
    expect(needsYouParts([done])).toEqual({ tickets: 0, stale: 0, toPickWorker: 0 });
  });

  it.each([{ archived: true }, { stage: "cancelled" as const }])(
    "GivenAHiddenTicket %o_WhenCounted_ThenItIsLeftOut",
    (over) => {
      const hidden = ticket(1, { ...over, needsAttention: true, summary: { openQuestions: 1 } });
      expect(needsYouParts([hidden])).toEqual({ tickets: 0, stale: 0, toPickWorker: 0 });
    },
  );

  it("GivenAWorkerToPick_WhenCounted_ThenItIsNamedApartFromTheTickets", () => {
    const parts = needsYouParts([
      ticket(1, { summary: { worker: "ask" } }),
      ticket(2, { summary: { worker: "ask", openQuestions: 1 } }),
      ticket(3, { type: "epic", summary: { worker: "ask" } }),
    ]);
    expect(parts).toEqual({ tickets: 1, stale: 0, toPickWorker: 1 });
  });
});

describe("parseWorkView", () => {
  it.each(WORK_VIEWS)("GivenTheKnownView %s_WhenParsed_ThenItIsKept", (view) => {
    expect(parseWorkView(view)).toBe(view);
  });

  it.each([undefined, "", "everything", 3, ["mine"]])(
    "GivenTheUnknownValue %o_WhenParsed_ThenItIsNull",
    (value) => {
      expect(parseWorkView(value)).toBeNull();
    },
  );
});
