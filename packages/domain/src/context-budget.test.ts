import { describe, expect, it } from "vitest";
import {
  budgetFailure,
  DEFAULT_CONTEXT_BUDGETS,
  measureText,
  parseBudgets,
  type ContextBudget,
} from "./context-budget";

const words = (n: number) => `${"w ".repeat(n).trim()}\n`;
const AGENTS: ContextBudget[] = [
  { pattern: "AGENTS.md", maxLines: 100, maxWords: 900 },
  { pattern: "**/AGENTS.md", maxLines: 40, maxWords: 300 },
  { pattern: "docs/features/*.md", maxWords: 250, warn: true },
];

describe("measureText", () => {
  it("GivenTrailingNewlines_WhenMeasured_ThenTheyAreNotLines", () => {
    expect(measureText("a b\nc\n\n\n")).toEqual({ lines: 2, words: 3 });
    expect(measureText("")).toEqual({ lines: 0, words: 0 });
  });
});

describe("parseBudgets", () => {
  it("GivenNoFile_WhenParsed_ThenTheScriptDefaultsApply", () => {
    expect(parseBudgets(null)).toBe(DEFAULT_CONTEXT_BUDGETS);
  });

  it("GivenAValidFile_WhenParsed_ThenItsBudgetsInOrder", () => {
    expect(parseBudgets(JSON.stringify({ budgets: AGENTS }))).toEqual(AGENTS);
  });

  it.each([
    ["not json", "{"],
    ["no budgets", "{}"],
    ["no limit", JSON.stringify({ budgets: [{ pattern: "AGENTS.md" }] })],
    ["bad warn", JSON.stringify({ budgets: [{ pattern: "a", maxLines: 1, warn: "yes" }] })],
  ])("GivenAFileWith%s_WhenParsed_ThenItThrows", (_name, text) => {
    expect(() => parseBudgets(text)).toThrow();
  });
});

describe("budgetFailure", () => {
  it("GivenGrowthWithinHalfTheRoom_WhenChecked_ThenItPasses", () => {
    // 800 words: room 100, half 50.
    expect(budgetFailure(AGENTS, "AGENTS.md", words(800), words(850))).toBeNull();
  });

  it("GivenGrowthPastHalfTheRoom_WhenChecked_ThenTheReasonNamesSizesAndAllowance", () => {
    expect(budgetFailure(AGENTS, "AGENTS.md", words(800), words(851))).toBe(
      "AGENTS.md would grow 51 words, from 800 to 851 of its 900; a PR may use at most half the room left, 50 words",
    );
  });

  it("GivenAFileAlreadyOver_WhenItGrowsAtAll_ThenItFails", () => {
    expect(budgetFailure(AGENTS, "AGENTS.md", words(950), words(951))).toMatch(/left, 0 words/);
  });

  it("GivenTooManyLines_WhenChecked_ThenLinesFailToo", () => {
    expect(budgetFailure(AGENTS, "AGENTS.md", "a\n".repeat(90), "a\n".repeat(96))).toMatch(
      /grow 6 lines, from 90 to 96 of its 100/,
    );
  });

  it("GivenTheFirstMatchingPattern_WhenANestedAgentsMd_ThenItsOwnBudgetApplies", () => {
    expect(budgetFailure(AGENTS, "apps/web/AGENTS.md", words(290), words(296))).toMatch(
      /of its 300/,
    );
  });

  it("GivenANewFile_WhenChecked_ThenOnlyItsBudgetCounts", () => {
    expect(budgetFailure(AGENTS, "AGENTS.md", null, words(900))).toBeNull();
    expect(budgetFailure(AGENTS, "AGENTS.md", null, words(901))).toBe(
      "AGENTS.md would be 901/900 words",
    );
  });

  it("GivenAWarnOnlyOrUnbudgetedFile_WhenChecked_ThenItNeverFails", () => {
    expect(budgetFailure(AGENTS, "docs/features/x.md", words(10), words(999))).toBeNull();
    expect(budgetFailure(AGENTS, "docs/other.md", words(10), words(9999))).toBeNull();
  });
});
