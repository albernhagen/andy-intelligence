import {
  STALL_ACTED_READ_MAX,
  STALL_STEP_WORDS as STEP_WORDS,
  type CodeHost,
  type MergeQueueStore,
  type Project,
  type PullRequest,
  type Run,
  type RunStore,
  type Stall,
  type StallAction,
  type StallStep,
  type StallStore,
  type Ticket,
  type WorkTracker,
} from "@andy/contracts";
import { linkedPullRequest } from "./linked-pull-request";
import { ladderHolds } from "./stall-ladder";
import { flagForAndy, flagStartFailed } from "./needs-you-reason";
import { isNonSessionOwnerTicket, isOwnerTicket } from "./pr-owner-tickets";
import type { MainRedHold } from "./main-red-hold";
import type { PlatformFixes } from "./platform-fixes";
import { isPlatformUpdateBug } from "./platform-update-prs";
import type { RunService } from "./runs";
import { isSyncBranch, type SyncRuns } from "./sync-runs";
import { isSessionHeld } from "./worker";

/**
 * The stall repair (AI-988): after each project's stall check, something moves each open stall.
 * It starts the matching automatic step through the existing paths, or files a platform fix:
 *
 * - In progress with no PR: its refine again when its newest task was a refine, else its build
 *   (`RunService.start`, the dispatchers' own start, so the per-ticket caps hold).
 * - An open PR: an update from main on it (`SyncRuns.updateOwnedPr`, with that path's own caps
 *   and branch rules).
 * - Anything else (Ready for review or Verifying with no PR): no step fits, and no platform fix
 *   can move it either, so it is flagged Needs-you at once (AI-1162). AI-1323: an open PR the
 *   ticket links counts as its PR, even when no agent task of its own opened it (an owner ticket).
 * - AI-1323: an owner ticket of a bot's or the App's PR gets no update from main (the unowned PR
 *   sweep works that PR), so it is flagged on its PR; one blocked by a platform bug its red
 *   update PR filed records that it waits on it and stays out of Needs-you.
 *
 * - AI-1566: a PR that fails only what the default branch fails too waits for main's own fix:
 *   nothing starts and nothing is flagged.
 *
 * At the daily start cap a stall just waits for the next check, with a WARN log (AI-1333); a cut
 * acted-stalls read can't be counted, so it files or flags. When no step fits or
 * the start is refused, it files or
 * reuses a platform fix with the evidence (`PlatformFixes.stalled`: same dedupe and daily cap)
 * and the ticket waits on it. Past that fix cap it flags the ticket Needs-you with the plan in the
 * note, under the cause whose action settles it (`flag`). An agent PR's stall never files a fix:
 * its own fix and update tasks move it, so it is flagged (`stalled`, Open PR) instead. A start is
 * recorded on the stall before it is made, so it always holds its cooldown and counts toward the
 * daily cap. The sync step reads the PR the ticket links, in its own repo. Every outcome is recorded on the stall
 * (`Stall.action`), which the dashboard and the daily digest show.
 *
 * AI-1065: with the repair ladder on (`stall-ladder.ts`), a stall with an open PR is the ladder's
 * until all its steps have run, or none was recorded for `LADDER_HOLD_MS` (the ladder can't reach
 * it); only then does this repair start, file or flag anything for it.
 *
 * Caps (ADR-0191): at most `STALL_STARTS_DAILY_CAP` automatic starts per project per rolling 24
 * hours; nothing more for the same ticket within `STALL_COOLDOWN_MS` of its last action; at most
 * `STALL_REPAIR_MAX` stalls handled per project per check (the rest wait for the next hour). A
 * ticket already in Needs-you waits for Andy: it is recorded, never started.
 */

/** Automatic starts the stall repair makes per project per rolling 24 hours (ADR-0191). */
export const STALL_STARTS_DAILY_CAP = 3;
/** How long after its last action a stall gets nothing more: one day. */
export const STALL_COOLDOWN_MS = 24 * 3_600_000;
/** Stalls one project's repair handles per check (ADR-0191: reads and writes per stall). */
export const STALL_REPAIR_MAX = 5;

const DAY_MS = 24 * 3_600_000;
/** Blockers of one owner ticket read when looking for its platform update bug (ADR-0191). */
const MAX_BLOCKERS_READ = 5;
const CLOSED = new Set(["done", "cancelled"]);

export interface StallRepairDeps {
  tracker: Pick<
    WorkTracker,
    "getTicket" | "getTicketByKey" | "updateTicket" | "addComment" | "listEvents"
  >;
  stalls: Pick<StallStore, "listOpen" | "setAction" | "listActedSince">;
  runs: Pick<RunService, "start">;
  runStore: Pick<RunStore, "listForTicket">;
  /** Reads a stalled PR for its update from main; null: no PR step fits. */
  host: Pick<CodeHost, "getPullRequest"> | null;
  syncs: Pick<SyncRuns, "updateOwnedPr"> | null;
  /**
   * AI-1251: reads a repo's merge queue, so an agent PR waiting there is flagged as queued, with
   * its position, not as a refused update from main. Absent or null: the queue isn't read.
   */
  queue?: Pick<MergeQueueStore, "get"> | null;
  /** Files the platform fix; null: past every cap the ticket is flagged instead. */
  fixer: Pick<PlatformFixes, "stalled"> | null;
  /**
   * AI-1065: the repair ladder runs on stalls with an open PR. Such a stall gets nothing here,
   * no start and no flag, until every ladder step has run on it or the hold runs out.
   */
  ladder?: boolean;
  /**
   * AI-1323: the platform's own project (`ai`), where a red platform update PR files its bug. An
   * owner ticket blocked by an open one of those bugs waits on it. Absent: no ticket waits.
   */
  platformProjectId?: string;
  /**
   * AI-1497: whether the 90% stop on new builds (AI-849) holds the project, read before a build
   * starts: the stall check waits only from the project's own pause level, which can be higher.
   */
  buildsHeld?: (projectId: string) => Promise<boolean>;
  /**
   * AI-1566: whether the ticket's open PR fails only what the default branch fails too
   * (`MainRedHold`): main's own fix moves it, so nothing starts and Andy isn't asked. Absent: never.
   */
  waitsOnMain?: MainRedHold["waitsOnMain"];
  now: () => Date;
}

function log(severity: "INFO" | "WARNING" | "ERROR", message: string, fields: object = {}) {
  console.log(JSON.stringify({ severity, message, component: "stall-repair", ...fields }));
}

const errorText = (err: unknown) =>
  (err instanceof Error ? err.message : String(err)).slice(0, 200);

/** The automatic step that fits the stall, from its ticket's agent tasks (newest first). */
export function stallStep(
  stall: Pick<Stall, "stage" | "prNumber">,
  runs: readonly Pick<Run, "step">[],
): StallStep | null {
  if (stall.prNumber !== null) return "sync";
  if (stall.stage !== "in_progress") return null;
  return runs[0]?.step === "refine" ? "refine" : "build";
}

/** The stall is in its cooldown: something was done about it within `STALL_COOLDOWN_MS`. */
export const inCooldown = (stall: Pick<Stall, "action">, now: Date): boolean =>
  stall.action !== null && now.getTime() - Date.parse(stall.action.at) < STALL_COOLDOWN_MS;

type ActionOf = (kind: StallAction["kind"], step: StallStep | null, note: string) => StallAction;

/**
 * A start that didn't happen: why, whether no automatic step can ever take it (agent PRs), and
 * whether `why` is the whole reason rather than why the step was refused (AI-1251: a queued PR).
 */
interface Refusal {
  why: string;
  never: boolean;
  whole?: boolean;
}

export class StallRepair {
  constructor(private readonly deps: StallRepairDeps) {}

  /**
   * Acts on the project's open stalls; the actions it recorded. `may`: false once the caller is
   * out of time; the stalls left wait for the next check. Never throws.
   */
  async project(project: Project, may: () => boolean = () => true): Promise<StallAction[]> {
    if (project.paused || !project.buildEnabled) return [];
    const now = this.deps.now();
    let open: Stall[];
    let startsToday: number;
    let cut: boolean;
    try {
      const since = new Date(now.getTime() - DAY_MS).toISOString();
      const [stalls, acted] = await Promise.all([
        this.deps.stalls.listOpen(project.id),
        this.deps.stalls.listActedSince(project.id, since),
      ]);
      open = stalls;
      // A read cut at its cap can't rule out more starts: count the day as used (fail closed).
      cut = acted.length >= STALL_ACTED_READ_MAX;
      startsToday = cut
        ? STALL_STARTS_DAILY_CAP
        : acted.filter((s) => s.action?.kind === "started").length;
    } catch (err) {
      log("ERROR", "stall repair read failed", { projectId: project.id, error: errorText(err) });
      return [];
    }
    const due = open
      .filter((s) => !inCooldown(s, now))
      // AI-1065: while the ladder works a PR stall, nothing is raised to Andy.
      .filter((s) => !this.deps.ladder || s.prNumber === null || !ladderHolds(s, now))
      .sort((a, b) => a.firstSeenAt.localeCompare(b.firstSeenAt))
      .slice(0, STALL_REPAIR_MAX);
    const done: StallAction[] = [];
    for (const [i, stall] of due.entries()) {
      if (!may()) {
        log("WARNING", "stall repair out of time", { projectId: project.id, left: due.length - i });
        break;
      }
      // A tried start counts toward the cap even if what follows fails (fail closed).
      const made = { tried: false };
      try {
        const action = await this.repair(
          project,
          stall,
          startsToday < STALL_STARTS_DAILY_CAP ? null : cut ? "cut" : "cap",
          () => {
            made.tried = true;
          },
        );
        if (!action) continue;
        // A start is recorded before it is made (`repair`); anything else is recorded here.
        if (action.kind !== "started") {
          await this.deps.stalls.setAction(project.id, stall.ticketId, action);
        }
        done.push(action);
        log("INFO", "stall repaired", { projectId: project.id, ticket: stall.ticketKey, action });
      } catch (err) {
        log("ERROR", "stall repair failed", {
          projectId: project.id,
          ticket: stall.ticketKey,
          error: errorText(err),
        });
      } finally {
        if (made.tried) startsToday++;
      }
    }
    return done;
  }

  /**
   * One stall's action; null when its ticket is gone or closed. A start is recorded on the stall
   * before it is made, so a failed write starts nothing and a made start always holds its
   * cooldown and counts toward the daily cap. `tried`: called once that record is written.
   */
  private async repair(
    project: Project,
    recorded: Stall,
    blocked: "cap" | "cut" | null,
    tried: () => void,
  ): Promise<StallAction | null> {
    const at = this.deps.now();
    const action: ActionOf = (kind, step, note) => ({
      kind,
      step,
      fixKey: null,
      note: note.slice(0, 300),
      at: at.toISOString(),
    });
    const ticket = await this.deps.tracker.getTicket(project.id, recorded.ticketId);
    if (!ticket || ticket.archived || CLOSED.has(ticket.stage)) return null;
    if (ticket.needsAttention) {
      return action("flagged", null, "Already waits in Needs-you, so nothing starts on its own.");
    }
    // AI-1267: a session builds it by hand; no restart, and nothing is raised to Andy.
    if (isSessionHeld(ticket)) return null;
    // AI-1323: a PR's owner ticket waits on the platform bug its red PR filed (`platform-update-prs.ts`).
    const waitsOn = isOwnerTicket(ticket) ? await this.platformBug(ticket) : null;
    if (waitsOn) {
      const note = `Its PR waits on ${waitsOn}, filed in the platform's project.`;
      return { ...action("filed", null, note), fixKey: waitsOn };
    }
    const stall = await this.withLinkedPr(project, ticket, recorded);
    if (await this.waitsOnMain(project, ticket, stall.prNumber)) return null;
    const runs = await this.deps.runStore.listForTicket(project.id, ticket.id);
    const step = stallStep(stall, runs);
    let why: string;
    if (!step) {
      // Ready for review or Verifying with no PR: a platform fix can't move it (AI-1162), so
      // Andy gets the flag at once, with the move out of the stage as its action.
      why = "no automatic step fits a ticket in this stage with no PR";
      return this.flag(ticket, stall, step, why, action);
    } else if (await this.waitsForReset(project, stall, step, blocked)) {
      return null;
    } else if (blocked === "cut") {
      // The acted-stalls read was cut, so the day's starts can't be counted and may never clear:
      // someone must see it, so it files or flags as before.
      why = `the day's automatic starts can't be counted (over ${STALL_ACTED_READ_MAX} acted stalls)`;
    } else {
      const started = action("started", step, `Started its ${STEP_WORDS[step]}: nothing moved it.`);
      await this.deps.stalls.setAction(project.id, stall.ticketId, started);
      tried();
      const refused = await this.start(project, ticket, stall, step);
      if (refused === null) return started;
      why = refused.whole ? refused.why : `its ${STEP_WORDS[step]} was refused: ${refused.why}`;
      if (refused.never) return this.flag(ticket, stall, step, why, action);
    }
    return this.fileOrFlag(ticket, stall, step, why, action);
  }

  /**
   * Whether the start waits for something that clears on its own: the daily start cap as starts
   * age out of the 24 hours (AI-1333), or the 90% stop on new builds when the quota window resets
   * (AI-1497). No platform fix can change either, so nothing is recorded and the next check tries
   * again.
   */
  private async waitsForReset(
    project: Project,
    stall: Stall,
    step: StallStep,
    blocked: "cap" | "cut" | null,
  ): Promise<boolean> {
    const fields = { projectId: project.id, ticket: stall.ticketKey };
    if (blocked === "cap") {
      log("WARNING", "stall start waits: daily cap reached", {
        ...fields,
        cap: STALL_STARTS_DAILY_CAP,
      });
      return true;
    }
    if (step !== "build" || !(await this.deps.buildsHeld?.(project.id))) return false;
    log("INFO", "stall start waits: quota stops new builds", fields);
    return true;
  }

  /** AI-1566: the PR waits for main's own fix; nothing is recorded, the next check looks again. */
  private async waitsOnMain(project: Project, ticket: Ticket, pr: number | null) {
    if (pr === null || !(await this.deps.waitsOnMain?.(project, ticket, pr))) return false;
    log("INFO", "stalled PR waits for main's fix", {
      projectId: project.id,
      ticket: ticket.key,
      pr,
    });
    return true;
  }

  /** AI-1323: the key of an open platform update bug the owner ticket is blocked by, else null. */
  private async platformBug(ticket: Ticket): Promise<string | null> {
    const platform = this.deps.platformProjectId;
    if (!platform) return null;
    for (const key of ticket.blockedBy.slice(0, MAX_BLOCKERS_READ)) {
      const bug = await this.deps.tracker.getTicketByKey(platform, key);
      if (bug && !bug.archived && !CLOSED.has(bug.stage) && isPlatformUpdateBug(bug)) return key;
    }
    return null;
  }

  /**
   * AI-1323: the stall with the open PR its ticket links, when no agent task of its own named one
   * (an owner ticket's PR), so it is never judged as having no PR. In progress keeps its build.
   */
  private async withLinkedPr(project: Project, ticket: Ticket, stall: Stall): Promise<Stall> {
    if (stall.prNumber !== null || stall.stage === "in_progress") return stall;
    const linked = linkedPullRequest(
      await this.deps.tracker.listEvents(project.id, ticket.id),
      project.repos,
    );
    return linked?.state === "open" ? { ...stall, prNumber: linked.number } : stall;
  }

  /** Starts the step; null when it started, else the refusal. */
  private async start(
    project: Project,
    ticket: Ticket,
    stall: Stall,
    step: StallStep,
  ): Promise<Refusal | null> {
    const refused = (why: string, never = false): Refusal => ({ why, never });
    try {
      if (step !== "sync") {
        await this.deps.runs.start(project.id, ticket.id, step);
        return null;
      }
      return await this.startSync(project, ticket, stall);
    } catch (err) {
      return refused(errorText(err));
    }
  }

  /** An update from main on the stall's PR; null when it started, else the refusal. */
  private async startSync(project: Project, ticket: Ticket, stall: Stall): Promise<Refusal | null> {
    const refused = (why: string, never = false): Refusal => ({ why, never });
    if (!this.deps.host || !this.deps.syncs || stall.prNumber === null) {
      return refused("updates from main aren't available here");
    }
    // The PR the ticket links, in its own repo: a number alone is ambiguous across repos.
    const linked = linkedPullRequest(
      await this.deps.tracker.listEvents(project.id, ticket.id),
      project.repos,
    );
    const repo = linked && repoOfLink(project, linked.url);
    if (!linked || !repo || linked.number !== stall.prNumber) {
      return refused(`PR #${stall.prNumber} isn't the PR the ticket links`);
    }
    const pr = await this.deps.host.getPullRequest(repo, stall.prNumber);
    if (!pr) return refused(`PR #${stall.prNumber} couldn't be read`);
    // AI-1323: the unowned PR sweep works a bot's or the App's PR; no update from main takes it.
    if (isNonSessionOwnerTicket(ticket)) {
      return refused("the unowned PR sweep works this PR, not an update from main", true);
    }
    // An agent PR's own fix and update tasks move it; an update from main never takes it.
    if (pr.headRef.startsWith("agent/")) {
      const queued = await this.queuedAt(repo, stall.prNumber);
      if (queued) return { ...refused(queued, true), whole: true };
      return refused("an agent PR gets no update from main here", true);
    }
    // A PR no update from main may take is Andy's to settle: a platform fix can't change it.
    const blocked = updateBlock(pr);
    if (blocked) return refused(blocked, true);
    const run = await this.deps.syncs.updateOwnedPr(project, ticket, pr);
    return run
      ? null
      : refused("only an open session PR gets an update from main, within its daily cap");
  }

  /**
   * AI-1251: where the PR waits in its repo's merge queue, in words (its position and what it
   * last waited on); null when it isn't queued or the queue can't be read.
   */
  private async queuedAt(repo: string, number: number): Promise<string | null> {
    if (!this.deps.queue) return null;
    try {
      const { entries } = await this.deps.queue.get(repo.toLowerCase());
      const entry = entries.find((e) => e.number === number);
      if (!entry) return null;
      const waits = entry.lastNote ? `, last waiting on ${entry.lastNote}` : "";
      const at = `position ${entries.indexOf(entry) + 1} of ${entries.length}`;
      return `PR #${number} waits in the merge queue (${at}${waits})`;
    } catch (err) {
      log("WARNING", "stall repair couldn't read the merge queue", {
        repo,
        pr: number,
        error: errorText(err),
      });
      return null;
    }
  }

  /** Files or reuses a platform fix the ticket waits on; past its cap, flags the ticket. */
  private async fileOrFlag(
    ticket: Ticket,
    stall: Stall,
    step: StallStep | null,
    why: string,
    action: ActionOf,
  ): Promise<StallAction> {
    const evidence = {
      stage: stall.stage,
      prNumber: stall.prNumber,
      idleSince: stall.idleSince,
      why,
    };
    const fixKey = this.deps.fixer ? await this.deps.fixer.stalled(ticket, evidence) : null;
    if (fixKey) {
      return { ...action("filed", step, `Nothing could start: ${why}.`), fixKey };
    }
    return this.flag(ticket, stall, step, why, action);
  }

  /**
   * Flags the ticket Needs-you with a plan, under the cause whose action settles it: its PR
   * (`stalled`), a capped refine or build to start again (`start_failed`), or a move out of
   * Verifying or Ready for review when no step fits.
   */
  private async flag(
    ticket: Ticket,
    stall: Stall,
    step: StallStep | null,
    why: string,
    action: ActionOf,
  ): Promise<StallAction> {
    // No step fits (`step` null): no fix was tried, so the cap isn't the reason.
    const capNote = step !== null ? " No platform fix was filed (its daily cap is reached)." : "";
    const head = `Needs you: nothing moved this ticket since ${stall.idleSince}, and nothing could start on its own: ${why}.`;
    const at = this.deps.now();
    if (stall.prNumber !== null) {
      await flagForAndy(
        this.deps.tracker,
        ticket,
        "stalled",
        `${head} Plan: open PR #${stall.prNumber} and settle what holds it: merge it, push a fix, or close it.`,
        at,
      );
    } else if (step === "refine" || step === "build") {
      await flagStartFailed(
        this.deps.tracker,
        ticket,
        `${head}${capNote} Plan: start its ${step} again here, or open its task log and settle what holds it.`,
        at,
        { start: { refusedBy: "cap", step } },
      );
    } else {
      await flagForAndy(
        this.deps.tracker,
        ticket,
        stall.stage === "verifying" ? "verifying_stuck" : "review_no_pr",
        `${head}${capNote} Plan: if its work is done, move it to Done; if not, move it back to In progress.`,
        at,
      );
    }
    return action("flagged", step, `Flagged in Needs-you: ${why}.`);
  }
}

/** The project repo a PR link points into, else undefined. */
function repoOfLink(project: Project, url: string): string | undefined {
  return project.repos.find((r) =>
    url.toLowerCase().startsWith(`https://github.com/${r.toLowerCase()}/pull/`),
  );
}

/**
 * Why `SyncRuns.updateOwnedPr` will never take this PR, in words, else null (AI-1329). Mirrors
 * `isSessionPr` (`sync-runs.ts`) with a reason per condition. A paused project or one with builds
 * off never reaches here: `project()` returns first, so those need no reason.
 */
function updateBlock(pr: PullRequest): string | null {
  if (pr.state !== "open") return `PR #${pr.number} isn't open`;
  if (pr.draft) return `PR #${pr.number} is a draft: take it out of draft`;
  if (pr.fromFork) return `PR #${pr.number} is from a fork`;
  if (!pr.intoDefaultBranch) return `PR #${pr.number} is not into the default branch`;
  if (!isSyncBranch(pr.headRef)) {
    return `PR #${pr.number}'s branch ${pr.headRef} isn't a session branch (KEY-1/name or claude/name)`;
  }
  return null;
}
