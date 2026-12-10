import type { MergeMode, Project, ProjectAutonomy, ProjectSettings } from "@andy/contracts";
import { effectiveMergeMode } from "./merge-mode";

/**
 * Autonomy (AI-776, ADR-0277): one project setting with three levels in place of the separate
 * automation switches. A level is only a set of switch values: picking one writes them all in
 * one settings change (one revert), and a project's level is read back from its switches, so it
 * is never stored and can't drift from what actually runs. Any switch changed on its own makes
 * the level "Custom", based on the nearest level.
 */

/** Least hands-off first. */
export const AUTONOMY_LEVELS: readonly ProjectAutonomy[] = ["manual", "automatic", "autopilot"];

/** The switches a level sets. The rest (sizes, caps, milestones in order, reviews) stay apart. */
export const AUTONOMY_SWITCH_FIELDS = [
  "autoRefine",
  "autoPlan",
  "autoBuild",
  "mergeMode",
  "autoBump",
  "autoCatchUp",
  "autopilot",
] as const satisfies readonly (keyof ProjectSettings)[];
export type AutonomySwitch = (typeof AUTONOMY_SWITCH_FIELDS)[number];

export interface AutonomySwitches {
  autoRefine: boolean;
  autoPlan: boolean;
  autoBuild: boolean;
  mergeMode: MergeMode;
  autoBump: boolean;
  autoCatchUp: boolean;
  autopilot: boolean;
}

/** Each level's switch values (the AI-765 design's table). */
export const AUTONOMY_SWITCHES: Record<ProjectAutonomy, AutonomySwitches> = {
  manual: {
    autoRefine: true,
    autoPlan: true,
    autoBuild: false,
    mergeMode: "manual",
    autoBump: false,
    autoCatchUp: false,
    autopilot: false,
  },
  automatic: {
    autoRefine: true,
    autoPlan: true,
    autoBuild: true,
    mergeMode: "all-clean",
    autoBump: true,
    autoCatchUp: true,
    autopilot: false,
  },
  autopilot: {
    autoRefine: true,
    autoPlan: true,
    autoBuild: true,
    mergeMode: "all-clean",
    autoBump: true,
    autoCatchUp: true,
    autopilot: true,
  },
};

/**
 * The words for each level: the only place its name is written, so a rename is one edit here
 * (the web page and MCP read it). `runs`: what runs on its own; `yours`: what is left for Andy.
 */
export const AUTONOMY_TEXT: Record<
  ProjectAutonomy,
  { label: string; runs: string; yours: string }
> = {
  manual: {
    label: "Manual",
    runs: "Refines tickets entering Up next and drafts the tickets for the next epic.",
    yours: "You start every build and merge every PR.",
  },
  automatic: {
    label: "Automatic",
    runs: "Also builds Ready tickets, merges PRs when green, and starts security bumps and manual updates from the platform.",
    yours: "You decide every Needs-you item.",
  },
  autopilot: {
    label: "Autopilot",
    runs: "Also takes the recommended choice on routine Needs-you items, each with Undo.",
    yours: "You decide only what needs your judgement.",
  },
};

/** What waits for Andy at every level (the act/ask rule's fixed asks, ADR-0247). */
export const AUTONOMY_ALWAYS_YOURS =
  "At every level you still decide changes to the project's goal, anything that spends money, secrets and cloud settings, owner-merge files, and items with no recommendation.";

/** The name shown for a level, or for Custom: "Custom, based on Autopilot". */
export function autonomyLabel(state: Pick<AutonomyState, "level" | "basedOn">): string {
  return state.level === "custom"
    ? `Custom, based on ${AUTONOMY_TEXT[state.basedOn].label}`
    : AUTONOMY_TEXT[state.level].label;
}

export interface AutonomyState {
  /** The level whose values every switch matches, or `custom`. */
  level: ProjectAutonomy | "custom";
  /** The nearest level (fewest switches differ; the less hands-off one on a tie). */
  basedOn: ProjectAutonomy;
  /** The switches that differ from `basedOn`'s values; empty unless `custom`. */
  differs: AutonomySwitch[];
}

type AutonomyProject = Pick<Project, "buildEnabled" | "mergeMode"> &
  Pick<Project, Exclude<AutonomySwitch, "mergeMode">>;

/**
 * The switches that differ from `level`'s values. With Builds off auto-build can't be on
 * (ADR-0063), so it isn't compared: Builds is the project's pause, not part of its level.
 * Merge mode is compared as in force (unset reads as manual, ADR-0134).
 */
export function autonomyDiffers(
  project: AutonomyProject,
  level: ProjectAutonomy,
): AutonomySwitch[] {
  const want = AUTONOMY_SWITCHES[level];
  return AUTONOMY_SWITCH_FIELDS.filter((field) => {
    if (field === "autoBuild" && !project.buildEnabled) return false;
    const have = field === "mergeMode" ? effectiveMergeMode(project) : project[field];
    return have !== want[field];
  });
}

/** The project's level from its stored switches (existing projects included), or Custom. */
export function autonomyOf(project: AutonomyProject): AutonomyState {
  // Least hands-off first, and only strictly fewer wins, so a tie keeps the less hands-off one.
  const { level, differs } = AUTONOMY_LEVELS.map((l) => ({
    level: l,
    differs: autonomyDiffers(project, l),
  })).reduce((best, next) => (next.differs.length < best.differs.length ? next : best));
  return { level: differs.length === 0 ? level : "custom", basedOn: level, differs };
}

/**
 * The settings write that puts a project on `level`: every switch the level covers, in one patch
 * so it is one settings change. With Builds off auto-build is left off (ADR-0063); turning Builds
 * on later turns it on when the level wants it (`autoBuildOnBuildsOn`).
 */
export function autonomyPatch(
  level: ProjectAutonomy,
  project: Pick<Project, "buildEnabled">,
): ProjectSettings {
  const { autoBuild, ...rest } = AUTONOMY_SWITCHES[level];
  return project.buildEnabled ? { ...rest, autoBuild } : rest;
}

/**
 * Turning Builds on for a project whose level builds on its own also turns auto-build on, so
 * the project stays on its level instead of turning Custom. Null: leave auto-build as it is.
 */
export function autoBuildOnBuildsOn(project: AutonomyProject): true | null {
  if (project.buildEnabled) return null;
  const state = autonomyOf(project);
  return state.level !== "custom" && AUTONOMY_SWITCHES[state.level].autoBuild ? true : null;
}
