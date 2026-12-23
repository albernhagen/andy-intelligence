import type { HeadCheck, Project } from "@andy/contracts";

/**
 * An unowned PR's required checks, and the sweep's offer of a clean one to the merge queue
 * (AI-992, ADR-0485). Out of `unowned-prs.ts` for its size (max-lines).
 */

const FAILED = new Set(["failure", "timed_out"]);
const PASSED = new Set(["success", "neutral", "skipped"]);

/** What the PR's required checks say on its head. */
export interface ChecksState {
  /** Required checks that failed, with when the last of them finished (null: unknown). */
  failed: string[];
  failedAt: string | null;
  /** Required checks not passed and not failed: cancelled, still running, or never run. */
  waiting: string[];
}

/** The required checks' state on a head: `required` names, `checks` the head's latest runs. */
export function checksState(
  required: readonly string[],
  checks: readonly HeadCheck[],
): ChecksState {
  const failed: string[] = [];
  const waiting: string[] = [];
  const failedTimes: string[] = [];
  for (const name of new Set(required)) {
    const runs = checks.filter((c) => c.name === name);
    const bad = runs.find((c) => c.status === "completed" && FAILED.has(c.conclusion ?? ""));
    if (bad) {
      failed.push(name);
      if (bad.completedAt) failedTimes.push(bad.completedAt);
      continue;
    }
    if (!runs.some((c) => c.status === "completed" && PASSED.has(c.conclusion ?? ""))) {
      waiting.push(name);
    }
  }
  // The newest failure counts: the PR has been red at least since then.
  const failedAt = failedTimes.sort().at(-1) ?? null;
  return { failed, failedAt, waiting };
}

/**
 * The Needs-you note for a clean unowned PR that only Andy's merge settles because it changes
 * owner-merge files (`merge-paths.ts`). Paths come from the host's changed-file list, capped and
 * shown as code.
 */
export function ownerMergeNote(repo: string, number: number, files: readonly string[]): string {
  const shown = files.slice(0, 10).map((f) => `\`${f.replace(/`/g, "")}\``);
  const more = files.length > 10 ? ` and ${files.length - 10} more` : "";
  return `Needs you: PR #${number} in ${repo} is clean and waits only for your merge: it changes owner-merge files, which only you merge: ${shown.join(", ")}${more}. Review those files and merge it, or close it. Merging or closing the PR closes this ticket.`;
}

/** What an offer of an unowned PR to the merge queue did (`PullRequestMerger.offer`). */
export interface UnownedOffer {
  /** `queued` or `merged`: in the queue; `andys_merge`: clean, but `ownerMergeFiles` keep it. */
  result: string;
  ownerMergeFiles: string[];
}

/** Offers one unowned PR to the merge queue; capped and never throwing (the merger's). */
export type OfferUnowned = (
  project: Project,
  repo: string,
  number: number,
) => Promise<UnownedOffer>;

/**
 * Offers a PR whose required checks all passed to the merge queue (the merger judges the rest
 * under the project's mode). Null when the rest of the sweep still applies; else what settled it
 * this run: queued or merged (`offered`), or waiting only for Andy's merge of its owner-merge
 * files (`flagged` on its owner ticket with them, `waits` when the flag already says so).
 */
export async function offerClean(
  offer: OfferUnowned | null,
  flag: (note: string) => Promise<boolean>,
  at: { project: Project; repo: string; number: number; checks: ChecksState },
): Promise<"offered" | "flagged" | "waits" | null> {
  if (!offer || at.checks.failed.length > 0 || at.checks.waiting.length > 0) return null;
  const offered = await offer(at.project, at.repo, at.number);
  if (offered.result === "queued" || offered.result === "merged") return "offered";
  if (offered.result !== "andys_merge" || offered.ownerMergeFiles.length === 0) return null;
  return (await flag(ownerMergeNote(at.repo, at.number, offered.ownerMergeFiles)))
    ? "flagged"
    : "waits";
}
