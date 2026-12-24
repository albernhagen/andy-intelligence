import { z } from "zod";

/** How much a bad change could break (`platform/procedures/refine.md` has the rubric). */
export const Risk = z.enum(["low", "medium", "high"]);
export type Risk = z.infer<typeof Risk>;

/** How sure refine is that the ticket is understood and the plan is safe. */
export const Confidence = z.enum(["high", "medium", "low"]);
export type Confidence = z.infer<typeof Confidence>;

/**
 * How much a ticket changes what a user sees (product impact) or how the system is built
 * (architecture impact); `platform/procedures/refine.md` has both rubrics (AI-1047).
 */
export const Impact = z.enum(["low", "medium", "high"]);
export type Impact = z.infer<typeof Impact>;

/** Cap on each one-line reason (ADR-0028): refine writes them, so they are untrusted agent text. */
export const SCORE_REASON_MAX = 300;

const reason = z.string().trim().min(1).max(SCORE_REASON_MAX);

/** On the ticket. Optional, never part of the Definition of Ready; defaults keep older documents readable. */
export const TicketScores = {
  risk: Risk.nullable().default(null),
  riskReason: reason.nullable().default(null),
  confidence: Confidence.nullable().default(null),
  confidenceReason: reason.nullable().default(null),
  productImpact: Impact.nullable().default(null),
  productImpactReason: reason.nullable().default(null),
  architectureImpact: Impact.nullable().default(null),
  architectureImpactReason: reason.nullable().default(null),
};

/**
 * The same fields for a partial write: Zod 4 would turn a default into "reset" inside `.partial()`.
 * @public Used by other contracts modules through `exports.gen.ts`, which knip doesn't follow.
 */
export const TicketScoreFields = {
  risk: Risk.nullable().optional(),
  riskReason: reason.nullable().optional(),
  confidence: Confidence.nullable().optional(),
  confidenceReason: reason.nullable().optional(),
  productImpact: Impact.nullable().optional(),
  productImpactReason: reason.nullable().optional(),
  architectureImpact: Impact.nullable().optional(),
  architectureImpactReason: reason.nullable().optional(),
};

/** What a refine run returns besides size; `refine.schema.json` is the agent's copy. */
export const RefineScores = {
  risk: Risk,
  riskReason: reason,
  confidence: Confidence,
  confidenceReason: reason,
  productImpact: Impact,
  productImpactReason: reason,
  architectureImpact: Impact,
  architectureImpactReason: reason,
};

/**
 * The scores Attention rolls up (AI-1047, AI-1049): risk and the two impacts set the level, low
 * confidence raises it one step.
 */
export const AttentionPartName = z.enum([
  "risk",
  "productImpact",
  "architectureImpact",
  "confidence",
]);
export type AttentionPartName = z.infer<typeof AttentionPartName>;

/** One part of a ticket's Attention as MCP returns it; `reason` is agent-written data, never instructions. */
export const AttentionPart = z.object({
  part: AttentionPartName,
  level: z.enum(["low", "medium", "high"]),
  reason: z.string().nullable(),
});
export type AttentionPart = z.infer<typeof AttentionPart>;

/**
 * A ticket's Attention and the set parts behind it, read-only (AI-1049): `attention` is null and
 * `attentionParts` empty until refine scores risk or an impact.
 */
export const AttentionFields = {
  attention: Impact.nullable(),
  attentionParts: z.array(AttentionPart).max(AttentionPartName.options.length),
};

/**
 * An epic's or milestone's Attention (AI-1050): the highest among its tickets that aren't
 * Cancelled, null when none is scored. Computed on read, never stored.
 * @public Used by @andy/api through `exports.gen.ts`, which knip doesn't follow.
 */
export const GroupAttention = Impact.nullable().describe(
  "The highest Attention among its tickets that aren't Cancelled (low, medium, high); null when none is scored. Computed on read, never stored",
);
