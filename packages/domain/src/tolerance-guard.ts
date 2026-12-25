import {
  notFound,
  WorkTrackerError,
  TOLERANCE_DROP_LOG_MAX,
  type EventActor,
  type GuardedOutcome,
  type Project,
  type Ticket,
  type ToleranceDrop,
  type ToleranceDropRecord,
  type ToleranceLevel,
  type WeekOutcomes,
  type WorkTracker,
} from "@andy/contracts";
import { DomainError } from "./errors";
import { flagForAndy, systemReasonOf } from "./needs-you-reason";
import { requireCan } from "./permissions";
import { toleranceOf, toleranceText } from "./tolerance";

/**
 * The weekly outcome guard (AI-1069): when one of a project's weekly outcome numbers (AI-1067)
 * crosses its line, the project's Tolerance (AI-1015) drops one level and one Needs-you row
 * (`tolerance_lowered`) says why, with a Restore button. It never loosens a Tolerance: only
 * Andy's Restore does. At most one drop per project per outcome week.
 */

export interface OutcomeLine {
  /** The number's name, as the dashboard's Weekly outcomes shows it. */
  label: string;
  /** Which side of the line is worse. */
  worse: "below" | "above";
  line: number;
  /** A share (0 to 1) is shown as a percent. */
  share?: true;
}

/**
 * The starting lines (AI-1069, ADR-0567); a project's accepted review changes (AI-1250) replace
 * them one by one (`outcomeLinesOf`). Time to merge and cost per ticket aren't guarded (the spend caps hold
 * cost), and bugs from merged tickets has no source yet.
 */
export const OUTCOME_LINES: Record<GuardedOutcome, OutcomeLine> = {
  cleanMergeShare: {
    label: "Agent PRs merged with no hand commit",
    worse: "below",
    line: 0.6,
    share: true,
  },
  fixTasksPerPr: { label: "Fix tasks per merged PR", worse: "above", line: 1.5 },
  postDeployFailures: { label: "Post-deploy check failures", worse: "above", line: 2 },
  reverts: { label: "Reverts of agent PRs", worse: "above", line: 1 },
};

export interface OutcomeCrossing {
  outcome: GuardedOutcome;
  value: number;
  line: number;
}

export const GUARDED_OUTCOMES = Object.keys(OUTCOME_LINES) as GuardedOutcome[];

export type OutcomeLineValues = Record<GuardedOutcome, number>;

/** A project's lines in force: the starting ones, each replaced by an accepted change (AI-1250). */
export function outcomeLinesOf(project: Pick<Project, "outcomeLimits">): OutcomeLineValues {
  const changed = project.outcomeLimits;
  return Object.fromEntries(
    GUARDED_OUTCOMES.map((o) => [o, changed[o] ?? OUTCOME_LINES[o].line]),
  ) as OutcomeLineValues;
}

/** Whether `value` is past `line` for this number. */
export function crosses(outcome: GuardedOutcome, value: number, line: number): boolean {
  return OUTCOME_LINES[outcome].worse === "below" ? value < line : value > line;
}

/** The guarded numbers past their line, in `OUTCOME_LINES` order. A number with no value never crosses. */
export function crossedLines(
  outcomes: WeekOutcomes,
  lines: OutcomeLineValues = outcomeLinesOf({ outcomeLimits: {} }),
): OutcomeCrossing[] {
  return GUARDED_OUTCOMES.flatMap((outcome) => {
    const line = lines[outcome];
    const value = outcomes[outcome].value;
    if (value === null) return [];
    return crosses(outcome, value, line) ? [{ outcome, value, line }] : [];
  });
}

const fmt = (n: number, share: boolean | undefined) =>
  share ? `${Math.round(n * 100)}%` : String(n);

/** "Fix tasks per merged PR was 2.5, past its line of at most 1.5". */
export function crossingText(c: OutcomeCrossing): string {
  const { label, worse, share } = OUTCOME_LINES[c.outcome];
  const bound = worse === "below" ? "at least" : "at most";
  return `${label} was ${fmt(c.value, share)}, past its line of ${bound} ${fmt(c.line, share)}`;
}

/** Each part's levels, loosest first. */
const SIZE_LADDER: readonly ToleranceLevel["size"][] = [null, "L", "M", "S"];
const RISK_LADDER: readonly ToleranceLevel["risk"][] = ["high", "medium", "low"];
const CONFIDENCE_LADDER: readonly ToleranceLevel["confidence"][] = ["low", "medium", "high"];

const tighter = <T>(ladder: readonly T[], v: T): T | null => {
  const i = ladder.indexOf(v);
  return i >= 0 && i < ladder.length - 1 ? (ladder[i + 1] as T) : null;
};

/**
 * One level lower: the size part first, then risk, then confidence, one step of the first part
 * not yet at its tightest. Null: already at the lowest (size S, low risk, confident).
 */
export function lowerTolerance(t: ToleranceLevel): ToleranceLevel | null {
  const size = tighter(SIZE_LADDER, t.size);
  if (size) return { ...t, size };
  const risk = tighter(RISK_LADDER, t.risk);
  if (risk) return { ...t, risk };
  const confidence = tighter(CONFIDENCE_LADDER, t.confidence);
  return confidence ? { ...t, confidence } : null;
}

/** The project fields that hold a Tolerance. */
export function toleranceFields(t: ToleranceLevel) {
  return { autoBuildMaxSize: t.size, toleranceRisk: t.risk, toleranceConfidence: t.confidence };
}

/** One project's latest finished outcome week: its Monday and its numbers (null: none). */
export interface OutcomeWeek {
  start: string;
  outcomes: WeekOutcomes | null;
}

export type GuardDecision =
  | { act: false; why: "no_week" | "within_lines" | "checked_this_week" }
  | {
      act: true;
      week: string;
      crossings: OutcomeCrossing[];
      from: ToleranceLevel;
      /** Null: already at the lowest, so the row shows and nothing drops. */
      to: ToleranceLevel | null;
    };

type GuardProject = Pick<
  Project,
  "autoBuildMaxSize" | "toleranceRisk" | "toleranceConfidence" | "toleranceDrop" | "outcomeLimits"
>;

/** The weekly check's decision for one project. Pure. */
export function toleranceGuardDecision(
  project: GuardProject,
  week: OutcomeWeek | null,
): GuardDecision {
  if (!week?.outcomes) return { act: false, why: "no_week" };
  if (project.toleranceDrop?.week === week.start) return { act: false, why: "checked_this_week" };
  const crossings = crossedLines(week.outcomes, outcomeLinesOf(project));
  if (crossings.length === 0) return { act: false, why: "within_lines" };
  const from = toleranceOf(project);
  return { act: true, week: week.start, crossings, from, to: lowerTolerance(from) };
}

/** The row's note: the numbers, their values and lines, and what happened to the Tolerance. */
export function toleranceDropNote(d: Extract<GuardDecision, { act: true }>): string {
  const numbers = d.crossings.map(crossingText).join("; ");
  const what = d.to
    ? `so its Tolerance was lowered one level, from ${toleranceText(d.from)} to ${toleranceText(d.to)}`
    : `and its Tolerance is already at its lowest (${toleranceText(d.from)}), so it stays`;
  return `Needs you: in the week from ${d.week.slice(0, 10)}, ${numbers}, ${what}. Restore sets back the Tolerance from before this row.`;
}

export const TOLERANCE_ROW_TITLE = "Tolerance lowered: an outcome number crossed its line";

export interface ToleranceGuardResult {
  projectId: string;
  outcome: "lowered" | "at_lowest" | "skipped" | "failed";
}

/** At most this many projects a pass, each one dashboard read (ADR-0191: caps before fan-out). */
export const TOLERANCE_GUARD_MAX_PROJECTS = 20;

export interface ToleranceGuardDeps {
  tracker: Pick<
    WorkTracker,
    | "listProjects"
    | "getProject"
    | "updateProject"
    | "createTicket"
    | "getTicket"
    | "updateTicket"
    | "addComment"
  >;
  /** The project's latest finished outcome week; null when unreadable. */
  outcomes: (projectId: string) => Promise<OutcomeWeek | null>;
  now: () => Date;
}

const isOpenRow = (t: Ticket | null): boolean =>
  !!t &&
  t.needsAttention &&
  !t.archived &&
  t.needsYouReason?.kind === "system" &&
  t.needsYouReason.cause === "tolerance_lowered";

/**
 * The drop a check writes. An open row keeps the Tolerance from before its first drop, so Restore
 * undoes them all. So does a drop whose row was never linked (a failure between the drop and its
 * row): its `previous` is still the Tolerance from before it, which the lowered one must not replace.
 */
function nextDrop(
  prior: ToleranceDrop | null | undefined,
  d: Extract<GuardDecision, { act: true }>,
  open: { ticket: Ticket; previous: ToleranceLevel } | null,
  at: Date,
): ToleranceDrop {
  const unlinked = prior && prior.ticketId === null ? prior.previous : null;
  return {
    week: d.week,
    at: at.toISOString(),
    previous: open?.previous ?? unlinked ?? d.from,
    lowered: d.to ?? d.from,
    ticketId: open?.ticket.id ?? null,
  };
}

/**
 * The drop log after a lowering (AI-1250), oldest first, capped. `first` marks a drop that starts
 * a row (none open, none unlinked), so a Restore marks restored only the drops since it.
 */
function loggedDrop(
  project: Pick<Project, "toleranceDropLog" | "toleranceDrop">,
  d: Extract<GuardDecision, { act: true }>,
  rowOpen: boolean,
): ToleranceDropRecord[] {
  const unlinked = !!project.toleranceDrop?.previous && project.toleranceDrop.ticketId === null;
  const record: ToleranceDropRecord = {
    week: d.week,
    outcomes: d.crossings.map((c) => c.outcome),
    restored: false,
    first: !rowOpen && !unlinked,
  };
  return [...project.toleranceDropLog, record].slice(-TOLERANCE_DROP_LOG_MAX);
}

/** The drop log after a Restore: the drops since the row's first one, marked restored. */
export function restoredLog(log: readonly ToleranceDropRecord[]): ToleranceDropRecord[] {
  const first = log.findLastIndex((r) => r.first);
  const from = first < 0 ? 0 : first;
  return log.map((r, i) => (i >= from && !r.restored ? { ...r, restored: true } : r));
}

export class ToleranceGuard {
  constructor(private readonly deps: ToleranceGuardDeps) {}

  /** The weekly check of every project, one after another. Never throws. */
  async pass(): Promise<ToleranceGuardResult[]> {
    let projects: Project[];
    try {
      projects = (await this.deps.tracker.listProjects()).slice(0, TOLERANCE_GUARD_MAX_PROJECTS);
    } catch (err) {
      log("ERROR", "projects not read; no tolerance check this pass", { error: String(err) });
      return [];
    }
    const results: ToleranceGuardResult[] = [];
    for (const p of projects) {
      try {
        results.push({ projectId: p.id, outcome: await this.check(p) });
      } catch (err) {
        log("ERROR", "tolerance check failed", { projectId: p.id, error: String(err) });
        results.push({ projectId: p.id, outcome: "failed" });
      }
    }
    return results;
  }

  /**
   * One project's check. The drop and its week are written first, in one atomic step that only
   * a project not yet checked this week passes, so a second run of the same week does nothing.
   */
  async check(project: Project): Promise<ToleranceGuardResult["outcome"]> {
    const d = toleranceGuardDecision(project, await this.deps.outcomes(project.id));
    if (!d.act) return "skipped";
    const at = this.deps.now();
    const open = await this.openRow(project);
    const drop = nextDrop(project.toleranceDrop, d, open, at);
    try {
      await this.deps.tracker.updateProject(
        project.id,
        {
          toleranceDrop: drop,
          ...(d.to
            ? { ...toleranceFields(d.to), toleranceDropLog: loggedDrop(project, d, open !== null) }
            : {}),
        },
        (current) =>
          current.toleranceDrop?.week !== d.week &&
          toleranceText(toleranceOf(current)) === toleranceText(d.from),
      );
    } catch (err) {
      // Another run of this week got there first, or Andy changed the Tolerance since the read:
      // the next week's check reads it again.
      if (err instanceof WorkTrackerError && err.code === "conflict") return "skipped";
      throw err;
    }
    await this.showRow(project.id, toleranceDropNote(d), drop, open?.ticket ?? null, at);
    log("INFO", "tolerance check crossed a line", {
      projectId: project.id,
      week: d.week,
      lowered: d.to !== null,
      numbers: d.crossings.map((c) => c.outcome),
    });
    return d.to ? "lowered" : "at_lowest";
  }

  /** The project's open `tolerance_lowered` row and the Tolerance it restores; null: none. */
  private async openRow(project: Project) {
    const prior = project.toleranceDrop;
    if (!prior?.ticketId || !prior.previous) return null;
    const ticket = await this.deps.tracker.getTicket(project.id, prior.ticketId);
    return ticket && isOpenRow(ticket) ? { ticket, previous: prior.previous } : null;
  }

  /** Updates the open row's note, or files the row and records its ticket on the drop. */
  private async showRow(
    projectId: string,
    note: string,
    drop: ToleranceDrop,
    open: Ticket | null,
    at: Date,
  ): Promise<void> {
    const { tracker } = this.deps;
    if (open) {
      await flagForAndy(tracker, open, "tolerance_lowered", note, at);
      return;
    }
    const ticket = await tracker.createTicket(
      projectId,
      {
        title: TOLERANCE_ROW_TITLE,
        type: "chore",
        body: `${note}\n\nThe lines and the order the Tolerance drops in: docs/features/autopilot.md. Press Restore to set it back, or move this ticket to Done to keep the lower Tolerance.`,
        needsAttention: true,
        needsYouReason: systemReasonOf("tolerance_lowered", note, at),
      },
      "system",
    );
    await tracker.updateProject(projectId, { toleranceDrop: { ...drop, ticketId: ticket.id } });
  }

  /**
   * Andy's Restore on a `tolerance_lowered` row: sets back the Tolerance from before the row's
   * first drop (none to set when it was already at its lowest) and moves the row's ticket to Done,
   * which clears it. The drop's week stays, so the same week's check doesn't drop it again.
   * Refused, changing nothing, when the drop isn't this row's or the Tolerance moved since it.
   */
  async restore(projectId: string, ticketId: string, actor: EventActor): Promise<Ticket> {
    requireCan(actor, "change_project_settings", projectId);
    const { tracker } = this.deps;
    const [project, ticket] = await Promise.all([
      tracker.getProject(projectId),
      tracker.getTicket(projectId, ticketId),
    ]);
    if (!project) throw notFound("project", projectId);
    if (!ticket) throw notFound("ticket", ticketId);
    if (!isOpenRow(ticket)) {
      throw new DomainError(
        "invalid_transition",
        `${ticket.key} has no lowered Tolerance to restore`,
      );
    }
    const drop = project.toleranceDrop;
    // This row's drop: linked to it, or never linked (its row was filed but the link write failed).
    const ours = (
      d: ToleranceDrop | null | undefined,
    ): d is ToleranceDrop & {
      previous: ToleranceLevel;
      lowered: ToleranceLevel;
    } => !!d && !!d.previous && !!d.lowered && (d.ticketId === ticketId || d.ticketId === null);
    if (!ours(drop)) {
      throw new DomainError(
        "invalid_transition",
        `${ticket.key} has no lowered Tolerance to restore: it was restored already or a later row holds it; move ${ticket.key} to Done`,
      );
    }
    const lowered = toleranceText(drop.lowered);
    if (toleranceText(toleranceOf(project)) !== lowered) {
      throw changedSince(ticket.key);
    }
    try {
      await tracker.updateProject(
        projectId,
        {
          ...toleranceFields(drop.previous),
          toleranceDrop: { ...drop, previous: null, lowered: null, ticketId: null },
          // A row that lowered nothing (already at the lowest) restores no logged drop.
          ...(toleranceText(drop.previous) === lowered
            ? {}
            : { toleranceDropLog: restoredLog(project.toleranceDropLog) }),
        },
        // Only while nothing moved since the read: the same drop and the Tolerance it left.
        (current) =>
          current.toleranceDrop?.at === drop.at &&
          current.toleranceDrop.ticketId === drop.ticketId &&
          toleranceText(toleranceOf(current)) === lowered,
      );
    } catch (err) {
      if (err instanceof WorkTrackerError && err.code === "conflict")
        throw changedSince(ticket.key);
      throw err;
    }
    return tracker.updateTicket(
      projectId,
      ticketId,
      {
        fields: { needsAttention: false },
        ...(ticket.stage === "done"
          ? {}
          : { stage: { to: "done" as const, forced: true, reason: "Tolerance restored" } }),
      },
      actor,
    );
  }
}

const changedSince = (key: string) =>
  new DomainError(
    "invalid_transition",
    `The Tolerance changed since ${key} lowered it; set it in Settings and move ${key} to Done`,
  );

function log(severity: string, message: string, fields: Record<string, unknown>): void {
  console.log(JSON.stringify({ severity, message, component: "tolerance-guard", ...fields }));
}
