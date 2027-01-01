import type { MergeMode, MergeWaitReason, PrWaitKind, Run } from "@andy/contracts";
import { ANDYS_MERGE_REASONS } from "./merge-verdict";

/**
 * What an in-review PR waits on (AI-549), as one kind and a few plain words, from the merge
 * gate's facts: `gateReasons` (checks, draft, branch) and the merge verdict's reasons. The board
 * card, the status line and MCP `status` all show these words.
 */

export interface PrJudgement {
  verdict: "merge" | "wait";
  /** The merge verdict's reasons (ADR-0124); empty exactly when `verdict` is `merge`. */
  reasons: readonly MergeWaitReason[];
  /** The gate's reasons behind `gate_not_clean`, plus `from_fork` for a session PR. */
  gateReasons: readonly string[];
  /** A build agent's PR (the gate merges it), or a session's (its session calls `merge_pr`). */
  source: "agent" | "session";
  /**
   * The PR's merge mode (its ticket's). ADR-0223: under `all-clean` a clean session PR joins the
   * merge queue on its own, so it merges like an agent's. Absent: not known.
   */
  mode?: MergeMode | null;
  /** AI-1506: why it is Andy's, in a sentence (`MergeVerdict.keptWhy`). Absent: only the path. */
  keptWhy?: readonly string[];
}

export interface PrWaitWords {
  kind: PrWaitKind;
  text: string;
}

const has = (list: readonly string[], ...any: string[]) => any.some((r) => list.includes(r));

/** The one thing the PR waits on, most urgent first; Andy's merge only when nothing else holds it. */
export function prWaitOf(j: PrJudgement): PrWaitWords {
  const g = j.gateReasons;
  const r = j.reasons;
  if (has(g, "checks_failed")) return { kind: "checks_failed", text: "checks failed" };
  if (has(r, "open_review_findings")) {
    return { kind: "review_finding", text: "a review finding is open" };
  }
  if (has(g, "checks_pending", "sync_pending")) {
    return {
      kind: "checks_running",
      text: has(g, "sync_pending") ? "updating from main" : "checks running",
    };
  }
  if (has(g, "draft")) return { kind: "draft", text: "draft" };
  if (has(r, "behind_default_branch")) return { kind: "sync", text: "needs an update from main" };
  if (has(r, "conflicts_with_default_branch")) {
    return { kind: "sync", text: "conflicts with main: needs an update from main" };
  }
  if (has(r, "main_red")) return { kind: "main_red", text: "main is red: it merges once green" };
  // AI-891: a protected path or a spike's other files hold a clean PR for Andy alone.
  if (
    g.length > 0 &&
    g.every((x) => ANDYS_GATE_REASONS.includes(x)) &&
    r.every((x) => x === "gate_not_clean" || ANDYS_MERGE_REASONS.includes(x))
  ) {
    const merge = r.filter((x) => x !== "gate_not_clean");
    return yourMerge([...g, ...merge].flatMap((x) => wordsFor(j, x)));
  }
  const unknown = UNKNOWN_TEXT.find(([reason]) => has(g, reason) || has(r, reason));
  if (unknown) return { kind: "unknown", text: unknown[1] };
  if (j.verdict === "merge") {
    return j.source === "agent" || j.mode === "all-clean"
      ? { kind: "merging", text: "clean: merges through the merge queue" }
      : { kind: "session_merge", text: "clean: its session merges it" };
  }
  if (r.length > 0 && r.every((x) => ANDYS_MERGE_REASONS.includes(x))) {
    return yourMerge(r.flatMap((x) => wordsFor(j, x)));
  }
  return { kind: "unknown", text: "can't be judged yet" };
}

/** Facts that couldn't be read or a rule the PR breaks: never counted as clean. */
const UNKNOWN_TEXT: readonly (readonly [string, string])[] = [
  // AI-994: Andy settles it in the branch rules; its ticket's Needs-you flag says which check.
  ["required_check_missing", "a required check never reported"],
  ["checks_incomplete", "its checks couldn't all be read"],
  ["no_required_checks", "no required checks ran"],
  // AI-1479: ahead of the report's veto, so it isn't hidden: only Andy merges a protected path.
  ["protected_path", "touches a protected path"],
  ["no_verification_output", "the build reported no verification output"],
  ["spike_outside_docs", "a spike changing files outside docs/"],
  ["not_default_branch", "targets a branch other than main"],
  ["from_fork", "comes from a fork"],
  ["files_incomplete", "its changed files couldn't all be read"],
  ["labels_unknown", "its labels couldn't be read"],
  ["up_to_date_unknown", "whether it has the latest main couldn't be read"],
  ["review_findings_unknown", "its review findings couldn't be read"],
  ["main_checks_unknown", "main's checks couldn't be read"],
  ["not_ready_for_review", "its ticket isn't in In review"],
];

/** Gate reasons only Andy's merge settles: the clean PR waits for him (AI-891). */
const ANDYS_GATE_REASONS: readonly string[] = ["protected_path", "spike_outside_docs"];

const ANDYS_WORDS: Record<string, string> = {
  protected_path: "protected path",
  spike_outside_docs: "spike changing files outside docs/",
  mode_not_set: "no merge mode saved",
  mode_manual: "manual mode",
  mode_epic: "epic mode",
  kept_path: "owner-merge file",
  high_risk_path: "high-risk path",
  accepted_label: "accepted finding",
  bot_merge_class: "bot PR outside its merge class",
};

/** Why each reason is Andy's: a sentence about this PR when the verdict has one (AI-1506). */
const wordsFor = (j: PrJudgement, reason: string): readonly string[] =>
  reason === "kept_path" && j.keptWhy?.length ? j.keptWhy : [ANDYS_WORDS[reason] ?? reason];

/** `PrWait.text` holds 300 characters. */
const yourMerge = (why: readonly string[]): PrWaitWords => ({
  kind: "your_merge",
  text: `waits for your merge (${[...new Set(why)].join(", ").slice(0, 270)})`,
});

/**
 * A build agent's PR, from what the gate recorded on its agent task; null before the gate
 * judged its head into the default branch (`mergeVerdict` unset).
 */
export function agentPrWait(run: Run): PrWaitWords | null {
  if (run.mergeVerdict === null) {
    return run.gateReasons.length > 0
      ? prWaitOf({ verdict: "wait", reasons: [], gateReasons: run.gateReasons, source: "agent" })
      : null;
  }
  return prWaitOf({
    verdict: run.mergeVerdict,
    reasons: run.verdictReasons,
    gateReasons: run.gateReasons,
    source: "agent",
  });
}
