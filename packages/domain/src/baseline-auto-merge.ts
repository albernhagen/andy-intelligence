import type {
  ChangedFile,
  Listing,
  MergeMode,
  OpenPullRequest,
  PullRequestCommit,
  RepoTree,
  TreeFile,
} from "@andy/contracts";
import { baselineBranch } from "./baseline-branch";
import { protectedFiles, withoutAutopilotKept } from "./gate";
import { keptFiles, type MergeVerdict } from "./merge-verdict";

/**
 * Platform files update PRs that merge on their own (AI-978, ADR-0372). A `baseline/update-*` PR
 * the App opened, holding only the App's commits, has no ticket; the merge verdict treats it as
 * ready for review. It still waits for Andy when it changes any owner-review path: the gate's
 * protected paths (`.github/**`, `lefthook.yml`, `AGENTS.md`, ...; the longer list unless the
 * project is on Autopilot), the kept paths, or a pattern in the repo's CODEOWNERS on its default
 * branch. Pure: the caller reads the facts.
 */

/** The changed paths that keep a baseline update PR for Andy, renames under both names. */
export function baselineOwnerFiles(
  files: readonly ChangedFile[],
  codeowners: string[],
  autopilot: boolean,
): string[] {
  return [
    ...new Set([
      ...protectedFiles(
        [...files],
        autopilot ? withoutAutopilotKept(codeowners) : codeowners,
        autopilot,
      ),
      ...keptFiles(files, autopilot),
    ]),
  ];
}

/**
 * PR `number` on `headRef` as the host lists it, when it is a baseline update PR the App opened: an
 * update branch, listed as opened by the App, not from a fork. Null for any other, or not listed.
 */
export function appUpdatePr(
  pr: { number: number; headRef: string },
  open: Listing<OpenPullRequest> | null,
): OpenPullRequest | null {
  if (baselineBranch(pr.headRef)?.kind !== "update") return null;
  const listed = open?.items.find((p) => p.number === pr.number);
  if (!listed || listed.authorKind !== "app" || listed.fromFork) return null;
  return listed.headRef === pr.headRef ? listed : null;
}

/**
 * Whether PR `number` on `headRef` is a baseline update PR the App opened (`appUpdatePr`) and
 * alone wrote: every commit on it by that same login with a signature the code host verified. An
 * unverified commit (a git author name typed to match the App's), a listing cut short, or a PR
 * not in it, is not (fail closed).
 */
export function isAppBaselineUpdate(
  pr: { number: number; headRef: string },
  open: Listing<OpenPullRequest> | null,
  commits: Listing<PullRequestCommit>,
): boolean {
  const listed = appUpdatePr(pr, open);
  if (!listed) return false;
  if (!commits.complete || commits.items.length === 0) return false;
  return commits.items.every((c) => c.verified === true && c.author === listed.author);
}

/**
 * The verdict with the owner-review paths added: `kept_path` and the files, so the PR waits for
 * Andy. Andy's own Merge (`ownerApproval`) waives `kept_path`, as it does for any PR (ADR-0157).
 */
export function withOwnerFiles(
  verdict: MergeVerdict,
  ownerFiles: string[],
  ownerApproval = false,
): MergeVerdict {
  if (ownerFiles.length === 0) return verdict;
  const kept = [...new Set([...verdict.keptFiles, ...ownerFiles])].slice(0, 50);
  const reasons =
    ownerApproval || verdict.reasons.includes("kept_path")
      ? verdict.reasons
      : [...verdict.reasons, "kept_path" as const];
  return { ...verdict, keptFiles: kept, reasons, verdict: reasons.length ? "wait" : "merge" };
}

/**
 * Who merges an update PR, for its description: `own` (no owner-review path and the project's
 * mode is Merge when green), `owner_files` (it changes one, or they couldn't be read: null),
 * or `mode` (the merge mode leaves it to Andy).
 */
export type BaselineMerger = "own" | "owner_files" | "mode";

export function baselineMerger(
  ownerFiles: string[] | null,
  mode: MergeMode | null,
): BaselineMerger {
  if (ownerFiles === null || ownerFiles.length > 0) return "owner_files";
  return mode === "all-clean" ? "own" : "mode";
}

/**
 * Whether an update PR's content is exactly the released platform files (AI-1432). Evidence only:
 * it never changes the merge verdict or who merges, and it says nothing about whether the release
 * is good.
 */
export interface ReleaseMatch {
  matches: boolean;
  /** Why there is no match when the files weren't compared; null when they were. */
  reason: string | null;
  /** Changed files whose content or file mode isn't the released one. */
  differs: string[];
  /** Changed files the release wouldn't write. */
  extra: string[];
  /** Files the release would write that the PR doesn't change. */
  missing: string[];
  /** Files compared equal, when it matches. */
  files: number;
}

/** No match, for a reason that stopped the check before the files were compared. */
export const noReleaseMatch = (reason: string): ReleaseMatch => ({
  matches: false,
  reason,
  differs: [],
  extra: [],
  missing: [],
  files: 0,
});

/** A plain, non-executable file: the only mode the App commits. */
const PLAIN_FILE = "100644";

/**
 * Compares the files a PR changes with the ones the release writes, by content id at the PR's
 * head. A match needs the same paths, equal ids and plain files; a rename counts its old path as
 * extra (the App never removes a file), and a deleted file has no id, so it differs. Either
 * listing cut short is no match.
 */
export function compareReleaseFiles(
  changed: Listing<ChangedFile>,
  head: RepoTree,
  expected: readonly Pick<TreeFile, "path" | "sha">[],
): ReleaseMatch {
  if (!changed.complete || head.truncated) {
    return noReleaseMatch("GitHub cut the list of its files short");
  }
  const want = new Map(expected.map((f) => [f.path, f.sha]));
  const have = new Map(head.files.map((f) => [f.path, f]));
  const paths = new Set(changed.items.map((f) => f.path));
  const renamed = changed.items.flatMap((f) => (f.previousPath === null ? [] : [f.previousPath]));
  const differs = [...paths].filter((p) => {
    const file = have.get(p);
    return want.has(p) && (file?.sha !== want.get(p) || file?.mode !== PLAIN_FILE);
  });
  const extra = [...new Set([...[...paths].filter((p) => !want.has(p)), ...renamed])];
  const missing = [...want.keys()].filter((p) => !paths.has(p));
  const matches = paths.size > 0 && [differs, extra, missing].every((l) => l.length === 0);
  const reason = paths.size === 0 && want.size === 0 ? "it changes no file" : null;
  return { matches, reason, differs, extra, missing, files: matches ? paths.size : 0 };
}

const MATCH_START = "<!-- andy-intelligence:release-match (edits inside are replaced) -->";
const MATCH_END = "<!-- /andy-intelligence:release-match -->";
/** Paths named per list in the description; the rest are counted. */
const MATCH_FILES_SHOWN = 5;

/** A path as inline code: it can come from the PR, so nothing in it may render or end the block. */
const code = (path: string) => `\`${path.replace(/[`\r\n<>]/g, "'").slice(0, 200)}\``;

function named(label: string, paths: string[]): string[] {
  if (paths.length === 0) return [];
  const more = paths.length - MATCH_FILES_SHOWN;
  const shown = paths.slice(0, MATCH_FILES_SHOWN).map(code).join(", ");
  return [`- ${label}: ${shown}${more > 0 ? ` and ${more} more` : ""}`];
}

/** What the PR's description says about the match, naming the commit it was checked at. */
export function releaseMatchNote(match: ReleaseMatch, headSha: string): string {
  const at = `\`${headSha.slice(0, 7)}\``;
  if (match.matches) {
    return `**Matches the release.** At commit ${at}, all ${match.files} changed files are byte for byte the released platform files, rendered with this project's settings. This doesn't change who merges it.`;
  }
  const lead = `**Doesn't match the release.** Checked at commit ${at}`;
  if (match.reason !== null) return `${lead}: ${match.reason}. This doesn't change who merges it.`;
  return [
    `${lead}, against the released platform files rendered with this project's settings. This doesn't change who merges it.`,
    "",
    ...named("Different content or file mode", match.differs),
    ...named("Not in the release", match.extra),
    ...named("Missing from this PR", match.missing),
  ].join("\n");
}

/** The description with `note` in its own block: replaced where it is, else added at the end. */
export function withReleaseMatchNote(body: string, note: string): string {
  const block = `${MATCH_START}\n${note}\n${MATCH_END}`;
  const start = body.indexOf(MATCH_START);
  const end = start < 0 ? -1 : body.indexOf(MATCH_END, start);
  if (end < 0) return `${body.trimEnd()}\n\n${block}\n`;
  return `${body.slice(0, start)}${block}${body.slice(end + MATCH_END.length)}`;
}
