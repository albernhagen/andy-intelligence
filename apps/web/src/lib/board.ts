import { Stage, compareRanks, type EpicCardWait, type Ticket } from "@andy/contracts";
import { openBlockers, rankBetween, urgentFirst, type ShownStage } from "@andy/domain";

export { openBlockers, runLabel } from "@andy/domain";

/**
 * Board v2 (AI-28) rules that need no React: what a drop does, the Ready queue, and the words
 * on a card's markers (apps/web/design.md "Status markers").
 */

/** Columns that start as a narrow strip with a count; a click expands them. */
export const COLLAPSED_STAGES: readonly ShownStage[] = ["done"];

/** Where a dragged card lands and the rank that puts it there; `rank` null keeps its rank. */
export interface DropPlan {
  to: Stage;
  rank: string | null;
}

/**
 * What a drop means. `overId` is a card's id (land at that card's place) or a lane's stage
 * (land at the end of that lane). Dropping in place, or on its own lane's empty space, is
 * nothing. The new rank sits between the card's new neighbours (`rankBetween`).
 */
export function planDrop(
  lanes: Record<Stage, readonly Ticket[]>,
  ticket: Ticket,
  overId: string,
): DropPlan | null {
  const lane = Stage.safeParse(overId);
  const overCard = lane.success
    ? null
    : Object.values(lanes)
        .flat()
        .find((t) => t.id === overId);
  if (!lane.success && !overCard) return null;
  const to = lane.success ? lane.data : overCard!.stage;
  if (to === ticket.stage && (lane.success || overCard!.id === ticket.id)) return null;

  const order = lanes[to].filter((t) => t.id !== ticket.id);
  // In its own lane a card takes the place of the one it is dropped on (list reorder); in
  // another lane it goes above it.
  const index = overCard ? lanes[to].indexOf(overCard) : order.length;
  order.splice(index, 0, ticket);
  const before = order[index - 1]?.rank ?? null;
  const after = order[index + 1]?.rank ?? null;
  try {
    return { to, rank: rankBetween(before, after) };
  } catch {
    // A rank we can't place between (not made by rankFor or rankBetween): move without one.
    return { to, rank: null };
  }
}

/** Drop targets for the two parts of Backlog (ADR-0075). */
export const UP_NEXT_ZONE = "zone:up-next";
export const IDEAS_ZONE = "zone:ideas";

export function isBacklogZone(id: string): boolean {
  return id === UP_NEXT_ZONE || id === IDEAS_ZONE;
}

/**
 * Backlog's two parts: Up next in its own order, urgent ones first (AI-1150, as refine takes them),
 * then Ideas.
 */
export function splitBacklog<T extends Ticket>(backlog: readonly T[]): { upNext: T[]; ideas: T[] } {
  return {
    upNext: urgentFirst(
      backlog
        .filter((t) => t.upNextRank !== null)
        .sort((a, b) => compareRanks(a.upNextRank!, b.upNextRank!)),
      (t) => t,
    ),
    ideas: backlog.filter((t) => t.upNextRank === null),
  };
}

/** What a drop means for Up next; `rank` null lets the API put it at the end. */
export interface UpNextPlan {
  upNext: boolean;
  rank: string | null;
}

/**
 * A drop on Backlog's parts: into or within Up next, or back out to Ideas. Null when Up next isn't
 * involved (reordering Ideas, or a drop elsewhere): the ordinary lane rules apply. A card moved
 * back from a later stage lands in Ideas wherever it is dropped (AI-395): entering Up next starts
 * refine (ADR-0075), so that stays a deliberate second step.
 */
export function planUpNextDrop(
  backlog: readonly Ticket[],
  ticket: Ticket,
  overId: string,
): UpNextPlan | null {
  const { upNext, ideas } = splitBacklog(backlog);
  const overUpNext = upNext.find((t) => t.id === overId);
  const wasUpNext = ticket.stage === "backlog" && ticket.upNextRank !== null;
  if (overId === IDEAS_ZONE || ideas.some((t) => t.id === overId)) {
    return wasUpNext ? { upNext: false, rank: null } : null;
  }
  if (overId !== UP_NEXT_ZONE && !overUpNext) return null;
  if (ticket.stage !== "backlog") return { upNext: false, rank: null };
  if (overUpNext?.id === ticket.id) return null;

  const order = upNext.filter((t) => t.id !== ticket.id);
  // A card already in Up next dropped on the header goes to the top; a new one joins the end.
  const index = overUpNext ? upNext.indexOf(overUpNext) : wasUpNext ? 0 : order.length;
  order.splice(index, 0, ticket);
  try {
    return {
      upNext: true,
      rank: rankBetween(order[index - 1]?.upNextRank ?? null, order[index + 1]?.upNextRank ?? null),
    };
  } catch {
    return { upNext: true, rank: null };
  }
}

/**
 * The Ready card to build next: the highest-ranked one with no open blocker, an urgent one first
 * (AI-1151), as the build dispatcher takes them.
 */
export function nextUp(ready: readonly Ticket[], byId: ReadonlyMap<string, Ticket>): Ticket | null {
  return urgentFirst(ready, (t) => t).find((t) => openBlockers(t, byId).length === 0) ?? null;
}

export const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * The column a phone board opens on (AI-337): the first, in board order, holding a ticket that
 * needs you; else Working.
 */
export function openingStage<T>(
  columns: readonly ShownStage[],
  tickets: readonly T[],
  columnOf: (ticket: T) => ShownStage,
  needsYou: (ticket: T) => boolean,
): ShownStage {
  return columns.find((c) => tickets.some((t) => columnOf(t) === c && needsYou(t))) ?? "working";
}

/** A marker's words, hover text and look. */
export interface CardMarker {
  text: string;
  title: string;
  variant: "default" | "danger";
}

/**
 * What a Ready ticket of an epic waits on (AI-861), or null when nothing holds it back. A blocker
 * the card already names ("Blocked by") adds nothing; a missing or unknown reason says `unknown`.
 */
export function epicWaitMarker(
  wait: EpicCardWait["wait"] | undefined,
  blockers: readonly Pick<Ticket, "key">[],
): CardMarker | null {
  if (!wait) return null;
  const by = wait.by;
  switch (wait.reason) {
    case "blocker":
      if (blockers.length > 0) return null;
      return {
        text: `Blocked by ${by ?? "unknown"}`,
        title: by ? `Waits until ${by} is done` : "Waits on a blocker the board couldn't name",
        variant: "danger",
      };
    case "lease":
      return {
        text: by ? `Files held by ${by}` : "Files held",
        title: `Waits until ${by ?? "another ticket"} releases the files this ticket touches`,
        variant: "default",
      };
    case "cap":
      return {
        text: "Epic at its limit",
        title: by
          ? `Waits for a build of its epic to end (${by} is building)`
          : "Waits for a build of its epic to end",
        variant: "default",
      };
    default:
      return {
        text: "Waiting · unknown",
        title: "Waits to start; the reason couldn't be read",
        variant: "default",
      };
  }
}

/** Its PR's place in the merge queue (AI-861): "Merge queue 2 of 3"; null when not queued. */
export function mergeQueueMarker(queue: EpicCardWait["queue"] | undefined): CardMarker | null {
  if (!queue) return null;
  return {
    text: `Merge queue ${queue.position} of ${queue.of}`,
    title: `Queued to merge: ${queue.position === 1 ? "merges next" : `${queue.position - 1} ahead`}`,
    variant: "default",
  };
}
