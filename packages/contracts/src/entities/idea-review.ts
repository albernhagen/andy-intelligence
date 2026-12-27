import { z } from "zod";
import { Id, Timestamp } from "./common";

/**
 * Ideas review (AI-1292, ADR-0618): one capped direct model turn reads a project's ideas (Backlog
 * tickets not in Up next) against what the project is doing now (milestones, Up next, Working,
 * recent Done) and recommends, per idea, Up next, keep in Ideas, or drop, with a one-line reason.
 * It only recommends: nothing moves until Andy accepts on Board → Ideas. Autopilot projects get
 * one on their own at most once a day when their ideas changed; anyone can ask for one by hand.
 * One stored review per project, replaced by the next. Model text is untrusted.
 */

export const IDEA_REVIEW_LIMITS = {
  /** Ideas one turn reads; the newest first, the rest left out and counted. */
  ideas: 150,
  /** Tickets per context list (Up next, Working, recently Done). */
  context: 40,
  /** Characters of each idea's description the turn reads. */
  gist: 300,
  /** One recommendation's reason. */
  reason: 200,
  /** The review's summary. */
  summary: 600,
  /** Why a review failed. */
  failure: 300,
  /** One turn's output cap: a short line per idea. */
  maxOutputTokens: 16_000,
  /** One turn's spend cap, micro-USD ($1.50). */
  maxMicroUsd: 1_500_000,
  /** Hours between Autopilot's own reviews of one project. */
  autoEveryHours: 24,
  /** Projects Autopilot reviews in one hourly pass, so the pass ends well inside its request; the rest wait an hour. */
  autoPerPass: 2,
} as const;

const L = IDEA_REVIEW_LIMITS;

/** `up_next`: worth building soon. `keep`: worth keeping, not now. `drop`: obsolete, done or not worth it. */
export const IdeaMove = z.enum(["up_next", "keep", "drop"]);
export type IdeaMove = z.infer<typeof IdeaMove>;

export const IdeaRecommendation = z.object({
  ticketId: Id,
  key: z.string().min(1).max(30),
  move: IdeaMove,
  reason: z.string().trim().max(L.reason),
});
export type IdeaRecommendation = z.infer<typeof IdeaRecommendation>;

/** Who started it: Autopilot's own daily review, or a person's press (web or MCP). */
export const IdeaReviewBy = z.enum(["autopilot", "owner"]);
export type IdeaReviewBy = z.infer<typeof IdeaReviewBy>;

export const IdeaReview = z.object({
  projectId: Id,
  at: Timestamp,
  by: IdeaReviewBy,
  /** `done`: recommendations below. `failed`: none; `failure` says why (chat off, turn failed). */
  status: z.enum(["done", "failed"]),
  failure: z.string().max(L.failure).nullable(),
  summary: z.string().max(L.summary),
  recommendations: z.array(IdeaRecommendation).max(L.ideas),
  /** Ideas the project had when reviewed. */
  ideaCount: z.number().int().min(0),
  /** Ideas past the cap, not reviewed. */
  leftOut: z.number().int().min(0),
  /** The reviewed ideas' ids, hashed: Autopilot skips a review when nothing changed. */
  fingerprint: z.string().max(64),
  /** The chat run, when one ran. */
  runId: z.string().min(1).nullable(),
  /**
   * The last try whose turn failed after this good review, kept so Autopilot waits a day after a
   * failure too and never retries every hour. Absent until such a failure.
   */
  attemptedAt: Timestamp.optional(),
});
export type IdeaReview = z.infer<typeof IdeaReview>;

/** The model's hand-back, checked. Keys it names that aren't ideas are dropped by the service. */
export const IdeaReviewOutput = z.object({
  summary: z.string().trim().max(L.summary),
  recommendations: z
    .array(
      z.object({
        key: z.string().trim().min(1).max(30),
        move: IdeaMove,
        reason: z.string().trim().max(L.reason),
      }),
    )
    .max(L.ideas),
});
export type IdeaReviewOutput = z.infer<typeof IdeaReviewOutput>;

/** `GET …/ideas/review`: the stored review, or null before the first. */
export const IdeaReviewResponse = z.object({ review: IdeaReview.nullable() });
export type IdeaReviewResponse = z.infer<typeof IdeaReviewResponse>;
