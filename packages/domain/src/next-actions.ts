import type { NextAction } from "@andy/contracts";
import { firstStoriesStep, type RoadmapLike } from "./first-stories";
import {
  STEP_COUNT,
  nextStep,
  showsSetupBar,
  stepNumber,
  stepsLeft,
  type SetupFacts,
} from "./setup-steps";

/**
 * What's next for a project (AI-445): the actions Andy takes to move it on, in the order to do
 * them. Pure, so the web card and MCP `next_actions` give the same list from the same facts:
 * the setup path (AI-373), the roadmap (AI-430) and the tickets waiting on him.
 */

export interface NextActionFacts {
  projectId: string;
  /** Unarchived tickets that aren't epics. */
  storyCount: number;
  /** Null when the setup path wasn't read (a project made before it). */
  setup: SetupFacts | null;
  /** Null when the roadmap couldn't be read. */
  roadmap: RoadmapLike | null;
  /** Tickets flagged Needs-you. */
  needsYou: number;
  /** Open tickets under the roadmap's epics that wait on another ticket. */
  blocked: number;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function nextActions(f: NextActionFacts): NextAction[] {
  const p = `/p/${f.projectId}`;
  const actions: NextAction[] = [];

  if (f.needsYou > 0) {
    actions.push({
      kind: "needs_you",
      title: `Answer ${plural(f.needsYou, "ticket")} waiting on you`,
      detail: null,
      href: `${p}/inbox`,
      linkLabel: "Open the inbox",
    });
  }

  if (f.setup && showsSetupBar(f.storyCount, f.setup)) {
    const step = nextStep(f.setup)!;
    const left = stepsLeft(f.setup);
    actions.push({
      kind: "setup",
      title: `Setup step ${stepNumber(step.key)} of ${STEP_COUNT}: ${step.label}`,
      detail: `${plural(left, "step")} left`,
      href: `${p}/setup`,
      linkLabel: "Open setup",
    });
  }

  // First stories only (AI-430): an established project's empty epic or unreviewed milestone
  // must not keep the list from clearing.
  const stories = f.roadmap && f.storyCount === 0 ? firstStoriesStep(f.roadmap) : null;
  if (stories?.kind === "approve") {
    actions.push({
      kind: "approve_milestones",
      title: "Approve a milestone on the roadmap",
      detail: `${plural(stories.milestones, "milestone")} not reviewed yet; an approved one's epics become stories`,
      href: `${p}/roadmap`,
      linkLabel: "Open the roadmap",
    });
  } else if (stories?.kind === "break_down") {
    const first = stories.epics[0]!;
    actions.push({
      kind: "break_down",
      title: `Draft tickets for ${first.key}: ${first.title}`,
      detail:
        stories.epics.length > 1
          ? `${stories.epics.length} epics in ${first.milestoneName} have no stories yet`
          : `It has no stories yet (${first.milestoneName})`,
      href: `${p}/t/${first.key}`,
      linkLabel: `Open ${first.key}`,
    });
  }

  if (f.blocked > 0) {
    actions.push({
      kind: "blocked",
      title: `${plural(f.blocked, "ticket is", "tickets are")} blocked by another ticket`,
      detail: "They start once their blockers are Done; check none is stuck",
      href: `${p}/roadmap`,
      linkLabel: "Open the roadmap",
    });
  }
  return actions;
}
