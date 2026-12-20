import { describe, expect, it } from "vitest";
import { EPIC_CHAT_SYSTEM } from "./epic-chat";
import { EPIC_TITLE_RULE } from "./epic-title";
import { PLAN_CHANGE_SYSTEM } from "./plan-change-chat";

describe("epic title rule (AI-641)", () => {
  it.each([
    ["plan change", PLAN_CHANGE_SYSTEM],
    ["epic breakdown chat", EPIC_CHAT_SYSTEM],
  ])("GivenThe%sPrompt_WhenItNamesAnEpic_ThenItCarriesTheOneTitleRule", (_name, prompt) => {
    expect(prompt).toContain(EPIC_TITLE_RULE);
  });
});
