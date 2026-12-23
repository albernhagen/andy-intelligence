import { Ticket } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import { crossesUrgentLine, urgentFirst } from "./urgent";

const t = (key: string, urgent: boolean) => ({ key, urgent });

describe("urgentFirst", () => {
  it("GivenMixedTickets_WhenSorted_ThenUrgentOnesComeFirstAndEachPartKeepsItsOrder", () => {
    const sorted = urgentFirst([t("A", false), t("B", true), t("C", false), t("D", true)]);
    expect(sorted.map((x) => x.key)).toEqual(["B", "D", "A", "C"]);
  });

  it("GivenNoUrgentTicket_WhenSorted_ThenTheOrderIsUnchangedAndTheInputIsNotMutated", () => {
    const input = [t("A", false), t("B", false)];
    const sorted = urgentFirst(input);
    expect(sorted).toEqual(input);
    expect(sorted).not.toBe(input);
  });
});

describe("crossesUrgentLine", () => {
  it("GivenCardsOnEitherSideOfTheLine_WhenDropped_ThenTheDropCrossesIt", () => {
    expect(crossesUrgentLine(t("A", true), t("B", false))).toBe(true);
    expect(crossesUrgentLine(t("A", false), t("B", true))).toBe(true);
    expect(crossesUrgentLine(t("A", true), t("B", true))).toBe(false);
    expect(crossesUrgentLine(t("A", false), t("B", false))).toBe(false);
  });
});

describe("Ticket.urgent", () => {
  it("GivenATicketStoredBeforeTheMark_WhenRead_ThenItIsNotUrgent", () => {
    const stored = {
      id: "t1",
      projectId: "ai",
      key: "AI-1",
      type: null,
      parentId: null,
      title: "Old ticket",
      body: "",
      acceptanceCriteria: [],
      assumptions: [],
      stage: "backlog",
      rank: "0000000001",
      size: null,
      sizeReason: null,
      overrides: {},
      needsAttention: false,
      dorStatus: "not_met",
      blockedBy: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    expect(Ticket.parse(stored).urgent).toBe(false);
  });
});
