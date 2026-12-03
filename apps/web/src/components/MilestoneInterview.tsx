import { useEffect, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import {
  MILESTONE_INTERVIEW_LIMITS,
  milestoneInterviewQuestions,
  milestoneInterviewRedraftDue,
  milestoneInterviewStoryCount,
  type MilestoneInterviewAcceptResult,
  type MilestoneInterviewDraft,
  type MilestoneInterviewView,
} from "@andy/contracts";
import { QueryError } from "@/components/Status";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Field, Input, Textarea } from "@/components/ui/input";
import {
  useAcceptMilestoneInterview,
  useAnswerMilestoneInterview,
  useClearMilestoneInterview,
  useMilestoneInterview,
  useSendMilestoneInterview,
  useWaitingInterviews,
} from "@/lib/milestone-interview-queries";

/**
 * A milestone's interview with Claude (AI-434, ADR-0181), on the milestone's page: Claude asks
 * about the milestone a round at a time, and every round shows the spec so far and the epics and
 * stories Claude proposes. Its questions (AI-485, ADR-0191) are decisions, required or optional,
 * each with options and Claude's pick, which the proposal already uses: Andy answers them one at a
 * time, here or from the inbox, and the last required answer redrafts with every answer. The proposal is a draft until
 * Andy accepts it (AI-452, ADR-0182): then its epics and stories are created on the milestone,
 * once, and the interview goes. Replies and the proposal are untrusted model text: plain text,
 * never markdown or links.
 */

/** The first message when Andy starts with no notes of his own. */
export const START_MESSAGE = "Start the interview.";

export function MilestoneInterview({
  projectId,
  milestoneId,
}: {
  projectId: string;
  milestoneId: string;
}) {
  const view = useMilestoneInterview(projectId, milestoneId);
  if (view.isPending) return <p className="text-sm text-muted-foreground">Loading…</p>;
  if (!view.data) return <QueryError error={view.error} what="the interview" />;
  if (view.data.busyWith) {
    const other = view.data.busyWith;
    return (
      <p className={NOTE}>
        An interview for{" "}
        <Link
          to="/p/$projectId/m/$milestoneId"
          params={{ projectId, milestoneId: other.milestoneId }}
          className="underline"
        >
          {other.name}
        </Link>{" "}
        is under way. Finish it or start it over there first: one interview at a time.
      </p>
    );
  }
  if (!view.data.status.on && !view.data.chat) {
    return (
      <p className={NOTE}>
        Chat with Claude is off for this project: {view.data.status.reason}.{" "}
        <Link
          to="/p/$projectId/settings"
          params={{ projectId }}
          hash="routing"
          className="underline"
        >
          Model routing
        </Link>{" "}
        turns it on. Until then, add epics below and use Breakdown on each.
      </p>
    );
  }
  return <Interview projectId={projectId} milestoneId={milestoneId} view={view.data} />;
}

const NOTE = "max-w-2xl rounded-lg border border-border bg-raised p-3 text-sm";
const PANEL = "max-w-2xl space-y-3 rounded-lg border border-border bg-raised p-3 text-sm";
const BUTTON = "h-11 sm:h-8";

/** What a message with no note says when Andy has answered questions (AI-485). */
export const REDRAFT_MESSAGE = "Redraft with these answers.";

function Interview({
  projectId,
  milestoneId,
  view,
}: {
  projectId: string;
  milestoneId: string;
  view: MilestoneInterviewView;
}) {
  const chat = useSendMilestoneInterview(projectId, milestoneId);
  const clear = useClearMilestoneInterview(projectId, milestoneId);
  const accept = useAcceptMilestoneInterview(projectId, milestoneId);
  const answer = useAnswerMilestoneInterview(projectId, milestoneId);
  const [note, setNote] = useState("");
  const messages = view.chat?.messages ?? [];
  const started = messages.length > 0 || chat.streaming !== null;
  const busy = chat.sending || clear.isPending || accept.isPending || answer.isPending;
  const failed = chat.result && chat.result.kind !== "done" ? chat.result.reason : null;
  const problem = chat.result?.kind === "done" ? chat.result.draftProblem : null;
  const questions = view.draft?.proposal.questions ?? [];
  const answered = view.draft?.answers.length ?? 0;
  // Answers already given go with the message on the server; a message of answers alone redrafts.
  const composed = started
    ? note.trim() || (answered > 0 ? REDRAFT_MESSAGE : "")
    : note.trim() || START_MESSAGE;
  const tooLong = composed.length > MILESTONE_INTERVIEW_LIMITS.message;
  const epics = view.draft?.proposal.epics.length ?? 0;
  const stories = view.draft ? milestoneInterviewStoryCount(view.draft.proposal) : 0;

  if (view.accepting) {
    return (
      <Accepting
        accepting={view.accepting}
        pending={accept.isPending}
        error={accept.error ?? clear.error}
        onAccept={() => accept.mutate()}
        onClear={() => clear.mutate()}
        clearing={clear.isPending}
      />
    );
  }

  const send = async () => {
    if (!composed || tooLong || busy) return;
    const done = await chat.send(composed);
    // A failed turn keeps what Andy typed, so sending again is one click.
    if (done?.kind === "done") setNote("");
  };

  return (
    <form
      aria-label="Interview with Claude"
      className={PANEL}
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
    >
      {!started && accept.data && <Accepted result={accept.data} />}
      {!started && (
        <p>
          Claude asks about this milestone a round at a time, then proposes its epics and stories.
          It reads the brief, this milestone and the others&apos; names; it can&apos;t read the
          repo.
        </p>
      )}
      {started && <Conversation messages={messages} streaming={chat.streaming} />}
      {view.draft && <Proposal draft={view.draft} />}
      {problem && (
        <p role="status" className="text-muted-foreground">
          {problem}.
        </p>
      )}
      {failed && (
        <p role="alert" className="rounded-md border border-border p-2">
          Claude couldn&apos;t answer: {failed}. Your answers weren&apos;t lost; send them again.
        </p>
      )}
      {started && view.draft && questions.length > 0 && (
        <InterviewQuestions
          draft={view.draft}
          disabled={busy}
          pending={answer.isPending ? answer.variables : undefined}
          onAnswer={(question, text) =>
            answer.mutate({ runId: view.draft!.runId, question, answer: text })
          }
        />
      )}
      {answer.data?.redraft && answer.data.redraft.kind !== "done" && (
        <p role="alert" className="rounded-md border border-border p-2">
          Claude couldn&apos;t redraft: {answer.data.redraft.reason}. Your answers are kept; send
          them when you&apos;re ready.
        </p>
      )}
      {answer.error ? <QueryError error={answer.error} /> : null}
      <Field
        label={
          !started
            ? "Anything Claude should know first (optional)"
            : questions.length > 0
              ? "Anything else, or what to change (optional; your answers go with it)"
              : "Ask Claude for changes"
        }
      >
        <Textarea
          name="message"
          autoComplete="off"
          maxLength={MILESTONE_INTERVIEW_LIMITS.message}
          className="text-base sm:text-sm"
          value={note}
          disabled={chat.sending}
          onChange={(e) => setNote(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void send();
          }}
        />
      </Field>
      {tooLong && (
        <p role="alert">
          That is over {MILESTONE_INTERVIEW_LIMITS.message.toLocaleString("en-US")} characters in
          all: shorten an answer.
        </p>
      )}
      <p className="text-xs text-muted-foreground">
        Each message is one paid Claude turn, within your spend caps. The proposal is a draft:
        nothing is created until you accept it.
      </p>
      {epics > 0 && (
        <p className="text-xs text-muted-foreground">
          Accept creates {count(epics, "epic")} on this milestone and {count(stories, "story")}{" "}
          under them, in Ideas. Nothing builds until you move a ticket on.
          {questions.length > 0 &&
            " Unanswered questions keep Claude's recommendation: accepting takes the proposal as it is."}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" size="sm" className={BUTTON} disabled={!composed || tooLong || busy}>
          {chat.sending
            ? "Claude is answering…"
            : !started
              ? "Start the interview"
              : !note.trim() && answered > 0
                ? "Redraft with my answers"
                : "Send to Claude"}
        </Button>
        {epics > 0 && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={BUTTON}
            disabled={busy}
            onClick={() => accept.mutate()}
          >
            {accept.isPending
              ? "Creating tickets…"
              : `Accept: create ${count(epics, "epic")} and ${count(stories, "story")}`}
          </Button>
        )}
        {view.chat && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className={BUTTON}
            disabled={busy}
            onClick={() => clear.mutate()}
          >
            Start over
          </Button>
        )}
      </div>
      {chat.error ? <QueryError error={chat.error} /> : null}
      {clear.error && <QueryError error={clear.error} />}
      {accept.error ? <QueryError error={accept.error} /> : null}
    </form>
  );
}

const count = (n: number, one: "epic" | "story") =>
  `${n} ${n === 1 ? one : one === "story" ? "stories" : "epics"}`;

/** What an accept just created, shown where the interview was. */
function Accepted({ result }: { result: MilestoneInterviewAcceptResult }) {
  const stories = result.epics.reduce((n, e) => n + e.stories.length, 0);
  return (
    <p role="status" className="rounded-md border border-border bg-background p-2">
      Created {count(result.epics.length, "epic")} and {count(stories, "story")}:{" "}
      {result.epics.map((e) => e.key).join(", ")}. They are in this milestone&apos;s epics below.
    </p>
  );
}

/** An accept that is running, or stopped part way: how far it got and how to finish. */
function Accepting({
  accepting,
  pending,
  clearing,
  error,
  onAccept,
  onClear,
}: {
  accepting: NonNullable<MilestoneInterviewView["accepting"]>;
  pending: boolean;
  clearing: boolean;
  error: unknown;
  onAccept: () => void;
  onClear: () => void;
}) {
  const active = accepting.running || pending;
  return (
    <div className={PANEL}>
      <p role="status">
        {active
          ? `Creating the proposal's tickets: ${accepting.created} of ${accepting.total} so far.`
          : `Accepting stopped part way: ${accepting.created} of ${accepting.total} tickets were created. Accept again to create the rest; none is created twice.`}
      </p>
      {!active && (
        <div className="flex flex-wrap gap-2">
          <Button type="button" size="sm" className={BUTTON} onClick={onAccept}>
            Accept again
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className={BUTTON}
            disabled={clearing}
            onClick={onClear}
          >
            Start over
          </Button>
        </div>
      )}
      {!active && (
        <p className="text-xs text-muted-foreground">
          Start over drops the proposal and keeps the tickets already created.
        </p>
      )}
      {error ? <QueryError error={error} /> : null}
    </div>
  );
}

/** The messages so far and the reply streaming in, newest at the bottom. */
function Conversation({
  messages,
  streaming,
}: {
  messages: NonNullable<MilestoneInterviewView["chat"]>["messages"];
  streaming: { message: string; text: string } | null;
}) {
  const end = useRef<HTMLDivElement>(null);
  const size = messages.length + (streaming?.text.length ?? 0);
  useEffect(() => {
    end.current?.scrollIntoView?.({ block: "nearest" });
  }, [size]);
  return (
    <div
      className="flex max-h-80 flex-col gap-2 overflow-y-auto rounded-md border border-border p-2"
      aria-label="Conversation with Claude"
    >
      {messages.map((m, i) => (
        <Bubble key={`${m.at}-${i}`} mine={m.role === "user"} text={m.text} />
      ))}
      {streaming && (
        <>
          <Bubble mine text={streaming.message} />
          <p
            className="mr-6 whitespace-pre-wrap break-words rounded-md bg-muted p-2"
            role="status"
            aria-live="polite"
          >
            {streaming.text || "Claude is reading the brief and the milestone…"}
          </p>
        </>
      )}
      <div ref={end} />
    </div>
  );
}

function Bubble({ mine, text }: { mine: boolean; text: string }) {
  return (
    <div className={mine ? "ml-6 self-end" : "mr-6"}>
      <p className="sr-only">{mine ? "You:" : "Claude:"}</p>
      <p
        className={`whitespace-pre-wrap break-words rounded-md p-2 ${mine ? "bg-accent" : "bg-muted"}`}
      >
        {text}
      </p>
    </div>
  );
}

/** The draft: the spec so far, folded away, and each proposed epic with its stories. */
function Proposal({ draft }: { draft: MilestoneInterviewDraft }) {
  const { spec, epics, summary } = draft.proposal;
  const stories = milestoneInterviewStoryCount(draft.proposal);
  return (
    <section
      aria-label="Proposal so far"
      className="space-y-2 rounded-md border border-border bg-background p-3"
    >
      <p className="text-xs text-muted-foreground">
        Proposal so far:{" "}
        {epics.length === 0
          ? "no epics yet"
          : `${epics.length} ${epics.length === 1 ? "epic" : "epics"}, ${stories} ${stories === 1 ? "story" : "stories"}`}
      </p>
      <p className="whitespace-pre-wrap break-words">{summary}</p>
      <details>
        <summary className="cursor-pointer">Spec so far</summary>
        <pre className="mt-1 max-h-80 overflow-auto whitespace-pre-wrap break-words text-xs">
          {spec}
        </pre>
      </details>
      {epics.length > 0 && (
        <ol aria-label="Proposed epics" className="space-y-2">
          {epics.map((epic, i) => (
            <li key={i} className="rounded-md border border-border p-2">
              <h4 className="break-words font-medium">
                {i + 1}. {epic.title}
              </h4>
              <p className="break-words text-muted-foreground">{epic.outcome}</p>
              <details className="mt-1">
                <summary className="cursor-pointer">
                  {epic.stories.length} {epic.stories.length === 1 ? "story" : "stories"},{" "}
                  {epic.acceptanceCriteria.length} done-when
                </summary>
                <ul className="mt-1 list-disc space-y-1 break-words pl-5">
                  {epic.acceptanceCriteria.map((c, j) => (
                    <li key={j}>{c}</li>
                  ))}
                </ul>
                <ol className="mt-2 list-decimal space-y-2 break-words pl-5">
                  {epic.stories.map((s, j) => (
                    <li key={j}>
                      <span className="font-medium">{s.title}</span>{" "}
                      <span className="text-xs text-muted-foreground">
                        {s.type} · {s.size}
                      </span>
                      <p>{s.body}</p>
                      <ul className="list-disc pl-5 text-muted-foreground">
                        {s.acceptanceCriteria.map((c, k) => (
                          <li key={k}>{c}</li>
                        ))}
                      </ul>
                    </li>
                  ))}
                </ol>
              </details>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

/**
 * The draft's questions (AI-485): each with Required or Optional, its context, the options with
 * what each does (Claude's pick marked), and a box for Andy's own words. Clicking an option or
 * Answer stores it at once; the last required answer redrafts, which takes a while.
 */
function InterviewQuestions({
  draft,
  disabled,
  pending,
  onAnswer,
}: {
  draft: MilestoneInterviewDraft;
  disabled: boolean;
  /** The answer being stored now, if any. */
  pending: { question: number; answer: string } | undefined;
  onAnswer: (question: number, answer: string) => void;
}) {
  const asked = milestoneInterviewQuestions(draft);
  const requiredOpen = asked.filter((q) => q.required && !q.answer).length;
  // Whether the answer being stored now settles the last required one: then Claude redrafts.
  const redrafting =
    pending !== undefined &&
    milestoneInterviewRedraftDue(
      {
        proposal: draft.proposal,
        answers: [
          ...draft.answers,
          {
            question: asked[pending.question]?.question ?? "",
            answer: pending.answer,
            answeredAt: draft.draftedAt,
            answeredVia: "ui",
          },
        ],
      },
      pending.question,
    );
  return (
    <section aria-label="Claude's questions" className="space-y-2">
      <h4 className="font-medium">Claude&apos;s questions</h4>
      <p className="text-muted-foreground">
        {requiredOpen > 0
          ? `${requiredOpen} required ${requiredOpen === 1 ? "question waits" : "questions wait"} for you. The proposal uses Claude's recommendations; answering the last required one redrafts it with your answers.`
          : "The proposal uses Claude's recommendation where a question is unanswered."}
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
      {pending && (
        <p role="status" aria-live="polite">
          {redrafting
            ? "Claude is redrafting with your answers (10 to 90 seconds)…"
            : "Saving your answer…"}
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
          {index + 1}. {q.question}
        </span>
        <Badge>{q.required ? "Required" : "Optional"}</Badge>
      </p>
      <p className="whitespace-pre-wrap wrap-anywhere text-muted-foreground">{q.context}</p>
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
                <span className="text-xs font-normal wrap-anywhere opacity-80">
                  {o.consequence}
                </span>
              </Button>
            </li>
          );
        })}
      </ul>
      {q.recommendation.reason && (
        <p className="text-xs text-muted-foreground wrap-anywhere">
          Why Claude picks {q.recommendation.answer}: {q.recommendation.reason}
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
          Answer
        </Button>
      </div>
      <p className="text-xs text-muted-foreground wrap-anywhere">
        {q.answer
          ? `Answered: ${q.answer.answer}`
          : `Waiting for you; the proposal uses: ${q.recommendation.answer}`}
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
    <section aria-label="Milestone questions" className="space-y-1">
      <h3 className="px-2 text-xs font-medium text-muted-foreground">
        Milestone questions <span className="tabular-nums">{shown.length}</span>
      </h3>
      <ul className="space-y-0.5">
        {shown.map((w) => (
          <li key={`${w.projectId}-${w.milestoneId}`}>
            <Link
              to="/p/$projectId/m/$milestoneId"
              params={{ projectId: w.projectId, milestoneId: w.milestoneId }}
              className="flex min-h-11 flex-col justify-center rounded-md px-2 py-1 hover:bg-muted sm:min-h-8"
            >
              <span className="min-w-0 truncate text-sm">
                <span className="font-mono text-xs text-muted-foreground">{w.projectKey}:</span>{" "}
                {w.milestoneName}
              </span>
              <span className="text-xs text-muted-foreground">
                {w.open} {w.open === 1 ? "question" : "questions"} from Claude
                {w.requiredOpen > 0 ? `, ${w.requiredOpen} required` : ""}; the draft waits
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
