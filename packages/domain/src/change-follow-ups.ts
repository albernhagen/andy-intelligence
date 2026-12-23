import {
  AutopilotAction,
  CHANGE_FOLLOW_UP_LIMITS,
  CHANGE_RECORD_LIMITS,
  ConfigProposalDiff,
  configChangeId,
  type AutopilotLog,
  type AutopilotLogState,
  type ChangeRecord,
  type ChangeRecordStore,
  type ChangeSignal,
  type CodeHost,
  type ConfigChangeStore,
  type Project,
  type SignalWindow,
  type WorkTracker,
} from "@andy/contracts";
import { withAction } from "./autopilot";
import { changeVerdict } from "./change-verdict";
import { removeRule, retireBranch, ruleText } from "./config-proposals-pr";
import { appPrBody } from "./app-pr-note";
import { DomainError } from "./errors";
import { weekOf } from "./weekly-reviews";

/**
 * Rules leave, and changes that made things worse are undone (AI-947, ADR-0512, epic AI-938).
 * After each change record verdict pass, for each project with Autopilot on and not paused:
 *
 * - a record whose verdict is `worse` gets a revert PR: a rule (an accepted config proposal) is
 *   taken out of its file on a new branch; a code change (a platform fix) gets GitHub's revert of
 *   its merged PR;
 * - a rule whose verdict is `no_effect` gets a second window, the 14 days after its after window,
 *   read once that closes; `no_effect` again opens a PR that removes the rule.
 *
 * Each PR names the record and its numbers, is logged in Autopilot's log with Undo (which closes
 * it; refused once merged) and never merges on its own. At most `perWeek` per project per week;
 * one per record ever, so an undone one never opens again. Manual and Automatic open none.
 */

const DAY_MS = 86_400_000;

export type FollowUpKind = NonNullable<ChangeRecord["followUp"]>["kind"];

/** The code host calls the follow-ups make. */
export type FollowUpCodeHost = Pick<
  CodeHost,
  "getRepo" | "readFile" | "proposeFile" | "revertPullRequest" | "getPullRequest" | "closeProposal"
>;

export interface ChangeFollowUpDeps {
  store: ChangeRecordStore;
  /** `ChangeRecords.measure`: the signal's numbers in [from, to), one capped read. */
  measure: (
    projectId: string,
    signal: ChangeSignal,
    from: string,
    to: string,
  ) => Promise<SignalWindow>;
  tracker: Pick<WorkTracker, "listProjects" | "getProject">;
  configChanges: Pick<ConfigChangeStore, "get"> | null;
  host: FollowUpCodeHost | null;
  log: AutopilotLog;
  now?: () => Date;
  newId?: () => string;
}

function log(severity: "INFO" | "ERROR", message: string, fields: Record<string, unknown>) {
  console.log(JSON.stringify({ severity, message, component: "change-follow-ups", ...fields }));
}

const KIND_ACTION = { revert: "revert_change", retire: "retire_rule" } as const;

/** Revert and retire PRs logged in `at`'s week, undone ones too (the slot was spent). */
export function followUpsThisWeek(
  state: Pick<AutopilotLogState, "actions"> | null,
  at: Date,
): number {
  const week = weekOf(at);
  return (state?.actions ?? []).filter(
    (a) => (a.kind === "revert_change" || a.kind === "retire_rule") && weekOf(a.at) === week,
  ).length;
}

/** A window's numbers as one phrase: "3 of 12 (25%)". */
export function windowText(w: Pick<SignalWindow, "count" | "total">): string {
  const pct = w.total === 0 ? 0 : Math.round((w.count / w.total) * 100);
  return `${w.count} of ${w.total} (${pct}%)`;
}

/** What the record's signal counts, in a few words. */
export function signalText(signal: ChangeSignal): string {
  if (signal.kind === "finding_kind") {
    return `reviewed PRs with a \`${signal.findingKind}\` finding`;
  }
  if (signal.kind === "task_cause") {
    return `${signal.step} tasks ending with \`${signal.cause}\``;
  }
  return `agent tasks failing with \`${signal.signature}\``;
}

/**
 * What to do with a record, without reading anything: `revert` on `worse`, `retire` on a rule's
 * `no_effect` twice, `second` when a rule's `no_effect` second window has closed and is unread,
 * null otherwise. Pure.
 */
export function followUpFor(
  record: ChangeRecord,
  at: Date,
): { kind: FollowUpKind } | { kind: "second"; from: string; to: string } | null {
  if (record.followUp) return null;
  const failed = record.followUpFailures;
  if (failed) {
    if (failed.count >= CHANGE_FOLLOW_UP_LIMITS.triesPerRecord) return null;
    const wait = CHANGE_FOLLOW_UP_LIMITS.retryAfterHours * 3_600_000;
    if (at.getTime() - Date.parse(failed.lastAt) < wait) return null;
  }
  if (record.verdict === "worse") return { kind: "revert" };
  if (record.verdict !== "no_effect" || record.source !== "config_proposal") return null;
  if (record.secondVerdict) return record.secondVerdict === "no_effect" ? { kind: "retire" } : null;
  if (!record.after) return null;
  const from = Date.parse(record.after.to);
  const to = from + CHANGE_RECORD_LIMITS.windowDays * DAY_MS;
  if (!Number.isFinite(from) || to > at.getTime()) return null;
  return { kind: "second", from: record.after.to, to: new Date(to).toISOString() };
}

/** The PR's title and body: the record, its signal and its numbers. Pure. */
export function followUpText(
  kind: FollowUpKind,
  record: ChangeRecord,
  what: string,
): { title: string; body: string } {
  const pr = `${record.pullRequest.repo}#${record.pullRequest.number}`;
  const numbers = [
    `- Change record \`${record.id}\` (${record.source.replace("_", " ")}), from ${pr}, merged ${record.mergedAt.slice(0, 10)}.`,
    `- Signal: ${signalText(record.signal)}, in project \`${record.projectId}\`.`,
    `- Before (14 days): ${windowText(record.before)}.`,
    ...(record.after
      ? [`- After: ${windowText(record.after)}, verdict \`${record.verdict}\`.`]
      : []),
    ...(record.second
      ? [`- Second window: ${windowText(record.second)}, verdict \`${record.secondVerdict}\`.`]
      : []),
  ];
  const title =
    kind === "revert"
      ? `Revert ${what}: it made ${record.id} worse`
      : `Remove ${what}: no effect on two windows (${record.id})`;
  const summary = [
    kind === "revert"
      ? `Autopilot opened this revert because change record \`${record.id}\` read \`worse\` (AI-947, ADR-0512).`
      : `Autopilot opened this PR to remove a rule whose change record \`${record.id}\` read \`no_effect\` on two windows (AI-947, ADR-0512).`,
    "",
    ...numbers,
    "",
    "Nothing merges this PR on its own: Andy merges it. Undo in Settings → Automation closes it.",
  ].join("\n");
  const body = appPrBody(
    {
      whatChanged:
        kind === "revert"
          ? `Takes out ${what}, which made its measured signal worse.`
          : `Takes out ${what}, which changed nothing it was meant to change.`,
      howItWorks:
        "The change record compared the signal's rate before and after the merge; Autopilot opened this PR on that verdict.",
      risks:
        "Whatever the change did well, outside the measured signal, goes too. Read the numbers before merging.",
      howVerified:
        "The numbers above come from the change record. This repo's checks run on this PR.",
    },
    summary,
  );
  return { title: title.slice(0, 200), body };
}

export class ChangeFollowUps {
  private readonly now: () => Date;
  private readonly newId: () => string;

  constructor(private readonly deps: ChangeFollowUpDeps) {
    this.now = deps.now ?? (() => new Date());
    this.newId = deps.newId ?? (() => configChangeId());
  }

  /** Opens the PRs due across projects with Autopilot on. Never throws. */
  async run(): Promise<AutopilotAction[]> {
    const opened: AutopilotAction[] = [];
    const reads = { left: CHANGE_FOLLOW_UP_LIMITS.secondReadsPerPass as number };
    try {
      for (const project of await this.deps.tracker.listProjects()) {
        if (!project.autopilot || project.paused) continue;
        try {
          opened.push(...(await this.runProject(project, reads)));
        } catch (err) {
          log("ERROR", "change follow-ups failed", { projectId: project.id, error: String(err) });
        }
      }
    } catch (err) {
      log("ERROR", "change follow-ups failed", { error: String(err) });
    }
    return opened;
  }

  private async runProject(project: Project, reads: { left: number }): Promise<AutopilotAction[]> {
    const at = this.now();
    const opened: AutopilotAction[] = [];
    const records = await this.deps.store.listForSource(project.id, CHANGE_RECORD_LIMITS.listed);
    for (let record of records) {
      let next = followUpFor(record, at);
      if (next?.kind === "second") {
        if (reads.left <= 0) continue;
        reads.left--;
        try {
          record = await this.readSecond(record, next.from, next.to);
        } catch (err) {
          log("ERROR", "change follow-up read failed", { record: record.id, error: String(err) });
          await this.failed(record, at);
          continue;
        }
        next = followUpFor(record, at);
      }
      if (!next || next.kind === "second") continue;
      const action = await this.open(project, record, next.kind);
      if (action === "cap") break;
      if (action) opened.push(action);
    }
    return opened;
  }

  /** Reads and stores a rule's second window and its verdict against `before`. */
  private async readSecond(record: ChangeRecord, from: string, to: string): Promise<ChangeRecord> {
    const second = await this.deps.measure(record.projectId, record.signal, from, to);
    // Already extended once: a thin window is `not_enough_data`, never another wait.
    const verdict = changeVerdict(record.before, second, true);
    const next: ChangeRecord = {
      ...record,
      second,
      secondVerdict: verdict === "extend" ? "not_enough_data" : verdict,
    };
    await this.deps.store.put(next);
    return next;
  }

  /**
   * Takes a week slot in the log, opens the PR, then stores it on the record and the action. A
   * failed open gives the slot back; a rule already gone from its file is recorded with no PR.
   */
  private async open(
    project: Project,
    record: ChangeRecord,
    kind: FollowUpKind,
  ): Promise<AutopilotAction | "cap" | null> {
    const at = this.now();
    const id = this.newId();
    const slot = await this.deps.log.update<AutopilotAction | "cap" | "taken">(
      project.id,
      (state) => {
        const current = state ?? { actions: [] };
        const mine = (a: AutopilotAction) =>
          a.subject.type === "change_record" && a.subject.id === record.id;
        if (current.actions.some(mine)) {
          return { state: current, result: "taken" as const };
        }
        if (followUpsThisWeek(current, at) >= CHANGE_FOLLOW_UP_LIMITS.perWeek) {
          return { state: current, result: "cap" as const };
        }
        const action = AutopilotAction.parse({
          id,
          projectId: project.id,
          kind: KIND_ACTION[kind],
          subject: {
            type: "change_record",
            id: record.id,
            title: `Change record ${record.id}: ${signalText(record.signal)}`.slice(0, 200),
          },
          reason:
            kind === "revert"
              ? `Its change record read worse: ${windowText(record.before)} before, ${record.after ? windowText(record.after) : "?"} after.`
              : `Its change record read no effect on two windows: ${windowText(record.before)} before, ${record.after ? windowText(record.after) : "?"} and ${record.second ? windowText(record.second) : "?"} after.`,
          at: at.toISOString(),
          pullRequest: null,
          undoneAt: null,
          undoneBy: null,
        });
        return { state: { actions: withAction(current.actions, action) }, result: action };
      },
    );
    if (slot === "cap" || slot === "taken") return slot === "cap" ? "cap" : null;

    let pr: { number: number; url: string } | null;
    try {
      pr = await this.openPr(project, record, kind);
    } catch (err) {
      await this.release(project.id, id);
      log("ERROR", "change follow-up PR failed", {
        projectId: project.id,
        record: record.id,
        error: String(err),
      });
      await this.failed(record, at);
      return null;
    }
    await this.deps.store.put({
      ...record,
      followUp: { kind, at: at.toISOString(), pullRequest: pr },
    });
    if (!pr) {
      await this.release(project.id, id);
      log("INFO", "change follow-up: nothing to take out", { record: record.id });
      return null;
    }
    const done = AutopilotAction.parse({ ...slot, pullRequest: pr });
    await this.deps.log.update(project.id, (state) => ({
      state: { actions: (state?.actions ?? []).map((a) => (a.id === id ? done : a)) },
      result: null,
    }));
    log("INFO", "change follow-up PR opened", { record: record.id, kind, pr: pr.number });
    return done;
  }

  /** Counts a failed try on the record, so it waits and, after the last, gets no more. */
  private async failed(record: ChangeRecord, at: Date): Promise<void> {
    const count = (record.followUpFailures?.count ?? 0) + 1;
    await this.deps.store.put({
      ...record,
      followUpFailures: { count, lastAt: at.toISOString() },
    });
  }

  private async release(projectId: string, actionId: string): Promise<void> {
    await this.deps.log.update(projectId, (state) => ({
      state: { actions: (state?.actions ?? []).filter((a) => a.id !== actionId) },
      result: null,
    }));
  }

  /** The repo the record's PR merged into, when it is still one of the project's. */
  private async repoOf(project: Pick<Project, "repos">, record: ChangeRecord) {
    const host = this.deps.host;
    if (!host) throw new DomainError("code_host_unavailable", "GitHub isn't connected");
    const name = record.pullRequest.repo.toLowerCase();
    if (!project.repos.some((r) => r.toLowerCase() === name)) {
      throw new DomainError("invalid_repo", `${record.pullRequest.repo} isn't the project's repo`);
    }
    const repo = await host.getRepo(record.pullRequest.repo);
    if (!repo) throw new DomainError("invalid_repo", `the App isn't on ${record.pullRequest.repo}`);
    return { host, repo };
  }

  /** Opens the PR; null when a rule is no longer in its file (nothing to take out). */
  private async openPr(
    project: Project,
    record: ChangeRecord,
    kind: FollowUpKind,
  ): Promise<{ number: number; url: string } | null> {
    const { host, repo } = await this.repoOf(project, record);
    if (record.source !== "config_proposal") {
      const what = `${record.ticketKey ?? "the change"} (#${record.pullRequest.number})`;
      const pr = await host.revertPullRequest(
        repo.fullName,
        record.pullRequest.number,
        followUpText(kind, record, what),
      );
      if (!pr) throw new DomainError("invalid_repo", `#${record.pullRequest.number} can't be read`);
      return { number: pr.number, url: pr.url };
    }
    const change = record.configChangeId
      ? await this.deps.configChanges?.get(record.configChangeId)
      : null;
    const diff = ConfigProposalDiff.safeParse(change?.diff);
    if (!diff.success) throw new DomainError("invalid_reference", "the rule's proposal is gone");
    const rule = ruleText(diff.data);
    const current = await host.readFile(repo.fullName, diff.data.file, repo.defaultBranch);
    const content = current === null ? null : removeRule(current, rule);
    if (content === null) return null;
    const text = followUpText(kind, record, `the ${diff.data.kind} rule from ${diff.data.file}`);
    const pr = await host.proposeFile(repo.fullName, {
      branch: retireBranch(record.id),
      path: diff.data.file,
      content,
      message: text.title,
      ...text,
    });
    if (!pr) throw new DomainError("invalid_repo", `the App isn't installed on ${repo.fullName}`);
    return { number: pr.number, url: pr.url };
  }

  /**
   * Undo (`Autopilot.undo` checked the owner and marked it undone): closes the PR while it is open
   * and only the App's; refused once merged. The record keeps its follow-up, so none opens again.
   */
  async putBack(projectId: string, action: AutopilotAction): Promise<void> {
    const pr = action.pullRequest;
    if (!pr) return;
    const record = await this.deps.store.get(projectId, action.subject.id);
    const project = await this.deps.tracker.getProject(projectId);
    const host = this.deps.host;
    if (!host) throw new DomainError("code_host_unavailable", "GitHub isn't connected");
    const repo = record?.pullRequest.repo ?? project?.repos[0];
    if (!repo) throw new DomainError("invalid_repo", `project ${projectId} has no repo`);
    const current = await host.getPullRequest(repo, pr.number);
    if (!current)
      throw new DomainError("invalid_repo", `PR #${pr.number} can't be read in ${repo}`);
    if (current.state === "merged") {
      throw new DomainError(
        "not_acceptable",
        `PR #${pr.number} already merged: revert it on GitHub to put the change back`,
      );
    }
    if (current.state !== "open") return;
    const closed = await host.closeProposal(
      repo,
      pr.number,
      current.headSha,
      "Closed by Undo in Autopilot: the change stays. Autopilot won't open this PR again.",
    );
    if (!closed) {
      throw new DomainError(
        "not_acceptable",
        `PR #${pr.number} has commits besides the App's: close it on GitHub, then undo`,
      );
    }
  }
}
