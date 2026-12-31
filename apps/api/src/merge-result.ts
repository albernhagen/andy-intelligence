import type { MergeMode, MergeWaitReason } from "@andy/contracts";

/** MCP `merge_pr`'s and the Merge button's answer for one PR (AI-220, AI-388). */
export interface MergePrResult {
  repo: string;
  number: number;
  url: string;
  /** The head the verdict judged and the merge was pinned to. */
  headSha: string;
  /** The ticket the PR names whose latest linked PR is this one; null: none. */
  ticket: string | null;
  mode: MergeMode | null;
  verdict: "merge" | "wait";
  /** Empty exactly when the verdict is `merge`. */
  reasons: MergeWaitReason[];
  /** The checks, draft and branch reasons behind `gate_not_clean`. */
  gateReasons: string[];
  keptFiles: string[];
  /** Why it is Andy's, in a sentence: who gets what new access (AI-1506). */
  keptWhy: string[];
  highRiskFiles: string[];
  merged: boolean;
  /** The squash commit, when the host reported one. */
  mergeSha: string | null;
  /** Why the host refused the merge (a moved head, a conflict); absent when it didn't. */
  mergeError?: string;
  /** In the repo's merge queue (AI-110): it merges when it is the head and clean on main. */
  queued: boolean;
  /** Its place in the queue (1: next); null when not queued. */
  queuePosition: number | null;
  /** What the queue did or waits for; null when it wasn't offered. */
  queueNote: string | null;
}

/** AI-853: the drop note's addition while the PR's update-from-main task still runs. */
export const STILL_RESOLVING =
  "an update-from-main task is still resolving its conflict, and if it stops the ticket moves to Needs you with the conflicting files";
