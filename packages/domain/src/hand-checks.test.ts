import { describe, expect, it } from "vitest";
import type { NeedsYouCause, Question, Ticket } from "@andy/contracts";
import { CHECK_LINE, isHandCheck } from "./hand-checks";
import { countIn, groupCountIn, inboxCards, waitingCounts, type NeedsYou } from "./inbox-order";
import { handOffTicket } from "./runs/hand-offs";

const AT = "2026-12-31T00:00:00.000Z";
const step = (n: number, over: Partial<Ticket> = {}) =>
  ({
    id: `t${n}`,
    projectId: "ai",
    key: `AI-${n}`,
    title: `Step ${n}`,
    body: `**Step:** Step ${n}\n\n${CHECK_LINE}`,
    stage: "ready",
    rank: String(n),
    archived: false,
    blockedBy: [],
    needsAttention: true,
    needsYouReason: { kind: "system", cause: "todo", note: `Try ${n}`, at: AT },
    ...over,
  }) as unknown as Ticket;
const inbox = (tickets: Ticket[], over: Partial<NeedsYou> = {}): NeedsYou => ({
  questions: [],
  tickets,
  ...over,
});
/** Each row's first ticket, with the keys it lists when it is a hand checks row. */
const rows = (data: NeedsYou, projectId?: string) =>
  inboxCards(data, projectId).active.map((c) => [
    c.ticket?.key,
    c.handChecks?.tickets.map((t) => t.key) ?? null,
  ]);

describe("hand checks in one inbox row (AI-1511)", () => {
  it("GivenThreeHandChecksInAProject_WhenListed_ThenOneRowHoldsEachTicket", () => {
    const { active } = inboxCards(inbox([step(1), step(2), step(3)]));
    expect(active).toHaveLength(1);
    expect(active[0]?.handChecks?.title).toBe("3 things to try");
    expect(active[0]?.handChecks?.tickets.map((t) => t.key)).toEqual(["AI-1", "AI-2", "AI-3"]);
  });

  it("GivenHandChecksInTwoProjects_WhenListed_ThenEachProjectHasItsOwnRow", () => {
    const ops = (n: number) => step(n, { projectId: "ops", key: `OPS-${n}` });
    const data = inbox([step(1), step(2), ops(3), ops(4)]);
    expect(rows(data)).toEqual([
      ["AI-1", ["AI-1", "AI-2"]],
      ["OPS-3", ["OPS-3", "OPS-4"]],
    ]);
    expect(rows(data, "ops")).toEqual([["OPS-3", ["OPS-3", "OPS-4"]]]);
  });

  it("GivenOneHandCheck_WhenListed_ThenItStaysAPlainRow", () => {
    expect(rows(inbox([step(1)]))).toEqual([["AI-1", null]]);
  });

  it("GivenAHandCheckThatBlocksATicket_WhenListed_ThenItIsItsOwnRow", () => {
    const data = inbox([step(1), step(2), step(3)], {
      waitingBehind: { t2: [{ ticketId: "w", projectId: "ops" }] },
    });
    expect(rows(data)).toEqual([
      ["AI-1", ["AI-1", "AI-3"]],
      ["AI-2", null],
    ]);
    expect(waitingCounts(data).total).toBe(2);
  });

  it("GivenAStepADeployNeeds_WhenListed_ThenItIsItsOwnRow", () => {
    // The build didn't mark it a check: a secret, a grant, or a step filed before AI-1511.
    const secret = step(2, { body: "**Step:** Set the API key" });
    expect(rows(inbox([step(1), secret, step(3)]))).toEqual([
      ["AI-1", ["AI-1", "AI-3"]],
      ["AI-2", null],
    ]);
  });

  it("GivenAHandCheckWithAQuestionOrAnotherFlag_WhenListed_ThenItIsItsOwnRow", () => {
    const failed = step(3, {
      needsYouReason: { kind: "system", cause: "build_cap", note: "", at: AT },
    });
    const question = {
      id: "q",
      ticketId: "t2",
      projectId: "ai",
      urgency: "normal",
      createdAt: AT,
    } as Question;
    const data = inbox([step(1), step(2), failed, step(4)], { questions: [question] });
    expect(rows(data)).toEqual([
      ["AI-2", null],
      ["AI-1", ["AI-1", "AI-4"]],
      ["AI-3", null],
    ]);
  });

  it("GivenFoldOff_WhenListed_ThenEveryStepKeepsItsCard", () => {
    const data = inbox([step(1), step(2)]);
    expect(inboxCards(data, undefined, { fold: false }).active).toHaveLength(2);
  });

  it("GivenAHandChecksRow_WhenCounted_ThenOnceInTheTotalItsProjectAndItsGroup", () => {
    const counts = waitingCounts(inbox([step(1), step(2), step(3)]));
    expect(counts.total).toBe(1);
    expect(counts.tickets).toBe(1);
    expect(countIn(counts, "ai")).toBe(1);
    expect(groupCountIn(counts, "act")).toBe(1);
    expect(groupCountIn(counts, "act", "ai")).toBe(1);
  });
});

describe("isHandCheck", () => {
  const source = { projectId: "ai", key: "AI-9", parentId: null };
  const filed = (handOff: { check?: true; onlyAndy?: boolean }) =>
    handOffTicket(
      source,
      "run-1",
      { step: "Open it on an iPhone", onlyAndy: true, why: "", ...handOff },
      new Date(AT),
    ) as unknown as Ticket;

  it("GivenTheTicketABuildsStepFiles_WhenRead_ThenOnlyAMarkedAndyStepIsAHandCheck", () => {
    expect(isHandCheck(filed({ check: true }))).toBe(true);
    expect(isHandCheck(filed({}))).toBe(false);
    expect(isHandCheck(filed({ check: true, onlyAndy: false }))).toBe(false);
  });

  it.each<NeedsYouCause>(["verifying_stuck", "questions"])(
    "GivenTheLineUnderAnotherCause_WhenRead_ThenItIsNot (%s)",
    (cause) => {
      const reason = { kind: "system" as const, cause, note: "", at: AT };
      expect(isHandCheck(step(1, { needsYouReason: reason }))).toBe(false);
    },
  );

  it("GivenAClearedFlagOrNoTicket_WhenRead_ThenItIsNot", () => {
    expect(isHandCheck(step(1, { needsAttention: false }))).toBe(false);
    expect(isHandCheck(undefined)).toBe(false);
  });
});
