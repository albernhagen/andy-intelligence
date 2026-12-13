import { Link, useNavigate } from "@tanstack/react-router";
import { X } from "lucide-react";
import { EpicBreakdownPanel } from "@/components/EpicBreakdown";
import { EpicTicketsBrief } from "@/components/EpicChildren";
import { MilestoneCaseView } from "@/components/MilestoneCase";
import { MilestoneInterview } from "@/components/MilestoneInterview";
import { DraftsWaitingStep } from "@/components/roadmap/RoadmapParts";
import { QueryError } from "@/components/Status";
import { WorkflowStrip } from "@/components/WorkflowStrip";
import { Button } from "@/components/ui/button";
import { useTickets } from "@/lib/queries";
import type { ChildEpic, Epic, Milestone, ProjectRoadmap } from "@/lib/roadmap";

/**
 * The roadmap's decision pane (AI-622, AI-547): beside the Plan tree, the selected milestone's or
 * epic's next decision, so Andy settles it without leaving the roadmap: a milestone's case while
 * it waits for review (its status menu stays on its row), its interview with Claude while one leads; an epic's breakdown
 * (its questions and Approve). Each leads with its workflow strip, which says what runs next and
 * who acts when nothing waits on him. The selection is the URL's `sel`: `m:<milestone id>` or an
 * epic's key, so a link opens the pane.
 */

/** A roadmap selection from the URL; unknown values read as none. */
export type RoadmapSelection = { kind: "milestone"; id: string } | { kind: "epic"; key: string };

export function parseSelection(sel: string | undefined): RoadmapSelection | null {
  if (!sel) return null;
  if (sel.startsWith("m:") && sel.length > 2) return { kind: "milestone", id: sel.slice(2) };
  return /^[A-Z][A-Z0-9]{0,9}-\d+$/.test(sel) ? { kind: "epic", key: sel } : null;
}

export const selectionParam = (s: RoadmapSelection): string =>
  s.kind === "milestone" ? `m:${s.id}` : s.key;

/** Opens or closes the pane by setting `sel` on the roadmap's URL, keeping the rest. */
export function useSelect(projectId: string) {
  const navigate = useNavigate();
  return (s: RoadmapSelection | null) =>
    void navigate({
      to: "/p/$projectId/board/plan",
      params: { projectId },
      search: s ? { sel: selectionParam(s) } : {},
      replace: true,
    });
}

export function DecisionPane({
  roadmap: r,
  selection,
}: {
  roadmap: ProjectRoadmap;
  selection: RoadmapSelection;
}) {
  const close = useSelect(r.projectId);
  const milestone =
    selection.kind === "milestone" ? r.milestones.find((m) => m.id === selection.id) : undefined;
  const epic = selection.kind === "epic" ? findEpic(r.epics, selection.key) : undefined;
  const title = milestone?.name ?? (epic ? `${epic.key}: ${epic.title}` : "Not found");
  return (
    <aside
      aria-label={`Next decision: ${title}`}
      data-decision-pane
      className="space-y-3 rounded-lg border border-border bg-raised p-3 lg:sticky lg:top-16 lg:max-h-[calc(100vh-5rem)] lg:overflow-y-auto"
    >
      <div className="flex items-start gap-2">
        <h3 className="min-w-0 flex-1 text-sm font-medium">{title}</h3>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-label="Close the decision pane"
          onClick={() => close(null)}
          className="size-11 shrink-0 p-0 sm:size-7"
        >
          <X className="size-4" aria-hidden />
        </Button>
      </div>
      {milestone && (
        <MilestoneDecision projectId={r.projectId} milestone={milestone} epics={r.epics} />
      )}
      {epic && <EpicDecision projectId={r.projectId} epic={epic} />}
      {!milestone && !epic && (
        <p className="text-sm text-muted-foreground">
          Nothing on this roadmap matches the link. Pick a milestone or an epic in the tree.
        </p>
      )}
    </aside>
  );
}

function findEpic(epics: Epic[], key: string): Epic | ChildEpic | undefined {
  for (const e of epics) {
    if (e.key === key) return e;
    const child = e.children.find((c) => c.key === key);
    if (child) return child;
  }
  return undefined;
}

function MilestoneDecision({
  projectId,
  milestone: m,
  epics,
}: {
  projectId: string;
  milestone: Milestone;
  epics: Epic[];
}) {
  const own = epics.filter((e) => m.epicKeys.includes(e.key));
  const interview =
    m.status === "approved" &&
    !m.done &&
    (m.nextStep?.kind === "start_interview" || m.nextStep?.kind === "continue_interview");
  return (
    <div className="space-y-3">
      {m.workflow && <WorkflowStrip workflow={m.workflow} />}
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <Link
          to="/p/$projectId/m/$milestoneId"
          params={{ projectId, milestoneId: m.id }}
          className="text-sm underline underline-offset-2"
        >
          Open its page
        </Link>
      </div>
      {/* ADR-0149: a milestone waiting for review is decided on its case. */}
      {(m.status === "not_reviewed" || m.case) && (
        <MilestoneCaseView projectId={projectId} milestone={m} />
      )}
      <DraftsWaitingStep projectId={projectId} epics={own} />
      {interview && (
        <section aria-label="Interview with Claude" className="space-y-2">
          <h4 className="text-sm font-medium">Interview with Claude</h4>
          <MilestoneInterview projectId={projectId} milestoneId={m.id} />
        </section>
      )}
    </div>
  );
}

function EpicDecision({ projectId, epic: e }: { projectId: string; epic: Epic | ChildEpic }) {
  const tickets = useTickets(projectId);
  const ticket = tickets.data?.find((t) => t.key === e.key);
  return (
    <div className="space-y-3">
      {e.workflow && <WorkflowStrip workflow={e.workflow} />}
      {tickets.error && <QueryError error={tickets.error} what="the epic" />}
      {/* Its breakdown: Draft tickets, the draft's questions answered in place, and Approve. */}
      {ticket && e.state !== "done" && (
        <section aria-label={`Breakdown of ${e.key}`}>
          <EpicBreakdownPanel ticket={ticket} />
        </section>
      )}
      {/* AI-637: the tickets it already has, as scannable rows. */}
      {ticket && e.progress.total > 0 && (
        <div className="space-y-1">
          <h4 className="text-sm font-medium">Tickets</h4>
          <EpicTicketsBrief path={{ projectId, ticketId: ticket.id }} epicKey={e.key} />
        </div>
      )}
      <Link
        to="/p/$projectId/t/$ticketRef"
        params={{ projectId, ticketRef: e.key }}
        className="inline-block text-sm underline underline-offset-2"
      >
        Open {e.key}
      </Link>
    </div>
  );
}
