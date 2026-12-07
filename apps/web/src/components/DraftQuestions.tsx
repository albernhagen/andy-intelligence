import { useState } from "react";
import { Link } from "@tanstack/react-router";
import type { DraftAnswer, DraftQuestion, Run } from "@andy/contracts";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { QueryError } from "@/components/Status";
import { Markdown, InlineMarkdown } from "@/components/Markdown";

/**
 * A draft's open decisions (AI-486, ADR-0191): each question in the question format (line,
 * context, options with consequences, recommendation), marked Required or Optional, with Andy's
 * answer once given. One click on an option answers; free text stays. Answering the last required
 * one redrafts on the server; with answers and nothing required open, "Redraft with answers" does
 * it by hand. Every word of a question is agent text: plain text, never markdown.
 */

/** What a redraft did, as the API answers it (`PlanRedraftOutcome`). */
export type RedraftOutcome =
  | { kind: "chat"; reply: string }
  | { kind: "task"; run: Pick<Run, "id" | "projectId"> }
  | { kind: "failed"; reason: string };

export function DraftQuestions({
  questions,
  answers,
  onAnswer,
  onRedraft,
  pending,
  outcome,
  error,
  what = "plan",
}: {
  questions: readonly DraftQuestion[];
  answers: readonly DraftAnswer[];
  onAnswer: (question: number, answer: string) => void;
  onRedraft: () => void;
  /** An answer or a redraft is in flight: every control waits. */
  pending: boolean;
  /** The last redraft's result, if any. */
  outcome: RedraftOutcome | null;
  error: unknown;
  /** "plan" or "brief", for the copy. */
  what?: string;
}) {
  if (questions.length === 0) return null;
  const byIndex = new Map(answers.map((a) => [a.question, a.answer]));
  const requiredOpen = questions.filter((q, i) => q.required && !byIndex.has(i)).length;
  const redraftable = answers.length > 0 && requiredOpen === 0;
  return (
    <section aria-label="Open questions" className="space-y-2">
      <h4 className="text-sm font-medium">
        {requiredOpen > 0
          ? `${requiredOpen} required question${requiredOpen === 1 ? "" : "s"} before the ${what} is right`
          : "Open questions"}
      </h4>
      <p className="text-xs text-muted-foreground">
        The {what} already uses each recommendation. Answering the last required question redrafts
        it with your answers; unanswered ones keep the recommendation.
      </p>
      <ol className="divide-y divide-border rounded-md border border-border">
        {questions.map((q, i) => (
          <DraftQuestionItem
            key={`${i}:${q.question}`}
            question={q}
            answer={byIndex.get(i) ?? null}
            pending={pending}
            onAnswer={(a) => onAnswer(i, a)}
          />
        ))}
      </ol>
      {pending && (
        <p role="status" className="text-sm text-muted-foreground">
          Saving… a redraft with Claude takes up to a minute.
        </p>
      )}
      {outcome && <RedraftLine outcome={outcome} what={what} />}
      {redraftable && !pending && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-11 sm:h-8"
          onClick={onRedraft}
        >
          Redraft with answers
        </Button>
      )}
      {error ? <QueryError error={error} /> : null}
    </section>
  );
}

function DraftQuestionItem({
  question,
  answer,
  pending,
  onAnswer,
}: {
  question: DraftQuestion;
  answer: string | null;
  pending: boolean;
  onAnswer: (answer: string) => void;
}) {
  const [text, setText] = useState("");
  return (
    <li aria-label={`Question: ${question.question}`} className="space-y-2 p-3 text-sm">
      <div className="flex flex-wrap items-start gap-2">
        <Badge variant={question.required ? "attention" : "default"}>
          {question.required ? "Required" : "Optional"}
        </Badge>
        <Markdown breaks className="font-medium">
          {question.question}
        </Markdown>
      </div>
      <Markdown breaks className="text-muted-foreground">
        {question.context}
      </Markdown>
      <ul aria-label="Answers" className="space-y-1">
        {question.options.map((o) => {
          const chosen = answer === o.label;
          const recommended = o.label === question.recommendation.answer;
          return (
            <li key={o.label} className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                aria-pressed={chosen}
                className={chosen ? "h-11 border-selected-edge bg-selected sm:h-8" : "h-11 sm:h-8"}
                disabled={pending}
                onClick={() => onAnswer(o.label)}
              >
                {o.label}
                {recommended && <Badge variant="success">Recommended</Badge>}
              </Button>
              <InlineMarkdown className="text-muted-foreground">{o.consequence}</InlineMarkdown>
            </li>
          );
        })}
      </ul>
      <p aria-label="Recommendation">
        <span className="font-medium">Recommended: {question.recommendation.answer}.</span>{" "}
        <InlineMarkdown className="text-muted-foreground">
          {question.recommendation.reason}
        </InlineMarkdown>
      </p>
      {answer !== null && (
        <p aria-label="Your answer">
          <span className="font-medium">Your answer:</span>{" "}
          <span className="whitespace-pre-wrap">{answer}</span>
        </p>
      )}
      <form
        className="flex max-w-2xl gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (text.trim()) {
            onAnswer(text.trim());
            setText("");
          }
        }}
      >
        <Input
          aria-label="Your own answer"
          autoComplete="off"
          value={text}
          maxLength={2000}
          onChange={(e) => setText(e.target.value)}
          placeholder="Or type an answer"
          className="h-11 text-base sm:h-8 sm:text-sm"
        />
        <Button
          type="submit"
          size="sm"
          variant="outline"
          className="h-11 sm:h-8"
          disabled={!text.trim() || pending}
        >
          Answer
        </Button>
      </form>
    </li>
  );
}

function RedraftLine({ outcome, what }: { outcome: RedraftOutcome; what: string }) {
  if (outcome.kind === "chat")
    return (
      <p role="status" className="text-sm">
        Claude redrafted the {what} with your answers.
      </p>
    );
  if (outcome.kind === "task")
    return (
      <p role="status" className="text-sm">
        Redrafting with your answers:{" "}
        <Link
          to="/p/$projectId/runs/$runId"
          params={{ projectId: outcome.run.projectId, runId: outcome.run.id }}
          className="underline underline-offset-2"
        >
          the agent task
        </Link>
        &apos;s {what} shows here when it ends.
      </p>
    );
  return (
    <p role="alert" className="text-sm text-destructive">
      Not redrafted: <InlineMarkdown>{outcome.reason}</InlineMarkdown>. Your answers are kept.
    </p>
  );
}
