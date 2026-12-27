import { useMemo, useState } from "react";
import { useNavigate, useParams, useSearch } from "@tanstack/react-router";
import * as CheckboxPrimitive from "@radix-ui/react-checkbox";
import { ArrowUpToLine, Check, Minus, Trash2, X } from "lucide-react";
import type { BoardTicket, IdeaRecommendation } from "@andy/contracts";
import { PageHeader } from "@/components/PageHeader";
import { ListSkeleton } from "@/components/PageSkeleton";
import { QueryError } from "@/components/Status";
import { TicketKey } from "@/components/TicketKey";
import { ViewTabs } from "@/components/ViewTabs";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { EmptyState } from "@/components/ui/empty-state";
import { Input } from "@/components/ui/input";
import { Kbd } from "@/components/ui/kbd";
import { Segmented } from "@/components/ui/segmented";
import { IdeaRecommendations, useRecommendations } from "@/components/board/IdeaRecommendations";
import { useIdeaDecisions, useIdeaKeys } from "@/components/board/use-idea-decisions";
import {
  IDEA_MOVE_LABELS,
  IDEA_SORTS,
  IDEA_SORT_LABELS,
  acceptPlan,
  ageText,
  filterByRecommendation,
  ideaGroups,
  ideaRows,
  parseIdeaSort,
  type IdeaGroup,
  type IdeaRow,
  type IdeaSort,
} from "@/lib/ideas-review";
import { showsError } from "@/lib/live";
import { useBoard, useMilestones } from "@/lib/queries";
import { cn } from "@/lib/utils";

/**
 * Board → Ideas (AI-1081): every idea (Backlog, not Up next) in one dense list, to work through
 * and choose what goes next. Each row: Up next, Keep or Drop, by button or by key on the focused
 * row (`u`, `s`, `d`; `j`/`k` move, `x` selects, Enter opens). Each write offers Undo. Keep only
 * marks the idea reviewed, in this browser, so the list shows what is still to look at. Picked
 * rows move or drop together. Replaces the List view's Can pick chip. AI-1292: the ideas review's
 * recommendation shows on each row, with a filter and Accept recommendations above the list.
 */
export function IdeasPage() {
  const { projectId = "" }: { projectId?: string } = useParams({ strict: false });
  const search: { sort?: unknown } = useSearch({ strict: false });
  const sort = parseIdeaSort(search.sort);
  const [q, setQ] = useState("");
  const [showKept, setShowKept] = useState(false);
  const { board, d, rows, rec, shown } = useIdeaList(projectId, { sort, q, showKept });
  const headers = sort === "epic" ? ideaGroups(shown) : new Map<string, IdeaGroup[]>();
  const order = shown.map((r) => r.ticket.id);
  d.setOrder(order);
  const selected = d.picked.filter((id) => order.includes(id));
  const keep = (ids: readonly string[], on = true) => d.keep(ids, on, showKept);
  useIdeaKeys({ ...d, keep, selected });
  const plan = acceptPlan(shown, rec.byId);

  return (
    <section>
      <PageHeader
        title="Board"
        tabs={<ViewTabs under="board" />}
        toolbar={
          <IdeasToolbar
            projectId={projectId}
            sort={sort}
            q={q}
            onQ={setQ}
            kept={rows.kept.length}
            showKept={showKept}
            onShowKept={setShowKept}
          />
        }
        actions={
          board.data && <ReviewCount toReview={rows.toReview.length} kept={rows.kept.length} />
        }
      />
      <KeyHint />
      {board.data && (
        <IdeaRecommendations
          {...rec.panel}
          busy={d.busy}
          toAccept={plan.up_next.length + plan.keep.length + plan.drop.length}
          onAccept={() => void acceptAll(plan, { ...d, keep })}
        />
      )}
      {board.isPending && <ListSkeleton />}
      {showsError(board) && (
        <QueryError error={board.error} what="the ideas" onRetry={() => void board.refetch()} />
      )}
      {board.data && shown.length === 0 && (
        <IdeasEmpty
          total={rows.total}
          filtered={q.trim() !== ""}
          kept={rows.kept.length}
          onReviewAgain={d.reviewAgain}
        />
      )}
      {shown.length > 0 && (
        <ul
          aria-label="Ideas"
          data-ideas-list
          className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-raised"
        >
          {shown.map((row) => [
            ...(headers.get(row.ticket.id) ?? []).map((g) => (
              <GroupHeader
                key={g.key}
                group={g}
                selected={selected}
                onPick={(on) => d.pickMany(g.ids, on)}
              />
            )),
            <IdeaItem
              key={row.ticket.id}
              row={row}
              projectId={projectId}
              kept={d.kept.has(row.ticket.id)}
              recommendation={rec.byId.get(row.ticket.id) ?? null}
              selected={selected.includes(row.ticket.id)}
              busy={d.busy}
              onToggle={() => d.toggle(row.ticket.id)}
              onUpNext={() => void d.toUpNext([row.ticket.id])}
              onKeep={() => keep([row.ticket.id], !d.kept.has(row.ticket.id))}
              onDrop={() => void d.drop([row.ticket.id])}
            />,
          ])}
        </ul>
      )}
      {selected.length > 0 && (
        <IdeasBar
          count={selected.length}
          busy={d.busy}
          onClear={d.clearPicks}
          onKeep={() => keep(selected)}
          onDrop={() => void d.drop(selected)}
          onUpNext={() => void d.toUpNext(selected)}
        />
      )}
    </section>
  );
}

/** The ideas shown: the board's ideas, decided ones hidden, sorted, filtered, kept ones on request. */
function useIdeaList(
  projectId: string,
  { sort, q, showKept }: { sort: IdeaSort; q: string; showKept: boolean },
) {
  const board = useBoard(projectId);
  const tickets = useMemo(() => board.data ?? [], [board.data]);
  const milestones = useMilestones(projectId).data;
  const d = useIdeaDecisions(projectId, tickets);
  const rows = useMemo(
    () => ideaRows(tickets, { kept: d.kept, hidden: d.hidden, sort, q, milestones }),
    [tickets, d.kept, d.hidden, sort, q, milestones],
  );
  const rec = useRecommendations(projectId, tickets);
  const listed = showKept ? [...rows.toReview, ...rows.kept] : rows.toReview;
  const shown = filterByRecommendation(listed, rec.byId, rec.filter);
  return { board, d, rows, rec, shown };
}

/** Accept recommendations (AI-1292): the page's own Keep, Up next and Drop, each with Undo. */
async function acceptAll(
  plan: ReturnType<typeof acceptPlan>,
  d: {
    keep: (ids: readonly string[]) => void;
    toUpNext: (ids: readonly string[]) => Promise<void>;
    drop: (ids: readonly string[]) => Promise<void>;
  },
) {
  d.keep(plan.keep);
  await d.toUpNext(plan.up_next);
  await d.drop(plan.drop);
}

function ReviewCount({ toReview, kept }: { toReview: number; kept: number }) {
  return (
    <span className="text-sm text-muted-foreground" aria-live="polite">
      <span className="tabular-nums text-foreground">{toReview}</span> to review ·{" "}
      <span className="tabular-nums">{kept}</span> kept
    </span>
  );
}

function KeyHint() {
  return (
    <p className="mb-3 text-sm text-muted-foreground max-sm:hidden">
      <Kbd>j</Kbd>/<Kbd>k</Kbd> move · <Kbd>u</Kbd> Up next (refine starts) · <Kbd>s</Kbd> keep in
      Ideas · <Kbd>d</Kbd> drop (cancels) · <Kbd>x</Kbd> select · <Kbd>Enter</Kbd> open. Each offers
      Undo.
    </p>
  );
}

function IdeasToolbar({
  projectId,
  sort,
  q,
  onQ,
  kept,
  showKept,
  onShowKept,
}: {
  projectId: string;
  sort: IdeaSort;
  q: string;
  onQ: (q: string) => void;
  kept: number;
  showKept: boolean;
  onShowKept: (on: boolean) => void;
}) {
  const navigate = useNavigate();
  const pickSort = (next: IdeaSort) =>
    void navigate({
      to: "/p/$projectId/board/ideas",
      params: { projectId },
      search: next === "newest" ? {} : { sort: next },
      replace: true,
    });
  return (
    <>
      <Segmented
        label="Sort ideas"
        value={sort}
        options={IDEA_SORTS.map((s) => ({ value: s, label: IDEA_SORT_LABELS[s] }))}
        onChange={pickSort}
      />
      <Input
        type="search"
        aria-label="Filter ideas"
        placeholder="Filter: key, words, epic"
        className="w-56 max-sm:w-full"
        value={q}
        onChange={(e) => onQ(e.target.value)}
      />
      <Checkbox
        label={`Show kept (${kept})`}
        checked={showKept}
        onCheckedChange={(on) => onShowKept(on === true)}
      />
    </>
  );
}

function IdeasEmpty({
  total,
  filtered,
  kept,
  onReviewAgain,
}: {
  total: number;
  filtered: boolean;
  kept: number;
  onReviewAgain: () => void;
}) {
  const allKept = total > 0 && !filtered && kept > 0;
  const title =
    total === 0
      ? "No ideas: every Backlog ticket is in Up next."
      : filtered
        ? "No idea matches the filter."
        : "Every idea is reviewed.";
  return (
    <EmptyState
      title={title}
      description={allKept ? "Kept ideas stay in Ideas. Show them to look again." : undefined}
      action={
        allKept ? (
          <Button variant="outline" onClick={onReviewAgain}>
            Review kept ideas again
          </Button>
        ) : undefined
      }
    />
  );
}

function IdeasBar({
  count,
  busy,
  onClear,
  onKeep,
  onDrop,
  onUpNext,
}: {
  count: number;
  busy: boolean;
  onClear: () => void;
  onKeep: () => void;
  onDrop: () => void;
  onUpNext: () => void;
}) {
  return (
    <div
      role="toolbar"
      aria-label="Selected ideas"
      data-ideas-bar
      className="fixed inset-x-3 z-20 mx-auto flex max-w-lg flex-wrap items-center gap-2 rounded-xl border border-border bg-raised p-2 shadow-lg max-sm:bottom-[calc(env(safe-area-inset-bottom)+4rem)] sm:bottom-6"
    >
      <span className="pl-2 text-sm font-medium tabular-nums" aria-live="polite">
        {count} selected
      </span>
      <Button size="sm" variant="ghost" className="ml-auto" onClick={onClear}>
        <X className="size-4" aria-hidden />
        Clear
      </Button>
      <Button size="sm" variant="outline" disabled={busy} onClick={onKeep}>
        Keep
      </Button>
      <Button size="sm" variant="outline" disabled={busy} onClick={onDrop}>
        Drop
      </Button>
      <Button size="sm" disabled={busy} onClick={onUpNext}>
        <ArrowUpToLine className="size-4" aria-hidden />
        Move to Up next
      </Button>
    </div>
  );
}

/**
 * A row's or group's tick: a 44 px target on a phone (design.md "Phone"), 28 px elsewhere, with
 * the small box drawn inside it, like the board cards' select box (AI-999).
 */
function RowTick({
  checked,
  onChange,
  label,
  tabIndex,
}: {
  checked: boolean | "indeterminate";
  onChange: () => void;
  label: string;
  tabIndex?: number;
}) {
  return (
    <CheckboxPrimitive.Root
      aria-label={label}
      checked={checked}
      onCheckedChange={onChange}
      tabIndex={tabIndex}
      className="group/box -my-2 -ml-2 flex size-11 shrink-0 items-center justify-center rounded-md focus-visible:outline-2 focus-visible:outline-ring sm:-my-1 sm:-ml-1.5 sm:size-7"
    >
      <span className="flex size-5 items-center justify-center rounded-sm border border-border bg-raised text-primary-foreground group-data-[state=checked]/box:border-primary group-data-[state=checked]/box:bg-primary group-data-[state=indeterminate]/box:border-primary group-data-[state=indeterminate]/box:bg-primary sm:size-4">
        <CheckboxPrimitive.Indicator>
          {checked === "indeterminate" ? (
            <Minus className="size-3" aria-hidden />
          ) : (
            <Check className="size-3" aria-hidden />
          )}
        </CheckboxPrimitive.Indicator>
      </span>
    </CheckboxPrimitive.Root>
  );
}

const REC_BADGE = { up_next: "success", keep: "default", drop: "attention" } as const;

const NO_GROUP = { milestone: "No milestone", epic: "No epic" } as const;

/** A milestone's or epic's header (AI-1081): its tick picks or drops every idea under it. */
function GroupHeader({
  group,
  selected,
  onPick,
}: {
  group: IdeaGroup;
  selected: readonly string[];
  onPick: (on: boolean) => void;
}) {
  const label = group.label ?? NO_GROUP[group.level];
  const picked = group.ids.filter((id) => selected.includes(id)).length;
  const state = picked === 0 ? false : picked === group.ids.length ? true : "indeterminate";
  return (
    <li
      data-idea-group={group.level}
      className={cn(
        "flex items-center gap-3 bg-muted/60 px-3 py-1.5",
        group.level === "milestone" ? "font-semibold" : "pl-6 text-sm font-medium",
      )}
    >
      <RowTick
        checked={state}
        onChange={() => onPick(state !== true)}
        label={`Select all ${group.ids.length} in ${label}`}
      />
      <span className="min-w-0 truncate">{label}</span>
      <span className="text-xs tabular-nums text-muted-foreground">
        {group.ids.length} {group.ids.length === 1 ? "idea" : "ideas"}
      </span>
    </li>
  );
}

function IdeaItem({
  row,
  projectId,
  kept,
  recommendation,
  selected,
  busy,
  onToggle,
  onUpNext,
  onKeep,
  onDrop,
}: {
  row: IdeaRow;
  projectId: string;
  kept: boolean;
  recommendation: IdeaRecommendation | null;
  selected: boolean;
  busy: boolean;
  onToggle: () => void;
  onUpNext: () => void;
  onKeep: () => void;
  onDrop: () => void;
}) {
  const t: BoardTicket = row.ticket;
  return (
    <li
      tabIndex={0}
      data-nav-item
      data-idea-row={t.id}
      aria-label={`${t.key}: ${t.title}`}
      className={cn(
        "flex items-start gap-3 px-3 py-2 outline-none focus-visible:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        selected && "bg-muted",
        kept && "opacity-70",
      )}
    >
      <RowTick checked={selected} onChange={onToggle} label={`Select ${t.key}`} tabIndex={-1} />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
          <TicketKey
            ticketKey={t.key}
            projectId={projectId}
            title={t.title}
            className="font-medium"
            navOpen
          />
          {t.size && <Badge title="Size">{t.size}</Badge>}
          {t.dorStatus === "met" && (
            <Badge variant="success" title="Refined: its Ready checklist is met">
              Refined
            </Badge>
          )}
          {kept && <Badge>Kept</Badge>}
          {recommendation && (
            <Badge
              variant={REC_BADGE[recommendation.move]}
              title="The ideas review's recommendation"
              data-idea-rec={recommendation.move}
            >
              Recommended: {IDEA_MOVE_LABELS[recommendation.move]}
            </Badge>
          )}
        </div>
        {row.gist && <p className="truncate text-sm text-muted-foreground">{row.gist}</p>}
        {recommendation?.reason && (
          <p className="text-sm text-foreground/80">{recommendation.reason}</p>
        )}
        <p className="text-xs text-muted-foreground">
          {row.epic ? `${row.epic.key}: ${row.epic.title} · ` : ""}
          {ageText(t.createdAt)}
        </p>
      </div>
      <div className="flex shrink-0 gap-1 max-sm:flex-col">
        <Button size="sm" variant="outline" disabled={busy} onClick={onUpNext} title="u">
          <ArrowUpToLine className="size-4" aria-hidden />
          Up next
        </Button>
        <Button size="sm" variant="outline" onClick={onKeep} title="s">
          <Check className="size-4" aria-hidden />
          {kept ? "Review again" : "Keep"}
        </Button>
        <Button size="sm" variant="outline" disabled={busy} onClick={onDrop} title="d">
          <Trash2 className="size-4" aria-hidden />
          Drop
        </Button>
      </div>
    </li>
  );
}
