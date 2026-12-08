import { PLAN_LIMITS } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import { EPIC_CHAT_SYSTEM } from "./epic-chat";
import { EPIC_TITLE_MAX, EPIC_TITLE_RULE } from "./epic-title";
import { IDEATE_CHAT_SYSTEM } from "./ideate-chat";
import { MILESTONE_INTERVIEW_SYSTEM } from "./milestone-interview";
import { PLAN_CHAT_SYSTEM } from "./plan-chat";

describe("epic title rule (AI-641)", () => {
  it.each([
    ["milestone interview", MILESTONE_INTERVIEW_SYSTEM],
    ["ideate chat", IDEATE_CHAT_SYSTEM],
    ["plan chat", PLAN_CHAT_SYSTEM],
    ["epic breakdown chat", EPIC_CHAT_SYSTEM],
  ])("GivenThe%sPrompt_WhenItNamesAnEpic_ThenItCarriesTheOneTitleRule", (_name, prompt) => {
    expect(prompt).toContain(EPIC_TITLE_RULE);
  });

  it("GivenAPlannedMilestone_WhenItsTitleBecomesItsEpics_ThenTheSchemaCapIsTheRulesCap", () => {
    expect(PLAN_LIMITS.title).toBe(EPIC_TITLE_MAX);
  });
});
