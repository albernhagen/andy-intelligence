import {
  WorkTrackerError,
  type Stage,
  type EventActor,
  type Run,
  type Ticket,
  type TicketVerification,
} from "@andy/contracts";
import { checkDor, type DorResult } from "./dor";
import { recomputeEpicStage } from "./epic-state";
import { e2eCloseRefusal } from "./integrate";
import { DomainError } from "./errors";
import { CAUSE_RULES, systemReasonOf } from "./needs-you-reason";
import { can, requireCan } from "./permissions";
import { isPlatformFix } from "./platform-fixes";
import { isDispatchable, isSessionHeld } from "./worker";
import { dispatchCheckAt, queuedSoon } from "./dispatch-soon";
import {
  canTransition,
  isBackwardMove,
  isForwardMove,
  pullRequestPath,
  type PullRequestTarget,
} from "./stages";
import { TicketServiceBase } from "./ticket-service-base";

function log(severity: "INFO" | "WARNING" | "ERROR", message: string, fields: object = {}) {
  console.log(JSON.stringify({ severity, message, component: "tickets", ...fields }));
}

/** The ticket's overrides with no worker pick. */
function withoutAssignee(ticket: Ticket): Ticket["overrides"] {
  const overrides = { ...ticket.overrides };
  delete overrides.assignee;
  return overrides;
}

/** Stages a ticket can be archived in (AI-15: Cancel and archive tickets). */
export const ARCHIVABLE_STAGES: readonly Stage[] = ["done", "cancelled"];

/** How many concurrent writes a PR walk re-reads past before it gives up (ADR-0067). */
export const PULL_REQUEST_CONFLICT_RETRIES = 3;

export interface MoveOptions {
  force?: boolean;
  reason?: string | null;
  /**
   * AI-458 (ADR-0184): a ticket leaving Verifying for In progress isn't flagged Needs-you,
   * because a fix build is queued for it. Only the verify verdict's own move sets it.
   */
  fixQueued?: boolean;
  /**
   * ADR-0239: how a verify verdict's move to Done was verified. Only the system's moves to Done
   * set it; every other move clears it.
   */
  verification?: TicketVerification;
}

/** Stage moves, cancel, archive and PR-driven moves of `TicketService` (split by file, AI-1109). */
export class TicketMoves extends TicketServiceBase {
  /**
   * AI-1088: what follows a ticket reaching Done or Cancelled (the closed hook, other projects'
   * dependents) reads every project, so it runs on the queue after the move answered
   * (`finishClosed`); inline with no queue or when queueing fails. Never throws.
   */
  protected async afterClosed(ticket: Ticket, ownDispatched: boolean): Promise<void> {
    if (!this.ticketClosed && !this.dispatchNext && !this.heldRelease) return;
    const queued = await queuedSoon(this.followUps, {
      kind: "ticket_closed",
      projectId: ticket.projectId,
      ticketId: ticket.id,
      wakeOwn: !ownDispatched,
      at: dispatchCheckAt(this.now()),
    });
    if (queued) return;
    await this.releaseHeld(ticket).catch((err: unknown) =>
      log("ERROR", "held hand-offs not released", { ticket: ticket.key, error: String(err) }),
    );
    await this.closedNow(ticket, ownDispatched);
  }

  /** AI-1286: the held steps this closed ticket releases; throws when a read or write failed. */
  private async releaseHeld(ticket: Ticket): Promise<void> {
    if (this.heldRelease) await this.heldRelease(ticket);
  }

  protected async closedNow(ticket: Ticket, ownDispatched: boolean): Promise<void> {
    if (ticket.stage === "done") await this.wakeDependents(ticket, ownDispatched);
    else await this.closedHook(ticket);
  }

  /**
   * AI-1088: the queued part of a move to Done or a cancel, read from the ticket as stored now: a
   * ticket reopened since is left alone. The follow-ups log their own failures; a failed ticket
   * read or held-step release (AI-1286) throws, so the queue delivers it again. The release runs
   * first and is safe to repeat (a flagged step is no longer read), so a retry flags only what
   * the failed delivery missed, and the other follow-ups run once it succeeds.
   */
  async finishClosed(
    projectId: string,
    ticketId: string,
    wakeOwn: boolean,
  ): Promise<"done" | "cancelled" | "open" | "not_found"> {
    const ticket = await this.tracker.getTicket(projectId, ticketId);
    if (!ticket) return "not_found";
    if (ticket.stage !== "done" && ticket.stage !== "cancelled") return "open";
    await this.releaseHeld(ticket);
    await this.closedNow(ticket, !wakeOwn);
    return ticket.stage;
  }

  /**
   * A ticket reached Done: wakes each project with a Ready ticket it blocks, so its dispatcher
   * can start the ticket once this was the last blocker (AI-96). Its own project is skipped when
   * the caller already dispatched it (`ownDispatched`); a merged PR's Done must still wake it
   * (AI-679). The dispatcher re-checks every blocker. Never throws: the move stands either way.
   */
  protected async wakeDependents(done: Ticket, ownDispatched: boolean): Promise<void> {
    // AI-654 (ADR-0237): a platform fix reaching Done restarts the builds waiting on it first,
    // so the dispatch below finds them running.
    await this.closedHook(done);
    if (!this.dispatchNext) return;
    try {
      for (const project of await this.tracker.listProjects()) {
        if (ownDispatched && project.id === done.projectId) continue;
        const ready = await this.tracker.listTickets(project.id, { stage: "ready" });
        if (ready.some((t) => !t.archived && t.blockedBy.includes(done.key))) {
          log("INFO", "blocker done, waking dependent project", {
            ticket: done.key,
            projectId: project.id,
          });
          await this.dispatchNext(project.id);
        }
      }
    } catch (err) {
      log("ERROR", "waking dependent projects failed", {
        ticket: done.key,
        error: String(err),
      });
    }
  }

  async readiness(projectId: string, ticketId: string): Promise<DorResult> {
    const ticket = await this.require(projectId, ticketId);
    return checkDor(ticket, await this.openQuestionCount(ticketId));
  }

  async move(
    projectId: string,
    ticketId: string,
    to: Stage,
    actor: EventActor,
    { force = false, reason = null, fixQueued = false, verification }: MoveOptions = {},
  ): Promise<Ticket> {
    const ticket = await this.require(projectId, ticketId);
    if (to === "cancelled") {
      throw new DomainError("invalid_transition", "cancel the ticket instead of moving it");
    }
    if (ticket.type === "epic") checkEpicMove(ticket, to, actor, force);
    if (ticket.stage === "cancelled") requireCan(actor, "reopen_ticket", projectId);
    if (force) {
      // ADR-0057: the reason is optional; `forced: true` in history is the audit trail.
      requireCan(actor, "force_move", projectId);
    } else {
      if (!canTransition(ticket.stage, to)) {
        throw new DomainError("invalid_transition", `can't move from ${ticket.stage} to ${to}`);
      }
      // ADR-0114: only projects that deploy verify; Andy can still force it.
      if (to === "verifying" && (await this.requireProject(projectId)).deployKind === "none") {
        throw new DomainError(
          "invalid_transition",
          `${ticket.key}'s project doesn't deploy, so it has no Post-deploy check step`,
        );
      }
      if (ticket.stage === "ready" && to === "in_progress" && actor !== "system") {
        await this.refuseAgentStart(ticket, projectId);
      }
      if (ticket.stage === "backlog" && to === "ready") {
        const dor = checkDor(ticket, await this.openQuestionCount(ticketId));
        if (!dor.met) {
          throw new DomainError("dor_not_met", "Ready checklist not met", dor.missing);
        }
      }
    }
    return this.writeMove(
      ticket,
      to,
      actor,
      force,
      reason,
      fixQueued && actor === "system",
      actor === "system" && to === "done" ? verification : undefined,
    );
  }

  /**
   * AI-679: an agent's ticket enters In progress only when its build starts (the run does that
   * move), so a hand move there would leave it with no task and out of the build queue.
   * Andy's own tickets move by hand as before; forcing still works.
   */
  protected async refuseAgentStart(ticket: Ticket, projectId: string): Promise<void> {
    const project = await this.requireProject(projectId);
    if (!isDispatchable(ticket, project, await this.epicFor(ticket))) return;
    throw new DomainError(
      "invalid_transition",
      `${ticket.key} is an agent's ticket: its build moves it to In progress when it starts. ` +
        "Leave it in Ready (auto-build starts it in queue order), or use Start build task on the ticket to start it now",
    );
  }

  /** Writes a checked stage move and runs what follows it (unarchive, reopen, dispatch, wake). */
  protected async writeMove(
    ticket: Ticket,
    to: Stage,
    actor: EventActor,
    force: boolean,
    reason: string | null,
    fixQueued = false,
    verification?: TicketVerification,
    /** False: the caller wakes the build queue once for a batch (`sendOn`, AI-895). */
    wake = true,
  ): Promise<Ticket> {
    const { projectId, id: ticketId } = ticket;
    // Only Done or Cancelled tickets stay archived, so moving out of them unarchives.
    const unarchive = ticket.archived && !ARCHIVABLE_STAGES.includes(to);
    // A question that slipped in while the ticket was being cancelled is withdrawn on reopen,
    // before the stage changes, so a failure leaves the ticket cancelled (hidden) and retryable.
    const reopen = ticket.stage === "cancelled";
    if (reopen) await this.withdrawOpenQuestions(ticketId, actor);
    // ADR-0114: a ticket sent back from Verifying (failed verification) needs Andy, unless a
    // fix build is queued for it (AI-458, ADR-0184).
    const failedVerify = ticket.stage === "verifying" && to === "in_progress" && !fixQueued;
    // AI-1267: a session's hold ends when the ticket is Done.
    const releaseSession = to === "done" && isSessionHeld(ticket);
    const moved = await this.tracker.updateTicket(
      projectId,
      ticketId,
      {
        fields: {
          ...(unarchive ? { archived: false } : {}),
          ...(reopen ? { needsAttention: false } : {}),
          ...(verification ? { verification } : {}),
          ...(releaseSession ? { overrides: withoutAssignee(ticket) } : {}),
          ...(failedVerify
            ? {
                needsAttention: true,
                needsYouReason: systemReasonOf(
                  "verify_failed",
                  reason?.trim() || "Sent back from Post-deploy check.",
                  this.now(),
                ),
              }
            : {}),
        },
        stage: { to, forced: force, reason: reason?.trim() || null },
        ifUpdatedAt: ticket.updatedAt,
      },
      actor,
    );
    // A ticket reaching Ready may be the next build (ADR-0063); a PR that stopped waiting frees
    // room under the cap on PRs waiting for Andy (ADR-0079).
    const dispatched = to === "ready" || ticket.stage === "ready_for_review";
    if (dispatched && wake) await this.dispatchNext?.(projectId);
    if (to === "done") await this.afterClosed(moved, dispatched);
    if (to === "verifying" || to === "ready_for_review") await this.enteredVerifying?.(moved);
    return moved;
  }

  /**
   * Andy cancels a ticket from any stage. Its runs in flight are cancelled first; if that fails,
   * the stage doesn't change. Its open questions are withdrawn (kept in history) and Needs-you is
   * cleared; reopening doesn't bring them back. The reason, if given, goes in the stage event.
   */
  async cancel(
    projectId: string,
    ticketId: string,
    actor: EventActor,
    reason: string | null = null,
  ): Promise<Ticket> {
    requireCan(actor, "cancel_ticket", projectId);
    const ticket = await this.require(projectId, ticketId);
    if (ticket.stage === "cancelled") {
      throw new DomainError("invalid_transition", `${ticket.key} is already cancelled`);
    }
    const cancelled = (await this.runs?.cancelForTicket(projectId, ticketId)) ?? [];
    // Stage first, questions after: if withdrawing fails partway, the ticket is still cancelled
    // and `needsAttention()` already skips cancelled tickets. No `ifUpdatedAt`: cancel is valid from
    // any stage, so a write since the read (e.g. a run's report) mustn't fail it after the runs
    // are already stopped.
    const updated = await this.tracker.updateTicket(
      projectId,
      ticketId,
      {
        fields: { needsAttention: false },
        stage: { to: "cancelled", forced: false, reason: reason?.trim() || null },
      },
      actor,
    );
    // AI-1464: a cancelled platform fix settles its waiting tickets before anything below can
    // dispatch: the dispatcher reads a cancelled blocker as finished and would start them.
    if (isPlatformFix(updated)) await this.closedHook(updated);
    await this.withdrawOpenQuestions(ticketId, actor);
    await this.reportCancelledRuns(projectId, ticketId, cancelled, "with the ticket");
    await this.afterClosed(updated, true);
    await this.releaseDependents(updated);
    return updated;
  }

  /**
   * AI-1092: a cancelled ticket never finishes, so it leaves the `blockedBy` of every ticket in its
   * project, each with a comment naming it, and the queue runs again. Never throws: the cancel stands.
   */
  protected async releaseDependents(cancelled: Ticket): Promise<void> {
    let released = false;
    try {
      const all = await this.tracker.listTickets(cancelled.projectId, {});
      const drop = (ref: string) => ref === cancelled.key || ref === cancelled.id;
      for (const t of all) {
        if (t.id === cancelled.id || t.stage === "done" || t.stage === "cancelled") continue;
        if (!t.blockedBy.some(drop)) continue;
        try {
          await this.tracker.updateTicket(
            t.projectId,
            t.id,
            { fields: { blockedBy: t.blockedBy.filter((ref) => !drop(ref)) } },
            "system",
          );
          released = true;
          await this.tracker.addComment(
            t.projectId,
            t.id,
            `Removed ${cancelled.key} from Blocked by: it was cancelled, so it can't finish.`,
            "system",
          );
        } catch (err) {
          log("ERROR", "releasing a cancelled blocker failed", {
            ticket: cancelled.key,
            dependent: t.key,
            error: String(err),
          });
        }
      }
    } catch (err) {
      log("ERROR", "releasing a cancelled blocker failed", {
        ticket: cancelled.key,
        error: String(err),
      });
    }
    if (released) {
      try {
        await this.dispatchNext?.(cancelled.projectId);
      } catch (err) {
        log("ERROR", "releasing a cancelled blocker failed", {
          ticket: cancelled.key,
          error: String(err),
        });
      }
    }
  }

  /** A comment per cancelled run; a cancelled run frees the run slot, so the next refine starts. */
  protected async reportCancelledRuns(
    projectId: string,
    ticketId: string,
    cancelled: Run[],
    why: string,
  ): Promise<void> {
    for (const run of cancelled) {
      await this.tracker.addComment(
        projectId,
        ticketId,
        `Cancelled the ${run.step} task ${run.links.executorRun ?? run.id} ${why}.`,
        "system",
      );
    }
    // A cancelled run frees the project's run slot: the next waiting run can start.
    if (cancelled.length > 0) await this.dispatchNext?.(projectId);
  }

  /** Andy archives (hides) a Done or Cancelled ticket, or unarchives any ticket. */
  async archive(
    projectId: string,
    ticketId: string,
    archived: boolean,
    actor: EventActor,
  ): Promise<Ticket> {
    requireCan(actor, "archive_ticket", projectId);
    const ticket = await this.require(projectId, ticketId);
    if (archived && !ARCHIVABLE_STAGES.includes(ticket.stage)) {
      throw new DomainError(
        "invalid_transition",
        `only Done or Cancelled tickets can be archived; ${ticket.key} is ${ticket.stage}`,
      );
    }
    return this.tracker.updateTicket(
      projectId,
      ticketId,
      { fields: { archived }, ifUpdatedAt: ticket.updatedAt },
      actor,
    );
  }

  /**
   * An `epic_sync` flag's button (AI-865): the epic's stage recomputed from its tickets, with the
   * sync's retries, and the flag cleared. Throws when the sync still fails; the flag stays.
   */
  async recomputeEpicStage(
    projectId: string,
    ticketId: string,
    actor: EventActor,
  ): Promise<Ticket> {
    requireCan(actor, "recompute_epic_stage", projectId);
    await this.require(projectId, ticketId);
    return recomputeEpicStage(this.tracker, projectId, ticketId, actor);
  }

  /**
   * ADR-0067: the named system move for a same-repo PR into the default branch. It walks the
   * ticket forward one step at a time as "system", unforced, with the PR link as the reason, and
   * skips only the Ready checklist (the work exists). Epics, archived and Cancelled tickets
   * never move. A write that lands mid-walk (`conflict`) re-reads the ticket and carries on from
   * where it is, a few times at most: the delivery is recorded once, so nothing retries it later.
   * Reaching Done stops the ticket's runs, withdraws open questions and clears Needs-you, as
   * cancel does. Returns the stages moved through.
   */
  async followPullRequest(
    projectId: string,
    ticketId: string,
    to: PullRequestTarget,
    reason: string,
    options: { keepSession?: boolean } = {},
  ): Promise<Stage[]> {
    const moved: Stage[] = [];
    let ticket = await this.require(projectId, ticketId);
    const wasWaiting = ticket.stage === "ready_for_review";
    for (let conflicts = 0; ;) {
      if (ticket.type === "epic" || ticket.archived) break;
      const next = pullRequestPath(ticket.stage, to)[0];
      if (!next) break;
      try {
        ticket = await this.tracker.updateTicket(
          projectId,
          ticketId,
          { stage: { to: next, forced: false, reason }, ifUpdatedAt: ticket.updatedAt },
          "system",
        );
        moved.push(next);
      } catch (err) {
        const conflict = err instanceof WorkTrackerError && err.code === "conflict";
        if (!conflict || ++conflicts > PULL_REQUEST_CONFLICT_RETRIES) throw err;
        ticket = await this.require(projectId, ticketId);
      }
    }
    const done = to === "done" && moved.includes("done");
    // AI-1267: the session's PR merged and moved the ticket, so its hold ends. Done always ends
    // it; Verifying keeps it while another of the ticket's PRs is still open (`keepSession`).
    const release = to !== "ready_for_review" && moved.length > 0;
    if (release && (done || !options.keepSession)) ticket = await this.clearSessionPick(ticket);
    if (done) await this.completeByPullRequest(ticket);
    if (moved.at(-1) === "verifying") {
      // The merged PR's runs (sync, review) have nothing left to do; questions and Needs-you stay.
      const runs = (await this.runs?.cancelForTicket(projectId, ticketId)) ?? [];
      await this.reportCancelledRuns(projectId, ticketId, runs, "when its PR merged");
      await this.enteredVerifying?.(ticket);
    }
    // AI-679: as `move`, a PR that stopped waiting frees room under the PRs-waiting cap and its
    // run slots (cancelled above), and a Done ticket may free its own project's Ready tickets.
    // The moves are written, so a failed dispatch is logged, never thrown into the PR event.
    const dispatched = wasWaiting && moved.length > 0;
    if (dispatched) {
      await this.dispatchNext?.(projectId).catch((err: unknown) =>
        log("ERROR", "dispatch after a merged PR failed", {
          ticket: ticket.key,
          error: String(err),
        }),
      );
    }
    if (done) await this.afterClosed(ticket, dispatched);
    return moved;
  }

  /** AI-1267: drops a session's pick, so the ticket follows its epic or project again. */
  protected async clearSessionPick(ticket: Ticket): Promise<Ticket> {
    if (!isSessionHeld(ticket)) return ticket;
    return this.tracker.updateTicket(
      ticket.projectId,
      ticket.id,
      { fields: { overrides: withoutAssignee(ticket) } },
      "system",
    );
  }

  /** After a merge reached Done: what cancel does to runs, questions and Needs-you. */
  protected async completeByPullRequest(ticket: Ticket): Promise<void> {
    const runs = (await this.runs?.cancelForTicket(ticket.projectId, ticket.id)) ?? [];
    await this.withdrawOpenQuestions(ticket.id, "system");
    await this.tracker.updateTicket(
      ticket.projectId,
      ticket.id,
      { fields: { needsAttention: false } },
      "system",
    );
    await this.reportCancelledRuns(ticket.projectId, ticket.id, runs, "when its PR merged");
  }

  /**
   * A session's move by ticket key (the MCP `move_ticket` tool), never forced: one step forward,
   * or back to any earlier stage (ADR-0163; out of Verifying only to In progress). Any move into
   * Ready checks the Ready checklist. Only Andy moves a ticket out of Done or Cancelled, and a
   * backward move waits while an agent task or an open PR is on the ticket, so neither is orphaned. It takes no Up next option: a ticket moved
   * back to Backlog lands in Ideas, because the tracker clears `upNextRank` when it leaves Backlog.
   */
  async moveBySession(key: string, to: Stage, actor: EventActor): Promise<Ticket> {
    const ticket = await this.findByKey(key);
    // ADR-0164: backward moves skip `move`, so the epic rule is checked here too.
    if (ticket.type === "epic") checkEpicMove(ticket, to, actor);
    else if (finishesWithoutPr(ticket, to)) return this.finishWithoutPr(ticket, to, actor);
    if (isForwardMove(ticket.stage, to)) return this.move(ticket.projectId, ticket.id, to, actor);
    if (closesFromNeedsYou(ticket, to, actor)) return this.doneFromNeedsYou(ticket, actor);
    if (to === ticket.stage) {
      throw new DomainError("invalid_transition", `${key} is already in ${to}`);
    }
    if (to === "cancelled") {
      throw new DomainError("invalid_transition", `use cancel_ticket to cancel ${key}`);
    }
    if (ticket.stage === "done" || ticket.stage === "cancelled") {
      throw new DomainError(
        "invalid_transition",
        `can't move ${key} out of ${ticket.stage}: only Andy can, in the web app`,
      );
    }
    if (!isBackwardMove(ticket.stage, to)) {
      throw new DomainError(
        "invalid_transition",
        ticket.stage === "verifying"
          ? `can't move ${key} from Post-deploy check to ${to}: it can only go back to in_progress`
          : `can't move ${key} from ${ticket.stage} to ${to}: forward is one step at a time`,
      );
    }
    await this.refuseIfInFlight(ticket);
    // Ready is what the build dispatcher picks from (ADR-0063), so a move back into it needs the
    // Ready checklist just as the forward move does.
    if (to === "ready") {
      const dor = checkDor(ticket, await this.openQuestionCount(ticket.id));
      if (!dor.met) throw new DomainError("dor_not_met", "Ready checklist not met", dor.missing);
    }
    return this.writeMove(ticket, to, actor, false, null);
  }

  /**
   * AI-1340: the web Needs-you box's Move to Done, over MCP. A ticket whose flag is settled by a
   * move to Done (a finished hand step, `todo`, sits in Backlog) moves there forced, as the web
   * button does, once no PR is open and no agent task is in flight, so neither is orphaned.
   */
  protected async doneFromNeedsYou(ticket: Ticket, actor: EventActor): Promise<Ticket> {
    const pr = await this.tracker.getLatestPullRequest(ticket.projectId, ticket.id);
    if (pr?.state === "open") {
      throw new DomainError(
        "invalid_transition",
        `can't move ${ticket.key} to done: PR #${pr.number} is open; its merge moves it`,
      );
    }
    const active = (await this.runs?.activeForTicket?.(ticket.projectId, ticket.id)) ?? [];
    if (active.length > 0) {
      throw new DomainError(
        "invalid_transition",
        `can't move ${ticket.key} to done: agent task ${active[0]?.id} is in flight`,
      );
    }
    return this.move(ticket.projectId, ticket.id, "done", actor, {
      force: true,
      reason: "Moved to Done: its Needs-you step is settled",
    });
  }

  /**
   * AI-1012 (ADR-0351): Ready for review waits on a PR, so a session may move a ticket in only
   * while it has an open PR (a PR's own open moves it anyway). A ticket finished without one (a
   * spike answered in a thread, a review, a hand step) goes from In progress straight to Done,
   * through Ready for review, once no agent task is on it; never parked where nothing moves it.
   */
  protected async finishWithoutPr(ticket: Ticket, to: Stage, actor: EventActor): Promise<Ticket> {
    const pr = await this.tracker.getLatestPullRequest(ticket.projectId, ticket.id);
    const open = pr?.state === "open";
    if (to === "ready_for_review") {
      if (open) return this.move(ticket.projectId, ticket.id, to, actor);
      throw new DomainError(
        "invalid_transition",
        `${ticket.key} has no open PR, so In review would wait on nothing. Open its PR (that moves it), or, if the work is finished without one, comment what it found and the follow-up tickets, then move it to done`,
      );
    }
    if (open) {
      throw new DomainError(
        "invalid_transition",
        `can't move ${ticket.key} to done: PR #${pr.number} is open; its merge moves it`,
      );
    }
    const active = (await this.runs?.activeForTicket?.(ticket.projectId, ticket.id)) ?? [];
    if (active.length > 0) {
      throw new DomainError(
        "invalid_transition",
        `can't move ${ticket.key} to done: agent task ${active[0]?.id} is in flight`,
      );
    }
    const reviewed = await this.move(ticket.projectId, ticket.id, "ready_for_review", actor);
    return this.move(reviewed.projectId, reviewed.id, "done", actor);
  }

  /** Refuses a session's backward move while an agent task or an open PR is on the ticket. */
  protected async refuseIfInFlight(ticket: Ticket): Promise<void> {
    const active = (await this.runs?.activeForTicket?.(ticket.projectId, ticket.id)) ?? [];
    if (active.length > 0) {
      throw new DomainError(
        "invalid_transition",
        `can't move ${ticket.key} back: agent task ${active[0]?.id} is in flight; wait for it or ask Andy to cancel it`,
      );
    }
    const pr = await this.tracker.getLatestPullRequest(ticket.projectId, ticket.id);
    if (pr?.state === "open") {
      throw new DomainError(
        "invalid_transition",
        `can't move ${ticket.key} back: PR #${pr.number} is open; close it first`,
      );
    }
  }
}

/** AI-1012: an In progress ticket finished by a session, with or without its PR. */
function finishesWithoutPr(ticket: Ticket, to: Stage): boolean {
  return ticket.stage === "in_progress" && (to === "ready_for_review" || to === "done");
}

/**
 * AI-1340: the owner's move to Done of an open ticket whose system Needs-you flag a move to Done
 * settles (`CAUSE_RULES`), as the web box's Move to Done. Agents and the system never force.
 */
function closesFromNeedsYou(ticket: Ticket, to: Stage, actor: EventActor): boolean {
  if (to !== "done" || !ticket.needsAttention) return false;
  if (ticket.stage === "done" || ticket.stage === "cancelled") return false;
  const r = ticket.needsYouReason;
  if (r?.kind !== "system" || CAUSE_RULES[r.cause].action.kind !== "move") return false;
  return can(actor, "force_move", ticket.projectId);
}

/**
 * ADR-0164: an epic's stage follows its tickets, so nobody moves it, forced or not. Three moves
 * stay: reopening a Cancelled epic; the owner closing one that waits for his check
 * (`needsCheck`, Ready for review → Done), unless its last e2e run failed (AI-858); and the
 * owner forcing an epic held in Ready for review by a failed e2e run to Done (logged as forced),
 * so an epic whose e2e can't run again isn't stuck.
 */
function checkEpicMove(epic: Ticket, to: Stage, actor: EventActor, force = false): void {
  if (epic.stage === "cancelled" && to === "backlog") return;
  // AI-858: an epic whose last e2e run failed closes only when a later run passes, or when the
  // owner forces it once all its tickets are Done.
  const refused = to === "done" ? e2eCloseRefusal(epic) : null;
  if (refused) {
    if (!force || epic.stage !== "ready_for_review") {
      throw new DomainError("invalid_transition", refused);
    }
    requireCan(actor, "epic_check", epic.projectId);
    return;
  }
  if (epic.needsCheck && epic.stage === "ready_for_review" && to === "done") {
    requireCan(actor, "epic_check", epic.projectId);
    return;
  }
  throw new DomainError(
    "invalid_transition",
    `${epic.key} is an epic: its state follows its tickets, so it can't be moved`,
  );
}
