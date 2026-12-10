import { z } from "zod";
import { MilestoneId } from "./milestone";

/**
 * What every review type's findings share (AI-584): severity, and Andy's decision on one finding
 * (a ticket from it, or dismissed with a reason). The milestone-end review that first defined
 * them (AI-483, ADR-0200) was folded into the weekly reviews (AI-770, ADR-0271); its stored
 * findings stay in the system review record and are decided there like any other.
 */

export const FINDING_DECISION_LIMITS = {
  /** Andy's reason for dismissing a finding. */
  reason: 500,
} as const;

export const ReviewFindingSeverity = z.enum(["low", "medium", "high", "critical"]);
export type ReviewFindingSeverity = z.infer<typeof ReviewFindingSeverity>;

/** Andy's decision on a finding: a ticket from it, or dismissed with a reason. */
export const FindingDecisionInput = z.discriminatedUnion("decision", [
  z.object({ decision: z.literal("ticket") }),
  z.object({
    decision: z.literal("dismiss"),
    reason: z.string().trim().min(1).max(FINDING_DECISION_LIMITS.reason),
  }),
]);
export type FindingDecisionInput = z.infer<typeof FindingDecisionInput>;

/**
 * Spread into `Run`: the milestone of a retired milestone-review task (AI-483); null for every
 * other run. Kept so runs stored before AI-770 still read.
 */
export const runMilestoneFields = {
  milestoneId: MilestoneId.nullable().default(null),
};
