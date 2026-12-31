import {
  AUTOPILOT_LOG_MAX,
  AutopilotAction,
  ConfigProposalDiff,
  configChangeId,
  type AutopilotActionKind,
  type AutopilotAskReason,
  type AutopilotLog,
  type AutopilotLogState,
  type AutopilotView,
  type CodeHost,
  type ConfigChange,
  type ConfigChangeStore,
  type EventActor,
  type WorkTracker,
} from "@andy/contracts";
import type { ConfigProposals } from "./config-proposals";
import { DomainError, OverBudget } from "./errors";
import { keptFiles } from "./merge-verdict";
import { AUTOPILOT_ACTOR, requireCan } from "./permissions";

/**
 * Autopilot (AI-716, ADR-0247). With a project's `autopilot` switch on, the platform takes the
 * recommended action itself on Needs-you items where Andy's only job is pressing the main
 * button. It acts as `autopilot`, which `can` lets do only `AUTOPILOT_ACTIONS`. Every action is
 * logged per project with an Undo; an undone item is never decided by Autopilot again. Capped
 * per project per day and per pass (ADR-0191). This slice (AI-717) decides config proposals by
 * their recommendation; AI-718 adds failed-task restarts (`AutopilotTasks`); AI-719 moves
 * move-to-Done flags and settles reasonless ones; AI-720 approves complete epic breakdowns
 * (`AutopilotDrafts`); AI-721 says on every other item why it waits (`autopilot-why.ts`) and
 * lists the day's actions in the digests (`autopilot-digest.ts`); AI-758 accepted complete
 * milestone interviews until AI-959 removed the interview.
 */

/** Caps on automatic actions (ADR-0191: automatic work is capped). */
export const AUTOPILOT_LIMITS = {
  /** Actions per project per rolling 24 hours; past it, items wait for Andy. */
  perDay: 10,
  /** Actions one pass takes at most. */
  perPass: 5,
  /**
   * AI-1045: repair refines (`refine_again`) for gaps refine fills itself (EARS wording, a size
   * reason) per project per rolling 24 hours, apart from `perDay`, so a batch of not-ready
   * tickets never reaches Andy for want of the shared cap. One refine costs cents.
   */
  repairsPerDay: 40,
  /** AI-1045: repair refines one ticket gets before it waits for Andy. */
  repairTries: 2,
  /**
   * AI-1015: tickets whose recommended answers Autopilot takes per project per rolling 24 hours,
   * apart from `perDay`, so a pile of held questions (103 on 64 tickets on Dec 22) never waits on
   * the shared cap. An answer spends nothing itself; the refine or build it frees is capped by
   * its own dials.
   */
  answersPerDay: 50,
  /** AI-1015: tickets one pass answers at most, apart from `perPass`. */
  answersPerPass: 10,
} as const;

/** Kinds with their own daily cap, so they use none of the shared `perDay` (AI-1045, AI-1015). */
export const OWN_CAP_KINDS: ReadonlySet<AutopilotActionKind> = new Set([
  "refine_again",
  "accept_recommendation",
  "file_review_ticket",
  // AI-947: at most 2 a project a week, under `CHANGE_FOLLOW_UP_LIMITS`.
  "revert_change",
  "retire_rule",
]);

/** Why Autopilot left an item for Andy, as one sentence for the item (AI-721: "Why you"). */
export const AUTOPILOT_ASK_TEXT: Record<AutopilotAskReason, string> = {
  off: "Autopilot is off for this project.",
  no_recommendation: "Nothing recommends one choice over another, so the choice is yours.",
  undone: "You undid Autopilot's earlier choice here, so it leaves this one to you.",
  daily_cap: "Autopilot reached its daily limit for this project; it picks up again tomorrow.",
  platform_feedback:
    "It is feedback for the platform, filed on its own up to its own daily limit; file or keep it yourself.",
  spend: "It spends money beyond what your spend caps already allow.",
  secrets_or_cloud: "It touches secrets or cloud settings, which only you change.",
  kept_path: "It merges a file only you merge.",
  lands_unreviewed: "Accepting it would change a file that merges without your review.",
  goal_change: "It changes what the project is for.",
  restarted_once:
    "Autopilot already started this task again once in the last 24 hours after a change, and it failed again, so it waits for you: read the task log for why.",
  sent_back_once:
    "Its build was already sent back to refine once and failed the same way again, so it waits for you: read the task log, then narrow it, close it or say what should change.",
  hand_step:
    "It is a step only you can do by hand (a grant, an apply, a secret); it closes once done, or move it to Done yourself.",
  required_question:
    "It has a required question only you can answer; once you answer it, the redraft comes back to Autopilot.",
  adds_epics:
    "It proposes further epics for the milestone, which changes the milestone's plan, so you decide it.",
  answer_needed:
    "It asks a question about what to build with no recommended answer Autopilot can take, so the answer is yours.",
  waits_for_change:
    "Starting it again now would fail the same way; Autopilot starts it again once, after the next deploy or commit on main, unless you do first.",
  platform_fault:
    "The platform is at fault, so starting it again won't help until the platform is fixed.",
  costly_answer:
    "A wrong answer would spend money or touch access or security, so only you decide it.",
  sensitive_answer:
    "It is about security, access, spending, merge rules, the project's goal or a milestone, so only you decide it.",
  facts_needed:
    "Only you have the answer (data, an account or something you saw), so taking the recommendation would settle it with nothing.",
  no_cost_rating:
    "It was asked before refine's cost of a wrong guess was kept, so Autopilot can't tell whether it may answer it.",
  in_grace:
    "Autopilot approves it once it has waited 6 hours with no required question open; until then it is yours to look at first.",
  next_pass:
    "Autopilot takes the recommended action on its next pass; act now if you want a different choice.",
  merge_mode:
    "Autopilot never merges; the project's merge mode or the PR's checks leave this merge to you.",
  security: "Security alerts and review findings need your judgement; Autopilot decides none.",
  no_rule: "Autopilot has no rule for this kind of item yet, so it waits for you.",
  halts_all_work: "It stops all work, so Autopilot never settles it: you see it first.",
  waits_for_reset:
    "Its task couldn't start (often because GitHub's hourly API limit was used up); Autopilot starts it again once an hour has passed, unless you do first.",
  held_questions:
    "Its held questions wait to be asked when the question caps allow; answer or accept them to finish it sooner.",
  fix_route:
    "No model route could start its task; once you fix the project's model settings or the ticket's model pin, Autopilot starts it once on its next pass, unless you do first.",
  builds_off:
    "Its build couldn't start because the project's builds are off; once you turn them on, Autopilot starts it once on its next pass, unless you do first.",
  waits_for_cap:
    "Its task couldn't start at a cap (a full agent task slot, the spend cap or the quota reserve); Autopilot starts it again once an hour has passed, unless you do first.",
  refined_once:
    "Autopilot already refined it once for what the Ready checklist misses, and it is still not ready: refine it with Claude.",
  answers_pending:
    "You answered some of its questions and the draft hasn't been redrafted with them yet: send them, or answer the rest.",
  acted_already:
    "Autopilot or Do all already acted on it since it was flagged: its task or move is under way.",
  waits_for_quota:
    "Its task stopped at the usage limit; Autopilot starts it again once, when the quota reading shows the limit reset, unless you do first.",
  timed_out:
    "Its build timed out on both attempts, so it is likely too big. Auto-refine is off: refine it to narrow or split it, or turn auto-refine on.",
  has_open_pr:
    "Its PR is open, so its merge moves it on; the no-PR flag was out of date and Autopilot cleared it.",
  paused:
    "The project is paused, so nothing starts or moves there until you resume it (Settings → Automation).",
  fresh_build_once:
    "This ticket already had its one fresh build from main, and its PR's fix tasks ran out again, so it waits for you: fix the PR's branch by hand or close it.",
  fix_pushed_nothing:
    "Its fix task pushed nothing, and no more fix tasks start on that commit on their own: fix the PR's branch by hand, or close the PR.",
  deploy_fix_once:
    "Autopilot already started one fix build for this ticket's failed deploy, so it waits for you: read the deploy run and the fix build's result, then start a fix build again or move the ticket by hand.",
  eval_fix_once:
    "Autopilot already started one fix build for this ticket's eval score drop, so it waits for you: read the fix build's result, then start a fix build again or cancel the ticket.",
  recomputed_once:
    "Autopilot already recomputed this epic's stage once in the last 24 hours, so it waits for you: read the note, then recompute it again.",
  replaces_tickets:
    "Its questions propose closing, replacing or duplicating existing tickets, which changes the plan, so you decide it.",
  product_section:
    "A fix is on a Product section, which says what the project is for, so you send or discard it.",
  decisions_section:
    "A fix is on Decisions, the record of what you decided, so you send or discard it.",
  other_doc_changes:
    "A doc change from you, a chat or the first fill is waiting too and would go in the same PR, so you send them.",
  docs_pr_open: "Its docs PR is open and waits for its merge; this row goes once it merges.",
  doc_fixes_sent_once:
    "Autopilot already sent these fixes once and their docs PR closed without merging, so they wait for you: send or discard them.",
  doc_fixes_send_failed:
    "Autopilot tried to send these fixes and couldn't finish their docs PR, so they wait for you: send or discard them.",
  doc_fixes_private_text:
    "A fix may hold a secret, an email address or a link to a site these docs don't link to, so Autopilot sent nothing: read the fixes before you send or discard them.",
  docs_pr_cap:
    "The limit of 5 docs PRs an hour is reached; Autopilot sends the fixes on a pass after it frees.",
  cant_accept:
    "Its draft can't be accepted as it stands (no epics yet, the milestone isn't approved, or a ticket fails its check), so it waits for you.",
};

/** What Autopilot does with one item: act, or leave it for Andy and say why. */
export type AutopilotChoice =
  | { act: true; kind: AutopilotActionKind; reason: string }
  | { act: false; why: AutopilotAskReason };

/** What the choice reads besides the item. */
export interface AutopilotContext {
  enabled: boolean;
  /** Items Andy undid an Autopilot action on (subject ids). */
  undone: ReadonlySet<string>;
  /** Actions in the last 24 hours. */
  lastDay: number;
}

/**
 * The act-or-ask rule for a pending config proposal: act on its recommendation (accept or
 * reject); ask when Autopilot is off, the proposal has no recommendation (stored before AI-631
 * and not swept since), Andy undid an earlier choice on it, the daily cap is used, or it is
 * platform feedback (filed on its own under its own daily cap, ADR-0214; past it, Andy's).
 */
export function configChangeChoice(change: ConfigChange, ctx: AutopilotContext): AutopilotChoice {
  if (!ctx.enabled) return { act: false, why: "off" };
  if (ctx.undone.has(change.id)) return { act: false, why: "undone" };
  if (change.scope === "platform") return { act: false, why: "platform_feedback" };
  const diff = ConfigProposalDiff.safeParse(change.diff);
  const recommendation = diff.success ? (diff.data.impact?.recommendation ?? null) : null;
  if (!recommendation) return { act: false, why: "no_recommendation" };
  if (ctx.lastDay >= AUTOPILOT_LIMITS.perDay) return { act: false, why: "daily_cap" };
  // An accept opens a PR; Autopilot opens one only for a file Andy merges himself (ADR-0124),
  // so no rule lands in a repo without his review.
  if (recommendation.verdict === "accept" && !ownerMerged(diff.success ? diff.data.file : "")) {
    return { act: false, why: "lands_unreviewed" };
  }
  return {
    act: true,
    kind: recommendation.verdict === "accept" ? "accept_config_change" : "reject_config_change",
    reason: `Recommended ${recommendation.verdict}: ${recommendation.why}`.slice(0, 500),
  };
}

/** The logged reason when an accept was turned into a reject because the file is full (AI-1203). */
function overBudgetReason(err: OverBudget): string {
  return `Recommended accept, but ${err.path} has no room for the rule (${err.failure}), so it was rejected. Trim ${err.path} to take new rules; it comes back only if it repeats on 3 new PRs or tasks, and Undo puts it back to you.`.slice(
    0,
    500,
  );
}

/** Whether `file` is on the kept list, which only Andy merges (ADR-0124). */
function ownerMerged(file: string): boolean {
  return file !== "" && keptFiles([{ path: file, previousPath: null }]).length > 0;
}

const DAY_MS = 86_400_000;

/**
 * Autopilot's own actions in the 24 hours before `now`, undone ones included (they were spent).
 * Andy's Do all (AI-925, `askedBy`) is his choice, capped per click, so it uses none of them.
 */
export function actionsInLastDay(state: AutopilotLogState | null, now: Date): number {
  const since = now.getTime() - DAY_MS;
  return (state?.actions ?? []).filter(
    (a) => !a.askedBy && !OWN_CAP_KINDS.has(a.kind) && Date.parse(a.at) > since,
  ).length;
}

/** What the repair caps read of a logged action. */
type RepairEntry = Pick<AutopilotAction, "kind" | "at" | "askedBy"> & {
  subject: Pick<AutopilotAction["subject"], "id">;
};

/**
 * Autopilot's own repair refines in the 24 hours before `now` (AI-1045): their cap is
 * `repairsPerDay`, apart from `perDay`. Andy's Do all uses none of it.
 */
export function repairsInLastDay(actions: readonly RepairEntry[], now: Date): number {
  const since = now.getTime() - DAY_MS;
  return actions.filter((a) => a.kind === "refine_again" && !a.askedBy && Date.parse(a.at) > since)
    .length;
}

/** Tickets with all `repairTries` repair refines spent, undone and asked ones included. */
export function repairsSpent(actions: readonly RepairEntry[]): Set<string> {
  const tries = new Map<string, number>();
  for (const a of actions) {
    if (a.kind === "refine_again") tries.set(a.subject.id, (tries.get(a.subject.id) ?? 0) + 1);
  }
  return new Set([...tries].filter(([, n]) => n >= AUTOPILOT_LIMITS.repairTries).map(([id]) => id));
}

/**
 * The context of a rule when Andy asks with Do all (AI-925): his click is the switch, an earlier
 * Undo of his doesn't hold him back, and the daily cap is Autopilot's own, not his. Every other
 * check of the rule holds.
 */
export const askedContext = (): AutopilotContext => ({
  enabled: true,
  undone: new Set(),
  lastDay: 0,
});

/** One row of a Do all (AI-925): the action taken, why the rule left it, or what failed. */
export type DoAllOutcome =
  | { outcome: "done"; action: AutopilotAction }
  | { outcome: "skipped"; why: AutopilotAskReason }
  | { outcome: "failed"; error: string };

/** The ticket comment an action leaves: whose it was, what it did, where its Undo is. */
export const actionComment = (action: Pick<AutopilotAction, "reason" | "askedBy">): string =>
  `${action.askedBy ? "Do all in Needs-you, by Autopilot's rule" : "Autopilot"}: ${action.reason} Undo it in Settings → Automation.`;

/** The `askedBy` field of an action Andy asked for; nothing for Autopilot's own. */
export const askedField = (asked: EventActor | null) => (asked ? { askedBy: asked } : {});

/** Kinds whose entries the rules remember for good: once per ticket, never again. */
const REMEMBERED: ReadonlySet<AutopilotActionKind> = new Set([
  "refine_again",
  "send_back_no_change",
  "send_back_timeout",
  // AI-1415: a fix whose docs PR closed is never sent again.
  "send_doc_fixes",
]);

/**
 * The log with `action` added, at most `AUTOPILOT_LOG_MAX` (ADR-0028). Past the cap the oldest
 * entry the rules don't need goes first; an undone action or a once-per-ticket kind goes only
 * when nothing else is left, so a busy day of Do all (AI-925) can't make Autopilot forget Andy's
 * Undo or refine a ticket twice.
 */
export function withAction(
  actions: readonly AutopilotAction[],
  action: AutopilotAction,
): AutopilotAction[] {
  const next = [...actions, action];
  while (next.length > AUTOPILOT_LOG_MAX) {
    const i = next.findIndex((a) => a.undoneAt === null && !REMEMBERED.has(a.kind));
    next.splice(i === -1 || i === next.length - 1 ? 0 : i, 1);
  }
  return next;
}

/**
 * Whether any action on the subject was taken at or after `since` (its flag or failure). With
 * `live`, an undone one doesn't count (AI-925): its Undo put the flag back as it was, so Andy's
 * Do all may act on it again.
 */
export function actedSince(
  state: AutopilotLogState,
  subjectId: string,
  since: number,
  live = false,
): boolean {
  return state.actions.some(
    (a) =>
      a.subject.id === subjectId && Date.parse(a.at) >= since && !(live && a.undoneAt !== null),
  );
}

/** Subject ids Andy undid an action on. */
export function undoneSubjects(state: AutopilotLogState | null): Set<string> {
  return new Set(
    (state?.actions ?? []).filter((a) => a.undoneAt !== null).map((a) => a.subject.id),
  );
}

/** The one-line title of a proposal, from its stored rule's first line. */
export function proposalTitle(change: ConfigChange): string {
  const diff = ConfigProposalDiff.safeParse(change.diff);
  const first = diff.success ? diff.data.proposedText.split("\n")[0] : "";
  const title = (first ?? "").replace(/^#+\s*/, "").trim() || `Config proposal ${change.id}`;
  return title.slice(0, 200);
}

/** The code host calls Undo needs: read the rules PR, close it while still open. */
export type AutopilotCodeHost = Pick<CodeHost, "getPullRequest" | "closeProposal">;

function log(severity: "INFO" | "ERROR", message: string, fields: Record<string, unknown>) {
  console.log(JSON.stringify({ severity, message, component: "autopilot", ...fields }));
}

export class Autopilot {
  constructor(
    private readonly tracker: Pick<WorkTracker, "getProject">,
    private readonly store: AutopilotLog,
    private readonly proposals: Pick<ConfigProposals, "listPending" | "decideMany">,
    private readonly changes: Pick<ConfigChangeStore, "get" | "reopen" | "listPending">,
    private readonly host: AutopilotCodeHost | null,
    private readonly now: () => Date = () => new Date(),
    private readonly newId: () => string = () => configChangeId(),
  ) {}

  /**
   * Decides the project's pending config proposals by their recommendation, after each sweep
   * and on every other Autopilot pass (AI-1041), so what a pass's cap left waits for the next
   * pass, not the next sweep. At most `budget` per call (default `perPass`) and `perDay` per
   * project; each takes its log slot first, so two instances can't both pass the cap, and gives
   * it back when the decision fails. Never throws: the sweep or pass that called it must not
   * fail on it. Returns the actions taken.
   */
  async decideConfigChanges(
    projectId: string,
    budget: number = AUTOPILOT_LIMITS.perPass,
  ): Promise<AutopilotAction[]> {
    try {
      if (budget <= 0) return [];
      const project = await this.tracker.getProject(projectId);
      if (!project?.autopilot) return [];
      const pending = await this.proposals.listPending(projectId);
      const taken: AutopilotAction[] = [];
      for (const change of pending) {
        if (taken.length >= Math.min(budget, AUTOPILOT_LIMITS.perPass)) break;
        const result = await this.decideOne(projectId, change, null);
        if (result.outcome === "done") taken.push(result.action);
        // The cap is the project's: no later proposal can pass it this pass.
        if (result.outcome === "skipped" && result.why === "daily_cap") break;
      }
      return taken;
    } catch (err) {
      log("ERROR", "autopilot pass failed", { projectId, error: String(err) });
      return [];
    }
  }

  /**
   * Andy's Do all on one pending proposal (AI-925): decided by the same rule, as Autopilot,
   * logged as asked by him with its Undo. Never throws.
   */
  async decideNow(projectId: string, changeId: string, asked: EventActor): Promise<DoAllOutcome> {
    try {
      const change = (await this.proposals.listPending(projectId)).find((c) => c.id === changeId);
      if (!change) return { outcome: "skipped", why: "acted_already" };
      return await this.decideOne(projectId, change, asked);
    } catch (err) {
      return { outcome: "failed", error: String(err) };
    }
  }

  private async decideOne(
    projectId: string,
    change: ConfigChange,
    asked: EventActor | null,
  ): Promise<DoAllOutcome> {
    const at = this.now();
    const id = this.newId();
    // Choose and take the slot in one atomic step, from the log as stored now.
    const reserved = await this.store.update<AutopilotAction | AutopilotAskReason>(
      projectId,
      (state) => {
        const current = state ?? { actions: [] };
        const choice = configChangeChoice(
          change,
          asked
            ? askedContext()
            : {
                enabled: true,
                undone: undoneSubjects(current),
                lastDay: actionsInLastDay(current, at),
              },
        );
        if (!choice.act) return { state: current, result: choice.why };
        const action = AutopilotAction.parse({
          id,
          projectId,
          kind: choice.kind,
          subject: { type: "config_change", id: change.id, title: proposalTitle(change) },
          reason: choice.reason,
          at: at.toISOString(),
          pullRequest: null,
          undoneAt: null,
          undoneBy: null,
          ...askedField(asked),
        });
        return {
          state: { actions: withAction(current.actions, action) },
          result: action,
        };
      },
    );
    if (typeof reserved === "string") return { outcome: "skipped", why: reserved };
    let pullRequest: AutopilotAction["pullRequest"];
    let logged: AutopilotAction;
    let decision: "accepted" | "rejected";
    try {
      ({ logged, decision, pullRequest } = await this.decideLogged(change.id, reserved));
    } catch (err) {
      // Not decided (decided meanwhile, or the PR couldn't open): give the slot back; Andy
      // still sees the item.
      await this.store.update(projectId, (state) => ({
        state: { actions: (state?.actions ?? []).filter((a) => a.id !== reserved.id) },
        result: null,
      }));
      log("ERROR", "autopilot couldn't decide a config change", {
        projectId,
        change: change.id,
        error: String(err),
      });
      return { outcome: "failed", error: String(err) };
    }
    // Decided: the action stays in the log whatever happens next, so it can be undone.
    const done = { ...logged, pullRequest };
    if (pullRequest || logged !== reserved) {
      try {
        await this.replace(projectId, done);
      } catch (err) {
        // The action is logged without its PR (or as the accept it began as); Undo still finds
        // the PR on the change.
        log("ERROR", "autopilot action's PR not logged", {
          projectId,
          actionId: done.id,
          pullRequest: pullRequest?.number ?? null,
          error: String(err),
        });
      }
    }
    log("INFO", "autopilot decided a config change", {
      projectId,
      change: change.id,
      decision,
      pullRequest: pullRequest?.number ?? null,
      askedBy: asked,
    });
    return { outcome: "done", action: done };
  }

  /**
   * Decides one change as its reserved action says. AI-1203: when an accept's PR would fail the
   * repo's context budget check, the file has no room for the rule, so the accept can never open
   * its PR and a retry each pass would leave the proposal in Andy's inbox for good: it is rejected
   * instead, logged as a reject with why. Undo puts it back to pending for him. Throws when the
   * change wasn't decided.
   */
  private async decideLogged(
    changeId: string,
    reserved: AutopilotAction,
  ): Promise<{
    logged: AutopilotAction;
    decision: "accepted" | "rejected";
    pullRequest: AutopilotAction["pullRequest"];
  }> {
    let decision: "accepted" | "rejected" =
      reserved.kind === "accept_config_change" ? "accepted" : "rejected";
    let logged = reserved;
    let result;
    try {
      result = await this.proposals.decideMany([changeId], decision, AUTOPILOT_ACTOR);
    } catch (err) {
      if (!(err instanceof OverBudget) || decision !== "accepted") throw err;
      decision = "rejected";
      logged = { ...reserved, kind: "reject_config_change", reason: overBudgetReason(err) };
      result = await this.proposals.decideMany([changeId], decision, AUTOPILOT_ACTOR);
    }
    if (result.changes.length === 0) throw new Error(`marking ${changeId} ${decision} failed`);
    return { logged, decision, pullRequest: result.pullRequest ?? null };
  }

  private async replace(projectId: string, action: AutopilotAction): Promise<void> {
    await this.store.update(projectId, (state) => ({
      state: {
        actions: (state?.actions ?? []).map((a) => (a.id === action.id ? action : a)),
      },
      result: null,
    }));
  }

  /** The project's switch and its log, newest first (Settings, MCP `list_autopilot_actions`). */
  async view(projectId: string): Promise<AutopilotView> {
    const project = await this.tracker.getProject(projectId);
    if (!project) throw new DomainError("invalid_reference", `project ${projectId} not found`);
    const state = await this.store.get(projectId);
    return {
      projectId,
      enabled: project.autopilot,
      actions: [...(state?.actions ?? [])].reverse(),
      lastDay: actionsInLastDay(state, this.now()),
      perDay: AUTOPILOT_LIMITS.perDay,
    };
  }

  /**
   * Andy's Undo of one action (owner only). The action is marked undone first, in one atomic
   * step, so two Undos can't both run and Autopilot leaves the item to Andy from then on; if the
   * rest fails, the mark is taken back and Undo can be pressed again (each step is safe to
   * repeat). A config decision goes back to pending; an accepted one's rules PR is closed first
   * while open, and Undo is refused once it merged (revert it on GitHub instead). When a newer
   * proposal of the same kind is pending, a rejected one stays rejected (the newer one waits for
   * Andy) and an accepted one's Undo is refused: decide the newer one.
   */
  async undo(projectId: string, actionId: string, actor: EventActor): Promise<AutopilotAction> {
    requireCan(actor, "undo_autopilot", projectId);
    const at = this.now().toISOString();
    const marked = await this.store.update<AutopilotAction | "missing" | "undone">(
      projectId,
      (s) => {
        const actions = s?.actions ?? [];
        const found = actions.find((a) => a.id === actionId);
        if (!found) return { state: { actions }, result: "missing" as const };
        if (found.undoneAt) return { state: { actions }, result: "undone" as const };
        const next = { ...found, undoneAt: at, undoneBy: actor };
        return {
          state: { actions: actions.map((a) => (a.id === actionId ? next : a)) },
          result: next,
        };
      },
    );
    if (marked === "missing") {
      throw new DomainError("invalid_reference", `autopilot action ${actionId} not found`);
    }
    if (marked === "undone") {
      throw new DomainError("not_acceptable", "this action is already undone");
    }
    try {
      await this.putBack(projectId, marked, actor);
    } catch (err) {
      await this.store.update(projectId, (s) => ({
        state: {
          actions: (s?.actions ?? []).map((a) =>
            a.id === actionId && a.undoneAt === at ? { ...a, undoneAt: null, undoneBy: null } : a,
          ),
        },
        result: null,
      }));
      throw err;
    }
    log("INFO", "autopilot action undone", { projectId, actionId, kind: marked.kind });
    return marked;
  }

  /** Undo of a ticket action (AI-718): `AutopilotTasks.putBack`, set where both are built. */
  private ticketUndo:
    ((projectId: string, action: AutopilotAction, actor: EventActor) => Promise<void>) | null =
    null;

  onTicketUndo(
    undo: (projectId: string, action: AutopilotAction, actor: EventActor) => Promise<void>,
  ): void {
    this.ticketUndo = undo;
  }

  /** Undo of an epic breakdown approval (AI-720): `AutopilotDrafts.putBack`, set where both are built. */
  private breakdownUndo:
    ((projectId: string, action: AutopilotAction, actor: EventActor) => Promise<void>) | null =
    null;

  onBreakdownUndo(
    undo: (projectId: string, action: AutopilotAction, actor: EventActor) => Promise<void>,
  ): void {
    this.breakdownUndo = undo;
  }

  /** Undo of a revert or retire PR (AI-947): `ChangeFollowUps.putBack`, set where both are built. */
  private changeUndo:
    ((projectId: string, action: AutopilotAction, actor: EventActor) => Promise<void>) | null =
    null;

  onChangeUndo(
    undo: (projectId: string, action: AutopilotAction, actor: EventActor) => Promise<void>,
  ): void {
    this.changeUndo = undo;
  }

  /** Undo of sent doc fixes (AI-1415): `AutopilotDocFixes.putBack`, set where both are built. */
  private docFixUndo:
    ((projectId: string, action: AutopilotAction, actor: EventActor) => Promise<void>) | null =
    null;

  onDocFixUndo(
    undo: (projectId: string, action: AutopilotAction, actor: EventActor) => Promise<void>,
  ): void {
    this.docFixUndo = undo;
  }

  /** Puts the item back for Andy; see `undo`. */
  private async putBack(
    projectId: string,
    action: AutopilotAction,
    actor: EventActor,
  ): Promise<void> {
    if (action.subject.type === "milestone_interview") {
      // AI-959: the milestone interview was removed; its past accepts still read in the log.
      throw new DomainError(
        "not_acceptable",
        "The milestone interview was removed: undo its tickets by hand",
      );
    }
    if (action.subject.type === "epic_breakdown") {
      if (!this.breakdownUndo) {
        throw new DomainError("not_acceptable", "Undo of this action is off");
      }
      return this.breakdownUndo(projectId, action, actor);
    }
    if (action.subject.type === "ticket") {
      if (!this.ticketUndo) throw new DomainError("not_acceptable", "Undo of this action is off");
      return this.ticketUndo(projectId, action, actor);
    }
    if (action.subject.type === "change_record") {
      if (!this.changeUndo) throw new DomainError("not_acceptable", "Undo of this action is off");
      return this.changeUndo(projectId, action, actor);
    }
    if (action.subject.type === "doc_fixes") {
      if (!this.docFixUndo) throw new DomainError("not_acceptable", "Undo of this action is off");
      return this.docFixUndo(projectId, action, actor);
    }
    await this.putBackProposal(projectId, action);
  }

  /** Puts a decided proposal back to pending for Andy; see `undo`. */
  private async putBackProposal(projectId: string, action: AutopilotAction): Promise<void> {
    const change = await this.changes.get(action.subject.id);
    if (!change || change.status === "pending" || change.decidedBy !== AUTOPILOT_ACTOR) return;
    const newer = (await this.changes.listPending(projectId)).some(
      (c) => c.dedupeKey === change.dedupeKey && c.id !== change.id,
    );
    if (newer) {
      if (change.status === "rejected") return;
      throw new DomainError(
        "not_acceptable",
        "a newer proposal of the same kind is pending: decide that one instead (close this one's PR on GitHub if you don't want its rule)",
      );
    }
    const pr = action.pullRequest ?? change.pullRequest;
    if (pr) await this.closeRulesPr(projectId, pr.number);
    await this.changes.reopen(change.id, AUTOPILOT_ACTOR);
  }

  /** Closes the accepted proposal's rules PR while open; refuses Undo once it merged. */
  private async closeRulesPr(projectId: string, number: number): Promise<void> {
    if (!this.host) throw new DomainError("code_host_unavailable", "GitHub isn't connected");
    const project = await this.tracker.getProject(projectId);
    const repo = project?.repos[0];
    if (!repo) throw new DomainError("invalid_repo", `project ${projectId} has no repo`);
    const pr = await this.host.getPullRequest(repo, number);
    if (!pr) throw new DomainError("invalid_repo", `PR #${number} can't be read in ${repo}`);
    if (pr.state === "merged") {
      throw new DomainError(
        "not_acceptable",
        `PR #${number} already merged: revert it on GitHub to take the rule out`,
      );
    }
    if (pr.state !== "open") return;
    const closed = await this.host.closeProposal(
      repo,
      number,
      pr.headSha,
      "Closed by Undo in Autopilot: the proposal is pending again for Andy to decide.",
    );
    if (!closed) {
      throw new DomainError(
        "not_acceptable",
        `PR #${number} has commits besides the App's: close it on GitHub, then undo`,
      );
    }
  }
}
