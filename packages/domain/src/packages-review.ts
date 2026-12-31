import type { ChangedPatch } from "@andy/contracts";
import { readGoRequirement } from "./packages-go";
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

/**
 * The added Go modules (`<module>@<version>`) a completed security review of `headSha` looked up in
 * full (AI-1475, `scripts/review-go-modules.mjs`), age included. Their marker comes right after the
 * head's, or after the npm one.
 */
export function reviewedGoModules(comment: string | null, headSha: string): ReadonlySet<string> {
  const [marker, reviewed, third = "", fourth = ""] = (comment ?? "").split(/\r?\n/, 4);
  if (marker !== REVIEW_MARKERS["security-review"]) return new Set();
  if (reviewed !== `<!-- reviewed-sha: ${headSha} -->`) return new Set();
  const line = third.startsWith("<!-- new-packages: ") ? fourth : third;
  return new Set(/^<!-- new-go-modules: ([^<>]+) -->$/.exec(line)?.[1]?.split(" "));
}

/** A go.mod patch's changed lines, blank ones and a require block's own aside. */
const changedLines = (patch: string) =>
  patch.split("\n").flatMap((raw) => {
    const text = raw.slice(1).trim();
    return /^[+-]/.test(raw) && text && !/^(require\s*\(|\))$/.test(text)
      ? [{ sign: raw.charAt(0), text }]
      : [];
  });

/**
 * The modules a go.mod patch adds, as `<module>@<version>`, or why it does anything more. Go may
 * move a line or change its `// indirect` mark; that adds nothing.
 */
function addedInPatch(patch: string | null): string[] | string {
  if (patch === null) return "its go.mod change couldn't be read";
  const was = new Map<string, string>();
  const now = new Map<string, string>();
  for (const { sign, text } of changedLines(patch)) {
    const required = readGoRequirement(text);
    if (!required) return "it changes more in go.mod than the modules it requires";
    (sign === "+" ? now : was).set(required.module, required.version);
  }
  for (const [module, version] of was) {
    if (now.get(module) !== version) return "it changes the version of a module the repo has";
    now.delete(module);
  }
  return [...now].map(([module, version]) => `${module}@${version}`);
}

/**
 * Why a PR that changes only go.mod and go.sum files is Andy's to merge (AI-1475, ADR-0739); null
 * when it only adds modules, each looked up by the security review of this head.
 */
export function goModulesMiss(
  files: readonly ChangedPatch[],
  review: { headSha: string; comment: string | null } | undefined,
): string | null {
  const added: string[] = [];
  for (const { patch } of files.filter((f) => /(^|\/)go\.mod$/.test(f.path))) {
    const found = addedInPatch(patch);
    if (typeof found === "string") return found;
    added.push(...found);
  }
  if (added.length === 0) return "it adds no Go module";
  const seen = review ? reviewedGoModules(review.comment, review.headSha) : new Set();
  return added.every((id) => seen.has(id))
    ? null
    : "the security review didn't look up every Go module it adds, or couldn't confirm each is 7 days old";
}
