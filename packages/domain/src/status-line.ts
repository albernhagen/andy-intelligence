import {
  type TicketVerification,
  ACTIVE_RUN_STATUSES,
  compareRanks,
  type InFlightRun,
  type PrWait,
  type PullRequestLink,
  type Run,
  type RunStep,
  type Size,
  type Stage,
  type SyncWaitReason,
  type Ticket,
  type TicketEvent,
  type TicketSummary,
  type Worker,
} from "@andy/contracts";
import { overlappingKey } from "./dispatch-conflicts";
import { countOf, heldGaps } from "./dor";
import { durationText } from "./duration";
import { sizeHoldText } from "./auto-build-size";
import { deniedHold } from "./protected-route";
import { epicOf } from "./overrides";
import { needsYouAdvice, adviceLine } from "./needs-you-reason";
import { WAITING_FOR_RUNNER, waitsForRunner } from "./watchdog";
import { NOT_VERIFIED_WORDS } from "./verify-skip";
import { QUEUED_TEXT } from "./runs/shared";
import { MAX_SYNC_RUNS_PER_PR_PER_DAY } from "./sync-cap";

/** The story panel's first line (ADR-0059): where the ticket is and what it waits for. */
export type StatusTone = "default" | "attention" | "running" | "success" | "danger";

export interface StatusInput {
  stage: Stage;
  archived: boolean;
  needsAttention: boolean;
  dorMet: boolean;
  /** A Backlog ticket in Up next rather than Ideas (ADR-0075); absent: Ideas. */
  upNext?: boolean;
  openQuestions: number;
  /** The run in flight, if any. */
  run: TicketSummary["run"];
  /** The latest pull request linked to the ticket. */
  pr: Pick<PullRequestLink, "number" | "state"> | null;
  /** Keys of the blockers that are not Done or Cancelled yet. */
  blockedBy: string[];
  /** 1-based place among the unblocked Ready tickets (1 = the board's "Next"); null otherwise. */
  queuePosition: number | null;
  /** Who does the work (ADR-0082); undefined until it loads. */
  worker?: Worker | undefined;
  /** The in-flight ticket whose touches a Ready ticket overlaps (ADR-0080); null or absent: none. */
  overlaps?: string | null;
  /** Why the last sync run stopped (AI-72), shown while the ticket waits for Andy; null: none. */
  syncStopped?: string | null;
  /** Why the PR's wanted sync hasn't started (AI-72); null or absent: none waits. */
  syncWaiting?: string | null;
  /**
   * The oldest open question's line (AI-73). Given (the digest gives it), it replaces the count
   * on the open-question line; absent, the line counts the questions as before.
   */
  questionLine?: string | null;
  /** Held gaps (AI-75): how many; null or absent: none. The cap behind them is the Needs-you box's. */
  held?: { count: number } | null | undefined;
  /** Why its milestone holds it in Backlog or Ready (AI-306); null or absent: it doesn't. */
  milestoneHold?: string | null;
  /** Andy's start waiting for a free agent task slot (AI-899); null or absent: none. */
  queued?: Ticket["queuedStep"];
  /** Why a failed agent task flagged it, on one line (ADR-0177); null or absent: no such flag. */
  failedTask?: string | null;
  /** An epic: its stage follows its tickets (ADR-0164), so the line says so, not a next move. */
  epic?: boolean;
  /** What its open PR waits on in Ready for review (AI-549, `PrWaitReader`); null or absent: unknown. */
  prWait?: Pick<PrWait, "kind" | "text"> | null;
  /** How a verify verdict moved it to Done (ADR-0239); null or absent: not through one. */
  verification?: TicketVerification | null;
  /** Why auto-build passes over it for its size (AI-725); null or absent: it doesn't. */
  sizeHold?: string | null;
  /** Why auto-build skips it for paths a build can't edit (AI-1253); null or absent: it doesn't. */
  deniedHold?: string | null;
}

const QUESTION_LINE_MAX = 200;

/** The line while questions wait: the oldest one's line when given (AI-73), else the count. */
function questionsWaiting(n: number, question?: string | null): string {
  if (!question) return `Waiting for you: ${n} question${n === 1 ? "" : "s"}`;
  const q =
    question.length > QUESTION_LINE_MAX ? `${question.slice(0, QUESTION_LINE_MAX)}…` : question;
  const more = n > 1 ? ` (and ${n - 1} more question${n === 2 ? "" : "s"})` : "";
  return `Waiting for you: ${q}${more}`;
}

/** An epic's line (ADR-0164): its state, which follows its tickets; Done is handled before. */
function epicStatus(stage: Stage): { text: string; tone: StatusTone } {
  if (stage === "ready_for_review") {
    return { text: "Waiting for your check · its tickets are all Done", tone: "attention" };
  }
  return stage === "backlog"
    ? { text: "Not started · follows its tickets", tone: "default" }
    : { text: "In progress · follows its tickets", tone: "default" };
}

export function statusLine(s: StatusInput, now: Date): { text: string; tone: StatusTone } {
  const { text, tone } = mainStatus(s, now);
  return { text: s.archived ? `${text} · archived` : text, tone };
}

function mainStatus(s: StatusInput, now: Date): { text: string; tone: StatusTone } {
  const pr = s.pr ? `PR #${s.pr.number} ${s.pr.state}` : null;
  const join = (...parts: (string | null)[]) => parts.filter(Boolean).join(" · ");

  if (s.stage === "cancelled") return { text: "Cancelled", tone: "default" };
  // AI-857: an epic whose tickets all merged, with its integrator held by a cap.
  if (s.queued === "integrate") return { text: QUEUED_TEXT.integrate, tone: "default" };
  if (s.stage === "done") {
    // ADR-0239: Done without a checked criterion doesn't read as verified.
    return s.verification === "not_verified"
      ? { text: join("Done", NOT_VERIFIED_WORDS, pr), tone: "default" }
      : { text: join("Done", pr), tone: "success" };
  }
  if (s.openQuestions > 0) {
    return { text: questionsWaiting(s.openQuestions, s.questionLine), tone: "attention" };
  }
  if (s.held && s.stage === "backlog") {
    // AI-1008: the count only; the cause and next step are the ticket's Needs-you box.
    return {
      text: `Waiting for you: ${countOf(s.held.count, "held question")}`,
      tone: "attention",
    };
  }
  if (s.needsAttention) {
    // A stopped sync is the newer news; then the failed task's own reason (ADR-0177).
    const why = s.syncStopped ?? s.failedTask;
    return { text: why ? `Waiting for you: ${why}` : "Waiting for you", tone: "attention" };
  }
  // The same words as the run marker on the board card (`runLabel`).
  if (s.run) return { text: join(runLabel(s.run, now.getTime()), pr), tone: "running" };
  if (s.queued) return { text: join(QUEUED_TEXT[s.queued], pr), tone: "running" };
  if (s.epic) return epicStatus(s.stage);
  if (s.blockedBy.length > 0) return { text: `Blocked by ${list(s.blockedBy)}`, tone: "danger" };

  if (s.worker === "me" && (s.stage === "ready" || s.stage === "in_progress")) {
    return { text: "Mine · waiting on you", tone: "attention" };
  }
  if (s.worker === "ask" && (s.stage === "ready" || s.stage === "in_progress")) {
    return { text: "Needs a worker", tone: "attention" };
  }
  // AI-1267: a project session builds it by hand; nothing waits on Andy.
  if (s.worker === "session" && (s.stage === "ready" || s.stage === "in_progress")) {
    return { text: join("A session is building it", pr), tone: "default" };
  }

  if (s.milestoneHold && (s.stage === "backlog" || s.stage === "ready")) {
    return { text: `Waiting: ${s.milestoneHold}`, tone: "default" };
  }

  switch (s.stage) {
    case "backlog":
      return {
        // AI-909: Ideas or Up next, the same words as the workflow strip.
        text: !s.upNext
          ? "Ideas · nothing runs until Up next"
          : s.dorMet
            ? "Up next · Ready checklist met"
            : "Up next · needs refining",
        tone: "default",
      };
    case "ready":
      if (s.overlaps) return { text: `Waiting: overlaps ${s.overlaps} in flight`, tone: "default" };
      if (s.sizeHold) return { text: join("Ready", s.sizeHold), tone: "default" };
      if (s.deniedHold) return { text: join("Ready", s.deniedHold), tone: "default" };
      return {
        text: join(
          s.queuePosition === null
            ? "Ready"
            : s.queuePosition === 1
              ? "Ready · next in the queue"
              : `Ready · ${ordinal(s.queuePosition)} in the queue`,
        ),
        tone: "default",
      };
    case "in_progress":
      return {
        text: join("In progress", pr ?? "no agent task in flight", waits(s.syncWaiting)),
        tone: "default",
      };
    case "ready_for_review":
      if (s.prWait && s.prWait.kind !== "not_judged" && s.pr?.state === "open") {
        return {
          text: join("In review", `PR #${s.pr.number}`, s.prWait.text, waits(s.syncWaiting)),
          tone: PR_WAIT_TONE[s.prWait.kind] ?? "default",
        };
      }
      return { text: join("In review", pr, waits(s.syncWaiting)), tone: "default" };
    case "verifying":
      return { text: join("Post-deploy check", pr), tone: "default" };
  }
}

/** The status line's tone per wait (AI-549): Andy's merge and a finding ask for him. */
const PR_WAIT_TONE: Partial<Record<PrWait["kind"], StatusTone>> = {
  checks_failed: "danger",
  checks_running: "running",
  merging: "success",
  review_finding: "attention",
  session_merge: "success",
  your_merge: "attention",
};

const waits = (why: string | null | undefined) => (why ? `update from main waits: ${why}` : null);

/** Plain words for why a wanted sync waits (status line, digest). */
export const SYNC_WAIT_WORDS: Record<SyncWaitReason, string> = {
  builds_off: "builds are off, so no update-from-main tasks",
  daily_cap: `${MAX_SYNC_RUNS_PER_PR_PER_DAY} updates from main in 24 hours`,
  global_cap: "the global cap is reached",
  paused: "auto-build is paused",
  pr_cap: "not checked yet (more open PRs than one check covers); next in line",
  quota_reserve: "quota is at the reserve",
  quota_warn: "quota is at warn: one agent task at a time",
  ticket_busy: "another agent task of the ticket is in flight",
};

/**
 * Why the ticket's open PR waits for a sync (AI-72), from its newest build run with a PR; null
 * when none waits. `runs` is newest first.
 */
export function syncWaiting(runs: readonly Run[]): string | null {
  const build = runs.find((r) => r.step === "build" && r.links.pullRequest);
  const state = build?.prSync;
  if (!state?.waiting) return null;
  // Unchecked (past the per-tick cap) and builds-off waits hold no veto, but are still news.
  const shown = state.pendingSince || state.waiting === "pr_cap" || state.waiting === "builds_off";
  return shown ? SYNC_WAIT_WORDS[state.waiting] : null;
}

function ordinal(n: number): string {
  const tens = n % 100;
  const suffix = tens >= 11 && tens <= 13 ? "th" : (["th", "st", "nd", "rd"][n % 10] ?? "th");
  return `${n}${suffix}`;
}

function list(keys: string[]): string {
  return keys.length === 1
    ? keys[0]!
    : `${keys.slice(0, -1).join(", ")} and ${keys[keys.length - 1]}`;
}

/** The latest `pr_linked` event's pull request (events are oldest first). */
export function latestPullRequest(
  events: readonly TicketEvent[],
): Pick<PullRequestLink, "number" | "state"> | null {
  const e = events.findLast((e) => e.kind === "pr_linked");
  const { number, state } = e?.data ?? {};
  if (typeof number !== "number") return null;
  return state === "open" || state === "closed" || state === "merged" ? { number, state } : null;
}

/**
 * Blockers that are not finished yet (Done or Cancelled), as tickets on this board. Entries are
 * keys, or ids written before AI-96; a blocker in another project isn't on the board.
 */
export function openBlockers(ticket: Ticket, byId: ReadonlyMap<string, Ticket>): Ticket[] {
  const find = (ref: string) => byId.get(ref) ?? [...byId.values()].find((t) => t.key === ref);
  return ticket.blockedBy
    .map(find)
    .filter((t): t is Ticket => !!t && t.stage !== "done" && t.stage !== "cancelled");
}

/** Keys of the blockers not finished yet. */
export function openBlockerKeys(ticket: Ticket, tickets: readonly Ticket[]): string[] {
  return openBlockers(ticket, new Map(tickets.map((t) => [t.id, t]))).map((b) => b.key);
}

/**
 * Place among the unblocked Ready tickets by rank (ADR-0058: order is priority), so 1 is the
 * card the board marks "Next". Null outside Ready or while blocked.
 */
export function queuePosition(ticket: Ticket, tickets: readonly Ticket[]): number | null {
  if (ticket.stage !== "ready") return null;
  const byId = new Map(tickets.map((t) => [t.id, t]));
  const queue = tickets
    .filter((t) => t.stage === "ready" && !t.archived && openBlockers(t, byId).length === 0)
    .sort((a, b) => compareRanks(a.rank, b.rank));
  const i = queue.findIndex((t) => t.id === ticket.id);
  return i === -1 ? null : i + 1;
}

const RUN_VERBS: Record<RunStep, string> = {
  "architecture-review": "Reviewing the architecture",
  "brief-chat": "Chatting about the brief",
  build: "Building",
  chat: "Chatting with Andy Intelligence",
  "design-review": "Reviewing the design",
  "draft-brief": "Drafting the brief",
  "epic-chat": "Drafting an epic's tickets",
  "first-fill": "Drafting empty sections",
  fix: "Fixing failed checks",
  ideate: "Shaping an idea",
  "ideate-chat": "Chatting about an idea",
  improve: "Proposing weekly fixes",
  integrate: "Running the e2e command",
  "live-check": "Checking what happened",
  "merged-pr-audit": "Auditing merged PRs",
  "milestone-chat": "Interviewing about a milestone",
  "milestone-review": "Reviewing a milestone",
  plan: "Planning",
  "plan-chat": "Chatting about the plan",
  "plan-epic": "Drafting tickets",
  "plan-project": "Planning the project",
  "preview-check": "Checking the preview",
  "product-review": "Reviewing the product",
  refine: "Refining",
  "refine-chat": "Chatting about a ticket",
  review: "Reviewing",
  scout: "Checking models",
  summarize: "Summarizing",
  "summary-chat": "Writing the weekly summary",
  sync: "Updating from main",
  verify: "Checking the deploy",
};

/**
 * "Refining · 3 min" while running; "Refine queued · 2 hours" before it starts (`durationText`);
 * "Refine waiting for a GitHub runner · 12 min" while its job is queued on GitHub (AI-1495).
 */
export function runLabel(run: NonNullable<TicketSummary["run"]>, now: number): string {
  const waits = waitsForRunner(run);
  const since = (waits ? run.runnerWaitSince : run.startedAt) ?? run.createdAt;
  const min = since ? Math.max(0, Math.floor((now - Date.parse(since)) / 60_000)) : null;
  const step = `${run.step[0]!.toUpperCase()}${run.step.slice(1)}`;
  const what = waits
    ? `${step} ${WAITING_FOR_RUNNER}`
    : run.status === "queued"
      ? `${step} queued`
      : RUN_VERBS[run.step];
  return min === null ? what : `${what} · ${durationText(min)}`;
}

/** What a ticket's status line is computed from; the UI and MCP read the same four things. */
export interface TicketFacts {
  /** The ticket's project, for blockers and its place in the queue. */
  tickets: readonly Ticket[];
  openQuestions: number;
  /** The ticket's runs, newest first. */
  runs: readonly Run[];
  /** The ticket's history, oldest first. */
  events: readonly TicketEvent[];
  /** Who does the work (ADR-0082); undefined until it loads. */
  worker?: Worker | undefined;
  /** The project's in-flight view (ADR-0080); undefined until it loads. */
  inFlight?: readonly InFlightRun[] | undefined;
  /** The oldest open question's line (AI-73); only the digest passes it. */
  questionLine?: string | null;
  /** Why its milestone holds it (`ticketMilestoneHold`, AI-306); only MCP `status` passes it. */
  milestoneHold?: string | null;
  /** What its open PR waits on (AI-549); the ticket page and MCP `status` pass it. */
  prWait?: Pick<PrWait, "kind" | "text"> | null;
  /**
   * The project's largest auto-build size while auto-build is on (AI-725); null or absent: no
   * limit, or auto-build is off. The ticket page and MCP `status` pass it.
   */
  autoBuildMaxSize?: Size | null;
}

const SYNC_STOP_FILES = 3;

/**
 * "sync with main stopped on a conflict in a.ts, b.ts" when the newest sync run of the ticket's
 * newest build stopped (AI-72); null otherwise. `runs` is newest first.
 */
export function syncStopped(runs: readonly Run[]): string | null {
  const sync = runs.find((r) => r.step === "sync" && r.syncRun?.outcome != null);
  const outcome = sync?.syncRun?.outcome;
  if (outcome !== "conflict_unresolved" && outcome !== "checks_failed") return null;
  // A newer build (a rework) opened another PR: that stop belongs to the old one.
  const build = runs.find((r) => r.step === "build");
  // A session PR's sync (AI-715) has no build run; a newer build's PR is a different PR anyway.
  const syncBuild = sync!.syncRun!.buildRunId;
  if (build && syncBuild !== null && build.id !== syncBuild) return null;
  const files = sync!.syncRun!.conflictFiles;
  const named =
    files.length === 0
      ? ""
      : ` in ${files.slice(0, SYNC_STOP_FILES).join(", ")}${files.length > SYNC_STOP_FILES ? ", …" : ""}`;
  return outcome === "conflict_unresolved"
    ? `update from main stopped on a conflict${named}`
    : `update from main stopped: checks failed after the merge${named}`;
}

const FAILED_TASK_LINE_MAX = 200;

/** "the build task failed: <reason>" for a ticket a failed task flagged (ADR-0177), else null. */
function failedTaskLine(ticket: Ticket): string | null {
  const advice = needsYouAdvice(ticket);
  if (!advice) return null;
  const line = adviceLine(advice);
  const cut = line.length > FAILED_TASK_LINE_MAX ? `${line.slice(0, FAILED_TASK_LINE_MAX)}…` : line;
  return `${cut[0]!.toLowerCase()}${cut.slice(1)}`;
}

/** How many held gaps the ticket has (AI-75); null when none. */
function heldLine(ticket: Ticket): { count: number } | null {
  const count = heldGaps(ticket).length;
  return count === 0 ? null : { count };
}

/** One ticket's status line: the UI's story panel and MCP `status` both call this (AI-40). */
export function ticketStatusLine(ticket: Ticket, facts: TicketFacts, now: Date) {
  return statusLine(
    {
      stage: ticket.stage,
      archived: ticket.archived,
      needsAttention: ticket.needsAttention,
      dorMet: ticket.dorStatus === "met",
      upNext: ticket.upNextRank !== null,
      openQuestions: facts.openQuestions,
      run: facts.runs.find((r) => ACTIVE_RUN_STATUSES.includes(r.status)) ?? null,
      pr: latestPullRequest(facts.events),
      blockedBy: openBlockerKeys(ticket, facts.tickets),
      queuePosition: queuePosition(ticket, facts.tickets),
      worker: facts.worker,
      overlaps: ticket.stage === "ready" ? overlappingKey(ticket, facts.inFlight ?? []) : null,
      syncStopped: syncStopped(facts.runs),
      failedTask: failedTaskLine(ticket),
      queued: ticket.queuedStep,
      syncWaiting: syncWaiting(facts.runs),
      questionLine: facts.questionLine ?? null,
      held: heldLine(ticket),
      milestoneHold: facts.milestoneHold ?? null,
      epic: ticket.type === "epic",
      prWait: facts.prWait ?? null,
      verification: ticket.verification,
      sizeHold:
        ticket.stage === "ready" && ticket.type !== "epic"
          ? sizeHoldText(ticket, facts.autoBuildMaxSize)
          : null,
      deniedHold:
        facts.worker === undefined || facts.worker === "agent"
          ? deniedHold(ticket, epicOf(ticket, facts.tickets))
          : null,
    },
    now,
  );
}
