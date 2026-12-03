import { z } from "zod";
import { Id, Timestamp } from "./common";
import { MilestoneId } from "./milestone";

/** An `EventActor` (defined in ./index, which imports this file); set only by the domain. */
const Actor = z.string().min(1).max(200);

/**
 * Milestone reviews (AI-483, ADR-0200): when a milestone's last epic reaches Done, a read-only
 * `milestone-review` agent task (`platform/procedures/milestone-review.md`) reviews what it
 * shipped in three passes: architecture, security and product. `milestone-review.schema.json`
 * is the agent's copy of MilestoneReviewOutput; this schema is the check. All text is untrusted
 * agent output, so every field is capped (ADR-0028).
 */

export const MILESTONE_REVIEW_LIMITS = {
  summary: 4000,
  sectionSummary: 2000,
  /** Findings one section may hold. */
  findings: 10,
  title: 200,
  evidence: 2000,
  ticketTitle: 200,
  ticketBody: 2000,
  /** Andy's reason for dismissing a finding. */
  reason: 500,
  error: 2000,
} as const;

/**
 * Starts per milestone, the automatic one included (ADR-0191: an automatic spend needs a cap).
 * A further start is refused with the reason.
 */
export const MILESTONE_REVIEW_STARTS_MAX = 3;

const capped = (max: number) => z.string().trim().min(1).max(max);
const L = MILESTONE_REVIEW_LIMITS;

export const MilestoneReviewSectionKey = z.enum(["architecture", "security", "product"]);
export type MilestoneReviewSectionKey = z.infer<typeof MilestoneReviewSectionKey>;
export const MILESTONE_REVIEW_SECTIONS = MilestoneReviewSectionKey.options;

export const ReviewFindingSeverity = z.enum(["low", "medium", "high", "critical"]);
export type ReviewFindingSeverity = z.infer<typeof ReviewFindingSeverity>;

/** The ticket a finding suggests; Andy turns it into a real one in one click. */
export const SuggestedTicket = z.strictObject({
  title: capped(L.ticketTitle),
  body: capped(L.ticketBody),
});
export type SuggestedTicket = z.infer<typeof SuggestedTicket>;

export const MilestoneReviewFinding = z.strictObject({
  title: capped(L.title),
  severity: ReviewFindingSeverity,
  /** What the reviewer saw: files, ADRs, tickets, the outcome line it misses. */
  evidence: capped(L.evidence),
  suggestedTicket: SuggestedTicket,
  /**
   * The milestone's epic the follow-up belongs under, by key; null or one not in the milestone:
   * its first epic in roadmap order.
   */
  epicKey: z.string().max(20).nullable(),
});
export type MilestoneReviewFinding = z.infer<typeof MilestoneReviewFinding>;

export const MilestoneReviewSection = z.strictObject({
  summary: capped(L.sectionSummary),
  findings: z.array(MilestoneReviewFinding).max(L.findings),
});
export type MilestoneReviewSection = z.infer<typeof MilestoneReviewSection>;

/** The procedure's result: all three sections, or the run fails and nothing is recorded. */
export const MilestoneReviewOutput = z.strictObject({
  summary: capped(L.summary),
  architecture: MilestoneReviewSection,
  security: MilestoneReviewSection,
  product: MilestoneReviewSection,
});
export type MilestoneReviewOutput = z.infer<typeof MilestoneReviewOutput>;

/** A finding's id: its section and 1-based number, e.g. `security-2`. */
export const FindingId = z
  .string()
  .regex(/^(architecture|security|product)-([1-9]|10)$/, "Invalid finding id");
export type FindingId = z.infer<typeof FindingId>;

export const findingId = (section: MilestoneReviewSectionKey, index: number): FindingId =>
  `${section}-${index + 1}`;

/** Andy's decision on one finding; findings without one are open. */
export const FindingDecision = z.object({
  state: z.enum(["ticketed", "dismissed"]),
  /** The ticket it became. */
  ticketId: Id.nullable(),
  ticketKey: z.string().max(20).nullable(),
  /** Why Andy dismissed it. */
  reason: z.string().max(L.reason).nullable(),
  decidedBy: Actor,
  decidedAt: Timestamp,
});
export type FindingDecision = z.infer<typeof FindingDecision>;

/**
 * Where a review is: `running` (its task is in flight), `waiting` (findings for Andy), `failed`
 * (its task or its start failed: start again or mark it done), `done` (Andy marked it done).
 * Every status but `done` holds the next milestone while milestones-in-order is on.
 */
export const MilestoneReviewStatus = z.enum(["running", "waiting", "failed", "done"]);
export type MilestoneReviewStatus = z.infer<typeof MilestoneReviewStatus>;

export const MilestoneReview = z.object({
  projectId: Id,
  /** Also its document id. */
  milestoneId: MilestoneId,
  status: MilestoneReviewStatus,
  /** Tasks started so far, at most MILESTONE_REVIEW_STARTS_MAX; 0 when the automatic one couldn't start. */
  starts: z.number().int().min(0).max(MILESTONE_REVIEW_STARTS_MAX),
  /** The latest task; null when none started. */
  runId: Id.nullable(),
  /** Whether the latest start was the automatic one, when the last epic reached Done. */
  auto: z.boolean(),
  startedBy: Actor,
  startedAt: Timestamp,
  /** Why the latest task or start failed; null otherwise. */
  error: z.string().max(L.error).nullable(),
  /** The latest landed result; a rerun keeps it until its own lands. */
  output: MilestoneReviewOutput.nullable(),
  /** The run whose result `output` is; decisions belong to it. */
  outputRunId: Id.nullable(),
  /** Andy's decisions, by finding id; cleared when a new result lands. */
  decisions: z.record(FindingId, FindingDecision),
  doneBy: Actor.nullable(),
  doneAt: Timestamp.nullable(),
  /** Optimistic concurrency stamp for the store. */
  updatedAt: Timestamp,
});
export type MilestoneReview = z.infer<typeof MilestoneReview>;

/** A finding with its id and decision, as screens and MCP show it. */
export interface ReviewFindingView extends MilestoneReviewFinding {
  id: FindingId;
  section: MilestoneReviewSectionKey;
  decision: FindingDecision | null;
}

/** A ticket claim with no ticket after this long died mid-way (a create takes seconds). */
export const FINDING_CLAIM_STALE_MS = 5 * 60_000;

/**
 * A decision recorded as `ticketed` before its ticket landed, whose call then died: the finding
 * can be decided again (the domain reuses a ticket that already carries the finding's marker).
 */
export function staleFindingClaim(d: FindingDecision, nowMs: number): boolean {
  return (
    d.state === "ticketed" &&
    d.ticketId === null &&
    nowMs - Date.parse(d.decidedAt) > FINDING_CLAIM_STALE_MS
  );
}

/** The line a finding's ticket carries, so a retried decision finds it instead of a duplicate. */
export function findingTicketMarker(runId: string | null, id: FindingId): string {
  return `(milestone review ${runId ?? "-"}, finding ${id})`;
}

/** Every finding of `output` in section order, with its id and decision. */
export function reviewFindings(review: Pick<MilestoneReview, "output" | "decisions">) {
  const out: ReviewFindingView[] = [];
  if (!review.output) return out;
  for (const section of MILESTONE_REVIEW_SECTIONS) {
    review.output[section].findings.forEach((f, i) => {
      const id = findingId(section, i);
      out.push({ ...f, id, section, decision: review.decisions[id] ?? null });
    });
  }
  return out;
}

/** Andy's decision on a finding: a ticket from it, or dismissed with a reason. */
export const FindingDecisionInput = z.discriminatedUnion("decision", [
  z.object({ decision: z.literal("ticket") }),
  z.object({ decision: z.literal("dismiss"), reason: capped(L.reason) }),
]);
export type FindingDecisionInput = z.infer<typeof FindingDecisionInput>;

/** What the milestone page and MCP read: the review (null: none yet) and what Andy may do. */
export const MilestoneReviewView = z.object({
  milestoneId: MilestoneId,
  review: MilestoneReview.nullable(),
  /** Starts left of MILESTONE_REVIEW_STARTS_MAX. */
  startsLeft: z.number().int().min(0),
  /** Why a start is refused now; null when one may start. */
  startRefused: z.string().nullable(),
  /** Whether the review holds the next milestone (milestones in order on, and not done). */
  holdsNext: z.boolean(),
});
export type MilestoneReviewView = z.infer<typeof MilestoneReviewView>;

/** A review waiting for Andy (`waiting` or `failed`), with what Needs-you shows about it. */
export const WaitingMilestoneReview = z.object({
  projectId: Id,
  projectKey: z.string(),
  milestoneId: MilestoneId,
  milestoneName: z.string(),
  status: z.enum(["waiting", "failed"]),
  /** Findings with no decision yet. */
  open: z.number().int().min(0),
  /** Open findings rated high or critical. */
  severe: z.number().int().min(0),
  /** Why it is in Needs-you, and what to do, in one line (AI-473). */
  reason: z.string(),
  startsLeft: z.number().int().min(0),
});
export type WaitingMilestoneReview = z.infer<typeof WaitingMilestoneReview>;

/** Spread into `Run`: a milestone-review task's milestone; null for other steps. */
export const runMilestoneFields = {
  milestoneId: MilestoneId.nullable().default(null),
};
