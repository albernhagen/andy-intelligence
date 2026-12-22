import type { ReactNode } from "react";
import { Link, useParams } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import type { InFlightLease, InFlightPr, InFlightView } from "@andy/contracts";
import { runLabel } from "@andy/domain";
import { PR_WAIT_VARIANT } from "@/components/board/BoardCard";
import { repoOfPullRequest } from "@/components/inbox/MergeButton";
import { PageHeader } from "@/components/PageHeader";
import { Loading, QueryError } from "@/components/Status";
import { TicketKey } from "@/components/TicketKey";
import { ViewTabs } from "@/components/ViewTabs";
import { Badge } from "@/components/ui/badge";
import { unwrap, useApi } from "@/lib/api";
import { showsError, useLivePoll } from "@/lib/live";

/**
 * `GET …/in-flight/view` (AI-902) at the slow pace: each read judges session PRs on the code host
 * (capped and cached on the server) and reads the first Ready tickets' agent tasks, so it is not
 * polled every 5 seconds. Focus refetches.
 */
function useInFlightView(projectId: string) {
  const api = useApi();
  return useQuery({
    ...useLivePoll("slow"),
    queryKey: ["in-flight-view", projectId],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/projects/{projectId}/in-flight/view", {
          params: { path: { projectId } },
        }),
      ),
  });
}

/**
 * Board → In flight (AI-902): everything moving in the project that isn't waiting on Andy, so he
 * can see what is being built or fixed. Three lists: agent tasks queued or running (each opens its
 * task page), each in-review PR with its state (opens the PR; a fix or update from main running on
 * it opens that task), the Ready tickets in the order auto-build takes them with why each
 * waits, and the file leases open PRs hold (AI-1002). MCP `list_in_flight` returns the same.
 */
export function InFlightPage() {
  const { projectId = "" }: { projectId?: string } = useParams({ strict: false });
  const view = useInFlightView(projectId);
  return (
    <section>
      <PageHeader title="Board" tabs={<ViewTabs under="board" />} />
      {view.isPending && <Loading />}
      {showsError(view) && (
        <QueryError
          error={view.error}
          what="what is in flight"
          onRetry={() => void view.refetch()}
        />
      )}
      {view.data && <Lists projectId={projectId} view={view.data} />}
    </section>
  );
}

function Lists({ projectId, view }: { projectId: string; view: InFlightView }) {
  const now = Date.now();
  return (
    <div className="max-w-4xl space-y-6">
      <List title="Agent tasks" count={view.tasks.length} empty="No agent task is running.">
        {view.tasks.map((t) => (
          <Row
            key={t.runId}
            ticket={t.ticketKey ? { key: t.ticketKey, title: t.ticketTitle } : null}
            projectId={projectId}
          >
            <Link
              to="/p/$projectId/runs/$runId"
              params={{ projectId, runId: t.runId }}
              className="underline-offset-2 hover:underline"
            >
              {runLabel(
                {
                  id: t.runId,
                  step: t.step,
                  status: t.status,
                  startedAt: t.startedAt,
                  createdAt: t.startedAt,
                },
                now,
              )}
            </Link>
            {t.pullRequest && <PrLink url={t.pullRequest} />}
          </Row>
        ))}
      </List>

      <List
        title="Pull requests"
        count={view.prs.length}
        empty="No ticket in Ready for review has an open PR."
        note={view.prsTruncated ? "More open PRs than one read judges: some say not judged." : null}
      >
        {view.prs.map((p) => (
          <PrRow key={p.prUrl} projectId={projectId} pr={p} />
        ))}
      </List>

      <List
        title="Waiting to start"
        count={view.queue.length}
        empty="No ticket is in Ready."
        note={<IdleNote view={view} />}
      >
        {view.queue.map((q) => (
          <Row
            key={q.ticketKey}
            ticket={{ key: q.ticketKey, title: q.title }}
            projectId={projectId}
          >
            <Badge variant={q.status === "skipped" ? "default" : "running"}>
              {QUEUE_WORDS[q.status]}
            </Badge>
            {q.reason && <span className="min-w-0">{q.reason}</span>}
          </Row>
        ))}
        {view.queueTruncated && view.idle && (
          <li className="py-1 text-xs text-muted-foreground">
            More Ready tickets wait behind these.
          </li>
        )}
      </List>

      <List
        title="File leases"
        count={view.leases.length}
        empty="No ticket holds a file lease."
        note="A build holds its files until its PR merges or closes. Ready tickets whose files overlap wait."
      >
        {view.leases.map((l) => (
          <Row
            key={l.ticketKey}
            ticket={{ key: l.ticketKey, title: l.ticketTitle || null }}
            projectId={projectId}
          >
            <span className="min-w-0 break-all">{leaseText(l)}</span>
          </Row>
        ))}
      </List>
    </div>
  );
}

/** A lease's paths as plain text (agent-written), or why it holds nothing back. */
function leaseText(l: InFlightLease): string {
  if (!l.blocks) {
    return l.paths.length === 0
      ? "No files named: holds nothing back"
      : `${l.paths.join(", ")} (not file paths: holds nothing back)`;
  }
  return l.paths.join(", ");
}

/** Why nothing more starts; when the open-PR cap is why, each failing PR is linked (AI-1084). */
export function IdleNote({ view }: { view: InFlightView }) {
  if (!view.idle) return view.queueTruncated ? "Why Ready tickets wait couldn't be read." : null;
  const failing = view.idleCap?.failing ?? [];
  return (
    <>
      {view.idle}
      {failing.length > 0 && (
        <span data-testid="idle-failing">
          {" "}
          Failing:{" "}
          {failing.map((f, i) => (
            <span key={f.prUrl}>
              {i > 0 && ", "}
              <PrLink url={f.prUrl} number={f.prNumber} />
            </span>
          ))}
          .
        </span>
      )}
    </>
  );
}

const QUEUE_WORDS = { starts_now: "Starts now", next: "Next", skipped: "Skipped" } as const;

/** One in-review PR: its number and state, and what to open for it. */
function PrRow({ projectId, pr }: { projectId: string; pr: InFlightPr }) {
  const variant =
    pr.task?.status === "running" ? "running" : (PR_WAIT_VARIANT[pr.kind] ?? "default");
  return (
    <Row ticket={{ key: pr.ticketKey, title: pr.ticketTitle }} projectId={projectId}>
      <PrLink url={pr.prUrl} number={pr.prNumber} />
      <Badge variant={variant} data-pr-state={pr.task ? pr.task.step : pr.kind}>
        {pr.line}
      </Badge>
      {pr.task && (
        <Link
          to="/p/$projectId/runs/$runId"
          params={{ projectId, runId: pr.task.runId }}
          className="underline-offset-2 hover:underline"
        >
          Open task
        </Link>
      )}
      {pr.kind === "your_merge" && pr.inInbox && (
        <Link
          to="/p/$projectId/inbox"
          params={{ projectId }}
          search={{ item: pr.prUrl }}
          className="underline-offset-2 hover:underline"
        >
          Merge in the inbox
        </Link>
      )}
    </Row>
  );
}

/** A PR link; only a github.com pull request URL becomes one (the stored link is data). */
function PrLink({ url, number }: { url: string; number?: number }) {
  const label = number ? `PR #${number}` : "PR";
  if (!repoOfPullRequest(url)) return <span>{label}</span>;
  return (
    <a href={url} rel="noreferrer" className="underline-offset-2 hover:underline">
      {label}
    </a>
  );
}

function List({
  title,
  count,
  empty,
  note,
  children,
}: {
  title: string;
  count: number;
  empty: string;
  note?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section aria-label={title} className="space-y-1">
      <h3 className="heading-section">
        {title} <span className="tabular-nums text-muted-foreground">{count}</span>
      </h3>
      {note && <p className="text-sm text-muted-foreground">{note}</p>}
      {count === 0 ? (
        <p className="text-sm text-muted-foreground">{empty}</p>
      ) : (
        <ul className="divide-y divide-border rounded-md border border-border">{children}</ul>
      )}
    </section>
  );
}

function Row({
  ticket,
  projectId,
  children,
}: {
  ticket: { key: string; title: string | null } | null;
  projectId: string;
  children: ReactNode;
}) {
  return (
    <li className="flex flex-col gap-1 px-3 py-2 text-sm sm:flex-row sm:items-baseline sm:gap-3">
      <span className="min-w-0 sm:w-80 sm:shrink-0 sm:truncate">
        {ticket ? (
          <TicketKey projectId={projectId} ticketKey={ticket.key} title={ticket.title} />
        ) : (
          <span className="text-muted-foreground">No ticket</span>
        )}
      </span>
      <span className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1 text-muted-foreground">
        {children}
      </span>
    </li>
  );
}
