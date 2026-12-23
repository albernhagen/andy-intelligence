import { describe, expect, it } from "vitest";
import type { Question, Ticket } from "@andy/contracts";
import { countIn, groupCountIn, inboxCards, waitingCounts } from "./inbox-order";
import { inboxDecisionRows } from "./needs-you-decision-rows";
import { rolloutOf } from "./needs-you-rollouts";

const SETTINGS = "Platform GitHub settings not applied";
const MANUAL = "Manual update: Pin pnpm 10";

const ticket = (id: string, projectId: string, title: string, rank = "a") =>
  ({
    id,
    projectId,
    key: `${projectId.toUpperCase()}-${id.replace(/\D/g, "") || "1"}`,
    title,
    stage: "ready",
    rank,
    needsAttention: true,
    archived: false,
  }) as Ticket;
const question = (id: string, t: Ticket) =>
  ({
    id,
    ticketId: t.id,
    projectId: t.projectId,
    text: "Which version?",
    urgency: "normal",
    createdAt: "2026-12-01T00:00:00Z",
  }) as Question;

// Three projects failed the same update PR's settings; two have the same manual update open.
const ops = ticket("ops1", "ops", SETTINGS, "a");
const medi = ticket("medi1", "medi", SETTINGS, "b");
const web = ticket("web1", "web", SETTINGS, "c");
const opsManual = ticket("ops2", "ops", MANUAL, "d");
const mediManual = ticket("medi2", "medi", MANUAL, "e");
const other = ticket("ops3", "ops", "Fix the login page", "f");
const data = {
  questions: [question("q1", mediManual)],
  tickets: [ops, medi, web, opsManual, mediManual, other],
};

describe("platform rollout rows (AI-1058)", () => {
  it("GivenUpdateAndManualUpdateTickets_WhenRolloutOf_ThenEachNamesItsRollout", () => {
    expect(rolloutOf(ops)?.kind).toBe("version");
    expect(rolloutOf(opsManual)).toEqual({
      kind: "manual_update",
      key: `manual_update:${MANUAL}`,
      title: MANUAL,
    });
    expect(rolloutOf(other)).toBeNull();
    expect(rolloutOf({ title: "Manual update: " })).toBeNull();
  });

  it("GivenOneRolloutFailingInThreeProjects_WhenListed_ThenTheInboxShowsOneRowNamingEachProject", () => {
    const { active } = inboxCards(data);
    const rows = active.filter((c) => c.ticket?.title === SETTINGS);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.ticketId).toBe("ops1");
    expect(rows[0]?.rollout?.projects.map((p) => [p.projectId, p.ticketKey])).toEqual([
      ["ops", "OPS-1"],
      ["medi", "MEDI-1"],
      ["web", "WEB-1"],
    ]);
    expect(rows[0]?.rollout?.projects.every((p) => p.cause.length > 0)).toBe(true);
  });

  it("GivenAManualUpdateWithAQuestionInOneProject_WhenListed_ThenThatTicketKeepsItsOwnCard", () => {
    const { active } = inboxCards(data);
    // Medi's question stays answerable on its own card; Ops's ticket alone doesn't fold.
    const mediCard = active.find((c) => c.ticketId === "medi2");
    expect(mediCard?.rollout).toBeUndefined();
    expect(mediCard?.questions.map((q) => q.id)).toEqual(["q1"]);
    expect(active.some((c) => c.rollout?.kind === "manual_update")).toBe(false);
  });

  it("GivenAManualUpdateWithNoQuestions_WhenListed_ThenItFoldsIntoOneRow", () => {
    const { active } = inboxCards({ questions: [], tickets: [opsManual, mediManual] });
    expect(active).toHaveLength(1);
    expect(active[0]?.rollout?.projects.map((p) => p.projectId)).toEqual(["ops", "medi"]);
  });

  it("GivenTwoTicketsOfOneRolloutInOneProject_WhenListed_ThenTheRowCountsProjectsOnce", () => {
    const opsAgain = ticket("ops9", "ops", SETTINGS, "g");
    const { active } = inboxCards({ questions: [], tickets: [ops, medi, opsAgain] });
    const row = active.find((c) => c.rollout);
    expect(row?.rollout?.projects.map((p) => p.projectId)).toEqual(["ops", "medi"]);
    // The project's second ticket stays its own row, so nothing is hidden.
    expect(active.map((c) => c.ticketId)).toEqual(["ops1", "ops9"]);
  });

  it("GivenOtherTickets_WhenListed_ThenTheyKeepARowEach", () => {
    const { active } = inboxCards(data);
    expect(active.map((c) => c.ticketId).sort()).toEqual(["medi2", "ops1", "ops2", "ops3"]);
  });

  it("GivenFoldOff_WhenListed_ThenEveryTicketKeepsItsCard", () => {
    expect(inboxCards(data, undefined, { fold: false }).active).toHaveLength(6);
  });

  it("GivenOneProjectsScope_WhenListed_ThenItsOwnTicketIsAPlainCard", () => {
    const { active } = inboxCards(data, "medi");
    expect(active.map((c) => c.ticketId).sort()).toEqual(["medi1", "medi2"]);
    expect(active.every((c) => c.rollout === undefined)).toBe(true);
  });

  it("GivenARolloutRow_WhenCounted_ThenOnceInTheTotalAndOnceInEachProject", () => {
    const counts = waitingCounts(data);
    expect(counts.total).toBe(4);
    expect(countIn(counts, "ops")).toBe(3);
    expect(countIn(counts, "medi")).toBe(2);
    expect(countIn(counts, "web")).toBe(1);
    const groups = [
      "critical",
      "merge",
      "decide",
      "act",
      "security",
      "failed",
      "platform",
    ] as const;
    expect(groups.reduce((n, g) => n + groupCountIn(counts, g), 0)).toBe(4);
    // Each project's part sits under its own card's group: Medi's manual update asks a question.
    expect(groupCountIn(counts, "decide", "medi")).toBe(1);
    expect(groupCountIn(counts, "act", "medi")).toBe(1);
    expect(groupCountIn(counts, "decide", "ops")).toBe(0);
    expect(groupCountIn(counts, "act", "ops")).toBe(3);
  });

  it("GivenARolloutRow_WhenDecisionRowsAreBuilt_ThenItIsOneRowNeedingJudgement", () => {
    const rows = inboxDecisionRows({
      inbox: data,
      breakdowns: [],
      merges: [],
      blockers: [],
      alertGroups: [],
      alertProblems: [],
      reviews: [],
    });
    const settings = rows.filter((r) => r.title === SETTINGS);
    expect(settings).toHaveLength(1);
    expect(settings[0]?.cluster).toBeNull();
  });
});
