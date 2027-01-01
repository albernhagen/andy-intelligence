import {
  CHANGE_RECORD_LIMITS,
  ConfigProposalDiff,
  FailureSignature,
  FindingKind,
  changeRecordId,
  type ChangeRecord,
  type ChangeSignal,
  type CodeHostEvent,
  type ChangeRecordStore,
  type ConfigChange,
  type ConfigChangeStore,
  type Project,
  type PullRequest,
  type ReviewFindingSource,
  type ImproveProblem,
  type ImproveRunStore,
  type RunStore,
  type SignalWindow,
  type Ticket,
  type WorkTracker,
} from "@andy/contracts";
import { changeVerdict } from "./change-verdict";
import { ticketKeyFor } from "./pull-requests";
import { RULES_BRANCH_PREFIX } from "./config-proposals-pr";
import { isAgentTask, scorerOfCause, taskCauses } from "./config-proposals-tasks";
import { isPlatformFix, projectLine, signatureLine } from "./platform-fixes";
import { platformSignature } from "./platform-signature";
import { improveBranchOf, isAgentFilesBranch, isImproveBranch } from "./improve-prs";
import { improveRecordOf } from "./improve-weekly";
import { systemReasonOf } from "./needs-you-reason";

/** AI-1120: an `improve/` branch that names no Improve run, so the PR isn't an Improve PR. */
class NoImproveRun extends Error {}

/**
 * Change records (AI-941, ADR-0507): did an improvement help? When the PR behind an accepted
 * config proposal (its `agent-rules/` PR) or a platform fix ticket merges into its repo's default
 * branch, one record per source stores the signal it targets and that signal's numbers over the
 * 14 days before the merge. Once the 14 days after the merge pass, the verdict pass reads the same
 * signal again and stores `helped`, `no_effect`, `worse` or, after one extension for too little
 * data, `not_enough_data` (`changeVerdict`). No model call. AI-947: after each pass,
 * `ChangeFollowUps` opens a revert or retire PR on a verdict (Autopilot only).
 *
 * Caps (ADR-0191): a merge reads at most one window per source (at most 10 sources a rules PR);
 * a pass decides at most `perPass` records, one capped window read each, plus one due-list query
 * per project. The pass runs on merges into a default branch, at most once an hour per instance.
 */

const DAY_MS = 86_400_000;
const PASS_EVERY_MS = 60 * 60_000;
/** A project id, as the URL routes accept it. */
const PROJECT_ID = /^[a-z][a-z0-9]{0,9}$/;

export type MergedPr = Pick<
  PullRequest,
  "number" | "url" | "headRef" | "state" | "fromFork" | "intoDefaultBranch"
>;

export interface ChangeRecordDeps {
  store: ChangeRecordStore;
  configChanges: Pick<ConfigChangeStore, "listAcceptedForPullRequest"> | null;
  /** `createTicket`: AI-1120's to-do ticket when an Improve PR's record can't be written. */
  tracker: Pick<WorkTracker, "getTicketByKey" | "getProject" | "listProjects" | "createTicket">;
  /** `get`: AI-1120 reads the Improve run an Improve PR's branch names. */
  runs: Pick<RunStore, "listEndedBetween" | "get">;
  /** AI-1189: the week's Improve record, for the signal of the fix a per-fix Improve PR names. */
  improveRuns?: Pick<ImproveRunStore, "get"> | null;
  findings: ReviewFindingSource;
  now?: () => Date;
}

function log(severity: "INFO" | "ERROR", message: string, fields: object = {}) {
  console.log(JSON.stringify({ severity, message, component: "change-records", ...fields }));
}

const iso = (ms: number) => new Date(ms).toISOString();

/** The signal an accepted config change targets; null when it can't be measured. */
export function configChangeSignal(change: Pick<ConfigChange, "diff">): ChangeSignal | null {
  const diff = ConfigProposalDiff.safeParse(change.diff);
  if (!diff.success) return null;
  if (diff.data.source === "review_findings") {
    return { kind: "finding_kind", findingKind: diff.data.kind };
  }
  // Cost above its step and size's median needs every ticket's size: not measured here.
  if (diff.data.cause === "cost-above-norm") return null;
  return { kind: "task_cause", step: diff.data.step, cause: diff.data.cause };
}

/**
 * What a platform fix ticket fixes: the failure signature and the project it failed in, from its
 * body's own lines; null when either is missing. The caller validates both values.
 */
export function platformFixTarget(
  t: Pick<Ticket, "title" | "body">,
): { signature: string; projectId: string } | null {
  if (!isPlatformFix(t)) return null;
  const lines = t.body.split("\n");
  const value = (prefix: string) =>
    lines
      .find((l) => l.startsWith(prefix))
      ?.slice(prefix.length)
      .trim() ?? null;
  const signature = value(signatureLine(""));
  const projectId = value(projectLine(""));
  return signature && projectId ? { signature, projectId } : null;
}

/**
 * AI-1189: the signal an Improve fix targets, when the change records can measure it: a repeated
 * review finding kind is the share of reviewed PRs with that kind. A failure cause, a blocker or a
 * weekly review finding has no measured signal yet: null. Pure.
 */
export function improveFixSignal(
  problem: Pick<ImproveProblem, "source" | "key">,
): ChangeSignal | null {
  if (problem.source !== "review_finding_kinds") return null;
  const kind = FindingKind.safeParse(problem.key);
  return kind.success ? { kind: "finding_kind", findingKind: kind.data } : null;
}

export class ChangeRecords {
  private readonly now: () => Date;
  private lastPassAt = -Infinity;

  constructor(private readonly deps: ChangeRecordDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  get(sourceProjectId: string, id: string): Promise<ChangeRecord | null> {
    return this.deps.store.get(sourceProjectId, id);
  }

  listForSource(sourceProjectId: string): Promise<ChangeRecord[]> {
    return this.deps.store.listForSource(sourceProjectId, CHANGE_RECORD_LIMITS.listed);
  }

  /**
   * A PR merged into `project`'s repo `repo`; `ticketKey` is the ticket it is linked to, if any.
   * Records each accepted config change it carries, the platform fix it is, or (AI-1120) the
   * Improve run behind it. The new records. Never throws (a failure is logged; the merge's other
   * steps go on). An Improve PR whose record can't be written also files a to-do ticket for Andy.
   */
  async merged(
    project: Pick<Project, "id">,
    repo: string,
    pr: MergedPr,
    ticketKey: string | null,
    mergedAt: string,
  ): Promise<ChangeRecord[]> {
    if (pr.state !== "merged" || pr.fromFork || !pr.intoDefaultBranch) return [];
    if (isAgentFilesBranch(pr.headRef)) return [];
    const improve = isImproveBranch(pr.headRef);
    try {
      const base = { pullRequest: { repo, number: pr.number }, mergedAt };
      const drafts = improve
        ? await this.improveDrafts(project.id, pr.headRef)
        : pr.headRef.startsWith(RULES_BRANCH_PREFIX)
          ? await this.configDrafts(project.id, pr.url)
          : ticketKey
            ? await this.fixDrafts(project.id, ticketKey)
            : [];
      const created: ChangeRecord[] = [];
      for (const draft of drafts) {
        const record = await this.newRecord({ ...draft, ...base });
        if (await this.deps.store.create(record)) created.push(record);
      }
      if (created.length) {
        log("INFO", "change records created", { pr: pr.number, ids: created.map((r) => r.id) });
      }
      return created;
    } catch (err) {
      log("ERROR", "change record failed", { pr: pr.number, error: String(err) });
      // A branch that names no Improve run is someone's own `improve/...` branch: logged only.
      if (improve && !(err instanceof NoImproveRun)) await this.flagImprove(project.id, pr, err);
      return [];
    }
  }

  /**
   * AI-1120: the record an Improve PR's merge writes, from the Improve run its branch names: that
   * run, in this project, with its expected signal. Throws when any of them is missing;
   * `NoImproveRun` when the branch names no run that exists, so it isn't an Improve PR.
   * AI-1189 (ADR-0535): a per-fix branch (`improve/<runId>/<fix>`) writes one record per fix
   * (`improve-<runId>-<fix>`), its signal the run's own or else the fix's (`improveFixSignal`). A
   * fix with no signal the records can measure (only a review finding kind maps today) writes no
   * record and files nothing: that is the known gap, not a failure.
   */
  private async improveDrafts(projectId: string, headRef: string) {
    const named = improveBranchOf(headRef);
    if (!named) throw new NoImproveRun(`branch ${headRef} names no Improve run`);
    const { runId, fix } = named;
    const run = await this.deps.runs.get(runId);
    if (!run) throw new NoImproveRun(`branch ${headRef} names no Improve run`);
    if (run.projectId !== projectId) {
      throw new Error(`Improve run ${runId} not found in project ${projectId}`);
    }
    let signal = run.expectedSignal;
    if (!signal && fix !== null && this.deps.improveRuns) {
      const week = await improveRecordOf(this.deps.improveRuns, run, this.now);
      const problem = week?.problems[fix - 1];
      if (!problem) throw new Error(`Improve run ${runId} has no fix ${fix}`);
      signal = improveFixSignal(problem);
      if (!signal) {
        log("INFO", "improve PR has no measurable signal", { runId, fix, source: problem.source });
        return [];
      }
    }
    if (!signal) throw new Error(`Improve run ${runId} has no expected signal`);
    return [
      {
        id: changeRecordId({ improveRunId: fix === null ? runId : `${runId}-${fix}` }),
        projectId,
        sourceProjectId: projectId,
        source: "improve_pr" as const,
        configChangeId: null,
        ticketId: null,
        ticketKey: null,
        signal,
      },
    ];
  }

  /**
   * AI-1120: an Improve PR merged but its change record wasn't written, so nothing will measure
   * it: a to-do ticket tells Andy. Each failed delivery files one, so a redelivered merge that
   * fails again can file a second. Never throws: a ticket that can't be filed is logged.
   */
  private async flagImprove(projectId: string, pr: MergedPr, err: unknown): Promise<void> {
    const note = `Improve PR #${pr.number} merged, but its change record wasn't written, so nothing measures whether it helped.`;
    try {
      const ticket = await this.deps.tracker.createTicket(
        projectId,
        {
          title: `Change record not written for Improve PR #${pr.number}`,
          type: "chore",
          body: [
            `${note} PR: ${pr.url}`,
            `**Error:** ${String(err).slice(0, 500)}`,
            "Fix the cause (the branch must be `improve/<task id>`, and that agent task must be in this project with its expected signal), then move this ticket to Done. The merge isn't measured.",
          ].join("\n\n"),
          needsAttention: true,
          needsYouReason: systemReasonOf("todo", note, this.now()),
        },
        "system",
      );
      log("ERROR", "change record not written: flagged", { pr: pr.number, ticket: ticket.key });
    } catch (flagErr) {
      log("ERROR", "change record flag failed", { pr: pr.number, error: String(flagErr) });
    }
  }

  /**
   * The webhook's hook (AI-941, after the ticket move): a PR closed. When it merged, records its
   * change (its ticket from the branch or description, as the ticket move reads it), then runs the
   * hourly verdict pass if it merged into the default branch. Never throws.
   */
  async pullRequestClosed(
    project: Pick<Project, "id" | "key">,
    event: CodeHostEvent,
  ): Promise<void> {
    if (event.kind !== "pull_request" || event.action !== "closed") return;
    const pr = event.pullRequest;
    if (pr.state !== "merged") return;
    const ticketKey = ticketKeyFor(project.key, pr);
    await this.merged(project, event.repo, pr, ticketKey, event.receivedAt);
    if (pr.intoDefaultBranch) await this.maybePass();
  }

  /** `pass`, at most once an hour per instance. Never throws. */
  async maybePass(): Promise<void> {
    const at = this.now().getTime();
    if (at - this.lastPassAt < PASS_EVERY_MS) return;
    this.lastPassAt = at;
    try {
      await this.pass();
    } catch (err) {
      log("ERROR", "change verdict pass failed", { error: String(err) });
    }
    // AI-947: the revert and retire PRs on verdicts, right after the pass that stores them.
    await this.afterPass?.().catch((err: unknown) =>
      log("ERROR", "change follow-ups failed", { error: String(err) }),
    );
  }

  private afterPass: (() => Promise<unknown>) | null = null;

  /** AI-947: runs after each hourly pass (`ChangeFollowUps.run`, set where both are built). */
  onPass(run: () => Promise<unknown>): void {
    this.afterPass = run;
  }

  /**
   * Decides the records whose after window closed, at most `perPass` of them: reads the after
   * window and stores the verdict, or extends the window once when there is too little data.
   */
  async pass(): Promise<{ decided: number; extended: number; failed: number }> {
    const at = this.now();
    let budget: number = CHANGE_RECORD_LIMITS.perPass;
    const result = { decided: 0, extended: 0, failed: 0 };
    for (const project of await this.deps.tracker.listProjects()) {
      if (budget <= 0) break;
      const due = await this.deps.store.listDue(project.id, at.toISOString(), budget);
      budget -= due.length;
      for (const record of due) {
        // One record that fails (a failed read, a bad stored date) is logged and skipped, so it
        // can't stop the records and projects after it.
        try {
          const next = await this.decide(record, at);
          if (next.verdict) result.decided++;
          else result.extended++;
        } catch (err) {
          result.failed++;
          log("ERROR", "change verdict failed", { id: record.id, error: String(err) });
        }
      }
    }
    if (result.decided || result.extended || result.failed)
      log("INFO", "change verdict pass", result);
    return result;
  }

  private async decide(record: ChangeRecord, at: Date): Promise<ChangeRecord> {
    const due = Date.parse(record.dueAt ?? record.mergedAt);
    const after = await this.measure(record.projectId, record.signal, record.mergedAt, iso(due));
    const outcome = changeVerdict(record.before, after, record.extended);
    const next: ChangeRecord =
      outcome === "extend"
        ? {
            ...record,
            after,
            extended: true,
            dueAt: iso(due + CHANGE_RECORD_LIMITS.windowDays * DAY_MS),
          }
        : { ...record, after, verdict: outcome, dueAt: null, decidedAt: at.toISOString() };
    await this.deps.store.put(next);
    return next;
  }

  private async newRecord(
    draft: Pick<
      ChangeRecord,
      | "id"
      | "projectId"
      | "sourceProjectId"
      | "source"
      | "configChangeId"
      | "ticketId"
      | "ticketKey"
      | "signal"
      | "pullRequest"
      | "mergedAt"
    >,
  ): Promise<ChangeRecord> {
    const merged = Date.parse(draft.mergedAt);
    const window = CHANGE_RECORD_LIMITS.windowDays * DAY_MS;
    const before = await this.measure(
      draft.projectId,
      draft.signal,
      iso(merged - window),
      draft.mergedAt,
    );
    return {
      ...draft,
      before,
      after: null,
      dueAt: iso(merged + window),
      extended: false,
      verdict: null,
      decidedAt: null,
    };
  }

  private async configDrafts(projectId: string, url: string) {
    if (!this.deps.configChanges) return [];
    const changes = await this.deps.configChanges.listAcceptedForPullRequest(
      url,
      CHANGE_RECORD_LIMITS.perPullRequest,
    );
    return changes.flatMap((change) => {
      const signal = configChangeSignal(change);
      // Only the project's own rules PR records its changes.
      if (!signal || change.projectId !== projectId) return [];
      return [
        {
          id: changeRecordId({ configChangeId: change.id }),
          projectId,
          sourceProjectId: projectId,
          source: "config_proposal" as const,
          configChangeId: change.id,
          ticketId: null,
          ticketKey: null,
          signal,
        },
      ];
    });
  }

  private async fixDrafts(projectId: string, ticketKey: string) {
    const ticket = await this.deps.tracker.getTicketByKey(projectId, ticketKey);
    const target = ticket ? platformFixTarget(ticket) : null;
    if (!ticket || !target) return [];
    const signature = FailureSignature.safeParse(target.signature);
    if (!signature.success || !PROJECT_ID.test(target.projectId)) return [];
    if (!(await this.deps.tracker.getProject(target.projectId))) return [];
    return [
      {
        id: changeRecordId({ ticketId: ticket.id }),
        projectId: target.projectId,
        sourceProjectId: projectId,
        source: "platform_fix" as const,
        configChangeId: null,
        ticketId: ticket.id,
        ticketKey: ticket.key,
        signal: { kind: "failure_signature" as const, signature: signature.data },
      },
    ];
  }

  /** The signal's numbers in [from, to): one capped read. Public for AI-947's second window. */
  async measure(
    projectId: string,
    signal: ChangeSignal,
    from: string,
    to: string,
  ): Promise<SignalWindow> {
    if (signal.kind === "finding_kind") {
      const { maxPulls, maxFindings } = CHANGE_RECORD_LIMITS;
      const read = await this.deps.findings.recent(projectId, { maxPulls, maxFindings });
      const pulls = new Set<string>();
      const flagged = new Set<string>();
      const readPulls = new Set(read.map((f) => `${f.repo}#${f.pullNumber}`));
      for (const f of read) {
        if (f.recordedAt < from || f.recordedAt >= to) continue;
        const key = `${f.repo}#${f.pullNumber}`;
        pulls.add(key);
        if (f.kind === signal.findingKind) flagged.add(key);
      }
      // The read is newest first: it covers the window when it stopped short of both caps, or
      // reached past the window's start.
      const capped = read.length >= maxFindings || readPulls.size >= maxPulls;
      const complete = !capped || read.some((f) => f.recordedAt < from);
      return { from, to, count: flagged.size, total: pulls.size, complete };
    }
    const read = await this.deps.runs.listEndedBetween(
      projectId,
      from,
      to,
      CHANGE_RECORD_LIMITS.maxTasks,
    );
    const tasks = read.runs.filter((r) => r.projectId === projectId && isAgentTask(r));
    if (signal.kind === "task_cause") {
      // A scorer cause (AI-1259) is measured over the tasks that scorer graded: only a sample is
      // graded, so counting every task would dilute the share and drift with the sample rate.
      const scorer = scorerOfCause(signal.cause);
      const ofStep = tasks.filter(
        (r) =>
          r.step === signal.step &&
          (scorer === null || r.scorerGrades.some((g) => g.scorer === scorer)),
      );
      const none = new Map<string, never>();
      const count = ofStep.filter((r) =>
        taskCauses(r, none, none, 1).includes(signal.cause),
      ).length;
      return { from, to, count, total: ofStep.length, complete: read.complete };
    }
    const count = tasks.filter(
      (r) => r.failure && platformSignature(r.failure) === signal.signature,
    ).length;
    return { from, to, count, total: tasks.length, complete: read.complete };
  }
}
