import type { WaitingMergeQueue } from "@andy/contracts";
import { ExternalLink } from "lucide-react";
import { Button } from "@/components/ui/button";

/** `owner/repo` of a github.com pull request URL; null for anything else. */
export function repoOfPullRequest(url: string): string | null {
  return (
    /^https:\/\/github\.com\/([A-Za-z0-9-]+\/[A-Za-z0-9._-]+)\/pull\/\d+$/.exec(url)?.[1] ?? null
  );
}

/** A queued PR's place and what the queue waits for: "In the merge queue: #1 · sync requested". */
export function queueLine(queue: WaitingMergeQueue): string {
  return `In the merge queue: #${queue.position}${queue.note ? ` · ${queue.note}` : ""}`;
}

/**
 * Andy's merge (AI-1284): opens the PR on GitHub, where he reviews and merges it himself. The web
 * app no longer merges for him (it replaced AI-388's Merge button). The line beside it gives the
 * PR's place in the merge queue when the platform already queued it.
 */
export function MergeOnGitHub({
  prUrl,
  number,
  queue = null,
  variant = "default",
}: {
  prUrl: string;
  number: number;
  /** Its place in the merge queue when it is already queued; null when not. */
  queue?: WaitingMergeQueue | null;
  /** `outline` where another button is the primary one (the ticket panel's move). */
  variant?: "default" | "outline";
}) {
  // Only a github.com pull request URL becomes a link (the stored link is data).
  if (!repoOfPullRequest(prUrl)) return null;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <Button asChild size="sm" variant={variant} className="max-sm:min-h-11 max-sm:w-full">
        <a href={prUrl} target="_blank" rel="noopener noreferrer">
          Review and merge PR #{number} on GitHub
          <ExternalLink aria-hidden className="size-3.5" />
        </a>
      </Button>
      {queue && (
        <p role="status" className="text-sm text-muted-foreground">
          {queueLine(queue)}
        </p>
      )}
    </div>
  );
}
