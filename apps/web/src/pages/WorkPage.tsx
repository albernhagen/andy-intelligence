import { Link, useLocation, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { TicketKey } from "@/components/TicketKey";
import { useQuery } from "@tanstack/react-query";
import { CircleDashed } from "lucide-react";
import type { PrWait, Run } from "@andy/contracts";
import { parseWorkView, WORK_VIEW_LABELS, type WorkView } from "@andy/domain";
import { Markers, TYPE_ICONS } from "@/components/board/BoardCard";
import { WEB_WORK_VIEWS, WorkViewChips } from "@/components/board/WorkViewChips";
import { PageHeader } from "@/components/PageHeader";
import { ViewTabs } from "@/components/ViewTabs";
import { ListSkeleton } from "@/components/PageSkeleton";
import { QueryError } from "@/components/Status";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { unwrap, useApi } from "@/lib/api";
import { runLabel } from "@/lib/board";
import { showsError, useLivePoll } from "@/lib/live";
import { isActiveRun, usePrWaits } from "@/lib/queries";
import { ALL, scopePath } from "@/lib/scope";
import { STAGE_LABELS, typeLabel } from "@/lib/tickets";
import { InlineMarkdown } from "@/components/Markdown";

/** AI-1308, ADR-0191: most projects whose PR waits the list polls; later ones show the plain PR badge. */
export const PR_WAIT_PROJECT_CAP = 10;

/** Ids of the first `cap` projects, in listed order, that have a Ready-for-review row. */
export function prWaitProjectIds(
  projects: { id: string; tickets: { stage: string | null }[] }[] = [],
  cap = PR_WAIT_PROJECT_CAP,
): Set<string> {
  return new Set(
    projects
      .filter((p) => p.tickets.some((t) => t.stage === "ready_for_review"))
      .slice(0, cap)
      .map((p) => p.id),
  );
}

function waitProjectIds(data: { projects: Parameters<typeof prWaitProjectIds>[0] } | undefined) {
  return prWaitProjectIds(data?.projects);
}

const DEFAULT_VIEW: WorkView = "agents";
/** AI-545: Needs you lives in the inbox only; Work links there instead of repeating it. */
const VIEWS = WEB_WORK_VIEWS.filter((v) => v !== "needs-me");
/** AI-545: the count is tickets assigned to agents, not tasks running (shown beside it). */
const LABELS: Partial<Record<WorkView, string>> = { agents: "Assigned to agents" };

/** `GET /api/work`, polled like the board: 5 s while a listed ticket has a run, else idle pace. */
function useWork(view: WorkView, projectId: string | undefined) {
  const api = useApi();
  return useQuery({
    ...useLivePoll<{ projects: { tickets: { summary: { run: Pick<Run, "status"> | null } }[] }[] }>(
      "live",
      (data) =>
        data.projects.some((p) =>
          p.tickets.some((t) => t.summary.run && isActiveRun(t.summary.run)),
        ),
    ),
    queryKey: ["work", view, projectId ?? null],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/work", {
          params: { query: { view, ...(projectId ? { project: projectId } : {}) } },
        }),
      ),
  });
}

type WorkData = NonNullable<ReturnType<typeof useWork>["data"]>;
type WorkRow = WorkData["projects"][number]["tickets"][number];

/**
 * Work (AI-198, ADR-0108): one fixed view's open tickets, under All projects grouped by project
 * (a heading with its count, as the inbox does). The chip is in the URL (`?view=`), Assigned to
 * agents by default. Needs you is not a chip here (AI-545): a link opens the inbox, and an old
 * `?view=needs-me` link shows the default view. Beside the chips, the agent tasks running now.
 * Rows open the ticket in its project. Read-only: moves happen on the board.
 */
export function WorkPage() {
  // Typed here, as InboxPage does: a route component's own params would otherwise be inferred
  // through the router, which names this component.
  const { projectId }: { projectId?: string } = useParams({ strict: false });
  const search: { view?: unknown } = useSearch({ strict: false });
  const parsed = parseWorkView(search.view);
  const view = parsed && parsed !== "needs-me" ? parsed : DEFAULT_VIEW;
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const work = useWork(view, projectId);
  const waitIds = waitProjectIds(work.data);

  return (
    <section>
      <PageHeader
        title="Board"
        tabs={<ViewTabs under="board" />}
        actions={
          <Button asChild variant="outline" size="sm" className="h-11 sm:h-8">
            <Link to={scopePath(projectId ? { kind: "project", projectId } : ALL, "inbox")}>
              Needs you: open the inbox
            </Link>
          </Button>
        }
        toolbar={
          work.data && (
            <>
              <WorkViewChips
                view={view}
                counts={work.data.counts}
                needsYou={work.data.needsYou}
                total={null}
                views={VIEWS}
                labels={LABELS}
                onChange={(next) =>
                  void navigate({ to: pathname, search: { view: next ?? undefined } })
                }
              />
              <span className="text-sm text-muted-foreground">
                Tasks running now{" "}
                <span className="tabular-nums text-foreground">{work.data.running}</span>
              </span>
            </>
          )
        }
      />
      <div className="space-y-4">
        {work.isPending && <ListSkeleton />}
        {showsError(work) && (
          <QueryError error={work.error} what="the Work list" onRetry={() => void work.refetch()} />
        )}
        {work.data && work.data.projects.length === 0 && (
          <EmptyState
            title={`Nothing in ${LABELS[view] ?? WORK_VIEW_LABELS[view]}.`}
            description="Tickets show here as they reach this view."
            action={
              <Button asChild variant="outline" className="h-11 sm:h-9">
                {projectId ? (
                  <Link to="/p/$projectId" params={{ projectId }}>
                    Open the board
                  </Link>
                ) : (
                  <Link to="/all/board">Open the board</Link>
                )}
              </Button>
            }
          />
        )}
        {work.data && work.data.projects.length > 0 && (
          <div className="overflow-hidden rounded-lg border border-border bg-raised">
            {work.data.projects.map((p) => (
              <section key={p.id} aria-label={p.name}>
                {!projectId && (
                  <h3 className="border-b border-border bg-muted px-3 py-1.5 text-xs font-medium text-muted-foreground">
                    {p.name} · <span className="tabular-nums">{p.count}</span>
                  </h3>
                )}
                {p.tickets.length > 0 && (
                  <ProjectRows projectId={p.id} tickets={p.tickets} waitsOn={waitIds.has(p.id)} />
                )}
                {/* Past the 200-ticket cap a project keeps its count, with fewer rows or none. */}
                {p.tickets.length < p.count && (
                  <p className="border-b border-border px-3 py-2 text-sm text-muted-foreground">
                    {p.count - p.tickets.length} more not shown
                  </p>
                )}
              </section>
            ))}
          </div>
        )}
        {work.data?.truncated && (
          <p className="text-sm text-muted-foreground">
            Showing the first 200 tickets of the first 50 projects by key; chip counts cover those
            projects only. Open one project&apos;s Work to see more.
          </p>
        )}
      </div>
    </section>
  );
}

/**
 * One project's rows. A Ready-for-review row takes the PR wait the board's cards show (AI-1308):
 * the same `pr-waits` query and cache key, read only when the project has such a row, for the first 10 such projects (ADR-0191). While it
 * loads, fails or isn't judged, the row keeps its plain PR badge.
 */
function ProjectRows({
  projectId,
  tickets,
  waitsOn,
}: {
  projectId: string;
  tickets: WorkRow[];
  waitsOn: boolean;
}) {
  const waits = usePrWaits(projectId, waitsOn).data?.waits;
  return (
    <ul className="divide-y divide-border border-b border-border last:border-b-0">
      {tickets.map((t) => (
        <Row
          key={t.id}
          ticket={t}
          projectId={projectId}
          prWait={
            t.stage === "ready_for_review"
              ? (waits?.find((w) => w.ticketKey === t.key) ?? null)
              : null
          }
        />
      ))}
    </ul>
  );
}

function Row({
  ticket: t,
  projectId,
  prWait,
}: {
  ticket: WorkRow;
  projectId: string;
  prWait: PrWait | null;
}) {
  const Icon = t.type ? TYPE_ICONS[t.type] : CircleDashed;
  const { openQuestions, run, pullRequest, worker } = t.summary;
  return (
    <li
      data-ticket={t.key}
      className="flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-sm hover:bg-muted/60"
    >
      <span className="flex shrink-0 items-center gap-1 font-mono sm:w-20 text-xs text-muted-foreground tabular-nums">
        <span title={typeLabel(t.type)}>
          <Icon className="size-3.5" aria-hidden />
        </span>
        <TicketKey projectId={projectId} ticketKey={t.key} />
      </span>
      <Link
        to="/p/$projectId/t/$ticketRef"
        params={{ projectId, ticketRef: t.key }}
        className="min-w-0 flex-1 basis-48 font-medium hover:underline focus-visible:outline-2 focus-visible:outline-ring"
      >
        <InlineMarkdown noLinks>{t.title}</InlineMarkdown>
      </Link>
      <Markers
        ticket={t}
        openQuestions={openQuestions}
        needsAttention={t.needsAttention}
        run={run ? runLabel(run, Date.now()) : null}
        pullRequest={pullRequest}
        prWait={prWait}
        blockers={t.blockers.map((key) => ({ key }))}
        archived={t.archived}
        worker={worker}
        stage={t.stage}
        type={t.type}
        sentBack={null}
      />
      <span className="text-xs text-muted-foreground sm:w-28 sm:text-right">
        {STAGE_LABELS[t.stage]}
      </span>
    </li>
  );
}
