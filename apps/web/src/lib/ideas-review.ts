import type {
  BoardTicket,
  IdeaMove,
  IdeaRecommendation,
  IdeaReview,
  Milestone,
} from "@andy/contracts";

/**
 * Board → Ideas (AI-1081): every idea in one dense list, to work through and choose what goes
 * next. Pure, so the list's order, filter and Kept split are tested without a DOM.
 */

export const IDEA_SORTS = ["newest", "oldest", "epic"] as const;
export type IdeaSort = (typeof IDEA_SORTS)[number];

export const IDEA_SORT_LABELS: Record<IdeaSort, string> = {
  newest: "Newest",
  oldest: "Oldest",
  epic: "By milestone and epic",
};

export function parseIdeaSort(value: unknown): IdeaSort {
  return typeof value === "string" && (IDEA_SORTS as readonly string[]).includes(value)
    ? (value as IdeaSort)
    : "newest";
}

export type IdeaRow = {
  ticket: BoardTicket;
  /** The body's first line with text, markdown heading marks dropped; empty when none. */
  gist: string;
  /** The parent epic's key and title, when the idea sits under an epic. */
  epic: { key: string; title: string } | null;
  /** The epic's milestone (a child epic's: its parent epic's), with its roadmap order. */
  milestone: { id: string; name: string; order: number } | null;
};

type MilestoneRef = Pick<Milestone, "id" | "name" | "order">;

/** An idea: Backlog, not in Up next, not archived, not an epic (epics get no card, AI-403). */
export const isIdea = (t: BoardTicket) =>
  t.stage === "backlog" && t.upNextRank === null && !t.archived && t.type !== "epic";

/** The body's first non-empty line, without heading or list marks, at most 200 characters. */
export function gistOf(body: string): string {
  for (const raw of body.split("\n")) {
    const line = raw.replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|>\s*)/, "").trim();
    if (line) return line.length > 200 ? `${line.slice(0, 199)}…` : line;
  }
  return "";
}

const created = (t: BoardTicket) => Date.parse(t.createdAt) || 0;

/**
 * The ideas to show, in order, split into those still to review and those Andy kept (`kept`
 * holds their ids). `hidden` holds ids just decided, so a row leaves before the board's refetch.
 * `q` matches key, title, body or epic title, any case.
 */
export function ideaRows(
  tickets: readonly BoardTicket[],
  {
    kept,
    hidden,
    sort,
    q,
    milestones = [],
  }: {
    kept: ReadonlySet<string>;
    hidden: ReadonlySet<string>;
    sort: IdeaSort;
    q: string;
    milestones?: readonly MilestoneRef[] | undefined;
  },
): { toReview: IdeaRow[]; kept: IdeaRow[]; total: number } {
  const byId = new Map(tickets.map((t) => [t.id, t]));
  const milestoneById = new Map(milestones.map((m) => [m.id, m]));
  const milestoneOf = (epic: BoardTicket | undefined): IdeaRow["milestone"] => {
    const id = epic?.milestoneId ?? (epic?.parentId ? byId.get(epic.parentId)?.milestoneId : null);
    const m = id ? milestoneById.get(id) : undefined;
    return m ? { id: m.id, name: m.name, order: m.order } : null;
  };
  const needle = q.trim().toLowerCase();
  const all = tickets.filter((t) => isIdea(t) && !hidden.has(t.id));
  const rows = all
    .map((ticket): IdeaRow => {
      const parent = ticket.parentId ? byId.get(ticket.parentId) : undefined;
      return {
        ticket,
        gist: gistOf(ticket.body),
        epic: parent ? { key: parent.key, title: parent.title } : null,
        milestone: milestoneOf(parent),
      };
    })
    .filter(
      (r) =>
        !needle ||
        [r.ticket.key, r.ticket.title, r.ticket.body, r.epic?.title ?? ""].some((s) =>
          s.toLowerCase().includes(needle),
        ),
    )
    .sort((a, b) => compare(a, b, sort));
  return {
    toReview: rows.filter((r) => !kept.has(r.ticket.id)),
    kept: rows.filter((r) => kept.has(r.ticket.id)),
    total: all.length,
  };
}

function compare(a: IdeaRow, b: IdeaRow, sort: IdeaSort): number {
  if (sort === "epic") {
    // By milestone in roadmap order (none last), then epic title (none last); newest first.
    const ma = a.milestone?.order ?? Number.MAX_SAFE_INTEGER;
    const mb = b.milestone?.order ?? Number.MAX_SAFE_INTEGER;
    if (ma !== mb) return ma - mb;
    const ea = a.epic?.title ?? "\uffff";
    const eb = b.epic?.title ?? "\uffff";
    if (ea !== eb) return ea.localeCompare(eb);
  }
  const d = created(b.ticket) - created(a.ticket);
  return sort === "oldest" ? -d : d;
}

/** After deciding `id`, the row to focus: the next one in `order`, else the previous, else none. */
export function nextAfter(order: readonly string[], ids: readonly string[]): string | null {
  const gone = new Set(ids);
  const last = Math.max(...ids.map((id) => order.indexOf(id)));
  if (last === -1) return null;
  const after = order.slice(last + 1).find((id) => !gone.has(id));
  if (after) return after;
  return [...order.slice(0, last)].reverse().find((id) => !gone.has(id)) ?? null;
}

/** "Today", "1 day", "12 days", "3 months": how long an idea has waited, for the list's age column. */
export function ageText(createdAt: string, now: number = Date.now()): string {
  const days = Math.floor((now - (Date.parse(createdAt) || now)) / 86_400_000);
  if (days < 1) return "Today";
  if (days < 60) return days === 1 ? "1 day" : `${days} days`;
  return `${Math.floor(days / 30)} months`;
}

const keptKey = (projectId: string) => `andy.ideas.kept.${projectId}`;

/** The ideas Andy kept in this project, from this browser; a bad or missing value is none. */
export function loadKept(projectId: string, storage: Pick<Storage, "getItem"> = localStorage) {
  try {
    const value: unknown = JSON.parse(storage.getItem(keptKey(projectId)) ?? "[]");
    return new Set(
      Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [],
    );
  } catch {
    return new Set<string>();
  }
}

/**
 * Saves the kept ids, keeping only those still ideas (`ideaIds`), so the list never grows with
 * tickets that moved on. Storage that refuses (private mode, full) keeps them for this visit only.
 */
export function saveKept(
  projectId: string,
  kept: ReadonlySet<string>,
  ideaIds: ReadonlySet<string> | null,
  storage: Pick<Storage, "setItem"> = localStorage,
): void {
  const ids = [...kept].filter((id) => !ideaIds || ideaIds.has(id));
  try {
    storage.setItem(keptKey(projectId), JSON.stringify(ids));
  } catch {
    // Kept for this visit only.
  }
}

export type IdeaGroup = {
  /** Stable key for the header: `m:<id>`, `e:<key>`, or `none`. */
  key: string;
  /** "M2: Backups" or "AI-9: Speed"; null for ideas with no milestone or no epic. */
  label: string | null;
  level: "milestone" | "epic";
  ids: string[];
};

/**
 * Headers for the By milestone and epic sort (AI-1081): each milestone, then each epic under it,
 * with every idea id it holds, so one tick picks all of them. `rows` must be in that sort's order.
 */
export function ideaGroups(rows: readonly IdeaRow[]): Map<string, IdeaGroup[]> {
  const groups: IdeaGroup[] = [];
  const before = new Map<string, IdeaGroup[]>();
  let milestone = null as IdeaGroup | null;
  let epic = null as IdeaGroup | null;
  for (const r of rows) {
    const mKey = r.milestone ? `m:${r.milestone.id}` : "m:none";
    const eKey = `${mKey}/${r.epic ? `e:${r.epic.key}` : "e:none"}`;
    const starts: IdeaGroup[] = [];
    if (milestone?.key !== mKey) {
      milestone = { key: mKey, label: r.milestone?.name ?? null, level: "milestone", ids: [] };
      groups.push(milestone);
      starts.push(milestone);
      epic = null;
    }
    if (epic?.key !== eKey) {
      epic = {
        key: eKey,
        label: r.epic ? `${r.epic.key}: ${r.epic.title}` : null,
        level: "epic",
        ids: [],
      };
      groups.push(epic);
      starts.push(epic);
    }
    milestone.ids.push(r.ticket.id);
    epic.ids.push(r.ticket.id);
    if (starts.length > 0) before.set(r.ticket.id, starts);
  }
  return before;
}

/** The ideas review's moves (AI-1292), in the order the page lists them. */
export const IDEA_MOVES = ["up_next", "keep", "drop"] as const satisfies readonly IdeaMove[];

export const IDEA_MOVE_LABELS: Record<IdeaMove, string> = {
  up_next: "Up next",
  keep: "Keep",
  drop: "Drop",
};

/** The recommendation filter: every idea, or those with one move recommended. */
export type IdeaRecFilter = "all" | IdeaMove;

/**
 * The review's recommendations for ideas still listed (`ideaIds`), by ticket id, with a count per
 * move. A recommendation for a ticket that left Ideas since is dropped. Pure.
 */
export function recommendationsFor(
  review: Pick<IdeaReview, "recommendations"> | null | undefined,
  ideaIds: ReadonlySet<string>,
): { byId: Map<string, IdeaRecommendation>; counts: Record<IdeaMove, number> } {
  const byId = new Map<string, IdeaRecommendation>();
  const counts: Record<IdeaMove, number> = { up_next: 0, keep: 0, drop: 0 };
  for (const r of review?.recommendations ?? []) {
    if (!ideaIds.has(r.ticketId) || byId.has(r.ticketId)) continue;
    byId.set(r.ticketId, r);
    counts[r.move] += 1;
  }
  return { byId, counts };
}

/** Rows whose recommendation matches the filter ("all": every row). Pure. */
export function filterByRecommendation(
  rows: readonly IdeaRow[],
  byId: ReadonlyMap<string, IdeaRecommendation>,
  filter: IdeaRecFilter,
): IdeaRow[] {
  return filter === "all" ? [...rows] : rows.filter((r) => byId.get(r.ticket.id)?.move === filter);
}

/** The ids `rows` hold per recommended move, for Accept recommendations. Pure. */
export function acceptPlan(
  rows: readonly IdeaRow[],
  byId: ReadonlyMap<string, IdeaRecommendation>,
): Record<IdeaMove, string[]> {
  const plan: Record<IdeaMove, string[]> = { up_next: [], keep: [], drop: [] };
  for (const r of rows) {
    const move = byId.get(r.ticket.id)?.move;
    if (move) plan[move].push(r.ticket.id);
  }
  return plan;
}
