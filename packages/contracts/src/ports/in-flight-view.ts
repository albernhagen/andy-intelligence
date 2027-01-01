import { z } from "zod";
import { InFlightRun, RUN_TOUCHES_MAX } from "../entities/in-flight";
import { RunStep } from "../entities/common";
import { TicketKey } from "../entities/ticket";
import { PrWait } from "./pr-waits";

// ── In flight view (read model) ──────────────────────────────────────────────
// AI-902: everything moving in a project that isn't waiting on Andy, on one page (Board → In
// flight) and MCP `list_in_flight`: agent tasks queued or running, each in-review PR with its
// state, and the Ready tickets in the order auto-build takes them with why each waits.

/** An agent task queued or working on a PR: a fix or an update from main. */
export const InFlightPrTask = z.object({
  runId: z.string(),
  step: RunStep,
  status: z.enum(["queued", "running"]),
});
export type InFlightPrTask = z.infer<typeof InFlightPrTask>;

/**
 * Ready tickets one view lists as next up (ADR-0028); `queueTruncated` says when more exist.
 * @public Used by @andy/domain through `exports.gen.ts`, which knip doesn't follow.
 */
export const NEXT_UP_MAX = 10;

export const NextUpItem = z.object({
  ticketKey: TicketKey,
  title: z.string(),
  /**
   * `starts_now`: the dispatcher would start it on its next pass; `next`: in line, waiting for
   * what `idle` names; `skipped`: passed over, `reason` says why.
   */
  status: z.enum(["starts_now", "next", "skipped"]),
  /**
   * AI-1151: marked Urgent, so it is taken before every other Ready ticket; `reason` (or `idle`
   * for a cap or quota) says what it waits on. Absent when not urgent.
   */
  urgent: z.literal(true).optional(),
  /** Why it is skipped, or a note on how it starts (a plan run first); null otherwise. */
  reason: z.string().nullable(),
});
export type NextUpItem = z.infer<typeof NextUpItem>;

/** One in-review PR: what it waits on (AI-549) and the agent task working on it, if any. */
export const InFlightPr = PrWait.extend({
  /** Untrusted text: the ticket's title. */
  ticketTitle: z.string(),
  /** A fix or update from main in flight on the PR's ticket; null: none. */
  task: InFlightPrTask.nullable(),
  /** One line for the row: the task's words while one works on it, else the wait's `text`. */
  line: z.string().max(300),
});
export type InFlightPr = z.infer<typeof InFlightPr>;

/**
 * A file lease the project holds (AI-847, ADR-0307): a ticket's build took it on its touches and
 * keeps it until the ticket's PR merges or closes. AI-1002: shown so Andy sees what holds paths.
 */
export const InFlightLease = z.object({
  ticketKey: z.string().min(1).max(40),
  /** Untrusted text: the ticket's title; empty when the ticket isn't in the project's list. */
  ticketTitle: z.string(),
  /** Untrusted agent text: the build's touches at start. Empty: none named. */
  paths: z.array(z.string().max(300)).max(RUN_TOUCHES_MAX),
  takenAt: z.string(),
  /**
   * Whether it can hold back a Ready ticket: only a lease on known paths does (ADR-0335). Empty
   * or prose paths block nothing.
   */
  blocks: z.boolean(),
});
export type InFlightLease = z.infer<typeof InFlightLease>;

/**
 * AI-1084: what fills the open-PR cap when auto-build idles on it. ADR-0461: the cap counts the
 * agent PRs in Ready for review that wait on Andy (`your_merge`) or that the merge gate hasn't
 * judged yet, plus every agent task running.
 */
export const PrCapBreakdown = z.object({
  /** Open agent PRs the cap counts: `yourMerge` plus `notJudged` (ADR-0461). */
  prs: z.number().int().min(0),
  /** PRs waiting only for Andy's merge. */
  yourMerge: z.number().int().min(0),
  /** PRs the merge gate hasn't judged yet; they count until it does. */
  notJudged: z.number().int().min(0),
  /** Agent tasks running or queued in the project. */
  tasks: z.number().int().min(0),
});
export type PrCapBreakdown = z.infer<typeof PrCapBreakdown>;

export const InFlightView = z.object({
  /** Agent tasks queued or running, oldest first (`RunService.inFlight`). */
  tasks: z.array(InFlightRun),
  /** Each Ready-for-review ticket's open PR, in board order. */
  prs: z.array(InFlightPr),
  /** More session PRs than one read judges: some say `not_judged`. */
  prsTruncated: z.boolean(),
  /** Ready tickets in the order auto-build takes them (`nextUp`), epics left out. */
  queue: z.array(NextUpItem),
  /** More Ready tickets than the queue lists. */
  queueTruncated: z.boolean(),
  /** One line on why nothing (more) starts now; null when it couldn't be read. */
  idle: z.string().nullable(),
  /** AI-1084: the open-PR cap's parts when `idle` is that cap; null otherwise. */
  idleCap: PrCapBreakdown.nullable().default(null),
  /** The project's live file leases, oldest first (AI-1002); empty when none are kept. */
  leases: z.array(InFlightLease).default([]),
});
export type InFlightView = z.infer<typeof InFlightView>;
