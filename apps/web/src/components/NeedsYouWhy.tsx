import { Link } from "@tanstack/react-router";
import type { Ticket } from "@andy/contracts";
import { needsYouAdvice } from "@andy/domain";
import { httpsHref } from "@/components/Runs";
import { QueryError } from "@/components/Status";
import { Button } from "@/components/ui/button";
import { isActiveRun, useRuns, useStartRun } from "@/lib/queries";

/** The steps the ticket's start route takes (`STARTABLE_STEPS`). */
const startable = (step: string): step is "refine" | "plan" | "build" =>
  step === "refine" || step === "plan" || step === "build";

/**
 * Why a failed agent task flagged the ticket, and what to do (AI-444, ADR-0177): the task's own
 * reason, links to the task and its log, and the next step. A platform failure (the agent never
 * ran) says so and offers no restart: starting it again won't help. The reason is untrusted
 * agent text: plain text only.
 */
export function NeedsYouWhy({ ticket }: { ticket: Ticket }) {
  const path = { projectId: ticket.projectId, ticketId: ticket.id };
  const runs = useRuns(path).data;
  const start = useStartRun(path);
  const advice = needsYouAdvice(ticket);
  if (!advice) return null;
  const log = httpsHref(advice.logUrl ?? undefined);
  const step = advice.step;
  const inFlight = runs?.some(isActiveRun) ?? false;
  return (
    <section
      aria-label="Why it needs you"
      className="space-y-2 rounded-md border border-attention/60 bg-attention/15 p-3 text-sm"
    >
      <p className="font-medium">{advice.headline}</p>
      {advice.reason && <p className="wrap-anywhere">{advice.reason}</p>}
      <p className="text-muted-foreground">{advice.nextStep}</p>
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
        <Link
          to="/p/$projectId/runs/$runId"
          params={{ projectId: ticket.projectId, runId: advice.runId }}
          className="underline underline-offset-2"
        >
          Open the task
        </Link>
        {log && (
          <a href={log} target="_blank" rel="noreferrer" className="underline underline-offset-2">
            Task log
          </a>
        )}
      </div>
      {start.error && <QueryError error={start.error} />}
    </section>
  );
}
