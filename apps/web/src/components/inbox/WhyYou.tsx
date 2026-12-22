import { toleranceOf, whyContext, whyYou, type WhyYouItem } from "@andy/domain";
import { useAutopilot, useProjects } from "@/lib/queries";

/**
 * "Why you" (AI-721): while a project's Autopilot is on, every Needs-you item says in one line why
 * it waits for Andy, or that Autopilot takes it on its next pass, from the same act/ask rule
 * Autopilot acts by (`whyYou` in `@andy/domain`) over the project's Autopilot log. Nothing shows
 * while Autopilot is off or its log is still loading.
 */
export function useWhyYou(projectId: string, item: WhyYouItem | null) {
  const project = useProjects().data?.find((p) => p.id === projectId);
  const on = !!project?.autopilot;
  const log = useAutopilot(projectId, on);
  if (!on || !item || !log.data) return null;
  return whyYou(
    item,
    whyContext(log.data.enabled, log.data, new Date(), project.autoRefine, toleranceOf(project)),
  );
}

export function WhyYou({ projectId, item }: { projectId: string; item: WhyYouItem | null }) {
  const why = useWhyYou(projectId, item);
  if (!why) return null;
  return (
    // A span, so it fits inside a row's link as well as a card.
    <span className="block text-xs text-muted-foreground" data-why-you={why.reason}>
      <span className="font-medium text-foreground">Why you:</span> {why.text}
    </span>
  );
}
