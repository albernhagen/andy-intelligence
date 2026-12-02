import { describe, expect, it } from "vitest";
import { splitTicketKeys } from "./TicketKey";

/** Ticket keys in free text (AI-475): only keys of known projects become links. */
describe("splitTicketKeys", () => {
  const keys = new Set(["AI", "OPS"]);

  it("GivenKeysOfKnownProjects_WhenSplit_ThenEachIsItsOwnPart", () => {
    expect(splitTicketKeys("See AI-423, then OPS-7.", keys)).toEqual([
      "See ",
      { ticketKey: "AI-423" },
      ", then ",
      { ticketKey: "OPS-7" },
      ".",
    ]);
  });

  it("GivenLookAlikes_WhenSplit_ThenTheyStayText", () => {
    expect(splitTicketKeys("UTF-8 and SHA-256 and XAI-1 and AI-x", keys)).toEqual([
      "UTF-8 and SHA-256 and XAI-1 and AI-x",
    ]);
  });

  it("GivenNoKnownProjects_WhenSplit_ThenNothingLinks", () => {
    expect(splitTicketKeys("AI-1", new Set())).toEqual(["AI-1"]);
  });
});
