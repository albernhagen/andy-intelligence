import { useState, type ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { useDroppable } from "@dnd-kit/core";
import { SortableContext, verticalListSortingStrategy } from "@dnd-kit/sortable";
import {
  ArrowDownUp,
  ChevronDown,
  ChevronRight,
  ChevronsLeftRight,
  ChevronsRightLeft,
  ListFilter,
} from "lucide-react";
import { Confidence, Risk, type Milestone, type ReadyFilters, type Stage } from "@andy/contracts";
import { Segmented } from "@/components/ui/segmented";
import {
  MilestoneChip,
  MilestoneChipLink,
  MilestonePageLink,
} from "@/components/MilestoneControls";
import { STAGE_LABELS, STAGE_TONES } from "@/lib/tickets";
import { progressText } from "@/lib/format";
import type { OpenSizes } from "@/lib/board-groups";
import { Progress } from "@/components/roadmap/RoadmapParts";

/**
 * A labelled part of a lane (Backlog's Up next and Ideas); a drop on it lands in that part. `hint`
 * shows under the label while the part is empty, e.g. what a drop there does.
 */
export function LaneZone({
  id,
  label,
  count,
  hint,
  action,
}: {
  id: string;
  label: string;
  count: number;
  hint?: string;
  /** A small control at the right of the label, e.g. Ideas' Select (AI-999). */
  action?: ReactNode;
}) {
  const { setNodeRef, isOver } = useDroppable({ id });
  return (
    <li
      ref={setNodeRef}
      data-zone={id}
      className={`flex flex-col rounded-md px-1 py-0.5 ${isOver ? "bg-selected" : ""}`}
    >
      <span className="flex h-6 items-center gap-1 text-xs font-medium text-muted-foreground">
        <span>{label}</span>
        <span aria-hidden>·</span>
        <span className="tabular-nums">{count}</span>
        {action && <span className="ml-auto">{action}</span>}
      </span>
      {hint && count === 0 && (
        <span className="pb-1 text-xs text-muted-foreground max-sm:hidden">{hint}</span>
      )}
    </li>
  );
}

type EpicRef = { key: string; title: string };
type Done = { done: number; total: number };

/**
 * An epic's key and title as a link to its panel (AI-403): epics have no card on the board, so
 * their group headers are how the board opens one. `parent` is the epic it sits under, if any.
 */
function EpicLink({
  projectId,
  epic,
  parent = null,
}: {
  projectId: string;
  epic: EpicRef;
  parent?: { key: string } | null;
}) {
  return (
    <Link
      to="/p/$projectId/t/$ticketRef"
      params={{ projectId, ticketRef: epic.key }}
      aria-label={`Open epic ${epic.key}: ${epic.title}`}
      className="flex min-w-0 flex-1 items-baseline gap-1 rounded-sm hover:text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring max-sm:min-h-11"
    >
      {parent && <span className="shrink-0">{parent.key} ›</span>}
      <span className="shrink-0 font-mono text-primary">{epic.key}</span>
      {/* AI-641: the whole title, two lines at most, in the text colour: it is what to read. */}
      <span className="line-clamp-2 min-w-0 font-medium text-foreground" title={epic.title}>
        {epic.title}
      </span>
    </Link>
  );
}

/** "2 of 5 done": an epic's Done tickets of those not Cancelled. */
function EpicDone({ progress }: { progress: Done }) {
  return (
    <span className="shrink-0 tabular-nums">{progressText(progress.done, progress.total)}</span>
  );
}

/** "2 M · 1 L left": the sizes of an epic's open tickets, largest first; null when none are open. */
export function openSizesText(sizes: OpenSizes): string | null {
  const parts = (["L", "M", "S"] as const)
    .filter((s) => sizes[s] > 0)
    .map((s) => `${sizes[s]} ${s}`);
  if (sizes.unsized > 0) parts.push(`${sizes.unsized} unsized`);
  return parts.length === 0 ? null : `${parts.join(" · ")} left`;
}

/**
 * A group header inside a lane when the board is grouped by epic (AI-86): the epic's key and
 * full title (two lines at most) as a link to its panel (AI-403), a bar with how many of its
 * tickets are done and the sizes still open (AI-641), its milestone and status when it has one
 * (AI-311), or "No epic". A child epic names its parent epic first. Set apart from the cards
 * (accent rule, tinted block) so a lane reads as epic, then its tickets. Not a drop target:
 * rank stays per lane.
 */
export function EpicGroupHeader({
  projectId,
  epic,
  parent = null,
  progress,
  sizes = null,
  milestone = null,
}: {
  projectId: string;
  epic: EpicRef | null;
  /** The epic this one sits under, when it is a child epic. */
  parent?: { key: string } | null;
  progress: Done | null;
  /** The sizes of the epic's open tickets (AI-641). */
  sizes?: OpenSizes | null;
  /**
   * The epic's milestone (its top-level epic's, ADR-0131), shown with its status (AI-311); the
   * chip opens the milestone's page (AI-405).
   */
  milestone?: Pick<Milestone, "id" | "name" | "status"> | null;
}) {
  if (!epic) {
    return (
      <li
        data-epic="none"
        className="mt-2 rounded-md border-l-4 border-border bg-muted/60 px-2 py-1.5 text-sm font-semibold text-muted-foreground first:mt-0"
      >
        No epic
      </li>
    );
  }
  const left = sizes && openSizesText(sizes);
  return (
    <li
      data-epic={epic.key}
      className="mt-2 flex flex-col gap-1 rounded-md border-l-4 border-primary/60 bg-muted/60 px-2 py-1.5 first:mt-0"
    >
      <Link
        to="/p/$projectId/t/$ticketRef"
        params={{ projectId, ticketRef: epic.key }}
        aria-label={`Open epic ${epic.key}: ${epic.title}`}
        className="group flex min-w-0 flex-col gap-0.5 rounded-sm focus-visible:outline-2 focus-visible:outline-ring max-sm:min-h-11"
      >
        <span className="flex items-center gap-1 text-xs text-muted-foreground">
          {parent && <span className="shrink-0">{parent.key} ›</span>}
          <span className="shrink-0 font-mono font-medium text-primary group-hover:underline">
            {epic.key}
          </span>
        </span>
        <span
          data-epic-title
          className="line-clamp-2 text-sm leading-snug font-semibold text-foreground group-hover:underline"
          title={epic.title}
        >
          {epic.title}
        </span>
      </Link>
      {(progress ?? left) && (
        <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
          {progress && <Progress done={progress.done} total={progress.total} />}
          {left && (
            <span data-epic-sizes className="tabular-nums">
              {left}
            </span>
          )}
        </span>
      )}
      {milestone && (
        <span className="flex">
          <MilestoneChipLink projectId={projectId} milestone={milestone} />
        </span>
      )}
    </li>
  );
}

/**
 * A collapsible group header on Ideas (AI-400): a milestone (its name and status, or "No
 * milestone") or, indented under it, an epic (key and title as a link to its panel, and its
 * progress, AI-403; or "No epic"), with the group's idea count. An epic's chevron collapses it;
 * a milestone's whole row does. Not a drop target: a drop near it lands on Ideas, as before.
 * While the filter box has text every group is open and the header has no toggle (`onToggle`
 * absent).
 */
export function IdeaGroupHeader({
  level,
  groupKey,
  projectId,
  milestone = null,
  epic = null,
  parent = null,
  progress = null,
  count,
  open,
  onToggle,
}: {
  level: "milestone" | "epic";
  groupKey: string;
  projectId: string;
  milestone?: Pick<Milestone, "id" | "name" | "status"> | null;
  epic?: EpicRef | null;
  parent?: { key: string } | null;
  progress?: Done | null;
  count: number;
  open: boolean;
  onToggle?: () => void;
}) {
  const Chevron = open ? ChevronDown : ChevronRight;
  const chevron = onToggle && <Chevron className="size-3.5 shrink-0" aria-hidden />;
  const countShown = <span className="shrink-0 tabular-nums">{count}</span>;
  const row = "flex w-full min-h-6 items-center gap-1 rounded-md px-1 py-0.5 text-left text-xs";
  const hover =
    "hover:bg-foreground/5 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring";
  let content: ReactNode;
  if (level === "epic" && epic) {
    // The title is the panel link, so only the chevron toggles.
    content = (
      <div className={`${row} items-start`}>
        {onToggle && (
          <button
            type="button"
            aria-expanded={open}
            aria-label={`${open ? "Collapse" : "Expand"} ${epic.key} ideas`}
            onClick={onToggle}
            className={`-m-0.5 inline-flex items-center justify-center rounded-sm p-0.5 ${hover} max-sm:size-11`}
          >
            {chevron}
          </button>
        )}
        {/* AI-641: the title gets the row's width; progress and count sit under it. */}
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <EpicLink projectId={projectId} epic={epic} parent={parent} />
          <span className="flex items-center gap-1 text-muted-foreground">
            {progress && <EpicDone progress={progress} />}
            {progress && <span aria-hidden>·</span>}
            {countShown}
          </span>
        </div>
      </div>
    );
  } else {
    const label =
      level === "milestone" ? (
        milestone ? (
          <MilestoneChip milestone={milestone} className="max-w-full" />
        ) : (
          <span className="font-medium">No milestone</span>
        )
      ) : (
        <span className="font-medium">No epic</span>
      );
    const body = (
      <>
        {chevron}
        <span className="flex min-w-0 flex-1 items-center gap-1">{label}</span>
        {countShown}
      </>
    );
    const toggleOrRow = onToggle ? (
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        className={`${row} ${hover} max-sm:min-h-11`}
      >
        {body}
      </button>
    ) : (
      <div className={row}>{body}</div>
    );
    // A milestone's page (AI-405) sits beside the toggle, not inside it.
    content =
      level === "milestone" && milestone ? (
        <div className="flex items-center gap-1">
          <div className="min-w-0 flex-1">{toggleOrRow}</div>
          <MilestonePageLink projectId={projectId} milestone={milestone} className="sm:size-6" />
        </div>
      ) : (
        toggleOrRow
      );
  }
  return (
    <li
      data-idea-group={groupKey}
      data-level={level}
      data-label={level === "milestone" ? (milestone?.name ?? "none") : (epic?.key ?? "none")}
      className={`text-muted-foreground ${level === "epic" ? "pl-3" : ""}`}
    >
      {content}
    </li>
  );
}

/** "Show all N" under an open Ideas group that holds more than it shows (AI-400). */
export function ShowAllIdeas({ total, onClick }: { total: number; onClick: () => void }) {
  return (
    <li className="pl-3">
      <button
        type="button"
        onClick={onClick}
        className="rounded-md px-1 text-xs text-muted-foreground hover:bg-foreground/5 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring max-sm:min-h-11 sm:h-6"
      >
        Show all {total}
      </button>
    </li>
  );
}

/** Ready's view switch: queue order, or easiest first by score. The URL holds it (`?sort=score`). */
export function ReadySortToggle({ sorted, onToggle }: { sorted: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      aria-pressed={sorted}
      onClick={onToggle}
      className="inline-flex h-11 items-center gap-1 rounded-md px-1 text-left text-xs text-muted-foreground hover:bg-foreground/5 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring sm:h-6"
    >
      <ArrowDownUp className="size-3" aria-hidden />
      {sorted ? "Sorted by score · show queue order" : "Sort by score"}
    </button>
  );
}

const READY_FILTERS = [
  { key: "risk", label: "Risk", options: Risk.options },
  { key: "confidence", label: "Confidence", options: Confidence.options },
] as const;

/**
 * The Ready lane's filters (AI-343, moved from the Ready page): risk and confidence, as MCP
 * `list_ready`. Size filters the whole board (AI-640: `SizeFilter`), so it isn't repeated
 * here. They hide cards only; a ticket without the score a filter asks for is hidden. A small button opens them; it says how many are on.
 */
export function ReadyFilterMenu({
  filters,
  onChange,
}: {
  filters: ReadyFilters;
  onChange: (next: ReadyFilters) => void;
}) {
  const on = READY_FILTERS.filter((f) => filters[f.key]).length;
  const [open, setOpen] = useState(on > 0);
  // A fragment: the button sits beside "Sort by score"; the open filters wrap onto their own line.
  return (
    <>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="inline-flex h-11 items-center gap-1 rounded-md px-1 text-left text-xs text-muted-foreground hover:bg-foreground/5 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring sm:h-6"
      >
        <ListFilter className="size-3" aria-hidden />
        {on ? `Filter · ${on}` : "Filter"}
      </button>
      {open && (
        <div
          role="group"
          aria-label="Ready filters"
          className="flex w-full flex-col gap-1 rounded-md border border-border bg-raised p-2"
        >
          {/* Every option shows (fewer than six): a toggle per filter, Any first (design.md). */}
          {READY_FILTERS.map((f) => (
            <div key={f.key} className="flex flex-col gap-0.5">
              <span className="text-xs text-muted-foreground">{f.label}</span>
              <Segmented
                label={f.label}
                value={filters[f.key] ?? null}
                className="[&>button]:h-11 [&>button]:px-2 [&>button]:text-xs sm:[&>button]:h-6"
                options={[
                  { value: null, label: "Any" },
                  ...f.options.map((o) => ({ value: o, label: o })),
                ]}
                onChange={(value) => onChange({ ...filters, [f.key]: value ?? undefined })}
              />
            </div>
          ))}
          {on > 0 && (
            <button
              type="button"
              onClick={() => onChange({ ...filters, risk: undefined, confidence: undefined })}
              className="self-start rounded-md px-1 text-xs text-muted-foreground hover:bg-foreground/5 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring max-sm:min-h-11"
            >
              Clear
            </button>
          )}
        </div>
      )}
    </>
  );
}

/**
 * One swim lane per stage: a header with the count, then the cards in rank order (the order is
 * the priority, ADR-0058). A collapsed lane is a narrow strip with its count; it still takes
 * drops. `onToggle` makes the header (or the strip) expand or collapse it. `fill` is the phone
 * board's one lane (AI-337): full width, no header, since the stage tabs above name it.
 */
export function Lane({
  stage,
  ids,
  collapsed,
  onToggle,
  highlight,
  top,
  fill = false,
  count = ids.length,
  children,
}: {
  stage: Stage;
  ids: string[];
  collapsed: boolean;
  onToggle?: () => void;
  highlight: boolean;
  /** Above the cards, e.g. Backlog's quick add. */
  top?: ReactNode;
  fill?: boolean;
  /** The lane's ticket count; more than `ids` when Ideas groups are collapsed (AI-400). */
  count?: number;
  children: ReactNode;
}) {
  const { setNodeRef } = useDroppable({ id: stage });
  const label = STAGE_LABELS[stage];
  const tone = STAGE_TONES[stage];
  // Lanes tinted in their stage's colour under raised cards (AI-936, design-details.md); the lane
  // under a dragged card takes the selected state, edge and fill (AI-396).
  const surface = `border ${highlight ? "border-selected-edge bg-selected" : tone.lane}`;
  const dot = <span aria-hidden className={`size-2 shrink-0 rounded-full ${tone.dot}`} />;

  if (collapsed) {
    return (
      <section
        ref={setNodeRef}
        aria-label={label}
        data-stage={stage}
        data-drop-over={highlight || undefined}
        className={`w-10 shrink-0 rounded-lg ${surface}`}
      >
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={false}
          aria-label={`Show ${label}, ${count}`}
          className="flex h-full w-full flex-col items-center gap-2 rounded-lg py-3 text-sm hover:bg-foreground/5 focus-visible:outline-2 focus-visible:outline-ring"
        >
          <span className="text-xs text-muted-foreground tabular-nums">{count}</span>
          {dot}
          <span className={`font-medium [writing-mode:vertical-rl] ${tone.text}`}>{label}</span>
          <ChevronsLeftRight className="size-3.5 text-muted-foreground" aria-hidden />
        </button>
      </section>
    );
  }

  return (
    <section
      ref={setNodeRef}
      aria-label={label}
      data-stage={stage}
      data-drop-over={highlight || undefined}
      className={`flex shrink-0 flex-col gap-1.5 rounded-lg p-2 ${fill ? "w-full" : "w-64 xl:w-auto xl:min-w-44 xl:flex-1 xl:shrink"} ${surface}`}
    >
      <h3
        className={`${fill ? "sr-only" : "flex"} h-6 items-center gap-1.5 px-1 text-sm font-medium ${tone.text}`}
      >
        {dot}
        {label} <span className="text-xs text-muted-foreground tabular-nums">{count}</span>
        {onToggle && (
          <button
            type="button"
            onClick={onToggle}
            aria-expanded
            aria-label={`Collapse ${label}`}
            className="ml-auto rounded-md p-1 text-muted-foreground hover:bg-foreground/5 focus-visible:outline-2 focus-visible:outline-ring"
          >
            <ChevronsRightLeft className="size-3.5" aria-hidden />
          </button>
        )}
      </h3>
      {top}
      <SortableContext id={stage} items={ids} strategy={verticalListSortingStrategy}>
        <ol className="flex min-h-8 flex-col gap-1.5">{children}</ol>
      </SortableContext>
    </section>
  );
}
