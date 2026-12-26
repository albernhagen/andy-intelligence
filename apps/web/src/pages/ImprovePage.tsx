import { useParams } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import type {
  ImproveProblemView,
  ImproveRunOutcome,
  ImproveRunView,
  ProjectImproveRuns,
} from "@andy/contracts";
import { safeUrl } from "@/components/Markdown";
import { PageHeader } from "@/components/PageHeader";
import { ListSkeleton } from "@/components/PageSkeleton";
import { QueryError } from "@/components/Status";
import { TicketKey } from "@/components/TicketKey";
import { ViewTabs } from "@/components/ViewTabs";
import { PLATFORM_PROJECT_ID } from "@/lib/platform-project";
import { Badge } from "@/components/ui/badge";
import { EmptyState } from "@/components/ui/empty-state";
import { unwrap, useApi } from "@/lib/api";
import { showsError, useLivePoll } from "@/lib/live";

/**
 * Insights' Improve view (AI-1119) under `/p/<project>/insights/improve` and
 * `/all/insights/improve`: each weekly Improve run, newest week first, with the problems it chose,
 * the evidence for each and the PR it opened. Read only. Problem text is agent-written, so it
 * renders as plain text, never markdown or HTML.
 */
export function ImprovePage() {
  const { projectId }: { projectId?: string } = useParams({ strict: false });
  return (
    <section>
      <PageHeader title="Insights" tabs={<ViewTabs under="insights" />} />
      <div className="space-y-4">
        <p className="text-sm text-muted-foreground">
          Once a week an Improve run reads each project's repeated problems, picks at most 3 and
          opens one PR per problem that fixes its cause.
        </p>
        {projectId ? <ProjectRuns projectId={projectId} /> : <AllRuns />}
      </div>
    </section>
  );
}

function ProjectRuns({ projectId }: { projectId: string }) {
  const api = useApi();
  const read = useQuery({
    ...useLivePoll("slow"),
    queryKey: ["improve-runs", projectId],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/projects/{projectId}/improve-runs", {
          params: { path: { projectId } },
        }),
      ),
  });
  if (read.isPending) return <ListSkeleton />;
  if (showsError(read) || !read.data)
    return (
      <QueryError error={read.error} what="the Improve runs" onRetry={() => void read.refetch()} />
    );
  return <RunList project={read.data} />;
}

function AllRuns() {
  const api = useApi();
  const read = useQuery({
    ...useLivePoll("slow"),
    queryKey: ["improve-runs", "all"],
    queryFn: async () => unwrap(await api.GET("/api/improve-runs")),
  });
  if (read.isPending) return <ListSkeleton />;
  if (showsError(read) || !read.data)
    return (
      <QueryError error={read.error} what="the Improve runs" onRetry={() => void read.refetch()} />
    );
  if (read.data.every((p) => p.runs.length === 0)) return <NoRuns />;
  return (
    <div className="space-y-6">
      {read.data
        .filter((p) => p.runs.length > 0)
        .map((p) => (
          <section key={p.projectId} aria-label={p.projectName} className="space-y-2">
            <h3 className="heading-section">{p.projectName}</h3>
            <RunList project={p} />
          </section>
        ))}
    </div>
  );
}

function NoRuns() {
  return (
    <EmptyState
      title="No Improve run has happened yet."
      description="The first one starts in the next weekly review pass."
    />
  );
}

const OUTCOME: Record<
  ImproveRunOutcome,
  { label: string; variant: "default" | "running" | "success" | "attention" | "danger" }
> = {
  started: { label: "Running", variant: "running" },
  recorded: { label: "Recorded", variant: "success" },
  skipped: { label: "Skipped", variant: "default" },
  failed: { label: "Failed", variant: "danger" },
};

function RunList({ project }: { project: ProjectImproveRuns }) {
  if (project.runs.length === 0) return <NoRuns />;
  return (
    <>
      <ul className="space-y-3" aria-label={`${project.projectName} Improve runs`}>
        {project.runs.map((run) => (
          <Run key={run.week} run={run} />
        ))}
      </ul>
      {project.more && (
        <p className="text-xs text-muted-foreground">
          Older runs are not listed: only the newest {project.runs.length} show.
        </p>
      )}
    </>
  );
}

function Run({ run }: { run: ImproveRunView }) {
  const outcome = OUTCOME[run.outcome];
  return (
    <li className="space-y-2 rounded-md border p-3" data-improve-week={run.week}>
      <div className="flex flex-wrap items-center gap-2">
        <h4 className="heading-group">Week of {run.week}</h4>
        <Badge variant={outcome.variant}>{outcome.label}</Badge>
        <span className="text-xs text-muted-foreground tabular-nums">
          {run.problems.length} {run.problems.length === 1 ? "problem" : "problems"}
        </span>
      </div>
      {run.reason && <p className="text-sm text-muted-foreground">{run.reason}</p>}
      {run.problems.length === 0 ? (
        run.outcome === "recorded" && <p className="text-sm">No problem chosen.</p>
      ) : (
        <ul className="space-y-2">
          {run.problems.map((p) => (
            <Problem key={`${p.source}:${p.key}`} problem={p} />
          ))}
        </ul>
      )}
    </li>
  );
}

function Problem({ problem }: { problem: ImproveProblemView }) {
  const href = problem.pullRequest ? safeUrl(problem.pullRequest.url) : "";
  return (
    <li className="space-y-1 border-l-2 border-border pl-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium">{problem.title}</span>
        {problem.pullRequest &&
          (href ? (
            <a
              href={href}
              target="_blank"
              rel="noreferrer"
              className="text-xs underline underline-offset-2"
            >
              PR #{problem.pullRequest.number}
            </a>
          ) : (
            <span className="text-xs">PR #{problem.pullRequest.number}</span>
          ))}
        {!problem.pullRequest &&
          (problem.ticketKey ? (
            <TicketKey
              ticketKey={problem.ticketKey}
              projectId={PLATFORM_PROJECT_ID}
              className="text-xs"
            />
          ) : (
            <span className="text-xs text-muted-foreground">No PR</span>
          ))}
      </div>
      <p className="text-sm whitespace-pre-line">
        <span className="text-muted-foreground">Evidence: </span>
        {problem.evidence}
      </p>
      <p className="text-sm whitespace-pre-line">
        <span className="text-muted-foreground">Change: </span>
        {problem.change}
      </p>
      <p className="text-xs text-muted-foreground">Expected: {problem.expectedSignal}</p>
    </li>
  );
}
