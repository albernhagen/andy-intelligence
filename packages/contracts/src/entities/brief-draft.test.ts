import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { BRIEF_DRAFT_LIMITS, BriefDraft, BriefDraftOutput } from "./brief-draft";
import { DRAFT_QUESTION_LIMITS } from "./question-format";

// The schema the draft-brief agent gets; BriefDraftOutput is the control plane's check.
const schema = JSON.parse(
  readFileSync(
    new URL("../../../../platform/procedures/draft-brief.schema.json", import.meta.url),
    "utf8",
  ),
);

const answers = {
  idea: "A trail log.",
  problem: "",
  users: "",
  business: "",
  vision: "",
  goals: [],
  nonGoals: [],
  stack: "",
  cloud: "",
  environments: "",
  constraints: "",
  qualityBar: "",
  design: "",
  openQuestions: [],
};
const question = {
  question: "Which cloud?",
  required: true,
  context: "The notes don't say.",
  options: [
    { label: "GCP", consequence: "Cloud Run." },
    { label: "AWS", consequence: "Lambda." },
  ],
  recommendation: { answer: "GCP", reason: "Like the others." },
};
const output = { answers, research: "## Ideas", sources: [], questions: [question] };

describe("BriefDraftOutput questions (AI-502)", () => {
  it("GivenTheAgentSchema_WhenComparedWithTheCheck_ThenTheQuestionCapsMatch", () => {
    const q = schema.properties.questions;
    expect(q.maxItems).toBe(BRIEF_DRAFT_LIMITS.questions);
    expect(q.maxItems).toBe(DRAFT_QUESTION_LIMITS.questions);
    expect(q.items.properties.question.maxLength).toBe(DRAFT_QUESTION_LIMITS.question);
    expect(q.items.properties.options.maxItems).toBe(DRAFT_QUESTION_LIMITS.options);
    expect([...q.items.required].sort()).toEqual(
      ["context", "options", "question", "recommendation", "required"].sort(),
    );
  });

  it("GivenAStringQuestion_WhenAnAgentReturnsIt_ThenTheCheckRefusesIt", () => {
    expect(BriefDraftOutput.safeParse(output).success).toBe(true);
    expect(BriefDraftOutput.safeParse({ ...output, questions: ["Which cloud?"] }).success).toBe(
      false,
    );
  });

  it("GivenADraftStoredBeforeAI502_WhenRead_ThenItsStringQuestionsDropAndItHasNoAnswers", () => {
    const stored = BriefDraft.parse({
      runId: "r1",
      draftedAt: "2026-12-01T00:00:00.000Z",
      output: { ...output, questions: ["Which cloud?", question] },
    });
    expect(stored.output.questions).toEqual([question]);
    expect(stored.answers).toEqual([]);
  });
});
