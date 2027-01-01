import {
  DO_ALL_MAX,
  type DoAllPreview,
  type DoAllResult,
  type DoAllRow,
  type DoAllRun,
  type EventActor,
  type MergeWaitReason,
  type WaitingMerge,
} from "@andy/contracts";
import { isReadyMerge } from "./critical-blockers";
import { isAutopilotDocsBranch } from "./docs-pr-branch";
import { DomainError } from "./errors";
import { requireCan } from "./permissions";

/**
 * Merge all on the To merge group (AI-979), built on the batch actions of AI-925. It merges the
 * green, conflict-free PRs waiting for Andy through the same call as his Merge button, in the
 * order the group lists them, and says which it skipped and why. Web app only: MCP sessions use
 * Andy's sign-in, so the platform can't tell him from an agent there (ADR-0157); over MCP the
 * group previews and merges nothing. AI-1463: it never merges a docs PR Autopilot opened; Andy
 * reads that one and merges it by itself. AI-1578: nor one being updated from main, including one
 * that an earlier merge of the same run made conflict.
 */

export const MERGE_ALL_LABEL = "Merge all";

/** What the MCP tool says instead of merging. */
export const MERGE_ALL_WEB_ONLY =
  "Merges run from the web app only: open the inbox's To merge section and press Take recommended (Merge all on a phone). This tool lists the PRs it would merge and merges none.";

/** Why a PR wasn't merged, in words (ADR-0124); shared by the Merge button and Merge all. */
export const MERGE_BUTTON_TEXT: Record<MergeWaitReason, string> = {
  mode_not_set: "no merge mode saved",
  mode_manual: "manual mode",
  mode_epic: "epic mode",
  kept_path: "touches an owner-merge file",
  high_risk_path: "touches a high-risk path",
  accepted_label: "a review finding you accepted",
  bot_merge_class: "a bot's PR outside what merges on its own",
  gate_not_clean: "checks or reviews haven't all passed",
  not_ready_for_review: "its ticket isn't in In review",
  files_incomplete: "its changed files couldn't all be read",
  labels_unknown: "its labels couldn't be read",
  behind_default_branch: "it lacks the latest main",
  up_to_date_unknown: "whether it has the latest main couldn't be read",
  conflicts_with_default_branch: "it conflicts with main",
  review_findings_unknown: "its review findings couldn't be read",
  open_review_findings: "a review finding is open",
  main_red: "main is red",
  main_checks_unknown: "main's checks couldn't be read",
};

/** What one merge call answered (a slice of the merge service's result). */
export interface MergeAllOutcome {
  merged: boolean;
  queued: boolean;
  queuePosition: number | null;
  queueNote: string | null;
  reasons: readonly MergeWaitReason[];
  mergeError?: string;
}

/** A PR's head now. `conflicts`: with main, by the host; null or absent: not known. */
interface PrHead {
  sha: string;
  branch: string;
  conflicts?: boolean | null | undefined;
}

/** The merge group's reads and writes (wired to `WaitingMergesReader` and `PullRequestMerger`). */
export interface MergeAllPort {
  /** The PRs waiting now, green and conflict-free, in merge order; one project's or all. */
  waiting(projectId: string | null): Promise<readonly WaitingMerge[]>;
  /** The PR's head commit, branch and conflict now; null when they can't be read. */
  head(m: WaitingMerge): Promise<PrHead | null>;
  /** Andy's Merge click on one of them. */
  merge(actor: EventActor, m: WaitingMerge): Promise<MergeAllOutcome>;
}

const subjectOf = (m: WaitingMerge) => ({
  type: "ticket" as const,
  id: m.ticketKey,
  title: `${m.ticketKey}: ${m.ticketTitle}`.slice(0, 200),
});

/** One preview line: the order, why Andy holds the PR, and the protected files it touches. */
function previewText(m: WaitingMerge, i: number): string {
  const why = m.reasons.map((x) => MERGE_BUTTON_TEXT[x]).join(", ");
  const files = m.protectedFiles.slice(0, 3).join(", ");
  const more = m.protectedFiles.length > 3 ? ` and ${m.protectedFiles.length - 3} more` : "";
  return [
    `PR #${m.prNumber}: merges ${i === 0 ? "first" : `number ${i + 1}`}, if it is still green and conflict-free.`,
    why ? ` Waits for you: ${why}.` : "",
    files ? ` Protected files: ${files}${more}.` : "",
  ]
    .join("")
    .slice(0, 600);
}

const CHANGED =
  "Skipped: its head commit changed since you saw it. Review it and run Merge all again.";

const AUTOPILOT_DOCS =
  "Left out: a docs PR Autopilot sent, with text you haven't read. Read it and merge it by itself.";

const UPDATING =
  "Left out: it conflicts with main and is being updated. It comes back once it is clean.";

/** Why Merge all leaves the PR out, whatever its head; null when it doesn't. */
const leftOut = (head: PrHead | null | undefined): string | null =>
  head && isAutopilotDocsBranch(head.branch)
    ? AUTOPILOT_DOCS
    : head?.conflicts === true
      ? UPDATING
      : null;

const NO_LONGER =
  "Skipped: it is no longer waiting for your merge (not green or conflict-free now, or already merged).";

export class MergeAll {
  constructor(private readonly port: MergeAllPort) {}

  /** The waiting PRs he can merge now: none being updated from main (AI-1578). */
  private async ready(projectId: string | null): Promise<WaitingMerge[]> {
    return (await this.port.waiting(projectId)).filter(isReadyMerge);
  }

  /** The PRs Merge all would merge, in order, at most `DO_ALL_MAX`; nothing is merged. */
  async preview(actor: EventActor, projectId: string | null): Promise<DoAllPreview> {
    requireCan(actor, "merge_pr", projectId);
    const all = await this.ready(projectId);
    const shown = all.slice(0, DO_ALL_MAX);
    const heads = await Promise.all(shown.map((m) => this.port.head(m)));
    let place = 0;
    const rows: DoAllRow[] = shown.map((m, i) => {
      const head = heads[i];
      const out = leftOut(head);
      return {
        projectId: m.projectId,
        subject: subjectOf(m),
        act: !out,
        why: null,
        text: out ?? previewText(m, place++),
        pin: out ? null : (head?.sha ?? null),
      };
    });
    return {
      cluster: "merge",
      label: MERGE_ALL_LABEL,
      rows,
      more: Math.max(0, all.length - rows.length),
    };
  }

  /**
   * Merges the PRs the preview showed (`ids`: ticket keys), one at a time in the group's order,
   * each read again now. One that is no longer waiting is skipped, as is one the merge refuses;
   * one's failure doesn't stop the rest. A PR queued behind another counts as done, with its place.
   */
  async run(
    actor: EventActor,
    projectId: string | null,
    ids: readonly string[],
    via: "web" | "mcp",
    pins: Readonly<Record<string, string>> = {},
  ): Promise<DoAllRun> {
    if (via !== "web") throw new DomainError("not_acceptable", MERGE_ALL_WEB_ONLY);
    requireCan(actor, "merge_pr", projectId);
    const wanted = new Set(ids.slice(0, DO_ALL_MAX));
    const now = (await this.ready(projectId)).filter((m) => wanted.has(m.ticketKey));
    const results: DoAllResult[] = [];
    for (const m of now) {
      const pin = pins[m.ticketKey];
      const head = await this.port.head(m);
      const out = leftOut(head);
      if (out || !pin || head?.sha !== pin) {
        results.push({
          projectId: m.projectId,
          subject: subjectOf(m),
          outcome: "skipped",
          text: out ?? CHANGED,
          actionId: null,
        });
        continue;
      }
      results.push(await this.one(actor, m));
    }
    const seen = new Set(now.map((m) => m.ticketKey));
    for (const id of wanted) {
      if (seen.has(id)) continue;
      results.push({
        projectId: projectId ?? "unknown",
        subject: { type: "ticket", id, title: id },
        outcome: "skipped",
        text: NO_LONGER,
        actionId: null,
      });
    }
    return { cluster: "merge", results };
  }

  private async one(actor: EventActor, m: WaitingMerge): Promise<DoAllResult> {
    const base = { projectId: m.projectId, subject: subjectOf(m), actionId: null };
    try {
      const r = await this.port.merge(actor, m);
      if (r.merged) return { ...base, outcome: "done", text: `Merged PR #${m.prNumber}.` };
      if (r.queued) {
        const place = `#${r.queuePosition ?? 1}${r.queueNote ? ` · ${r.queueNote}` : ""}`;
        return {
          ...base,
          outcome: "done",
          text: `PR #${m.prNumber} is in the merge queue: ${place}`.slice(0, 600),
        };
      }
      const why = [
        ...r.reasons.map((x) => MERGE_BUTTON_TEXT[x]),
        ...(r.mergeError ? [r.mergeError] : []),
        ...(r.queueNote ? [r.queueNote] : []),
      ].join(", ");
      return {
        ...base,
        outcome: "skipped",
        text: `Skipped PR #${m.prNumber}: ${why || "it can't merge now"}`.slice(0, 600),
      };
    } catch (e) {
      const text = e instanceof Error ? e.message : String(e);
      return {
        ...base,
        outcome: "failed",
        text: `PR #${m.prNumber} couldn't merge: ${text}`.slice(0, 600),
      };
    }
  }
}
