import type { AutoMerge, MergeMode, Project } from "@andy/contracts";
import { DomainError } from "./errors";

/**
 * Merge modes (ADR-0124): one project setting decides who merges. This module holds the rules
 * on the setting itself; `merge-verdict.ts` applies it to a PR (AI-215).
 */

/** Strictest first: an earlier mode lets fewer PRs merge without Andy. */
export const MERGE_MODE_ORDER: readonly MergeMode[] = ["manual", "low-risk", "all-clean"];

/** What merges without Andy in each mode, one line each, for the settings page and MCP. */
export const MERGE_MODE_TEXT: Record<MergeMode, string> = {
  manual:
    "You read every PR first. The platform merges none on its own, dependency updates included.",
  "low-risk":
    "A PR merges without you once every required check passes, unless it changes a high-risk or owner-merge file. Dependabot's small npm updates merge too.",
  "all-clean":
    "Any PR merges without you once every required check passes, unless it changes an owner-merge file: what decides who merges, what judges a PR, or what needs your hands.",
};

/** The risk Andy accepts by picking each mode, in plain words (AI-1466, ADR-0735). */
export const MERGE_MODE_RISK: Record<MergeMode, string> = {
  manual:
    "A Claude session that holds your GitHub sign-in could still merge a PR directly, because GitHub can't tell it from you. The security review keeps this open as a finding.",
  "low-risk":
    "A harmful change outside those files that gets past the checks and both reviews lands unread. Docs-only PRs and small npm updates skip the reviews. A Claude session that holds your GitHub sign-in could also merge any PR directly. The security review records this as accepted.",
  "all-clean":
    "A harmful change that gets past the checks and both reviews lands unread, high-risk files included. Docs-only PRs and small npm updates skip the reviews. A Claude session that holds your GitHub sign-in could also merge any PR directly. The security review records this as accepted.",
};

/** ADR-0124's mapping from the old size policy, for projects stored before `mergeMode`. */
const FROM_AUTO_MERGE: Record<AutoMerge, MergeMode> = {
  none: "manual",
  s: "low-risk",
  "s-and-m": "low-risk",
  all: "all-clean",
};

/**
 * ADR-0124's mapping from the old size policy (project AI: `all-clean`, its coordinator's rule
 * today, ADR-0120). Since ADR-0134 it is only a suggestion shown while no mode is set: an unset
 * mode merges nothing, so turning merging on is always Andy saving a mode.
 */
export function suggestedMergeMode(
  project: Pick<Project, "id" | "mergeMode" | "autoMerge">,
): MergeMode {
  if (project.id === "ai") return "all-clean";
  return FROM_AUTO_MERGE[project.autoMerge];
}

/**
 * The mode in force (ADR-0134): the stored `mergeMode`, else `manual`. The gate merges by it,
 * overrides are compared with it, and MCP may only tighten it, so while no mode is set nothing
 * merges without Andy and only the settings page can pick a looser one.
 */
export function effectiveMergeMode(project: Pick<Project, "mergeMode">): MergeMode {
  return project.mergeMode ?? "manual";
}

/**
 * A ticket's mode: the stricter of its project's and its own override (an epic's override passes
 * to its tickets the same way). Overrides are checked only when written, so a project tightened
 * later must still win here: the gate (AI-215) reads a ticket's mode through this, never the
 * override alone.
 */
export function effectiveTicketMergeMode(
  project: Pick<Project, "mergeMode">,
  override: MergeMode | undefined,
): MergeMode {
  const projectMode = effectiveMergeMode(project);
  return override && !isLooser(override, projectMode) ? override : projectMode;
}

/** Whether `mode` lets more PRs merge without Andy than `than`. */
export function isLooser(mode: MergeMode, than: MergeMode): boolean {
  return MERGE_MODE_ORDER.indexOf(mode) > MERGE_MODE_ORDER.indexOf(than);
}

/**
 * Refuses a ticket or epic override looser than the project's mode (ADR-0124: an override may
 * only be stricter). Equal is allowed: it changes nothing.
 */
export function requireOverrideNotLooser(
  override: MergeMode | undefined,
  project: Pick<Project, "id" | "key" | "mergeMode" | "autoMerge">,
): void {
  if (!override) return;
  const projectMode = effectiveMergeMode(project);
  if (isLooser(override, projectMode)) {
    throw new DomainError(
      "invalid_field",
      `merge mode ${override} is looser than project ${project.key}'s ${projectMode}`,
      [
        `a ticket or epic may only be stricter: ${MERGE_MODE_ORDER.slice(0, MERGE_MODE_ORDER.indexOf(projectMode) + 1).join(", ")}`,
      ],
    );
  }
}

/** Refuses loosening over MCP (`set_merge_mode`, a settings revert): that is done in the app. */
export function requireTightening(
  next: MergeMode,
  project: Pick<Project, "id" | "key" | "mergeMode" | "autoMerge">,
): void {
  const current = effectiveMergeMode(project);
  if (isLooser(next, current)) {
    throw new DomainError(
      "invalid_field",
      `merge mode ${next} is looser than project ${project.key}'s ${current}`,
      ["over MCP a merge mode may only be tightened; loosen it on the project settings page"],
    );
  }
}
