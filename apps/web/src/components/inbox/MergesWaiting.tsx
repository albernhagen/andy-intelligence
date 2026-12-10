import { TicketKey } from "@/components/TicketKey";
import type { MergeWaitReason, WaitingMerge } from "@andy/contracts";
import { Badge } from "@/components/ui/badge";
import { MergeButton, repoOfPullRequest } from "./MergeButton";
import { InlineMarkdown } from "@/components/Markdown";
import { MergeEvidence } from "./MergeEvidence";

/** Why a clean PR is Andy's to merge, in words (ADR-0124). */
export const MERGE_REASON_TEXT: Partial<Record<MergeWaitReason, string>> = {
  mode_not_set: "no merge mode saved",
  mode_manual: "manual mode",
  mode_epic: "epic mode",
  kept_path: "touches an owner-merge file",
  high_risk_path: "touches a high-risk path (low-risk mode)",
  accepted_label: "a review finding you accepted",
};

/** "touches a owner-merge file, manual mode": every reason the PR is Andy's. */
export const mergeWhy = (m: WaitingMerge) =>
  m.reasons.map((r) => MERGE_REASON_TEXT[r] ?? r).join(", ");

/**
 * A clean PR the merge mode leaves for Andy (AI-218), picked in the inbox (AI-371): its ticket,
 * the PR, why it is his, the evidence (AI-548: checks, reviews, diff, risk, coverage) and its
 * release note (the PR author's text, shown as text). Merging or closing the PR drops it from the
 * inbox. Merge puts it in the merge queue with Andy's click as his approval (AI-388); it sticks to
 * the bottom of the view, so it stays in reach however long the card is.
 */
export function MergeDetail({ merge: m }: { merge: WaitingMerge }) {
  const repo = repoOfPullRequest(m.prUrl);
  return (
    <article aria-label={`${m.ticketKey}: ${m.ticketTitle}`} className="space-y-3 text-sm">
      <header className="flex flex-wrap items-center gap-2 text-muted-foreground">
        <span>Waiting for your merge</span>
        <TicketKey
          ticketKey={m.ticketKey}
          projectId={m.projectId}
          navOpen
          className="font-mono text-xs text-foreground max-sm:inline-flex max-sm:min-h-11 max-sm:items-center"
        />
      </header>
      <h3 className="text-lg font-semibold">{m.ticketTitle}</h3>
      <p className="flex flex-wrap items-center gap-2">
        <a
          href={m.prUrl}
          rel="noreferrer"
          className="inline-flex items-center tabular-nums underline underline-offset-2 max-sm:min-h-11"
        >
          PR #{m.prNumber}
        </a>
        <Badge variant="attention">Yours: {mergeWhy(m)}</Badge>
      </p>
      {m.evidence && <MergeEvidence evidence={m.evidence} prUrl={m.prUrl} />}
      {m.note ? (
        <dl className="grid max-w-2xl grid-cols-[auto_1fr] gap-x-3 gap-y-1">
          {m.note.whatChanged && <Line label="What changed">{m.note.whatChanged}</Line>}
          {m.note.howItWorks && <Line label="How it works">{m.note.howItWorks}</Line>}
          {m.note.needsYou && <Line label="Needs you">{m.note.needsYou}</Line>}
        </dl>
      ) : (
        <p className="text-xs text-muted-foreground">No release note read.</p>
      )}
      {repo && (
        <div className="sticky bottom-0 z-10 -mx-1 border-t border-border bg-background px-1 py-2 pb-[max(0.5rem,env(safe-area-inset-bottom))]">
          <MergeButton projectId={m.projectId} repo={repo} number={m.prNumber} queue={m.queue} />
        </div>
      )}
    </article>
  );
}

function Line({ label, children }: { label: string; children: string }) {
  return (
    <>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd>
        <InlineMarkdown>{children}</InlineMarkdown>
      </dd>
    </>
  );
}
