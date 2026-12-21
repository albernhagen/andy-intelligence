import { describe, expect, it } from "vitest";
import { blockerCycleMembers, epicBuildsInFlight, epicLimit } from "./epic-schedule";

const t = (id: string, blockedBy: string[] = [], parentId: string | null = null) => ({
  id,
  key: `AI-${id}`,
  blockedBy,
  parentId,
});

describe("epicLimit (AI-848)", () => {
  it("GivenTheEpicLimitBelowTheDial_WhenRead_ThenTheEpicLimit", () => {
    expect(epicLimit({ epicRunsAtOnce: 2, runsAtOnce: 4 })).toBe(2);
  });

  it("GivenTheDialBelowTheEpicLimit_WhenRead_ThenTheDial", () => {
    expect(epicLimit({ epicRunsAtOnce: 3, runsAtOnce: 2 })).toBe(2);
  });
});

describe("epicBuildsInFlight (AI-848)", () => {
  it("GivenRunsOfTwoEpicsAndOneWithout_WhenCounted_ThenEachEpicHasItsOwn", () => {
    const tickets = [t("1", [], "e1"), t("2", [], "e1"), t("3", [], "e2"), t("4")];
    const runs = [{ ticketId: "1" }, { ticketId: "2" }, { ticketId: "3" }, { ticketId: "4" }];
    expect(epicBuildsInFlight(runs, tickets)).toEqual(
      new Map([
        ["e1", 2],
        ["e2", 1],
      ]),
    );
  });

  it("GivenARunWithNoTicketOrAnUnknownOne_WhenCounted_ThenItCountsForNone", () => {
    expect(epicBuildsInFlight([{ ticketId: null }, { ticketId: "9" }], [t("1", [], "e1")])).toEqual(
      new Map(),
    );
  });
});

describe("blockerCycleMembers (AI-848)", () => {
  it("GivenAChainWithNoCycle_WhenChecked_ThenNone", () => {
    expect(blockerCycleMembers([t("1"), t("2", ["AI-1"]), t("3", ["AI-2"])])).toEqual(new Set());
  });

  it("GivenThreeTicketsInACycleAndOneBehindIt_WhenChecked_ThenOnlyTheThreeAreMembers", () => {
    const tickets = [t("1", ["AI-3"]), t("2", ["AI-1"]), t("3", ["AI-2"]), t("4", ["AI-1"])];
    expect(blockerCycleMembers(tickets)).toEqual(new Set(["1", "2", "3"]));
  });

  it("GivenATicketBlockedByItselfById_WhenChecked_ThenItIsAMember", () => {
    expect(blockerCycleMembers([t("1", ["1"])])).toEqual(new Set(["1"]));
  });

  it("GivenABlockerOutsideTheTickets_WhenChecked_ThenItIsIgnored", () => {
    expect(blockerCycleMembers([t("1", ["AI-9"]), t("2", ["OPS-1"])])).toEqual(new Set());
  });
});
