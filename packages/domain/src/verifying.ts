import type {
  ChangedFile,
  Listing,
  Project,
  Ticket,
  WatchdogQueue,
  WorkTracker,
} from "@andy/contracts";
import {
  DEPLOY_START_MS,
  movedByHand,
  type DeployStartCheck,
  type DeployStartOutcome,
} from "./deploy-started";
import { flagForAndy } from "./needs-you-reason";

/**
 * The Verifying stage (AI-181: M6.5, ADR-0114): Ready for review → Verifying → Done for every
 * project whose `deployKind` is not `none`. No per-project opt-out.
 */

/**
 * The one system-wide switch. Off: a merge moves its ticket to Done as before, for every project.
 * On since AI-188: M6.7: Verification run, whose post-deploy check moves tickets out of Verifying
 * (ADR-0159). Andy turned it on by merging that PR; turning it off is a one-line revert to false
 * (runbook `verification.md`), after which tickets already in Verifying are moved by hand.
 */
export const VERIFYING_SWITCH = true;

/** A ticket in Verifying this long is flagged Needs-you (ADR-0114). */
export const VERIFYING_NEEDS_YOU_MS = 2 * 60 * 60 * 1000;

/**
 * A ticket in Ready for review this long with no open PR is flagged Needs-you (AI-1012,
 * ADR-0351): nothing merges it, so nothing would ever move it on.
 */
export const REVIEW_NO_PR_MS = 60 * 60 * 1000;

/** The flag's note: what is wrong and what settles it. */
export const REVIEW_NO_PR_NOTE =
  "In review for over an hour with no PR, so no merge will move it on. If its work is done (findings on the timeline, follow-ups filed), move it to Done; if not, move it back to In progress.";

/**
 * Paths that never deploy: the same `paths-ignore` as `.github/workflows/deploy.yml`
 * (`docs/**`, `infra/**`, `**.md`).
 */
export function isNonDeployPath(path: string): boolean {
  return path.startsWith("docs/") || path.startsWith("infra/") || path.endsWith(".md");
}

/**
 * Whether a merged PR's changes can't start a deploy, so its ticket goes straight to Done: every
 * changed path (and a rename's old path) is docs or `infra/`. A listing that was cut short can't
 * prove that, so it verifies.
 */
export function skipsVerifying(files: Listing<ChangedFile>): boolean {
  if (!files.complete) return false;
  return files.items.every(
    (f) => isNonDeployPath(f.path) && (f.previousPath === null || isNonDeployPath(f.previousPath)),
  );
}

/** Whether a merge in this project may go to Verifying at all (before reading its files). */
export function verifiesMerges(switchOn: boolean, project: Pick<Project, "deployKind">): boolean {
  return switchOn && project.deployKind !== "none";
}

export type VerifyingCheckOutcome =
  /** Still in Verifying after 2 hours, or in Ready for review an hour with no PR: flagged. */
  | "flagged"
  /** In Ready for review with an open PR: the PR's merge moves it on (AI-1012). */
  | "has_pr"
  /** In Ready for review with an agent task in flight and no PR yet: checked again later. */
  | "task_running"
  /** Still in Verifying and already flagged: nothing to do. */
  | "already_flagged"
  /** It left Verifying (verified, sent back, moved by hand, cancelled). */
  | "left"
  /** It entered Verifying again since: that entry's own check decides. */
  | "superseded"
  /** Delivered before the 2 hours were up: the queue retries it. */
  | "early"
  /** Before the 2 hours: what became of its merge's own deploy workflow run (AI-1516). */
  | DeployStartOutcome
  | "not_found";

/** How far before its due time a delivery counts as early (and is retried) rather than stale. */
const EARLY_SLACK_MS = 5 * 60 * 1000;

/**
 * The 2-hour Needs-you check (ADR-0114), on the run watchdog's queue (ARCHITECTURE §7.1): one
 * delayed check per entry into Verifying, so nothing polls and the queue's caps apply. A late,
 * replayed or stale delivery changes nothing. AI-1012 (ADR-0351): the same check, on the same
 * queue kind and route, watches a hand or session move into Ready for review, an hour later: a
 * ticket still there with no open PR (a spike, a review, a hand step) is flagged `review_no_pr`.
 *
 * AI-1516: an `own-workflow` project's ticket gets one more check, 5 minutes in: whether its merge
 * started a deploy at all (`deploy-started.ts`).
 */
export class VerifyingChecks {
  constructor(
    private readonly tracker: WorkTracker,
    private readonly queue: Pick<WatchdogQueue, "scheduleCheck"> | null,
    private readonly now: () => Date = () => new Date(),
    /** AI-719: after it flags a ticket, so Autopilot can settle the flag now. Never throws. */
    private readonly afterFlag: ((projectId: string) => Promise<unknown>) | null = null,
    /** AI-1012: the ticket's agent tasks in flight; a running task may still open its PR. */
    private readonly activeRuns:
      ((projectId: string, ticketId: string) => Promise<readonly unknown[]>) | null = null,
  ) {}

  private deployStart: Pick<DeployStartCheck, "check"> | null = null;

  /** AI-1516: wires the 5-minute check in; without it every ticket waits for the 2-hour one. */
  checkDeployStartsWith(check: Pick<DeployStartCheck, "check">): this {
    this.deployStart = check;
    return this;
  }

  /**
   * Queues the ticket's check 2 hours from now and, for an `own-workflow` project, the one for a
   * merge that started no deploy. Logs and swallows a failure.
   */
  async entered(ticket: Pick<Ticket, "projectId" | "id" | "key">): Promise<void> {
    await this.schedule(ticket, VERIFYING_NEEDS_YOU_MS);
    if (!this.deployStart) return;
    try {
      const project = await this.tracker.getProject(ticket.projectId);
      if (project?.deployKind === "own-workflow") await this.schedule(ticket, DEPLOY_START_MS);
    } catch (err) {
      log("ERROR", "deploy start check not queued", { ticket: ticket.key, error: String(err) });
    }
  }

  /** AI-1012: queues the no-PR check an hour after a move into Ready for review. Never throws. */
  enteredReview(ticket: Pick<Ticket, "projectId" | "id" | "key">): Promise<void> {
    return this.schedule(ticket, REVIEW_NO_PR_MS);
  }

  private async schedule(
    ticket: Pick<Ticket, "projectId" | "id" | "key">,
    delayMs: number,
  ): Promise<void> {
    if (!this.queue) {
      log("WARNING", "verifying check not queued: no watchdog queue", { ticket: ticket.key });
      return;
    }
    const at = new Date(this.now().getTime() + delayMs).toISOString();
    try {
      await this.queue.scheduleCheck({
        kind: "verifying",
        projectId: ticket.projectId,
        ticketId: ticket.id,
        at,
      });
    } catch (err) {
      log("ERROR", "verifying check not queued", { ticket: ticket.key, error: String(err) });
    }
  }

  /**
   * The queue's delivery: flags the ticket when it has been in Verifying for 2 hours. Before that,
   * an `own-workflow` project's ticket is checked for a merge that started no deploy (AI-1516).
   */
  async check(projectId: string, ticketId: string): Promise<VerifyingCheckOutcome> {
    const ticket = await this.tracker.getTicket(projectId, ticketId);
    if (!ticket) return "not_found";
    if (ticket.stage === "ready_for_review" && ticket.type !== "epic") {
      return this.checkReview(ticket);
    }
    if (ticket.stage !== "verifying") return "left";
    const events = await this.tracker.listEvents(projectId, ticketId);
    const at = events.findLastIndex((e) => e.kind === "stage_changed" && e.data.to === "verifying");
    const entry = events[at];
    const due = this.due(ticket, entry, VERIFYING_NEEDS_YOU_MS);
    if (due === "superseded") return (await this.deployStart?.check(ticket, events, at)) ?? due;
    if (due) return due;
    if (ticket.needsAttention) return "already_flagged";
    // ADR-0189: a hand move into Verifying starts no deploy watch or post-deploy check, so say so.
    const byHand = entry !== undefined && movedByHand(entry);
    await flagForAndy(
      this.tracker,
      ticket,
      byHand ? "verifying_moved_by_hand" : "verifying_stuck",
      byHand
        ? "In Post-deploy check for over 2 hours after a hand move, so no deploy watch or post-deploy check looks at it. If the change is live, move the ticket to Done; if not, move it back to In progress."
        : "In Post-deploy check for over 2 hours: check the deploy and the post-deploy check. If the change is live, move the ticket to Done; if not, move it back to In progress.",
      this.now(),
    );
    await this.settle(ticket);
    return "flagged";
  }

  /**
   * AI-1012: a ticket in Ready for review an hour after its last move in, with no open PR, is
   * flagged `review_no_pr` (its button moves it to Done; Autopilot takes it). An open PR, a flag
   * already up, or a newer entry leaves it alone; an agent task in flight puts the check off an
   * hour.
   */
  private async checkReview(ticket: Ticket): Promise<VerifyingCheckOutcome> {
    const events = await this.tracker.listEvents(ticket.projectId, ticket.id);
    const entry = events.findLast(
      (e) => e.kind === "stage_changed" && e.data.to === "ready_for_review",
    );
    const due = this.due(ticket, entry, REVIEW_NO_PR_MS);
    if (due) return due;
    if (ticket.needsAttention) return "already_flagged";
    const pr = await this.tracker.getLatestPullRequest(ticket.projectId, ticket.id);
    if (pr?.state === "open") return "has_pr";
    // A task in flight may still open its PR: look again in an hour, so nothing closes it under
    // the task and nothing waits unflagged once it ends.
    const active = (await this.activeRuns?.(ticket.projectId, ticket.id)) ?? [];
    if (active.length > 0) {
      await this.schedule(ticket, REVIEW_NO_PR_MS);
      return "task_running";
    }
    await flagForAndy(this.tracker, ticket, "review_no_pr", REVIEW_NO_PR_NOTE, this.now());
    await this.settle(ticket);
    return "flagged";
  }

  /** "superseded" or "early" while the entry's wait isn't over; null once it is. */
  private due(
    ticket: Ticket,
    entry: { createdAt: string } | undefined,
    waitMs: number,
  ): "superseded" | "early" | null {
    const enteredAt = entry ? Date.parse(entry.createdAt) : Date.parse(ticket.updatedAt);
    const left = enteredAt + waitMs - this.now().getTime();
    if (left > EARLY_SLACK_MS) return "superseded";
    if (left > 0) return "early";
    return null;
  }

  /** AI-719: a flag whose only action is a move to Done is Autopilot's to settle now. */
  private async settle(ticket: Ticket): Promise<void> {
    await this.afterFlag?.(ticket.projectId).catch((err: unknown) =>
      log("ERROR", "autopilot pass after the verifying flag failed", {
        ticket: ticket.key,
        error: String(err),
      }),
    );
  }
}

function log(severity: "WARNING" | "ERROR", message: string, fields: Record<string, unknown>) {
  console.log(JSON.stringify({ severity, message, component: "verifying", ...fields }));
}
