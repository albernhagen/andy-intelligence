import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { EPIC_CHAT_SYSTEM } from "./epic-chat";
import { ONE_IN_ONE_OUT_KINDS, ONE_IN_ONE_OUT_RULE } from "./one-in-one-out";
import { REFINE_CHAT_SYSTEM } from "./refine-chat";

const read = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");

describe("one in, one out rule (AI-771)", () => {
  it("GivenTheRule_WhenRead_ThenItNamesEveryKindOfGrowthAndBothWaysOut", () => {
    for (const kind of ONE_IN_ONE_OUT_KINDS) expect(ONE_IN_ONE_OUT_RULE).toContain(kind);
    expect(ONE_IN_ONE_OUT_RULE).toContain("what it replaces");
    expect(ONE_IN_ONE_OUT_RULE).toContain("why nothing can go");
  });

  it.each([
    ["refine chat", REFINE_CHAT_SYSTEM],
    ["epic breakdown chat", EPIC_CHAT_SYSTEM],
  ])("GivenThe%sPrompt_WhenItDraftsTicketFields_ThenItCarriesTheRule", (_name, prompt) => {
    expect(prompt).toContain(ONE_IN_ONE_OUT_RULE);
  });

  it("GivenTheRootAgentRules_WhenAnAgentReadsThem_ThenTheyListEveryKindOfGrowth", () => {
    const text = read("AGENTS.md").replace(/\s+/g, " ");
    expect(text).toContain("One in, one out");
    for (const kind of ONE_IN_ONE_OUT_KINDS) expect(text).toContain(kind.replace(/^an? /, ""));
  });

  it("GivenTheManagedAgentRules_WhenAManagedAgentReadsThem_ThenTheyStateTheRule", () => {
    const text = read("template/AGENTS.md.template").replace(/\s+/g, " ");
    expect(text).toMatch(/One in, one out: .+ names what it replaces, or why nothing can go\./);
  });

  it.each([
    "platform/procedures/refine.md",
    "platform/procedures/plan-epic.md",
    "platform/procedures/adversarial-review.md",
  ])("GivenTheProcedure%s_WhenItRuns_ThenItAppliesTheAgentRulesOneInOneOut", (path) => {
    expect(read(path)).toMatch(
      /One in, one out\*{0,2} \(?`AGENTS\.md`|`AGENTS\.md` One in, one out/,
    );
  });
});
