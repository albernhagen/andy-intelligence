import { ExternalLink } from "lucide-react";
import type { TicketEvent } from "@andy/contracts";
import { linkedPullRequest } from "@andy/domain";

/**
 * AI-194: M7.15: Gated PRs from the phone (ADR-0115 Q5, option a). A ticket whose PR is open,
 * so waiting for Andy, links to it on github.com; on an iPhone with the GitHub app, iOS opens it
 * there, where Andy reviews and merges as himself. In Ready for review the panel also offers
 * Merge, which goes through the merge queue (AI-388, `inbox/MergeButton.tsx`).
 */

/**
 * The newest linked PR while it is open, if it is a github.com pull request in one of the
 * project's repos (`owner/repo`, any case): the URL comes from a webhook, so it is checked. Null
 * when none is linked, it closed or merged, or it points anywhere else.
 */
export function waitingPullRequest(
  events: readonly TicketEvent[],
  repos: readonly string[],
): { number: number; url: string } | null {
  const pr = linkedPullRequest(events, repos);
  return pr && pr.state === "open" ? { number: pr.number, url: pr.url } : null;
}

export function PullRequestLink({
  events,
  repos,
}: {
  events: readonly TicketEvent[];
  repos: readonly string[];
}) {
  const pr = waitingPullRequest(events, repos);
  if (!pr) return null;
  // AI-375: a button in the panel's action row; the header says the PR waits for Andy.
  return (
    <a
      href={pr.url}
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex min-h-11 items-center gap-1 rounded-md border border-border bg-raised px-3 text-sm font-medium hover:bg-muted max-sm:w-full max-sm:justify-center sm:min-h-8"
    >
      Open PR #{pr.number}
      <ExternalLink aria-hidden className="size-3.5" />
    </a>
  );
}
