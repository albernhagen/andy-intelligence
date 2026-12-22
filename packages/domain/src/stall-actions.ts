import type {
  NeedsYouCause,
  Project,
  Run,
  RunStore,
  Stall,
  StallAction,
  StallStep,
  StallStore,
  Ticket,
  WorkTracker,
} from "@andy/contracts";
import { flagForAndy } from "./needs-you-reason";
import type { PlatformFixes } from "./platform-fixes";
import type { StallEvidence } from "./stall-fixes";

/**
 * What the stall check does about each stall (AI-988, after AI-987 finds them). For each open
 * stall past its cooldown it starts the matching automatic step through the paths that already
 * start it (`StallStarter`: the build and refine starts, the update from main of an open PR).
 * When no step fits, the project's daily start cap is reached, or the start is refused, it files
 * or reuses a platform ticket with the evidence (`PlatformFixes.stalled`), flagged for Andy with
 * the plan, and the stalled ticket waits on it. Past that ticket's own daily cap, the stalled
 * ticket itself is flagged for Andy with the plan. Each outcome is recorded on the stall
 * (`Stall.action`), which the dashboard and the daily digest show.
 *
 * Caps (ADR-0191): at most `STALL_STARTS_DAILY_CAP` starts per project per rolling 24 hours; one
 * action per stall per `STALL_ACTION_COOLDOWN_MS` (kept when the stall closes and comes back);
 * at most `STALL_ACTIONS_MAX_PER_CHECK` stalls acted on per project per check. A ticket already
 * flagged for Andy is left alone: Needs-you already shows it.
 */

/** Automatic starts for stalls per project per rolling 24 hours (ADR-0191). */
export const STALL_STARTS_DAILY_CAP = 3;
/** The time after an action on a stall before another one may be taken on it. */
export const STALL_ACTION_COOLDOWN_MS = 12 * 3_600_000;
/** Stalls one check acts on per project (ADR-0191: reads and writes before fan-out). */
export const STALL_ACTIONS_MAX_PER_CHECK = 5;
const DAY_MS = 24 * 3_600_000;

/**
 * Starts a stall's step through an existing start path; throws with the refusal. False, with
 * nothing started, when the step turns out not to fit once its target is read (a PR on a build's
 * `agent/` branch: no update from main is started there), so the stall counts as having no step.
 */
export interface StallStarter {
  start(
    project: Project,
    ticket: Ticket,
    step: StallStep,
    prNumber: number | null,
  ): Promise<boolean>;
}

/**
 * The Needs-you cause a stalled ticket is flagged with past the platform-ticket cap: one whose
 * web action fits it (AI-656). A build or no step in In progress: Start build again; a refine:
 * Refine with Claude; an update from main: Start an update from main; Verifying: move it on;
 * Ready for review with no PR: move it on.
 */
export function stallFlagCause(
  stall: Pick<Stall, "stage" | "prNumber">,
  step: StallStep | null,
): NeedsYouCause {
  if (step === "refine") return "refine_cap";
  if (step === "sync") return "sync_cap";
  if (step === "build") return "build_cap";
  if (stall.stage === "verifying") return "verifying_stuck";
  if (stall.stage === "ready_for_review" && stall.prNumber === null) return "review_no_pr";
  return "build_cap";
}

/**
 * The automatic step that may move a stall, or null when none fits. In progress with no PR: its
 * build starts again (or its refine, when a refine was its newest task). Ready for review with an
 * open PR: an update from main on the PR. Anything else (Verifying, a PR in another stage) has no
 * step: it goes to the platform ticket.
 */
export function stallStep(
  stall: Pick<Stall, "stage" | "prNumber">,
  newestStep: Run["step"] | null,
): StallStep | null {
  if (stall.prNumber !== null) return stall.stage === "ready_for_review" ? "sync" : null;
  if (stall.stage !== "in_progress") return null;
  return newestStep === "refine" ? "refine" : "build";
}

/** Whether another action may be taken on the stall at `now`. */
export const stallDue = (stall: Pick<Stall, "action">, now: Date): boolean =>
  !stall.action || now.getTime() - Date.parse(stall.action.at) >= STALL_ACTION_COOLDOWN_MS;

const STEP_WORDS: Record<StallStep, string> = {
  build: "build",
  refine: "refine",
  sync: "update from main",
};

export interface StallActionDeps {
  stalls: Pick<StallStore, "listOpen" | "setAction" | "startedSince">;
  tracker: Pick<WorkTracker, "getTicket" | "updateTicket" | "addComment">;
  runs: Pick<RunStore, "listForTicket">;
  starter: StallStarter;
  fixes: Pick<PlatformFixes, "stalled">;
  now: () => Date;
}

function log(severity: "INFO" | "WARNING" | "ERROR", message: string, fields: object = {}) {
  console.log(JSON.stringify({ severity, message, component: "stall-actions", ...fields }));
}

const errorText = (err: unknown) =>
  (err instanceof Error ? err.message : String(err)).slice(0, 300);

export class StallActions {
  constructor(private readonly deps: StallActionDeps) {}

  /** Acts on the project's open stalls that are due. The actions taken. Never throws. */
  async act(project: Project): Promise<StallAction[]> {
    if (project.paused || !project.buildEnabled) return [];
    let open: Stall[];
    try {
      open = await this.deps.stalls.listOpen(project.id);
    } catch (err) {
      log("ERROR", "stalls unreadable; nothing done", {
        projectId: project.id,
        error: errorText(err),
      });
      return [];
    }
    const now = this.deps.now();
    const due = open.filter((s) => stallDue(s, now));
    if (due.length > STALL_ACTIONS_MAX_PER_CHECK) {
      log("WARNING", "stall actions capped", {
        projectId: project.id,
        cap: STALL_ACTIONS_MAX_PER_CHECK,
        due: due.length,
      });
    }
    const out: StallAction[] = [];
    for (const stall of due.slice(0, STALL_ACTIONS_MAX_PER_CHECK)) {
      try {
        const action = await this.one(project, stall);
        if (action) out.push(action);
      } catch (err) {
        log("ERROR", "stall action failed", {
          projectId: project.id,
          ticket: stall.ticketKey,
          error: errorText(err),
        });
      }
    }
    return out;
  }

  private async one(project: Project, stall: Stall): Promise<StallAction | null> {
    const ticket = await this.deps.tracker.getTicket(project.id, stall.ticketId);
    // Gone, or already in Needs-you: nothing to add.
    if (!ticket || ticket.needsAttention) return null;
    const runs = await this.deps.runs.listForTicket(project.id, ticket.id);
    let step = stallStep(stall, runs[0]?.step ?? null);
    const now = this.deps.now();
    let refusal: string | null = null;
    if (step) {
      const since = new Date(now.getTime() - DAY_MS).toISOString();
      const capped =
        (await this.deps.stalls.startedSince(project.id, since)) >= STALL_STARTS_DAILY_CAP;
      if (!capped) {
        // Recorded before the start: a failed write starts nothing, so a start always holds its
        // cooldown and counts against the daily cap. A refused or unfitting start is then
        // recorded over it and still counts (the cap errs low).
        const started = await this.record(stall, {
          kind: "started",
          step,
          at: now.toISOString(),
          fixKey: null,
          refusal: null,
          note: `Stalled since ${stall.idleSince}: started its ${STEP_WORDS[step]}.`,
        });
        try {
          if (await this.deps.starter.start(project, ticket, step, stall.prNumber)) return started;
          step = null;
        } catch (err) {
          refusal = errorText(err);
        }
      }
    }
    const why = !step
      ? `no automatic step fits a ticket in this stage${stall.prNumber ? " with an open PR" : ""}`
      : refusal
        ? `its ${STEP_WORDS[step]} was refused: ${refusal}`
        : `this project's cap of ${STALL_STARTS_DAILY_CAP} automatic starts for stalls in 24 hours is reached`;
    const evidence: StallEvidence = {
      prNumber: stall.prNumber,
      idleSince: stall.idleSince,
      firstSeenAt: stall.firstSeenAt,
      step,
      why,
    };
    const fixKey = await this.deps.fixes.stalled(ticket, evidence);
    if (!fixKey) {
      const plan = step
        ? `start its ${STEP_WORDS[step]} here, or take the ticket over`
        : "read its last task and PR, then move it on by hand or take it over";
      await flagForAndy(
        this.deps.tracker,
        ticket,
        stallFlagCause(stall, step),
        `Needs you: ${ticket.key} has stalled since ${stall.idleSince} and nothing moves it: ${why}. No platform ticket was filed: today's cap for them is reached. Plan: ${plan}.`,
        now,
      );
    }
    return this.record(stall, {
      kind: "flagged",
      step,
      at: now.toISOString(),
      fixKey,
      refusal,
      note: fixKey
        ? `Stalled since ${stall.idleSince}: ${why}, so it waits on platform ticket ${fixKey}, flagged for Andy with a plan.`
        : `Stalled since ${stall.idleSince}: ${why}; flagged for Andy with a plan.`,
    });
  }

  private async record(stall: Stall, action: StallAction): Promise<StallAction> {
    const clipped = { ...action, note: action.note.slice(0, 500) };
    await this.deps.stalls.setAction(stall.projectId, stall.ticketId, clipped);
    log(action.kind === "started" ? "INFO" : "WARNING", `stall ${action.kind}`, {
      projectId: stall.projectId,
      ticket: stall.ticketKey,
      step: action.step,
      fixKey: action.fixKey,
    });
    return clipped;
  }
}
