/**
 * The App's baseline PR branches: the registration PR's `baseline/<sha7>` (AI-113) and the update
 * PR's `baseline/update-<sha7>` (ADR-0202). `sha7` is the baseline source commit the PR's files
 * came from. Pure; shared by the setup steps and the merge hook that sets a new repo up (AI-564).
 */

const REGISTRATION_BRANCH = /^baseline\/([0-9a-f]{7})$/;
const UPDATE_BRANCH = /^baseline\/update-([0-9a-f]{7})$/;

export interface BaselineBranch {
  kind: "registration" | "update";
  /** The baseline source commit, abbreviated to 7 hex characters. */
  sha7: string;
}

/** Which baseline PR a branch belongs to, or null for any other branch. */
export function baselineBranch(branch: string): BaselineBranch | null {
  const reg = REGISTRATION_BRANCH.exec(branch)?.[1];
  if (reg) return { kind: "registration", sha7: reg };
  const upd = UPDATE_BRANCH.exec(branch)?.[1];
  return upd ? { kind: "update", sha7: upd } : null;
}
