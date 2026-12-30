import {
  AutopilotAction,
  NeedsYouReason,
  configChangeId,
  type AutopilotAskReason,
  type AutopilotLog,
  type CodeHost,
  type EventActor,
  type Project,
  type Ticket,
  type WorkTracker,
} from "@andy/contracts";
import {
  AUTOPILOT_LIMITS,
  actionComment,
  actionsInLastDay,
  undoneSubjects,
  withAction,
  type AutopilotContext,
} from "./autopilot";
import { DomainError } from "./errors";
import { AUTOPILOT_ACTOR } from "./permissions";
import { isOwnerTicketFor, ownedPrNumber } from "./pr-owner-tickets";
import { recommendationOf } from "./unowned-recommend";

/**
 * Autopilot on `pr_unowned` flags (AI-1413, ADR-0687). An unowned PR's owner ticket is flagged
 * with a note that ends with exactly one recommendation (AI-993). While Autopilot is on and that
 * recommendation is to close the PR (it conflicts with main and the App opens a fresh one, or its
 * required checks failed and no fix is coming), Autopilot closes the PR on its next pass, cancels
 * the owner ticket and logs it with Undo. Any other recommendation (merge, rebase, re-run, fix)
 * stays Andy's. Undo reopens the PR and puts the ticket and its flag back; it is refused when the
 * PR merged since or its head branch is gone. The head branch is never deleted.
 */

/** Flagged tickets one pass reads at most (ADR-0191: reads are capped before fan-out). */
export const UNOWNED_CLOSE_SCAN_MAX = 20;

/** The comment left on the PR Autopilot closes. Fixed text: no note or PR text reaches it. */
export const UNOWNED_CLOSE_COMMENT =
  "Closed by Autopilot: no ticket owns this PR and its Needs-you note recommended closing it. Undo in the control plane's Settings → Automation reopens it.";

/** The comment left on the PR Undo reopens. */
export const UNOWNED_REOPEN_COMMENT =
  "Reopened by Undo in Autopilot: the PR waits for its owner to decide.";

/** The ticket fields the rule reads off a `pr_unowned` flag. */
export type UnownedCloseTicket = Pick<
  Ticket,
  "id" | "needsAttention" | "archived" | "needsYouReason"
>;

/** What Autopilot does with a `pr_unowned` flag. */
export type UnownedCloseChoice =
  { act: true; kind: "close_unowned_pr"; reason: string } | { act: false; why: AutopilotAskReason };

/** The ticket's open `pr_unowned` flag note; null when it has none. */
export function unownedFlagNote(ticket: UnownedCloseTicket): string | null {
  if (!ticket.needsAttention || ticket.archived) return null;
  const r = ticket.needsYouReason;
  return r?.kind === "system" && r.cause === "pr_unowned" ? r.note : null;
}

/**
 * The act-or-ask rule for a `pr_unowned` flag (null: not one). Act only when the note's one
 * recommendation is to close; ask when Autopilot is off, Andy undid an earlier action on the
 * ticket, or the shared daily cap is used. A merge recommendation is the merge mode's, a
 * reviewed merge a kept path's (only Andy merges those); the rest have no rule.
 */
export function unownedCloseChoice(
  ticket: UnownedCloseTicket,
  ctx: AutopilotContext,
): UnownedCloseChoice | null {
  const note = unownedFlagNote(ticket);
  if (note === null) return null;
  if (!ctx.enabled) return { act: false, why: "off" };
  const recommended = recommendationOf(note);
  if (recommended === "merge") return { act: false, why: "merge_mode" };
  if (recommended === "review_merge") return { act: false, why: "kept_path" };
  if (recommended !== "close") return { act: false, why: "no_rule" };
  if (ctx.undone.has(ticket.id)) return { act: false, why: "undone" };
  if (ctx.lastDay >= AUTOPILOT_LIMITS.perDay) return { act: false, why: "daily_cap" };
  return {
    act: true,
    kind: "close_unowned_pr",
    reason: `Closed the PR, as its Needs-you note recommended: ${note}`.slice(0, 500),
  };
}

/** The repo and PR number an owner ticket names, from the project's repos; null when none. */
export function ownedPrOf(
  ticket: Pick<Ticket, "title" | "body">,
  repos: readonly string[],
): { repo: string; number: number } | null {
  for (const repo of repos) {
    const number = ownedPrNumber(ticket, repo);
    if (number && isOwnerTicketFor(ticket, repo, number)) return { repo, number };
  }
  return null;
}

/** The code host calls this slice makes: read the PR, close it, reopen it on Undo. */
export type UnownedCloseHost = Pick<
  CodeHost,
  "getPullRequest" | "closePullRequest" | "reopenPullRequest"
>;

function log(severity: "INFO" | "ERROR", message: string, fields: Record<string, unknown>) {
  console.log(JSON.stringify({ severity, message, component: "autopilot-unowned", ...fields }));
}

export class AutopilotUnownedClose {
  constructor(
    private readonly tracker: Pick<
      WorkTracker,
      "getProject" | "getTicket" | "listTickets" | "updateTicket" | "addComment"
    >,
    private readonly store: AutopilotLog,
    private readonly host: UnownedCloseHost,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** A pass: the project's open `pr_unowned` flags, within `budget` actions. Never throws. */
  async pass(projectId: string, budget: number): Promise<AutopilotAction[]> {
    const taken: AutopilotAction[] = [];
    try {
      if (budget <= 0) return taken;
      const project = await this.tracker.getProject(projectId);
      if (!project?.autopilot || project.paused) return taken;
      const flagged = await this.tracker.listTickets(projectId, { needsAttention: true });
      const due = flagged
        .filter((t) => unownedFlagNote(t) !== null)
        .slice(0, UNOWNED_CLOSE_SCAN_MAX);
      for (const ticket of due) {
        if (taken.length >= budget) break;
        const action = await this.close(project, ticket);
        if (action) taken.push(action);
      }
    } catch (err) {
      log("ERROR", "autopilot unowned close pass failed", { projectId, error: String(err) });
    }
    return taken;
  }

  /**
   * Takes the log's slot, then closes. The slot is taken in one atomic step with the rule, so two
   * passes can't both pass the cap. A close the host refuses (the head moved, the PR closed
   * meanwhile) or that fails gives the slot back: the row stays Andy's until the next sweep
   * judges the PR again.
   */
  private async close(project: Project, ticket: Ticket): Promise<AutopilotAction | null> {
    const projectId = project.id;
    const stage = ticket.stage;
    // An owner ticket already Done or Cancelled has nothing left to settle.
    if (stage === "done" || stage === "cancelled") return null;
    const owned = ownedPrOf(ticket, project.repos);
    if (!owned) return null;
    // Cheap first: no read of the PR unless the rule would act now.
    const first = await this.store.get(projectId);
    const at = this.now();
    const early = unownedCloseChoice(ticket, {
      enabled: true,
      undone: undoneSubjects(first),
      lastDay: actionsInLastDay(first, at),
    });
    if (!early?.act) return null;
    const pr = await this.host.getPullRequest(owned.repo, owned.number);
    // Closed or merged already: the sweep or webhook settles the ticket. Forks: never acted on.
    if (!pr || pr.state !== "open" || pr.fromFork) return null;
    const id = configChangeId();
    const reserved = await this.store.update(projectId, (state) => {
      const current = state ?? { actions: [] };
      const choice = unownedCloseChoice(ticket, {
        enabled: true,
        undone: undoneSubjects(current),
        lastDay: actionsInLastDay(current, at),
      });
      if (!choice?.act) return { state: current, result: null };
      const action = AutopilotAction.parse({
        id,
        projectId,
        kind: choice.kind,
        subject: {
          type: "ticket",
          id: ticket.id,
          title: `${ticket.key}: ${ticket.title}`.slice(0, 200),
        },
        reason: choice.reason,
        at: at.toISOString(),
        pullRequest: { number: pr.number, url: pr.url },
        undoneAt: null,
        undoneBy: null,
        restore: {
          stage,
          needsYouReason: ticket.needsYouReason,
          sentBackReason: ticket.sentBackReason,
        },
      });
      return { state: { actions: withAction(current.actions, action) }, result: action };
    });
    if (!reserved) return null;
    let closed = false;
    try {
      closed = await this.host.closePullRequest(
        owned.repo,
        owned.number,
        pr.headSha,
        UNOWNED_CLOSE_COMMENT,
      );
    } catch (err) {
      log("ERROR", "autopilot couldn't close an unowned PR", {
        projectId,
        ticket: ticket.key,
        pr: owned.number,
        error: String(err),
      });
    }
    if (!closed) {
      await this.store.update(projectId, (state) => ({
        state: { actions: (state?.actions ?? []).filter((a) => a.id !== reserved.id) },
        result: null,
      }));
      return null;
    }
    log("INFO", "autopilot closed an unowned PR", {
      projectId,
      ticket: ticket.key,
      pr: owned.number,
    });
    // The PR is closed: its owner ticket has nothing left (the webhook would cancel it too).
    await this.tracker
      .updateTicket(
        projectId,
        ticket.id,
        {
          fields: { needsAttention: false },
          stage: {
            to: "cancelled",
            forced: true,
            reason: `PR #${owned.number} closed by Autopilot: nothing left for this ticket.`,
          },
        },
        AUTOPILOT_ACTOR,
      )
      .catch((err: unknown) =>
        log("ERROR", "autopilot follow-up failed: cancel", { projectId, error: String(err) }),
      );
    await this.tracker
      .addComment(projectId, ticket.id, actionComment(reserved), AUTOPILOT_ACTOR)
      .catch((err: unknown) =>
        log("ERROR", "autopilot follow-up failed: comment", { projectId, error: String(err) }),
      );
    return reserved;
  }

  /**
   * Undo (`Autopilot.undo` checked the owner and marked it undone): the PR is reopened, then the
   * owner ticket goes back to its stage with its flag. Refused, with the reason, when the PR
   * merged since, its head branch is gone, or it can't be read. Safe to repeat: an open PR
   * passes.
   */
  async putBack(projectId: string, action: AutopilotAction, actor: EventActor): Promise<void> {
    const ticket = await this.tracker.getTicket(projectId, action.subject.id);
    if (!ticket)
      throw new DomainError("invalid_reference", `ticket ${action.subject.id} not found`);
    const project = await this.tracker.getProject(projectId);
    const owned = ownedPrOf(ticket, project?.repos ?? []);
    if (!owned) {
      throw new DomainError("invalid_repo", `${ticket.key} names no PR in the project's repos`);
    }
    const n = owned.number;
    const outcome = await this.host.reopenPullRequest(owned.repo, n, UNOWNED_REOPEN_COMMENT);
    if (outcome === "merged") {
      throw new DomainError(
        "not_acceptable",
        `PR #${n} merged since it was closed: nothing to undo`,
      );
    }
    if (outcome === "branch_missing") {
      throw new DomainError(
        "not_acceptable",
        `PR #${n} can't be reopened: its branch was deleted. The App opens a fresh PR instead`,
      );
    }
    if (outcome === "missing") {
      throw new DomainError("invalid_repo", `PR #${n} can't be read in ${owned.repo}`);
    }
    const reason = NeedsYouReason.safeParse(action.restore?.needsYouReason);
    const stage = action.restore?.stage;
    await this.tracker.updateTicket(
      projectId,
      ticket.id,
      {
        fields: {
          needsAttention: true,
          needsYouReason: reason.success ? reason.data : null,
        },
        ...(stage && ticket.stage === "cancelled"
          ? { stage: { to: stage, forced: true, reason: "Undo of an Autopilot action" } }
          : {}),
      },
      actor,
    );
  }
}
