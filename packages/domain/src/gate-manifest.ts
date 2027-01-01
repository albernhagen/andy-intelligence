import type { ChangedFile, CodeHost, HeadCheck, PullRequest, RequiredCheck } from "@andy/contracts";
import type { SecurityFromMain } from "./gate-access";
import { REVIEW_MARKERS } from "./review-comments";

/**
 * Which `package.json` changes the gate may merge without Andy (AI-1372, ADR-0710). The file is on
 * the core protected list because its scripts and settings decide what the required checks run. A
 * change to the four dependency lists alone doesn't, so on Autopilot it holds no PR, when every
 * changed value is a registry version (or `workspace:`) and every package the file gains was
 * checked: dependency review passed on this head, and this head's security review looked the
 * package up (AI-1440). That review names what it looked up in its PR comment, so a review from a
 * managed repo's older platform files, which looks nothing up, never counts. For a PR reviewed from
 * the default branch the control plane's own copy is read instead (AI-1518).
 *
 * Fail closed: anything unread, or not in the expected shape, holds the PR.
 */

/** Exact case: any other spelling still matches the core list and is held. */
const MANIFEST = /(^|\/)package\.json$/;
export const isManifest = (path: string) => MANIFEST.test(path);

export const DEPENDENCY_FIELDS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
] as const;

/** Manifests read per PR (ADR-0028: two host reads each); more are held. */
export const MAX_MANIFESTS = 10;
/** GitHub's longest comment: the marker is near the top, so the whole body is read. */
const COMMENT_MAX = 65_536;
/** The check that runs dependency review (`security-scans.yml`, here and in managed repos). */
const DEPENDENCY_REVIEW_CHECK = "scans";
const SECURITY_MARKER = REVIEW_MARKERS["security-review"] ?? "";
const MAX_WHY = 5;

const NUMBER = String.raw`(?:0|[1-9]\d*)`;
const PARTIAL = String.raw`(?:${NUMBER}|[xX*])(?:\.(?:${NUMBER}|[xX*])){0,2}`;
/** A prerelease or build suffix needs all three numbers: npm reads `1-beta` as a tag. */
const VERSION = String.raw`v?(?:${NUMBER}\.${NUMBER}\.${NUMBER}(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?|${PARTIAL})`;
const BOUND = new RegExp(`^${VERSION}$`);
const COMPARATOR = new RegExp(`^(?:[~^]|[<>]=?|=)?${VERSION}$`);

/**
 * A version range the npm registry resolves; not a tag, URL, git, file, alias or catalog value.
 * Read word by word: one pattern over the PR's whole text backtracks until it hangs the process.
 */
export function isRegistryRange(value: string): boolean {
  if (value.length > 200) return false;
  return value.split("||").every((part) => {
    const words = part
      .replace(/([<>=~^])\s+/g, "$1")
      .trim()
      .split(/\s+/);
    return words.length === 3 && words[1] === "-"
      ? BOUND.test(words[0] ?? "") && BOUND.test(words[2] ?? "")
      : words.every((word) => COMPARATOR.test(word));
  });
}

/** This repo's own package under its own name; `workspace:other@*` would swap in another one. */
const isWorkspace = (value: string) =>
  /^workspace:[*^~]$/.test(value) ||
  (value.startsWith("workspace:") && isRegistryRange(value.slice("workspace:".length)));

/** Text from the PR, shown only when it is plainly a field or package name. */
export const shown = (name: string) =>
  /^[\w@/.~+-]{1,300}$/.test(name) ? `\`${name}\`` : "an odd name";

export const listed = (names: string[]) =>
  `${names.slice(0, MAX_WHY).map(shown).join(", ")}${names.length > MAX_WHY ? ` and ${names.length - MAX_WHY} more` : ""}`;

type Json = Record<string, unknown>;

function parsed(text: string): Json | null {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Json)
      : null;
  } catch {
    return null;
  }
}

/** Every entry of the four lists as [list, name, value]; null when one isn't names to strings. */
function entries(manifest: Json): [string, string, string][] | null {
  const found: [string, string, string][] = [];
  for (const field of DEPENDENCY_FIELDS) {
    const value = manifest[field];
    if (value === undefined) continue;
    if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
    for (const [name, range] of Object.entries(value)) {
      if (typeof range !== "string") return null;
      found.push([field, name, range]);
    }
  }
  return found;
}

export interface ManifestChange {
  /** Why the change is Andy's to merge, in plain words; empty when it isn't. */
  held: string[];
  /** Packages the file newly takes from the registry. */
  added: string[];
}

/**
 * What a `package.json` change from `base` to `head` (their texts) does. A null base holds: a new
 * file, even an empty one, changes how the files below it are loaded (`type`, `imports`), and a
 * failed read looks the same. A null head is a deleted file.
 */
export function manifestChange(base: string | null, head: string | null): ManifestChange {
  const hold = (why: string): ManifestChange => ({ held: [why], added: [] });
  if (base === null) return hold("it is new, or its base couldn't be read");
  if (head === null) return hold("it is deleted, or couldn't be read");
  const [from, to] = [parsed(base), parsed(head)];
  const [before, after] = [from && entries(from), to && entries(to)];
  if (!from || !to || !before || !after) return hold("its content couldn't be read");

  const lists: readonly string[] = DEPENDENCY_FIELDS;
  const field = (manifest: Json, name: string) =>
    Object.hasOwn(manifest, name) ? JSON.stringify(manifest[name]) : null;
  const fields = [...new Set([...Object.keys(from), ...Object.keys(to)])].filter(
    (f) => !lists.includes(f) && field(from, f) !== field(to, f),
  );
  const had = new Set(before.map((e) => JSON.stringify(e)));
  const changed = after.filter((e) => !had.has(JSON.stringify(e)));
  const elsewhere = changed.filter(([, , v]) => !isWorkspace(v) && !isRegistryRange(v));
  const held: string[] = [];
  if (fields.length > 0) held.push(`it changes ${listed(fields)}`);
  if (elsewhere.length > 0) {
    const names = [...new Set(elsewhere.map(([, name]) => name))];
    held.push(`${listed(names)} isn't set to a registry version`);
  }
  // A name that was a workspace package, a URL or an alias is new to the registry too, and so is
  // one that was only a peer: an optional peer may never have been installed.
  const registry = before.filter(([, , v]) => isRegistryRange(v));
  const peers = new Set(registry.map(([, name]) => name));
  const installed = new Set(
    registry.filter(([list]) => list !== "peerDependencies").map(([, name]) => name),
  );
  const added = changed.filter(
    ([list, name, v]) =>
      isRegistryRange(v) && !(list === "peerDependencies" ? peers : installed).has(name),
  );
  return { held, added: [...new Set(added.map(([, name]) => name))] };
}

/**
 * The packages this head's security review looked up, from its PR comment; null when the comment is
 * another head's. `review-gate.mjs` writes both markers, each on a line of its own, above any text
 * an agent or the PR's author wrote.
 */
export function reviewedPackages(comment: string, headSha: string): Set<string> | null {
  const [marker, reviewed, packages] = comment.split("\n");
  if (marker !== SECURITY_MARKER) return null;
  if (reviewed !== `<!-- reviewed-sha: ${headSha} -->`) return null;
  const names = /^<!-- new-packages: ([^<>]+) -->$/.exec(packages ?? "")?.[1];
  return new Set(names?.split(" ") ?? []);
}

/** Every run of `name` from the reporter the branch rules trust finished and succeeded. */
function succeeded(name: string, required: RequiredCheck[], checks: readonly HeadCheck[]) {
  const sourceId = required.find((r) => r.name === name)?.sourceId ?? null;
  if (sourceId === null) return false;
  const runs = checks.filter((c) => c.name === name && c.sourceId === sourceId);
  return runs.length > 0 && runs.every((c) => c.conclusion === "success");
}

export interface ManifestVerdict {
  /** Changed manifests that hold no PR by themselves. */
  cleared: string[];
  /** One line per manifest that does hold it. */
  notes: string[];
}

export interface HeadToJudge {
  repo: string;
  pr: Pick<PullRequest, "number" | "headSha" | "baseRef">;
  files: readonly ChangedFile[];
  required: RequiredCheck[];
  checks: readonly HeadCheck[];
  /** AI-1518: the kept security review of a PR reviewed from the default branch; absent: none is. */
  securityFromMain?: SecurityFromMain | undefined;
}

/** This head's passed security review: the kept one, else its workflow's comment; null: none. */
async function passedReview(
  host: Pick<CodeHost, "reviewComment">,
  { repo, pr, required, checks, securityFromMain }: HeadToJudge,
): Promise<string | null> {
  const kept = await securityFromMain?.();
  if (kept) return kept.passed ? kept.text : null;
  return succeeded("security-review", required, checks)
    ? host.reviewComment(repo, pr.number, SECURITY_MARKER, COMMENT_MAX)
    : null;
}

/**
 * Why the packages a PR gains weren't all checked on this head; null when they were. `looked` reads
 * which ones the security review says it looked up.
 */
export async function uncheckedWhy(
  host: Pick<CodeHost, "reviewComment">,
  head: HeadToJudge,
  added: string[],
  looked: (comment: string, headSha: string) => ReadonlySet<string> | null = reviewedPackages,
): Promise<string | null> {
  if (!succeeded(DEPENDENCY_REVIEW_CHECK, head.required, head.checks)) {
    return `it adds ${listed(added)}, and dependency review hasn't passed on this commit`;
  }
  const review = await passedReview(host, head);
  const seen = review === null ? null : looked(review, head.pr.headSha);
  const missing = added.filter((name) => !seen?.has(name));
  return missing.length > 0
    ? `it adds ${listed(missing)}, which this commit's security review didn't look up`
    : null;
}

/** Judges each `package.json` the PR changes. Reads nothing when it changes none. */
export async function judgeManifests(
  host: Pick<CodeHost, "readFile" | "reviewComment">,
  head: HeadToJudge,
): Promise<ManifestVerdict> {
  // A renamed manifest counts under both names (`protectedFiles`): never cleared.
  const paths = head.files.filter((f) => isManifest(f.path) && !f.previousPath).map((f) => f.path);
  const verdict: ManifestVerdict = { cleared: [], notes: [] };
  const read = paths.slice(0, MAX_MANIFESTS);
  if (paths.length > read.length) {
    verdict.notes.push(`${paths.length - read.length} more package.json files weren't read`);
  }
  const changes = await Promise.all(
    read.map(async (path) => {
      try {
        const [base, text] = await Promise.all([
          host.readFile(head.repo, path, head.pr.baseRef),
          host.readFile(head.repo, path, head.pr.headSha),
        ]);
        return { path, ...manifestChange(base, text) };
      } catch {
        return { path, held: ["it couldn't be read"], added: [] };
      }
    }),
  );
  const added = [...new Set(changes.flatMap((c) => c.added))];
  // One comment read covers every file, and none happens when no package is new.
  const unchecked =
    added.length > 0
      ? await uncheckedWhy(host, head, added).catch(
          () => `it adds ${listed(added)}, and the security review's comment couldn't be read`,
        )
      : null;
  for (const { path, held, added: names } of changes) {
    const why = names.length > 0 && unchecked ? [...held, unchecked] : held;
    if (why.length === 0) verdict.cleared.push(path);
    else verdict.notes.push(`${shown(path)}: ${why.join("; ")}`);
  }
  return verdict;
}
