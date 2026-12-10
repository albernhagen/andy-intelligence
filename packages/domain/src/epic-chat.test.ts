import { BREAKDOWN_LIMITS, EPIC_CHAT_LIMITS } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import {
  EPIC_CHAT_SYSTEM,
  PROPOSE_TICKETS_TOOL,
  epicChatMessages,
  epicChatProposal,
} from "./epic-chat";

/** AI-527: the direct epic draft's prompt, message and check. */

const ticket = {
  title: "Log a run",
  type: "feature",
  size: "S",
  sizeReason: "One form.",
  body: "A form.",
  acceptanceCriteria: ["When Andy saves a run, the system shall list it."],
  touches: [],
  blockedBy: [],
};

describe("epic chat", () => {
  it("GivenTheTool_ThenTheSystemNamesItAndItsSchemaIsAnObject", () => {
    expect(EPIC_CHAT_SYSTEM).toContain(PROPOSE_TICKETS_TOOL.name);
    expect(PROPOSE_TICKETS_TOOL.inputSchema).toMatchObject({ type: "object" });
    // AI-636: the draft leads with what, why and how.
    expect(PROPOSE_TICKETS_TOOL.inputSchema).toMatchObject({
      properties: { overview: { required: ["what", "why", "how"] } },
    });
    expect(EPIC_CHAT_SYSTEM).toContain("- overview: the epic at a glance");
    // AI-638: further epics go in split, which Andy keeps or drops on approval.
    expect(PROPOSE_TICKETS_TOOL.inputSchema).toMatchObject({
      properties: { split: { maxItems: BREAKDOWN_LIMITS.split } },
    });
    expect(EPIC_CHAT_SYSTEM).toContain("name each further epic in split");
    expect(EPIC_CHAT_SYSTEM).not.toContain("**Split**");
  });

  it("GivenALongBriefWithTags_WhenSent_ThenItIsCutEscapedAndMarked", () => {
    const brief = `<b>${"x".repeat(EPIC_CHAT_LIMITS.brief)}`;
    const [message] = epicChatMessages('{"epic":1}', brief);
    expect(message!.content).toContain('<brief cut="true">');
    expect(message!.content).toContain("\\u003cb>");
    expect(message!.content).toContain('<epic-data>\n{"epic":1}\n</epic-data>');
  });

  it("GivenNoBrief_WhenSent_ThenItSaysSo", () => {
    const [message] = epicChatMessages("{}", null);
    expect(message!.content).toContain("<brief>none on the default branch</brief>");
  });

  it("GivenToolInput_WhenChecked_ThenAValidDraftPassesAndABadOneNamesItsIssues", () => {
    const ok = epicChatProposal({ summary: "s", tickets: [ticket] });
    expect("proposal" in ok && ok.proposal.questions).toEqual([]);
    const bad = epicChatProposal({ summary: "s", tickets: [{ ...ticket, blockedBy: [0] }] });
    expect("problem" in bad && bad.problem).toContain("failed its check");
    expect(epicChatProposal(null)).toEqual({ problem: "Claude replied without a draft" });
  });
});
