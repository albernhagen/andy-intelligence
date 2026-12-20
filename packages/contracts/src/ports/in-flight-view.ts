import { z } from "zod";
import { InFlightRun, RUN_TOUCHES_MAX } from "../entities/in-flight";
import { RunStep } from "../entities/common";
import { DigestNextUpItem } from "./digest";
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

export const InFlightView = z.object({
  /** Agent tasks queued or running, oldest first (`RunService.inFlight`). */
  tasks: z.array(InFlightRun),
  /** Each Ready-for-review ticket's open PR, in board order. */
  prs: z.array(InFlightPr),
  /** More session PRs than one read judges: some say `not_judged`. */
  prsTruncated: z.boolean(),
  /** Ready tickets in the order auto-build takes them (`nextUp`), epics left out. */
  queue: z.array(DigestNextUpItem),
  /** More Ready tickets than the queue lists. */
  queueTruncated: z.boolean(),
  /** One line on why nothing (more) starts now; null when it couldn't be read. */
  idle: z.string().nullable(),
  /** The project's live file leases, oldest first (AI-1002); empty when none are kept. */
  leases: z.array(InFlightLease).default([]),
});
export type InFlightView = z.infer<typeof InFlightView>;
