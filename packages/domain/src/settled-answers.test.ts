import { SETTLED_ANSWERS_MAX, type Question } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import {
  SETTLED_ANSWERS_CHARS_MAX,
  mergeSettled,
  settledFromQuestions,
  settledSize,
} from "./settled-answers";
import { draftPriorAnswers, nextSettled } from "./draft-questions";

const q = (question: string, answer = "Yes") => ({
  question,
  required: true,
  context: "c",
  options: [
    { label: "Yes", consequence: "y" },
    { label: "No", consequence: "n" },
  ],
  recommendation: { answer, reason: "r" },
});
const at = "2026-12-05T00:00:00.000Z";
const a = (question: number, answer: string) => ({
  question,
  answer,
  answeredBy: "user:u",
  answeredAt: at,
});

describe("settled answers (AI-559)", () => {
  it("GivenTheSameQuestionTwice_WhenMerged_ThenTheNewerAnswerWinsIgnoringCaseAndSpacing", () => {
    expect(
      mergeSettled(
        [
          { question: "Which framework?", answer: "Express" },
          { question: "Where?", answer: "apps/" },
        ],
        [{ question: "which  framework? ", answer: "Hono" }],
      ),
    ).toEqual([
      { question: "Where?", answer: "apps/" },
      { question: "which  framework? ", answer: "Hono" },
    ]);
  });

  it("GivenMoreThanTheCap_WhenMerged_ThenTheOldestAreDropped", () => {
    const many = Array.from({ length: SETTLED_ANSWERS_MAX + 5 }, (_, i) => ({
      question: `Q${i}?`,
      answer: "x",
    }));
    const merged = mergeSettled(many);
    expect(merged).toHaveLength(SETTLED_ANSWERS_MAX);
    expect(merged[0]!.question).toBe("Q5?");
  });

  it("GivenLongAnswers_WhenMerged_ThenTheTotalStaysUnderTheCharacterCap", () => {
    // 50 maximum-length entries of `<`, which escaping grows six-fold.
    const long = Array.from({ length: SETTLED_ANSWERS_MAX }, (_, i) => ({
      question: `Q${i}?${"<".repeat(495)}`,
      answer: "<".repeat(2_000),
    }));
    const merged = mergeSettled(long);
    const chars = merged.reduce((n, e) => n + settledSize(e), 0);
    expect(chars).toBeLessThanOrEqual(SETTLED_ANSWERS_CHARS_MAX);
    expect(merged.length).toBeGreaterThan(0);
    expect(merged.at(-1)!.question.startsWith(`Q${SETTLED_ANSWERS_MAX - 1}?`)).toBe(true);
  });

  it("GivenTicketQuestions_WhenSettled_ThenOnlyAnsweredOnesInAnswerOrder", () => {
    const base = { status: "answered", answer: "A" } as const;
    const qs = [
      { ...base, text: "Later?", answer: "B", answeredAt: "2026-12-05T02:00:00.000Z" },
      { ...base, text: "Earlier?", answeredAt: "2026-12-05T01:00:00.000Z" },
      { text: "Open?", status: "open", answer: null, answeredAt: null },
    ] as unknown as Question[];
    expect(settledFromQuestions(qs)).toEqual([
      { question: "Earlier?", answer: "A" },
      { question: "Later?", answer: "B" },
    ]);
  });

  it("GivenThreeDraftRounds_WhenEachRedraftKeepsNextSettled_ThenTheThirdPromptHasEveryAnswer", () => {
    const first = { questions: [q("Port to TypeScript?")], answers: [a(0, "Yes")], settled: [] };
    const secondSettled = nextSettled(first);
    const second = { questions: [q("Hono?")], answers: [a(0, "Hono")], settled: secondSettled };
    const thirdSettled = nextSettled(second);
    // The third draft asks nothing yet: its prompt still carries both decisions.
    expect(draftPriorAnswers([], [], thirdSettled)?.answers).toEqual([
      { question: "Port to TypeScript?", answer: "Yes" },
      { question: "Hono?", answer: "Hono" },
    ]);
    expect(draftPriorAnswers([], [], [])).toBeNull();
  });
});
