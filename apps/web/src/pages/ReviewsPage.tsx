import { useState } from "react";
import { Link, useParams } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  ProjectSystemReviews,
  ReviewFindingSeverity,
  SeverityCounts,
  SystemReviewFinding,
  SystemReviewRun,
  SystemReviewType,
  SystemReviewTypeState,
  SystemReviewVerdict,
} from "@andy/contracts";
import { systemFindingAnchor } from "@andy/contracts";
import { staleSystemFindingClaim } from "@andy/domain";
import { Markdown, safeUrl } from "@/components/Markdown";
import { REVIEW_ANCHOR } from "@/components/MilestoneReview";
import { RunReviewNow } from "@/components/inbox/ReviewAlerts";
import { PageHeader } from "@/components/PageHeader";
import { OpenSparkline, ReviewTrendPanel, openTotal } from "@/components/ReviewTrends";
import { HealthBadge, SUMMARY_ANCHOR, WeeklySummary } from "@/components/ReviewSummary";
import { ListSkeleton } from "@/components/PageSkeleton";
import { RejectControls } from "@/components/ProjectPlan";
import { QueryError } from "@/components/Status";
import { TicketKey } from "@/components/TicketKey";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { unwrap, useApi } from "@/lib/api";
import { dateOnly } from "@/lib/format";
import { showsError, useLivePoll } from "@/lib/live";

/**
 * Reviews (AI-584, epic AI-580) under `/p/<project>/reviews` and `/all/reviews`: each review
 * type's latest run from the system review record (ADR-0218). Per project, one card per type
 * (verdict, age with a stale badge, open findings by severity, its source, how a review starts)
 * with its findings, each turned into a ticket or dismissed with a reason. Across projects, a grid
 * of projects × types linking to each card. Trends (AI-592, `ReviewTrends.tsx`): charts per type on
 * the card, a sparkline per grid cell. Review text is agent or repo output: rendered through
 * the shared safe markdown renderer. The weekly summary (AI-593, `ReviewSummary.tsx`) leads a
 * project's page; the grid's first column shows each project's latest health.
 */

const TYPE_TITLE: Record<SystemReviewType, string> = {
  architecture: "Architecture",
  security: "Security",
  design: "Design",
  product: "Product",
};

const VERDICT: Record<
  SystemReviewVerdict,
  { label: string; variant: "default" | "success" | "attention" | "danger" }
> = {
  pass: { label: "Pass", variant: "success" },
  concerns: { label: "Concerns", variant: "attention" },
  fail: { label: "Fail", variant: "danger" },
  not_applicable: { label: "Not applicable", variant: "default" },
};

const SEVERITY: Record<ReviewFindingSeverity, "default" | "attention" | "danger"> = {
  low: "default",
  medium: "attention",
  high: "danger",
  critical: "danger",
};

const SEVERITIES: ReviewFindingSeverity[] = ["critical", "high", "medium", "low"];

const typeAnchor = (type: SystemReviewType) => `review-${type}`;

export function ReviewsPage() {
  const { projectId }: { projectId?: string } = useParams({ strict: false });
  return (
    <section>
      <PageHeader title="Reviews" />
      {projectId ? <ProjectReviews projectId={projectId} /> : <AllReviews />}
    </section>
  );
}

function useProjectReviews(projectId: string) {
  const api = useApi();
  return useQuery({
    ...useLivePoll("slow"),
    queryKey: ["system-reviews", projectId],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/projects/{projectId}/system-reviews", {
          params: { path: { projectId } },
        }),
      ),
  });
}

function ProjectReviews({ projectId }: { projectId: string }) {
  const reviews = useProjectReviews(projectId);
  if (reviews.isPending) return <ListSkeleton />;
  if (showsError(reviews) || !reviews.data)
    return (
      <QueryError error={reviews.error} what="the reviews" onRetry={() => void reviews.refetch()} />
    );
  const { types, summaries } = reviews.data;
  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        The latest review of each kind, how old it is and what it found. Turn each open finding into
        a ticket, or dismiss it with a reason.
      </p>
      <WeeklySummary projectId={projectId} summaries={summaries} />
      {types.map((t) => (
        <TypeCard key={t.type} projectId={projectId} state={t} />
      ))}
    </div>
  );
}

function TypeCard({ projectId, state }: { projectId: string; state: SystemReviewTypeState }) {
  const { latest } = state;
  const open = latest?.findings.filter((f) => f.status !== "dismissed" && !f.ticketKey) ?? [];
  const decided = latest?.findings.filter((f) => !open.includes(f)) ?? [];
  return (
    <section
      id={typeAnchor(state.type)}
      aria-labelledby={`${typeAnchor(state.type)}-title`}
      className="scroll-mt-16 space-y-3 rounded-md border p-3"
      data-review-type={state.type}
    >
      <div className="flex flex-wrap items-center gap-2">
        <h3 id={`${typeAnchor(state.type)}-title`} className="text-sm font-medium">
          {TYPE_TITLE[state.type]}
        </h3>
        {latest && (
          <Badge variant={VERDICT[latest.verdict].variant}>{VERDICT[latest.verdict].label}</Badge>
        )}
        {latest && (
          <span className="text-xs text-muted-foreground">
            {dateOnly(latest.ranAt)} · {ageText(state.ageDays)}
          </span>
        )}
        {state.stale && latest && <Badge variant="attention">Stale</Badge>}
        {latest && <OpenCounts counts={state.openCounts} />}
        <span className="ml-auto flex items-center gap-3">
          {latest && <SourceLink projectId={projectId} run={latest} />}
          {state.runNow && state.type !== "security" ? (
            // AI-591: a weekly type starts here; a week that already ran says so.
            <RunReviewNow projectId={projectId} type={state.type} />
          ) : (
            (!latest || state.stale) && <StartAction state={state} />
          )}
        </span>
      </div>
      {!latest ? (
        <p className="text-sm">
          No recurring review yet. <span className="text-muted-foreground">{state.note}</span>{" "}
          <span className="text-xs text-muted-foreground">Trends start after the second run.</span>
        </p>
      ) : (
        <>
          <Markdown className="text-sm text-muted-foreground">{latest.summary}</Markdown>
          <p className="text-xs text-muted-foreground">{state.note}</p>
          <ReviewTrendPanel title={TYPE_TITLE[state.type]} trend={state.trend} />
          {latest.findings.length === 0 ? (
            <p className="text-sm">No findings.</p>
          ) : (
            <>
              {open.length > 0 && (
                <ul className="space-y-2" aria-label={`${TYPE_TITLE[state.type]} open findings`}>
                  {open.map((f) => (
                    <Finding key={f.id} projectId={projectId} run={latest} finding={f} />
                  ))}
                </ul>
              )}
              {latest.findingsTotal > latest.findings.length && (
                <p className="text-xs text-muted-foreground">
                  {latest.findingsTotal - latest.findings.length} more not listed: see the source.
                </p>
              )}
              {decided.length > 0 && (
                <details>
                  <summary className="cursor-pointer text-xs text-muted-foreground">
                    Decided ({decided.length})
                  </summary>
                  <ul className="mt-2 space-y-2">
                    {decided.map((f) => (
                      <Finding key={f.id} projectId={projectId} run={latest} finding={f} />
                    ))}
                  </ul>
                </details>
              )}
            </>
          )}
        </>
      )}
    </section>
  );
}

function ageText(days: number | null): string {
  if (days === null) return "never";
  if (days === 0) return "today";
  return days === 1 ? "1 day ago" : `${days} days ago`;
}

function OpenCounts({ counts }: { counts: SeverityCounts }) {
  const shown = SEVERITIES.filter((s) => counts[s] > 0);
  if (shown.length === 0)
    return <span className="text-xs text-muted-foreground">No open findings</span>;
  return (
    <span className="flex items-center gap-1" aria-label="Open findings by severity">
      {shown.map((s) => (
        <Badge key={s} variant={SEVERITY[s]} className="tabular-nums">
          {counts[s]} {s}
        </Badge>
      ))}
    </span>
  );
}

function SourceLink({ projectId, run }: { projectId: string; run: SystemReviewRun }) {
  const cls = "text-xs underline underline-offset-2";
  const { source } = run;
  if (source.kind === "security_review_pr") {
    const href = safeUrl(source.url);
    if (!href) return <span className="text-xs">PR #{source.number}</span>;
    return (
      <a href={href} target="_blank" rel="noreferrer" className={cls}>
        PR #{source.number}
      </a>
    );
  }
  if (source.kind === "weekly_review") {
    return <span className="text-xs">Weekly review, {source.week}</span>;
  }
  return (
    <Link
      to="/p/$projectId/m/$milestoneId"
      params={{ projectId, milestoneId: source.milestoneId }}
      hash={REVIEW_ANCHOR}
      className={cls}
    >
      {source.milestoneName} review
    </Link>
  );
}

function StartAction({ state }: { state: SystemReviewTypeState }) {
  const { start } = state;
  if (!start) return null;
  const cls =
    "inline-flex h-11 items-center rounded-md border px-3 text-sm font-medium hover:bg-muted sm:h-8";
  return start.external ? (
    <a href={start.href} target="_blank" rel="noreferrer" className={cls}>
      {start.label}
    </a>
  ) : (
    <Link to={start.href} className={cls}>
      {start.label}
    </Link>
  );
}

function Finding({
  projectId,
  run,
  finding: f,
}: {
  projectId: string;
  run: SystemReviewRun;
  finding: SystemReviewFinding;
}) {
  const api = useApi();
  const queryClient = useQueryClient();
  const [dismissing, setDismissing] = useState(false);
  const decide = useMutation({
    mutationFn: async (body: { decision: "ticket" } | { decision: "dismiss"; reason: string }) =>
      unwrap(
        await api.POST(
          "/api/projects/{projectId}/system-reviews/{runId}/findings/{findingId}/decision",
          { params: { path: { projectId, runId: run.id, findingId: f.id } }, body },
        ),
      ),
    onSuccess: () => queryClient.invalidateQueries(),
  });
  const creating =
    f.status === "ticketed" && !f.ticketKey && !staleSystemFindingClaim(f, Date.now());
  const undecided = f.status === "open" || (f.status === "ticketed" && !f.ticketKey && !creating);
  return (
    <li
      id={systemFindingAnchor(run.type, f.id)}
      className="scroll-mt-16 space-y-1 rounded-md bg-raised p-2 text-sm"
      data-finding={f.id}
    >
      <p className="flex flex-wrap items-center gap-2">
        <Badge variant={SEVERITY[f.severity]}>{f.severity}</Badge>
        <span className="font-mono text-xs text-muted-foreground">{f.id}</span>
        <span className="font-medium">{f.title}</span>
      </p>
      {f.evidence && <Markdown className="text-xs text-muted-foreground">{f.evidence}</Markdown>}
      {f.status === "ticketed" && f.ticketKey ? (
        <p className="text-xs">
          Ticket <TicketKey ticketKey={f.ticketKey} projectId={projectId} />
        </p>
      ) : f.status === "dismissed" ? (
        <p className="text-xs">Dismissed: {f.reason}</p>
      ) : creating ? (
        <p className="text-xs">Creating the ticket…</p>
      ) : null}
      {undecided && (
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

function AllReviews() {
  const api = useApi();
  const all = useQuery({
    ...useLivePoll("slow"),
    queryKey: ["system-reviews-all"],
    queryFn: async () => unwrap(await api.GET("/api/system-reviews")),
  });
  if (all.isPending) return <ListSkeleton />;
  if (showsError(all) || !all.data)
    return <QueryError error={all.error} what="the reviews" onRetry={() => void all.refetch()} />;
  if (all.data.length === 0) return <EmptyState title="No projects yet." />;
  const types = all.data[0]?.types.map((t) => t.type) ?? [];
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm" aria-label="Reviews by project">
        <thead>
          <tr className="text-left text-xs text-muted-foreground">
            <th scope="col" className="py-2 pr-3 font-medium">
              Project
            </th>
            <th scope="col" className="py-2 pr-3 font-medium">
              This week
            </th>
            {types.map((t) => (
              <th key={t} scope="col" className="py-2 pr-3 font-medium">
                {TYPE_TITLE[t]}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {all.data.map((p) => (
            <GridRow key={p.projectId} project={p} />
          ))}
        </tbody>
      </table>
    </div>
  );
}

function GridRow({ project }: { project: ProjectSystemReviews }) {
  const summary = project.summaries[0];
  return (
    <tr className="border-t align-top">
      <th scope="row" className="py-2 pr-3 text-left font-normal">
        <Link
          to="/p/$projectId/reviews"
          params={{ projectId: project.projectId }}
          className="underline-offset-2 hover:underline"
        >
          <span className="font-mono text-xs text-muted-foreground">{project.projectKey}</span>{" "}
          {project.projectName}
        </Link>
      </th>
      <td className="py-2 pr-3" data-cell={`${project.projectKey}-summary`}>
        {summary ? (
          <Link
            to="/p/$projectId/reviews"
            params={{ projectId: project.projectId }}
            hash={SUMMARY_ANCHOR}
            className="flex min-h-11 flex-wrap items-center gap-1 rounded-md px-1 hover:bg-muted sm:min-h-8"
            aria-label={`${project.projectKey} summary, week of ${summary.week}: ${summary.headline ?? ""}`}
          >
            <HealthBadge health={summary.health} />
            <span className="text-xs text-muted-foreground">{summary.week}</span>
          </Link>
        ) : (
          <span className="text-xs text-muted-foreground">No summary yet</span>
        )}
      </td>
      {project.types.map((t) => (
        <td key={t.type} className="py-2 pr-3" data-cell={`${project.projectKey}-${t.type}`}>
          <Link
            to="/p/$projectId/reviews"
            params={{ projectId: project.projectId }}
            hash={typeAnchor(t.type)}
            className="flex min-h-11 flex-wrap items-center gap-1 rounded-md px-1 hover:bg-muted sm:min-h-8"
            aria-label={`${project.projectKey} ${TYPE_TITLE[t.type]}: ${cellText(t)}`}
          >
            {t.latest ? (
              <>
                <Badge variant={VERDICT[t.latest.verdict].variant}>
                  {VERDICT[t.latest.verdict].label}
                </Badge>
                <span className="text-xs text-muted-foreground">{ageText(t.ageDays)}</span>
                {t.stale && <Badge variant="attention">Stale</Badge>}
                {openTotal(t.openCounts) > 0 && (
                  <span className="text-xs tabular-nums">{openTotal(t.openCounts)} open</span>
                )}
                {t.trend && <OpenSparkline trend={t.trend} />}
              </>
            ) : (
              <span className="text-xs text-muted-foreground">No recurring review yet</span>
            )}
          </Link>
        </td>
      ))}
    </tr>
  );
}

function cellText(t: SystemReviewTypeState): string {
  if (!t.latest) return "no recurring review yet";
  const open = openTotal(t.openCounts);
  return [
    VERDICT[t.latest.verdict].label,
    ageText(t.ageDays),
    t.stale ? "stale" : null,
    open > 0 ? `${open} open` : null,
    trendText(t),
  ]
    .filter(Boolean)
    .join(", ");
}

/** The sparkline in words, for the cell's label (AI-592): first and last week with a run. */
function trendText(t: SystemReviewTypeState): string | null {
  const open = t.trend?.weeks.flatMap((w) => (w.open ? [openTotal(w.open)] : [])) ?? [];
  if (open.length === 0) return null;
  return `open findings ${open[0]} to ${open[open.length - 1]} over 12 weeks`;
}
