import {
  STALL_ACTED_READ_MAX,
  STALL_STEP_WORDS as STEP_WORDS,
  type CodeHost,
  type Project,
  type Run,
  type RunStore,
  type Stall,
  type StallAction,
  type StallStep,
  type StallStore,
  type Ticket,
  type WorkTracker,
} from "@andy/contracts";
import { flagStartFailed } from "./needs-you-reason";
import type { PlatformFixes } from "./platform-fixes";
import type { RunService } from "./runs";
import type { SyncRuns } from "./sync-runs";

/**
 * The stall repair (AI-988): after each project's stall check, something moves each open stall.
 * It starts the matching automatic step through the existing paths, or files a platform fix:
 *
 * - In progress with no PR: its refine again when its newest task was a refine, else its build
 *   (`RunService.start`, the dispatchers' own start, so the per-ticket caps hold).
 * - An open PR: an update from main on it (`SyncRuns.updateOwnedPr`, with that path's own caps
 *   and branch rules).
 * - Anything else (Ready for review or Verifying with no PR): no step fits.
 *
 * When no step fits, the start is refused, or the project's daily cap is reached, it files or
 * reuses a platform fix with the evidence (`PlatformFixes.stalled`: same dedupe and daily cap)
 * and the ticket waits on it. Past that fix cap it flags the ticket Needs-you (`start_failed`,
 * refused by a cap) with the plan in the note. Every outcome is recorded on the stall
 * (`Stall.action`), which the dashboard and the daily digest show.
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

export interface StallRepairDeps {
  tracker: Pick<WorkTracker, "getTicket" | "updateTicket" | "addComment">;
  stalls: Pick<StallStore, "listOpen" | "setAction" | "listActedSince">;
  runs: Pick<RunService, "start">;
  runStore: Pick<RunStore, "listForTicket">;
  /** Reads a stalled PR for its update from main; null: no PR step fits. */
  host: Pick<CodeHost, "getPullRequest"> | null;
  syncs: Pick<SyncRuns, "updateOwnedPr"> | null;
  /** Files the platform fix; null: past every cap the ticket is flagged instead. */
  fixer: Pick<PlatformFixes, "stalled"> | null;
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

export class StallRepair {
  constructor(private readonly deps: StallRepairDeps) {}

  /** Acts on the project's open stalls; the actions it recorded. Never throws. */
  async project(project: Project): Promise<StallAction[]> {
    if (project.paused || !project.buildEnabled) return [];
    const now = this.deps.now();
    let open: Stall[];
    let startsToday: number;
    try {
      const since = new Date(now.getTime() - DAY_MS).toISOString();
      const [stalls, acted] = await Promise.all([
        this.deps.stalls.listOpen(project.id),
        this.deps.stalls.listActedSince(project.id, since),
      ]);
      open = stalls;
      // A read cut at its cap can't rule out more starts: count the day as used (fail closed).
      startsToday =
        acted.length >= STALL_ACTED_READ_MAX
          ? STALL_STARTS_DAILY_CAP
          : acted.filter((s) => s.action?.kind === "started").length;
    } catch (err) {
      log("ERROR", "stall repair read failed", { projectId: project.id, error: errorText(err) });
      return [];
    }
    const due = open
      .filter((s) => !inCooldown(s, now))
      .sort((a, b) => a.firstSeenAt.localeCompare(b.firstSeenAt))
      .slice(0, STALL_REPAIR_MAX);
    const done: StallAction[] = [];
    for (const stall of due) {
      try {
        const action = await this.repair(project, stall, startsToday < STALL_STARTS_DAILY_CAP);
        if (!action) continue;
        await this.deps.stalls.setAction(project.id, stall.ticketId, action);
        if (action.kind === "started") startsToday++;
        done.push(action);
        log("INFO", "stall repaired", { projectId: project.id, ticket: stall.ticketKey, action });
      } catch (err) {
        log("ERROR", "stall repair failed", {
          projectId: project.id,
          ticket: stall.ticketKey,
          error: errorText(err),
        });
      }
    }
    return done;
  }

  /** One stall's action; null when its ticket is gone or closed. */
  private async repair(
    project: Project,
    stall: Stall,
    mayStart: boolean,
  ): Promise<StallAction | null> {
    const at = this.deps.now();
    const action = (kind: StallAction["kind"], step: StallStep | null, note: string) => ({
      kind,
      step,
      fixKey: null,
      note: note.slice(0, 300),
      at: at.toISOString(),
    });
    const ticket = await this.deps.tracker.getTicket(project.id, stall.ticketId);
    if (!ticket || ticket.archived || ticket.stage === "done" || ticket.stage === "cancelled") {
      return null;
    }
    if (ticket.needsAttention) {
      return action("flagged", null, "Already waits in Needs-you, so nothing starts on its own.");
    }
    const runs = await this.deps.runStore.listForTicket(project.id, ticket.id);
    const step = stallStep(stall, runs);
    let why: string;
    if (!step) {
      why = "no automatic step fits a ticket in this stage with no PR";
    } else if (!mayStart) {
      why = `the daily cap of ${STALL_STARTS_DAILY_CAP} automatic stall starts is reached`;
    } else {
      const refused = await this.start(project, ticket, stall, step);
      if (refused === null) {
        return action("started", step, `Started its ${STEP_WORDS[step]}: nothing moved it.`);
      }
      why = `its ${STEP_WORDS[step]} was refused: ${refused}`;
    }
    return this.fileOrFlag(ticket, stall, step, why, action);
  }

  /** Starts the step; null when it started, else the refusal in a few words. */
  private async start(
    project: Project,
    ticket: Ticket,
    stall: Stall,
    step: StallStep,
  ): Promise<string | null> {
    try {
      if (step !== "sync") {
        await this.deps.runs.start(project.id, ticket.id, step);
        return null;
      }
      const repo = project.repos[0];
      if (!this.deps.host || !this.deps.syncs || !repo || stall.prNumber === null) {
        return "updates from main aren't available here";
      }
      const pr = await this.deps.host.getPullRequest(repo, stall.prNumber);
      if (!pr) return `PR #${stall.prNumber} couldn't be read`;
      const run = await this.deps.syncs.updateOwnedPr(project, ticket, pr);
      return run ? null : "only an open session PR gets an update from main, within its daily cap";
    } catch (err) {
      return errorText(err);
    }
  }

  /** Files or reuses a platform fix the ticket waits on; past its cap, flags the ticket. */
  private async fileOrFlag(
    ticket: Ticket,
    stall: Stall,
    step: StallStep | null,
    why: string,
    action: (kind: StallAction["kind"], step: StallStep | null, note: string) => StallAction,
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
    const restart = step === "refine" ? "refine" : "build";
    await flagStartFailed(
      this.deps.tracker,
      ticket,
      `Needs you: nothing moved this ticket since ${stall.idleSince}, and nothing could start on its own: ${why}. No platform fix was filed (its daily cap is reached, or this ticket is one). Plan: start its ${restart} again here, or open its PR or task log and settle what holds it.`,
      this.deps.now(),
      { start: { refusedBy: "cap", step: restart } },
    );
    return action("flagged", step, `Flagged in Needs-you: ${why}.`);
  }
}
