import { PullRequestLink, type TicketEvent } from "@andy/contracts";

/** A pull request page on github.com; group 1 is `owner/repo`. */
const PR_URL = /^https:\/\/github\.com\/([A-Za-z0-9-]+\/[A-Za-z0-9._-]+)\/pull\/\d+$/;

/**
 * The ticket's newest linked PR, any state, when its URL is a pull request page in one of the
 * project's repos (`owner/repo`, any case): the URL comes from a webhook, so it is checked.
 */
export function linkedPullRequest(
  events: readonly TicketEvent[],
  repos: readonly string[],
): { number: number; url: string; state: PullRequestLink["state"] } | null {
  const e = events.findLast((e) => e.kind === "pr_linked");
  const pr = PullRequestLink.safeParse(e?.data);
  if (!pr.success) return null;
  const repo = PR_URL.exec(pr.data.url)?.[1]?.toLowerCase();
  if (!repo || !repos.some((r) => r.toLowerCase() === repo)) return null;
  return { number: pr.data.number, url: pr.data.url, state: pr.data.state };
}

/** Whether any PR linked to the ticket is still open: each PR's latest link counts. */
export function hasOpenPullRequest(events: readonly TicketEvent[]): boolean {
  const latest = new Map<unknown, unknown>();
  for (const e of events) {
    if (e.kind === "pr_linked") latest.set(e.data.number, e.data.state);
  }
  return [...latest.values()].includes("open");
}
