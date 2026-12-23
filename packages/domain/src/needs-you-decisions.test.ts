import { describe, expect, it } from "vitest";
import type { Ticket } from "@andy/contracts";
import { DECISIONS_SHOWN, needsYouDecisions, type DecisionRow } from "./needs-you-decisions";
import { WAITING_BEHIND_MAX, waitingBehind } from "./needs-you-decisions-behind";

const row = (id: string, over: Partial<DecisionRow> = {}): DecisionRow => ({
  id,
  projectId: "ai",
  ticketId: id,
  label: id.toUpperCase(),
  title: `Title ${id}`,
  cluster: null,
  halting: false,
  since: "2026-12-10T00:00:00.000Z",
  group: "act",
  ...over,
});

const ticket = (id: string, blockedBy: string[], over: Partial<Ticket> = {}) =>
  ({ id, projectId: "ai", blockedBy, stage: "backlog", archived: false, ...over }) as Ticket;
/** Flagged tickets: `blockedBy` names a ticket by its key, here its id in capitals. */
const flagged = (...ids: string[]) => ids.map((id) => ({ id, key: id.toUpperCase() }));

// AI-1051: the inbox opens with ranked decisions, not count lines.
describe("needsYouDecisions", () => {
  it("GivenRoutineRowsAcrossProjects_WhenBuilt_ThenOneDecisionPerClusterWithItsRows", () => {
    const { shown, more } = needsYouDecisions([
      row("a", { cluster: "not_ready", projectId: "ai", group: "decide" }),
      row("b", { cluster: "not_ready", projectId: "ops", group: "decide" }),
      row("c"),
    ]);
    expect(more).toBe(0);
    const routine = shown.find((d) => d.id === "not_ready")!;
    expect(routine).toMatchObject({
      kind: "routine",
      text: "2 tickets not ready to build",
      doAll: "not_ready",
      count: 2,
      projects: 2,
      group: "decide",
    });
    expect(routine.rows.map((r) => r.id)).toEqual(["a", "b"]);
    // A row needing judgement stays a decision of its own, with no Apply recommended.
    expect(shown.find((d) => d.id === "row:c")).toMatchObject({
      kind: "judgement",
      text: "Title c",
      label: "C",
      doAll: null,
      count: 1,
    });
  });

  // AI-1053: open questions with a recommended option are one decision with Apply recommended.
  it("GivenQuestionsWithARecommendedAnswer_WhenBuilt_ThenOneQuestionsDecisionCountsThem", () => {
    const { shown } = needsYouDecisions([
      row("a", { group: "decide", recommended: 2, allRecommended: true }),
      row("b", { group: "decide", projectId: "ops", recommended: 1, allRecommended: false }),
      row("c", { group: "decide" }),
    ]);
    const questions = shown.find((d) => d.id === "questions")!;
    expect(questions).toMatchObject({
      kind: "routine",
      doAll: "questions",
      text: "3 questions with a recommended answer",
      count: 3,
      projects: 2,
      group: "decide",
    });
    expect(questions.rows.map((r) => r.id)).toEqual(["a", "b"]);
    // Every question of `a` is in it, so `a` is no decision of its own; `b` keeps one for the rest.
    expect(shown.map((d) => d.id).sort()).toEqual(["questions", "row:b", "row:c"]);
  });

  it("GivenNoRecommendedQuestion_WhenBuilt_ThenNoQuestionsDecision", () => {
    const { shown } = needsYouDecisions([row("a", { recommended: 0 }), row("b")]);
    expect(shown.find((d) => d.id === "questions")).toBeUndefined();
  });

  it("GivenTicketsWaitingBehind_WhenRanked_ThenMostUnblockedFirstThenOldestFlag", () => {
    const behind = waitingBehind(
      [
        ticket("x1", ["NEW"]),
        ticket("x2", ["NEW"], { projectId: "ops" }),
        ticket("y1", ["MID"]),
        ticket("done", ["OLD"], { stage: "done" }),
      ],
      flagged("old", "mid", "new"),
    );
    const { shown } = needsYouDecisions(
      [
        row("old", { since: "2026-12-01T00:00:00.000Z" }),
        row("mid", { since: "2026-12-12T00:00:00.000Z" }),
        row("tie", { since: "2026-12-05T00:00:00.000Z" }),
        row("new", { since: "2026-12-20T00:00:00.000Z" }),
        row("unknown", { since: null }),
      ],
      behind,
    );
    expect(shown.map((d) => d.id)).toEqual([
      "row:new",
      "row:mid",
      "row:old",
      "row:tie",
      "row:unknown",
    ]);
    expect(shown[0]).toMatchObject({ unblocks: 2, unblocksProjects: 2 });
    // A Done ticket waits on nothing.
    expect(shown.find((d) => d.id === "row:old")?.unblocks).toBe(0);
  });

  it("GivenATicketHeldByTwoRowsOfOneDecision_WhenCounted_ThenOnceAndNeverItsOwnRows", () => {
    const behind = waitingBehind([ticket("w", ["A", "B"]), ticket("b", ["A"])], flagged("a", "b"));
    const { shown } = needsYouDecisions(
      [row("a", { cluster: "to_done" }), row("b", { cluster: "to_done" })],
      behind,
    );
    expect(shown[0]).toMatchObject({ unblocks: 1, unblocksProjects: 1 });
  });

  it("GivenMoreThanTen_WhenShown_ThenTenAndTheRestCounted", () => {
    const rows = Array.from({ length: 13 }, (_, i) => row(`r${i}`));
    const { shown, more } = needsYouDecisions(rows);
    expect(shown).toHaveLength(DECISIONS_SHOWN);
    expect(more).toBe(3);
  });

  it("GivenABlockerThatStopsAllWorkRankedPastTen_WhenShown_ThenItShowsAnyway", () => {
    const rows = [
      ...Array.from({ length: 12 }, (_, i) => row(`r${i}`)),
      row("halt", { halting: true, since: null, group: "critical" }),
    ];
    const { shown, more } = needsYouDecisions(rows);
    expect(shown).toHaveLength(DECISIONS_SHOWN + 1);
    expect(shown.at(-1)).toMatchObject({ id: "row:halt", halting: true });
    expect(more).toBe(2);
  });

  it("GivenAClusterTheListDoesNotShowRowByRow_WhenCounted_ThenACountOnlyDecision", () => {
    const { shown } = needsYouDecisions(
      [row("a", { cluster: "not_ready" })],
      {},
      {
        config_proposals: 3,
        not_ready: 9,
      },
    );
    expect(shown.find((d) => d.id === "config_proposals")).toMatchObject({
      text: "3 config proposals",
      doAll: "config_proposals",
      rows: [],
      count: 3,
    });
    // A cluster with listed rows is built from them, not from its count.
    expect(shown.find((d) => d.id === "not_ready")?.count).toBe(1);
  });

  it("GivenNoRows_WhenBuilt_ThenNothing", () => {
    expect(needsYouDecisions([])).toEqual({ shown: [], more: 0 });
  });
});

describe("waitingBehind", () => {
  it("GivenManyTicketsBehindOne_WhenRead_ThenCapped", () => {
    const many = Array.from({ length: WAITING_BEHIND_MAX + 5 }, (_, i) => ticket(`t${i}`, ["F"]));
    expect(waitingBehind(many, flagged("f")).f).toHaveLength(WAITING_BEHIND_MAX);
  });

  it("GivenABlockerNotFlagged_WhenRead_ThenAbsent", () => {
    expect(waitingBehind([ticket("t", ["OTHER"])], flagged("f"))).toEqual({});
  });
});
