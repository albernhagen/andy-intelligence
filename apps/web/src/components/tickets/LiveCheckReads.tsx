import type { LiveCheckRead, Ticket } from "@andy/contracts";
import { useTicketSave } from "@/components/InlineEdit";
import { Button } from "@/components/ui/button";

/** The section's title, as the timeline and MCP name it. */
export const LIVE_CHECK_TITLE = "Live check";

const READ_LABELS: Record<LiveCheckRead["kind"], (r: LiveCheckRead) => string> = {
  ticket: (r) => `Ticket ${r.id}, its pull request and its latest agent tasks`,
  pull_request: (r) => `Pull request #${r.id} of ${r.project}`,
  workflow_run: (r) => `Workflow run ${r.id} of ${r.project}`,
  agent_task: (r) => `Agent task ${r.id} of ${r.project}`,
};

/** One thing a live check reads, in words. */
export const readLabel = (read: LiveCheckRead): string => READ_LABELS[read.kind](read);

/**
 * AI-1468 (ADR-0733): that this ticket is a live check, what the platform reads for it, and the
 * way back to a build when it turns out to need a change. Saves at once, with Undo in the toast.
 */
export function LiveCheckReads({ ticket: t }: { ticket: Ticket }) {
  const s = useTicketSave(t, LIVE_CHECK_TITLE);
  if (!t.liveCheck) return null;
  return (
    <section aria-label={LIVE_CHECK_TITLE} className="space-y-2">
      <h3 className="heading-section">{LIVE_CHECK_TITLE}</h3>
      <p className="max-w-prose text-xs text-muted-foreground">
        This ticket asks what really happened. A read-only agent task answers it from what is listed
        here; it opens no pull request.
      </p>
      <ul className="list-disc space-y-1 pl-5 text-sm">
        {t.liveCheck.reads.map((r) => (
          <li key={`${r.kind}:${r.project}:${r.id}`} className="break-words">
            {readLabel(r)}
          </li>
        ))}
      </ul>
      <Button
        size="sm"
        variant="outline"
        disabled={s.pending}
        onClick={() => s.save({ liveCheck: null })}
      >
        Make it a build
      </Button>
      {s.error}
    </section>
  );
}
