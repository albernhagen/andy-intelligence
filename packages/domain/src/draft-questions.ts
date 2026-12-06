import {
  DRAFT_QUESTION_LIMITS,
  type DraftAnswer,
  type DraftQuestion,
  type SettledAnswer,
} from "@andy/contracts";
import { mergeSettled } from "./settled-answers";

/**
 * The rules a project-level draft's questions share (ADR-0191; the plan: AI-486, ADR-0195; the
 * brief: AI-502, ADR-0198). The draft has no ticket, so Andy's answers are stored on it by the
 * question's 0-based index; answering the last required one redrafts it with every answer.
 */

/**
 * After Andy answers question `index` (AI-481's rule, ADR-0191): a redraft is due when no required
 * question is open and either this one was required or none is open at all. So optional answers
 * given first ride along with the last required one, and an all-optional draft waits for all.
 */
export function draftRedraftDue(
  questions: readonly { required: boolean }[],
  answers: readonly Pick<DraftAnswer, "question">[],
  index: number,
): boolean {
  const answered = new Set(answers.map((a) => a.question));
  const open = questions.map((_, i) => i).filter((i) => !answered.has(i));
  if (open.some((i) => questions[i]?.required)) return false;
  return Boolean(questions[index]?.required) || open.length === 0;
}

/** A waiting draft may be redrafted once it has an answer and no required question is open. */
export function draftRedraftable(
  questions: readonly { required: boolean }[],
  answers: readonly Pick<DraftAnswer, "question">[],
): boolean {
  const answered = new Set(answers.map((a) => a.question));
  return answers.length > 0 && !questions.some((q, i) => q.required && !answered.has(i));
}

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

/**
 * A redraft replaces the waiting draft, and its answers with it: the redraft's prompt carried them.
 * Answers given after the redraft started (`since`) missed that prompt, so their questions move
 * into the new draft, answered, after its own (while there is room): they show, and the next
 * redraft uses them. `since` absent: a plain new draft, nothing is carried.
 */
export function carryLateDraftAnswers(
  questions: readonly DraftQuestion[],
  previous: { questions: readonly DraftQuestion[]; answers: readonly DraftAnswer[] } | null,
  since: string | undefined,
): { questions: DraftQuestion[]; answers: DraftAnswer[] } {
  if (since === undefined || !previous) return { questions: [...questions], answers: [] };
  const start = Date.parse(since);
  const late = previous.answers.flatMap((a) => {
    const question = previous.questions[a.question];
    return question && Date.parse(a.answeredAt) > start ? [{ answer: a, question }] : [];
  });
  const room = Math.max(0, DRAFT_QUESTION_LIMITS.questions - questions.length);
  const carried = late.slice(0, room);
  return {
    questions: [...questions, ...carried.map((c) => c.question)],
    answers: carried.map((c, i) => ({ ...c.answer, question: questions.length + i })),
  };
}

/**
 * A typed answer, as opposed to a click on one of the agent's options: only typed text is Andy's
 * own words, so only it may add hosts a draft-brief task can fetch (ADR-0167, AI-502).
 */
export function typedAnswers(
  questions: readonly DraftQuestion[],
  answers: readonly Pick<DraftAnswer, "question" | "answer">[],
): string[] {
  return answers
    .filter((a) => !(questions[a.question]?.options ?? []).some((o) => o.label === a.answer))
    .map((a) => a.answer);
}
