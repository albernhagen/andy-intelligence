import { Link } from "@tanstack/react-router";
import { epicsToBreakDown, hasNoStories } from "@andy/domain";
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
  const skip = new Set(skipKeys);
  const shown = (roadmap.data?.projects ?? [])
    .filter(hasNoStories)
    .flatMap((p) => epicsToBreakDown(p))
    .filter((e) => !skip.has(e.key));
  return { shown };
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
              className="flex min-h-11 flex-col justify-center rounded-md px-2 py-1 hover:bg-muted sm:min-h-8"
            >
              <span className="min-w-0 truncate text-sm">
                <span className="font-mono text-xs text-muted-foreground">{e.key}:</span> {e.title}
              </span>
              <span className="text-xs text-muted-foreground">
                No tickets yet in {e.milestoneName}: open it and press Draft tickets
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
