import { useMemo, useState } from "react";
import { Sparkles } from "lucide-react";
import type { BoardTicket, IdeaMove, IdeaReview } from "@andy/contracts";
import { Markdown } from "@/components/Markdown";
import { ActionButton } from "@/components/ui/action-button";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/ui/segmented";
import { dateTime } from "@/lib/format";
import { useIdeaReview, useReviewIdeas } from "@/lib/idea-queries";
import {
  IDEA_MOVES,
  IDEA_MOVE_LABELS,
  isIdea,
  recommendationsFor,
  type IdeaRecFilter,
} from "@/lib/ideas-review";
import { useProjects } from "@/lib/queries";

/**
 * Board → Ideas' review (AI-1292): the latest ideas review's recommendations for ideas still
 * listed, the filter by recommendation, and the panel's props. Recommends only: every move goes
 * through the page's own Up next, Keep and Drop, each with Undo.
 */
export function useRecommendations(projectId: string, tickets: readonly BoardTicket[]) {
  const [filter, setFilter] = useState<IdeaRecFilter>("all");
  const review = useIdeaReview(projectId);
  const run = useReviewIdeas(projectId);
  const autopilot = useProjects().data?.find((p) => p.id === projectId)?.autopilot ?? false;
  const ideaIds = useMemo(() => new Set(tickets.filter(isIdea).map((t) => t.id)), [tickets]);
  const stored = review.data?.review ?? null;
  const { byId, counts } = useMemo(() => recommendationsFor(stored, ideaIds), [stored, ideaIds]);
  return {
    byId,
    filter,
    panel: {
      review: stored,
      // A press whose turn failed: the stored good review stays, and the panel says why.
      lastFailure: run.data?.status === "failed" ? run.data.failure : null,
      counts,
      filter,
      onFilter: setFilter,
      autopilot,
      run,
    },
  };
}

type PanelProps = ReturnType<typeof useRecommendations>["panel"] & {
  busy: boolean;
  /** Recommended rows shown now: what Accept recommendations acts on. */
  toAccept: number;
  onAccept: () => void;
};

/** The panel above the Ideas list: summary, when and by whom, filter, Accept and Review. */
export function IdeaRecommendations(props: PanelProps) {
  const { review, run, counts } = props;
  const done = review?.status === "done" ? review : null;
  const failure = props.lastFailure ?? (review?.status === "failed" ? review.failure : null);
  const total = counts.up_next + counts.keep + counts.drop;
  return (
    <section
      aria-label="Ideas review"
      data-idea-review
      className="mb-3 space-y-2 rounded-lg border border-border bg-raised p-3"
    >
      <div className="flex flex-wrap items-center gap-2">
        <Sparkles className="size-4 text-muted-foreground" aria-hidden />
        <h2 className="heading-section">Recommendations</h2>
        <span className="text-xs text-muted-foreground">{when(done, props.autopilot)}</span>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {total > 0 && (
            <Button
              size="sm"
              disabled={props.busy || run.isPending || props.toAccept === 0}
              onClick={props.onAccept}
            >
              Accept {props.toAccept} {props.toAccept === 1 ? "recommendation" : "recommendations"}
            </Button>
          )}
          <ActionButton
            size="sm"
            variant="outline"
            mutation={run}
            variables={null}
            pending="Reviewing…"
            done={false}
          >
            {done ? "Review again" : "Review ideas"}
          </ActionButton>
        </div>
      </div>
      <ReviewNotes done={done} failure={run.isPending ? null : failure} reviewing={run.isPending} />
      {total > 0 && <RecFilter counts={counts} filter={props.filter} onFilter={props.onFilter} />}
    </section>
  );
}

function ReviewNotes({
  done,
  failure,
  reviewing,
}: {
  done: IdeaReview | null;
  failure: string | null;
  reviewing: boolean;
}) {
  return (
    <>
      {reviewing && (
        <p className="text-sm text-muted-foreground" aria-live="polite">
          Reading every idea against your milestones, Up next, Working and recent Done tickets. This
          takes up to a minute.
        </p>
      )}
      {failure && (
        <p className="text-sm text-destructive" role="status">
          The review couldn't run: {failure}
        </p>
      )}
      {done?.summary && <Markdown className="text-sm">{done.summary}</Markdown>}
      {done && done.leftOut > 0 && (
        <p className="text-xs text-muted-foreground">
          Reviewed the newest {done.ideaCount - done.leftOut} of {done.ideaCount} ideas; the oldest{" "}
          {done.leftOut} weren't read.
        </p>
      )}
    </>
  );
}

function RecFilter({
  counts,
  filter,
  onFilter,
}: {
  counts: Record<IdeaMove, number>;
  filter: IdeaRecFilter;
  onFilter: (f: IdeaRecFilter) => void;
}) {
  return (
    <Segmented
      label="Show ideas recommended for"
      value={filter}
      options={[
        { value: "all" as const, label: "All ideas" },
        ...IDEA_MOVES.map((m) => ({ value: m, label: `${IDEA_MOVE_LABELS[m]} (${counts[m]})` })),
      ]}
      onChange={onFilter}
    />
  );
}

/** "Reviewed Dec 27, 9:00 AM by Autopilot", or what happens before the first review. */
function when(done: IdeaReview | null, autopilot: boolean): string {
  if (done) {
    return `Reviewed ${dateTime(done.at)} by ${done.by === "autopilot" ? "Autopilot" : "you"}`;
  }
  return autopilot
    ? "Autopilot reviews your ideas once a day when they change."
    : "Review ideas to get Up next, Keep or Drop for each.";
}
