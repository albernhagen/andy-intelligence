import type { Question, WaitingEpicBreakdown } from "@andy/contracts";
import { useIsMutating } from "@tanstack/react-query";
import { EpicBreakdownPanel } from "@/components/EpicBreakdown";
import { QueryError } from "@/components/Status";
import { TicketKey } from "@/components/TicketKey";
import { StageBadge, TypeMarker } from "@/components/TicketMarkers";
import { InlineMarkdown } from "@/components/Markdown";
import type { InboxCard } from "@/lib/needs-you";
import { answerKey } from "@/lib/queries";
import { useTicketByRef } from "@/lib/ticket-queries";
import { InboxQuestion } from "./InboxQuestion";

/**
 * AI-535: the inbox's one row for an epic whose breakdown waits, settled in place. The detail pane
 * shows the epic panel's breakdown (its questions on the drafted tickets, Approve and Send back),
 * so Andy never leaves the inbox. Any other open question on the epic, one the breakdown didn't
 * ask, follows it. Approving or sending back drops the row; the list then picks the next one.
 */
export function InboxBreakdown({
  waiting,
  card,
  projectName,
}: {
  waiting: WaitingEpicBreakdown;
  /** The epic's own inbox card (its open questions), folded into this row. */
  card: InboxCard | undefined;
  projectName?: string;
}) {
  const read = useTicketByRef(waiting.projectId, waiting.epicKey);
  const epic = card?.ticket ?? read.data;
  const asked = new Set(waiting.breakdown.questionIds);
  const others = (card?.questions ?? []).filter((q) => !asked.has(q.id));
  const label = `${waiting.epicKey}: ${waiting.epicTitle}`;
  return (
    <article aria-label={label} className="space-y-3">
      <header className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
        {projectName && <span>{projectName}</span>}
        <TypeMarker type="epic" />
        <TicketKey
          ticketKey={waiting.epicKey}
          projectId={waiting.projectId}
          navOpen
          className="font-mono text-xs text-foreground max-sm:inline-flex max-sm:min-h-11 max-sm:items-center"
        />
        {epic && <StageBadge stage={epic.stage} archived={epic.archived} />}
        <span>Breakdown waiting for you</span>
      </header>
      <h3 className="text-lg font-semibold">
        <InlineMarkdown noLinks>{waiting.epicTitle}</InlineMarkdown>
      </h3>
      {epic ? (
        <EpicBreakdownPanel ticket={epic} />
      ) : read.error ? (
        <QueryError error={read.error} what="the epic" onRetry={() => void read.refetch()} />
      ) : (
        <p role="status" className="text-sm text-muted-foreground">
          Loading the breakdown…
        </p>
      )}
      {others.length > 0 && <OtherQuestions epicId={waiting.epicId} label={label} list={others} />}
    </article>
  );
}

/** The epic's open questions the breakdown didn't ask, answered here as on a ticket's row. */
function OtherQuestions({
  epicId,
  label,
  list,
}: {
  epicId: string;
  label: string;
  list: Question[];
}) {
  const locked = useIsMutating({ mutationKey: answerKey(epicId) }) > 0;
  return (
    <section aria-label="Other questions on this epic" className="space-y-1">
      <h4 className="heading-group">Other questions on this epic</h4>
      <ul className="divide-y divide-border">
        {list.map((q) => (
          <InboxQuestion key={q.id} question={q} locked={locked} ticketLabel={label} />
        ))}
      </ul>
    </section>
  );
}
