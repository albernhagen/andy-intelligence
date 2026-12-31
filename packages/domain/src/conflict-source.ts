import type { CodeHost, MergedPrRef, SyncRunRecord } from "@andy/contracts";

/**
 * AI-853: which merged PR a conflict likely came from. The commits on the default branch that the
 * PR's head lacks are read in one compare (`listCommitsBetween`, capped at one page); the newest
 * one whose title ends in a squash merge's `(#123)` names the PR. Null when the range is unknown,
 * incomplete (past the cap the newest commit isn't in the page) or has no merged PR in it. Never
 * throws: a failed read only leaves the PR unnamed.
 */
export async function latestMergedPr(
  host: Pick<CodeHost, "listCommitsBetween">,
  repo: string,
  headSha: string,
  baseRef: string,
): Promise<MergedPrRef | null> {
  try {
    const range = await host.listCommitsBetween(repo, headSha, baseRef);
    if (!range?.commits.complete) return null;
    for (const commit of [...range.commits.items].reverse()) {
      const m = SQUASH_TITLE.exec(commit.title);
      if (m) return { number: Number(m[2]), title: (m[1] ?? "").trim().slice(0, 120) };
    }
    return null;
  } catch (err) {
    console.log(
      JSON.stringify({
        severity: "WARNING",
        message: "merged PR behind a conflict not read",
        component: "conflict-source",
        repo,
        error: (err instanceof Error ? err.message : String(err)).slice(0, 500),
      }),
    );
    return null;
  }
}

/** A squash merge's title: the PR's title, then ` (#<number>)`. */
const SQUASH_TITLE = /^(.*)\(#(\d{1,9})\)\s*$/;

/** The sentence a Needs-you note or comment uses for the merged PR; empty when unknown. */
export function mergedPrSentence(merged: MergedPrRef | null | undefined): string {
  if (!merged) return "";
  const title = merged.title ? `: ${merged.title}` : "";
  return ` The latest PR merged into main that the branch lacked: PR #${merged.number}${title}.`;
}

/** Why an update from main stopped: the PR, what stopped it, the files and the merged PR (AI-715). */
export function syncStopNote(synced: SyncRunRecord): string {
  const files = synced.conflictFiles;
  const named = files.length
    ? ` Files: ${files.slice(0, 5).join(", ")}${files.length > 5 ? ", …" : ""}.`
    : "";
  const why =
    synced.outcome === "checks_failed"
      ? "checks failed after merging main"
      : "a conflict it couldn't resolve";
  const said = synced.reason ? ` ${synced.reason}` : "";
  // AI-853: the merged PR the conflict likely came from, so Andy knows whose change met it.
  return `Update from main stopped on PR #${synced.number} (${why}).${said}${named}${mergedPrSentence(synced.mergedPr)}`;
}
