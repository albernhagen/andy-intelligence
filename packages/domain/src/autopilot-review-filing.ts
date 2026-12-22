import {
  AutopilotAction,
  configChangeId,
  type AutopilotLog,
  type AutopilotLogState,
  type EventActor,
  type Project,
  type SystemReviewFinding,
  type SystemReviewRun,
  type SystemReviewStore,
  type SystemReviewSummary,
  type Ticket,
  type WorkTracker,
} from "@andy/contracts";
import { actionComment, withAction } from "./autopilot";
import { DomainError } from "./errors";
import { AUTOPILOT_ACTOR } from "./permissions";
import type { SystemReviewsPage } from "./system-reviews-page";
import type { TicketService } from "./tickets";
import { weekOf } from "./weekly-reviews";

/**
 * Autopilot files weekly review findings and the weekly summary's recommended next tickets (AI-943,
 * ADR-0463, epic AI-938). While a project's Autopilot is on, a weekly review that stores a high or
 * critical open finding gets it filed as an Ideas ticket (the finding marked ticketed, as Andy's
 * Create ticket does), and a weekly summary that lands gets its next tickets filed the same way.
 * A candidate whose title matches an open ticket is skipped, and at most `REVIEW_FILINGS_PER_WEEK`
 * are filed per project per week. Each filing is logged with Undo, which cancels the ticket and
 * opens the finding again; Autopilot never files that finding a second time. Medium and low
 * findings, and dismissals, stay Andy's.
 */

/** Tickets filed per project per week (ADR-0028), findings and summary tickets together. */
export const REVIEW_FILINGS_PER_WEEK = 5;

/** The severities Autopilot files; the rest stay Andy's. Critical first. */
const FILED_SEVERITIES = ["critical", "high"] as const;

/** Findings and summary tickets one call reads at most (ADR-0191). */
const CANDIDATES_MAX = 20;

/** A title as compared for duplicates: case, spacing and punctuation at the ends don't count. */
export const titleKey = (title: string): string =>
  title
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/^[\s.:;,-]+|[\s.:;,-]+$/g, "");

/** Whether `ticket` is open (not done, cancelled or archived) with the same title as a candidate. */
export function matchesOpenTicket(
  titles: readonly string[],
  tickets: readonly Pick<Ticket, "title" | "stage" | "archived">[],
): boolean {
  const wanted = new Set(titles.map(titleKey));
  return tickets.some(
    (t) =>
      !t.archived && t.stage !== "done" && t.stage !== "cancelled" && wanted.has(titleKey(t.title)),
  );
}

/** Filings logged in `at`'s week, undone ones too (the slot was spent). */
export function filingsThisWeek(
  state: Pick<AutopilotLogState, "actions"> | null,
  at: Date,
): number {
  const week = weekOf(at);
  return (state?.actions ?? []).filter(
    (a) => a.kind === "file_review_ticket" && weekOf(a.at) === week,
  ).length;
}

/** Findings Autopilot filed, undone ones too: an undone finding stays Andy's. */
function filedFindings(state: Pick<AutopilotLogState, "actions"> | null): Set<string> {
  return new Set(
    (state?.actions ?? [])
      .filter((a) => a.kind === "file_review_ticket" && a.restore?.finding)
      .map((a) => `${a.restore?.finding?.runId}/${a.restore?.finding?.findingId}`),
  );
}

/** A weekly run's open high and critical findings, worst first, capped. Pure. */
export function fileableFindings(run: Pick<SystemReviewRun, "source" | "findings">) {
  if (run.source.kind !== "weekly_review") return [];
  return FILED_SEVERITIES.flatMap((severity) =>
    run.findings.filter((f) => f.status === "open" && f.severity === severity),
  ).slice(0, CANDIDATES_MAX);
}

function log(severity: "INFO" | "ERROR", message: string, fields: Record<string, unknown>) {
  console.log(
    JSON.stringify({ severity, message, component: "autopilot-review-filing", ...fields }),
  );
}

/** What one filing makes: its Ideas ticket, and the finding it settles, if any. */
interface Candidate {
  /** The ticket's title. */
  title: string;
  /** Titles an open ticket may already carry for it. */
  titles: string[];
  reason: string;
  finding: { runId: string; findingId: string } | null;
  make: () => Promise<Ticket>;
}

export interface ReviewFilingDeps {
  tracker: Pick<WorkTracker, "getProject" | "getTicket" | "listTickets" | "addComment">;
  store: AutopilotLog;
  reviews: Pick<SystemReviewStore, "update">;
  page: Pick<SystemReviewsPage, "decide">;
  tickets: Pick<TicketService, "create" | "cancel">;
  now?: () => Date;
  newId?: () => string;
}

export class AutopilotReviewFiling {
  private readonly tracker: ReviewFilingDeps["tracker"];
  private readonly store: AutopilotLog;
  private readonly reviews: ReviewFilingDeps["reviews"];
  private readonly page: ReviewFilingDeps["page"];
  private readonly tickets: ReviewFilingDeps["tickets"];
  private readonly now: () => Date;
  private readonly newId: () => string;

  constructor(deps: ReviewFilingDeps) {
    this.tracker = deps.tracker;
    this.store = deps.store;
    this.reviews = deps.reviews;
    this.page = deps.page;
    this.tickets = deps.tickets;
    this.now = deps.now ?? (() => new Date());
    this.newId = deps.newId ?? (() => configChangeId());
  }

  /** A weekly review run was stored: files its open high and critical findings. Never throws. */
  async onRun(run: SystemReviewRun): Promise<AutopilotAction[]> {
    try {
      const findings = fileableFindings(run);
      if (findings.length === 0) return [];
      const project = await this.activeProject(run.projectId);
      if (!project) return [];
      const label = run.type.charAt(0).toUpperCase() + run.type.slice(1);
      return await this.fileAll(
        project,
        findings.map((f) => this.findingCandidate(run, f, label)),
      );
    } catch (err) {
      log("ERROR", "autopilot review filing failed", {
        projectId: run.projectId,
        runId: run.id,
        error: String(err),
      });
      return [];
    }
  }

  /** A weekly summary was written: files its recommended next tickets. Never throws. */
  async onSummary(summary: SystemReviewSummary): Promise<AutopilotAction[]> {
    try {
      if (summary.status !== "done" || summary.nextTickets.length === 0) return [];
      const project = await this.activeProject(summary.projectId);
      if (!project) return [];
      return await this.fileAll(
        project,
        summary.nextTickets.slice(0, CANDIDATES_MAX).map((t) => ({
          title: t.title,
          titles: [t.title],
          reason: `Filed the weekly summary's recommended next ticket in Ideas: ${t.why}`.slice(
            0,
            500,
          ),
          finding: null,
          make: () =>
            this.tickets.create(
              summary.projectId,
              {
                title: t.title.slice(0, 200),
                body: `From the weekly summary of the week of ${summary.week} (recommended next ticket).\n\nWhy: ${t.why}`.slice(
                  0,
                  20_000,
                ),
              },
              AUTOPILOT_ACTOR,
            ),
        })),
      );
    } catch (err) {
      log("ERROR", "autopilot summary filing failed", {
        projectId: summary.projectId,
        week: summary.week,
        error: String(err),
      });
      return [];
    }
  }

  private async activeProject(projectId: string): Promise<Project | null> {
    const project = await this.tracker.getProject(projectId);
    return project?.autopilot && !project.paused ? project : null;
  }

  private findingCandidate(run: SystemReviewRun, f: SystemReviewFinding, label: string): Candidate {
    const title = `${label} review: ${f.title}`.slice(0, 200);
    return {
      title,
      titles: [title, f.title],
      reason: `Filed the weekly ${run.type} review's ${f.severity} finding ${f.id} in Ideas.`,
      finding: { runId: run.id, findingId: f.id },
      make: async () => {
        const decided = await this.page.decide(
          run.projectId,
          run.id,
          f.id,
          { decision: "ticket" },
          AUTOPILOT_ACTOR,
        );
        if (!decided.ticket) throw new DomainError("not_acceptable", "no ticket was made");
        return decided.ticket;
      },
    };
  }

  /**
   * Files each candidate in turn: skipped when an open ticket has its title or Autopilot already
   * filed that finding (undone or not); stops at the week's cap. A slot is taken in the log before
   * the ticket is made, so two calls can't pass the cap together; a failed make gives it back.
   */
  private async fileAll(project: Project, candidates: Candidate[]): Promise<AutopilotAction[]> {
    const taken: AutopilotAction[] = [];
    const open: Pick<Ticket, "title" | "stage" | "archived">[] = [
      ...(await this.tracker.listTickets(project.id)),
    ];
    for (const c of candidates) {
      if (matchesOpenTicket(c.titles, open)) continue;
      const action = await this.fileOne(project.id, c);
      if (action === "cap") break;
      if (!action) continue;
      taken.push(action);
      // Later candidates in this call match this one's title too.
      open.push({ title: c.title, stage: "backlog", archived: false });
    }
    return taken;
  }

  private async fileOne(projectId: string, c: Candidate): Promise<AutopilotAction | "cap" | null> {
    const at = this.now();
    const id = this.newId();
    const slot = await this.store.update<AutopilotAction | "cap" | "filed">(projectId, (state) => {
      const current = state ?? { actions: [] };
      if (c.finding && filedFindings(current).has(`${c.finding.runId}/${c.finding.findingId}`)) {
        return { state: current, result: "filed" as const };
      }
      if (filingsThisWeek(current, at) >= REVIEW_FILINGS_PER_WEEK) {
        return { state: current, result: "cap" as const };
      }
      // The ticket isn't made yet: its id and key replace these once it is.
      const action = AutopilotAction.parse({
        id,
        projectId,
        kind: "file_review_ticket",
        subject: { type: "ticket", id: projectId, title: c.title.slice(0, 200) },
        reason: c.reason,
        at: at.toISOString(),
        pullRequest: null,
        undoneAt: null,
        undoneBy: null,
        restore: {
          needsYouReason: null,
          sentBackReason: null,
          ...(c.finding ? { finding: c.finding } : {}),
        },
      });
      return { state: { actions: withAction(current.actions, action) }, result: action };
    });
    if (slot === "cap") return "cap";
    if (slot === "filed") return null;

    let ticket: Ticket;
    try {
      ticket = await c.make();
    } catch (err) {
      await this.store.update(projectId, (state) => ({
        state: { actions: (state?.actions ?? []).filter((a) => a.id !== id) },
        result: null,
      }));
      log("ERROR", "autopilot couldn't file a review ticket", {
        projectId,
        title: c.title,
        error: String(err),
      });
      return null;
    }
    const done = AutopilotAction.parse({
      ...slot,
      subject: {
        type: "ticket",
        id: ticket.id,
        title: `${ticket.key}: ${ticket.title}`.slice(0, 200),
      },
    });
    await this.store.update(projectId, (state) => ({
      state: { actions: (state?.actions ?? []).map((a) => (a.id === id ? done : a)) },
      result: null,
    }));
    await this.tracker
      .addComment(projectId, ticket.id, actionComment(done), AUTOPILOT_ACTOR)
      .catch((err: unknown) =>
        log("ERROR", "autopilot follow-up failed: comment", { projectId, error: String(err) }),
      );
    log("INFO", "autopilot filed a review ticket", { projectId, ticket: ticket.key });
    return done;
  }

  /**
   * Undo (`Autopilot.undo` checked the owner and marked it undone): the ticket is cancelled and the
   * finding opens again, as if Andy had not pressed Create ticket. Refused once the ticket left
   * Ideas: Andy or the platform has begun working it.
   */
  async putBack(projectId: string, action: AutopilotAction, actor: EventActor): Promise<void> {
    const ticket = await this.tracker.getTicket(projectId, action.subject.id);
    if (ticket && ticket.stage !== "cancelled") {
      if (ticket.stage !== "backlog" || (ticket.upNextRank ?? null) !== null) {
        throw new DomainError(
          "not_acceptable",
          `${ticket.key} left Ideas: cancel it by hand if you don't want it`,
        );
      }
      await this.tickets.cancel(projectId, ticket.id, actor, "Autopilot's filing was undone.");
    }
    const finding = action.restore?.finding;
    if (!finding) return;
    await this.reviews.update(projectId, finding.runId, (run) => {
      const f = run?.findings.find((x) => x.id === finding.findingId);
      if (!run || !f || f.status !== "ticketed") return null;
      return {
        ...run,
        findings: run.findings.map((x) =>
          x.id === f.id
            ? { ...x, status: "open" as const, ticketKey: null, reason: null, decidedAt: null }
            : x,
        ),
      };
    });
  }
}
