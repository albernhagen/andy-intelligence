import { useEffect, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import {
  MILESTONE_INTERVIEW_LIMITS,
  milestoneInterviewQuestions,
  milestoneInterviewStoryCount,
  type MilestoneInterviewAcceptResult,
  type MilestoneInterviewDraft,
  type MilestoneInterviewEpic,
  type MilestoneInterviewView,
} from "@andy/contracts";
import { QueryError } from "@/components/Status";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/input";
import { InterviewQuestions } from "@/components/MilestoneInterviewQuestions";
import {
  useAcceptMilestoneInterview,
  useAnswerMilestoneInterview,
  useClearMilestoneInterview,
  useMilestoneInterview,
  useSendMilestoneInterview,
} from "@/lib/milestone-interview-queries";
import { Markdown, InlineMarkdown } from "@/components/Markdown";
import { MarkdownTextarea } from "@/components/MarkdownTextarea";
import { draftedTicketRow } from "@/components/tickets/DraftedTicketRow";
import { TicketRows } from "@/components/tickets/TicketRows";
import { WhatWhyHow } from "@/components/tickets/WhatWhyHow";

/**
 * A milestone's interview with Claude (AI-434, ADR-0181), on the milestone's page: Claude asks
 * about the milestone a round at a time, and every round shows the spec so far and the epics and
 * stories Claude proposes. Its questions (AI-485, ADR-0191) are decisions, required or optional,
 * each with options and Claude's pick, which the proposal already uses: Andy answers them one at a
 * time, here or from the inbox, and the last required answer redrafts with every answer (AI-863:
 * each answer shows at once and saves in the background; the redraft streams like a message). The proposal is a draft until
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
          hash="models"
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
  // AI-863: once the answers that made a redraft due are stored, it runs as a streamed turn.
  const answer = useAnswerMilestoneInterview(projectId, milestoneId, () => {
    void chat.send(REDRAFT_MESSAGE);
  });
  const [note, setNote] = useState("");
  const messages = view.chat?.messages ?? [];
  const started = messages.length > 0 || chat.streaming !== null;
  // AI-863: questions stay open while answers save; only a turn, start-over or accept locks them.
  const locked = chat.sending || clear.isPending || accept.isPending;
  // Sending, accepting or starting over waits for every answer to be stored first.
  const busy = locked || answer.saving > 0;
  const failed = chat.result && chat.result.kind !== "done" ? chat.result.reason : null;
  const problem = chat.result?.kind === "done" ? chat.result.draftProblem : null;
  const draft = view.draft;
  const questions = draft?.proposal.questions ?? [];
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
          Claude asks about this milestone a round at a time, then proposes its epics and tickets.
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
      {started && draft && questions.length > 0 && (
        <InterviewQuestions
          draft={draft}
          disabled={locked}
          saving={answer.saving}
          redrafting={chat.sending && chat.streaming?.message === REDRAFT_MESSAGE}
          onAnswer={(question, text) =>
            answer.mutate({ runId: draft.runId, question, answer: text })
          }
        />
      )}
      {answer.saveError ? <QueryError error={answer.saveError} /> : null}
      <Field
        label={
          !started
            ? "Anything Claude should know first (optional)"
            : questions.length > 0
              ? "Anything else, or what to change (optional; your answers go with it)"
              : "Ask Claude for changes"
        }
      >
        <MarkdownTextarea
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
          Accept creates {count(epics, "epic")} on this milestone and {count(stories, "ticket")}{" "}
          under them. Tickets that meet the Ready checklist go to Ready, where auto-build takes
          them; the rest go to Up next for auto-refine.
          {questions.length > 0 &&
            " Unanswered questions keep Claude's recommendation: accepting takes the proposal as it is."}
        </p>
      )}
      {started && draft && epics > 0 && !chat.sending && (
        <NextStep
          requiredOpen={
            milestoneInterviewQuestions(draft).filter((q) => q.required && !q.answer).length
          }
          unanswered={milestoneInterviewQuestions(draft).filter((q) => !q.answer).length}
          answered={answered}
        />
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
              : answered > 0
                ? `Accept without my answers: create ${count(epics, "epic")} and ${count(stories, "ticket")}`
                : `Accept: create ${count(epics, "epic")} and ${count(stories, "ticket")}`}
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

/**
 * The one next move on a draft (AI-863): Andy asked whether to press Answer on each question
 * before accepting. A click on an option saves it; answers reach the proposal only through a
 * redraft, so this says which of answer, redraft or accept comes next and what Accept takes now.
 */
function NextStep({
  requiredOpen,
  unanswered,
  answered,
}: {
  requiredOpen: number;
  unanswered: number;
  answered: number;
}) {
  const text =
    requiredOpen > 0
      ? `Next: answer ${requiredOpen === 1 ? "the required question" : `the ${requiredOpen} required questions`} above (a click on an option saves it). The last one redrafts the proposal with your answers. Accepting now takes Claude's picks.`
      : answered > 0
        ? `Next: Redraft with my answers, so the proposal uses your ${answered === 1 ? "answer" : `${answered} answers`}. Accepting now leaves ${answered === 1 ? "it" : "them"} out.`
        : unanswered > 0
          ? `Next: accept, or answer the optional ${unanswered === 1 ? "question" : "questions"} and redraft first. Unanswered questions keep Claude's pick.`
          : "Next: accept to create the epics and tickets, or send a note to change them.";
  return (
    <p role="status" className="rounded-md border border-border bg-background p-2 font-medium">
      {text}
    </p>
  );
}

const count = (n: number, one: "epic" | "ticket") =>
  `${n} ${n === 1 ? one : one === "ticket" ? "tickets" : "epics"}`;

/** What an accept just created, shown where the interview was. */
function Accepted({ result }: { result: MilestoneInterviewAcceptResult }) {
  // AI-893: a queued accept returns before its tickets exist; the epics list below has them.
  if (result.queued) {
    return (
      <p role="status" className="rounded-md border border-border bg-background p-2">
        Accepted. The tickets are created in the background and show in this milestone&apos;s epics
        below as they land.
      </p>
    );
  }
  const stories = result.epics.reduce((n, e) => n + e.stories.length, 0);
  return (
    <p role="status" className="rounded-md border border-border bg-background p-2">
      Created {count(result.epics.length, "epic")} and {count(stories, "ticket")}:{" "}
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
          ? `Creating the proposal's tickets in the background: ${accepting.created} of ${accepting.total} so far. You can leave this page.`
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
      <Markdown breaks className={`break-words rounded-md p-2 ${mine ? "bg-accent" : "bg-muted"}`}>
        {text}
      </Markdown>
    </div>
  );
}

/**
 * The draft (AI-637): the milestone's What/Why/How first, then the spec and draft notes folded
 * away, then each proposed epic (title, outcome, done-when folded) with its stories as scannable
 * rows (`TicketRows`) that open to their body and checks. A draft written before overviews leads
 * with its summary instead.
 */
function Proposal({ draft }: { draft: MilestoneInterviewDraft }) {
  const { spec, epics, summary, overview } = draft.proposal;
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
          : `${epics.length} ${epics.length === 1 ? "epic" : "epics"}, ${stories} ${stories === 1 ? "ticket" : "tickets"}`}
      </p>
      <WhatWhyHow overview={overview} label="Milestone overview" />
      {overview ? (
        <details>
          <summary className="flex min-h-11 cursor-pointer items-center text-xs font-medium text-muted-foreground sm:min-h-8">
            Draft notes: the shape of the breakdown and what is still open
          </summary>
          <Markdown breaks className="pb-1">
            {summary}
          </Markdown>
        </details>
      ) : (
        <Markdown breaks>{summary}</Markdown>
      )}
      <details>
        <summary className="flex min-h-11 cursor-pointer items-center text-xs font-medium text-muted-foreground sm:min-h-8">
          Spec so far
        </summary>
        <pre className="mt-1 max-h-80 overflow-auto whitespace-pre-wrap break-words text-xs">
          {spec}
        </pre>
      </details>
      {epics.length > 0 && (
        <ol aria-label="Proposed epics" className="space-y-3">
          {epics.map((epic, i) => (
            <ProposedEpic key={i} epic={epic} index={i} />
          ))}
        </ol>
      )}
    </section>
  );
}

/** One proposed epic: its title and outcome, done-when folded, its stories as rows. */
function ProposedEpic({ epic, index }: { epic: MilestoneInterviewEpic; index: number }) {
  const rows = epic.stories.map((s, j) =>
    draftedTicketRow({ id: `e${index}-s${j}`, ticket: s, index: j, siblings: epic.stories }),
  );
  return (
    <li
      aria-label={`${index + 1}. ${epic.title}`}
      className="space-y-2 rounded-md border border-border p-2"
    >
      <h4 className="break-words font-medium">
        <span className="font-mono text-xs text-muted-foreground tabular-nums">{index + 1}.</span>{" "}
        {epic.title}
      </h4>
      <Markdown breaks className="text-muted-foreground">
        {epic.outcome}
      </Markdown>
      <details>
        <summary className="flex min-h-11 cursor-pointer items-center text-xs font-medium text-muted-foreground sm:min-h-8">
          Done when ({epic.acceptanceCriteria.length})
        </summary>
        <ul className="mt-1 list-disc space-y-1 break-words pl-5">
          {epic.acceptanceCriteria.map((c, j) => (
            <li key={j}>
              <InlineMarkdown>{c}</InlineMarkdown>
            </li>
          ))}
        </ul>
      </details>
      <TicketRows rows={rows} label={`Tickets of ${index + 1}. ${epic.title}`} />
    </li>
  );
}
