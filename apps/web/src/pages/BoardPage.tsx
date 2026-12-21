import { Fragment, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Outlet, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import {
  DndContext,
  KeyboardSensor,
  MouseSensor,
  TouchSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import { SlidersHorizontal } from "lucide-react";
import { Size, type Stage, type BoardTicket, type ReadyFilters } from "@andy/contracts";
import {
  boardColumns,
  furthestAlongFirst,
  SHOWN_STAGE_LABELS,
  isRefining,
  matchesReadyFilters,
  milestoneOf,
  parseWorkView,
  sortByStartScore,
  needsYouParts,
  workViewCounts,
  shownStage,
  workViews,
  type ShownStage,
  type WorkView,
} from "@andy/domain";
import { BoardCard, BoardCardPreview } from "@/components/board/BoardCard";
import { DragPreview } from "@/components/DragPreview";
import { useBoardDispatchStatus } from "@/components/DispatchControls";
import { PageHeader } from "@/components/PageHeader";
import { ViewTabs } from "@/components/ViewTabs";
import { EpicControls } from "@/components/board/EpicControls";
import { WorkViewChips, WorkViewMenu } from "@/components/board/WorkViewChips";
import {
  EpicGroupHeader,
  IdeaGroupHeader,
  Lane,
  ReadyFilterMenu,
  ReadySortToggle,
  ShowAllIdeas,
} from "@/components/board/Lane";
import { BoardFilter } from "@/components/board/BoardFilter";
import { useIdeaSelection } from "@/components/board/use-idea-selection";
import { readySearch } from "@/lib/ready";
import { QueryError } from "@/components/Status";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Kbd } from "@/components/ui/kbd";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import {
  COLLAPSED_STAGES,
  IDEAS_ZONE,
  UP_NEXT_ZONE,
  isBacklogZone,
  nextUp,
  openBlockers,
  openingStage,
  planDrop,
  planUpNextDrop,
  splitBacklog,
} from "@/lib/board";
import {
  boardCards,
  boardEpics,
  epicOf,
  epicOpenSizes,
  epicProgress,
  type EpicGroup,
  groupByEpic,
  inEpic,
  loadGroupByEpic,
  matchesText,
  sameGroup,
  saveGroupByEpic,
} from "@/lib/board-groups";
import {
  groupIdeas,
  ideaGroupKey,
  ideaRows,
  loadIdeaCollapse,
  saveIdeaCollapse,
} from "@/lib/idea-groups";
import {
  useBoard,
  useMilestones,
  useQuickAdd,
  useRankTicket,
  useSetUpNext,
  useEpicWaits,
  usePrWaits,
} from "@/lib/queries";
import { groupByStage, visibleTickets } from "@/lib/tickets";
import { showsError } from "@/lib/live";
import { useIsPhone } from "@/lib/use-phone";
import { Segmented } from "@/components/ui/segmented";

/**
 * Board v2 (AI-28; ADR-0059 row "Board"): four columns, the stages Andy sees (AI-910, ADR-0361):
 * Ideas, Up next, Working, Done. Working holds Ready, In progress, Ready for review and
 * Verifying tickets, and Up next ones while refine runs; each card names its sub-step, and Ready
 * cards stay a numbered queue with the next one marked. Drag within a column to reorder (the
 * order is the priority, ADR-0058; in Working, among cards of the same sub-step). Andy's one move
 * is Ideas to Up next (a drop there starts refine, ADR-0075) and back; every other stage move is
 * Force move on the ticket page (ADR-0057). Moves and reorders show at once and roll back with the API's
 * message on the card. Group by epic (AI-86) puts a header per epic inside each lane; the epic
 * filter shows one epic's tickets. Work view chips (AI-187) narrow it to one fixed view, kept in
 * the URL (`?view=`); both filters combine. Ideas are always grouped by milestone, then epic,
 * parked milestones collapsed (AI-400); the filter box (`?q=`, under Options on a phone) narrows every lane by key, title
 * or epic title, and the size filter (`?size=`, AI-640) does the same by S, M or L. Epics get no card (AI-403): they are the group headers, each a link to the
 * epic's panel, and the epic filter's Open link reaches one with no tickets on the board.
 * Child routes (the ticket panel) render in the Outlet.
 * On a phone (AI-337) the board shows one column at a time under stage tabs, the chips become one
 * View menu and the other controls fold under Options; moving between stages is the panel's Move.
 */
export function BoardPage() {
  // Typed here, as WorkPage does: params read `from` this route are inferred through the router,
  // which names this component, and come out `any` to the linter.
  const { projectId = "" }: { projectId?: string } = useParams({ strict: false });
  const board = useBoard(projectId);
  const [showArchived, setShowArchived] = useState(false);
  const search: BoardSearch = useSearch({ strict: false });
  const { sort, q } = search;
  const filters = readySearch(search);
  // Parsed again here: the router keeps unknown values in the URL, and they mean all tickets.
  const view = parseWorkView(search.view);
  const navigate = useNavigate({ from: "/p/$projectId" });
  const [grouped, setGrouped] = useState(loadGroupByEpic);
  const [chosenEpic, setChosenEpic] = useState<string | null>(null);
  const isPhone = useIsPhone();
  const dispatchStatus = useBoardDispatchStatus(projectId);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const epics = useMemo(() => boardEpics(board.data ?? []), [board.data]);
  // An epic that left the board (another project's data, or deleted) stops filtering.
  const epicId = epics.some((e) => e.id === chosenEpic) ? chosenEpic : null;
  // Epics are group headers, not cards (AI-403): every lane, count and chip leaves them out.
  const tickets = useMemo(
    () => (board.data ? boardCards(visibleTickets(board.data, showArchived)) : []),
    [board.data, showArchived],
  );
  const allById = useMemo(() => new Map((board.data ?? []).map((t) => [t.id, t])), [board.data]);
  // Counts follow the epic filter and the filter box, so a chip's number is what clicking it shows.
  const size = filters.size;
  const inScope = useMemo(
    () =>
      tickets.filter(
        (t) => inEpic(t, epicId) && matchesText(t, q, allById) && matchesReadyFilters(t, { size }),
      ),
    [tickets, epicId, q, size, allById],
  );
  const counts = useMemo(() => workViewCounts(inScope, allById), [inScope, allById]);
  const needsYou = useMemo(() => needsYouParts(inScope), [inScope]);
  // Folded under Options on a phone, a filter on still shows: its count on the button.
  const optionsOn = [epicId !== null, grouped, showArchived, Boolean(q), Boolean(size)].filter(
    Boolean,
  ).length;
  const pickView = (next: WorkView | null) =>
    void navigate({ search: { sort, ...filters, q, view: next ?? undefined } });
  // Each keystroke replaces the URL rather than adding a history entry.
  const filterBy = (text: string) =>
    void navigate({
      search: { sort, ...filters, view: view ?? undefined, q: text.trim() ? text : undefined },
      replace: true,
    });
  // AI-640: the size filter narrows every lane; it is the same `?size=` the Ready lane used.
  const pickSize = (next: Size | null) =>
    void navigate({ search: (prev: BoardSearch) => ({ ...prev, size: next ?? undefined }) });

  const chips = board.data && !isPhone && (
    <WorkViewChips
      view={view}
      counts={counts}
      needsYou={needsYou}
      total={inScope.length}
      onChange={pickView}
    />
  );

  const phoneControls = (
    <div className="flex items-center gap-2">
      {board.data && (
        <WorkViewMenu
          view={view}
          counts={counts}
          needsYou={needsYou}
          total={inScope.length}
          onChange={pickView}
        />
      )}
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="h-11 min-w-11 gap-1 px-2"
        aria-label={optionsOn ? `Options, ${optionsOn} on` : "Options"}
        aria-expanded={optionsOpen}
        onClick={() => setOptionsOpen((open) => !open)}
      >
        <SlidersHorizontal className="size-4" aria-hidden />
        {optionsOn > 0 && <span className="tabular-nums">{optionsOn}</span>}
      </Button>
    </div>
  );

  const filterRow = (
    <div className={`flex flex-wrap items-center gap-x-4 gap-y-2 ${isPhone ? "w-full" : ""}`}>
      {/* On a phone under Options with the rest, counted on its button while it has text. */}
      {board.data && <BoardFilter value={q ?? ""} onChange={filterBy} className="max-sm:w-full" />}
      {board.data && <SizeFilter value={size ?? null} onChange={pickSize} />}
      <EpicControls
        projectId={projectId}
        epics={epics}
        grouped={grouped}
        onGroupedChange={(on) => {
          setGrouped(on);
          saveGroupByEpic(on);
        }}
        epicId={epicId}
        onEpicChange={setChosenEpic}
      />
      <Switch
        label="Show cancelled and archived"
        checked={showArchived}
        onCheckedChange={setShowArchived}
      />
    </div>
  );

  return (
    <section className="flex flex-col gap-4 max-sm:gap-2">
      {/* The view tabs sit straight after the title on every Board view; this view's filters sit
          on the row below (AI-975). On a phone the bottom bar names the page, so the title gives
          way and View and Options sit beside the tabs, keeping the first ticket near the top
          (AI-337, AI-902); Options opens the filters on the row below. */}
      <PageHeader
        title="Board"
        hideTitleOnPhone
        className="mb-0"
        tabs={<ViewTabs under="board" />}
        actions={isPhone ? phoneControls : dispatchStatus}
        toolbar={
          isPhone ? (
            // The dispatch status stays in sight on a phone, on the row the filters open into.
            (dispatchStatus !== null || optionsOpen) && (
              <>
                {dispatchStatus}
                {optionsOpen && filterRow}
              </>
            )
          ) : (
            <>
              {chips}
              {filterRow}
            </>
          )
        }
      />

      {board.isPending && <BoardSkeleton />}
      {showsError(board) && (
        <QueryError error={board.error} what="the board" onRetry={() => void board.refetch()} />
      )}
      {board.data && (
        <Lanes
          // Per-project view state (Ideas collapse choices, "Show all") starts fresh on a switch.
          key={projectId}
          tickets={tickets}
          showCancelled={showArchived}
          projectId={projectId}
          sortedByScore={sort === "score"}
          filters={filters}
          all={board.data}
          grouped={grouped}
          epicId={epicId}
          view={view}
          query={q}
          phone={isPhone}
        />
      )}
      {board.data && !isPhone && <KeyHints />}
      <Outlet />
    </section>
  );
}

/** The board's URL search, as the router's `validateSearch` returns it. */
type BoardSearch = { sort?: "score"; view?: WorkView; q?: string } & ReadyFilters;

/**
 * The board's size filter (AI-640): Any, S, M or L. Every lane, count and chip shows only
 * tickets of the picked size; a ticket with no size yet is hidden while one is picked.
 */
export function SizeFilter({
  value,
  onChange,
}: {
  value: Size | null;
  onChange: (size: Size | null) => void;
}) {
  return (
    <Segmented
      label="Size"
      value={value}
      className="[&>button]:px-2 sm:[&>button]:h-8"
      options={[
        { value: null, label: "Any size" },
        ...Size.options.map((s) => ({ value: s, label: s })),
      ]}
      onChange={onChange}
    />
  );
}

/** The board's shape while it loads (design.md "Feedback components"): four lanes of cards. */
export function BoardSkeleton() {
  return (
    <div role="status" aria-label="Loading the board" className="flex gap-3">
      {[3, 2, 2, 1].map((cards, lane) => (
        <div
          key={lane}
          data-slot="lane-skeleton"
          className="flex w-64 shrink-0 flex-col gap-1.5 rounded-lg border border-border bg-muted p-2 xl:w-auto xl:flex-1 max-sm:w-full max-sm:[&:not(:first-child)]:hidden"
        >
          <Skeleton className="h-6 w-24 bg-foreground/10" />
          {Array.from({ length: cards }, (_, i) => (
            <Skeleton key={i} className="h-16 rounded-lg bg-raised" />
          ))}
        </div>
      ))}
    </div>
  );
}

/**
 * The keys that work on the board (design.md "Keyboard"): `j`/`k` and Enter from the shortcut
 * layer, Space and the arrows from the drag sensor. Only keys that exist are listed.
 */
export function KeyHints() {
  return (
    <p
      aria-label="Board keys"
      className="flex flex-wrap items-center gap-x-1.5 gap-y-1 border-t border-border pt-2 text-xs text-muted-foreground"
    >
      <Kbd>J</Kbd>
      <Kbd>K</Kbd> card ·<Kbd>↵</Kbd> open ·<Kbd>Space</Kbd> pick up, arrows move,
      <Kbd>Space</Kbd> drop ·<Kbd>Esc</Kbd> cancel
    </p>
  );
}

/** Space picks a card up and drops it; Enter stays free to open the ticket link. */
const KEYBOARD_CODES = { start: ["Space"], cancel: ["Escape"], end: ["Space"] };

/** A read's rows by ticket key; nothing read yet is an empty map. */
function byTicketKey<T extends { ticketKey: string }>(rows: readonly T[] | undefined) {
  return new Map((rows ?? []).map((r) => [r.ticketKey, r]));
}

function Lanes({
  tickets,
  showCancelled,
  projectId,
  sortedByScore,
  filters,
  all,
  grouped,
  epicId,
  view,
  query,
  phone,
}: {
  tickets: BoardTicket[];
  showCancelled: boolean;
  projectId: string;
  sortedByScore: boolean;
  /** The URL's size (every lane, AI-640), risk and confidence (Ready lane, AI-343) filters; they hide cards only. */
  filters: ReadyFilters;
  /** Every ticket the board read returned, archived ones too: epics and their progress. */
  all: readonly BoardTicket[];
  grouped: boolean;
  /** Show only this epic's children; null shows every ticket. */
  epicId: string | null;
  /** Show only the tickets in this work view; null shows every ticket. */
  view: WorkView | null;
  /** The filter box's text (AI-400): only matching tickets show, in every lane. */
  query: string | undefined;
  /** One stage at a time, picked by tabs (AI-337). */
  phone: boolean;
}) {
  const navigate = useNavigate({ from: "/p/$projectId" });
  const rank = useRankTicket(projectId);
  const setUpNext = useSetUpNext(projectId);
  // AI-549: what each in-review card's PR waits on, read apart from the board's own read.
  const prWaits = usePrWaits(projectId);
  // AI-861: what each ticket of an epic waits on and its merge queue place.
  const epicWaits = useEpicWaits(projectId);
  // Group headers show each epic's milestone (AI-311); Ideas group by it (AI-400).
  const milestones = useMilestones(projectId).data;
  const milestoneList = useMemo(() => milestones ?? [], [milestones]);
  // Ideas groups the viewer collapsed or opened (default: parked closed), kept per browser.
  const [ideaChoices, setIdeaChoices] = useState(() => loadIdeaCollapse(projectId));
  const [shownInFull, setShownInFull] = useState<ReadonlySet<string>>(new Set());
  /** Collapses an open group, opens a collapsed one. */
  const toggleIdeaGroup = (key: string, open: boolean) => {
    const next = { ...ideaChoices, [key]: open };
    setIdeaChoices(next);
    saveIdeaCollapse(projectId, next);
  };
  // A drop shows at once: the card's new stage and rank until the API answers.
  const [pending, setPending] = useState<
    Record<string, { stage: Stage; rank: string; upNextRank: string | null }>
  >({});
  // One error per card, so a quick second drop can't hide the first one's failure.
  const [errors, setErrors] = useState<Record<string, Error>>({});
  const [expanded, setExpanded] = useState<ShownStage[]>([]);
  const [overLane, setOverLane] = useState<ShownStage | null>(null);
  // The card being dragged, drawn under the pointer (AI-396).
  const [activeId, setActiveId] = useState<string | null>(null);
  const stages = boardColumns(showCancelled);
  // Picked once, when the board first loads, from the tickets the filters show; a tab click
  // changes it after that.
  const [phoneStage, setPhoneStage] = useState<ShownStage>(() => {
    const byId = new Map(all.map((a) => [a.id, a]));
    return openingStage(stages, tickets, columnOf, (t) => {
      const views = workViews(t, byId);
      return views.includes("needs-me") && inEpic(t, epicId) && (!view || views.includes(view));
    });
  });
  // Cancelled can be hidden again while picked.
  const phoneColumn = stages.includes(phoneStage) ? phoneStage : "working";
  const suppressDropClick = useDropClickSuppression();
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 8 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 250, tolerance: 5 } }),
    useSensor(KeyboardSensor, { keyboardCodes: KEYBOARD_CODES }),
  );

  const shown = useMemo(
    () => tickets.map((t) => (pending[t.id] ? { ...t, ...pending[t.id] } : t)),
    [tickets, pending],
  );
  const lanes = groupByStage(shown);
  const byId = useMemo(() => new Map(shown.map((t) => [t.id, t])), [shown]);
  const allById = useMemo(() => new Map(all.map((t) => [t.id, t])), [all]);
  // A filter hides cards only: drops still plan against whole lanes, as with the epic filter.
  const inView = (t: BoardTicket) =>
    (!view || workViews(t, allById).includes(view)) &&
    matchesText(t, query, allById) &&
    matchesReadyFilters(t, { size: filters.size });
  // AI-999: the Ideas the filters show can be picked and moved to Up next together.
  const selection = useIdeaSelection(
    projectId,
    splitBacklog(lanes.backlog)
      .ideas.filter((t) => inEpic(t, epicId) && inView(t))
      .map((t) => t.id),
  );
  // Collapsed Ideas groups would hide matches, so any narrowing filter (a work view too, AI-986)
  // opens them all.
  const filtering = Boolean(query?.trim()) || Boolean(filters.size) || Boolean(view);
  const next = nextUp(
    lanes.ready.filter((t) => t.summary.worker === "agent"),
    byId,
  );
  // A view only: `lanes.ready` stays the queue, for drops, card numbers and the Next marker.
  const readyShown = sortedByScore ? sortByStartScore(lanes.ready) : lanes.ready;
  // Up next and Ideas leave out tickets refine runs on now: those show in Working (AI-910).
  const backlog = splitBacklog(lanes.backlog.filter((t) => columnOf(t) !== "working"));
  const working = workingCards(lanes, readyShown);
  const now = Date.now();
  // Ungrouped is one group with no header.
  const groupCards = (cards: BoardTicket[]): EpicGroup<BoardTicket>[] =>
    grouped ? groupByEpic(cards, allById) : [{ epic: null, cards }];

  /** The column a drop target sits in: a column's own id, or a card's column. */
  function laneOf(id: string | number | undefined): ShownStage | null {
    if (id === IDEAS_ZONE) return "ideas";
    if (id === UP_NEXT_ZONE) return "up_next";
    const column = stages.find((c) => c === id);
    if (column) return column;
    const card = byId.get(String(id));
    return card ? columnOf(card) : null;
  }

  async function onDragEnd({ active, over }: DragEndEvent) {
    setOverLane(null);
    setActiveId(null);
    const ticket = byId.get(String(active.id));
    if (!ticket || !over) return;
    const overCard = byId.get(String(over.id));
    if (
      overCard &&
      dropIsRefused(ticket, overCard, { grouped, sortedByScore, all, allById, milestoneList })
    )
      return;
    const overId = String(over.id);
    const upNextPlan = planUpNextDrop(lanes.backlog, ticket, overId);
    // Ideas keep their own order: Up-next cards never count as neighbours.
    const ideas = splitBacklog(lanes.backlog).ideas;
    const ideaLanes = { ...lanes, backlog: ideas };
    const zoneTarget = overId === IDEAS_ZONE ? ideas[0]?.id : undefined;
    const lanePlan = zoneTarget
      ? planDrop(ideaLanes, ticket, zoneTarget)
      : isBacklogZone(overId)
        ? { to: "backlog" as const, rank: null }
        : planDrop(ideaLanes, ticket, overId);
    if (!lanePlan && !upNextPlan) return;
    // Up next has its own order; the lane rank is left alone by a drop there.
    const plan = upNextPlan ? { to: "backlog" as const, rank: null } : lanePlan!;
    // AI-910: a drag never changes the stored stage. Ideas to Up next (and back) is Andy's one
    // move; the rest is reordering within a column. Other moves are Force move on the ticket.
    if (plan.to !== ticket.stage) return;
    if (!plan.rank && !upNextPlan) return;

    const id = ticket.id;
    setErrors(({ [id]: _, ...rest }) => rest);
    setPending((p) => ({
      ...p,
      [id]: {
        stage: plan.to,
        rank: plan.rank ?? ticket.rank,
        upNextRank: pendingUpNextRank(ticket, plan.to, upNextPlan),
      },
    }));
    // mutateAsync, not mutate's per-call callbacks: those only fire for the latest call. Each
    // write refetches the board before it resolves (awaitRefetch, AI-898), so dropping the pending entry shows the
    // API's state: the new place, or the old one after a refusal.
    try {
      if (plan.rank) await rank.mutateAsync({ ticketId: id, rank: plan.rank });
      if (upNextPlan) await setUpNext.mutateAsync({ ticketId: id, ...upNextPlan });
    } catch (error) {
      setErrors((e) => ({ ...e, [id]: error as Error }));
    } finally {
      setPending(({ [id]: _, ...rest }) => rest);
    }
  }

  const waitByKey = new Map((prWaits.data?.waits ?? []).map((w) => [w.ticketKey, w]));
  const epicWaitByKey = byTicketKey(epicWaits.data?.waits);
  /** What a card shows, the same on the board and in its dragged copy. */
  const cardFacts = (t: BoardTicket) => ({
    ticket: t,
    blockers: openBlockers(t, byId),
    position: t.stage === "ready" ? lanes.ready.indexOf(t) + 1 : null,
    next: t.id === next?.id,
    now,
    prWait: t.stage === "ready_for_review" ? (waitByKey.get(t.key) ?? null) : null,
    epicWait: epicWaitByKey.get(t.key),
  });
  const dragged = activeId ? byId.get(activeId) : undefined;

  /** Whether the epic filter, work view and (for Ready cards) Ready filters keep a card. */
  const shows = (t: BoardTicket) =>
    inEpic(t, epicId) && inView(t) && (t.stage !== "ready" || matchesReadyFilters(t, filters));

  /** What sits above a column's cards: quick add, the empty Up next hint, Working's Ready controls. */
  const laneTop = (stage: ShownStage, total: number) =>
    stage === "ideas" ? (
      <>
        <QuickAdd projectId={projectId} />
        {selection.zoneAction && <div className="flex justify-end">{selection.zoneAction}</div>}
      </>
    ) : stage === "up_next" && total === 0 ? (
      <span className="px-1 text-xs text-muted-foreground max-sm:hidden">
        Drag a ticket here to start refine.
      </span>
    ) : stage === "working" ? (
      <div className="flex flex-wrap items-center gap-2">
        <ReadySortToggle
          sorted={sortedByScore}
          onToggle={() =>
            void navigate({
              search: {
                ...filters,
                q: query,
                view: view ?? undefined,
                sort: sortedByScore ? undefined : "score",
              },
            })
          }
        />
        {/* The same filters as MCP list_ready (AI-343: the Ready page's, moved here). */}
        <ReadyFilterMenu
          filters={filters}
          onChange={(next) =>
            void navigate({
              search: {
                sort: sortedByScore ? "score" : undefined,
                view: view ?? undefined,
                q: query,
                ...next,
              },
            })
          }
        />
      </div>
    ) : undefined;

  const lanesByStage = stages.map((stage) => {
    const collapsible = !phone && COLLAPSED_STAGES.includes(stage);
    const collapsed = collapsible && !expanded.includes(stage);
    const toggle = () =>
      setExpanded((e) => (e.includes(stage) ? e.filter((s) => s !== stage) : [...e, stage]));
    const card = (t: BoardTicket) => (
      <BoardCard
        key={t.id}
        {...cardFacts(t)}
        projectId={projectId}
        error={errors[t.id] ?? null}
        select={selection.selectFor(t.id)}
      />
    );
    const keep = (cards: readonly BoardTicket[]) => cards.filter(shows);
    const isIdeas = stage === "ideas";
    const cardsOf: Record<ShownStage, readonly BoardTicket[]> = {
      ideas: [],
      up_next: backlog.upNext,
      working,
      done: lanes.done,
      cancelled: lanes.cancelled,
    };
    const groups = groupCards(keep(cardsOf[stage]));
    const ideas = isIdeas ? keep(backlog.ideas) : [];
    const ideaList = isIdeas
      ? ideaRows(groupIdeas(ideas, all, milestoneList), {
          isCollapsed: (key, byDefault) => ideaChoices[key] ?? byDefault,
          shownInFull,
          filtering,
        })
      : [];
    // `ids` follows the order shown, so dnd-kit sorts what you see; cards in collapsed Ideas
    // groups aren't shown, so they aren't sortable (a drop on Ideas still lands there).
    const ordered = isIdeas
      ? ideaList.flatMap((r) => (r.kind === "card" ? [r.card] : []))
      : groups.flatMap((g) => g.cards);
    if (isIdeas) selection.setShownOrder(ordered.map((t) => t.id));
    const total = isIdeas ? ideas.length : groups.reduce((n, g) => n + g.cards.length, 0);
    const list = groups.map(({ epic, cards }) => (
      <Fragment key={epic?.id ?? "none"}>
        {grouped && (
          <EpicGroupHeader
            projectId={projectId}
            epic={epic}
            parent={epic ? epicOf(epic, allById) : null}
            progress={epic ? epicProgress(epic.id, all) : null}
            sizes={epic ? epicOpenSizes(epic.id, all) : null}
            milestone={epic ? milestones?.find((m) => m.id === milestoneOf(epic, all)) : null}
          />
        )}
        {cards.map(card)}
      </Fragment>
    ));
    const ideaGroups = ideaList.map((row) => {
      if (row.kind === "card") return card(row.card);
      if (row.kind === "more")
        return (
          <ShowAllIdeas
            key={`more:${row.key}`}
            total={row.total}
            onClick={() => setShownInFull((s) => new Set(s).add(row.key))}
          />
        );
      const toggle = filtering ? undefined : () => toggleIdeaGroup(row.group.key, row.open);
      return row.kind === "milestone" ? (
        <IdeaGroupHeader
          key={`m:${row.group.key}`}
          level="milestone"
          projectId={projectId}
          groupKey={row.group.key}
          milestone={row.group.milestone}
          count={row.group.count}
          open={row.open}
          onToggle={toggle}
        />
      ) : (
        <IdeaGroupHeader
          key={`e:${row.group.key}`}
          level="epic"
          projectId={projectId}
          groupKey={row.group.key}
          epic={row.group.epic}
          parent={row.group.epic ? epicOf(row.group.epic, allById) : null}
          progress={row.group.epic ? epicProgress(row.group.epic.id, all) : null}
          count={row.group.cards.length}
          open={row.open}
          onToggle={toggle}
        />
      );
    });
    const lane = (
      <Lane
        key={stage}
        column={stage}
        id={COLUMN_DROP_IDS[stage]}
        ids={ordered.map((t) => t.id)}
        count={total}
        collapsed={collapsed}
        onToggle={collapsible ? toggle : undefined}
        highlight={overLane === stage}
        fill={phone}
        top={laneTop(stage, total)}
      >
        {!collapsed && (isIdeas ? ideaGroups : list)}
      </Lane>
    );
    return { stage, count: total, lane };
  });

  return (
    <DndContext
      sensors={sensors}
      onDragStart={({ active, activatorEvent }: DragStartEvent) => {
        setActiveId(String(active.id));
        // A keyboard drag ends with Space, which never clicks the link.
        if (!(activatorEvent instanceof KeyboardEvent)) suppressDropClick();
      }}
      onDragOver={({ over }: DragOverEvent) => setOverLane(laneOf(over?.id))}
      onDragCancel={() => {
        setOverLane(null);
        setActiveId(null);
      }}
      onDragEnd={(e) => void onDragEnd(e)}
    >
      {phone && (
        <Segmented
          label="Stages"
          value={phoneColumn}
          className="relative flex-nowrap overflow-x-auto [scrollbar-width:none]"
          options={lanesByStage.map(({ stage, count }) => ({
            value: stage,
            label: (
              <>
                {SHOWN_STAGE_LABELS[stage]} <span className="tabular-nums">{count}</span>
              </>
            ),
          }))}
          onChange={setPhoneStage}
        />
      )}
      {/* relative: keeps the lanes' sr-only text inside this scroller (AI-325) */}
      <div className="relative flex items-stretch gap-3 overflow-x-auto pb-2">
        {lanesByStage.filter(({ stage }) => !phone || stage === phoneColumn).map((l) => l.lane)}
      </div>
      <DragPreview>{dragged ? <BoardCardPreview {...cardFacts(dragged)} /> : null}</DragPreview>
      {selection.bar}
    </DndContext>
  );
}

/** The Up next place a dropped card shows until the API answers ("9999999999": the end). */
function pendingUpNextRank(
  ticket: BoardTicket,
  to: Stage,
  plan: { upNext: boolean; rank: string | null } | null,
): string | null {
  if (plan) return plan.upNext ? (plan.rank ?? "9999999999") : null;
  return to === "backlog" ? ticket.upNextRank : null;
}

/**
 * Drops that change nothing (AI-86, AI-400): grouped, a card dropped on a card under another
 * epic's header in the same column; in Ideas, on a card in another milestone or epic group; and
 * sorted by score, on a Ready card, whose place isn't its queue place. Moving between epics isn't
 * a drag.
 */
function dropIsRefused(
  ticket: BoardTicket,
  overCard: BoardTicket,
  ctx: {
    grouped: boolean;
    sortedByScore: boolean;
    all: readonly BoardTicket[];
    allById: Parameters<typeof sameGroup>[2];
    milestoneList: Parameters<typeof ideaGroupKey>[2];
  },
): boolean {
  const sameColumn = columnOf(overCard) === columnOf(ticket);
  if (ctx.grouped && sameColumn && !sameGroup(ticket, overCard, ctx.allById)) return true;
  const bothIdeas = columnOf(ticket) === "ideas" && columnOf(overCard) === "ideas";
  if (
    bothIdeas &&
    ideaGroupKey(ticket, ctx.all, ctx.milestoneList) !==
      ideaGroupKey(overCard, ctx.all, ctx.milestoneList)
  )
    return true;
  return ctx.sortedByScore && overCard.stage === "ready";
}

/** Each column's drop target: Ideas and Up next keep their Backlog zones (ADR-0075). */
const COLUMN_DROP_IDS: Record<ShownStage, string> = {
  ideas: IDEAS_ZONE,
  up_next: UP_NEXT_ZONE,
  working: "working",
  done: "done",
  cancelled: "cancelled",
};

/** The column a card shows in (AI-910): a Backlog ticket refine runs on now is Working. */
function columnOf(t: BoardTicket): ShownStage {
  return shownStage({
    stage: t.stage,
    upNextRank: t.upNextRank,
    refining: t.stage === "backlog" && isRefining(t.summary.run),
  });
}

/**
 * Working's cards (AI-910): furthest along first (post-deploy check, review, building, Ready,
 * refining), each sub-step in its own order; Ready keeps the queue's order (or the score sort).
 */
function workingCards(
  lanes: Record<Stage, BoardTicket[]>,
  ready: readonly BoardTicket[],
): BoardTicket[] {
  const refining = lanes.backlog.filter((t) => columnOf(t) === "working");
  const bySubStep = {
    refining,
    ready,
    building: lanes.in_progress,
    in_review: lanes.ready_for_review,
    post_deploy_check: lanes.verifying,
  };
  return furthestAlongFirst(bySubStep);
}

/** Type a title, press Enter: the ticket lands in Ideas; nothing runs until it moves to Up next. */
function QuickAdd({ projectId }: { projectId: string }) {
  const add = useQuickAdd(projectId);
  const [title, setTitle] = useState("");

  function submit(e: FormEvent) {
    e.preventDefault();
    const t = title.trim();
    if (!t || add.isPending) return;
    add.mutate(t, { onSuccess: () => setTitle("") });
  }

  return (
    <form onSubmit={submit} className="space-y-1">
      <Input
        aria-label="Add a ticket"
        placeholder="Add a ticket"
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        disabled={add.isPending}
        className="h-11 text-base sm:h-8 sm:text-sm"
      />
      {add.error && <QueryError error={add.error} />}
    </form>
  );
}

/**
 * A mouse or touch drag ends with a click on the card's link (AI-25). dnd-kit stops that click's
 * propagation at the document, so a React onClick never sees it and the browser follows the
 * href. A capture listener on window runs before dnd-kit's and cancels the click's default;
 * TanStack's Link skips navigation for a default-prevented click too. The flag lasts until that
 * click or the next pointer press, not a timer. Returns the function that arms it.
 */
function useDropClickSuppression() {
  const armed = useRef(false);
  useEffect(() => {
    function onClick(e: globalThis.MouseEvent) {
      if (!armed.current) return;
      armed.current = false;
      // detail 0 is Enter on the link (a touch drop leaves no click behind): let it open.
      if (e.detail > 0) e.preventDefault();
    }
    function disarm() {
      armed.current = false;
    }
    window.addEventListener("click", onClick, true);
    window.addEventListener("pointerdown", disarm, true);
    return () => {
      window.removeEventListener("click", onClick, true);
      window.removeEventListener("pointerdown", disarm, true);
    };
  }, []);
  return () => (armed.current = true);
}
