import type {
  ChangedFile,
  Listing,
  MergeMode,
  OpenPullRequest,
  PullRequestCommit,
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
 * Whether PR `number` on `headRef` is a baseline update PR the App opened and alone wrote: an
 * update branch, listed as opened by the App (not from a fork), and every commit on it by that
 * same login with a signature the code host verified. An unverified commit (a git author name
 * typed to match the App's), a listing cut short, or a PR not in it, is not (fail closed).
 */
export function isAppBaselineUpdate(
  pr: { number: number; headRef: string },
  open: Listing<OpenPullRequest> | null,
  commits: Listing<PullRequestCommit>,
): boolean {
  if (baselineBranch(pr.headRef)?.kind !== "update") return false;
  const listed = open?.items.find((p) => p.number === pr.number);
  if (!listed || listed.authorKind !== "app" || listed.fromFork) return false;
  if (listed.headRef !== pr.headRef) return false;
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
