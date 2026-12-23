import type { ChangedPatch, CodeHost, Listing, OpenPullRequest } from "@andy/contracts";

/**
 * When an unowned PR is superseded (AI-991, ADR-0479), from the code host's facts only, never
 * the PR's title or description:
 *
 * - (a) its change is already on main: the host's trial merge onto main's tip changes no file
 *   (`CodeHost.mergeChangesNothing`);
 * - (b) another open unowned PR from the same bot changes the same manifest entries to newer
 *   versions (`supersedes`, below).
 *
 * Anything that can't be shown leaves the PR open: a patch the host left out, a manifest line
 * that isn't a plain `name: version` entry, a version that isn't plain dotted numbers.
 */

/** Manifest files whose entries are read: npm's and Go's. */
const MANIFESTS = new Set(["package.json", "go.mod"]);
/** `"name": "version",` in package.json. */
const NPM_ENTRY = /^\s*"([^"\s]{1,214})"\s*:\s*"([^"]{1,100})"\s*,?\s*$/;
/** `module vX.Y.Z` in go.mod, optionally after `require` and before `// indirect`. */
const GO_ENTRY =
  /^\s*(?:require\s+)?([A-Za-z0-9._~/-]{1,200})\s+(v[0-9][^\s]{0,99})(?:\s*\/\/\s*indirect)?\s*$/;
/** Lines of a go.mod that carry no entry. */
const GO_SYNTAX = /^\s*(?:require\s*\(|\)|\/\/.*)?\s*$/;

/** One manifest entry a PR changes: `from` on its base, `to` on its head. */
export interface Bump {
  from: string;
  to: string;
}

const basename = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** The plain dotted numbers of a version (`^1.2.3`, `v1.2`, `pnpm@9.1.0`); null otherwise. */
export function versionNumbers(version: string): number[] | null {
  const bare = version.slice(version.lastIndexOf("@") + 1).replace(/^[\^~=v]+/, "");
  if (!/^\d{1,9}(?:\.\d{1,9}){0,3}$/.test(bare)) return null;
  return bare.split(".").map(Number);
}

/** True when `a` is a strictly newer plain version than `b`; null when either isn't plain. */
export function isNewer(a: string, b: string): boolean | null {
  const x = versionNumbers(a);
  const y = versionNumbers(b);
  if (!x || !y) return null;
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d) return d > 0;
  }
  return false;
}

/**
 * A changed line's entry: `skip` for a context line, a blank or go.mod syntax; null when the line
 * isn't a plain entry.
 */
function entryOf(go: boolean, line: string): [string, string] | "skip" | null {
  const text = line.slice(1);
  if (!text.trim() || (go && GO_SYNTAX.test(text))) return "skip";
  const m = (go ? GO_ENTRY : NPM_ENTRY).exec(text);
  return m ? [m[1] as string, m[2] as string] : null;
}

/** One manifest's changed entries from its patch, by name; null when a line can't be read. */
function entriesOf(file: string, patch: string): Map<string, Bump> | null {
  const go = file === "go.mod";
  const removed = new Map<string, string>();
  const added = new Map<string, string>();
  for (const line of patch.split("\n")) {
    const sign = line.charAt(0);
    if (sign !== "-" && sign !== "+") continue;
    const entry = entryOf(go, line);
    if (entry === "skip") continue;
    if (!entry) return null;
    const [name, version] = entry;
    const side = sign === "-" ? removed : added;
    // The same name twice on one side (dependencies and devDependencies) must agree.
    if (side.has(name) && side.get(name) !== version) return null;
    side.set(name, version);
  }
  const bumps = new Map<string, Bump>();
  for (const name of new Set([...removed.keys(), ...added.keys()])) {
    const from = removed.get(name);
    const to = added.get(name);
    // An entry added or dropped is no version bump.
    if (from === undefined || to === undefined) return null;
    if (from !== to) bumps.set(name, { from, to });
  }
  return bumps;
}

/**
 * The manifest entries a PR's files change, keyed `<path>\0<name>`; null when it changes none
 * or any manifest's patch can't be read whole.
 */
export function manifestBumps(files: readonly ChangedPatch[]): Map<string, Bump> | null {
  const out = new Map<string, Bump>();
  for (const f of files) {
    const name = basename(f.path);
    if (!MANIFESTS.has(name)) continue;
    if (f.patch === null || f.previousPath !== null) return null;
    const entries = entriesOf(name, f.patch);
    if (!entries) return null;
    for (const [entry, bump] of entries) out.set(`${f.path}\0${entry}`, bump);
  }
  return out.size ? out : null;
}

/**
 * Whether `newer` replaces `older` (both the same bot's open PRs): both file lists are whole,
 * `newer` changes every file `older` does, and every manifest entry `older` changes `newer`
 * changes to a strictly newer plain version.
 */
export function supersedes(older: Listing<ChangedPatch>, newer: Listing<ChangedPatch>): boolean {
  if (!older.complete || !newer.complete) return false;
  const paths = new Set(newer.items.map((f) => f.path));
  if (older.items.some((f) => !paths.has(f.path))) return false;
  const was = manifestBumps(older.items);
  const now = manifestBumps(newer.items);
  if (!was || !now) return false;
  for (const [key, bump] of was) {
    const next = now.get(key);
    if (!next || isNewer(next.to, bump.to) !== true) return false;
  }
  return true;
}

/** The comment on an unowned PR whose change is already on main. */
export const onMainComment = () =>
  "Closed by andy-intelligence: this PR's change is already on the default branch (merging it now would change no file), and no ticket owns it (AI-991).";

/** The comment on an unowned PR a newer one from the same bot replaces. */
export const replacedComment = (newer: { number: number; url: string }) =>
  `Closed by andy-intelligence: #${newer.number} (${newer.url}), opened by the same bot, changes the same dependencies to newer versions, and no ticket owns this PR (AI-991).`;

/** Changed-file lists with patches read per project per run, to find a replacing PR. */
export const MAX_PATCH_READS = 6;

/** Why a superseded PR closes: its comment, its owner ticket's reason, and the log's fields. */
export interface Supersession {
  comment: string;
  reason: string;
  log: { on: "main" } | { by: number };
}

/** Patch lists read this run, and how many more may be. */
export interface PatchReads {
  left: number;
  byPr: Map<string, Listing<ChangedPatch>>;
}

export const patchReads = (): PatchReads => ({ left: MAX_PATCH_READS, byPr: new Map() });

type SupersedeHost = Pick<CodeHost, "mergeChangesNothing" | "listChangedPatches">;

function log(severity: "INFO" | "WARNING", message: string, fields: object) {
  console.log(JSON.stringify({ severity, message, component: "unowned-prs", ...fields }));
}

const errorText = (err: unknown) =>
  (err instanceof Error ? err.message : String(err)).slice(0, 300);

/**
 * Closes a superseded PR through the host, which refuses one whose head moved from
 * `pr.headSha`, then settles its owner ticket (`settle`: Cancelled with `why.reason`). Never
 * throws: a failed close leaves the owner as it was; a failed settle is left to the close
 * webhook or the next sweep.
 */
export async function closeSuperseded(
  host: Pick<CodeHost, "closePullRequest">,
  c: {
    repo: string;
    pr: OpenPullRequest;
    why: Supersession;
    owner: string;
    settle: () => Promise<void>;
  },
): Promise<"closed" | "refused" | "failed"> {
  const at = { repo: c.repo, pr: c.pr.number };
  try {
    if (!(await host.closePullRequest(c.repo, c.pr.number, c.pr.headSha, c.why.comment))) {
      log("INFO", "superseded PR close refused", at);
      return "refused";
    }
  } catch (err) {
    log("WARNING", "superseded PR close failed", { ...at, error: errorText(err) });
    return "failed";
  }
  log("INFO", "superseded PR closed", { ...at, ...c.why.log });
  try {
    await c.settle();
  } catch (err) {
    log("WARNING", "superseded PR owner not settled", {
      ...at,
      ticket: c.owner,
      error: errorText(err),
    });
  }
  return "closed";
}

/** A PR's changed files with patches, read once per run; null past the run's read cap. */
async function patchesOf(
  host: SupersedeHost,
  patches: PatchReads,
  repo: string,
  n: number,
): Promise<Listing<ChangedPatch> | null> {
  const key = `${repo.toLowerCase()}#${n}`;
  const known = patches.byPr.get(key);
  if (known) return known;
  if (patches.left <= 0) {
    log("INFO", "unowned PR patch reads capped", { repo, pr: n, cap: MAX_PATCH_READS });
    return null;
  }
  patches.left--;
  const listing = await host.listChangedPatches(repo, n);
  patches.byPr.set(key, listing);
  return listing;
}

/**
 * Why an unowned PR is superseded (a, then b above); null when that can't be shown. `rivals`:
 * the repo's open unowned bot PRs not closed this run; only those by the same login count,
 * newest first. `conflicts` true skips (a): a conflicting PR has no trial merge.
 */
export async function supersession(
  host: SupersedeHost,
  patches: PatchReads,
  at: {
    repo: string;
    pr: OpenPullRequest;
    bot: boolean;
    conflicts: boolean | null;
    rivals: readonly OpenPullRequest[];
  },
): Promise<Supersession | null> {
  const { repo, pr } = at;
  if (at.conflicts !== true && (await host.mergeChangesNothing(repo, pr.number, pr.headSha))) {
    return {
      comment: onMainComment(),
      reason: `PR #${pr.number} closed automatically: its change is already on main.`,
      log: { on: "main" },
    };
  }
  if (!at.bot) return null;
  const login = pr.author.toLowerCase();
  const rivals = at.rivals
    .filter((b) => b.number !== pr.number && b.author.toLowerCase() === login)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  if (!rivals.length) return null;
  const own = await patchesOf(host, patches, repo, pr.number);
  if (!own) return null;
  for (const rival of rivals) {
    const theirs = await patchesOf(host, patches, repo, rival.number);
    if (!theirs) return null;
    if (supersedes(own, theirs)) {
      return {
        comment: replacedComment(rival),
        reason: `PR #${pr.number} closed automatically: PR #${rival.number} from the same bot changes the same dependencies to newer versions.`,
        log: { by: rival.number },
      };
    }
  }
  return null;
}

/**
 * `supersession`, never throwing: a failed read (a 5xx, a diff past the host's file limit) is
 * logged and the PR judged not superseded, so one PR never stops the sweep of the others.
 */
export async function supersessionOrNull(
  ...args: Parameters<typeof supersession>
): Promise<Supersession | null> {
  try {
    return await supersession(...args);
  } catch (err) {
    log("WARNING", "unowned PR supersession read failed", {
      repo: args[2].repo,
      pr: args[2].pr.number,
      error: errorText(err),
    });
    return null;
  }
}
