import {
  NeedsYouReason,
  type AutopilotAction,
  type Ticket,
  type TicketEvent,
  type WorkTracker,
} from "@andy/contracts";
import type { AutopilotLog } from "@andy/contracts";
import { MOVE_REASON } from "./autopilot-moves";
import { isHaltingTicket } from "./critical-blockers";
import { DomainError } from "./errors";
import { CAUSE_ADVICE } from "./needs-you-advice";
import { freshBuildSpentNote } from "./fresh-build-marks";
import { onlyToMerge } from "./needs-you-reason";

/**
 * The weekly Needs-you report (AI-864): per project, the Needs-you rows raised in the last 7 days
 * by cause, each counted as settled by Autopilot, would be settled (a rule covers it, but the
 * switch is off, the cap was hit or no pass reached it yet), or needs Andy; with the project's
 * Autopilot switch and last week's total beside this week's. It measures whether Needs-you falls
 * week over week, and how much of it Autopilot's rules would take. Read from the tickets' flag
 * history (`fields_changed` events that raise or replace a flag) and the project's Autopilot log.
 */

const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;

/**
 * Tickets whose history one report reads at most (ADR-0191: reads are capped before fan-out):
 * the most recently changed in the last 14 days. Past it the report says it is partial.
 */
export const NEEDS_YOU_WEEK_TICKET_MAX = 100;

/** How a raised row ended up. */
export type NeedsYouOutcome = "settled" | "would_settle" | "needs_andy";

/** One Needs-you row raised: a flag set, or its reason replaced by a new one. */
export interface NeedsYouRaise {
  ticketId: string;
  /** The cause key: a system flag's cause, a failed task's kind, or `by_hand`. */
  cause: string;
  /** When it was raised (ISO time). */
  at: string;
  /** Whether one of Autopilot's rules settles rows like it. */
  rule: boolean;
}

/** One cause's counts this week. */
export interface NeedsYouCauseCount {
  cause: string;
  /** The cause in words. */
  label: string;
  settled: number;
  wouldSettle: number;
  needsAndy: number;
}

/** A project's report. */
export interface NeedsYouWeek {
  projectId: string;
  projectKey: string;
  /** The project's Autopilot switch. */
  autopilot: boolean;
  /** The 7 days the report covers, ending at `to`. */
  from: string;
  to: string;
  thisWeek: { total: number; settled: number; wouldSettle: number; needsAndy: number };
  /** Rows raised in the 7 days before `from`. */
  lastWeek: { total: number };
  /** This week's rows by cause, most rows first. */
  causes: NeedsYouCauseCount[];
  /** True when more tickets changed than one report reads (`NEEDS_YOU_WEEK_TICKET_MAX`). */
  partial: boolean;
}

/** Failed tasks' kinds and a flag set by a person, in words; system causes read `CAUSE_ADVICE`. */
const OTHER_CAUSE_LABEL: Record<string, string> = {
  task_failed: "An agent task failed",
  platform_failed: "The platform failed before the agent task ran",
  task_lost: "A local agent task was lost",
  by_hand: "Flagged by hand",
};

/** A cause key in words. */
export function needsYouCauseLabel(cause: string): string {
  return (
    OTHER_CAUSE_LABEL[cause] ??
    (cause in CAUSE_ADVICE
      ? CAUSE_ADVICE[cause as keyof typeof CAUSE_ADVICE].headline
      : cause.replaceAll("_", " "))
  );
}

/**
 * Whether one of Autopilot's ticket rules settles a row with this reason: a move-to-Done flag
 * (`MOVE_REASON`) or a refine or build task that failed through no fault of the platform
 * (`failedTask`). Never a halting ticket (AI-901), never a `todo`.
 */
export function autopilotRuleCovers(
  reason: NeedsYouReason,
  ticket: Pick<Ticket, "title">,
): boolean {
  if (isHaltingTicket({ needsAttention: true, needsYouReason: reason, title: ticket.title })) {
    return false;
  }
  // AI-866: a first `fix_cap` gets one fresh build.
  if (reason.kind === "system" && reason.cause === "fix_cap") {
    return !freshBuildSpentNote(reason.note);
  }
  if (reason.kind === "system") return MOVE_REASON[reason.cause] !== undefined;
  return (
    reason.kind === "task_failed" &&
    !reason.failure?.platform &&
    (reason.step === "refine" || reason.step === "build")
  );
}

const causeOf = (reason: NeedsYouReason | null): string =>
  !reason ? "by_hand" : reason.kind === "system" ? reason.cause : reason.kind;

/**
 * The rows a ticket's history raised, oldest first: each write that set the flag or stored a new
 * reason while flagged. A reason replaced by a new one is a new row (the ask changed).
 */
export function needsYouRaises(
  ticket: Pick<Ticket, "id" | "title">,
  events: readonly TicketEvent[],
): NeedsYouRaise[] {
  const raises: NeedsYouRaise[] = [];
  let flagged = false;
  for (const e of [...events].sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
    if (e.kind !== "fields_changed") continue;
    const diff = e.data.diff as Record<string, { to?: unknown } | undefined> | undefined;
    if (!diff) continue;
    const flag = diff.needsAttention;
    const reasonChange = diff.needsYouReason;
    const parsed = reasonChange ? NeedsYouReason.safeParse(reasonChange.to) : null;
    const reason = parsed?.success ? parsed.data : null;
    const wasFlagged = flagged;
    if (flag) flagged = flag.to === true;
    if (!flagged) continue;
    // Raised: the flag went up, or a new reason replaced the old while it stayed up. AI-872: a
    // merge only Andy makes is a To merge row, never a Needs-you one. On purpose this reads the
    // reason alone, not runs: the gate raises `merge_hold` only for a build's PR that is ready
    // for Andy's merge (`GateService.flagOnce`), so at the raise it is on the To merge list. A
    // flag that goes stale later is no new raise; the live inbox shows it (`listedToMerge`).
    if ((!wasFlagged || reason) && !(reason && onlyToMerge({ needsYouReason: reason }))) {
      raises.push({
        ticketId: ticket.id,
        cause: causeOf(reason),
        at: e.createdAt,
        rule: reason ? autopilotRuleCovers(reason, ticket) : false,
      });
    }
  }
  return raises;
}

/** Actions that settle a ticket's row. */
const TICKET_ACTIONS: ReadonlySet<AutopilotAction["kind"]> = new Set([
  "restart_task",
  "end_no_change",
  "send_back_no_change",
  "send_back_timeout",
  "move_to_done",
  "recompute_epic_stage",
  "fresh_build",
  "deploy_fix_build",
  "eval_fix_build",
]);

type LoggedTicketAction = Pick<AutopilotAction, "kind" | "at" | "undoneAt"> &
  Partial<Pick<AutopilotAction, "failedAgainAt">> & {
    subject: Pick<AutopilotAction["subject"], "id">;
  };

/**
 * How each row ended up: settled when Autopilot acted on its ticket after it was raised (before
 * the ticket's next row) and the action stands (not undone, its restarted task didn't fail
 * again); needs Andy when Autopilot acted and Andy undid it or the task failed again, or no rule
 * covers it; else would settle.
 */
export function needsYouOutcomes(
  raises: readonly NeedsYouRaise[],
  actions: readonly LoggedTicketAction[],
): NeedsYouOutcome[] {
  return raises.map((r) => {
    const next = raises
      .filter((o) => o.ticketId === r.ticketId && o.at > r.at)
      .reduce<string | null>((min, o) => (min === null || o.at < min ? o.at : min), null);
    const acted = actions.filter(
      (a) =>
        TICKET_ACTIONS.has(a.kind) &&
        a.subject.id === r.ticketId &&
        a.at >= r.at &&
        (next === null || a.at < next),
    );
    if (acted.some((a) => a.undoneAt === null && !a.failedAgainAt)) return "settled";
    if (acted.length > 0 || !r.rule) return "needs_andy";
    return "would_settle";
  });
}

/** The report from a project's rows and log. Pure. */
export function needsYouWeek(input: {
  projectId: string;
  projectKey: string;
  autopilot: boolean;
  raises: readonly NeedsYouRaise[];
  actions: readonly LoggedTicketAction[];
  now: Date;
  partial?: boolean;
}): NeedsYouWeek {
  const to = input.now.getTime();
  const from = to - WEEK_MS;
  const inRange = (r: NeedsYouRaise, start: number, end: number) => {
    const at = Date.parse(r.at);
    return at > start && at <= end;
  };
  const thisWeek = input.raises.filter((r) => inRange(r, from, to));
  const lastWeek = input.raises.filter((r) => inRange(r, from - WEEK_MS, from));
  // Outcomes read every row, so an action is matched to the row it followed.
  const outcomes = needsYouOutcomes(input.raises, input.actions);
  const byCause = new Map<string, NeedsYouCauseCount>();
  const totals = { total: 0, settled: 0, wouldSettle: 0, needsAndy: 0 };
  input.raises.forEach((r, i) => {
    if (!thisWeek.includes(r)) return;
    const c = byCause.get(r.cause) ?? {
      cause: r.cause,
      label: needsYouCauseLabel(r.cause),
      settled: 0,
      wouldSettle: 0,
      needsAndy: 0,
    };
    const field =
      outcomes[i] === "settled"
        ? "settled"
        : outcomes[i] === "would_settle"
          ? "wouldSettle"
          : "needsAndy";
    c[field] += 1;
    totals[field] += 1;
    totals.total += 1;
    byCause.set(r.cause, c);
  });
  const rows = (c: NeedsYouCauseCount) => c.settled + c.wouldSettle + c.needsAndy;
  return {
    projectId: input.projectId,
    projectKey: input.projectKey,
    autopilot: input.autopilot,
    from: new Date(from).toISOString(),
    to: new Date(to).toISOString(),
    thisWeek: totals,
    lastWeek: { total: lastWeek.length },
    causes: [...byCause.values()].sort(
      (a, b) => rows(b) - rows(a) || a.cause.localeCompare(b.cause),
    ),
    partial: input.partial ?? false,
  };
}

/**
 * The headline: "12 Needs-you rows this week, 15 last week". A partial read keeps the newest
 * changed tickets, so it drops older rows first and last week's total would read low: no
 * comparison then.
 */
export function needsYouWeekHeadline(w: NeedsYouWeek): string {
  const rows = (n: number) => `${n} Needs-you row${n === 1 ? "" : "s"}`;
  return w.partial
    ? `${rows(w.thisWeek.total)} this week or more, not compared with last week (partial read)`
    : `${rows(w.thisWeek.total)} this week, ${w.lastWeek.total} last week`;
}

/** The counts line, with the switch beside it when off. */
export function needsYouWeekCounts(w: NeedsYouWeek): string {
  const t = w.thisWeek;
  return [
    `Settled by Autopilot ${t.settled}, would be settled ${t.wouldSettle}, needs Andy ${t.needsAndy}.`,
    w.autopilot ? "Autopilot is on." : "Autopilot is off.",
    w.partial ? "Partial: only the latest changed tickets read." : "",
  ]
    .filter(Boolean)
    .join(" ");
}

/** One line per cause: "Agent task failed: 4 (settled 1, would be settled 3, needs Andy 0)". */
export function needsYouWeekCauseLines(w: NeedsYouWeek): string[] {
  return w.causes.map(
    (c) =>
      `${c.label}: ${c.settled + c.wouldSettle + c.needsAndy} (settled ${c.settled}, would be settled ${c.wouldSettle}, needs Andy ${c.needsAndy})`,
  );
}

/** The report as plain text, for MCP. */
export function needsYouWeekText(w: NeedsYouWeek): string {
  return [
    `Needs-you this week (${w.projectKey}): ${needsYouWeekHeadline(w)}.`,
    needsYouWeekCounts(w),
    ...needsYouWeekCauseLines(w).map((l) => `- ${l}`),
  ].join("\n");
}

/** Whether `now` is the day the daily digest carries the report: Monday in `timeZone`. */
export function isNeedsYouWeekDay(now: Date, timeZone: string): boolean {
  return new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short" }).format(now) === "Mon";
}

/**
 * The digest's weekly report source: the report on Mondays in `timeZone` (its end is the digest's
 * clock), else null.
 */
export function needsYouWeekOnMonday(
  weekly: Pick<NeedsYouWeekly, "report"> | null | undefined,
  now: () => Date,
  timeZone: string,
): (projectId: string) => Promise<NeedsYouWeek | null> {
  return async (projectId) => {
    const at = now();
    return weekly && isNeedsYouWeekDay(at, timeZone) ? weekly.report(projectId, at) : null;
  };
}

/**
 * Reads a project's report: its tickets changed in the last 14 days (at most
 * `NEEDS_YOU_WEEK_TICKET_MAX`, newest first), each one's history, and the Autopilot log.
 */
export class NeedsYouWeekly {
  constructor(
    private readonly tracker: Pick<
      WorkTracker,
      "getProject" | "listTicketsChangedSince" | "listEvents"
    >,
    private readonly log: Pick<AutopilotLog, "get">,
    private readonly now: () => Date = () => new Date(),
    private readonly max: number = NEEDS_YOU_WEEK_TICKET_MAX,
  ) {}

  /** Project access is the caller's check (MCP `withProjectAccess`; the digest is the owner's).
   * `at`: the end of the week, default now (the digest passes its own clock). */
  async report(projectId: string, at?: Date): Promise<NeedsYouWeek> {
    const project = await this.tracker.getProject(projectId);
    if (!project) throw new DomainError("invalid_reference", `project ${projectId} not found`);
    const now = at ?? this.now();
    const since = new Date(now.getTime() - 2 * WEEK_MS).toISOString();
    const changed = (await this.tracker.listTicketsChangedSince(projectId, since)).sort((a, b) =>
      b.updatedAt.localeCompare(a.updatedAt),
    );
    const read = changed.slice(0, this.max);
    const [histories, state] = await Promise.all([
      Promise.all(read.map((t) => this.tracker.listEvents(projectId, t.id))),
      this.log.get(projectId),
    ]);
    const raises = read
      .flatMap((t, i) => needsYouRaises(t, histories[i] ?? []))
      .filter((r) => r.at >= since);
    return needsYouWeek({
      projectId,
      projectKey: project.key,
      autopilot: project.autopilot,
      raises,
      actions: state?.actions ?? [],
      now,
      partial: changed.length > read.length,
    });
  }
}
