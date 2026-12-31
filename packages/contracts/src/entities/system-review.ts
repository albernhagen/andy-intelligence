import { z } from "zod";
import { Id, Timestamp, type RunStep } from "./common";
import { MilestoneId } from "./milestone";
import { ReviewFindingSeverity } from "./review-finding";
import { SECTION_EDIT_MAX_CHARS, SectionId, SectionPath } from "./sections";

/**
 * System review record (AI-583, ADR-0218): every review of a project's state (architecture,
 * security, design, product) is stored as one dated run with a verdict and findings, so the
 * Reviews page, MCP, alerts and trends read one place. Filled today from the weekly system
 * security review (when its PR merges) and from milestone-end reviews (AI-483, one run per
 * section). All text comes from agents or repo files: untrusted, so every field is capped
 * (ADR-0028).
 */

export const SYSTEM_REVIEW_LIMITS = {
  id: 200,
  summary: 4000,
  title: 300,
  evidence: 2000,
  reason: 500,
  /** Findings one run stores; the rest are only counted (`severityCounts`, `findingsTotal`). */
  findings: 100,
  coverage: 10,
  label: 200,
} as const;

/** Runs `SystemReviewStore.list` returns at most per project, newest first. */
export const SYSTEM_REVIEW_LIST_MAX = 100;

const L = SYSTEM_REVIEW_LIMITS;
const capped = (max: number) => z.string().trim().min(1).max(max);

/** `audit` (AI-1068): the weekly merged-PR audit, a sample of the week's merged PRs against their tickets. */
export const SystemReviewType = z.enum(["architecture", "security", "design", "product", "audit"]);
export type SystemReviewType = z.infer<typeof SystemReviewType>;

/**
 * `fail`: an open critical finding (or the review itself failed); `concerns`: high or medium.
 * `not_applicable` (AI-588): the review doesn't apply to the project yet (e.g. no web UI for a
 * design review); its summary says what would make it apply. Never counted as a pass.
 * `skipped` (AI-1508, ADR-0754): the week started no task because the default branch had not moved
 * since the type's last review; its summary says so. It reviewed nothing, so the last review's
 * findings still stand.
 */
export const SystemReviewVerdict = z.enum([
  "pass",
  "concerns",
  "fail",
  "not_applicable",
  "skipped",
]);
export type SystemReviewVerdict = z.infer<typeof SystemReviewVerdict>;

/** `open` until Andy decides: turned into a ticket, or dismissed with a reason. */
export const SystemReviewFindingStatus = z.enum(["open", "ticketed", "dismissed"]);
export type SystemReviewFindingStatus = z.infer<typeof SystemReviewFindingStatus>;

export const SystemReviewFinding = z.strictObject({
  /** Stable within its run: a milestone finding's id (`security-2`) or a risk id (`R-AI-109`). */
  id: z.string().regex(/^[A-Za-z0-9._-]{1,60}$/),
  severity: ReviewFindingSeverity,
  title: capped(L.title),
  /** What the reviewer saw; empty when the source has none beyond the title. */
  evidence: z.string().max(L.evidence),
  status: SystemReviewFindingStatus,
  /** The ticket it became (`ticketed`); null otherwise or while it is being made. */
  ticketKey: z.string().max(20).nullable(),
  /** Why Andy dismissed it; null otherwise. */
  reason: z.string().max(L.reason).nullable(),
  /**
   * When Andy decided it (AI-584), for findings decided on the Reviews page: a `ticketed` claim
   * with no ticket yet older than FINDING_CLAIM_STALE_MS may be decided again. Absent on runs
   * recorded before AI-584 and on mirrored milestone findings (their review keeps the claim).
   */
  decidedAt: Timestamp.nullable().optional(),
  /**
   * The merged-PR audit's finding (AI-1068): the merged ticket it is about; the ticket it becomes
   * names it. Absent for every other type and on runs recorded before AI-1068.
   */
  auditedTicket: z.string().max(30).nullable().optional(),
});
export type SystemReviewFinding = z.infer<typeof SystemReviewFinding>;

/** Where a run came from, so a reader can open it and the record stays idempotent. */
export const SystemReviewSource = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("milestone_review"),
    milestoneId: MilestoneId,
    milestoneName: z.string().max(200),
    /** The agent task whose result this is; decisions belong to it. */
    reviewRunId: Id,
  }),
  z.strictObject({
    kind: z.literal("security_review_pr"),
    /** "owner/name". */
    repo: z.string().min(3).max(200),
    number: z.number().int().positive(),
    url: z.url().max(500),
    mergeSha: z.string().regex(/^[0-9a-f]{40}$/),
  }),
  z.strictObject({
    /** A weekly system review (AI-588, ADR-0221): one per project, type and week. */
    kind: z.literal("weekly_review"),
    /** The week's Monday (UTC), `YYYY-MM-DD`: one run per type per week. */
    week: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    /** The agent task whose result this is; null when it didn't apply or was skipped: no task. */
    runId: Id.nullable(),
  }),
]);
export type SystemReviewSource = z.infer<typeof SystemReviewSource>;

/** One scope the reviewer had to cover (security today), as its CI proved it. */
export const SystemReviewCoverage = z.strictObject({
  scope: z.string().min(1).max(60),
  label: z.string().max(L.label),
  required: z.number().int().min(0),
  read: z.number().int().min(0),
  /** Share of `required` the run had to read, 0 to 1. */
  floor: z.number().min(0).max(1),
});
export type SystemReviewCoverage = z.infer<typeof SystemReviewCoverage>;

export const SeverityCounts = z.strictObject({
  critical: z.number().int().min(0),
  high: z.number().int().min(0),
  medium: z.number().int().min(0),
  low: z.number().int().min(0),
});
export type SeverityCounts = z.infer<typeof SeverityCounts>;

/** A full commit id. */
export const ReviewedCommit = z.string().regex(/^[0-9a-f]{40}$/);

export const SystemReviewRun = z.object({
  /** Also its document id: from its source (`systemReviewRunId`), so a replay rewrites it. */
  id: z.string().regex(/^[A-Za-z0-9._-]{1,200}$/),
  projectId: Id,
  type: SystemReviewType,
  /** When the review's result landed (milestone) or its PR merged (security). */
  ranAt: Timestamp,
  verdict: SystemReviewVerdict,
  summary: capped(L.summary),
  source: SystemReviewSource,
  /** Coverage per scope; empty when the source proves none. */
  coverage: z.array(SystemReviewCoverage).max(L.coverage),
  /** Every finding the review reported by severity, those past the findings cap included. */
  severityCounts: SeverityCounts,
  /** The findings, worst first, at most SYSTEM_REVIEW_LIMITS.findings. */
  findings: z.array(SystemReviewFinding).max(L.findings),
  findingsTotal: z.number().int().min(0),
  /**
   * A weekly review's default branch head when its task started (AI-1508): the next week is skipped
   * while the branch is still there. Null when it couldn't be read or the project has several
   * repos; absent on runs with no task, from other sources, or recorded before AI-1508.
   */
  reviewedCommit: ReviewedCommit.nullable().optional(),
  /**
   * The source's own version (a milestone review's `updatedAt`, a merge's time): the store never
   * replaces a run with one from an older version, so racing re-records can't undo a decision.
   */
  sourceVersion: Timestamp,
  recordedAt: Timestamp,
});
export type SystemReviewRun = z.infer<typeof SystemReviewRun>;

/**
 * The block CI writes at the end of a weekly system security review's coverage report
 * (`scripts/security-review-coverage.mjs`, version 1), read when its PR merges. Repo text, so
 * untrusted: capped.
 */
export const SecurityReviewRecord = z.object({
  version: z.literal(1),
  coverage: z.array(SystemReviewCoverage).max(L.coverage),
  openRisks: z
    .array(
      z.object({
        id: z.string().regex(/^[A-Za-z0-9._-]{1,60}$/),
        severity: ReviewFindingSeverity,
        title: z.string().trim().min(1).max(1000),
      }),
    )
    .max(L.findings),
  openRisksTotal: z.number().int().min(0),
  /** Every open risk by severity, those past the list's cap included. */
  openRisksBySeverity: SeverityCounts,
});
export type SecurityReviewRecord = z.infer<typeof SecurityReviewRecord>;

const SEVERITY_ORDER = ReviewFindingSeverity.options.slice().reverse();

/** Worst first: critical, high, medium, low; stable within a severity. */
export function worstFirst<T extends { severity: ReviewFindingSeverity }>(xs: readonly T[]): T[] {
  return xs
    .map((x, i) => ({ x, i }))
    .sort(
      (a, b) =>
        SEVERITY_ORDER.indexOf(a.x.severity) - SEVERITY_ORDER.indexOf(b.x.severity) || a.i - b.i,
    )
    .map(({ x }) => x);
}

export function severityCounts(xs: readonly { severity: ReviewFindingSeverity }[]): SeverityCounts {
  const out: SeverityCounts = { critical: 0, high: 0, medium: 0, low: 0 };
  for (const x of xs) out[x.severity] += 1;
  return out;
}

/** The verdict from what a review found: any critical fails; any high or medium is a concern. */
export function verdictFor(counts: SeverityCounts): SystemReviewVerdict {
  if (counts.critical > 0) return "fail";
  return counts.high > 0 || counts.medium > 0 ? "concerns" : "pass";
}

const safe = (s: string) => s.replace(/[^A-Za-z0-9._-]+/g, "-");

/** A run's id from its source: the same source and type always give the same id. */
export function systemReviewRunId(source: SystemReviewSource, type: SystemReviewType): string {
  const id =
    source.kind === "milestone_review"
      ? `milestone-${safe(source.milestoneId)}-${safe(source.reviewRunId)}-${type}`
      : source.kind === "security_review_pr"
        ? `security-${safe(source.repo)}-${source.number}`
        : `weekly-${type}-${source.week}`;
  return id.slice(0, L.id);
}

// ── Weekly system reviews (AI-588, ADR-0221) ────────────────────────────────────────────────

/** The review types that run weekly, each as its own read-only agent step. */
export const WEEKLY_REVIEW_TYPES = ["architecture", "design", "product", "audit"] as const;
export const WeeklyReviewType = z.enum(WEEKLY_REVIEW_TYPES);
export type WeeklyReviewType = z.infer<typeof WeeklyReviewType>;

/** Each weekly type's run step: its procedure is `platform/procedures/<step>.md`. */
export const WEEKLY_REVIEW_STEPS = {
  architecture: "architecture-review",
  design: "design-review",
  product: "product-review",
  audit: "merged-pr-audit",
} as const satisfies Record<WeeklyReviewType, RunStep>;

/**
 * The weekly types that run: each ships with its procedure and schema in `platform/procedures/`
 * (`<step>.md`, `<step>.schema.json`). Design joined with AI-589, product with AI-590, the
 * merged-PR audit with AI-1068.
 */
export const LIVE_WEEKLY_REVIEW_TYPES: readonly WeeklyReviewType[] = [
  "architecture",
  "design",
  "product",
  "audit",
];

/** The weekly type a run step reviews, or null for any other step. */
export function weeklyReviewTypeOf(step: RunStep): WeeklyReviewType | null {
  return WEEKLY_REVIEW_TYPES.find((t) => WEEKLY_REVIEW_STEPS[t] === step) ?? null;
}

/**
 * The project's weekly review switches (AI-588): each type on by default, for this project and
 * every managed one; Andy turns one off per project. A type only runs once its procedure ships.
 */
export const WeeklyReviewSwitches = z.strictObject({
  architecture: z.boolean(),
  design: z.boolean(),
  product: z.boolean(),
  audit: z.boolean(),
});
export type WeeklyReviewSwitches = z.infer<typeof WeeklyReviewSwitches>;

export const DEFAULT_PROJECT_SYSTEM_REVIEWS: WeeklyReviewSwitches = {
  architecture: true,
  design: true,
  product: true,
  audit: true,
};

/** Spread into `Project`: stored before AI-588 reads as every type on. */
export const projectSystemReviewFields = {
  systemReviews: z
    .preprocess(
      (v) =>
        v && typeof v === "object" && !Array.isArray(v)
          ? { ...DEFAULT_PROJECT_SYSTEM_REVIEWS, ...v }
          : v,
      WeeklyReviewSwitches,
    )
    .default({ ...DEFAULT_PROJECT_SYSTEM_REVIEWS }),
};

/** Spread into `ProjectPatch`: the whole object, so a write never resets the other types. */
export const projectSystemReviewPatch = {
  systemReviews: WeeklyReviewSwitches.optional(),
};

/** Findings one weekly result may carry (each schema file says the same). */
export const WEEKLY_REVIEW_FINDINGS_MAX = 20;

/** Layers one architecture review may propose, and globs per list (AI-828). */
export const ESLINT_LAYERS_MAX = 10;
export const ESLINT_LAYER_GLOBS_MAX = 20;

/**
 * A file glob or import pattern for the strict preset's `layers` option: path characters, `*`,
 * `{a,b}` and `@` only, so nothing written into `eslint.config.js` can be code.
 */
const LayerGlob = z
  .string()
  .regex(/^[A-Za-z0-9@._\-/*{},]+$/)
  .max(200);

/**
 * One layer the architecture review proposes for an ESLint config with no layers (AI-828): the
 * preset's own entry shape. The control plane writes only these fields into the config.
 */
export const ProposedEslintLayer = z.strictObject({
  files: z.array(LayerGlob).min(1).max(ESLINT_LAYER_GLOBS_MAX),
  ignores: z.array(LayerGlob).max(ESLINT_LAYER_GLOBS_MAX).optional(),
  forbid: z.array(LayerGlob).min(1).max(ESLINT_LAYER_GLOBS_MAX),
  /** One plain line: no double quote, backtick, backslash, angle bracket or control character. */
  message: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .regex(/^[^"`\\<>\p{Cc}]+$/u),
});
export type ProposedEslintLayer = z.infer<typeof ProposedEslintLayer>;

/**
 * A weekly review task's structured output (`platform/procedures/<type>-review.schema.json`),
 * the same shape for every type. Agent text: untrusted, capped. `notApplicable` set means the
 * review doesn't apply (findings then empty): it is stored as a `not_applicable` run.
 */
export const WeeklyReviewOutput = z.object({
  summary: capped(L.summary),
  notApplicable: z.string().trim().min(1).max(L.reason).nullable().optional(),
  findings: z
    .array(
      z.object({
        title: capped(L.title),
        severity: ReviewFindingSeverity,
        evidence: z.string().max(L.evidence),
        /**
         * AI-778: a stale-docs or scope-drift finding names the section it is about and the
         * section's whole corrected markdown; used only when both are given. Stored as a pending change, not
         * on the run. Capped like any section edit.
         */
        section: SectionId.nullable().optional(),
        proposedEdit: z.string().trim().min(1).max(SECTION_EDIT_MAX_CHARS).nullable().optional(),
        /**
         * AI-1298: with `section`, the path under `docs/` of a doc that already covers it (e.g.
         * `docs/architecture/overview.md#components`). The finding then proposes a
         * `docs/sections.json` entry pointing the section there, never a copy of the text:
         * `proposedEdit` is ignored.
         */
        mapTo: SectionPath.nullable().optional(),
        /**
         * AI-1068: the merged-PR audit names the merged ticket a finding is about; its ticket
         * links to it. Other types leave it out.
         */
        auditedTicket: z
          .string()
          .regex(/^[A-Z][A-Z0-9]{0,9}-\d+$/)
          .nullable()
          .optional(),
      }),
    )
    .max(WEEKLY_REVIEW_FINDINGS_MAX),
  /**
   * AI-828: the architecture review's proposed layers for an ESLint config that names none, taken
   * from the architecture doc; null or left out when the config names a layer or none can be
   * derived. The control plane opens them as a PR by the App; other types leave it out.
   */
  proposedLayers: z.array(ProposedEslintLayer).min(1).max(ESLINT_LAYERS_MAX).nullable().optional(),
});
export type WeeklyReviewOutput = z.infer<typeof WeeklyReviewOutput>;

// ── Weekly "state of the system" summary (AI-593, ADR-0230) ─────────────────────────────────

/**
 * Caps on the weekly summary (ADR-0028): model text is untrusted, so every field is bounded, and
 * one write is one capped chat turn (`maxMicroUsd`, `maxOutputTokens`).
 */
export const SYSTEM_REVIEW_SUMMARY_LIMITS = {
  headline: 200,
  overview: 1500,
  line: 400,
  changed: 5,
  risks: 3,
  nextTickets: 3,
  /** "What you can do now" and "How it's built" lines, each (AI-1361). */
  growth: 5,
  /** PR links one growth line carries. */
  growthLinks: 4,
  /** The week's release notes the turn sees, newest merge first (AI-1361). */
  notesIn: 60,
  /** One note's "What changed" / "How it works" characters the turn sees. */
  noteTextIn: 240,
  ticketTitle: 200,
  failure: 500,
  /** Earlier summaries the Reviews page and MCP return with the latest. */
  history: 12,
  /** Open findings the turn sees, worst first, across every type. */
  findingsIn: 30,
  /** One review summary's characters the turn sees. */
  reviewSummaryIn: 1200,
  /** One summary write's spend ceiling, micro-USD ($0.50), below the per-task cap. */
  maxMicroUsd: 500_000,
  /** Short output keeps one turn well inside the pass's 60-second delivery. */
  maxOutputTokens: 3_000,
} as const;

const SL = SYSTEM_REVIEW_SUMMARY_LIMITS;

/** `good`: nothing high or critical open; `watch`: concerns to plan for; `poor`: act this week. */
export const SystemReviewHealth = z.enum(["good", "watch", "poor"]);
export type SystemReviewHealth = z.infer<typeof SystemReviewHealth>;

/** One of the top risks, resolved by the system to a stored finding and its link. */
export const SystemReviewSummaryRisk = z.object({
  type: SystemReviewType,
  runId: SystemReviewRun.shape.id,
  findingId: SystemReviewFinding.shape.id,
  severity: ReviewFindingSeverity,
  title: capped(L.title),
  /** Why it matters now: model text. */
  why: z.string().max(SL.line),
  /** The finding on the project's Reviews page: `/p/<project>/reviews#finding-<type>-<id>`. */
  href: z.string().max(300),
});
export type SystemReviewSummaryRisk = z.infer<typeof SystemReviewSummaryRisk>;

export const SystemReviewSummaryTicket = z.object({
  title: capped(SL.ticketTitle),
  why: z.string().max(SL.line),
});
export type SystemReviewSummaryTicket = z.infer<typeof SystemReviewSummaryTicket>;

/** A PR a growth line names, resolved by the system from the week's release notes. */
export const SystemReviewSummaryLink = z.object({
  prNumber: z.number().int().positive(),
  /** The PR's page: `https://` only, so a poisoned note can't plant another scheme. */
  href: z.url({ protocol: /^https$/ }).max(300),
  ticketKey: z.string().max(30).nullable(),
});
export type SystemReviewSummaryLink = z.infer<typeof SystemReviewSummaryLink>;

/** One "What you can do now" or "How it's built" line (AI-1361): model text, system links. */
export const SystemReviewSummaryGrowth = z.object({
  text: z.string().max(SL.line),
  links: z.array(SystemReviewSummaryLink).max(SL.growthLinks),
});
export type SystemReviewSummaryGrowth = z.infer<typeof SystemReviewSummaryGrowth>;

/**
 * The project's model spend when the summary was written (AI-1361), read by the system from the
 * spend ledger: the summary week so far (Monday 00:00 UTC to the write) and the UTC month so far.
 * Hosting is platform-wide, so it isn't here.
 */
export const SystemReviewSummaryCost = z.object({
  weekMicroUsd: z.number().int().min(0),
  month: z.string().regex(/^\d{4}-\d{2}$/),
  monthMicroUsd: z.number().int().min(0),
});
export type SystemReviewSummaryCost = z.infer<typeof SystemReviewSummaryCost>;

/**
 * One project's weekly summary (AI-593): stored per week, `projects/{p}/systemReviewSummaries/
 * {week}`. `writing` is the claim a pass takes before its chat turn; `failed` says why (tried
 * again on a later pass while attempts last); only `done` ones show.
 */
export const SystemReviewSummary = z.object({
  projectId: Id,
  /** The week's Monday (UTC), `YYYY-MM-DD`: also the document id. */
  week: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  status: z.enum(["writing", "done", "failed"]),
  /** Writes tried this week, the current one included. */
  attempts: z.number().int().min(0),
  startedAt: Timestamp,
  writtenAt: Timestamp.nullable(),
  health: SystemReviewHealth.nullable(),
  headline: z.string().max(SL.headline).nullable(),
  /** Markdown, model text. */
  overview: z.string().max(SL.overview).nullable(),
  /** What changed since last week, one line each. */
  changed: z.array(z.string().max(SL.line)).max(SL.changed),
  risks: z.array(SystemReviewSummaryRisk).max(SL.risks),
  nextTickets: z.array(SystemReviewSummaryTicket).max(SL.nextTickets),
  /** AI-1361: what the product can do now that it couldn't; empty on older summaries. */
  product: z.array(SystemReviewSummaryGrowth).max(SL.growth).default([]),
  /** AI-1361: what changed in how it's built, and why; empty on older summaries. */
  architecture: z.array(SystemReviewSummaryGrowth).max(SL.growth).default([]),
  /**
   * AI-1361: the merges the turn read and the merges seen that week; `complete` false when the
   * week's read hit its cap, so `total` is a floor. Null on older summaries.
   */
  notes: z
    .object({
      read: z.number().int().min(0),
      total: z.number().int().min(0),
      complete: z.boolean(),
    })
    .nullable()
    .default(null),
  /** AI-1361: the project's model spend; null when the ledger couldn't be read or older. */
  cost: SystemReviewSummaryCost.nullable().default(null),
  /** The review runs it read. */
  reviewRunIds: z.array(SystemReviewRun.shape.id).max(10),
  /** The chat turn's run; null before it starts. */
  runId: Id.nullable(),
  failure: z.string().max(SL.failure).nullable(),
  /** When a daily digest that named it was sent; absent or null: not named yet. */
  digestedAt: Timestamp.nullable().optional(),
});
export type SystemReviewSummary = z.infer<typeof SystemReviewSummary>;

const GrowthOutput = z.object({
  text: z.string().trim().min(1).max(SL.line),
  refs: z
    .array(z.string().regex(/^N\d{1,3}$/))
    .max(SL.growthLinks + 2)
    .default([]),
});

/**
 * What the summary turn hands back through its output tool (model output, untrusted). A risk
 * names a finding by the `ref` the turn was given (`F1`…); the system resolves it, so every link
 * is ours, never the model's.
 */
export const SystemReviewSummaryOutput = z.object({
  health: SystemReviewHealth,
  headline: z.string().trim().min(1).max(SL.headline),
  overview: z.string().trim().min(1).max(SL.overview),
  changed: z.array(z.string().trim().min(1).max(SL.line)).max(SL.changed),
  risks: z
    .array(
      z.object({
        ref: z.string().regex(/^F\d{1,3}$/),
        why: z.string().trim().min(1).max(SL.line),
      }),
    )
    // A little slack: unknown or repeated refs are dropped and the first SL.risks kept.
    .max(SL.risks + 2),
  nextTickets: z.array(SystemReviewSummaryTicket).max(SL.nextTickets),
  /** AI-1361: each line names its merges by the `N1`… refs it was given; the system links them. */
  product: z.array(GrowthOutput).max(SL.growth).default([]),
  architecture: z.array(GrowthOutput).max(SL.growth).default([]),
});
export type SystemReviewSummaryOutput = z.infer<typeof SystemReviewSummaryOutput>;

/** The output tool's JSON Schema. */
export function systemReviewSummaryJsonSchema(): Record<string, unknown> {
  const schema: Record<string, unknown> = z.toJSONSchema(SystemReviewSummaryOutput, {
    io: "input",
  });
  delete schema.$schema;
  return schema;
}

/** A finding's anchor on the project's Reviews page. */
export const systemFindingAnchor = (type: SystemReviewType, findingId: string) =>
  `finding-${type}-${findingId}`;

// ── Reviews page (AI-584) ────────────────────────────────────────────────────

/** Where Andy starts a review of a type: an app path (`/p/…`) or an external URL. */
export const SystemReviewStart = z.object({
  label: z.string().min(1).max(100),
  href: z.string().min(1).max(500),
  external: z.boolean(),
});
export type SystemReviewStart = z.infer<typeof SystemReviewStart>;

/** Weeks a review trend covers (AI-592), the current week last. */
export const SYSTEM_REVIEW_TREND_WEEKS = 12;

/**
 * One week of a review type's trend (AI-592). Weeks start Monday (UTC); the current week runs to
 * now. `open` is what the newest run by the week's end left open (decisions made by then taken
 * off); null before the type's first run. `opened`: findings that week's runs reported that the
 * run before didn't (matched by risk id, else by title). `closed`: the week's drop in open
 * findings once `opened` is added (decided, or no longer reported).
 */
export const SystemReviewTrendWeek = z.object({
  week: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  open: SeverityCounts.nullable(),
  opened: z.number().int().min(0),
  closed: z.number().int().min(0),
  /** Runs that landed this week, a skipped week not counted. */
  runs: z.number().int().min(0),
  /** The verdict of the week's newest run; `skipped` when the week was skipped; null: none ran. */
  verdict: SystemReviewVerdict.nullable(),
});
export type SystemReviewTrendWeek = z.infer<typeof SystemReviewTrendWeek>;

/** A review type's trend over the last SYSTEM_REVIEW_TREND_WEEKS weeks, oldest week first. */
export const SystemReviewTrend = z.object({
  weeks: z.array(SystemReviewTrendWeek).max(SYSTEM_REVIEW_TREND_WEEKS),
  /**
   * Mean days since the latest run's open listed findings were first reported (each walked back
   * through earlier runs of the type by risk id or title); null: none open.
   */
  meanOpenAgeDays: z.number().min(0).nullable(),
});
export type SystemReviewTrend = z.infer<typeof SystemReviewTrend>;

/** A type's newest week when it was skipped (AI-1508): no task started, and why. */
export const SystemReviewSkip = z.object({
  /** The skipped week's Monday (UTC), `YYYY-MM-DD`. */
  week: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  reason: SystemReviewRun.shape.summary,
});
export type SystemReviewSkip = z.infer<typeof SystemReviewSkip>;

/** One review type of one project, as the Reviews page row and the MCP read show it. */
export const SystemReviewTypeState = z.object({
  type: SystemReviewType,
  /** The newest run of this type that wasn't skipped; null: never run. */
  latest: SystemReviewRun.nullable(),
  /** Open (undecided) findings of the latest run by severity, unlisted ones included. */
  openCounts: SeverityCounts,
  /** Whole days since the latest run; null: never run. */
  ageDays: z.number().int().min(0).nullable(),
  /** Never run, or nothing recorded for 14 days, a skipped week included (they recur weekly). */
  stale: z.boolean(),
  /** Set while the type's newest week was skipped (AI-1508); null otherwise. */
  skipped: SystemReviewSkip.nullable().default(null),
  /** How a review of this type starts; null when nothing can start one yet (`note` says why). */
  start: SystemReviewStart.nullable(),
  /** A weekly type with its switch on: Run now starts one (AI-591). */
  runNow: z.boolean().default(false),
  /** How this type recurs today, in one line. */
  note: z.string().max(300),
  /** Runs of this type stored, skipped weeks left out (the newest SYSTEM_REVIEW_LIST_MAX of the project's at most). */
  runCount: z.number().int().min(0),
  /** The last 12 weeks (AI-592); null until the type has two runs: trends start after the second. */
  trend: SystemReviewTrend.nullable(),
});
export type SystemReviewTypeState = z.infer<typeof SystemReviewTypeState>;

/** A project's Reviews page: one row per type, in `SystemReviewType` order. */
export const ProjectSystemReviews = z.object({
  projectId: Id,
  projectKey: z.string(),
  projectName: z.string(),
  types: z.array(SystemReviewTypeState),
  /**
   * Weekly summaries (AI-593), newest first, `done` only: the latest and up to
   * SYSTEM_REVIEW_SUMMARY_LIMITS.history earlier ones (across projects, the latest only).
   */
  summaries: z
    .array(SystemReviewSummary)
    .max(SYSTEM_REVIEW_SUMMARY_LIMITS.history + 1)
    .default([]),
  /**
   * Milestone-end reviews stored before AI-770 (ADR-0271), newest first, one run per section:
   * kept readable and decidable; none run any more. Empty on most projects.
   */
  milestoneReviews: z.array(SystemReviewRun).max(30).default([]),
});
export type ProjectSystemReviews = z.infer<typeof ProjectSystemReviews>;

// ── Review alerts in Needs-you (AI-591) ─────────────────────────────────────────────────────

/**
 * Why a review type needs Andy (AI-591): `stale` its last good run is older than twice its weekly
 * interval; `failed` its last weekly task failed after the last stored run, or a security run fell
 * below a coverage floor; `findings` high or critical findings open over 7 days.
 */
export const SystemReviewAlertKind = z.enum(["stale", "failed", "findings"]);
export type SystemReviewAlertKind = z.infer<typeof SystemReviewAlertKind>;

/** One Needs-you row for a project's review type (AI-591). Text is built by the system. */
export const SystemReviewAlert = z.object({
  /** `review:<projectId>:<type>:<kind>`: stable while the cause lasts. */
  id: z.string().min(1).max(300),
  projectId: Id,
  projectKey: z.string(),
  type: SystemReviewType,
  kind: SystemReviewAlertKind,
  headline: z.string().max(300),
  /** Why, in one or two sentences: the failure's own words are quoted, capped. */
  reason: z.string().max(1000),
  nextStep: z.string().max(300),
  /** The matching row on the project's Reviews page: `/p/<project>/reviews#review-<type>`. */
  href: z.string().max(300),
  /** A weekly type the control plane can start now (POST …/system-reviews/<type>/run). */
  runNow: z.boolean(),
  /** How else a review of this type starts (security: the repo's workflow page); null: none. */
  start: SystemReviewStart.nullable(),
  /** The failed task, for its log; null for other kinds. */
  failedRunId: Id.nullable(),
  /** When the cause began: the last good run, the failure, or the oldest open finding's run. */
  since: Timestamp.nullable(),
});
export type SystemReviewAlert = z.infer<typeof SystemReviewAlert>;

/** What a Run now press did (AI-591): started a task, or recorded a not-applicable week. */
export const SystemReviewRunNowResult = z.object({
  outcome: z.enum(["started", "not_applicable"]),
  /** The started task; null when nothing started. */
  runId: Id.nullable(),
  message: z.string().max(1000),
});
export type SystemReviewRunNowResult = z.infer<typeof SystemReviewRunNowResult>;
