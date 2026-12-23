import type { BoardTicket } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import { dropIsRefused, sameUrgency } from "./board-drag";

const card = (id: string, fields: Partial<BoardTicket>) =>
  ({
    id,
    key: id,
    parentId: null,
    stage: "ready",
    upNextRank: null,
    urgent: false,
    summary: { run: null },
    ...fields,
  }) as unknown as BoardTicket;

const ctx = {
  grouped: false,
  sortedByScore: false,
  all: [],
  allById: new Map(),
  milestoneList: [],
};

describe("drops across the urgent line (AI-1150)", () => {
  it("GivenAnUrgentReadyCard_WhenDroppedOnAReadyCardThatIsNot_ThenTheDropIsRefused", () => {
    const urgent = card("a", { urgent: true });
    const plain = card("b", {});
    expect(dropIsRefused(urgent, plain, ctx)).toBe(true);
    expect(dropIsRefused(plain, urgent, ctx)).toBe(true);
    expect(dropIsRefused(plain, card("c", {}), ctx)).toBe(false);
  });

  it("GivenUpNextCards_WhenOneCrossesTheUrgentLine_ThenTheDropIsRefused", () => {
    const upNext = { stage: "backlog" as const, upNextRank: "0000000001" };
    expect(dropIsRefused(card("a", { ...upNext, urgent: true }), card("b", upNext), ctx)).toBe(
      true,
    );
  });

  it("GivenAnUrgentInReviewCard_WhenDroppedOnAnotherInReviewCard_ThenTheUrgentLineDoesNotApply", () => {
    const inReview = { stage: "ready_for_review" as const };
    expect(dropIsRefused(card("a", { ...inReview, urgent: true }), card("b", inReview), ctx)).toBe(
      false,
    );
  });

  it("GivenALane_WhenKeptToTheDraggedCardsSide_ThenOnlyCardsOfTheSameMarkRemain", () => {
    const lane = [card("a", { urgent: true }), card("b", {}), card("c", {})];
    expect(sameUrgency(lane, card("d", {})).map((t) => t.id)).toEqual(["b", "c"]);
  });
});
