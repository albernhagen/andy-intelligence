import { type DraftAnswer, type DraftQuestion, type SettledAnswer } from "@andy/contracts";
import { mergeSettled } from "./settled-answers";

/**
 * What a redraft carries from a draft's questions (ADR-0191). Answers are stored on the draft by
 * the question's 0-based index. The project plan and brief drafts that first used this were removed
 * (AI-960, AI-961).
 */

/** What the next draft's prompt carries about the last one's questions. */
export interface DraftPriorAnswers {
  /** Settled: fold each in. */
  answers: { question: string; answer: string }[];
  /** Left open: the recommendation stands; don't ask again. */
  unanswered: { question: string; used: string }[];
}

/**
 * The draft's answered and unanswered questions, for a redraft's prompt; null when none asked and
 * nothing is settled. `settled` (AI-559): earlier drafts' answers, listed first, so a redraft
 * carries every round's decisions, not only the last draft's.
 */
export function draftPriorAnswers(
  questions: readonly DraftQuestion[],
  answers: readonly Pick<DraftAnswer, "question" | "answer">[],
  settled: readonly SettledAnswer[] = [],
): DraftPriorAnswers | null {
  if (questions.length === 0 && settled.length === 0) return null;
  const answered = new Set(answers.map((a) => a.question));
  return {
    answers: mergeSettled(settled, draftAnswered(questions, answers)),
    unanswered: questions.flatMap((q, i) =>
      answered.has(i) ? [] : [{ question: q.question, used: q.recommendation.answer }],
    ),
  };
}

/** The draft's own answered questions, as settled answers. */
function draftAnswered(
  questions: readonly DraftQuestion[],
  answers: readonly Pick<DraftAnswer, "question" | "answer">[],
): SettledAnswer[] {
  const byIndex = new Map(answers.map((a) => [a.question, a.answer]));
  return questions.flatMap((q, i) => {
    const answer = byIndex.get(i);
    return answer === undefined ? [] : [{ question: q.question, answer }];
  });
}

/**
 * What a new draft keeps as settled (AI-559): the previous draft's settled answers and its own
 * answers, so a redraft never loses a decision from two or more rounds back.
 */
export function nextSettled(
  previous: {
    questions: readonly DraftQuestion[];
    answers: readonly Pick<DraftAnswer, "question" | "answer">[];
    settled: readonly SettledAnswer[];
  } | null,
): SettledAnswer[] {
  if (!previous) return [];
  return mergeSettled(previous.settled, draftAnswered(previous.questions, previous.answers));
}
