import type { Ticket } from "@andy/contracts";
import { needsYouAction, needsYouAdvice, type InboxHandChecks } from "@andy/domain";
import { Markdown } from "@/components/Markdown";
import { doneMove } from "@/components/NeedsYouWhy";
import { TicketKey } from "@/components/TicketKey";
import { ActionButton } from "@/components/ui/action-button";
import { useProjects } from "@/lib/queries";
import { useMoveTicket } from "@/lib/ticket-queries";

/**
 * AI-1511: a project's hand checks, the detail of their one inbox row: each step with its ticket
 * and its own Move to Done, so one tried step leaves and the others stay.
 */
export function HandChecks({
  handChecks,
  projectName,
  onTry,
}: {
  handChecks: InboxHandChecks;
  projectName: string;
  /** A step's Move to Done was pressed: the row may get another id once the step leaves. */
  onTry?: () => void;
}) {
  return (
    <article aria-label={`${projectName}: ${handChecks.title}`} className="space-y-3">
      <p className="text-sm text-muted-foreground">{projectName}</p>
      <h3 className="text-lg font-semibold">{handChecks.title}</h3>
      <p className="text-sm text-muted-foreground">{handChecks.line}</p>
      <ul aria-label="Things to try" className="divide-y divide-border">
        {handChecks.tickets.map((t) => (
          <HandCheck key={t.id} ticket={t} onTry={onTry} />
        ))}
      </ul>
    </article>
  );
}

/** One step: its ticket, the whole step (a ticket's title may be cut) and Move to Done. */
function HandCheck({ ticket, onTry }: { ticket: Ticket; onTry: (() => void) | undefined }) {
  const move = useMoveTicket({ projectId: ticket.projectId, ticketId: ticket.id });
  const project = useProjects().data?.find((p) => p.id === ticket.projectId);
  const advice = needsYouAdvice(ticket);
  const action = advice && needsYouAction(advice, null);
  return (
    <li aria-label={`${ticket.key}: ${ticket.title}`} className="space-y-2 py-3 text-sm">
      <TicketKey
        ticketKey={ticket.key}
        projectId={ticket.projectId}
        className="font-mono text-xs max-sm:inline-flex max-sm:min-h-11 max-sm:items-center"
      />
      <Markdown breaks className="wrap-anywhere">
        {advice?.reason ?? ticket.title}
      </Markdown>
      {action?.kind === "move" && (
        <div className="flex flex-wrap items-center gap-2">
          <ActionButton
            mutation={move}
            variables={doneMove(ticket, (project?.deployKind ?? "none") !== "none")}
            pending="Moving…"
            done={false}
            size="sm"
            variant="outline"
            className="max-sm:h-11 max-sm:w-full"
            onClickCapture={onTry}
            aria-label={`${action.label}: ${ticket.key}`}
          >
            {action.label}
          </ActionButton>
        </div>
      )}
    </li>
  );
}
