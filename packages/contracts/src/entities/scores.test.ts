import { z } from "zod";
import { describe, expect, it } from "vitest";
import { Ticket } from "./index";
import { TicketFields } from "../ports";
import { SCORE_REASON_MAX, TicketScores } from "./scores";

const impacts = [
  "productImpact",
  "productImpactReason",
  "architectureImpact",
  "architectureImpactReason",
] as const;

describe("ticket scores (AI-1047)", () => {
  it("GivenADocumentWithoutImpacts_WhenRead_ThenBothImpactsAndReasonsAreNull", () => {
    const scores = z.object(TicketScores).parse({ risk: "low", riskReason: "one file" });
    for (const field of impacts) expect(scores[field]).toBeNull();
    for (const field of impacts) expect(Ticket.shape).toHaveProperty(field);
  });

  it("GivenAnEditWithoutImpacts_WhenParsed_ThenTheyAreNotReset", () => {
    const fields = TicketFields.parse({ title: "t" });
    for (const field of impacts) expect(fields).not.toHaveProperty(field);
  });

  it("GivenAnEditWithImpacts_WhenParsed_ThenTheyAreKept", () => {
    expect(
      TicketFields.parse({ productImpact: "high", architectureImpactReason: "new store" }),
    ).toMatchObject({ productImpact: "high", architectureImpactReason: "new store" });
  });

  it.each([
    ["an unknown impact", { productImpact: "huge" }],
    ["a reason too long", { architectureImpactReason: "x".repeat(SCORE_REASON_MAX + 1) }],
  ])("GivenAnEditWith%s_WhenParsed_ThenItIsRejected", (_, value) => {
    expect(TicketFields.safeParse(value).success).toBe(false);
  });
});
