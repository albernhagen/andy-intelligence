import type { Ticket } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import { IDEAS_ZONE, UP_NEXT_ZONE, openingStage, planUpNextDrop, splitBacklog } from "./board";

const ticket = (id: string, upNextRank: string | null, stage: Ticket["stage"] = "backlog") =>
  ({ id, stage, rank: "0000000001", upNextRank }) as Ticket;
const a = ticket("a", "0000000001");
const b = ticket("b", "0000000002");
const idea = ticket("i", null);
const backlog = [idea, b, a];

describe("Backlog parts", () => {
  it("GivenABacklog_WhenSplit_ThenUpNextIsInItsOrderAndIdeasFollow", () => {
    expect(splitBacklog(backlog).upNext.map((t) => t.id)).toEqual(["a", "b"]);
    expect(splitBacklog(backlog).ideas.map((t) => t.id)).toEqual(["i"]);
  });

  it("GivenAnUrgentUpNextTicket_WhenSplit_ThenItComesFirstAndRanksAreKept", () => {
    const c = { ...ticket("c", "0000000003"), urgent: true };
    const { upNext } = splitBacklog([...backlog, c]);
    expect(upNext.map((t) => t.id)).toEqual(["c", "a", "b"]);
    expect(c.upNextRank).toBe("0000000003");
  });

  it("GivenAnIdea_WhenDroppedOnTheUpNextHeader_ThenItJoinsTheEnd", () => {
    expect(planUpNextDrop(backlog, idea, UP_NEXT_ZONE)!.rank! > b.upNextRank!).toBe(true);
  });

  it("GivenAnIdea_WhenDroppedOnAnUpNextCard_ThenItGoesAboveIt", () => {
    const plan = planUpNextDrop(backlog, idea, "b");
    expect(plan?.upNext).toBe(true);
    expect(plan!.rank! > a.upNextRank! && plan!.rank! < b.upNextRank!).toBe(true);
  });

  it("GivenAnUpNextCard_WhenDroppedOnTheHeader_ThenItGoesToTheTop", () => {
    expect(planUpNextDrop(backlog, b, UP_NEXT_ZONE)!.rank! < a.upNextRank!).toBe(true);
  });

  it("GivenAnUpNextCard_WhenDroppedOnIdeas_ThenItLeavesUpNext", () => {
    expect(planUpNextDrop(backlog, a, IDEAS_ZONE)).toEqual({ upNext: false, rank: null });
    expect(planUpNextDrop(backlog, a, "i")).toEqual({ upNext: false, rank: null });
  });

  it("GivenAnIdea_WhenDroppedAmongIdeas_ThenUpNextIsNotInvolved", () => {
    expect(planUpNextDrop(backlog, idea, IDEAS_ZONE)).toBeNull();
  });

  it("GivenACardFromALaterStage_WhenDroppedOnTheUpNextHeader_ThenItLandsInIdeas", () => {
    const back = ticket("w", null, "in_progress");
    expect(planUpNextDrop(backlog, back, UP_NEXT_ZONE)).toEqual({ upNext: false, rank: null });
  });

  it("GivenACardFromALaterStage_WhenDroppedOnAnUpNextCard_ThenItLandsInIdeas", () => {
    const back = ticket("w", null, "ready");
    expect(planUpNextDrop(backlog, back, "b")).toEqual({ upNext: false, rank: null });
  });

  it("GivenACardFromALaterStage_WhenDroppedOnIdeas_ThenUpNextIsNotInvolved", () => {
    const back = ticket("w", null, "in_progress");
    expect(planUpNextDrop(backlog, back, IDEAS_ZONE)).toBeNull();
    expect(planUpNextDrop(backlog, back, "i")).toBeNull();
  });

  it("GivenACardOnItself_WhenDropped_ThenNothing", () => {
    expect(planUpNextDrop(backlog, a, "a")).toBeNull();
  });
});

describe("Phone board's opening stage", () => {
  const columns = ["ideas", "up_next", "working", "done"] as const;
  type Card = { column: (typeof columns)[number] | "cancelled"; needs: boolean };
  const t = (column: Card["column"], needs: boolean): Card => ({ column, needs });
  const open = (tickets: Card[]) =>
    openingStage(
      columns,
      tickets,
      (x) => x.column,
      (x) => x.needs,
    );

  it("GivenTicketsThatNeedYouInTwoColumns_WhenOpened_ThenTheFirstInBoardOrderShows", () => {
    expect(open([t("working", true), t("up_next", true), t("ideas", false)])).toBe("up_next");
  });

  it("GivenNothingNeedsYou_WhenOpened_ThenWorkingShows", () => {
    expect(open([t("ideas", false)])).toBe("working");
  });

  it("GivenANeedsYouTicketInAHiddenColumn_WhenOpened_ThenItIsSkipped", () => {
    expect(open([t("cancelled", true)])).toBe("working");
  });
});
