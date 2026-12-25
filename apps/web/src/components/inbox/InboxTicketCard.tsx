import { useState } from "react";
import { TicketKey } from "@/components/TicketKey";
import { useIsMutating, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { Question } from "@andy/contracts";
import { needsYouAdvice, type InboxRollout } from "@andy/domain";
import { AttentionBadge } from "@/components/AttentionBadge";
import { NeedsYouWhy } from "@/components/NeedsYouWhy";
import { StageBadge, TypeMarker } from "@/components/TicketMarkers";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
import { toast } from "@/components/ui/toast";
import { errorText } from "@/lib/api";
import type { InboxCard } from "@/lib/needs-you";
import type { ProjectSettingsSectionId } from "@/lib/project-settings-sections";
import { answerKey, useAnswerQuestion } from "@/lib/queries";
import { answerChoices, InboxQuestion } from "./InboxQuestion";
import { askedQuestions, questionAnchor } from "@/components/BreakdownDraft";
import { useWaitingBreakdowns } from "@/components/EpicBreakdown";
import { InlineMarkdown } from "@/components/Markdown";

/** The project's Platform files settings section, where the rollout view is (AI-1058). */
const PLATFORM_FILES: ProjectSettingsSectionId = "baseline";

/** AI-1055: the sibling tickets' questions merged into this one, as the inbox shows them. */
const alsoAskedOn = (card: InboxCard, questionId: string) =>
  (card.alsoAsked?.[questionId] ?? []).map((s) => ({
    questionId: s.question.id,
    ticket: s.ticket?.key ?? "another ticket",
  }));

/** Each question's first key: choices are numbered on from the question before. */
function firstKeys(questions: Question[]): number[] {
  const keys: number[] = [];
  let next = 1;
  for (const q of questions) {
    keys.push(next);
    next += answerChoices(q).length;
  }
  return keys;
}

/**
 * The picked ticket in the inbox (AI-371: the detail beside the list): where it sits, its title,
 * then its open questions, or why it is flagged when it has none. Each choice shows the key that
 * focuses it, numbered across the ticket. "Take recommended" is the screen's one primary
 * action, in the footer. `only` shows just the first question (the phone's one decision).
 */
export function InboxTicketCard({
  card,
  projectName,
  projectNames,
  only,
}: {
  card: InboxCard;
  /** "Ops", shown first in the location line. */
  projectName?: string | undefined;
  /** AI-1058: a rollout row's project names, by project id. */
  projectNames?: Record<string, string> | undefined;
  only?: boolean | undefined;
}) {
  const { ticket } = card;
  // One lock per card: a single answer or "Take recommended", never both at once.
  const answering = useIsMutating({ mutationKey: answerKey(card.ticketId) }) > 0;
  const [acceptingAll, setAcceptingAll] = useState(false);
  const locked = answering || acceptingAll;
  const label = ticket ? `${ticket.key}: ${ticket.title}` : "Ticket";
  const questions = only ? card.questions.slice(0, 1) : card.questions;
  const keys = firstKeys(questions);
  const about = useBreakdownAbout(card);
  return (
    <article aria-label={label} className="flex min-h-full flex-col">
      <header className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
        {projectName && <span>{projectName}</span>}
        {ticket && <TypeMarker type={ticket.type} />}
        {ticket && (
          <TicketKey
            ticketKey={ticket.key}
            projectId={card.projectId}
            navOpen
            className="font-mono text-xs text-foreground max-sm:inline-flex max-sm:min-h-11 max-sm:items-center"
          />
        )}
        {ticket && <StageBadge stage={ticket.stage} archived={ticket.archived} />}
        {ticket && <AttentionBadge ticket={ticket} />}
        {!ticket && (
          <Link
            to="/p/$projectId/t/$ticketRef"
            params={{ projectId: card.projectId, ticketRef: card.ticketId }}
            data-nav-open
            className="ml-auto inline-flex items-center text-foreground underline-offset-2 hover:underline max-sm:min-h-11"
          >
            Open ticket
          </Link>
        )}
      </header>
      {ticket && (
        <h3 className="mt-3 text-lg font-semibold">
          <InlineMarkdown noLinks>{ticket.title}</InlineMarkdown>
        </h3>
      )}
      <RolloutProjects rollout={card.rollout} names={projectNames} />
      {questions.length > 0 ? (
        <ul className="mt-1 flex-1 divide-y divide-border">
          {questions.map((q, i) => (
            <InboxQuestion
              key={q.id}
              question={q}
              locked={locked}
              firstKey={keys[i]}
              ticketLabel={label}
              about={about(q)}
              alsoAskedOn={alsoAskedOn(card, q.id)}
            />
          ))}
        </ul>
      ) : ticket && needsYouAdvice(ticket) ? (
        // AI-444, AI-473: why it was flagged and what to do, with the ticket page's actions.
        <div className="mt-3 flex-1">
          <NeedsYouWhy ticket={ticket} chat={false} />
        </div>
      ) : (
        <p className="mt-3 flex flex-1 items-start gap-2 text-muted-foreground">
          <Badge variant="attention">Needs you</Badge>
          No reason stored: the ticket's timeline has the note.
        </p>
      )}
      <footer className="mt-4 flex flex-wrap items-center gap-3 border-t border-border pt-3">
        <p className="flex items-center gap-1 text-xs text-muted-foreground max-sm:hidden">
          <Kbd>J</Kbd>
          <Kbd>K</Kbd> move · <Kbd>1</Kbd>–<Kbd>9</Kbd> pick · <Kbd>Enter</Kbd> choose
        </p>
        <AcceptAllSuggested
          card={card}
          questions={questions}
          label={label}
          locked={locked}
          onBusy={setAcceptingAll}
        />
      </footer>
    </article>
  );
}

/**
 * AI-1058: a platform rollout's row lists every project whose ticket for it needs you, with why,
 * and links to that ticket and to the project's Platform files settings. The questions and reason
 * below are the first project's.
 */
export function RolloutProjects({
  rollout,
  names,
}: {
  rollout: InboxRollout | undefined;
  names: Record<string, string> | undefined;
}) {
  if (!rollout) return null;
  return (
    <section className="mt-3 space-y-1 text-sm">
      <p className="text-muted-foreground">
        {rollout.projects.length} projects need you for this platform change. Below: the first
        one&apos;s ticket.
      </p>
      <ul aria-label={`${rollout.title} projects`} className="divide-y divide-border">
        {rollout.projects.map((p) => (
          <li key={p.ticketId} className="space-y-0.5 py-1">
            <div className="flex flex-wrap items-baseline gap-2">
              <span className="font-medium">{names?.[p.projectId] ?? p.projectId}</span>
              {p.ticketKey && (
                <TicketKey
                  ticketKey={p.ticketKey}
                  projectId={p.projectId}
                  className="font-mono text-xs"
                />
              )}
              <Link
                to="/p/$projectId/settings"
                params={{ projectId: p.projectId }}
                hash={PLATFORM_FILES}
                className="text-xs underline underline-offset-2"
              >
                Platform files
              </Link>
            </div>
            <p className="text-xs text-muted-foreground wrap-anywhere">{p.cause}</p>
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * AI-526: for a question a waiting epic breakdown asked, which drafted tickets it changes and a
 * link to it on the epic's breakdown, where it sits beside them. Null for any other question.
 */
function useBreakdownAbout(card: InboxCard): (q: Question) => React.ReactNode {
  const { shown } = useWaitingBreakdowns(card.projectId);
  const waiting = shown.find((w) => w.epicId === card.ticketId);
  if (!waiting) return () => null;
  const asked = askedQuestions(waiting.breakdown, []);
  const titles = waiting.breakdown.proposal.tickets.map((t) => t.title);
  return (q) => {
    const a = asked.find((x) => x.id === q.id);
    if (!a) return null;
    const on = [a.home, ...a.others].filter((i): i is number => i !== null);
    return (
      <p className="text-sm text-muted-foreground wrap-anywhere">
        {on.length === 0
          ? "About the whole drafted epic. "
          : `Its wording names drafted ${on.length === 1 ? "ticket" : "tickets"} ${on.map((i) => `${i + 1}. ${titles[i] ?? "?"}`).join("; ")} (read from the text, so check it). `}
        <Link
          to="/p/$projectId/t/$ticketRef"
          params={{ projectId: card.projectId, ticketRef: waiting.epicKey }}
          hash={questionAnchor(q.id)}
          className="text-foreground underline underline-offset-2"
        >
          See it on the draft
        </Link>
      </p>
    );
  };
}

/** Answers every shown question that has a suggestion, in order; stops at the first error. */
function AcceptAllSuggested(props: {
  card: InboxCard;
  questions: Question[];
  label: string;
  locked: boolean;
  onBusy: (busy: boolean) => void;
}) {
  const { card, questions, label, locked, onBusy } = props;
  const queryClient = useQueryClient();
  const answer = useAnswerQuestion(card.ticketId, { refetch: false });
  const [error, setError] = useState<unknown>(null);
  const suggested = questions.filter((q) => q.suggestedAnswer);
  if (suggested.length === 0) return null;

  async function acceptAll() {
    onBusy(true);
    setError(null);
    let done = 0;
    try {
      for (const q of suggested) {
        // AI-1055: one question each; a sibling's own suggestion may differ (R-AI-1055).
        // eslint-disable-next-line no-restricted-syntax -- answers each question in turn, one refetch after: the card shows busy, the error and a toast
        await answer.mutateAsync({ questionId: q.id, answer: q.suggestedAnswer ?? "" });
        done++;
      }
    } catch (e) {
      setError(e);
    } finally {
      onBusy(false);
      // One refetch for the whole batch, not awaited (AI-898).
      if (done > 0) void queryClient.invalidateQueries();
      // The API can't withdraw an answer, so no Undo (AI-371).
      if (done > 0)
        toast({
          title: `Answered ${label}`,
          description: `${done} recommended ${done === 1 ? "answer" : "answers"} taken`,
        });
    }
  }

  return (
    <>
      {error !== null && (
        <p role="alert" className="basis-full text-sm text-destructive">
          {errorText(error)}
        </p>
      )}
      {/* The screen's one primary action (design.md). */}
      <Button
        type="button"
        size="sm"
        className="ml-auto h-11 whitespace-nowrap max-sm:w-full sm:h-8"
        disabled={locked}
        onClick={acceptAll}
      >
        Take recommended ({suggested.length})
      </Button>
    </>
  );
}
