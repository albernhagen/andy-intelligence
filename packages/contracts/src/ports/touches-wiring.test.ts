import { describe, expect, it } from "vitest";
import { RefineChatProposal, RefineChild, RefineOutput, Ticket } from "../entities";
import { NewTicket, TicketFields } from "./work-tracker";

/** AI-1131: the touches guards are wired into every schema that writes a ticket's touches. */
describe("touches guards on the ticket schemas (AI-1131)", () => {
  it("GivenProseTouches_WhenANewTicketIsParsed_ThenItIsRefusedAndANoteIsStripped", () => {
    expect(NewTicket.safeParse({ title: "T", touches: ["the weekly review"] }).success).toBe(false);
    expect(NewTicket.parse({ title: "T", touches: ["apps/api/** (hooks)"] }).touches).toEqual([
      "apps/api/**",
    ]);
  });

  it("GivenProseOrATraversalTouches_WhenAnEditIsParsed_ThenItIsRefused", () => {
    expect(TicketFields.safeParse({ touches: ["the weekly review"] }).success).toBe(false);
    expect(TicketFields.safeParse({ touches: ["docs/security/.."] }).success).toBe(false);
    expect(TicketFields.parse({ touches: ["apps/web/**"] }).touches).toEqual(["apps/web/**"]);
  });

  it("GivenProseTouches_WhenModelOutputIsParsed_ThenItIsDroppedAndThePathsKept", () => {
    for (const schema of [RefineOutput, RefineChild, RefineChatProposal]) {
      const touches = schema.shape.touches;
      expect(touches.parse(["apps/api/** (hooks)", "the weekly review", "a/../b"])).toEqual([
        "apps/api/**",
      ]);
    }
  });

  it("GivenAStoredTicketWithProseTouches_WhenRead_ThenItStillParses", () => {
    expect(Ticket.shape.touches.parse(["the weekly review"])).toEqual(["the weekly review"]);
  });
});
