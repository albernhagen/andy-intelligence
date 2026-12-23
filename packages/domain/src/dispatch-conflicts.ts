import {
  RUN_TOUCHES_MAX,
  isTouchPath,
  isTouchProse,
  stripTouchNote,
  type InFlightRun,
  type Run,
} from "@andy/contracts";
import { isInFlight } from "./dispatch-caps";

/**
 * Conflict-aware dispatch (ADR-0080, ADR-0047, ADR-0058). Pure: `BuildDispatcher` and the status
 * line gather the runs; `RunService` reserves ADR numbers with these rules.
 *
 * `touches` is untrusted agent text (refine drafts it), so only a safe subset is matched, with
 * no regular expressions: literal segments, `*` within a segment and `**` as a whole segment,
 * within the limits of `TOUCH_LIMITS` (contracts, `isTouchPath`). Anything else makes the whole
 * list unknown, which overlaps everything: it only delays a run. Only in `overlaps`, prose entries
 * (AI-1131) are skipped instead.
 */

/** "./a/B/" → "a/b/**": a trailing slash names a directory; case is ignored (errs to overlap). */
function normalize(path: string): string {
  const p = path
    .trim()
    .replace(/^\.?\//, "")
    .toLowerCase();
  return p.endsWith("/") ? `${p}**` : p;
}

/** A normalized entry in the safe subset; the one rule lives in contracts (`isTouchPath`). */
function isSafe(path: string): boolean {
  return path.length > 0 && isTouchPath(path);
}

/** The list normalized, or null when it is unknown: empty, too long, or with an unsafe entry. */
function safeList(list: readonly string[]): string[] | null {
  if (list.length === 0 || list.length > RUN_TOUCHES_MAX) return null;
  const out = list.map(normalize);
  return out.every(isSafe) ? out : null;
}

/**
 * AI-1131: a list's entries, normalized, for `overlaps`. A trailing note is stripped and a prose
 * entry (a space or other non-path character) is skipped, so known paths plus one note still
 * overlap only on the paths. Any other unsafe entry (`..`, too many segments or stars, too long)
 * still makes the list unknown, as before. Null also when no path is left, or the list is empty or
 * too long.
 */
function knownEntries(list: readonly string[]): string[] | null {
  if (list.length === 0 || list.length > RUN_TOUCHES_MAX) return null;
  const out = list.filter((e) => !isTouchProse(e)).map((e) => normalize(stripTouchNote(e)));
  return out.length > 0 && out.every(isSafe) ? out : null;
}

/** The part before the first `*`: every path the glob matches starts with it. */
function staticPrefix(glob: string): string {
  const i = glob.indexOf("*");
  return i < 0 ? glob : glob.slice(0, i);
}

/** One segment against a pattern where `*` is any run of characters: two pointers, no backtracking blow-up. */
function segmentMatches(pattern: string, text: string): boolean {
  let [p, t, star, mark] = [0, 0, -1, 0];
  while (t < text.length) {
    if (p < pattern.length && pattern[p] === text[t]) {
      p++;
      t++;
    } else if (p < pattern.length && pattern[p] === "*") {
      star = p++;
      mark = t;
    } else if (star >= 0) {
      p = star + 1;
      t = ++mark;
    } else return false;
  }
  while (pattern[p] === "*") p++;
  return p === pattern.length;
}

/** Whether the glob matches the path, segment by segment (`**`: any number of segments). */
export function globMatches(glob: string, path: string): boolean {
  const [g, s] = [glob.split("/"), path.split("/")];
  // memo[i][j]: does g[i..] match s[j..]? Bounded by TOUCH_LIMITS.segments squared.
  const memo = new Map<number, boolean>();
  const match = (i: number, j: number): boolean => {
    const key = i * (s.length + 1) + j;
    const known = memo.get(key);
    if (known !== undefined) return known;
    let result: boolean;
    if (i === g.length) result = j === s.length;
    else if (g[i] === "**") result = match(i + 1, j) || (j < s.length && match(i, j + 1));
    else result = j < s.length && segmentMatches(g[i]!, s[j]!) && match(i + 1, j + 1);
    memo.set(key, result);
    return result;
  };
  return match(0, 0);
}

/** A literal names a file or a directory, so it covers itself and everything under it. */
function literalsOverlap(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

const lastSegment = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

/** A segment with a dot after its first character names a file (`.github` is a directory). */
const namesFile = (segment: string): boolean => segment.lastIndexOf(".") > 0;

/**
 * AI-1164: whether two last segments could name the same file. A necessary test only: the
 * literal text before the first `*` and after the last `*` must agree. `**`, or a plain segment
 * that may be a directory (`src`, `.github`), can hold anything.
 */
function namesCanMatch(a: string, b: string): boolean {
  const holdsAnything = (s: string) => s === "**" || (!s.includes("*") && !namesFile(s));
  if (holdsAnything(a) || holdsAnything(b)) return true;
  const ends = (s: string): [string, string] => {
    const [i, j] = [s.indexOf("*"), s.lastIndexOf("*")];
    return i < 0 ? [s, s] : [s.slice(0, i), s.slice(j + 1)];
  };
  const [[leadA, trailA], [leadB, trailB]] = [ends(a), ends(b)];
  return (
    (leadA.startsWith(leadB) || leadB.startsWith(leadA)) &&
    (trailA.endsWith(trailB) || trailB.endsWith(trailA))
  );
}

function pairOverlaps(a: string, b: string): boolean {
  const [globA, globB] = [a.includes("*"), b.includes("*")];
  if (!globA && !globB) return literalsOverlap(a, b);
  if (globA && globB) {
    // Two globs: overlap unless their fixed prefixes diverge or their file names can't match.
    // Errs towards overlap, which only delays a run; missing an overlap would cause a conflict.
    const [pa, pb] = [staticPrefix(a), staticPrefix(b)];
    return (
      (pa.startsWith(pb) || pb.startsWith(pa)) && namesCanMatch(lastSegment(a), lastSegment(b))
    );
  }
  const [glob, literal] = globA ? [a, b] : [b, a];
  const prefix = staticPrefix(glob);
  // The glob matches the file; the literal is a directory holding the glob's paths; or the
  // literal may be a directory a `**` glob descends into. A literal whose last segment has a
  // dot names a file, which only a match covers (AI-1164).
  return (
    globMatches(glob, literal) ||
    prefix.startsWith(`${literal}/`) ||
    (glob.includes("**") && !namesFile(lastSegment(literal)) && literal.startsWith(prefix))
  );
}

/**
 * Whether a `touches` list names paths the overlap rule can read: not empty, within the limits,
 * and every entry in the safe subset. Prose such as "merge path" is unknown.
 */
export function knownTouches(list: readonly string[]): boolean {
  return safeList(list) !== null;
}

/**
 * AI-854: the changed paths that no entry of `touches` covers (a literal covers itself and
 * everything under it), in the given order. Null when the list is unknown (empty or prose), so
 * there is nothing to compare. Case is ignored, as in `overlaps`.
 */
export function pathsOutsideTouches(
  touches: readonly string[],
  paths: readonly string[],
): string[] | null {
  const globs = safeList(touches);
  if (!globs) return null;
  return paths.filter((path) => {
    const p = normalize(path);
    return !globs.some((g) => globMatches(g, p) || (!g.includes("*") && p.startsWith(`${g}/`)));
  });
}

/**
 * Whether two `touches` lists can edit the same file: any glob of one matches or contains any
 * glob of the other, leaving out shared doc folders and a hub file both name (`SHARED_HUB_FILES`). Entries outside the safe
 * subset are skipped (AI-1131); a list with no known path at all (empty, or all prose) overlaps
 * everything.
 */
export function overlaps(a: readonly string[], b: readonly string[]): boolean {
  const [sa, sb] = [knownEntries(a), knownEntries(b)];
  if (!sa || !sb) return true;
  // The same plain path on both sides always conflicts, so a file with no extension that
  // `isBroad` reads as a folder is still caught (AI-1169).
  const samePath = (x: string) =>
    !x.includes("*") && !isSharedDoc(x) && !bothNameHubFile(x, x) && sb.includes(x);
  if (sa.some(samePath)) return true;
  const keep = (x: string) => !isSharedDoc(x) && !isBroad(x);
  const [ca, cb] = [sa.filter(keep), sb.filter(keep)];
  return ca.some((x) => cb.some((y) => !bothNameHubFile(x, y) && pairOverlaps(x, y)));
}

/**
 * AI-1089: doc folders many tickets edit, which never need a lease. Each build writes its ADR
 * under its own reserved number, and security, feature and build-log notes are small text edits
 * an update from main merges (AI-715). `overlaps` ignores entries inside these, for file leases
 * and running builds alike, so only code and config paths conflict. Lower case, as `normalize`.
 */
export const SHARED_DOC_DIRS = [
  "docs/architecture/adr",
  "docs/security",
  "docs/features",
  "docs/build-log",
] as const;

/** Whether a normalized `touches` entry names only paths inside a shared doc folder. */
export function isSharedDoc(entry: string): boolean {
  const fixed = staticPrefix(entry);
  const glob = entry.includes("*");
  return SHARED_DOC_DIRS.some(
    (dir) =>
      fixed.startsWith(`${dir}/`) ||
      (!glob && (entry === dir || entry === `${dir}.md`)) ||
      // `docs/build-log*` names the log file and its folder.
      (glob && dir === "docs/build-log" && fixed === dir),
  );
}

/**
 * AI-1169: whether a normalized entry names a whole folder rather than files: its last part is
 * `**` or `*`, or it is a plain folder path (no `*`, no file extension). `overlaps` leaves these
 * out, as it does shared doc folders: a folder-wide pattern held back every build near it, and a
 * real conflict now settles itself (an open PR's lease narrows to its changed files, AI-1168, and
 * a conflicting PR gets an update from main, AI-715). Entries that name files still conflict.
 */
export function isBroad(entry: string): boolean {
  const last = lastSegment(entry);
  if (last === "**" || last === "*") return true;
  return !entry.includes("*") && !namesFile(last) && !EXTENSIONLESS_FILES.has(last);
}

/** Files with no extension, which a plain path names as a file, not a folder (lower case). */
const EXTENSIONLESS_FILES = new Set([
  "dockerfile",
  "makefile",
  "justfile",
  "procfile",
  "codeowners",
  "license",
  "notice",
  ".gitignore",
  ".gitattributes",
  ".dockerignore",
  ".prettierignore",
  ".editorconfig",
  ".npmrc",
  ".nvmrc",
]);

/**
 * AI-1137: the two big files most tickets add one line to, a schema or export in the contracts
 * entities and a line of wiring in the API's services. Two PRs that each add one conflict only
 * mechanically, and an update from main merges that (AI-715). Listing them as conflicts let one
 * build hold back the whole Ready queue. `overlaps` ignores a pair where both lists name the same
 * hub file exactly; a glob over it (a broad refactor) still overlaps. Touches still name them, so
 * the touches check still covers them. Splitting
 * the files (AI-1133) replaces this list. Lower case, as `normalize`.
 */
export const SHARED_HUB_FILES = [
  "packages/contracts/src/entities/index.ts",
  "apps/api/src/services.ts",
] as const;

/** Whether two normalized `touches` entries are the same hub file, which never conflicts. */
function bothNameHubFile(a: string, b: string): boolean {
  return a === b && (SHARED_HUB_FILES as readonly string[]).includes(a);
}

/**
 * Runs that can conflict: build runs in flight (`isInFlight`, the one definition the caps, the
 * in-flight view and the status line share). Refine and plan runs are read-only. A task eval
 * case (AI-700) is a build run with no ticket and no touches that opens no PR and writes nothing
 * to the repo, so it never conflicts (AI-1122: its empty touches blocked every build).
 */
export function editingRuns(runs: readonly Run[], now: Date): Run[] {
  return runs.filter((r) => r.step === "build" && !r.evalCase && isInFlight(r, now));
}

/**
 * The first in-flight run (oldest first) whose touches overlap the ticket's, or null. A ticket
 * with no touches runs only when nothing is in flight. The ticket's own run never blocks it.
 */
export function blockingRun(
  ticket: { id: string; touches: readonly string[] },
  inFlight: readonly Run[],
): Run | null {
  return (
    [...inFlight]
      .filter((r) => r.ticketId !== ticket.id)
      .sort(
        (a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? "") || a.id.localeCompare(b.id),
      )
      .find((r) => overlaps(ticket.touches, r.touches)) ?? null
  );
}

/**
 * The key of the in-flight build (oldest first) a Ready ticket waits on, for its status line:
 * the same rule as `blockingRun`, over the in-flight view the UI and MCP already read.
 */
export function overlappingKey(
  ticket: { key: string; touches: readonly string[] },
  inFlight: readonly InFlightRun[],
): string | null {
  const hit = inFlight.find(
    (r) => r.step === "build" && r.ticketKey !== ticket.key && overlaps(ticket.touches, r.touches),
  );
  return hit ? (hit.ticketKey ?? "an agent task") : null;
}

/** What a build run records at start: the ticket's touches plus the approved plan's files. */
export function runTouches(
  ticketTouches: readonly string[],
  planFiles: readonly string[] = [],
): string[] {
  // An unknown ticket stays unknown unless the plan names files.
  return [...new Set([...ticketTouches, ...planFiles])].slice(0, RUN_TOUCHES_MAX);
}

/** The highest ADR number among an ADR folder's file names (`0079-dispatch-caps.md`; AI-142). */
export function highestAdrNumber(fileNames: readonly string[]): number | null {
  const numbers = fileNames.flatMap((f) => f.match(/^(\d{4})-.+\.md$/)?.[1] ?? []).map(Number);
  return numbers.length ? Math.max(...numbers) : null;
}

/** "ADR-0080" */
export function adrLabel(n: number): string {
  return `ADR-${String(n).padStart(4, "0")}`;
}
