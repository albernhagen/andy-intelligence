import { z } from "zod";

/**
 * The question format (AI-73): a question Andy can answer without having read the ticket. The
 * question line itself is the question's `text`; these fields carry the rest. Stored questions
 * from before AI-73 lack them and read back with the defaults, so they render as before.
 */
export const QUESTION_FORMAT_LIMITS = {
  context: 800,
  label: 200,
  consequence: 300,
  reason: 300,
} as const;

/**
 * What answering with an option does to its ticket (AI-1221): `build` sends it to Up next, `close`
 * moves it to Done. Only a build's leftover decision sets it; refine and drafts never do.
 */
export const ChoiceEffect = z.enum(["build", "close"]);
export type ChoiceEffect = z.infer<typeof ChoiceEffect>;

export const QuestionChoice = z.object({
  /** The option as Andy would answer it. */
  label: z.string().min(1),
  /** What choosing it does or costs. */
  consequence: z.string().min(1),
  /** AI-1221: what picking it does to the ticket; absent on every other question. */
  effect: ChoiceEffect.optional(),
});
export type QuestionChoice = z.infer<typeof QuestionChoice>;

export const QuestionRecommendation = z.object({
  /** The answer the asker would pick. */
  answer: z.string().min(1),
  /** Why, in one line. */
  reason: z.string().min(1),
});
export type QuestionRecommendation = z.infer<typeof QuestionRecommendation>;

/** Spread into the stored Question (and refine's Assumption, which can become one). */
export const questionFormatFields = {
  /**
   * Two to four sentences, big picture first (AI-951): what part of the product it is about and how
   * the answer changes the product or architecture; then what happens today, why it's needed now.
   */
  context: z.string().nullable().default(null),
  /** Each option with its consequence; `options` keeps the labels for older readers. */
  choices: z.array(QuestionChoice).default([]),
  recommendation: QuestionRecommendation.nullable().default(null),
};

const capped = (max: number) => z.string().trim().min(1).max(max);

/** One plain sentence ending in a question mark; trailing spaces don't count. */
export const questionLine = (max: number) =>
  capped(max).refine((s) => s.endsWith("?"), {
    message: "the question must be one plain sentence ending in a question mark",
  });

/**
 * An open decision a drafting step asks Andy instead of choosing silently (AI-481, AI-486,
 * ADR-0191): the question line, context, 2-5 options each with its consequence, and the drafter's
 * pick, which the draft already uses. `required`: the draft can't be right without his answer;
 * answering the last required one redrafts with every answer so far. An optional one keeps the
 * recommendation unless he answers it first. Untrusted agent output, every field capped.
 */
export const DRAFT_QUESTION_LIMITS = {
  /** Questions one draft may ask. */
  questions: 10,
  question: 500,
  options: 5,
  /** One answer Andy types (or an option's label). */
  answer: 2000,
} as const;

export const DraftQuestion = z
  .strictObject({
    question: questionLine(DRAFT_QUESTION_LIMITS.question),
    required: z.boolean(),
    context: capped(QUESTION_FORMAT_LIMITS.context),
    options: z
      .array(
        z.strictObject({
          label: capped(QUESTION_FORMAT_LIMITS.label),
          consequence: capped(QUESTION_FORMAT_LIMITS.consequence),
        }),
      )
      .min(2)
      .max(DRAFT_QUESTION_LIMITS.options),
    recommendation: z.strictObject({
      answer: capped(QUESTION_FORMAT_LIMITS.label),
      reason: capped(QUESTION_FORMAT_LIMITS.reason),
    }),
  })
  .refine((q) => q.options.some((o) => o.label === q.recommendation.answer), {
    path: ["recommendation", "answer"],
    message: "the recommended answer must equal one option's label",
  });
export type DraftQuestion = z.infer<typeof DraftQuestion>;

/**
 * Andy's answer to one of a project-level draft's questions (AI-486): the brief and the project
 * plan have no ticket to ask on, so their answers are stored on the draft itself, by the
 * question's 0-based index. Set only by the domain; `answeredBy` is an `EventActor`.
 */
export const DraftAnswer = z.object({
  question: z
    .number()
    .int()
    .min(0)
    .max(DRAFT_QUESTION_LIMITS.questions - 1),
  answer: z.string().trim().min(1).max(DRAFT_QUESTION_LIMITS.answer),
  answeredBy: z.string().min(1).max(200),
  answeredAt: z.iso.datetime({ offset: true }),
});
export type DraftAnswer = z.infer<typeof DraftAnswer>;

/** The most settled decisions a draft keeps from earlier rounds (AI-559): the newest win. */
export const SETTLED_ANSWERS_MAX = 50;

/**
 * A decision Andy settled in an earlier round of a draft (AI-559): the question line as asked and
 * his answer. A redraft replaces the draft and its `answers`, so each draft keeps the earlier
 * rounds' answers here and every redraft's prompt carries them, so none is asked again.
 */
export const SettledAnswer = z.object({
  question: z.string().trim().min(1).max(DRAFT_QUESTION_LIMITS.question),
  answer: z.string().trim().min(1).max(DRAFT_QUESTION_LIMITS.answer),
});
export type SettledAnswer = z.infer<typeof SettledAnswer>;

/**
 * `POST …/answers`: answer one question of a waiting draft, by its 0-based index. `draftedAt` is
 * the draft's stamp as the client read it (a plan's `proposedAt`): a redraft changes it, so a
 * stale click can't answer the new draft's question at the same index.
 */
export const DraftAnswerRequest = z.strictObject({
  draftedAt: z.iso.datetime({ offset: true }),
  question: z
    .number()
    .int()
    .min(0)
    .max(DRAFT_QUESTION_LIMITS.questions - 1),
  answer: z.string().trim().min(1).max(DRAFT_QUESTION_LIMITS.answer),
});
export type DraftAnswerRequest = z.infer<typeof DraftAnswerRequest>;

/**
 * What refine writes for each gap (untrusted agent output, every field capped, ADR-0028). The
 * refine gate rejects a gap with no context or an option without a consequence (ADR-0054).
 */
export const refineQuestionFields = (maxOptions: number) => ({
  context: capped(QUESTION_FORMAT_LIMITS.context),
  options: z
    .array(
      z.strictObject({
        label: capped(QUESTION_FORMAT_LIMITS.label),
        consequence: capped(QUESTION_FORMAT_LIMITS.consequence),
      }),
    )
    .max(maxOptions)
    .default([]),
  recommendation: z.strictObject({
    answer: capped(QUESTION_FORMAT_LIMITS.label),
    reason: capped(QUESTION_FORMAT_LIMITS.reason),
  }),
});

/**
 * With options, the recommended answer is one of their labels exactly, so the one-click
 * "accept recommended" answers with an option; the why goes in `reason`. An open question
 * (no options) may recommend any answer.
 */
export function recommendationIsAnOption(
  gap: { options: { label: string }[]; recommendation: { answer: string } },
  ctx: z.RefinementCtx,
): void {
  if (gap.options.length === 0) return;
  if (gap.options.some((o) => o.label === gap.recommendation.answer)) return;
  ctx.addIssue({
    code: "custom",
    path: ["recommendation", "answer"],
    message: "the recommended answer must equal one option's label; put the why in reason",
  });
}
