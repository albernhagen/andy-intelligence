import type { NextAction } from "@andy/contracts";
import { firstStoriesStep, type RoadmapLike } from "./first-stories";
import {
  andyStepPosition,
  nextStep,
  showsSetupBar,
  stepsLeft,
  systemSteps,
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
  /** The project's Needs-you count: every inbox row with an action, as the inbox counts it (AI-539). */
  needsYou: number;
  /** Open tickets the board's Blocked chip counts (AI-542): waiting on a ticket not Done. */
  blocked: number;
  /**
   * Repos whose merges have been held past the cap for a red default branch (AI-505), each with
   * the https page of its failing checks. Absent: none read.
   */
  mainRed?: readonly MainRedFact[];
}

export interface MainRedFact {
  repo: string;
  checks: readonly string[];
  /** PRs waiting in its merge queue. */
  waiting: number;
  /** The default branch's checks on the code host. */
  checksUrl: string;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function nextActions(f: NextActionFacts): NextAction[] {
  const p = `/p/${f.projectId}`;
  const actions: NextAction[] = [];

  if (f.needsYou > 0) {
    actions.push({
      kind: "needs_you",
      title: `Act on ${plural(f.needsYou, "item")} waiting on you`,
      detail: null,
      href: `${p}/inbox`,
      linkLabel: "Open the inbox",
    });
  }

  // A red default branch holds every merge: fixing it comes before anything that would merge.
  for (const red of f.mainRed ?? []) {
    const failing = red.checks.length > 0 ? red.checks.join(", ") : "a required check";
    actions.push({
      kind: "main_red",
      title: `Merges held: the default branch of ${red.repo} is red`,
      detail: `failing: ${failing}; ${plural(red.waiting, "PR")} wait to merge once it is green`,
      href: red.checksUrl,
      linkLabel: "Open its checks",
    });
  }

  if (f.setup && showsSetupBar(f.storyCount, f.setup)) {
    const step = nextStep(f.setup);
    const left = stepsLeft(f.setup);
    // AI-566: numbered among Andy's steps; once his are done, the system's still running.
    const running = systemSteps(f.setup).filter((s) => s.state !== "done").length;
    const at = step ? andyStepPosition(f.setup, step.key) : null;
    actions.push({
      kind: "setup",
      title:
        step && at
          ? `Setup step ${at.n} of ${at.of}: ${step.label}`
          : `Setup: waiting on ${plural(running, "system step")}`,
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
      title: "Approve a milestone in Plan",
      detail: `${plural(stories.milestones, "milestone")} not reviewed yet; an approved one's epics get child tickets`,
      href: `${p}/milestones`, // Plan (AI-1291)
      linkLabel: "Open Plan",
    });
  } else if (stories?.kind === "break_down") {
    const first = stories.epics[0]!;
    actions.push({
      kind: "break_down",
      title: `Draft tickets for ${first.key}: ${first.title}`,
      detail:
        stories.epics.length > 1
          ? `${stories.epics.length} epics in ${first.milestoneName} have no tickets yet`
          : `It has no tickets yet (${first.milestoneName})`,
      href: `${p}/t/${first.key}`,
      linkLabel: `Open ${first.key}`,
    });
  }

  if (f.blocked > 0) {
    actions.push({
      kind: "blocked",
      title: `${plural(f.blocked, "ticket is", "tickets are")} blocked by another ticket`,
      detail: "They start once their blockers are Done; check none is stuck",
      href: `${p}?view=blocked`,
      linkLabel: "Open Blocked",
    });
  }
  return actions;
}

/**
 * Actions the inbox already lists (AI-545): the Needs-you items themselves and the epics to break
 * down. The board's What's next box leaves them out, so it shows only steps found nowhere else;
 * MCP `next_actions` keeps the whole list.
 */
export const INBOX_ACTION_KINDS: readonly NextAction["kind"][] = ["needs_you", "break_down"];

export const outsideInbox = (actions: readonly NextAction[]): NextAction[] =>
  actions.filter((a) => !INBOX_ACTION_KINDS.includes(a.kind));
