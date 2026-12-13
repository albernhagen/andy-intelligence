import { Link } from "@tanstack/react-router";
import { autoPlanHold, autoPlannedProjectIds, waitingEpicsToBreakDown } from "@andy/domain";
import { AUTO_PLAN_LIMITS } from "@andy/contracts";
import { WhyYou } from "@/components/inbox/WhyYou";
import { useProjects } from "@/lib/queries";
import { useRoadmap } from "@/lib/roadmap";

/**
 * From an approved plan to the first stories (AI-430): approving milestones makes epics, not
 * stories, so the inbox lists the epics that wait for "Draft tickets". The board says it on
 * its "What's next" card (AI-445).
 */

/**
 * Epics that wait for "Draft tickets" (one project's, or every project's), for the inbox: only
 * of projects with no stories yet (`hasNoStories`).
 */
export function useEpicsToBreakDown(projectId?: string, skipKeys: readonly string[] = []) {
  const roadmap = useRoadmap(projectId);
  const projects = useProjects();
  // AI-546: auto-plan drafts these on its own, so they're no manual task, unless its daily cap
  // held drafts back (then they're listed under its notice).
  const auto = autoPlannedProjectIds(projects.data ?? [], new Date());
  return { shown: waitingEpicsToBreakDown(roadmap.data?.projects ?? [], skipKeys, auto) };
}

/** Auto-plan projects whose daily cap held drafts back (AI-546), for the inbox's notice. */
export function useAutoPlanHolds(projectId?: string) {
  const projects = useProjects();
  const now = new Date();
  const shown = (projects.data ?? [])
    .filter((p) => !projectId || p.id === projectId)
    .flatMap((p) => {
      const hold = autoPlanHold(p, now);
      return hold ? [{ projectId: p.id, projectKey: p.key, ...hold }] : [];
    });
  return { shown };
}

/** "Auto-plan reached its daily cap": what waits, when it resumes, and the manual way. */
export function AutoPlanHolds({ projectId }: { projectId?: string }) {
  const { shown } = useAutoPlanHolds(projectId);
  if (shown.length === 0) return null;
  return (
    <section aria-label="Auto-plan cap reached" className="space-y-1">
      <h3 className="px-2 text-xs font-medium text-muted-foreground">Auto-plan cap reached</h3>
      <ul className="space-y-0.5">
        {shown.map((h) => (
          <li key={h.projectId}>
            <Link
              to="/p/$projectId/board/plan"
              params={{ projectId: h.projectId }}
              data-nav-item
              data-nav-open
              className="flex min-h-11 flex-col justify-center rounded-md px-2 py-1 hover:bg-muted sm:min-h-8"
            >
              <span className="min-w-0 truncate text-sm">
                <span className="font-mono text-xs text-muted-foreground">{h.projectKey}:</span>{" "}
                {h.waiting} {h.waiting === 1 ? "draft waits" : "drafts wait"} for the daily cap of{" "}
                {AUTO_PLAN_LIMITS.perDay}
              </span>
              <span className="text-xs text-muted-foreground">
                Resumes after{" "}
                {new Date(h.resumesAt).toLocaleTimeString([], {
                  hour: "numeric",
                  minute: "2-digit",
                })}
                ; or draft them now from the epics below or the milestone
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function EpicsToBreakDown({
  projectId,
  skipKeys,
}: {
  projectId?: string;
  skipKeys?: readonly string[];
}) {
  const { shown } = useEpicsToBreakDown(projectId, skipKeys);
  if (shown.length === 0) return null;
  return (
    <section aria-label="Epics to break down" className="space-y-1">
      <h3 className="px-2 text-xs font-medium text-muted-foreground">
        Epics to break down <span className="tabular-nums">{shown.length}</span>
      </h3>
      <ul className="space-y-0.5">
        {shown.map((e) => (
          <li key={`${e.projectId}/${e.key}`}>
            <Link
              to="/p/$projectId/t/$ticketRef"
              params={{ projectId: e.projectId, ticketRef: e.key }}
              data-nav-item
              data-nav-open
              className="flex min-h-11 flex-col justify-center rounded-md px-2 py-1 hover:bg-muted sm:min-h-8"
            >
              <span className="min-w-0 truncate text-sm">
                <span className="font-mono text-xs text-muted-foreground">{e.key}:</span> {e.title}
              </span>
              <span className="text-xs text-muted-foreground">
                No tickets yet in {e.milestoneName}: open it and press Draft tickets
              </span>
              <WhyYou projectId={e.projectId} item={{ type: "epic_to_break_down" }} />
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
