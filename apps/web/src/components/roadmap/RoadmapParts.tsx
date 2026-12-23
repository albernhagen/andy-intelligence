import { Link } from "@tanstack/react-router";
import { MilestoneStatus } from "@andy/contracts";
import { useWaitingBreakdowns } from "@/components/EpicBreakdown";
import { MILESTONE_STATUS } from "@/components/MilestoneControls";
import { GroupAttentionBadge } from "@/components/AttentionBadge";
import { QueryError } from "@/components/Status";
import {
  formatCostShort,
  formatCostTotals,
  formatRemaining,
  formatRemainingShort,
} from "@/components/TicketCostLine";
import { Badge } from "@/components/ui/badge";
import { ActionButton } from "@/components/ui/action-button";
import { Segmented } from "@/components/ui/segmented";
import { useSetMilestoneDone, useSetMilestoneStatus } from "@/lib/queries";
import type { ChildEpic, Counts, Epic, Milestone } from "@/lib/roadmap";
import { cn } from "@/lib/utils";
import { InlineMarkdown } from "@/components/Markdown";
import { progressText } from "@/lib/format";

/**
 * Pieces the roadmap (AI-202) and the milestone page (AI-405) share: a milestone's summary and
 * status pick, an epic's row, progress and open-ticket chips.
 */

/** A milestone's name, outcome, progress and counts: its roadmap row, and the row's dragged copy. */
export function MilestoneSummary({ milestone: m }: { milestone: Milestone }) {
  const status = MILESTONE_STATUS[m.done ? "done" : m.status];
  return (
    <>
      <span className="min-w-0 flex-1 basis-48">
        <span className="block font-medium">{m.name}</span>
        {!m.done && (
          <InlineMarkdown className="block text-muted-foreground">{m.outcome}</InlineMarkdown>
        )}
      </span>
      {m.done && <Badge variant={status.variant}>{status.label}</Badge>}
      <Progress done={m.progress.done} total={m.progress.total} />
      <CostChip cost={m.cost} />
      <RemainingChip estimate={m.estimate} />
      {!m.done && <CountChips counts={m.counts} />}
    </>
  );
}

/**
 * What a milestone's or an epic's tickets have cost so far (AI-456), in short: paid dollars and
 * subscription use at API prices; the full line with tokens is its tooltip. Nothing until an agent
 * task has finished.
 */
export function CostChip({ cost }: { cost: Milestone["cost"] }) {
  if (cost.completedRuns === 0) return null;
  return (
    <span
      data-cost
      className="text-xs whitespace-nowrap text-muted-foreground tabular-nums"
      title={formatCostTotals(cost, cost.partial)}
    >
      {formatCostShort(cost)}
      {cost.partial && ", partial"}
    </span>
  );
}

/**
 * What a milestone's or an epic's unfinished tickets are likely to cost still (AI-457), from
 * finished tickets of the same size. Nothing when none could be estimated.
 */
export function RemainingChip({ estimate }: { estimate: Milestone["estimate"] }) {
  const short = formatRemainingShort(estimate);
  if (!short) return null;
  return (
    <span
      data-remaining
      className="text-xs whitespace-nowrap text-muted-foreground tabular-nums"
      title={`${formatRemaining(estimate)}. At API prices, from finished tickets of the same size.`}
    >
      {short}
    </span>
  );
}

const EPIC_STATE: Record<Epic["state"], string> = {
  not_started: "Not started",
  in_progress: "In progress",
  waiting_for_check: "Waiting for your check",
  done: "Done",
};

/** One epic as a list row: see `EpicSummary`. */
export function EpicRow({
  epic: e,
  parentKey,
  projectId,
}: {
  epic: Epic | ChildEpic;
  /** Set for a child epic: it is indented under this epic. */
  parentKey?: string;
  projectId: string;
}) {
  return (
    <li
      data-epic={e.key}
      data-parent-epic={parentKey}
      className={cn(
        "flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-sm",
        parentKey && "pl-8",
      )}
    >
      <EpicSummary epic={e} parentKey={parentKey} projectId={projectId} />
    </li>
  );
}

/** One epic: key and title linking to its panel, state, outcome, progress, Attention and open counts. */
export function EpicSummary({
  epic: e,
  parentKey,
  projectId,
  drafting = false,
}: {
  epic: Epic | ChildEpic;
  parentKey?: string | undefined;
  projectId: string;
  /** Its breakdown is being drafted now (AI-538): only callers that read the epic's runs know. */
  drafting?: boolean;
}) {
  const waiting = useWaitingBreakdowns(projectId).shown.some((w) => w.epicKey === e.key);
  return (
    <>
      <Link
        to="/p/$projectId/t/$ticketRef"
        params={{ projectId, ticketRef: e.key }}
        className="min-w-0 hover:underline focus-visible:outline-2 focus-visible:outline-ring"
      >
        {parentKey && (
          <span className="text-xs text-muted-foreground" aria-label={`under ${parentKey}`}>
            ↳{" "}
          </span>
        )}
        <span className="font-mono text-xs text-muted-foreground tabular-nums">{e.key}</span>{" "}
        {e.title}
      </Link>
      <span className="text-xs text-muted-foreground" data-epic-state>
        {epicStateLabel(e.state, { drafting, waiting })}
      </span>
      <Progress done={e.progress.done} total={e.progress.total} />
      <GroupAttentionBadge level={e.attention} />
      <CostChip cost={e.cost} />
      <RemainingChip estimate={e.estimate} />
      {e.state !== "done" && <CountChips counts={e.counts} />}
      <DraftWaitingLink projectId={projectId} epicKey={e.key} />
      {/* AI-538: its own line, at most two, so a narrow row never squeezes it to a word a line. */}
      {e.outcome && (
        <span
          title={e.outcome}
          className="line-clamp-2 min-w-0 basis-full text-xs text-muted-foreground"
        >
          <InlineMarkdown>{e.outcome}</InlineMarkdown>
        </span>
      )}
    </>
  );
}

/**
 * The epic row's state (AI-538): while its breakdown is drafting or waits for approval, that is
 * what is happening, so it says so in place of the stage the epic's tickets give it.
 */
export function epicStateLabel(
  state: Epic["state"],
  breakdown: { drafting: boolean; waiting: boolean },
): string {
  if (state === "done") return EPIC_STATE.done;
  if (breakdown.drafting) return "Drafting tickets";
  if (breakdown.waiting) return "Breakdown waits for your approval";
  return EPIC_STATE[state];
}

/**
 * AI-478: an epic whose drafted tickets wait for approval says so on its row, linking to its
 * panel, where Approve is. Nothing when no draft waits.
 */
function DraftWaitingLink({ projectId, epicKey }: { projectId: string; epicKey: string }) {
  const draft = useWaitingBreakdowns(projectId).shown.find((w) => w.epicKey === epicKey);
  if (!draft) return null;
  const n = draft.breakdown.proposal.tickets.length;
  return (
    <Link
      to="/p/$projectId/t/$ticketRef"
      params={{ projectId, ticketRef: epicKey }}
      className="inline-flex min-h-11 items-center sm:min-h-0 focus-visible:outline-2 focus-visible:outline-ring"
    >
      <Badge variant="attention" className="tabular-nums">
        {n} {n === 1 ? "ticket" : "tickets"} drafted: review and approve
      </Badge>
    </Link>
  );
}

/**
 * AI-478: on a milestone's roadmap row, without opening it, each of its epics (child epics too)
 * whose drafted tickets wait for approval, linking to the epic's panel. Nothing when none waits.
 */
export function DraftsWaitingStep({
  projectId,
  epics,
  className,
}: {
  projectId: string;
  epics: Epic[];
  className?: string;
}) {
  const keys = new Set(epics.flatMap((e) => [e.key, ...e.children.map((c) => c.key)]));
  const drafts = useWaitingBreakdowns(projectId).shown.filter((w) => keys.has(w.epicKey));
  if (drafts.length === 0) return null;
  return (
    <p data-next-step="approve_breakdown" className={cn("text-sm", className)}>
      <span className="font-medium">Next step:</span> drafted tickets wait for your approval:{" "}
      {drafts.map((w, i) => (
        <span key={w.epicKey}>
          {i > 0 && ", "}
          <Link
            to="/p/$projectId/t/$ticketRef"
            params={{ projectId, ticketRef: w.epicKey }}
            className="inline-flex min-h-11 items-center underline sm:min-h-0 focus-visible:outline-2 focus-visible:outline-ring"
          >
            {w.epicKey}: {w.epicTitle}
          </Link>
        </span>
      ))}
    </p>
  );
}

/** "14 of 23 done", with a thin bar beside it (the number is what to read). */
export function Progress({ done, total }: { done: number; total: number }) {
  if (total === 0) {
    return <span className="text-xs text-muted-foreground">{progressText(0, 0)}</span>;
  }
  const pct = Math.round((done / total) * 100);
  return (
    <span className="flex items-center gap-2 text-xs text-muted-foreground tabular-nums">
      <span
        role="progressbar"
        aria-label={`${done} of ${total} done`}
        aria-valuemin={0}
        aria-valuemax={total}
        aria-valuenow={done}
        className="h-1 w-16 overflow-hidden rounded-full bg-muted"
      >
        <span className="block h-full bg-success" style={{ width: `${pct}%` }} />
      </span>
      {progressText(done, total)}
    </span>
  );
}

/** A chip per non-zero count of open tickets: "2 need you", "3 in review", "1 blocked". */
export function CountChips({ counts }: { counts: Counts }) {
  const chips: [number, string, "attention" | "running" | "danger" | "default"][] = [
    [counts.needsYou, counts.needsYou === 1 ? "needs you" : "need you", "attention"],
    [counts.inReview, "in review", "default"],
    [counts.inProgress, "in progress", "running"],
    [counts.blocked, "blocked", "danger"],
  ];
  return (
    <span className="flex flex-wrap gap-1">
      {chips
        .filter(([n]) => n > 0)
        .map(([n, label, variant]) => (
          <Badge key={label} variant={variant} className="tabular-nums">
            {n} {label}
          </Badge>
        ))}
    </span>
  );
}

/**
 * AI-783: marks an approved milestone done by hand, or unmarks it. For finished work with no
 * epics, which the roadmap can't count as done. Shown for an approved milestone with no epics,
 * and for any milestone already marked.
 */
export function MarkDoneButton({
  projectId,
  milestone: m,
  epicCount,
}: {
  projectId: string;
  milestone: Pick<Milestone, "id" | "name" | "status"> & { markedDone?: boolean | undefined };
  epicCount: number;
}) {
  const set = useSetMilestoneDone(projectId);
  // A mark stays unmarkable in any status, so parking a milestone can't strand it.
  if (!m.markedDone && (m.status !== "approved" || epicCount > 0)) return null;
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <ActionButton
        mutation={set}
        variables={{ milestoneId: m.id, markedDone: !m.markedDone }}
        variant="outline"
        size="sm"
        pending="Saving…"
        done={false}
        aria-label={`${m.markedDone ? "Unmark" : "Mark"} ${m.name} done`}
      >
        {m.markedDone ? "Unmark done" : "Mark done"}
      </ActionButton>
    </span>
  );
}

/**
 * The owner's status pick for one milestone (AI-378; the mockup's Approved | Parked): saved on
 * click, the API's refusal shown. Every write goes through the milestone route (AI-304).
 */
export function StatusPick({
  projectId,
  milestone: m,
  epicCount,
}: {
  projectId: string;
  milestone: Pick<Milestone, "id" | "name" | "status" | "markedDone">;
  /** Given, the pick is followed by the hand "Mark done" control (AI-783). */
  epicCount?: number;
}) {
  const set = useSetMilestoneStatus(projectId);
  return (
    <>
      <div className={cn("space-y-1", set.isPending && "opacity-60")}>
        <Segmented
          label={`Status of ${m.name}`}
          value={m.status}
          options={MilestoneStatus.options.map((s) => ({
            value: s,
            label: MILESTONE_STATUS[s].label,
          }))}
          onChange={(status) => {
            if (status !== m.status && !set.isPending) set.mutate({ milestoneId: m.id, status });
          }}
        />
        {/* Keyed by the click: a second refusal with the same words is a new alert, so it shows
          and is announced again rather than looking like nothing happened. */}
        {set.error && <QueryError key={set.submittedAt} error={set.error} />}
      </div>
      {epicCount !== undefined && (
        <MarkDoneButton projectId={projectId} milestone={m} epicCount={epicCount} />
      )}
    </>
  );
}
