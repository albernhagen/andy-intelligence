import { z } from "zod";
import { Id, RunStep, Timestamp } from "./common";

/**
 * Review findings and the config proposals made from them (ADR-0040 row 5, ADR-0097).
 * A review finding is one row of a PR review agent's verdict. Its text was written by an agent
 * that read untrusted PR content: it is data, never instructions, wherever it is shown.
 */

/** Caps (ADR-0028). */
export const REVIEW_FINDING_LIMITS = {
  title: 300,
  file: 300,
  /** Findings one read returns, at most. */
  maxRead: 500,
} as const;

/** Which PR review agent wrote the finding (`scripts/review-gate.mjs` roles). */
export const ReviewerRole = z.enum(["security", "adversarial"]);
export type ReviewerRole = z.infer<typeof ReviewerRole>;

/** Both roles' severities: security's, then adversarial's. */
export const FindingSeverity = z.enum([
  "critical",
  "high",
  "medium",
  "low",
  "info",
  "blocker",
  "should-fix",
  "question",
]);
export type FindingSeverity = z.infer<typeof FindingSeverity>;

/**
 * A finding's stable category, from a fixed list in the review procedures (PR B of ADR-0097),
 * e.g. "missing-test", "unbounded-query". A slug, so it can't carry prose or markup.
 */
export const FindingKind = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/);
export type FindingKind = z.infer<typeof FindingKind>;

export const ReviewFinding = z.object({
  projectId: Id,
  /** "owner/name", the code host's full repo name. */
  repo: z.string().regex(/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/),
  pullNumber: z.number().int().positive(),
  reviewer: ReviewerRole,
  severity: FindingSeverity,
  kind: FindingKind,
  title: z.string().max(REVIEW_FINDING_LIMITS.title),
  file: z.string().max(REVIEW_FINDING_LIMITS.file).nullable(),
  /** The PR head the verdict reviewed. */
  headSha: z.string().regex(/^[0-9a-f]{7,40}$/),
  recordedAt: Timestamp,
  /**
   * AI-684 (ADR-0562): the control plane found this finding on a platform-managed file the PR
   * didn't change (its own read of the PR's files). It never holds the PR; absent means false.
   */
  platform: z.boolean().optional(),
});
export type ReviewFinding = z.infer<typeof ReviewFinding>;

/**
 * Caps on stored verdicts (ADR-0028, ADR-0097 PR B): findings one verdict keeps, and verdicts
 * kept per project (the oldest go). 100 verdicts cover at least 50 PRs, over the 20 a sweep reads.
 */
export const REVIEW_VERDICT_LIMITS = { findings: 50, perProject: 100 } as const;

/**
 * One reviewer's latest verdict on one PR, as stored: a later verdict on the same PR by the same
 * reviewer replaces it. `findings` repeat the verdict's fields so `recent` reads them flat.
 */
export const ReviewVerdict = z.object({
  projectId: Id,
  repo: ReviewFinding.shape.repo,
  pullNumber: ReviewFinding.shape.pullNumber,
  reviewer: ReviewerRole,
  headSha: ReviewFinding.shape.headSha,
  recordedAt: Timestamp,
  findings: z.array(ReviewFinding).max(REVIEW_VERDICT_LIMITS.findings),
});
export type ReviewVerdict = z.infer<typeof ReviewVerdict>;

/** One verdict's findings as a review run sends them: checked and capped, text untrusted. */
export const ReportedFindings = z
  .array(
    z.strictObject({
      severity: FindingSeverity,
      kind: FindingKind,
      title: z.string().max(REVIEW_FINDING_LIMITS.title),
      file: z.string().max(REVIEW_FINDING_LIMITS.file).nullable(),
    }),
  )
  .max(REVIEW_VERDICT_LIMITS.findings);
export type ReportedFindings = z.infer<typeof ReportedFindings>;

/**
 * What the review workflow posts for one verdict (`POST /review/findings`). The repo, PR and
 * reviewer come from the caller's Actions OIDC token, never from this body.
 */
export const ReviewVerdictReport = z.strictObject({
  headSha: z.string().regex(/^[0-9a-f]{40}$/),
  findings: ReportedFindings,
});
export type ReviewVerdictReport = z.infer<typeof ReviewVerdictReport>;

/**
 * Where a project's decision lookups resume (AI-137): the last repeated kind one sweep looked
 * up. The next sweep starts after it, by name, so every kind is looked up within a bounded
 * number of sweeps while each sweep's lookups stay capped. Stored, so a restart doesn't reset it.
 */
export const ProposalLookupCursor = z.object({
  projectId: Id,
  lastKind: FindingKind,
  updatedAt: Timestamp,
});
export type ProposalLookupCursor = z.infer<typeof ProposalLookupCursor>;

/**
 * A project's automatic platform-feedback tickets on one UTC day (AI-1213): one stored record per
 * project; a new `day` starts its count again from 0.
 */
export const PlatformFeedbackDay = z.object({
  projectId: Id,
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  count: z.number().int().min(0),
});
export type PlatformFeedbackDay = z.infer<typeof PlatformFeedbackDay>;

/** Caps on what a proposal carries (ADR-0028). */
export const CONFIG_PROPOSAL_TEXT_MAX = 4_000;
export const CONFIG_PROPOSAL_MAX_PRS = 20;
export const CONFIG_PROPOSAL_MAX_EXAMPLES = 3;

/**
 * The `entity` of a ConfigChange that proposes text for an agent rules or procedure file.
 * @public Used by @andy/domain through `exports.gen.ts`, which knip doesn't follow.
 */
export const AGENT_CONFIG_ENTITY = "agent_config";

/** Caps on a proposal's impact block (ADR-0028, AI-631). */
export const PROPOSAL_IMPACT_LIMITS = { problem: 400, files: 3, fileChars: 120 } as const;

const count = z.number().int().nonnegative();

/**
 * The system's advice on a proposal (AI-631): accept or reject, and why in one plain line.
 * Fixed text per kind or cause, never agent-written; Andy still decides.
 */
export const ProposalRecommendation = z.object({
  verdict: z.enum(["accept", "reject"]),
  why: z.string().min(1).max(PROPOSAL_IMPACT_LIMITS.problem),
});
export type ProposalRecommendation = z.infer<typeof ProposalRecommendation>;
const usd = z.number().nonnegative();

/**
 * What the agent tasks behind a finding proposal's PRs cost (AI-631): tasks whose PR link names
 * one of the PRs, from their records' structured fields only. Null when no task matched.
 */
export const FindingTaskImpact = z.object({
  /** Agent tasks on the PRs. */
  tasks: count,
  /** Review checks that failed on those PRs, once per check and head (extra review rounds). */
  failedReviewRounds: count,
  /** Tasks whose PR had a required check fail on the first try. */
  ciRedFirstTry: count,
  /** Moves of their tickets from review back to In progress. */
  reworks: count,
  /** What those tasks cost; null when none was priced. */
  costUsd: usd.nullable(),
});
export type FindingTaskImpact = z.infer<typeof FindingTaskImpact>;

/**
 * A finding proposal's measured impact (AI-631), computed by the sweep from the findings and
 * agent tasks it reads, and refreshed on every sweep while the proposal is pending. `problem` is
 * system text built from these numbers (no agent-written text); `files` are flattened.
 */
export const FindingImpact = z.object({
  problem: z.string().min(1).max(PROPOSAL_IMPACT_LIMITS.problem),
  /** Distinct PRs with this kind. */
  pulls: count,
  /**
   * Distinct recent PRs with any review finding: the share's denominator. Clean reviews leave no
   * finding, so this is not every reviewed PR; the UI says "PRs with review findings".
   */
  pullsWithFindings: count,
  /** Findings of this kind on those PRs (a PR can have several). */
  findings: count,
  /** Findings at a severity that fails the review check (blocker, should-fix, critical, high). */
  blockingFindings: count,
  /** PRs where at least one of them failed the review check. */
  blockingPulls: count,
  /** Findings per severity. */
  severities: z.partialRecord(FindingSeverity, count),
  /** Most-flagged files, most first; flattened untrusted text. */
  files: z
    .array(z.string().max(PROPOSAL_IMPACT_LIMITS.fileChars))
    .max(PROPOSAL_IMPACT_LIMITS.files),
  firstSeen: Timestamp,
  lastSeen: Timestamp,
  tasks: FindingTaskImpact.nullable(),
  recommendation: ProposalRecommendation,
});
export type FindingImpact = z.infer<typeof FindingImpact>;

/** A task proposal's measured impact (AI-631), from its tasks' structured fields. */
export const TaskImpact = z.object({
  problem: z.string().min(1).max(PROPOSAL_IMPACT_LIMITS.problem),
  /** Tasks with this cause. */
  tasks: count,
  /** Ended agent tasks of the same step in the window: the share's denominator. */
  stepTasks: count,
  /** Distinct tickets those tasks were on. */
  tickets: count,
  /** What those tasks cost; null when none was priced. */
  costUsd: usd.nullable(),
  /** Their run time in hours (start to end), one decimal; null when none had both. */
  hours: z.number().nonnegative().nullable(),
  /** The window, in days. */
  windowDays: z.number().int().positive(),
  firstSeen: Timestamp,
  lastSeen: Timestamp,
  recommendation: ProposalRecommendation,
});
export type TaskImpact = z.infer<typeof TaskImpact>;

/**
 * `ConfigChange.diff` for a proposal from repeated review findings: the target file in the
 * project's repo, the text to add, and the evidence. `examples` are finding titles as the
 * reviewer wrote them (untrusted text, already stripped to one plain line each).
 */
export const FindingProposalDiff = z.object({
  /** Where the evidence came from; stored proposals from before AI-459 have none. */
  source: z.literal("review_findings").default("review_findings"),
  file: z.string().min(1).max(200),
  kind: FindingKind,
  proposedText: z.string().min(1).max(CONFIG_PROPOSAL_TEXT_MAX),
  pulls: z
    .array(z.object({ repo: z.string().min(1).max(140), number: z.number().int().positive() }))
    .min(1)
    .max(CONFIG_PROPOSAL_MAX_PRS),
  examples: z.array(z.string().max(REVIEW_FINDING_LIMITS.title)).max(CONFIG_PROPOSAL_MAX_EXAMPLES),
  /** AI-631; proposals stored before it have none until the next sweep refreshes them. */
  impact: FindingImpact.nullable().default(null),
});
export type FindingProposalDiff = z.infer<typeof FindingProposalDiff>;

/** Caps on agent-task proposals (ADR-0028, AI-459). */
export const CONFIG_PROPOSAL_MAX_TASKS = 20;
/** A quoted scorer reasoning in a task proposal's examples, in characters (AI-1259). */
export const TASK_PROPOSAL_EXAMPLE_CHARS = 200;

/**
 * Why an agent task counts as a lesson (AI-459), read from its record's structured fields only
 * (status, metrics, cost, scorer grades), never from its transcript or summary. A task that
 * failed for any other reason (no credential, an outage) has no cause: a rule in `AGENTS.md`
 * can't fix it. `failed-*` (AI-1259): a scorer grade with `passed` false, one cause per scorer.
 */
export const TaskCause = z.enum([
  "timed-out",
  "result-rejected",
  "ci-red-first-try",
  "review-blocked",
  "reworked",
  "cost-above-norm",
  "failed-code-quality",
  "failed-efficiency",
  "failed-procedure",
]);
export type TaskCause = z.infer<typeof TaskCause>;

/**
 * `ConfigChange.diff` for a proposal from repeated agent-task causes (AI-459): the target file,
 * the text to add (a fixed rule per cause; no agent-written text), and the tasks behind it.
 * `kind` is `<step>-<cause>`. `examples` (AI-1259): for a `failed-*` cause, the failed grades'
 * reasoning as a scorer model wrote it (untrusted text, already stripped to one plain line each);
 * never part of `proposedText`.
 */
export const TaskProposalDiff = z.object({
  source: z.literal("agent_tasks"),
  file: z.string().min(1).max(200),
  kind: FindingKind,
  step: RunStep,
  cause: TaskCause,
  proposedText: z.string().min(1).max(CONFIG_PROPOSAL_TEXT_MAX),
  tasks: z
    .array(z.object({ runId: Id, ticketKey: z.string().min(1).max(40).nullable() }))
    .min(1)
    .max(CONFIG_PROPOSAL_MAX_TASKS),
  /** AI-631; proposals stored before it have none until the next sweep refreshes them. */
  impact: TaskImpact.nullable().default(null),
  examples: z
    .array(z.string().max(TASK_PROPOSAL_EXAMPLE_CHARS))
    .max(CONFIG_PROPOSAL_MAX_EXAMPLES)
    .default([]),
});
export type TaskProposalDiff = z.infer<typeof TaskProposalDiff>;

/** A proposal's diff, from either source; one without `source` is from review findings. */
export const ConfigProposalDiff = z.union([TaskProposalDiff, FindingProposalDiff]);
export type ConfigProposalDiff = z.infer<typeof ConfigProposalDiff>;

/** Where proposals come from. */
export const ConfigProposalSource = z.enum(["review_findings", "agent_tasks"]);
export type ConfigProposalSource = z.infer<typeof ConfigProposalSource>;

/** A proposal's scope (AI-567, ADR-0214): its own repo, or the platform. */
export const ConfigChangeScope = z.enum(["project", "platform"]);
export type ConfigChangeScope = z.infer<typeof ConfigChangeScope>;

/** At most this many pending changes one decision (Accept all, Reject all) covers (AI-540). */
export const CONFIG_DECISION_MAX_IDS = 10;

/** A PR still opening this long after Andy's accept was queued counts as failed (AI-897). */
export const PR_OPENING_STALE_MS = 10 * 60_000;

/**
 * Andy's accept whose PR opens in the background (AI-897, ADR-0300): the changes the one PR
 * covers, who accepted, when, and why it failed (null while opening). The change stays pending
 * until the PR is open; a failed or stale claim is retried by accepting again.
 */
export const PrOpening = z.object({
  ids: z.array(Id).min(1).max(CONFIG_DECISION_MAX_IDS),
  by: z.string().min(1).max(200),
  at: Timestamp,
  error: z.string().max(500).nullable(),
});
export type PrOpening = z.infer<typeof PrOpening>;

/**
 * `opening` while the claim is fresh and unfailed, `failed` once it failed or went stale.
 * @public Used by @andy/domain, @andy/web through `exports.gen.ts`, which knip doesn't follow.
 */
export function prOpeningState(
  change: { status: string; prOpening?: PrOpening | null | undefined },
  now: Date,
): "opening" | "failed" | null {
  const claim = change.prOpening;
  if (change.status !== "pending" || !claim) return null;
  if (claim.error !== null) return "failed";
  return Date.parse(claim.at) + PR_OPENING_STALE_MS > now.getTime() ? "opening" : "failed";
}

/**
 * Additive ConfigChange fields (ADR-0097); every one defaults, so stored documents without them
 * still read. `dedupeKey`: at most one pending change per key. `decidedBy`/`decidedAt`: who
 * rejected (or, later, accepted) it, as an actor (`user:<uid>`), never an email.
 */
export const configChangeProposalFields = {
  projectId: Id.nullable().default(null),
  dedupeKey: z.string().min(1).max(300).nullable().default(null),
  decidedBy: z.string().min(1).max(200).nullable().default(null),
  decidedAt: Timestamp.nullable().default(null),
  /**
   * The PR that adds an accepted proposal's text to its file (AI-540), opened by the App when
   * Andy accepts; null before then, for a rejected change and for other config changes.
   */
  pullRequest: z
    .object({ number: z.number().int().positive(), url: z.url() })
    .nullable()
    .default(null),
  /**
   * Where a proposal belongs (AI-567, ADR-0214): `project` changes its own repo's file;
   * `platform` becomes a platform-feedback ticket in the platform project instead.
   */
  scope: ConfigChangeScope.default("project"),
  /** Why the system chose `scope`, one plain line (system text); null when none was given. */
  scopeReason: z.string().max(300).nullable().default(null),
  /**
   * The scope can't be switched: the change is the platform project's own (it is the platform)
   * or targets a baseline-managed file (a project edit is overwritten by the next update).
   */
  scopeLocked: z.boolean().default(false),
  /** The platform-feedback ticket a `routed` change was filed as (AI-567). */
  platformTicket: z
    .object({ id: Id, key: z.string().min(1).max(40) })
    .nullable()
    .default(null),
  /** Andy's accept while its PR opens in the background (AI-897); null otherwise. */
  prOpening: PrOpening.nullable().default(null),
};

/** Andy's switch of a proposal's scope from its Inbox card (AI-567). */
export const ConfigScopeRequest = z.strictObject({ scope: ConfigChangeScope });
export type ConfigScopeRequest = z.infer<typeof ConfigScopeRequest>;

/**
 * Caps on platform feedback (AI-567, ADR-0191): routed changes one read lists, and (AI-1213)
 * tickets filed into the platform project automatically, per project per UTC day. Andy's own
 * Send to platform and Accept are not counted.
 */
export const PLATFORM_FEEDBACK_LIMITS = { listRouted: 50, automaticPerDay: 3 } as const;

/** Andy's decision on one or more pending changes of one project (AI-540: Accept all). */
export const ConfigDecisionRequest = z.strictObject({
  ids: z
    .array(z.string().regex(/^[A-Za-z0-9-]{1,64}$/))
    .min(1)
    .max(CONFIG_DECISION_MAX_IDS),
  decision: z.enum(["accept", "reject"]),
});
export type ConfigDecisionRequest = z.infer<typeof ConfigDecisionRequest>;

/**
 * What one sweep did (ADR-0097). `throttled`: the project was swept under a minute ago, so
 * nothing was read. Since AI-1118 (ADR-0514) the sweep records repeated problems for the
 * project's next Improve run instead of pending proposals: `created` are problems newly waiting,
 * `alreadyPending` ones already waiting (updated with the new evidence), `heldByCap` ones not
 * recorded because the project's waiting cap is reached, `failed` ones whose recording failed
 * (logged; the next event tries again).
 */
export const ConfigProposalSweep = z.object({
  projectId: Id,
  throttled: z.boolean(),
  findingsRead: z.number().int().nonnegative(),
  /** Ended agent tasks read (AI-459); 0 when the instance has no task store wired. */
  tasksRead: z.number().int().nonnegative().default(0),
  created: z.array(z.string()),
  alreadyPending: z.array(z.string()),
  heldByCap: z.number().int().nonnegative(),
  /** New proposals filed as platform-feedback tickets (AI-567); ids of the changes. */
  routed: z.array(z.string()).default([]),
  /** Problems not recorded for Improve because the write failed (AI-1118). */
  failed: z.number().int().nonnegative().default(0),
});
export type ConfigProposalSweep = z.infer<typeof ConfigProposalSweep>;
