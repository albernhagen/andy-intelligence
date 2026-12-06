import type { Ticket } from "@andy/contracts";
import { latestPullRequestLink, subjectWorkflow } from "@andy/domain";
import { useEpicBreakdown } from "@/components/EpicBreakdown";
import { WorkflowStrip } from "@/components/WorkflowStrip";
import {
  useEvents,
  useMilestones,
  useProjects,
  useRuns,
  useTicketQuestions,
  useTickets,
} from "@/lib/queries";

/**
 * The ticket page's workflow strip (AI-536): a ticket's or epic's steps, who acts next, what runs
 * now and Andy's one next move, from the reads the page already makes. MCP `status` returns the
 * same (`subjectWorkflow`). Nothing until the reads it needs are in, so it never says a wrong move.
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
  return <WorkflowStrip workflow={workflow} compact />;
}
