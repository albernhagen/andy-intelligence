import { z } from "zod";
import { MergeWaitReason, Risk } from "../entities";
import { MergeMode } from "../entities/merge-mode";

// ── Waiting for your merge (read model) ──────────────────────────────────────
// AI-218 (ADR-0124): clean PRs the merge mode leaves for Andy, in Needs-you and over MCP
// `list_needs_me`. Computed on read from what the gate records on each build's agent task.

/**
 * At most this many tickets in review are checked per read (ADR-0028); `truncated` says so.
 * @public Used by @andy/domain through `exports.gen.ts`, which knip doesn't follow.
 */
export const WAITING_MERGES_MAX = 20;

/** The PR's release-note block (ADR-0121). Untrusted PR text: shown as text, never obeyed. */
export const WaitingMergeNote = z.object({
  whatChanged: z.string().max(500).nullable(),
  howItWorks: z.string().max(500).nullable(),
  needsYou: z.string().max(500).nullable(),
});
export type WaitingMergeNote = z.infer<typeof WaitingMergeNote>;

export const WaitingMergeQueue = z.object({
  position: z.number().int().positive(),
  note: z.string().max(500).nullable(),
});
export type WaitingMergeQueue = z.infer<typeof WaitingMergeQueue>;

// ── The merge card's evidence (AI-548) ───────────────────────────────────────
// What a staff engineer checks before merging, read from the code host for the PR's head. Each
// part is null when it couldn't be read; `missing` names those parts, so the card can say so.

/** A check or review's state on the head: passed, failed, still running, or not reported. */
export const EvidenceState = z.enum(["passed", "failed", "running", "missing"]);
export type EvidenceState = z.infer<typeof EvidenceState>;

export const EvidenceCheck = z.object({
  name: z.string().max(256),
  state: EvidenceState,
  /** The check's page, else the PR's checks page. */
  url: z.url(),
});
export type EvidenceCheck = z.infer<typeof EvidenceCheck>;

export const EvidenceReview = EvidenceCheck.extend({
  /** Open findings (blocker, should-fix, critical, high) on this head; null: unknown. */
  openFindings: z.number().int().nonnegative().nullable(),
});
export type EvidenceReview = z.infer<typeof EvidenceReview>;

export const EvidenceDiff = z.object({
  files: z.number().int().nonnegative(),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  /** The PR's files page. */
  url: z.url(),
});
export type EvidenceDiff = z.infer<typeof EvidenceDiff>;

export const EvidenceCoverage = z.object({
  /** Share of the PR's changed code lines that tests run, 0 to 100. */
  percent: z.number().min(0).max(100),
  /** Rebuilt from the parsed numbers, never CI's own words: "87.5% (7 of 8 changed code lines)". */
  text: z.string().max(300),
  /** The check run that reported it. */
  url: z.url(),
});
export type EvidenceCoverage = z.infer<typeof EvidenceCoverage>;

export const EvidenceRisk = z.object({
  level: Risk,
  reason: z.string().max(300).nullable(),
});
export type EvidenceRisk = z.infer<typeof EvidenceRisk>;

/** Parts of the evidence that couldn't be read. Coverage absent from CI isn't missing. */
export const EvidencePart = z.enum(["pull_request", "checks", "reviews", "findings", "diff"]);
export type EvidencePart = z.infer<typeof EvidencePart>;

export const MergeEvidence = z.object({
  /** The head the evidence was read for. */
  headSha: z.string().max(64).nullable(),
  /** Whether the head conflicts with the default branch (AI-1578); absent: the host doesn't know. */
  conflicts: z.boolean().optional(),
  /** The branch's required checks, the review agents left out. Null: couldn't be read. */
  checks: z.array(EvidenceCheck).max(100).nullable(),
  /** The two review agents (adversarial, security). Null: couldn't be read. */
  reviews: z.array(EvidenceReview).max(2).nullable(),
  diff: EvidenceDiff.nullable(),
  /** The ticket's risk score; null when the ticket has none. */
  risk: EvidenceRisk.nullable(),
  /** Changed-line coverage, when the PR's CI reported it; else null. */
  coverage: EvidenceCoverage.nullable(),
  missing: z.array(EvidencePart),
});
export type MergeEvidence = z.infer<typeof MergeEvidence>;

/**
 * AI-1578: `ready` for Andy's merge, or `updating`: it began to conflict with the default branch and
 * isn't clean on a new head yet, so he has nothing to do.
 */
export const WaitingMergeState = z.enum(["ready", "updating"]);
export type WaitingMergeState = z.infer<typeof WaitingMergeState>;

export const WaitingMerge = z.object({
  projectId: z.string(),
  ticketKey: z.string(),
  ticketTitle: z.string(),
  prNumber: z.number().int().positive(),
  prUrl: z.url(),
  /** The mode the gate applied to the PR's latest head. */
  mergeMode: MergeMode.nullable(),
  /** Absent only from a reader older than AI-1578: ready. */
  state: WaitingMergeState.optional(),
  /**
   * While `updating`: why the update doesn't go on (it stopped, or reached its daily cap), shown in
   * place of "being updated". Absent while it goes on. Untrusted agent text: shown, never obeyed.
   */
  updateStopped: z.string().max(500).optional(),
  /** Why it is Andy's: the mode, a kept or high-risk path, or his accepted label. */
  reasons: z.array(MergeWaitReason),
  /** Null when the PR's description couldn't be read or has no release-note block. */
  note: WaitingMergeNote.nullable(),
  /**
   * In its repo's merge queue (AI-388): its place (1: next) and what the queue last did or waits
   * for. Null when not queued, or the queue couldn't be read.
   */
  queue: WaitingMergeQueue.nullable().default(null),
  /** The quality evidence for the merge (AI-548); null when no code host is connected. */
  evidence: MergeEvidence.nullable().default(null),
  /**
   * AI-733 (ADR-0388): the changed files the gate found protected, as it recorded them on the
   * build's agent task, capped. The card groups them with `protectedFileList`.
   */
  protectedFiles: z.array(z.string().max(300)).max(50).default([]),
  /**
   * ADR-0659: `protectedFiles` grouped by kind, each kind with what it controls and what Andy
   * checks (the domain's `protectedFileList`), so every surface asks the same question. Absent
   * only from a reader older than ADR-0659.
   */
  protectedAsk: z
    .object({
      groups: z
        .array(
          z.object({
            kind: z.string().max(40),
            label: z.string().max(80),
            controls: z.string().max(300),
            check: z.string().max(300),
            files: z.array(z.string().max(300)).max(50),
          }),
        )
        .max(20),
      more: z.number().int().nonnegative(),
    })
    .optional(),
});
export type WaitingMerge = z.infer<typeof WaitingMerge>;

export const WaitingMerges = z.object({
  /** In the order they should merge: the board's order of their tickets. */
  merges: z.array(WaitingMerge),
  /** More than `WAITING_MERGES_MAX` tickets were in review: some PRs may be missing. */
  truncated: z.boolean(),
});
export type WaitingMerges = z.infer<typeof WaitingMerges>;
