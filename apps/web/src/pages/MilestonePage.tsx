import { useState, type FormEvent } from "react";
import { TicketKey } from "@/components/TicketKey";
import { Link, useParams } from "@tanstack/react-router";
import { ChevronRight, GripVertical } from "lucide-react";
import type { Ticket } from "@andy/contracts";
import { inboxCards, milestoneOf, reorderRank } from "@andy/domain";
import { DRAG_PREVIEW_CLASS } from "@/components/DragPreview";
import { draftingRun, EpicBreakdownPanel, useWaitingBreakdowns } from "@/components/EpicBreakdown";
import { EpicTicketsBrief } from "@/components/EpicChildren";
import { MilestoneCaseView } from "@/components/MilestoneCase";
import { MILESTONE_STATUS } from "@/components/MilestoneControls";
import { MilestoneInterview } from "@/components/MilestoneInterview";
import { INTERVIEW_ANCHOR, MilestoneLead } from "@/components/MilestoneNextStep";
import { NotFound } from "@/components/NotFound";
import { PageHeader } from "@/components/PageHeader";
import { ListSkeleton } from "@/components/PageSkeleton";
import { PanelSelect } from "@/components/PanelSelect";
import {
  CountChips,
  EpicRow,
  EpicSummary,
  Progress,
  StatusPick,
} from "@/components/roadmap/RoadmapParts";
import {
  ReorderControls,
  SortableRows,
  useSortableRow,
  type RowReorder,
} from "@/components/roadmap/SortableRows";
import { QueryError } from "@/components/Status";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ApiError } from "@/lib/api";
import { showsError } from "@/lib/live";
import {
  EpicAttachError,
  useCreateEpicInMilestone,
  useNeedsYou,
  useRankTicket,
  useRuns,
  useSetEpicMilestone,
  useTickets,
} from "@/lib/queries";
import { useRoadmap, type Epic, type Milestone } from "@/lib/roadmap";
import { cn } from "@/lib/utils";
import { Markdown } from "@/components/Markdown";

/**
 * A milestone's own page (AI-405), at `/p/<project>/m/<milestone id>`: its name, outcome, status
 * (with the roadmap's status pick), progress, case and effort; every epic in it, Done ones
 * included and child epics nested, reordered and moved to another milestone as the roadmap's
 * writes do; Breakdown per epic (AI-383, AI-438); New epic, created straight into it; and what waits
 * on Andy inside it; and, while it is approved and not done, its interview with Claude (AI-434),
 * whose accepted proposal becomes its epics and its spec (AI-452); a next step leads into it (AI-453);
 * and, once done, where its review lands (AI-770: the weekly reviews).
 * Read from the roadmap's query, so the roadmap and this page share one cache.
 * An unknown id, or another project's, shows the not-found page.
 */
/** The done milestone's Review note; old links to its milestone-end review land here. */
const REVIEW_ANCHOR = "milestone-review";

export function MilestonePage() {
  const { projectId, milestoneId } = useParams({ from: "/p/$projectId/m/$milestoneId" });
  const roadmap = useRoadmap(projectId);
  const r = roadmap.data?.projects[0];
  const m = r?.milestones.find((x) => x.id === milestoneId);

  if (roadmap.isPending) return <ListSkeleton />;
  if (roadmap.error instanceof ApiError && roadmap.error.status === 404) return <NotFound />;
  if (showsError(roadmap) && !r)
    return (
      <QueryError
        error={roadmap.error}
        what="the milestone"
        onRetry={() => void roadmap.refetch()}
      />
    );
  if (!r || !m) return <NotFound />;

  const byKey = new Map(r.epics.map((e) => [e.key, e]));
  const epics = m.epicKeys.flatMap((k) => byKey.get(k) ?? []);
  const status = MILESTONE_STATUS[m.done ? "done" : m.status];
  return (
    <article aria-label={m.name} className="space-y-6" data-milestone-page={m.id}>
      <PageHeader
        breadcrumb={
          <>
            <Link
              to="/p/$projectId/board/plan"
              params={{ projectId }}
              className="hover:text-foreground"
            >
              Roadmap
            </Link>
            <ChevronRight aria-hidden className="size-3.5" />
          </>
        }
        title={m.name}
        actions={m.done && <Badge variant={status.variant}>{status.label}</Badge>}
      />
      <section aria-label="Summary" className="space-y-3">
        <Markdown breaks className="text-sm">
          {m.outcome}
        </Markdown>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <StatusPick projectId={projectId} milestone={m} />
          <Progress done={m.progress.done} total={m.progress.total} />
          <CountChips counts={m.counts} />
        </div>
        {/* AI-536: steps, who acts next, what runs now and the one next move. */}
        <MilestoneLead projectId={projectId} milestone={m} onPage />
      </section>
      <section aria-labelledby="milestone-case" className="space-y-2">
        <h3 id="milestone-case" className="text-sm font-medium">
          Case and effort
        </h3>
        <MilestoneCaseView projectId={projectId} milestone={m} />
      </section>
      {m.spec && (
        <section aria-labelledby="milestone-spec" className="space-y-2">
          <h3 id="milestone-spec" className="text-sm font-medium">
            Spec
          </h3>
          {/* Model text from the accepted interview (AI-452): plain text, never markdown or links. */}
          <details className="max-w-2xl rounded-lg border border-border bg-raised p-3 text-sm">
            <summary className="cursor-pointer">From the interview with Claude</summary>
            <pre className="mt-2 max-h-96 overflow-auto whitespace-pre-wrap break-words text-xs">
              {m.spec}
            </pre>
          </details>
        </section>
      )}
      <NeedsYouHere projectId={projectId} milestone={m} />
      {m.status === "approved" && m.done && (
        // AI-770 (ADR-0271): no review of its own; the week's reviews name it in their input.
        <section aria-labelledby={REVIEW_ANCHOR} className="scroll-mt-16 space-y-1">
          <h3 id={REVIEW_ANCHOR} className="text-sm font-medium">
            Review
          </h3>
          <p className="text-sm text-muted-foreground">
            The next weekly architecture, design and product reviews cover what this milestone
            shipped. Their findings land on the{" "}
            <Link
              to="/p/$projectId/insights"
              params={{ projectId: r.projectId }}
              className="underline underline-offset-2"
            >
              Reviews page
            </Link>
            .
          </p>
        </section>
      )}
      {m.status === "approved" && !m.done && (
        <section aria-labelledby={INTERVIEW_ANCHOR} className="scroll-mt-16 space-y-2">
          <h3 id={INTERVIEW_ANCHOR} className="text-sm font-medium">
            Interview with Claude
          </h3>
          <MilestoneInterview projectId={projectId} milestoneId={m.id} />
        </section>
      )}
      <MilestoneEpics projectId={projectId} milestone={m} milestones={r.milestones} epics={epics} />
      {r.truncated && (
        <p className="text-xs text-muted-foreground">
          Some epics may not be shown (over the roadmap&apos;s caps).
        </p>
      )}
    </article>
  );
}

/**
 * What waits on Andy inside this milestone, from the inbox's own reads: tickets with open
 * questions or flagged (a plan waiting for his decision is one), PRs waiting for his merge, and
 * epics' drafted tickets; one row per ticket (AI-538). Each links to its ticket's panel.
 */
function NeedsYouHere({ projectId, milestone: m }: { projectId: string; milestone: Milestone }) {
  const needsYou = useNeedsYou();
  const tickets = useTickets(projectId);
  const breakdowns = useWaitingBreakdowns(projectId);
  if (!needsYou.data || !tickets.data) {
    const error = needsYou.error ?? tickets.error;
    return error ? <QueryError error={error} what="what needs you" /> : null;
  }
  const all = tickets.data;
  const byKey = new Map(all.map((t) => [t.key, t]));
  const byId = new Map(all.map((t) => [t.id, t]));
  const here = (t: Ticket | undefined) => !!t && milestoneOf(t, all) === m.id;
  const listed: { key: string; title: string; what: string }[] = [
    ...inboxCards(needsYou.data, projectId)
      .active.filter((c) => here(byId.get(c.ticketId)))
      .map((c) => {
        const t = byId.get(c.ticketId)!;
        const n = c.questions.length;
        return {
          key: t.key,
          title: t.title,
          what: n > 0 ? `${n} ${n === 1 ? "question" : "questions"}` : "Flagged for you",
        };
      }),
    ...needsYou.data.waitingMerges.merges
      .filter((w) => w.projectId === projectId && here(byKey.get(w.ticketKey)))
      .map((w) => ({
        key: w.ticketKey,
        title: w.ticketTitle,
        what: `PR #${w.prNumber} waits for your merge`,
      })),
    ...breakdowns.shown
      .filter((w) => here(byId.get(w.epicId)))
      .map((w) => {
        const n = w.breakdown.proposal.tickets.length;
        return {
          key: w.epicKey,
          title: w.epicTitle,
          what: `${n} drafted ${n === 1 ? "ticket" : "tickets"} to approve`,
        };
      }),
  ];
  // One row per ticket (AI-538): an epic's draft and its questions are settled in one place.
  const byTicket = new Map<string, { key: string; title: string; whats: string[] }>();
  for (const i of listed) {
    const row = byTicket.get(i.key) ?? { key: i.key, title: i.title, whats: [] };
    if (!row.whats.includes(i.what)) row.whats.push(i.what);
    byTicket.set(i.key, row);
  }
  const items = [...byTicket.values()];
  return (
    <section aria-labelledby="milestone-needs-you" className="space-y-2">
      <h3 id="milestone-needs-you" className="text-sm font-medium">
        Needs you
      </h3>
      {items.length === 0 ? (
        <p className="text-sm text-muted-foreground">Nothing in this milestone waits on you.</p>
      ) : (
        <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-raised">
          {items.map((i) => (
            <li
              key={i.key}
              className="flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-sm"
            >
              <TicketKey
                projectId={projectId}
                ticketKey={i.key}
                title={i.title}
                keyClassName="font-mono text-xs text-muted-foreground tabular-nums"
                className="min-w-0 focus-visible:outline-2 focus-visible:outline-ring"
              />
              {i.whats.map((what) => (
                <Badge key={what} variant="attention">
                  {what}
                </Badge>
              ))}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/**
 * The milestone's epics in roadmap order, reordered by drag or Move up and Move down. A move
 * places the epic among this milestone's epics by rank (`reorderRank`, the rule MCP
 * `reorder_ticket` uses), saved through the ticket route; a refusal puts the rows back.
 */
function MilestoneEpics({
  projectId,
  milestone: m,
  milestones,
  epics,
}: {
  projectId: string;
  milestone: Milestone;
  milestones: Milestone[];
  epics: Epic[];
}) {
  const tickets = useTickets(projectId);
  const rank = useRankTicket(projectId);
  const [problem, setProblem] = useState<string | null>(null);
  const byKey = new Map((tickets.data ?? []).map((t) => [t.key, t]));
  return (
    <section aria-labelledby="milestone-epics" className="scroll-mt-16 space-y-2">
      <h3 id="milestone-epics" className="text-sm font-medium">
        Epics
      </h3>
      <NewEpic projectId={projectId} milestone={m} />
      {epics.length === 0 ? (
        <p className="text-sm text-muted-foreground">No epics in this milestone yet.</p>
      ) : (
        <SortableRows
          items={epics}
          idOf={(e) => e.key}
          busy={rank.isPending || !tickets.data}
          onMove={(key, to, shown) => {
            setProblem(null);
            const ticket = byKey.get(key);
            const rest = shown.filter((e) => e.key !== key);
            if (!ticket || !tickets.data || rest.length === 0) return null;
            const anchor =
              to < rest.length ? { above: rest[to]!.key } : { below: rest[rest.length - 1]!.key };
            const placed = reorderRank(ticket, anchor, tickets.data);
            if (typeof placed === "string") {
              setProblem(placed);
              return null;
            }
            return rank.mutateAsync({ ticketId: ticket.id, rank: placed.rank });
          }}
          row={(e, reorder) => (
            <EpicPageRow
              key={e.key}
              projectId={projectId}
              epic={e}
              ticket={byKey.get(e.key)}
              milestone={m}
              milestones={milestones}
              reorder={reorder}
            />
          )}
          preview={(e) => (
            <div
              aria-hidden
              data-drag-overlay
              className={cn(
                "flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border bg-raised px-3 py-2 text-sm",
                DRAG_PREVIEW_CLASS,
              )}
            >
              <GripVertical className="size-4 shrink-0 text-muted-foreground" />
              <EpicSummary epic={e} projectId={projectId} />
            </div>
          )}
        />
      )}
      {problem && (
        <p role="alert" className="text-sm text-destructive">
          {problem}
        </p>
      )}
      {rank.error && <QueryError error={rank.error} />}
    </section>
  );
}

/**
 * One top-level epic: its order controls, its summary, Move to (every milestone, with its status
 * and outcome), Breakdown (the epic panel's breakdown with Draft tickets, shown on request;
 * AI-438: named apart from the panel's own Draft tickets button), then its child
 * epics nested under it.
 */
function EpicPageRow({
  projectId,
  epic: e,
  ticket,
  milestone: m,
  milestones,
  reorder,
}: {
  projectId: string;
  epic: Epic;
  ticket: Ticket | undefined;
  milestone: Milestone;
  milestones: Milestone[];
  reorder: RowReorder;
}) {
  const [drafting, setDrafting] = useState(false);
  const [showTickets, setShowTickets] = useState(false);
  const sortable = useSortableRow(e.key, reorder);
  return (
    <li
      ref={sortable.ref}
      style={sortable.style}
      data-epic={e.key}
      data-dragging={sortable.isDragging || undefined}
      className={cn(sortable.isDragging && "bg-muted [&>*]:opacity-0")}
    >
      <div className="flex flex-wrap items-start">
        {reorder && (
          <ReorderControls
            name={`${e.key}: ${e.title}`}
            reorder={reorder}
            handle={sortable.handle}
          />
        )}
        <div className="flex min-h-11 min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-sm">
          {ticket ? (
            <EpicSummaryWithDraft epic={e} ticket={ticket} />
          ) : (
            <EpicSummary epic={e} projectId={projectId} />
          )}
        </div>
        {ticket && (
          <div className="flex shrink-0 flex-wrap items-end gap-2 px-3 py-1.5 max-sm:basis-full max-sm:pl-3">
            <MoveToMilestone ticket={ticket} milestone={m} milestones={milestones} />
            {e.progress.total > 0 && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-11 sm:h-8"
                aria-expanded={showTickets}
                onClick={() => setShowTickets(!showTickets)}
              >
                Tickets ({e.progress.total})
              </Button>
            )}
            {e.state !== "done" && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-11 sm:h-8"
                aria-expanded={drafting}
                onClick={() => setDrafting(!drafting)}
              >
                Breakdown
              </Button>
            )}
          </div>
        )}
      </div>
      {/* AI-637: the epic's tickets as scannable rows, on request. */}
      {showTickets && ticket && (
        <div className="border-t border-border bg-background/40 p-3">
          <EpicTicketsBrief path={{ projectId, ticketId: ticket.id }} epicKey={e.key} />
        </div>
      )}
      {drafting && ticket && (
        <div className="border-t border-border bg-background/40 p-3">
          <EpicBreakdownPanel ticket={ticket} />
        </div>
      )}
      {e.children.length > 0 && (
        <ul
          aria-label={`Child epics of ${e.key}`}
          className="divide-y divide-border border-t border-border"
        >
          {e.children.map((c) => (
            <EpicRow key={c.key} epic={c} parentKey={e.key} projectId={projectId} />
          ))}
        </ul>
      )}
    </li>
  );
}

/** The row's summary, saying "Drafting tickets" while its breakdown draft runs (AI-538). */
function EpicSummaryWithDraft({ epic, ticket }: { epic: Epic; ticket: Ticket }) {
  const runs = useRuns({ projectId: ticket.projectId, ticketId: ticket.id });
  return (
    <EpicSummary
      epic={epic}
      projectId={ticket.projectId}
      drafting={!!draftingRun(runs.data ?? [])}
    />
  );
}

/** Moves a top-level epic to another milestone (or none), as the epic panel's Milestone pick does. */
function MoveToMilestone({
  ticket,
  milestone: m,
  milestones,
}: {
  ticket: Ticket;
  milestone: Milestone;
  milestones: Milestone[];
}) {
  const set = useSetEpicMilestone({ projectId: ticket.projectId, ticketId: ticket.id });
  return (
    <div className="w-56 max-w-full space-y-1">
      <PanelSelect
        label="Milestone"
        hideLabel
        ariaLabel={`Milestone of ${ticket.key}`}
        value={m.id}
        disabled={set.isPending}
        onValueChange={(v) => {
          if (v !== m.id) set.mutate(v || null);
        }}
        options={[
          ...milestones.map((x) => ({
            value: x.id,
            label: x.name,
            description: `${MILESTONE_STATUS[x.done ? "done" : x.status].label} · ${x.outcome}`,
          })),
          {
            value: "",
            label: "No milestone",
            description: "Listed under No milestone on the roadmap",
          },
        ]}
      />
      {set.error && <QueryError error={set.error} />}
    </div>
  );
}

/** New epic: a title, created as an epic already in this milestone (`useCreateEpicInMilestone`). */
function NewEpic({ projectId, milestone: m }: { projectId: string; milestone: Milestone }) {
  const create = useCreateEpicInMilestone(projectId);
  const [title, setTitle] = useState("");

  function submit(e: FormEvent) {
    e.preventDefault();
    const t = title.trim();
    if (!t || create.isPending) return;
    create.mutate(
      { title: t, milestoneId: m.id },
      {
        onSuccess: () => setTitle(""),
        // The epic exists: a retry would create a second one, so the title clears (AI-405).
        onError: (err) => {
          if (err instanceof EpicAttachError) setTitle("");
        },
      },
    );
  }

  return (
    <form onSubmit={submit} className="space-y-1">
      <div className="flex gap-2">
        <Input
          aria-label={`New epic in ${m.name}`}
          placeholder="New epic title"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          disabled={create.isPending}
          className="h-11 min-w-0 flex-1 text-base sm:h-8 sm:text-sm"
        />
        <Button type="submit" className="h-11 sm:h-8" disabled={!title.trim() || create.isPending}>
          New epic
        </Button>
      </div>
      {create.error && <QueryError error={create.error} />}
    </form>
  );
}
