import type { CodeHost } from "@andy/contracts";

/**
 * AI-574: what one finished check's webhook delivery shares between its handlers (the gate, the
 * CI fix check and the merge queue), so a busy CI hour costs few GitHub reads. A PR with 25
 * checks sends 25 "completed" deliveries per push; only the last one can change a verdict.
 */

/** A build agent's branch: `agent/<KEY>/<runId>`. */
export const AGENT_BRANCH = /^agent\/([A-Z][A-Z0-9]{0,9}-\d+)\/([^/]+)$/;

/**
 * Whether the checked commit may be on a build agent's branch: false only when the host named a
 * branch and it isn't one, so callers skip human and thread PRs without reading the host.
 */
export function mayBeAgentBranch(headBranch: string | null | undefined): boolean {
  return headBranch == null || AGENT_BRANCH.test(headBranch);
}

/** True when another required check on the head still runs; read once per delivery. */
export type ChecksRunning = () => Promise<boolean>;

/** Conclusions that are a verdict on their own: the gate looks at once, not after the rest. */
export const FAILING_CONCLUSIONS: ReadonlySet<string> = new Set([
  "failure",
  "timed_out",
  "cancelled",
  "action_required",
]);

/** How long a look that sees exactly one other required check running waits to look again. */
export const LAST_CHECK_RECHECK_MS = 2_000;

/**
 * A lazy, memoised look at whether any other required check of the default branch still runs on
 * `check.headSha` (the delivery's own check counts as finished, whatever the listing says). At
 * most four reads (repo, rules, one or two check pages), the first two cached by the code host.
 * Any doubt reads as false, so callers judge as they did before: no rules, an incomplete
 * listing, a failed read. A required check that hasn't started yet is not "running" either, so a
 * check that never comes can't stall a PR. When exactly one other required check shows running,
 * the listing is read once more after `LAST_CHECK_RECHECK_MS`: two last checks finishing together
 * could each still see the other running (listing lag), and nothing else would judge the PR.
 */
export function requiredChecksRunning(
  host: Pick<CodeHost, "getRepo" | "listRequiredChecks" | "listHeadChecks">,
  repo: string,
  check: { id: string; headSha: string },
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): ChecksRunning {
  let answer: Promise<boolean> | null = null;
  const look = async (): Promise<boolean> => {
    try {
      const branch = (await host.getRepo(repo))?.defaultBranch;
      if (!branch) return false;
      const required = await host.listRequiredChecks(repo, branch);
      if (required.length === 0) return false;
      const running = async (): Promise<number | null> => {
        const listing = await host.listHeadChecks(repo, check.headSha);
        if (!listing.complete) return null;
        return listing.items.filter(
          (c) =>
            c.status !== "completed" &&
            String(c.id ?? "") !== check.id &&
            required.some(
              (r) => r.name === c.name && (r.sourceId === null || r.sourceId === c.sourceId),
            ),
        ).length;
      };
      const first = await running();
      if (first !== 1) return (first ?? 0) > 0;
      await sleep(LAST_CHECK_RECHECK_MS);
      return ((await running()) ?? 0) > 0;
    } catch {
      return false;
    }
  };
  return () => (answer ??= look());
}
