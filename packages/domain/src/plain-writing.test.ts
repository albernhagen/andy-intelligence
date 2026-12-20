import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { BRIEF_CHAT_SYSTEM } from "./brief-chat";
import { EPIC_CHAT_SYSTEM } from "./epic-chat";
import { IDEATE_CHAT_SYSTEM } from "./ideate-chat";
import { MILESTONE_INTERVIEW_SYSTEM } from "./milestone-interview";
import { BIG_PICTURE_RULE, PLAIN_WRITING_BANNED, PLAIN_WRITING_RULE } from "./plain-writing";
import { SORT_NEW_WORK_SYSTEM } from "./new-work-sort";
import { PLAN_CHANGE_SYSTEM } from "./plan-change-chat";
import { PLAN_CHAT_SYSTEM } from "./plan-chat";
import { REFINE_CHAT_SYSTEM } from "./refine-chat";
import { REVIEW_SUMMARY_SYSTEM } from "./system-review-summary";

const read = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");

describe("plain writing (AI-686)", () => {
  it("GivenEveryChatSystemPrompt_WhenBuilt_ThenItCarriesThePlainWritingRule", () => {
    for (const system of [
      BRIEF_CHAT_SYSTEM,
      EPIC_CHAT_SYSTEM,
      IDEATE_CHAT_SYSTEM,
      MILESTONE_INTERVIEW_SYSTEM,
      PLAN_CHAT_SYSTEM,
      REFINE_CHAT_SYSTEM,
      REVIEW_SUMMARY_SYSTEM,
    ]) {
      expect(system).toContain(PLAIN_WRITING_RULE);
    }
  });

  it("GivenEveryAgentStepPrompt_WhenRead_ThenItPutsTheRuleInItsPrompt", () => {
    // Agent steps whose output a person reads: build (PR description), refine, fix, sync,
    // plan-epic and the daily digest summary.
    for (const file of [
      "builds.ts",
      "runs/refine-prompt.ts",
      "ci-fix-runs.ts",
      "sync-runs.ts",
      "epic-breakdown.ts",
      "digest-summary.ts",
    ]) {
      const src = read(`packages/domain/src/${file}`);
      expect(src, file).toMatch(
        /"You are the [a-z-]+ step of andy-intelligence[^\n]*\n\s*PLAIN_WRITING_RULE,/,
      );
    }
  });

  it("GivenTheProcedure_WhenRead_ThenItBansEveryWordTheRuleBans", () => {
    const procedure = read("platform/procedures/plain-writing.md").toLowerCase();
    for (const word of PLAIN_WRITING_BANNED) expect(procedure, word).toContain(word);
  });

  it("GivenAgentRules_WhenRead_ThenTheyPointAtTheGuide", () => {
    expect(read("AGENTS.md")).toContain("platform/procedures/plain-writing.md");
    expect(read("template/AGENTS.md.template")).toContain("docs/plain-writing.md");
    const manifest = JSON.parse(read("platform/baseline/manifest.json")) as {
      managed: { path: string; from: string }[];
    };
    expect(manifest.managed).toContainEqual({
      path: "docs/plain-writing.md",
      from: "platform/procedures/plain-writing.md",
    });
  });

  it("GivenEveryPromptThatWritesTicketsOrQuestions_WhenBuilt_ThenItAsksForTheBigPictureFirst", () => {
    // AI-951: tickets, questions and Needs-you asks open with what they change for the product
    // and the architecture, before any technical detail.
    for (const system of [
      BRIEF_CHAT_SYSTEM,
      EPIC_CHAT_SYSTEM,
      IDEATE_CHAT_SYSTEM,
      MILESTONE_INTERVIEW_SYSTEM,
      SORT_NEW_WORK_SYSTEM,
      PLAN_CHANGE_SYSTEM,
      PLAN_CHAT_SYSTEM,
      REFINE_CHAT_SYSTEM,
    ]) {
      expect(system).toContain(BIG_PICTURE_RULE);
    }
    for (const file of ["runs/refine-prompt.ts", "epic-breakdown.ts", "digest-summary.ts"]) {
      expect(read(`packages/domain/src/${file}`), file).toMatch(
        /\n\s*PLAIN_WRITING_RULE,\n\s*BIG_PICTURE_RULE,/,
      );
    }
    expect(read("platform/procedures/plain-writing.md")).toContain(
      "**Big picture before detail.**",
    );
  });
});
