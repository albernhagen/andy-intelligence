import {
  AutopilotAction,
  configChangeId,
  type AutopilotAskReason,
  type AutopilotLog,
  type DocsPullRequest,
  type EventActor,
  type SectionId,
  type SectionProposalRow,
  type WorkTracker,
} from "@andy/contracts";
import {
  AUTOPILOT_LIMITS,
  actionsInLastDay,
  undoneSubjects,
  withAction,
  type AutopilotContext,
} from "./autopilot";
import { AUTOPILOT_ACTOR } from "./permissions";
import type { SectionEditService } from "./section-edits";
import { isAutopilotDocFix, sectionProposalRow, sectionProposalTitle } from "./section-proposals";
import { SECTIONS, type SectionService } from "./sections";

/**
 * Autopilot on weekly-review doc fixes (AI-1415, ADR-0709). The weekly review's fixes to Product
 * and Architecture sections wait as one inbox row per project. While Autopilot is on and every
 * pending doc change is a review fix to an Architecture section other than Decisions, Autopilot
 * sends them as one docs PR on its next pass and logs it with Undo. That PR always waits for
 * Andy's merge (`unownedMergeMiss`, by its branch). Anything else leaves the whole row to Andy,
 * because a docs PR holds every pending change. Undo closes the PR; the fixes stay pending.
 * AI-1463: opening the PR publishes the text, so text that may be private is never sent.
 */

/** What the rule reads of the inbox row. */
export type DocFixRow = Pick<
  SectionProposalRow,
  "sections" | "otherChanges" | "docsPrOpen" | "heldUntil" | "sendFailedAt" | "privateTextAt"
>;

/** What Autopilot's log says of a section's fixes: the last one sent, and whether Andy undid any. */
export type DocFixesSent = ReadonlyMap<SectionId, { at: string; undone: boolean }>;

/** What the rule reads besides the row. */
export interface DocFixContext extends AutopilotContext {
  docFixesSent: DocFixesSent;
  now: Date;
}

export type DocFixChoice =
  { act: true; kind: "send_doc_fixes"; reason: string } | { act: false; why: AutopilotAskReason };

/** Each section's sent fixes, from the project's log. */
export function docFixesSent(
  actions: readonly Pick<AutopilotAction, "kind" | "at" | "undoneAt" | "sections">[],
): DocFixesSent {
  const sent = new Map<SectionId, { at: string; undone: boolean }>();
  for (const a of actions) {
    if (a.kind !== "send_doc_fixes") continue;
    for (const id of a.sections ?? []) {
      const was = sent.get(id);
      sent.set(id, {
        at: was && was.at > a.at ? was.at : a.at,
        undone: a.undoneAt !== null || was?.undone === true,
      });
    }
  }
  return sent;
}

/**
 * The act-or-ask rule for a project's doc fixes. Andy's: a fix on a Product section or on
 * Decisions, any unsent change of his, a chat's or the first fill's (the PR would carry it), a
 * section whose earlier fix he undid, a fix whose send didn't finish, one whose text may be
 * private (AI-1463), and one whose PR closed without merging (each tried once, never in a loop).
 * Then the limits: Autopilot's day and the docs PRs an hour.
 */
export function docFixChoice(row: DocFixRow, ctx: DocFixContext): DocFixChoice {
  const why = askReason(row, ctx);
  if (why) return { act: false, why };
  const fixes = row.sections.map((s) =>
    s.reason ? `${SECTIONS[s.id].title} (${s.reason})` : SECTIONS[s.id].title,
  );
  return {
    act: true,
    kind: "send_doc_fixes",
    reason: `Sent the weekly review's fixes as one docs PR you merge: ${fixes.join("; ")}`.slice(
      0,
      500,
    ),
  };
}

function askReason(row: DocFixRow, ctx: DocFixContext): AutopilotAskReason | null {
  if (!ctx.enabled) return "off";
  if (row.docsPrOpen) return "docs_pr_open";
  const andys = row.sections.filter(
    (s) => !isAutopilotDocFix({ sectionId: s.id, source: "review" }),
  );
  if (andys.some((s) => SECTIONS[s.id].page === "product")) return "product_section";
  if (andys.length > 0) return "decisions_section";
  if (row.otherChanges) return "other_doc_changes";
  const sent = row.sections.map((s) => ({ at: s.at, last: ctx.docFixesSent.get(s.id) }));
  if (sent.some((s) => s.last?.undone)) return "undone";
  const failedAt = row.sendFailedAt;
  if (failedAt && sent.some((s) => s.at <= failedAt)) return "doc_fixes_send_failed";
  const privateAt = row.privateTextAt;
  if (privateAt && sent.some((s) => s.at <= privateAt)) return "doc_fixes_private_text";
  if (sent.some((s) => s.last && s.at <= s.last.at)) return "doc_fixes_sent_once";
  if (ctx.lastDay >= AUTOPILOT_LIMITS.perDay) return "daily_cap";
  if (row.heldUntil && Date.parse(row.heldUntil) > ctx.now.getTime()) return "docs_pr_cap";
  return null;
}

function log(severity: "INFO" | "ERROR", message: string, fields: Record<string, unknown>) {
  console.log(JSON.stringify({ severity, message, component: "autopilot-doc-fixes", ...fields }));
}

export class AutopilotDocFixes {
  constructor(
    private readonly tracker: Pick<WorkTracker, "getProject" | "updateProject">,
    private readonly store: AutopilotLog,
    private readonly edits: Pick<
      SectionEditService,
      "refresh" | "docsPrCapUntil" | "sendReviewFixes" | "undoSend"
    >,
    private readonly pages: Pick<SectionService, "read">,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** A pass: at most one docs PR for the project. Never throws. */
  async pass(projectId: string, budget: number): Promise<AutopilotAction[]> {
    try {
      if (budget <= 0 || !(await this.due(projectId))) return [];
      const until = this.edits.docsPrCapUntil();
      if (until) {
        // Kept on the project, so the inbox says why on every instance.
        await this.tracker.updateProject(projectId, { docFixesHeldUntil: until.toISOString() });
        return [];
      }
      // The page read drops fixes main has outgrown; unreadable, a stale one can't be told.
      const page = await this.pages.read(projectId, "architecture", AUTOPILOT_ACTOR);
      const row = page.readable ? await this.due(projectId) : null;
      const action = row && (await this.send(projectId, row));
      return action ? [action] : [];
    } catch (err) {
      log("ERROR", "autopilot doc fix pass failed", { projectId, error: String(err) });
      return [];
    }
  }

  /** The project's row when the rule would send it now, else null. */
  private async due(projectId: string): Promise<SectionProposalRow | null> {
    let project = await this.tracker.getProject(projectId);
    if (!project?.autopilot || project.paused) return null;
    const unsettled = project.docsPullRequest !== null || project.docFixSend?.status === "sending";
    if (unsettled && sectionProposalRow(project)) {
      // Notices a docs PR merged or closed on GitHub, so its row doesn't linger, and closes a
      // partial one a cut-off send left.
      await this.edits.refresh(projectId);
      project = await this.tracker.getProject(projectId);
    }
    const row = project && sectionProposalRow(project);
    if (!row) return null;
    return docFixChoice(row, this.context(await this.store.get(projectId))).act ? row : null;
  }

  private context(state: Awaited<ReturnType<AutopilotLog["get"]>>): DocFixContext {
    const now = this.now();
    return {
      enabled: true,
      undone: undoneSubjects(state),
      lastDay: actionsInLastDay(state, now),
      docFixesSent: docFixesSent(state?.actions ?? []),
      now,
    };
  }

  /**
   * Takes the log's slot in one atomic step with the rule, so two passes can't both send, then
   * opens the PR. A send that fails or is held gives the slot back; `SectionEditService` keeps
   * on the project that it held them, or that it failed once it began opening a PR, so the same
   * fixes aren't tried again.
   */
  private async send(projectId: string, row: SectionProposalRow): Promise<AutopilotAction | null> {
    const id = configChangeId();
    const at = this.now().toISOString();
    const reserved = await this.store.update(projectId, (state) => {
      const current = state ?? { actions: [] };
      const choice = docFixChoice(row, this.context(current));
      if (!choice.act) return { state: current, result: null };
      const action = AutopilotAction.parse({
        id,
        projectId,
        kind: choice.kind,
        subject: {
          type: "doc_fixes",
          id: projectId,
          title: sectionProposalTitle(row).slice(0, 200),
        },
        reason: choice.reason,
        at,
        pullRequest: null,
        undoneAt: null,
        undoneBy: null,
        sections: row.sections.map((s) => s.id),
      });
      return { state: { actions: withAction(current.actions, action) }, result: action };
    });
    if (!reserved) return null;
    let pr: DocsPullRequest | null;
    try {
      const chosen = row.sections.map((s) => ({ sectionId: s.id, at: s.at }));
      pr = await this.edits.sendReviewFixes(projectId, chosen, AUTOPILOT_ACTOR);
    } catch (err) {
      await this.release(projectId, id);
      log("ERROR", "autopilot couldn't send doc fixes", { projectId, error: String(err) });
      return null;
    }
    if (!pr) {
      await this.release(projectId, id);
      log("INFO", "autopilot held doc fixes: the text may be private", { projectId });
      return null;
    }
    const done = await this.logPr(projectId, reserved, pr);
    log("INFO", "autopilot sent doc fixes", { projectId, pr: pr.number, sections: done.sections });
    return done;
  }

  /** Gives back the log's slot; one Andy undid meanwhile stays, so its sections stay his. */
  private async release(projectId: string, id: string): Promise<void> {
    await this.store.update(projectId, (state) => ({
      state: { actions: (state?.actions ?? []).filter((a) => a.id !== id || a.undoneAt) },
      result: null,
    }));
  }

  /**
   * Adds the PR to the action as logged now, keeping an Undo pressed on another instance while the
   * PR was opening; that Undo may have found no PR to close, so an undone action's PR closes here.
   */
  private async logPr(
    projectId: string,
    reserved: AutopilotAction,
    pr: DocsPullRequest,
  ): Promise<AutopilotAction> {
    const pullRequest = { number: pr.number, url: pr.url };
    const logged = await this.store
      .update<AutopilotAction | null>(projectId, (state) => {
        const actions = (state?.actions ?? []).map((a) =>
          a.id === reserved.id ? { ...a, pullRequest } : a,
        );
        return { state: { actions }, result: actions.find((a) => a.id === reserved.id) ?? null };
      })
      // The action stays logged without its PR; Undo then finds the PR on the project.
      .catch((err: unknown) => {
        log("ERROR", "autopilot action's PR not logged", { projectId, error: String(err) });
        return null;
      });
    const done = logged ?? { ...reserved, pullRequest };
    if (done.undoneAt && done.undoneBy) {
      await this.putBack(projectId, done, done.undoneBy).catch((err: unknown) =>
        log("ERROR", "undone docs PR not closed", { projectId, error: String(err) }),
      );
    }
    return done;
  }

  /** Undo (`Autopilot.undo` checked the owner and marked it): the PR closes, the fixes stay. */
  async putBack(projectId: string, action: AutopilotAction, actor: EventActor): Promise<void> {
    // The send may have logged its PR since the action was read.
    const logged = (await this.store.get(projectId))?.actions.find((a) => a.id === action.id);
    const number = (logged?.pullRequest ?? action.pullRequest)?.number ?? null;
    await this.edits.undoSend(projectId, { number, at: action.at }, actor);
  }
}
