import { Stage, type Run, type Ticket, type TicketEvent, type TicketType } from "@andy/contracts";
import { ARCHIVABLE_STAGES, TRANSITIONS, boardLanes, onBoard, type ShownStage } from "@andy/domain";

export { sortQuestions } from "@andy/domain";

/** Board columns, in workflow order (ARCHITECTURE §4.1). */
export const STAGES: readonly Stage[] = Stage.options;

export const STAGE_LABELS: Record<Stage, string> = {
  backlog: "Backlog",
  ready: "Ready",
  in_progress: "In progress",
  ready_for_review: "In review",
  verifying: "Post-deploy check",
  done: "Done",
  cancelled: "Cancelled",
};

/**
 * Each stage's colour (AI-936): its lane's tint and border, its header text and dot, and the
 * 3px edge on its cards. Whole class names, so Tailwind sees them; tokens in index.css.
 */
export interface StageTone {
  lane: string;
  text: string;
  dot: string;
  edge: string;
}

export const STAGE_TONES: Record<Stage, StageTone> = {
  backlog: {
    lane: "bg-stage-backlog-tint border-stage-backlog/25",
    text: "text-stage-backlog",
    dot: "bg-stage-backlog",
    edge: "shadow-[inset_3px_0_0_var(--stage-backlog)]",
  },
  ready: {
    lane: "bg-stage-ready-tint border-stage-ready/25",
    text: "text-stage-ready",
    dot: "bg-stage-ready",
    edge: "shadow-[inset_3px_0_0_var(--stage-ready)]",
  },
  in_progress: {
    lane: "bg-stage-in-progress-tint border-stage-in-progress/25",
    text: "text-stage-in-progress",
    dot: "bg-stage-in-progress",
    edge: "shadow-[inset_3px_0_0_var(--stage-in-progress)]",
  },
  ready_for_review: {
    lane: "bg-stage-review-tint border-stage-review/25",
    text: "text-stage-review",
    dot: "bg-stage-review",
    edge: "shadow-[inset_3px_0_0_var(--stage-review)]",
  },
  verifying: {
    lane: "bg-stage-verifying-tint border-stage-verifying/25",
    text: "text-stage-verifying",
    dot: "bg-stage-verifying",
    edge: "shadow-[inset_3px_0_0_var(--stage-verifying)]",
  },
  done: {
    lane: "bg-stage-done-tint border-stage-done/25",
    text: "text-stage-done",
    dot: "bg-stage-done",
    edge: "shadow-[inset_3px_0_0_var(--stage-done)]",
  },
  cancelled: {
    lane: "bg-stage-backlog-tint border-stage-backlog/25",
    text: "text-stage-backlog",
    dot: "bg-stage-backlog",
    edge: "shadow-[inset_3px_0_0_var(--stage-backlog)]",
  },
};

/**
 * Each board column's colour (AI-910): the four stages Andy sees borrow the stored stages' tones,
 * so Working reads as work in flight and Done as finished.
 */
export const COLUMN_TONES: Record<ShownStage, StageTone> = {
  ideas: STAGE_TONES.backlog,
  up_next: STAGE_TONES.ready,
  working: STAGE_TONES.in_progress,
  done: STAGE_TONES.done,
  cancelled: STAGE_TONES.cancelled,
};

/** Ticket types (ADR-0058: Ticket model). */
export const TYPE_LABELS: Record<TicketType, string> = {
  feature: "Feature",
  chore: "Chore",
  bug: "Bug",
  epic: "Epic",
  spike: "Spike",
};

/** A ticket's type for display; empty until Andy or refine sets one. */
export function typeLabel(type: TicketType | null): string {
  return type === null ? "No type" : TYPE_LABELS[type];
}

/** The board hides archived tickets unless Andy asks for them (AI-15: Cancel and archive tickets). */
export function visibleTickets<T extends Ticket>(
  tickets: readonly T[],
  showArchived: boolean,
): T[] {
  return tickets.filter((t) => onBoard(t, showArchived));
}

/** Whether the ticket can be archived now: only Done or Cancelled tickets. */
export function canArchive(ticket: Pick<Ticket, "stage">): boolean {
  return ARCHIVABLE_STAGES.includes(ticket.stage);
}

/**
 * Groups tickets into every stage column (empty ones included), each sorted by rank: the domain's
 * `boardLanes`, which MCP `board` uses too (AI-296). Callers filter archived ones first.
 */
export function groupByStage<T extends Ticket>(tickets: readonly T[]): Record<Stage, T[]> {
  const lanes = boardLanes(tickets, { showArchived: true });
  return Object.fromEntries(lanes.map((l) => [l.stage, l.tickets])) as Record<Stage, T[]>;
}

/**
 * Moves the domain allows from `stage`, and every stage Andy can force to. Forced
 * includes the allowed ones too, so Andy can e.g. force Backlog → Ready past an unmet DoR.
 * Cancelled is never a move: it has its own action, which stops runs first. Verifying exists only
 * in a project that deploys (AI-181): elsewhere it is neither allowed nor forced.
 */
export function moveOptions(stage: Stage, deploys = true): { allowed: Stage[]; forced: Stage[] } {
  return {
    allowed: TRANSITIONS[stage].filter((s) => deploys || s !== "verifying"),
    forced: STAGES.filter(
      (s) => s !== stage && s !== "cancelled" && (deploys || s !== "verifying"),
    ),
  };
}

/** Textarea ↔ list: one item per non-blank line. */
export function linesToList(text: string): string[] {
  return text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
}

/** History words for fields whose code name isn't plain English; the rest show as named. */
export const FIELD_WORDS: Record<string, string> = {
  acceptanceCriteria: "acceptance criteria",
  postDeployCriteria: "checked after deploy",
  outOfScope: "out of scope",
  sizeReason: "size reason",
  riskReason: "risk reason",
  confidenceReason: "confidence reason",
  productImpact: "product impact",
  productImpactReason: "product impact reason",
  architectureImpact: "architecture impact",
  architectureImpactReason: "architecture impact reason",
  blockedBy: "blocked by",
  parentId: "epic",
  needsAttention: "needs-you flag",
  needsYouReason: "needs-you reason",
  sourceTicketId: "source ticket",
  dorStatus: "readiness",
  upNextRank: "place in Up next",
  upNextAt: "time it entered Up next",
  queuedStep: "queued start",
  queuedAt: "time the start was queued",
  sentBackReason: "reason it was sent back",
  refineAssumptions: "assumptions from refine",
  needsCheck: "wait for your check",
  e2e: "end-to-end check",
  previewCheck: "preview check",
  liveCheck: "live check",
  webFindings: "facts found on the web",
  milestoneId: "milestone",
};

/** One line describing an event for the history list; `event.body` (comment, reason, answer) is shown below it. */
export function describeEvent(event: TicketEvent): string {
  const d = event.data;
  switch (event.kind) {
    case "created":
      return "created the ticket";
    case "comment":
      return "commented";
    case "stage_changed": {
      const move = `moved ${label(d.from)} → ${label(d.to)}`;
      return d.forced ? `force-${move}` : move;
    }
    case "fields_changed": {
      const fields = d.diff && typeof d.diff === "object" ? Object.keys(d.diff) : [];
      if (fields.length === 1 && fields[0] === "archived") {
        const to = (d.diff as { archived?: { to?: unknown } }).archived?.to;
        return to ? "archived the ticket" : "unarchived the ticket";
      }
      // AI-1150: the urgent mark gets its own words, as archiving does.
      if (fields.length === 1 && fields[0] === "urgent") {
        const to = (d.diff as { urgent?: { to?: unknown } }).urgent?.to;
        return to ? "marked the ticket urgent" : "cleared the urgent mark";
      }
      return fields.length
        ? `changed ${fields.map((f) => FIELD_WORDS[f] ?? f).join(", ")}`
        : "changed fields";
    }
    case "question_asked":
      return "asked a question";
    case "question_answered":
      return "answered a question";
    case "question_withdrawn":
      return "withdrew a question";
    case "question_reopened":
      return "opened a question again";
    case "run_linked":
      return "linked an agent task";
    case "pr_linked":
      return typeof d.number === "number" && typeof d.state === "string"
        ? `linked pull request #${d.number} (${d.state})`
        : "linked a pull request";
  }
}

function label(stage: unknown): string {
  return typeof stage === "string" && stage in STAGE_LABELS
    ? STAGE_LABELS[stage as Stage]
    : String(stage);
}

/** One entry in the ticket panel's activity timeline (ADR-0059). */
export type TimelineItem =
  { kind: "event"; at: string; event: TicketEvent } | { kind: "run"; at: string; run: Run };

/**
 * History events and runs in one list, oldest first. `run_linked` events are dropped: the run
 * shows itself. A run with no timestamp yet goes last.
 */
export function timeline(events: readonly TicketEvent[], runs: readonly Run[]): TimelineItem[] {
  const items: TimelineItem[] = [
    ...events
      .filter((e) => e.kind !== "run_linked")
      .map((event) => ({ kind: "event" as const, at: event.createdAt, event })),
    ...runs.map((run) => ({
      kind: "run" as const,
      at: run.createdAt ?? run.startedAt ?? "￿",
      run,
    })),
  ];
  return items.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
}

/**
 * A ticket body's first sentence, for a one-line preview (AI-636): the first paragraph that isn't a
 * heading, list marker or rule, cut at its first sentence end and at `max` characters.
 */
export function firstSentence(body: string, max = 200): string {
  const para =
    body
      .split(/\n\s*\n/)
      .map((p) => p.trim())
      .find((p) => p !== "" && !/^(#{1,6}\s|[-*_]{3,}$)/.test(p)) ?? "";
  const flat = para
    .replace(/^\s*(?:[-*+]|\d+\.)\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  const end = flat.search(/[.!?](?=\s|$)/);
  const sentence = end === -1 ? flat : flat.slice(0, end + 1);
  return sentence.length > max ? `${sentence.slice(0, max - 1).trimEnd()}…` : sentence;
}
