import type { MouseEvent } from "react";
import { Link } from "@tanstack/react-router";
import { useSortable } from "@dnd-kit/sortable";
import * as CheckboxPrimitive from "@radix-ui/react-checkbox";
import {
  Bug,
  Check,
  CircleDashed,
  Flag,
  FlaskConical,
  Lightbulb,
  Mountain,
  Wrench,
  type LucideIcon,
} from "lucide-react";
import type {
  BoardTicket,
  EpicCardWait,
  PrWait,
  Stage,
  Ticket,
  TicketType,
  Worker,
} from "@andy/contracts";
import {
  WORKING_STEP_LABELS,
  isNewTicket,
  isOpenTicket,
  isRefining,
  scoreMarkers,
  startScore,
  workingStep,
} from "@andy/domain";
import { AttentionBadge } from "@/components/AttentionBadge";
import { Badge } from "@/components/ui/badge";
import { ActionButton } from "@/components/ui/action-button";
import { Button } from "@/components/ui/button";
import { repoOfPullRequest } from "@/components/inbox/MergeOnGitHub";
import { DRAG_PREVIEW_CLASS, MOVE_TRANSITION } from "@/components/DragPreview";
import { QueryError } from "@/components/Status";
import { formatCostShort, formatCostTotals } from "@/components/TicketCostLine";
import { WorkerBadges } from "@/components/WorkerControls";
import { epicWaitMarker, mergeQueueMarker, plural, runLabel } from "@/lib/board";
import { workerStatus } from "@/lib/needs-you";
import { STAGE_TONES, typeLabel } from "@/lib/tickets";
import { InlineMarkdown } from "@/components/Markdown";
import { useUpdateTicket } from "@/lib/ticket-queries";

export const TYPE_ICONS: Record<TicketType, LucideIcon> = {
  feature: Lightbulb,
  bug: Bug,
  chore: Wrench,
  epic: Mountain,
  spike: FlaskConical,
};

export { MOVE_TRANSITION };

/** The PR marker's colour per wait (AI-549): red failed, amber for Andy, blue running. */
export const PR_WAIT_VARIANT: Partial<
  Record<PrWait["kind"], "default" | "success" | "danger" | "attention" | "running">
> = {
  checks_failed: "danger",
  review_finding: "attention",
  checks_running: "running",
  main_red: "danger",
  your_merge: "attention",
  merging: "success",
  session_merge: "success",
};

const CARD_CLASS = "flex flex-col gap-1 rounded-lg border p-2 text-sm";

export interface CardProps {
  ticket: BoardTicket;
  projectId: string;
  /** Open blockers (not Done or Cancelled). */
  blockers: Ticket[];
  /** 1-based place in the Ready queue; null in other lanes. */
  position: number | null;
  next: boolean;
  now: number;
  error: Error | null;
  /** What its open PR waits on in Ready for review (AI-549); null: unknown or none. */
  prWait?: PrWait | null;
  /** A ticket of an epic: what it waits on and its merge queue place (AI-861); null: neither. */
  epicWait?: EpicCardWait | null | undefined;
  /** Why auto-build skips it for paths a build can't edit (AI-1253, `deniedHold`); null: it doesn't. */
  deniedHold?: string | null | undefined;
  /** Ideas cards only (AI-999): picking it to move to Up next with others. */
  select?: CardSelect | undefined;
}

/** An Ideas card's part in a multi-select (AI-999). */
export interface CardSelect {
  selected: boolean;
  /** Selecting is on (something picked, or Select pressed): a click picks instead of opening. */
  active: boolean;
  /** `range`: Shift was held, so every card from the last pick joins. */
  onToggle: (range: boolean) => void;
}

/**
 * A compact card (apps/web/design.md "Status markers"): type and key, the title, then one line
 * of markers. The whole card is the ticket's link and the drag handle; a drop never follows the
 * link (AI-25, `useDropClickSuppression` in `board-drag.ts`). An open card that isn't an Idea
 * (Ideas keep the corner for their checkbox) has the urgent mark's toggle there (AI-1150).
 */
export function BoardCard({
  ticket: t,
  projectId,
  blockers,
  position,
  next,
  now,
  error,
  prWait = null,
  epicWait,
  deniedHold,
  select,
}: CardProps) {
  const { setNodeRef, attributes, listeners, transform, transition, isDragging } = useSortable({
    id: t.id,
    transition: MOVE_TRANSITION,
  });
  const style = {
    transform: transform ? `translate3d(${transform.x}px, ${transform.y}px, 0)` : undefined,
    transition,
  };

  return (
    <li className="group/card relative space-y-1">
      <Link
        ref={setNodeRef}
        {...listeners}
        {...attributes}
        // dnd-kit's attributes make it a "button"; it is still the ticket's link.
        role="link"
        to="/p/$projectId/t/$ticketRef"
        params={{ projectId, ticketRef: t.key }}
        // Opening a ticket keeps the board's view (the Ready sort).
        search={true}
        style={style}
        data-ticket={t.key}
        data-ticket-id={t.id}
        data-nav-item
        data-dragging={isDragging || undefined}
        data-selected={select?.selected ? true : undefined}
        onClick={select ? (e) => pickOnClick(e, select) : undefined}
        // While dragged, the card stays as a placeholder of its size: a dashed outline with its
        // text hidden but still read out; the copy under the pointer is BoardCardPreview.
        className={`${CARD_CLASS} focus-visible:outline-2 focus-visible:outline-ring ${
          isDragging
            ? "border-dashed border-foreground/30 bg-transparent [&>*]:opacity-0"
            : `${cardLook(select, isOpenTicket(t))} ${STAGE_TONES[t.stage].edge}`
        }`}
      >
        <CardBody
          ticket={t}
          blockers={blockers}
          position={position}
          next={next}
          now={now}
          prWait={prWait}
          epicWait={epicWait}
          deniedHold={deniedHold}
        />
        <span className="sr-only">{typeLabel(t.type)}</span>
        {select?.selected && <span className="sr-only">Selected</span>}
      </Link>
      {!isDragging && <CornerControl ticket={t} select={select} />}
      {prWait?.kind === "your_merge" && <MergeLink projectId={projectId} wait={prWait} />}
      {error && <QueryError error={error} />}
    </li>
  );
}

/** A card's top-right corner: an Idea's checkbox (AI-999), or an open card's urgent flag (AI-1150). */
function CornerControl({
  ticket,
  select,
}: {
  ticket: BoardTicket;
  select?: CardSelect | undefined;
}) {
  if (select) return <SelectBox ticketKey={ticket.key} select={select} />;
  return isOpenTicket(ticket) ? <UrgentToggle ticket={ticket} /> : null;
}

/**
 * A card's border and fill: picked (AI-999), or the plain card with room for its checkbox or its
 * urgent toggle.
 */
function cardLook(select: CardSelect | undefined, open: boolean): string {
  if (select?.selected) return "border-primary bg-selected ring-1 ring-primary pr-11 sm:pr-8";
  const room = select || open ? "pr-11 sm:pr-8" : "";
  return `border-border bg-raised hover:border-foreground/30 ${room}`;
}

/**
 * Sets or clears the urgent mark from the card (AI-1150), outside the card's link. Off a phone it
 * shows on hover or focus; a phone always shows it (design.md "Phone": no hover-only actions). The
 * card's Urgent marker shows the state; a refused write shows the API's message under the card.
 */
function UrgentToggle({ ticket: t }: { ticket: BoardTicket }) {
  const update = useUpdateTicket({ projectId: t.projectId, ticketId: t.id });
  const label = t.urgent ? `Clear the urgent mark on ${t.key}` : `Mark ${t.key} urgent`;
  return (
    <>
      <div className="absolute top-0 right-0 sm:top-1 sm:right-1">
        <ActionButton
          mutation={update}
          variables={{ urgent: !t.urgent, ifUpdatedAt: t.updatedAt }}
          pending="…"
          done={false}
          showError={false}
          variant="ghost"
          aria-label={label}
          aria-pressed={t.urgent}
          title={label}
          data-urgent-toggle={t.key}
          className={`size-11 p-0 focus-visible:outline-2 focus-visible:outline-ring sm:size-7 ${
            t.urgent ? "text-destructive" : "text-muted-foreground"
          } sm:opacity-0 sm:group-hover/card:opacity-100 sm:focus-visible:opacity-100`}
        >
          <Flag className="size-3.5" aria-hidden fill={t.urgent ? "currentColor" : "none"} />
        </ActionButton>
      </div>
      {update.error && <QueryError error={update.error} />}
    </>
  );
}

/**
 * While selecting (AI-999), a click picks the card and Shift-click a range, even before
 * selecting starts; ⌘/Ctrl-click still opens a new tab.
 */
function pickOnClick(e: MouseEvent, select: CardSelect) {
  if (e.metaKey || e.ctrlKey) return;
  if (!select.active && !e.shiftKey) return;
  e.preventDefault();
  select.onToggle(e.shiftKey);
}

/**
 * An Ideas card's checkbox (AI-999). Off a phone it shows on hover; a keyboard picks with `x`,
 * so it is no tab stop until selecting is on.
 */
function SelectBox({ ticketKey, select }: { ticketKey: string; select: CardSelect }) {
  const shown = select.active || select.selected;
  // The target is 44 px on a phone (design.md "Phone"); the box drawn inside it stays small.
  return (
    <CheckboxPrimitive.Root
      aria-label={`Select ${ticketKey}`}
      checked={select.selected}
      tabIndex={select.active ? 0 : -1}
      data-select-ticket={ticketKey}
      onClick={(e) => {
        e.preventDefault();
        select.onToggle(e.shiftKey);
      }}
      className={`group/box absolute top-0 right-0 flex size-11 items-center justify-center rounded-md focus-visible:outline-2 focus-visible:outline-ring sm:top-1 sm:right-1 sm:size-7 ${
        shown ? "" : "opacity-0 group-hover/card:opacity-100 focus-visible:opacity-100"
      }`}
    >
      <span className="flex size-5 items-center justify-center rounded-sm border border-border bg-raised text-primary-foreground group-data-[state=checked]/box:border-primary group-data-[state=checked]/box:bg-primary sm:size-4">
        <CheckboxPrimitive.Indicator>
          <Check className="size-3" aria-hidden />
        </CheckboxPrimitive.Indicator>
      </span>
    </CheckboxPrimitive.Root>
  );
}

type BodyProps = Pick<
  CardProps,
  "ticket" | "blockers" | "position" | "next" | "now" | "prWait" | "epicWait" | "deniedHold"
>;

/**
 * Under a card whose PR waits for Andy's merge (AI-549): its merge card in the inbox, or the PR
 * itself for a session PR (no merge card). Outside the card, which is itself a link.
 */
function MergeLink({ projectId, wait }: { projectId: string; wait: PrWait }) {
  // Only a github.com pull request URL becomes a link (the stored link is data).
  if (!wait.inInbox && !repoOfPullRequest(wait.prUrl)) return null;
  return (
    <Button asChild size="sm" className="w-full" data-merge-link>
      {wait.inInbox ? (
        <Link to="/p/$projectId/inbox" params={{ projectId }} search={{ item: wait.prUrl }}>
          Merge PR #{wait.prNumber} in the inbox
        </Link>
      ) : (
        <a href={wait.prUrl} rel="noreferrer">
          Merge PR #{wait.prNumber} on GitHub
        </a>
      )}
    </Button>
  );
}

/** What a card shows, on the board and in its dragged copy. */
function CardBody({
  ticket: t,
  blockers,
  position,
  next,
  now,
  prWait = null,
  epicWait = null,
  deniedHold = null,
}: BodyProps) {
  const Icon = t.type ? TYPE_ICONS[t.type] : CircleDashed;
  const { openQuestions, run, pullRequest, cost } = t.summary;
  // AI-910: a Working card names its sub-step (Refining, Ready, Building, In review, ...).
  const step = workingStep({ stage: t.stage, upNextRank: t.upNextRank, refining: isRefining(run) });
  return (
    <>
      <span className="flex items-center gap-1 text-xs text-muted-foreground tabular-nums">
        {position !== null && (
          <>
            <span className="font-medium text-foreground" aria-label={`Position ${position}`}>
              {position}
            </span>
            <span aria-hidden>·</span>
          </>
        )}
        <span title={typeLabel(t.type)}>
          <Icon className="size-3.5" aria-hidden />
        </span>
        <span className="font-mono">{t.key}</span>
        {step && (
          <>
            <span aria-hidden>·</span>
            <span data-working-step={step} className="text-foreground">
              {WORKING_STEP_LABELS[step]}
            </span>
          </>
        )}
        {next ? (
          <Badge variant="success" className="ml-auto">
            Next
          </Badge>
        ) : (
          t.type && (
            <span className="ml-auto" aria-hidden>
              {typeLabel(t.type)}
            </span>
          )
        )}
      </span>{" "}
      <InlineMarkdown noLinks className="font-medium">
        {t.title}
      </InlineMarkdown>
      <Markers
        ticket={t}
        openQuestions={openQuestions}
        needsAttention={t.needsAttention}
        run={run ? runLabel(run, now) : null}
        pullRequest={pullRequest}
        prWait={prWait}
        epicWait={epicWait}
        deniedHold={deniedHold}
        blockers={blockers}
        archived={t.archived}
        worker={t.summary.worker}
        stage={t.stage}
        type={t.type}
        sentBack={t.upNextRank === null ? t.sentBackReason : null}
      />
      {cost && (
        <span
          className="text-xs text-muted-foreground tabular-nums"
          title={formatCostTotals(cost)}
          data-card-cost
        >
          {formatCostShort(cost)}
        </span>
      )}
    </>
  );
}

/**
 * The copy of a card drawn under the pointer while it is dragged (AI-396): the card as it looks
 * on the board, lifted. Hidden from screen readers; dnd-kit announces the drag instead.
 */
export function BoardCardPreview(props: BodyProps) {
  return (
    // inert: the copy's Attention badge (AI-1048) is no focus stop.
    <div
      aria-hidden
      inert
      data-drag-overlay
      className={`${CARD_CLASS} bg-raised ${DRAG_PREVIEW_CLASS}`}
    >
      <CardBody {...props} />
    </div>
  );
}

/** A card's marker line; the Work list (AI-198) shows the same markers. */
export function Markers({
  ticket,
  openQuestions,
  needsAttention,
  run,
  pullRequest,
  prWait = null,
  epicWait = null,
  deniedHold = null,
  blockers,
  archived,
  sentBack,
  worker,
  stage,
  type,
}: {
  ticket: Ticket;
  openQuestions: number;
  needsAttention: boolean;
  run: string | null;
  pullRequest: BoardTicket["summary"]["pullRequest"];
  /** What the open PR waits on (AI-549): its words replace "open" on the PR marker. */
  prWait?: PrWait | null;
  /** What a ticket of an epic waits on and its merge queue place (AI-861). */
  epicWait?: EpicCardWait | null | undefined;
  /** Why auto-build skips it for its paths (AI-1253); the board computes it with the epic. */
  deniedHold?: string | null | undefined;
  blockers: Pick<Ticket, "key">[];
  archived: boolean;
  sentBack: string | null;
  worker: Worker;
  stage: Stage;
  type: TicketType | null;
}) {
  const { mine, needsWorker } = workerStatus(worker, stage, type);
  // The wait is the open PR's; a newer link (closed, merged) says its own state.
  // Not judged (no host, past the read cap) adds nothing to "open".
  const waitShown =
    prWait !== null &&
    prWait.kind !== "not_judged" &&
    pullRequest?.state === "open" &&
    pullRequest.number === prWait.prNumber;
  const score = scoreMarkers(ticket);
  const wait = stage === "ready" ? epicWaitMarker(epicWait?.wait, blockers) : null;
  const queued = mergeQueueMarker(epicWait?.queue);
  const label = startScore(ticket);
  const markers = [
    // AI-1151: it takes the next free agent task slot before any ticket that isn't urgent.
    ticket.urgent && !archived && (
      <Badge key="urgent" variant="danger" title="Takes the next free agent task slot first">
        Urgent
      </Badge>
    ),
    score.size && (
      <Badge key="size" title={label}>
        {score.size}
      </Badge>
    ),
    // AI-1048: one badge; its popover lists each part of the score with its reason.
    score.attention && <AttentionBadge key="attention" ticket={ticket} />,
    (mine || needsWorker) && (
      <WorkerBadges key="worker" worker={worker} stage={stage} type={type} />
    ),
    openQuestions > 0 ? (
      <Badge key="q" variant="attention">
        {plural(openQuestions, "question")}
      </Badge>
    ) : (
      (needsAttention || prWait?.kind === "your_merge") && (
        <Badge key="q" variant="attention">
          Needs you
        </Badge>
      )
    ),
    run && (
      <Badge key="run" variant="running">
        {run}
      </Badge>
    ),
    // AI-986: a Backlog card with nothing else to say says whether refine has finished with it:
    // questions or a flag show above, a refine task as the run marker.
    stage === "backlog" && type !== "epic" && openQuestions === 0 && !needsAttention && !run && (
      <Badge
        key="refine"
        variant={ticket.dorStatus === "met" ? "success" : "default"}
        data-refine={ticket.dorStatus === "met" ? "refined" : "not-refined"}
        title={
          ticket.dorStatus === "met"
            ? "Refined: its Ready checklist is met"
            : ticket.upNextRank === null
              ? "Not refined: refine starts when it moves to Up next"
              : "Not refined yet: refine runs in Up next"
        }
      >
        {ticket.dorStatus === "met" ? "Refined" : "Not refined"}
      </Badge>
    ),
    pullRequest && (
      <Badge
        key="pr"
        variant={
          pullRequest.state === "merged"
            ? "success"
            : pullRequest.state === "closed"
              ? "danger"
              : waitShown
                ? (PR_WAIT_VARIANT[prWait.kind] ?? "default")
                : "default"
        }
        title={waitShown ? `PR #${pullRequest.number}: ${prWait.text}` : undefined}
        data-pr-wait={waitShown ? prWait.kind : undefined}
      >
        PR #{pullRequest.number} · {waitShown ? prWait.text : pullRequest.state}
      </Badge>
    ),
    blockers.length > 0 && (
      <Badge key="blocked" variant="danger">
        Blocked by {blockers[0]!.key}
        {blockers.length > 1 && ` +${blockers.length - 1}`}
      </Badge>
    ),
    wait && (
      <Badge key="wait" variant={wait.variant} title={wait.title} data-epic-wait>
        {wait.text}
      </Badge>
    ),
    deniedHold && (
      <Badge key="denied" title={deniedHold} data-denied-hold>
        Can't auto-build yet
      </Badge>
    ),
    queued && (
      <Badge key="queue" title={queued.title} data-merge-queue>
        {queued.text}
      </Badge>
    ),
    archived && <Badge key="archived">Archived</Badge>,
    // AI-986: fresh arrivals stand out among old ideas (the New chip lists them).
    isOpenTicket(ticket) && isNewTicket(ticket) && (
      <Badge key="new" title="Created in the last 7 days" data-new>
        New
      </Badge>
    ),
    sentBack && (
      <Badge key="sent-back" variant="attention" title={sentBack}>
        Sent back
      </Badge>
    ),
  ].filter(Boolean);
  return markers.length > 0 ? <span className="flex flex-wrap gap-1">{markers}</span> : null;
}
