import type { Ticket, Workflow, WorkflowDo } from "@andy/contracts";
import { latestPullRequestLink, subjectWorkflow, ticketHref } from "@andy/domain";
import { useEpicBreakdown } from "@/components/EpicBreakdown";
import { QueryError } from "@/components/Status";
import { WorkflowStrip } from "@/components/WorkflowStrip";
import { useMilestones, useProjects, useRuns, useStartRun, useTickets } from "@/lib/queries";
import { useEvents, useMoveTicket, useTicketQuestions } from "@/lib/ticket-queries";
import { useSetUpNext } from "@/lib/idea-queries";

/**
 * The ticket page's workflow strip (AI-536): a ticket's or epic's steps, who acts next, what runs
 * now and Andy's one next move, from the reads the page already makes. MCP `status` returns the
 * same (`subjectWorkflow`). Nothing until the reads it needs are in, so it never says a wrong move.
 * Its button is the page's one filled button (AI-909): it takes the step in place (Up next, start
 * refine or the build, close the epic). A bare link back to this page is dropped: the Needs-you
 * box under it holds that button.
 */
export function TicketWorkflow({ ticket }: { ticket: Ticket }) {
  const path = { projectId: ticket.projectId, ticketId: ticket.id };
  const epic = ticket.type === "epic";
  const topLevel = epic && ticket.parentId === null;
  const project = useProjects().data?.find((p) => p.id === ticket.projectId);
  const tickets = useTickets(ticket.projectId).data;
  const runs = useRuns(path).data;
  const questions = useTicketQuestions(path).data;
  const events = useEvents(path).data;
  const milestones = useMilestones(ticket.projectId, epic).data;
  const breakdown = useEpicBreakdown(path, topLevel).data;
  const upNext = useSetUpNext(ticket.projectId);
  const start = useStartRun(path);
  const move = useMoveTicket(path);
  if (!project || !tickets || !runs || !questions || !events) return null;
  if (epic && !milestones) return null;
  if (topLevel && !breakdown) return null;
  const workflow = subjectWorkflow(
    {
      ticket,
      project: {
        id: project.id,
        autoRefine: project.autoRefine,
        autoBuild: project.autoBuild,
        mergeMode: project.mergeMode,
        deployKind: project.deployKind,
        milestonesInOrder: project.milestonesInOrder,
        autoPlan: project.autoPlan,
        autoPlanState: project.autoPlanState,
      },
      tickets,
      runs,
      questions,
      breakdown: breakdown?.breakdown ?? null,
      milestones: milestones ?? [],
      pr: latestPullRequestLink(events),
    },
    new Date(),
  );
  const doStep = (step: WorkflowDo) => {
    if (step === "up_next") upNext.mutate({ ticketId: ticket.id, upNext: true });
    else if (step === "done") move.mutate({ to: "done", force: false, reason: null });
    else start.mutate({ step });
  };
  const error = upNext.error ?? start.error ?? move.error;
  return (
    <div className="space-y-2">
      <WorkflowStrip
        workflow={withoutSelfLink(workflow, ticketHref(ticket.projectId, ticket.key))}
        compact
        onDo={doStep}
        doing={upNext.isPending || start.isPending || move.isPending}
      />
      {error && <QueryError error={error} />}
    </div>
  );
}

/** Drops an action that only links back to this page and takes no step in place. */
export function withoutSelfLink(w: Workflow, here: string): Workflow {
  return w.action && !w.action.do && w.action.href === here ? { ...w, action: null } : w;
}
