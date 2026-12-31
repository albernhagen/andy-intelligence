import type { ChangedPatch } from "@andy/contracts";
import { REVIEW_MARKERS } from "./review-comments";

/**
 * Whether the security review of a packages PR (AI-1435, ADR-0706) looked at its packages. A green
 * `security-review` check isn't enough: a review skipped by design is green too. A completed one
 * opens its comment with the head it read and the added packages it looked up (AI-1440,
 * `scripts/review-gate.mjs`), and only a completed one does.
 */

/**
 * Enough for a whole GitHub comment (65,536 characters): the markers are at its start.
 * @public Used by apps/api through `exports.gen.ts`, which knip doesn't follow.
 */
export const REVIEW_COMMENT_CHARS = 70_000;

/** A package's line in a package.json patch, its comma aside. */
const ENTRY = /^([+-])\s*("[^"]+": "[^"]*"),?$/;

/**
 * The packages the package.json patches add; null when a patch can't be read. A line that only
 * gained a comma isn't one. The files' other changes were refused before the PR opened
 * (`checkPackagesFiles`), so any other added line counts as a package and is held as unknown.
 */
function addedNames(files: readonly ChangedPatch[]): string[] | null {
  const names = new Set<string>();
  for (const { path, patch } of files) {
    if (!path.endsWith("package.json")) continue;
    if (patch === null) return null;
    const entries = patch.split("\n").flatMap((line) => {
      const [, sign, entry] = ENTRY.exec(line) ?? [];
      return sign && entry ? [{ sign, entry }] : [];
    });
    const removed = new Set(entries.filter((e) => e.sign === "-").map((e) => e.entry));
    for (const { sign, entry } of entries) {
      if (sign === "+" && !removed.has(entry)) names.add(entry.slice(1, entry.indexOf('"', 1)));
    }
  }
  return names.size > 0 ? [...names] : null;
}

/** The packages a completed security review of `headSha` looked up, from its comment. */
function lookedUp(comment: string | null, headSha: string): ReadonlySet<string> {
  const [marker, reviewed, packages = ""] = (comment ?? "").split(/\r?\n/, 3);
  if (marker !== REVIEW_MARKERS["security-review"]) return new Set();
  if (reviewed !== `<!-- reviewed-sha: ${headSha} -->`) return new Set();
  return new Set(/^<!-- new-packages: (.+) -->$/.exec(packages)?.[1]?.split(" "));
}

/** Whether the security review of `headSha` looked up every package the PR adds. */
export function packagesReviewed(
  files: readonly ChangedPatch[],
  review: { headSha: string; comment: string | null } | undefined,
): boolean {
  const added = addedNames(files);
  if (!added || !review) return false;
  const seen = lookedUp(review.comment, review.headSha);
  return added.every((name) => seen.has(name));
}
