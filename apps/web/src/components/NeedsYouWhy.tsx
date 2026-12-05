import { Link } from "@tanstack/react-router";
import { ExternalLink } from "lucide-react";
import type { Ticket } from "@andy/contracts";
import { linkedPullRequest, needsYouAdvice, needsYouLinks } from "@andy/domain";
import { QueryError } from "@/components/Status";
import { Button } from "@/components/ui/button";
import {
  isActiveRun,
  useEvents,
  useMoveTicket,
  useProjects,
  useRuns,
  useStartRun,
} from "@/lib/queries";
import { InlineMarkdown, Markdown } from "@/components/Markdown";

/** The steps the ticket's start route takes (`STARTABLE_STEPS`). */
const startable = (step: string | null): step is "refine" | "plan" | "build" =>
  step === "refine" || step === "plan" || step === "build";

/**
 * Why the ticket needs Andy, and what to do: a failed agent task (AI-444, ADR-0177) or a system
 * flag (AI-473, ADR-0189). A failed task shows its own reason, links to the task and its log, and
 * a restart; a platform failure (the agent never ran) says so and offers no restart. A system flag
 * shows its note and, where one move settles it (out of Verifying), that move as a button. Each
 * links to where it is settled (AI-505): the PR for a cause on the PR, the task's log. Open
 * questions are their own ask, shown by the question cards. The text is plain text only.
 */
export function NeedsYouWhy({ ticket }: { ticket: Ticket }) {
  const path = { projectId: ticket.projectId, ticketId: ticket.id };
  const runs = useRuns(path).data;
  const start = useStartRun(path);
  const move = useMoveTicket(path);
  const events = useEvents(path).data ?? [];
  const repos = useProjects().data?.find((p) => p.id === ticket.projectId)?.repos ?? [];
  const advice = needsYouAdvice(ticket);
  // Open questions and a waiting plan have their own cards on the ticket.
  if (!advice || advice.cause === "questions" || advice.cause === "plan_review") return null;
  const links = needsYouLinks(advice, linkedPullRequest(events, repos));
  const step = advice.step;
  const inFlight = runs?.some(isActiveRun) ?? false;
  return (
    <section
      aria-label="Why it needs you"
      className="space-y-2 rounded-md border border-attention/60 bg-attention/15 p-3 text-sm"
    >
      <p className="font-medium">
        <InlineMarkdown>{advice.headline}</InlineMarkdown>
      </p>
      {advice.reason && (
        <Markdown breaks className="wrap-anywhere">
          {advice.reason}
        </Markdown>
      )}
      <p className="text-muted-foreground">
        <span className="font-medium text-foreground">What to do: </span>
        <InlineMarkdown>{advice.nextStep}</InlineMarkdown>
      </p>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        {!advice.platform && advice.kind === "task_failed" && startable(step) && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={start.isPending || inFlight}
            onClick={() => start.mutate({ step })}
          >
            Start {step} task again
          </Button>
        )}
        {advice.move === "done" && ticket.stage === "verifying" && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={move.isPending}
            onClick={() =>
              move.mutate({
                to: "done",
                force: false,
                reason: "Moved to Done from the Needs-you box",
              })
            }
          >
            Move to Done
          </Button>
        )}
        {advice.runId && (
          <Link
            to="/p/$projectId/runs/$runId"
            params={{ projectId: ticket.projectId, runId: advice.runId }}
            className="underline underline-offset-2"
          >
            Open the task
          </Link>
        )}
        {links.map((l) => (
          <a
            key={l.url}
            href={l.url}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 underline underline-offset-2"
          >
            {l.label}
            <ExternalLink aria-hidden className="size-3.5" />
          </a>
        ))}
      </div>
      {start.error && <QueryError error={start.error} />}
      {move.error && <QueryError error={move.error} />}
    </section>
  );
}
