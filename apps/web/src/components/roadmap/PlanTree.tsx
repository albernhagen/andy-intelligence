import { createContext, useContext, useState } from "react";
import { InlineMarkdown } from "@/components/Markdown";
import { MilestoneStatus } from "@andy/contracts";
import { ChevronDown, ChevronRight } from "lucide-react";
import { MILESTONE_STATUS } from "@/components/MilestoneControls";
import { EpicSummary } from "@/components/roadmap/RoadmapParts";
import { QueryError } from "@/components/Status";
import { TicketKey } from "@/components/TicketKey";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useSetMilestoneStatus } from "@/lib/queries";
import type { ChildEpic, Epic, Milestone } from "@/lib/roadmap";
import { cn } from "@/lib/utils";

/**
 * The roadmap's Plan tree (AI-621, AI-547): under a milestone row, its epics, each expanding to
 * its own tickets; every row says its current workflow step (AI-620's read) and every key links.
 */

type TreeEpic = Epic | ChildEpic;

/** The roadmap read's cap on an epic's own tickets (`MAX_ROADMAP_EPIC_TICKETS`, AI-620). */
const MAX_TREE_TICKETS = 50;

/**
 * The decision pane's selection (AI-622): the selected epic's key and how to select one. Absent
 * (All projects), epic steps are plain chips.
 */
export const TreeSelection = createContext<{
  selected: string | null;
  selectedMilestone: string | null;
  selectEpic: (key: string) => void;
  selectMilestone: (id: string) => void;
} | null>(null);
type Step = { label: string; actor: "andy" | "system" | "nobody" };

/** An epic's current step from its strip; null when the strip wasn't read. */
function epicStep(e: TreeEpic): Step | null {
  const w = e.workflow;
  if (!w) return null;
  return { label: w.steps.find((s) => s.key === w.current)?.label ?? w.current, actor: w.actor };
}

/** A step chip: the step's name, marked when it is Andy's move. */
function StepChip({ step, headline }: { step: Step; headline?: string | undefined }) {
  return (
    <Badge
      data-tree-step={step.label}
      data-tree-actor={step.actor}
      variant={
        step.actor === "andy" ? "attention" : step.actor === "system" ? "running" : "default"
      }
      title={headline}
      className="whitespace-nowrap"
    >
      {step.label}
      {step.actor === "andy" && " · your move"}
    </Badge>
  );
}

/** A milestone's (or No milestone's) epics as tree rows, child epics nested under theirs. */
export function EpicTree({ epics, projectId }: { epics: Epic[]; projectId: string }) {
  return (
    <ul
      role="tree"
      aria-label="Epics"
      className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-raised"
    >
      {epics.map((e) => (
        <EpicNode key={e.key} epic={e} projectId={projectId} />
      ))}
    </ul>
  );
}

function EpicNode({
  epic: e,
  parentKey,
  projectId,
}: {
  epic: TreeEpic;
  parentKey?: string | undefined;
  projectId: string;
}) {
  const [open, setOpen] = useState(false);
  const children = "children" in e ? e.children : [];
  const canOpen = e.tickets.length > 0 || children.length > 0;
  const step = epicStep(e);
  const Chevron = open ? ChevronDown : ChevronRight;
  const selection = useContext(TreeSelection);
  const selected = selection?.selected === e.key;
  return (
    <li
      role="treeitem"
      aria-expanded={canOpen ? open : undefined}
      aria-selected={selection ? selected : undefined}
      data-epic={e.key}
      data-parent-epic={parentKey}
      className={cn(selected && "bg-primary/5")}
    >
      <div
        className={cn(
          "flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1 px-2 py-2 text-sm",
          parentKey && "pl-8",
        )}
      >
        {canOpen ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-label={`${open ? "Collapse" : "Expand"} ${e.key}`}
            onClick={() => setOpen(!open)}
            className="size-11 shrink-0 p-0 sm:size-7"
          >
            <Chevron className="size-4 text-muted-foreground" aria-hidden />
          </Button>
        ) : (
          <span aria-hidden className="size-11 shrink-0 sm:size-7" />
        )}
        <EpicSummary epic={e} parentKey={parentKey} projectId={projectId} />
        {step && <StepChip step={step} headline={e.workflow?.headline} />}
        {selection && (
          <Button
            type="button"
            variant={step?.actor === "andy" ? "default" : "outline"}
            size="sm"
            aria-pressed={selected}
            aria-label={`${step?.actor === "andy" ? "Decide" : "Details"} for ${e.key}`}
            onClick={() => selection.selectEpic(e.key)}
            className="ml-auto h-11 sm:h-7"
          >
            {step?.actor === "andy" ? "Decide" : "Details"}
          </Button>
        )}
      </div>
      {open && (
        <ul role="group" className="divide-y divide-border border-t border-border bg-background/40">
          {children.map((c) => (
            <EpicNode key={c.key} epic={c} parentKey={e.key} projectId={projectId} />
          ))}
          {e.tickets.map((t) => (
            <TicketNode key={t.key} ticket={t} projectId={projectId} nested={!!parentKey} />
          ))}
          {/* The roadmap lists at most 50 of an epic's own tickets (AI-620) and carries no total, so at
              the cap the list may be cut: say so. */}
          {e.tickets.length >= MAX_TREE_TICKETS && (
            <li
              data-tree-truncated
              className={cn(
                "py-2 pr-3 text-xs text-muted-foreground",
                parentKey ? "pl-24" : "pl-16",
              )}
            >
              The roadmap lists at most {MAX_TREE_TICKETS}; there may be more:{" "}
              <TicketKey ticketKey={e.key} projectId={projectId} title="open the epic for all" />
            </li>
          )}
        </ul>
      )}
    </li>
  );
}

export function TicketNode({
  ticket: t,
  projectId,
  nested,
}: {
  ticket: Epic["tickets"][number];
  projectId: string;
  nested: boolean;
}) {
  return (
    <li
      role="treeitem"
      data-tree-ticket={t.key}
      className={cn(
        "flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1 py-2 pr-3 text-sm",
        nested ? "pl-24" : "pl-16",
      )}
    >
      <TicketKey ticketKey={t.key} projectId={projectId} title={t.title} className="min-w-0" />
      <StepChip step={{ label: t.step.label, actor: t.actor }} headline={t.headline} />
      {t.needsYou && t.actor !== "andy" && <Badge variant="attention">Needs you</Badge>}
      <span className="min-w-0 basis-full truncate text-xs text-muted-foreground sm:basis-auto sm:flex-1">
        <InlineMarkdown>{t.headline}</InlineMarkdown>
      </span>
    </li>
  );
}

/**
 * A milestone's status as one compact menu (AI-621): the current status as its trigger, the three
 * statuses inside. Same write and refusal as the milestone page's pick (AI-304, AI-378).
 */
export function StatusMenu({
  projectId,
  milestone: m,
}: {
  projectId: string;
  milestone: Pick<Milestone, "id" | "name" | "status">;
}) {
  const set = useSetMilestoneStatus(projectId);
  const shown = MILESTONE_STATUS[m.status];
  return (
    <div className="space-y-1">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={set.isPending}
            aria-label={`Status of ${m.name}: ${shown.label}`}
            className="h-11 gap-1 px-2 sm:h-7"
          >
            <Badge variant={shown.variant}>{shown.label}</Badge>
            <ChevronDown className="size-3.5 text-muted-foreground" aria-hidden />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuRadioGroup
            value={m.status}
            onValueChange={(v) => {
              const status = MilestoneStatus.parse(v);
              if (status !== m.status) set.mutate({ milestoneId: m.id, status });
            }}
          >
            {MilestoneStatus.options.map((s) => (
              <DropdownMenuRadioItem key={s} value={s}>
                {MILESTONE_STATUS[s].label}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
      {set.error && <QueryError key={set.submittedAt} error={set.error} />}
    </div>
  );
}
