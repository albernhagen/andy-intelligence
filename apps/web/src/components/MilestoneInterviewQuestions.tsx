import { useState } from "react";
import { Link } from "@tanstack/react-router";
import {
  MILESTONE_INTERVIEW_LIMITS,
  milestoneInterviewQuestions,
  type MilestoneInterviewDraft,
} from "@andy/contracts";
import { QueryError } from "@/components/Status";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useWaitingInterviews } from "@/lib/milestone-interview-queries";
import { InlineMarkdown, Markdown } from "@/components/Markdown";
import { WhyYou } from "@/components/inbox/WhyYou";

/**
 * The draft's questions (AI-485): each with Required or Optional, its context, the options with
 * what each does (Claude's pick marked), and a box for Andy's own words. AI-863: a pick shows at
 * once and saves in the background, so Andy can keep answering; the last required answer starts
 * Claude's redraft, which streams into the conversation.
 */
export function InterviewQuestions({
  draft,
  disabled,
  saving,
  redrafting,
  onAnswer,
}: {
  draft: MilestoneInterviewDraft;
  disabled: boolean;
  /** Answers still being stored. */
  saving: number;
  /** Claude is redrafting with the answers now. */
  redrafting: boolean;
  onAnswer: (question: number, answer: string) => void;
}) {
  const asked = milestoneInterviewQuestions(draft);
  const requiredOpen = asked.filter((q) => q.required && !q.answer).length;
  return (
    <section aria-label="Claude's questions" className="space-y-2">
      <h4 className="font-medium">Claude&apos;s questions</h4>
      <p className="text-muted-foreground">
        {requiredOpen > 0
          ? `${requiredOpen} required ${requiredOpen === 1 ? "question waits" : "questions wait"} for you. Click the option you want: it saves at once, no other button needed. Answering the last required one redrafts the proposal with your answers.`
          : "Click an option to save it. The proposal uses Claude's pick where a question is unanswered."}
      </p>
      <ol className="space-y-2">
        {asked.map((q, i) => (
          <InterviewQuestion
            key={`${draft.runId}-${i}`}
            index={i}
            question={q}
            disabled={disabled}
            onAnswer={(text) => onAnswer(i, text)}
          />
        ))}
      </ol>
      {(redrafting || saving > 0) && (
        <p role="status" aria-live="polite" className="text-muted-foreground">
          {redrafting
            ? "Claude is redrafting with your answers; the reply streams into the conversation above."
            : saving === 1
              ? "Saving your answer…"
              : `Saving ${saving} answers…`}
        </p>
      )}
    </section>
  );
}

function InterviewQuestion({
  index,
  question: q,
  disabled,
  onAnswer,
}: {
  index: number;
  question: ReturnType<typeof milestoneInterviewQuestions>[number];
  disabled: boolean;
  onAnswer: (answer: string) => void;
}) {
  const [own, setOwn] = useState("");
  const id = `interview-question-${index}`;
  return (
    <li
      aria-labelledby={id}
      className="space-y-2 rounded-md border border-border bg-background p-2"
    >
      <p className="flex flex-wrap items-center gap-2">
        <span id={id} className="min-w-0 flex-1 font-medium wrap-anywhere">
          {index + 1}. <InlineMarkdown>{q.question}</InlineMarkdown>
        </span>
        <Badge>{q.required ? "Required" : "Optional"}</Badge>
      </p>
      <Markdown breaks className="wrap-anywhere text-muted-foreground">
        {q.context}
      </Markdown>
      <ul className="space-y-1">
        {q.options.map((o) => {
          const picked = q.answer?.answer === o.label;
          const recommended = q.recommendation.answer === o.label;
          return (
            <li key={o.label}>
              <Button
                type="button"
                variant={picked ? "default" : "outline"}
                size="sm"
                aria-pressed={picked}
                className="h-auto min-h-11 w-full flex-col items-start gap-0 whitespace-normal py-1 text-left sm:min-h-8"
                disabled={disabled}
                onClick={() => onAnswer(o.label)}
              >
                <span className="wrap-anywhere">
                  {o.label}
                  {recommended && " (Claude's pick)"}
                </span>
                <InlineMarkdown noLinks className="text-xs font-normal wrap-anywhere opacity-80">
                  {o.consequence}
                </InlineMarkdown>
              </Button>
            </li>
          );
        })}
      </ul>
      {q.recommendation.reason && (
        <p className="text-xs text-muted-foreground wrap-anywhere">
          Why Claude picks {q.recommendation.answer}:{" "}
          <InlineMarkdown>{q.recommendation.reason}</InlineMarkdown>
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Input
          aria-label={`Your own answer to question ${index + 1}`}
          placeholder="Or your own answer"
          autoComplete="off"
          maxLength={MILESTONE_INTERVIEW_LIMITS.answer}
          className="min-w-0 flex-1 text-base sm:text-sm"
          value={own}
          disabled={disabled}
          onChange={(e) => setOwn(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && own.trim()) {
              e.preventDefault();
              onAnswer(own.trim());
            }
          }}
        />
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-11 sm:h-8"
          disabled={disabled || !own.trim()}
          onClick={() => onAnswer(own.trim())}
        >
          Save my answer
        </Button>
      </div>
      <p className="text-xs text-muted-foreground wrap-anywhere">
        {q.answer ? "Answered: " : "Waiting for you; the proposal uses: "}
        <InlineMarkdown>{q.answer ? q.answer.answer : q.recommendation.answer}</InlineMarkdown>
      </p>
    </li>
  );
}

/** Milestone interviews whose drafts ask questions (AI-485), for the inbox: each links to its page. */
export function MilestoneInterviewsWaiting({ projectId }: { projectId?: string }) {
  const { shown, error, refetch } = useWaitingInterviews(projectId);
  if (error)
    return (
      <QueryError
        error={error}
        what="the milestone interviews waiting"
        onRetry={() => void refetch()}
      />
    );
  if (shown.length === 0) return null;
  return (
    <section aria-label="Milestone drafts" className="space-y-1">
      <h3 className="px-2 text-xs font-medium text-muted-foreground">
        Milestone drafts <span className="tabular-nums">{shown.length}</span>
      </h3>
      <ul className="space-y-0.5">
        {shown.map((w) => (
          <li key={`${w.projectId}-${w.milestoneId}`}>
            <Link
              to="/p/$projectId/m/$milestoneId"
              params={{ projectId: w.projectId, milestoneId: w.milestoneId }}
              data-nav-item
              data-nav-open
              className="flex min-h-11 flex-col justify-center rounded-md px-2 py-1 hover:bg-muted sm:min-h-8"
            >
              <span className="min-w-0 truncate text-sm">
                <span className="font-mono text-xs text-muted-foreground">{w.projectKey}:</span>{" "}
                {w.milestoneName}
              </span>
              <span className="text-xs text-muted-foreground">
                {w.open === 0
                  ? "Draft ready: open it and accept the epics, or reply to change them"
                  : `${w.open} ${w.open === 1 ? "question" : "questions"} from Claude${w.requiredOpen > 0 ? `, ${w.requiredOpen} required` : ""}; the draft waits`}
              </span>
              <WhyYou projectId={w.projectId} item={{ type: "interview", interview: w }} />
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
