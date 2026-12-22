import { useState } from "react";
import type { Ticket } from "@andy/contracts";
import { isHeld } from "@andy/domain";
import { AskQuestionForm } from "@/components/AskQuestionForm";
import { useWaitingBreakdownQuestionIds } from "@/components/EpicBreakdown";
import { QuestionCard } from "@/components/QuestionCard";
import { Markdown, InlineMarkdown } from "@/components/Markdown";
import { Loading, QueryError } from "@/components/Status";
import { Badge } from "@/components/ui/badge";
import { ActionButton } from "@/components/ui/action-button";
import { Button } from "@/components/ui/button";
import type { TicketPath } from "@/lib/queries";
import {
  pathOf,
  useAcceptAssumption,
  usePromoteAssumption,
  useReadiness,
  useTicketQuestions,
} from "@/lib/ticket-queries";
import { showsError } from "@/lib/live";
import { scrollIntoViewGently } from "@/lib/motion";

/**
 * The ticket panel's open questions, their history and refine's assumptions. Split from
 * `TicketPage.tsx` (AI-1099).
 */

/**
 * What the Ready checklist still lacks, as one line under the workflow strip (AI-909: no badge or
 * list competing with the strip's button); or why it couldn't be read.
 */
export function ReadinessMissing(path: TicketPath) {
  const dor = useReadiness(path);
  if (showsError(dor))
    return (
      <QueryError error={dor.error} what="the Ready checklist" onRetry={() => void dor.refetch()} />
    );
  if (!dor.data || dor.data.met) return null;
  return (
    <p aria-label="Ready checklist missing" className="text-xs text-muted-foreground">
      Ready checklist still misses: {dor.data.missing.join(", ")}. Refine fills it.
    </p>
  );
}

/**
 * Open questions lead the panel: they are what the ticket waits for. A waiting breakdown's
 * questions sit on its drafted tickets instead (AI-526): here, one line that jumps there.
 */
export function OpenQuestions({ ticket }: { ticket: Ticket }) {
  const path = pathOf(ticket);
  const questions = useTicketQuestions(path);
  const inBreakdown = useWaitingBreakdownQuestionIds(ticket);
  const open = (questions.data ?? []).filter((q) => q.status === "open");
  if (showsError(questions))
    return (
      <QueryError
        error={questions.error}
        what="the questions"
        onRetry={() => void questions.refetch()}
      />
    );
  const own = open.filter((q) => !inBreakdown.has(q.id));
  const drafted = open.length - own.length;
  if (open.length === 0) return null;
  return (
    <section id="questions" aria-label="Open questions" className="scroll-mt-16 space-y-2">
      {drafted > 0 && (
        <p className="flex flex-wrap items-center gap-2 text-sm">
          <Badge variant="attention">
            {drafted} {drafted === 1 ? "question" : "questions"}
          </Badge>
          <span>on the drafted tickets wait for you.</span>
          <a
            href="#breakdown"
            onClick={(e) => {
              e.preventDefault();
              const el = document.getElementById("breakdown");
              if (el) scrollIntoViewGently(el, { block: "start" });
            }}
            className="underline underline-offset-2"
          >
            Answer them on the breakdown
          </a>
        </p>
      )}
      {own.map((q) => (
        <QuestionCard key={q.id} question={q} />
      ))}
    </section>
  );
}

/** Answered and dropped questions, and asking a new one; open ones lead the panel. */
export function Questions({ ticket }: { ticket: Ticket }) {
  const path = pathOf(ticket);
  const questions = useTicketQuestions(path);
  // AI-526: a waiting breakdown shows its answered questions on its drafted tickets.
  const inBreakdown = useWaitingBreakdownQuestionIds(ticket);
  const closed = (questions.data ?? []).filter(
    (q) => q.status !== "open" && !inBreakdown.has(q.id),
  );
  // Withdrawn questions (an earlier draft's, a decided plan's) are history: hidden by default.
  const [showWithdrawn, setShowWithdrawn] = useState(false);
  const withdrawn = closed.filter((q) => q.status === "withdrawn").length;
  const shown = showWithdrawn ? closed : closed.filter((q) => q.status !== "withdrawn");
  return (
    <section aria-label="Questions" className="space-y-2">
      <h3 className="heading-section">Questions</h3>
      {questions.isPending && <Loading />}
      {shown.map((q) => (
        <QuestionCard key={q.id} question={q} />
      ))}
      {withdrawn > 0 && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-11 text-muted-foreground sm:h-8"
          aria-expanded={showWithdrawn}
          onClick={() => setShowWithdrawn((v) => !v)}
        >
          {showWithdrawn
            ? `Hide ${withdrawn} withdrawn`
            : `Show ${withdrawn} withdrawn ${withdrawn === 1 ? "question" : "questions"}`}
        </Button>
      )}
      <AskQuestionForm {...path} />
    </section>
  );
}

/**
 * What refine decided without asking (ADR-0075): one click makes any of them a question. A held
 * gap (AI-75) keeps the ticket out of Ready until it is asked or accepted.
 */
export function Assumptions({ ticket }: { ticket: Ticket }) {
  const promote = usePromoteAssumption(pathOf(ticket));
  const accept = useAcceptAssumption(pathOf(ticket));
  const canPromote = ticket.stage === "backlog" || ticket.stage === "ready";
  if (ticket.refineAssumptions.length === 0) return null;
  return (
    <section aria-label="Assumptions" className="space-y-2">
      <h3 className="heading-section">Assumptions</h3>
      <ul className="space-y-2">
        {ticket.refineAssumptions.map((a) => (
          <li key={a.id} className="space-y-1 rounded-md border border-border p-3 text-sm">
            <Markdown>{a.text}</Markdown>
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <InlineMarkdown>{a.question}</InlineMarkdown>
              {a.demotedBy && <Badge variant="attention">Over the question cap</Badge>}
              {isHeld(a) && <Badge variant="attention">Holds the ticket</Badge>}
              {a.status !== "assumed" && <Badge>{a.status}</Badge>}
              {a.status === "assumed" && canPromote && (
                <ActionButton
                  mutation={promote}
                  variables={a.id}
                  pending="Asking…"
                  done={false}
                  size="sm"
                  variant="outline"
                >
                  Ask me instead
                </ActionButton>
              )}
              {isHeld(a) && ticket.stage === "backlog" && (
                <ActionButton
                  mutation={accept}
                  variables={a.id}
                  pending="Accepting…"
                  done={false}
                  size="sm"
                  variant="outline"
                >
                  Accept as an assumption
                </ActionButton>
              )}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
