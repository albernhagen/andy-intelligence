import { Link } from "@tanstack/react-router";
import { Button } from "@/components/ui/button";
import { epicsToBreakDown, firstStoriesStep, hasNoStories } from "@/lib/first-stories";
import { useRoadmap } from "@/lib/roadmap";

/**
 * From an approved plan to the first stories (AI-430): approving milestones makes epics, not
 * stories, so an empty board says where stories come from, and the inbox lists the epics that
 * wait for "Draft tickets".
 */

/** The board with no stories yet: the next step and one button that opens it. */
export function BoardFirstStories({
  projectId,
  storyCount,
}: {
  projectId: string;
  storyCount: number;
}) {
  const roadmap = useRoadmap(storyCount === 0 ? projectId : undefined);
  const own = roadmap.data?.projects.find((p) => p.projectId === projectId);
  if (storyCount > 0 || !own) return null;
  const step = firstStoriesStep(own);
  if (!step) return null;
  const first = step.kind === "break_down" ? step.epics[0]! : null;
  return (
    <section
      aria-label="First stories"
      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-raised px-3 py-2"
    >
      <p className="text-sm">
        <span className="text-muted-foreground">No stories yet.</span>{" "}
        {first ? (
          <span className="font-medium">
            Draft tickets for {first.key}: {first.title}
            {step.kind === "break_down" && step.epics.length > 1
              ? ` (${step.epics.length} epics in ${first.milestoneName} have none)`
              : ""}
          </span>
        ) : (
          <span className="font-medium">
            Approve a milestone on the roadmap: its epics become stories from there.
          </span>
        )}
      </p>
      <div className="flex flex-wrap gap-2">
        <Button asChild size="sm" variant="outline" className="h-11 sm:h-8">
          <Link to="/p/$projectId/roadmap" params={{ projectId }}>
            Open the roadmap
          </Link>
        </Button>
        {first && (
          <Button asChild size="sm" className="h-11 sm:h-8">
            <Link to="/p/$projectId/t/$ticketRef" params={{ projectId, ticketRef: first.key }}>
              Open {first.key}
            </Link>
          </Button>
        )}
      </div>
    </section>
  );
}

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
                No stories yet in {e.milestoneName}: open it and press Draft tickets
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
