import {
  RELEASE_NOTE_LIST_MAX,
  type Milestone,
  type MilestoneStore,
  type ReleaseNote,
  type ReleaseNoteStore,
  type Ticket,
} from "@andy/contracts";
import { topEpic, whatChangedOf } from "./release-notes";
import type { MergedBrief } from "./brief";
import type { WeeklyReviewKind } from "./weekly-reviews";

/**
 * Weekly product review (AI-590, epic AI-580): the control-plane data its agent reviews, and
 * whether a project can have one. A project with no brief on its default branch gets a
 * not-applicable run with the step to add one; no agent starts. Everything here is read from
 * stores and repo text: untrusted, so every list and string is capped before it reaches a prompt.
 */

/** A ticket with no move in this many days reads as stuck; a milestone with nothing shipped, stale. */
export const PRODUCT_REVIEW_STALE_DAYS = 14;
/** The window the review judges: the last week. */
export const PRODUCT_REVIEW_WINDOW_DAYS = 7;

export const PRODUCT_REVIEW_LIMITS = {
  brief: 16_000,
  milestones: 20,
  epicsPerMilestone: 15,
  notes: 60,
  noteText: 300,
  stuck: 30,
  /** Drift notes the review lists (AI-928); `driftTotal` counts them all. */
  drift: 20,
  title: 200,
  /** A milestone's outcome and each case line: the stored caps, cut again in case a doc skips them. */
  milestoneText: 300,
} as const;

const DAY_MS = 86_400_000;
const L = PRODUCT_REVIEW_LIMITS;
const cut = (s: string | null | undefined, max: number) => (s ?? "").slice(0, max);

export interface ProductReviewInputs {
  /** The brief on the default branch, or why there is none (`BriefService.merged`). */
  brief: MergedBrief;
  milestones: readonly Milestone[];
  tickets: readonly Ticket[];
  /** Release notes merged in the window, newest first. */
  notes: readonly ReleaseNote[];
  now: Date;
}

export interface ProductReviewData {
  window: { from: string; to: string };
  staleDays: number;
  brief: string;
  milestones: {
    name: string;
    status: Milestone["status"];
    outcome: string;
    case: { serves: string; expectedReturn: string; cheapestTest: string } | null;
    lastShippedAt: string | null;
    epics: {
      key: string;
      title: string;
      outcome: string | null;
      stage: Ticket["stage"];
      done: number;
      open: number;
    }[];
  }[];
  /** Epics under no milestone that still have open work. */
  unplannedEpics: { key: string; title: string; open: number }[];
  shipped: {
    pr: number;
    ticketKey: string | null;
    epicKey: string | null;
    title: string;
    whatChanged: string;
    mergedAt: string;
  }[];
  shippedTotal: number;
  stuck: {
    key: string;
    title: string;
    stage: Ticket["stage"];
    epicKey: string | null;
    daysIdle: number;
    waitingOnAndy: boolean;
  }[];
  stuckTotal: number;
  /**
   * AI-928: notes in the window that changed code but no Product or Architecture section (the
   * What changed page's drift, AI-784), newest first, capped; `driftTotal` counts them all.
   */
  drift: {
    pr: number;
    prTitle: string;
    ticketKey: string | null;
    mergedAt: string;
  }[];
  driftTotal: number;
}

export type ProductReviewPreparation =
  { applicable: false; reason: string } | { applicable: true; data: ProductReviewData };

/** A project without a brief gets this as its not-applicable run's summary: the reason and the step. */
export const NO_BRIEF_REASON =
  "no brief to review against: add one on the project's Brief page (draft it, merge its PR); next week's run reviews against it.";

const OPEN_STAGES = new Set<Ticket["stage"]>([
  "backlog",
  "ready",
  "in_progress",
  "ready_for_review",
  "verifying",
]);
const MOVING_STAGES = new Set<Ticket["stage"]>(["in_progress", "ready_for_review", "verifying"]);

/** Most of a read failure's text the not-applicable reason carries. */
const READ_PROBLEM_MAX = 200;

/**
 * What the weekly product review reads, or why the project can't have one this week. No brief:
 * the step to add one. A brief that couldn't be read (App not installed, GitHub down) is stored
 * the same way with the reason, so the Reviews page says why and the pass stops re-reading it
 * every 6 hours; next week's run tries again.
 */
export function prepareProductReview(input: ProductReviewInputs): ProductReviewPreparation {
  if ("problem" in input.brief) {
    if (input.brief.noBrief) return { applicable: false, reason: NO_BRIEF_REASON };
    return {
      applicable: false,
      reason: `couldn't read the brief (${cut(input.brief.problem, READ_PROBLEM_MAX)}): check the App can read the repo (project Settings → Setup); next week's run tries again.`,
    };
  }
  return { applicable: true, data: productReviewData({ ...input, brief: input.brief }) };
}

type BriefedInputs = ProductReviewInputs & { brief: { text: string } };

function productReviewData(input: BriefedInputs): ProductReviewData {
  const { tickets, now } = input;
  const live = tickets.filter((t) => !t.archived || t.stage === "done");
  const byId = new Map(live.map((t) => [t.id, t]));
  const epicOf = (t: Ticket) => topEpic(t, byId);
  const epics = live.filter((t) => t.type === "epic" && t.parentId === null);
  const work = live.filter((t) => t.type !== "epic" && t.stage !== "cancelled");
  const workUnder = (epic: Ticket) => work.filter((t) => epicOf(t)?.id === epic.id);

  const lastShipped = new Map<string, string>();
  for (const t of work) {
    if (t.stage !== "done") continue;
    const epic = epicOf(t);
    if (!epic?.milestoneId) continue;
    const prev = lastShipped.get(epic.milestoneId);
    if (!prev || t.updatedAt > prev) lastShipped.set(epic.milestoneId, t.updatedAt);
  }

  const epicRow = (e: Ticket) => {
    const under = workUnder(e);
    return {
      key: e.key,
      title: cut(e.title, L.title),
      outcome: e.outcome ? cut(e.outcome, L.noteText) : null,
      stage: e.stage,
      done: under.filter((t) => t.stage === "done").length,
      open: under.filter((t) => OPEN_STAGES.has(t.stage)).length,
    };
  };

  const milestones = [...input.milestones]
    .sort((a, b) => a.order - b.order)
    .slice(0, L.milestones)
    .map((m) => ({
      name: cut(m.name, L.title),
      status: m.status,
      outcome: cut(m.outcome, L.milestoneText),
      case: m.case
        ? {
            serves: cut(m.case.serves, L.milestoneText),
            expectedReturn: cut(m.case.expectedReturn, L.milestoneText),
            cheapestTest: cut(m.case.cheapestTest, L.milestoneText),
          }
        : null,
      lastShippedAt: lastShipped.get(m.id) ?? null,
      epics: epics
        .filter((e) => e.milestoneId === m.id && e.stage !== "cancelled")
        .sort((a, b) => a.rank.localeCompare(b.rank))
        .slice(0, L.epicsPerMilestone)
        .map(epicRow),
    }));

  const unplannedEpics = epics
    .filter((e) => !e.milestoneId && OPEN_STAGES.has(e.stage))
    .map(epicRow)
    .filter((e) => e.open > 0)
    .slice(0, L.epicsPerMilestone)
    .map(({ key, title, open }) => ({ key, title, open }));

  const byKey = new Map(live.map((t) => [t.key, t]));
  const shipped = input.notes.slice(0, L.notes).map((n) => {
    const ticket = n.ticketKey ? byKey.get(n.ticketKey) : undefined;
    return {
      pr: n.prNumber,
      ticketKey: n.ticketKey,
      epicKey: ticket ? (epicOf(ticket)?.key ?? null) : null,
      title: cut(n.ticketTitle ?? n.prTitle, L.title),
      whatChanged: cut(n.whatChanged, L.noteText),
      mergedAt: n.mergedAt,
    };
  });

  const staleMs = PRODUCT_REVIEW_STALE_DAYS * DAY_MS;
  const idleDays = (t: Ticket) => Math.floor((now.getTime() - Date.parse(t.updatedAt)) / DAY_MS);
  const stuckAll = work
    .filter((t) => !t.archived && OPEN_STAGES.has(t.stage))
    .filter(
      (t) =>
        t.needsAttention ||
        (MOVING_STAGES.has(t.stage) && now.getTime() - Date.parse(t.updatedAt) >= staleMs),
    )
    .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
  const stuck = stuckAll.slice(0, L.stuck).map((t) => ({
    key: t.key,
    title: cut(t.title, L.title),
    stage: t.stage,
    epicKey: epicOf(t)?.key ?? null,
    daysIdle: Math.max(0, idleDays(t)),
    waitingOnAndy: t.needsAttention,
  }));

  return {
    window: {
      from: new Date(now.getTime() - PRODUCT_REVIEW_WINDOW_DAYS * DAY_MS).toISOString(),
      to: now.toISOString(),
    },
    staleDays: PRODUCT_REVIEW_STALE_DAYS,
    brief: cut(input.brief.text, L.brief),
    milestones,
    unplannedEpics,
    shipped,
    shippedTotal: input.notes.length,
    stuck,
    stuckTotal: stuckAll.length,
    ...driftOf(input.notes),
  };
}

/** The window's drift notes, capped, and their full count (AI-928; same rule as What changed). */
function driftOf(notes: readonly ReleaseNote[]): Pick<ProductReviewData, "drift" | "driftTotal"> {
  const all = whatChangedOf(notes).drift;
  return {
    drift: all.slice(0, L.drift).map((d) => ({
      pr: d.prNumber,
      prTitle: cut(d.prTitle, L.title),
      ticketKey: d.ticketKey,
      mergedAt: d.mergedAt,
    })),
    driftTotal: all.length,
  };
}

/**
 * The product type's part of the weekly reviews (AI-588's `WeeklyReviewKind`): reads the brief
 * on the default branch (two code-host reads), the milestones, the project's tickets and the
 * window's release notes (one capped query), then `prepareProductReview`.
 */
export function productReviewKind(deps: {
  brief: { merged(projectId: string): Promise<MergedBrief> };
  milestones: Pick<MilestoneStore, "list"> | null;
  notes: Pick<ReleaseNoteStore, "listForProject"> | null;
  now: () => Date;
}): WeeklyReviewKind {
  return {
    async prepare({ project, tracker }) {
      const now = deps.now();
      const since = new Date(now.getTime() - PRODUCT_REVIEW_WINDOW_DAYS * DAY_MS).toISOString();
      const [brief, milestones, tickets, notes] = await Promise.all([
        deps.brief.merged(project.id),
        deps.milestones ? deps.milestones.list(project.id) : Promise.resolve([]),
        tracker.listTickets(project.id),
        deps.notes
          ? deps.notes.listForProject(project.id, {
              since,
              until: now.toISOString(),
              limit: RELEASE_NOTE_LIST_MAX,
            })
          : Promise.resolve([]),
      ]);
      const prep = prepareProductReview({ brief, milestones, tickets, notes, now });
      return prep.applicable
        ? { applicable: true, context: { ...prep.data } }
        : { applicable: false, reason: prep.reason };
    },
  };
}
