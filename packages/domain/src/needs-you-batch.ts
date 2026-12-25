import {
  DO_ALL_MAX,
  type AutopilotAskReason,
  type AutopilotLog,
  type AutopilotLogState,
  type AutopilotSubject,
  type ConfigChange,
  type DoAllCluster,
  type DoAllPreview,
  type DoAllResult,
  type DoAllRow,
  type DoAllRun,
  type DoAllSection,
  type EventActor,
  type Project,
  type Ticket,
  type WorkTracker,
} from "@andy/contracts";
import {
  AUTOPILOT_ASK_TEXT,
  askedContext,
  configChangeChoice,
  proposalTitle,
  undoneSubjects,
  type Autopilot,
  type DoAllOutcome,
} from "./autopilot";
import { ROUTINE_ACTIONS, routineAskedChoice, type AutopilotRoutine } from "./autopilot-routine";
import { moveAskedChoice } from "./autopilot-moves";
import type { AutopilotTasks } from "./autopilot-tasks";
import type { ConfigProposals } from "./config-proposals";
import { DomainError } from "./errors";
import { MERGE_ALL_LABEL, type MergeAll } from "./needs-you-batch-merge";
import { APPLY_RECOMMENDED_LABEL, type ApplyRecommended } from "./needs-you-batch-questions";
import {
  previewInbox,
  previewSection,
  runSection,
  type SectionRun,
} from "./needs-you-batch-section";
import { routineClusterOf, type RoutineCluster } from "./needs-you-summary";
import { can, requireCan, type OwnerAction } from "./permissions";

/**
 * Do all on a routine Needs-you group (AI-925, ADR-0317). The inbox summary's routine clusters
 * whose rows one action settles the same way each time get a button that lists the rows first,
 * then runs each row through the rule Autopilot uses for its cause (`routineAskedChoice`,
 * `moveAskedChoice`, `configChangeChoice`), as Autopilot, logged in the project's Autopilot log as
 * asked by Andy with its Undo. Andy's click stands in for the switch and Autopilot's daily cap
 * isn't his; every other check of the rule holds, so Do all never does what Autopilot couldn't.
 * At most `DO_ALL_MAX` rows a click. Blockers that stop all work and failed tasks are in no Do all
 * group: `routineClusterOf` never puts them in a cluster. The To merge group's Merge all (AI-979,
 * `needs-you-batch-merge.ts`) is the one group that isn't routine: web app only. Questions
 * (AI-1053, ADR-0488, `needs-you-batch-questions.ts`) answer each with its recommended option as
 * Andy's own answer: no Autopilot rule, since Autopilot never answers on its own this way.
 */

/** Each Do all group's button words: the routine action Autopilot's rules share (AI-924). */
export const DO_ALL_LABELS = {
  not_ready: ROUTINE_ACTIONS.not_ready.label,
  could_not_start: ROUTINE_ACTIONS.start_failed.label,
  to_done: "Move to Done",
  config_proposals: "Take recommendations",
} as const satisfies Record<DoAllCluster & RoutineCluster, string>;

/** A group's button words, Merge all and questions included. */
export const doAllLabel = (cluster: DoAllCluster): string =>
  cluster === "merge"
    ? MERGE_ALL_LABEL
    : cluster === "questions"
      ? APPLY_RECOMMENDED_LABEL
      : DO_ALL_LABELS[cluster];

/** The groups that run Autopilot's rules (Merge all and questions have their own paths). */
type RuleCluster = Exclude<DoAllCluster, "merge" | "questions">;

/** What the caller must be allowed to do on a row's project (checked per row). */
const PERMISSION: Record<RuleCluster, OwnerAction> = {
  not_ready: "start_run",
  could_not_start: "start_run",
  to_done: "force_move",
  config_proposals: "decide_config_change",
};

/** Whether a summary line's cluster has Do all (a judgement group's id never does). */
export const hasDoAll = (id: string): id is DoAllCluster => Object.hasOwn(DO_ALL_LABELS, id);

/** Projects one Do all reads at most (ADR-0191: reads are capped before fan-out). */
export const DO_ALL_PROJECTS_MAX = 25;

/** A row of the group as read now, with the rule's plan for it. */
interface Candidate extends DoAllRow {
  /** When it was flagged or proposed: oldest first. */
  since: string;
}

type Plan = { act: true; reason: string } | { act: false; why: AutopilotAskReason };

const rowOf = (
  projectId: string,
  subject: AutopilotSubject,
  since: string,
  plan: Plan,
): Candidate => ({
  projectId,
  subject,
  since,
  act: plan.act,
  why: plan.act ? null : plan.why,
  text: (plan.act ? plan.reason : AUTOPILOT_ASK_TEXT[plan.why]).slice(0, 600),
});

const ticketSubject = (t: Ticket): AutopilotSubject => ({
  type: "ticket",
  id: t.id,
  title: `${t.key}: ${t.title}`.slice(0, 200),
});

/** The rules that run each group's rows (absent: that group's Do all is off here). */
export interface DoAllRules {
  routine: Pick<AutopilotRoutine, "actNow"> | null;
  tasks: Pick<AutopilotTasks, "moveNow"> | null;
  autopilot: Pick<Autopilot, "decideNow"> | null;
  /** AI-979: the To merge group's Merge all; absent: it is off here. */
  merges?: MergeAll | null;
  /** AI-1053: questions' Apply recommended; absent: it is off here. */
  questions?: Pick<ApplyRecommended, "preview" | "run"> | null;
}

export class NeedsYouBatch {
  constructor(
    private readonly tracker: Pick<
      WorkTracker,
      "listProjects" | "getProject" | "listTickets" | "listQuestions"
    >,
    private readonly log: Pick<AutopilotLog, "get">,
    private readonly proposals: Pick<ConfigProposals, "listPending"> | null,
    private readonly rules: DoAllRules,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** What a Do all would do, before anything runs: the first `DO_ALL_MAX` rows, oldest first. */
  async preview(
    actor: EventActor,
    cluster: DoAllCluster,
    projectId: string | null,
  ): Promise<DoAllPreview> {
    if (cluster === "merge") return this.mergeAll().preview(actor, projectId);
    if (cluster === "questions") return this.questions().preview(actor, projectId);
    const all = await this.candidates(actor, cluster, projectId);
    return {
      cluster,
      label: doAllLabel(cluster),
      rows: all.slice(0, DO_ALL_MAX).map(({ since: _since, ...row }) => row),
      more: Math.max(0, all.length - DO_ALL_MAX),
    };
  }

  /**
   * Runs the rows the preview showed (`ids`), one at a time, each read again and decided by its
   * rule now. A row that left the group meanwhile, or that its rule leaves to Andy, is skipped;
   * one row's failure doesn't stop the rest. One result per id. Merge all runs only `via` the web
   * app (AI-979): the default, MCP, refuses it.
   */
  async run(
    actor: EventActor,
    cluster: DoAllCluster,
    projectId: string | null,
    ids: readonly string[],
    how: { via?: "web" | "mcp"; pins?: Readonly<Record<string, string>> | undefined } = {},
  ): Promise<DoAllRun> {
    if (cluster === "merge") {
      return this.mergeAll().run(actor, projectId, ids, how.via ?? "mcp", how.pins);
    }
    if (cluster === "questions") {
      return this.questions().run(actor, projectId, ids, how.via ?? "mcp", how.pins);
    }
    const wanted = [...new Set(ids)].slice(0, DO_ALL_MAX);
    const now = new Map(
      (await this.candidates(actor, cluster, projectId)).map((c) => [c.subject.id, c]),
    );
    const results: DoAllResult[] = [];
    for (const id of wanted) {
      const row = now.get(id);
      if (!row) {
        results.push({
          projectId: projectId ?? "unknown",
          subject: {
            type: cluster === "config_proposals" ? "config_change" : "ticket",
            id,
            title: id,
          },
          outcome: "skipped",
          text: "It is no longer in this group: settled or changed since the list was shown.",
          actionId: null,
        });
        continue;
      }
      results.push(await this.runOne(actor, cluster, row));
    }
    return { cluster, results };
  }

  /** AI-1222: every group in one inbox section, plus the rows it leaves for Andy, with why. */
  previewSection(
    actor: EventActor,
    section: DoAllSection,
    projectId: string | null,
  ): Promise<DoAllPreview> {
    return previewSection(this, this.tracker, actor, section, projectId);
  }

  /** AI-1223: every section of the inbox at once, at most `DO_ALL_MAX` rows. */
  previewInbox(actor: EventActor, projectId: string | null): Promise<DoAllPreview> {
    return previewInbox(this, this.tracker, actor, projectId);
  }

  /**
   * AI-1222: runs a section's previewed ids, each through its own group's run; AI-1223: with no
   * `section`, the whole inbox's.
   */
  runSection(actor: EventActor, req: SectionRun): Promise<DoAllRun> {
    return runSection(this, actor, req);
  }

  private mergeAll(): MergeAll {
    const merges = this.rules.merges;
    if (!merges) throw new DomainError("not_acceptable", "Merge all isn't available here");
    return merges;
  }

  private questions(): Pick<ApplyRecommended, "preview" | "run"> {
    const questions = this.rules.questions;
    if (!questions)
      throw new DomainError("not_acceptable", "Apply recommended isn't available here");
    return questions;
  }

  private async runOne(
    actor: EventActor,
    cluster: RuleCluster,
    row: Candidate,
  ): Promise<DoAllResult> {
    const base = { projectId: row.projectId, subject: row.subject };
    if (!can(actor, PERMISSION[cluster], row.projectId)) {
      return {
        ...base,
        outcome: "failed",
        text: "You can't do this on its project.",
        actionId: null,
      };
    }
    if (!row.act) return { ...base, outcome: "skipped", text: row.text, actionId: null };
    const result = await this.act(actor, cluster, row);
    if (result.outcome === "done") {
      return { ...base, outcome: "done", text: result.action.reason, actionId: result.action.id };
    }
    if (result.outcome === "skipped") {
      return { ...base, outcome: "skipped", text: AUTOPILOT_ASK_TEXT[result.why], actionId: null };
    }
    return {
      ...base,
      outcome: "failed",
      text: `It couldn't: ${result.error}`.slice(0, 600),
      actionId: null,
    };
  }

  private act(actor: EventActor, cluster: RuleCluster, row: Candidate): Promise<DoAllOutcome> {
    const { projectId, subject } = row;
    switch (cluster) {
      case "not_ready":
      case "could_not_start":
        return this.need(this.rules.routine, cluster).actNow(projectId, subject.id, actor);
      case "to_done":
        return this.need(this.rules.tasks, cluster).moveNow(projectId, subject.id, actor);
      case "config_proposals":
        return this.need(this.rules.autopilot, cluster).decideNow(projectId, subject.id, actor);
    }
  }

  private need<T>(rule: T | null, cluster: RuleCluster): T {
    if (!rule) {
      throw new DomainError("not_acceptable", `Do all on ${cluster} isn't available here`);
    }
    return rule;
  }

  /** The group's rows now, in every project in scope the caller may act on, oldest first. */
  private async candidates(
    actor: EventActor,
    cluster: RuleCluster,
    projectId: string | null,
  ): Promise<Candidate[]> {
    this.need(
      cluster === "to_done"
        ? this.rules.tasks
        : cluster === "config_proposals"
          ? this.rules.autopilot
          : this.rules.routine,
      cluster,
    );
    const projects: Project[] = projectId
      ? [await this.tracker.getProject(projectId)].filter((p): p is Project => p !== null)
      : (await this.tracker.listProjects()).slice(0, DO_ALL_PROJECTS_MAX);
    const out: Candidate[] = [];
    for (const project of projects) {
      const p = project.id;
      // Authz: the caller's access on every project read (AGENTS.md).
      requireCan(actor, PERMISSION[cluster], p);
      const state = await this.log.get(p);
      const rows =
        cluster === "config_proposals"
          ? await this.proposalRows(p)
          : await this.ticketRows(p, cluster, state, project.paused);
      // Say so where Andy undid Autopilot here before, since Do all does it again.
      const undone = undoneSubjects(state);
      out.push(
        ...rows.map((r) =>
          r.act && undone.has(r.subject.id)
            ? {
                ...r,
                text: `You undid Autopilot here before; this does it again. ${r.text}`.slice(
                  0,
                  600,
                ),
              }
            : r,
        ),
      );
    }
    return out.sort((a, b) => a.since.localeCompare(b.since));
  }

  private async ticketRows(
    projectId: string,
    cluster: Exclude<RuleCluster, "config_proposals">,
    state: AutopilotLogState | null,
    paused: boolean,
  ): Promise<Candidate[]> {
    const flagged = await this.tracker.listTickets(projectId, { needsAttention: true });
    if (flagged.length === 0) return [];
    const open = new Map<string, number>();
    for (const q of await this.tracker.listQuestions({ projectId, status: "open" })) {
      open.set(q.ticketId, (open.get(q.ticketId) ?? 0) + 1);
    }
    const now = this.now();
    return flagged
      .filter(
        (t) =>
          !t.archived &&
          t.stage !== "done" &&
          t.stage !== "cancelled" &&
          routineClusterOf(t, open.get(t.id) ?? 0) === cluster,
      )
      .map((t) => {
        const choice =
          cluster === "to_done" ? moveAskedChoice(t, state) : routineAskedChoice(t, state, now);
        // A paused project starts and moves nothing, as Autopilot's passes there.
        const plan: Plan = paused
          ? { act: false, why: "paused" }
          : !choice
            ? { act: false, why: "no_rule" }
            : choice.act
              ? { act: true, reason: choice.reason }
              : { act: false, why: choice.why };
        const since = t.needsYouReason?.kind === "system" ? t.needsYouReason.at : t.updatedAt;
        return rowOf(projectId, ticketSubject(t), since, plan);
      });
  }

  private async proposalRows(projectId: string): Promise<Candidate[]> {
    const pending: ConfigChange[] = this.proposals
      ? await this.proposals.listPending(projectId)
      : [];
    return pending
      .filter((c) => c.projectId === projectId)
      .map((c) => {
        const choice = configChangeChoice(c, askedContext());
        const plan: Plan = choice.act
          ? { act: true, reason: choice.reason }
          : { act: false, why: choice.why };
        return rowOf(
          projectId,
          { type: "config_change", id: c.id, title: proposalTitle(c) },
          c.createdAt,
          plan,
        );
      });
  }
}
