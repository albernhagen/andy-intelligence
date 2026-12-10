import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  MILESTONE_REVIEW_SECTIONS,
  reviewFindings,
  staleFindingClaim,
  type MilestoneReview,
  type MilestoneReviewSectionKey,
  type ReviewFindingSeverity,
  type ReviewFindingView,
} from "@andy/contracts";
import { RejectControls } from "@/components/ProjectPlan";
import { QueryError } from "@/components/Status";
import { TicketKey } from "@/components/TicketKey";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { unwrap, useApi } from "@/lib/api";
import { useLivePoll } from "@/lib/live";
import { Markdown, InlineMarkdown } from "@/components/Markdown";
import { WhyYou } from "@/components/inbox/WhyYou";

/**
 * A milestone's end review (AI-483, ADR-0200), on its page: one starts by itself when the
 * milestone's last epic reaches Done, or Andy starts one (at most 3). Its findings, in three
 * sections, wait for him: each becomes a ticket in one click, or is dismissed with a reason; then
 * he marks the review done, which lets the next milestone start (milestones in order). Every
 * finding is untrusted agent output: shown as plain text, never markdown.
 */

/** The anchor Needs-you links to, on the milestone page. */
export const REVIEW_ANCHOR = "milestone-review";

type MilestonePath = { projectId: string; milestoneId: string };
const PATH = "/api/projects/{projectId}/milestones/{milestoneId}/review";

export function useMilestoneReview(path: MilestonePath) {
  const api = useApi();
  return useQuery({
    // Polled, so a review a task lands shows without a reload.
    ...useLivePoll("slow"),
    queryKey: ["milestone-review", path],
    queryFn: async () => unwrap(await api.GET(PATH, { params: { path } })),
  });
}

/** Reviews waiting for Andy (every project's, or one project's), for the inbox and counts. */
export function useWaitingReviews(projectId?: string) {
  const api = useApi();
  const waiting = useQuery({
    ...useLivePoll("slow"),
    queryKey: ["milestone-reviews-waiting"],
    queryFn: async () => unwrap(await api.GET("/api/milestone-reviews/waiting")),
  });
  const shown = (waiting.data ?? []).filter((w) => !projectId || w.projectId === projectId);
  return { shown, error: waiting.error, refetch: waiting.refetch };
}

/** Milestones whose review isn't marked done: the status line's in-order hold (null: off). */
export function useOpenReviews(projectId: string, enabled: boolean) {
  const api = useApi();
  return useQuery({
    enabled,
    queryKey: ["milestone-reviews-open", projectId],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/projects/{projectId}/milestone-reviews/open", {
          params: { path: { projectId } },
        }),
      ).milestoneIds,
  });
}

const SECTION_TITLE: Record<MilestoneReviewSectionKey, string> = {
  architecture: "Architecture",
  security: "Security",
  product: "Product",
};

const SEVERITY: Record<ReviewFindingSeverity, "default" | "attention" | "danger"> = {
  low: "default",
  medium: "attention",
  high: "danger",
  critical: "danger",
};

const STATUS_LINE: Record<MilestoneReview["status"], string> = {
  running: "Reviewing: an agent is reading what this milestone shipped.",
  waiting: "Waiting for you: decide each finding, then mark the review done.",
  failed: "The review failed.",
  done: "Done.",
};

/** The page's review section: shown once the milestone is done, or a review exists. */
export function MilestoneReviewSection({
  projectId,
  milestoneId,
  done,
}: {
  projectId: string;
  milestoneId: string;
  done: boolean;
}) {
  const path = { projectId, milestoneId };
  const view = useMilestoneReview(path);
  const queryClient = useQueryClient();
  const api = useApi();
  const refresh = () => queryClient.invalidateQueries();
  const start = useMutation({
    mutationFn: async () => unwrap(await api.POST(`${PATH}/agent-task`, { params: { path } })),
    onSuccess: refresh,
  });
  const markDone = useMutation({
    mutationFn: async () => unwrap(await api.POST(`${PATH}/done`, { params: { path } })),
    onSuccess: refresh,
  });
  if (view.error && !view.data)
    return <QueryError error={view.error} what="the review" onRetry={() => void view.refetch()} />;
  if (!view.data) return null;
  const { review, startsLeft, startRefused, holdsNext } = view.data;
  if (!review && !done) return null;
  const findings = review ? reviewFindings(review) : [];
  const output = review?.output ?? null;
  const open = findings.filter((f) => !f.decision).length;
  return (
    <section
      id={REVIEW_ANCHOR}
      aria-labelledby={`${REVIEW_ANCHOR}-title`}
      className="scroll-mt-16 space-y-3"
    >
      <h3 id={`${REVIEW_ANCHOR}-title`} className="text-sm font-medium">
        Milestone review
      </h3>
      <div role="status" className="space-y-1 text-sm">
        <p>
          {review ? STATUS_LINE[review.status] : "No review yet."}{" "}
          {review?.status === "running" && review.runId && (
            <Link
              to="/p/$projectId/runs/$runId"
              params={{ projectId, runId: review.runId }}
              className="underline underline-offset-2"
            >
              Agent task · milestone-review
            </Link>
          )}
        </p>
        {review?.status === "failed" && review.error && (
          <p className="whitespace-pre-wrap text-destructive">{review.error}</p>
        )}
        {holdsNext && (
          <p className="text-muted-foreground">
            The next milestone waits until this review is marked done (milestones in order).
          </p>
        )}
      </div>
      {output && (
        <div className="space-y-3">
          <Markdown breaks className="max-w-2xl text-sm">
            {output.summary}
          </Markdown>
          {MILESTONE_REVIEW_SECTIONS.map((section) => (
            <ReviewSection
              key={section}
              path={path}
              section={section}
              summary={output[section].summary}
              findings={findings.filter((f) => f.section === section)}
            />
          ))}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {review && (review.status === "waiting" || review.status === "failed") && (
          <Button
            type="button"
            size="sm"
            className="h-11 sm:h-8"
            disabled={markDone.isPending}
            onClick={() => markDone.mutate()}
          >
            {open > 0 ? `Mark review done (${open} open)` : "Mark review done"}
          </Button>
        )}
        {review?.status !== "running" && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-11 sm:h-8"
            disabled={startRefused !== null || start.isPending}
            aria-describedby="start-review-note"
            onClick={() => start.mutate()}
          >
            {start.isPending ? "Starting…" : review ? "Review again" : "Start review"}
          </Button>
        )}
        <span id="start-review-note" className="text-xs text-muted-foreground">
          {startRefused
            ? `Can't start: ${startRefused}`
            : `${startsLeft} of 3 starts left; uses Claude quota.`}
        </span>
      </div>
      {start.error && <QueryError error={start.error} />}
      {markDone.error && <QueryError error={markDone.error} />}
    </section>
  );
}

function ReviewSection({
  path,
  section,
  summary,
  findings,
}: {
  path: MilestonePath;
  section: MilestoneReviewSectionKey;
  summary: string;
  findings: ReviewFindingView[];
}) {
  return (
    <section aria-label={SECTION_TITLE[section]} className="space-y-2 rounded-md border p-3">
      <h4 className="text-sm font-medium">{SECTION_TITLE[section]}</h4>
      <p className="whitespace-pre-wrap text-sm text-muted-foreground">{summary}</p>
      {findings.length === 0 ? (
        <p className="text-sm">No findings.</p>
      ) : (
        <ul className="space-y-2">
          {findings.map((f) => (
            <Finding key={f.id} path={path} finding={f} />
          ))}
        </ul>
      )}
    </section>
  );
}

function Finding({ path, finding: f }: { path: MilestonePath; finding: ReviewFindingView }) {
  const api = useApi();
  const queryClient = useQueryClient();
  const [dismissing, setDismissing] = useState(false);
  const decide = useMutation({
    mutationFn: async (body: { decision: "ticket" } | { decision: "dismiss"; reason: string }) =>
      unwrap(
        await api.POST(`${PATH}/findings/{findingId}/decision`, {
          params: { path: { ...path, findingId: f.id } },
          body,
        }),
      ),
    onSuccess: () => queryClient.invalidateQueries(),
  });
  return (
    <li className="space-y-1 rounded-md bg-raised p-2 text-sm" data-finding={f.id}>
      <p className="flex flex-wrap items-center gap-2">
        <Badge variant={SEVERITY[f.severity]}>{f.severity}</Badge>
        <InlineMarkdown className="font-medium">{f.title}</InlineMarkdown>
      </p>
      <Markdown breaks className="text-xs text-muted-foreground">
        {f.evidence}
      </Markdown>
      <p className="text-xs">Suggested ticket: {f.suggestedTicket.title}</p>
      {f.decision && !staleFindingClaim(f.decision, Date.now()) ? (
        <p className="text-xs">
          {f.decision.state === "ticketed" && f.decision.ticketKey ? (
            <>
              Ticket <TicketKey ticketKey={f.decision.ticketKey} projectId={path.projectId} />{" "}
              created in Ideas.
            </>
          ) : f.decision.state === "ticketed" ? (
            <>Creating the ticket…</>
          ) : (
            <>
              Dismissed: <InlineMarkdown>{f.decision.reason ?? ""}</InlineMarkdown>
            </>
          )}
        </p>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-11 sm:h-8"
            disabled={decide.isPending}
            onClick={() => decide.mutate({ decision: "ticket" })}
          >
            Create ticket
          </Button>
          {dismissing ? (
            <RejectControls
              action="Dismiss"
              inputLabel="Reason to dismiss"
              placeholder="Why dismiss? (required)"
              pending={decide.isPending}
              decide={(reason) => decide.mutate({ decision: "dismiss", reason })}
            />
          ) : (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-11 sm:h-8"
              onClick={() => setDismissing(true)}
            >
              Dismiss…
            </Button>
          )}
        </div>
      )}
      {decide.error && <QueryError error={decide.error} />}
    </li>
  );
}

/** The inbox's section: reviews with findings to decide, or a failure, each with what to do. */
export function MilestoneReviewsWaiting({ projectId }: { projectId?: string }) {
  const { shown, error, refetch } = useWaitingReviews(projectId);
  if (error)
    return (
      <QueryError
        error={error}
        what="the milestone reviews waiting"
        onRetry={() => void refetch()}
      />
    );
  if (shown.length === 0) return null;
  return (
    <section aria-label="Milestone reviews" className="space-y-1">
      <h3 className="px-2 text-xs font-medium text-muted-foreground">
        Milestone reviews <span className="tabular-nums">{shown.length}</span>
      </h3>
      <ul className="space-y-0.5">
        {shown.map((w) => (
          <li key={`${w.projectId}-${w.milestoneId}`}>
            <Link
              to="/p/$projectId/m/$milestoneId"
              params={{ projectId: w.projectId, milestoneId: w.milestoneId }}
              hash={REVIEW_ANCHOR}
              data-nav-item
              data-nav-open
              className="flex min-h-11 flex-col justify-center rounded-md px-2 py-1 hover:bg-muted sm:min-h-8"
            >
              <span className="min-w-0 truncate text-sm">
                <span className="font-mono text-xs text-muted-foreground">{w.projectKey}:</span>{" "}
                {w.milestoneName} review
                {w.status === "failed" ? " failed" : ""}
              </span>
              <InlineMarkdown noLinks className="text-xs text-muted-foreground">
                {w.reason}
              </InlineMarkdown>
              <WhyYou projectId={w.projectId} item={{ type: "milestone" }} />
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
