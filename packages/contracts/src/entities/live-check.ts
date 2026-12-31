import { z } from "zod";
import { ResultBlockers } from "./blockers";

/**
 * A live check (AI-1468, ADR-0733): a ticket that asks what really happened after a deploy (did a
 * commit reach the PR, what did a log say). It runs as its own read-only agent task (`live-check`)
 * on evidence the control plane read for it, and never opens a PR.
 */
export const LIVE_CHECK_LIMITS = {
  /** Things one ticket may ask to have read. */
  reads: 10,
  /** Evidence items in the prompt; a ticket read also brings its PR and latest agent tasks. */
  items: 30,
  /** Characters of one item, and of all items together. */
  itemChars: 8_000,
  evidenceChars: 60_000,
  /** Criteria one task judges, and each one's length in the prompt. */
  criteria: 20,
  criterion: 1_000,
  quote: 500,
  missing: 300,
  summary: 4_000,
} as const;
const L = LIVE_CHECK_LIMITS;

export const LiveCheckReadKind = z.enum(["ticket", "pull_request", "workflow_run", "agent_task"]);
export type LiveCheckReadKind = z.infer<typeof LiveCheckReadKind>;

/**
 * One thing to read, by the key of its project. `id`: a ticket's key, a PR's number, a workflow
 * run's id or an agent task's id. Agent text: one that names nothing is reported as not read.
 */
export const LiveCheckRead = z.strictObject({
  kind: LiveCheckReadKind,
  project: z.string().regex(/^[A-Z][A-Z0-9]{0,9}$/),
  id: z.string().regex(/^[A-Za-z0-9-]{1,64}$/),
});
export type LiveCheckRead = z.infer<typeof LiveCheckRead>;

/** `Ticket.liveCheck`: marks the ticket as a live check and lists what to read. */
export const LiveCheck = z.strictObject({ reads: z.array(LiveCheckRead).min(1).max(L.reads) });
export type LiveCheck = z.infer<typeof LiveCheck>;

/** One piece of evidence as the prompt carries it. `text` is untrusted. */
export const LiveCheckItem = z.object({
  /** "E1", "E2", …: what a verdict cites. */
  id: z.string().regex(/^E\d{1,3}$/),
  /** What it is, e.g. "AI PR #12". */
  source: z.string().min(1).max(300),
  /** Its page: a code host URL, or a path of this app. */
  link: z.string().max(500).nullable(),
  text: z.string().max(L.itemChars),
  /** What an agent said of its own work: it never settles a criterion. */
  claim: z.literal(true).optional(),
});
export type LiveCheckItem = z.infer<typeof LiveCheckItem>;

/** What a task judges, as its prompt carries it: the control plane reads it back to check quotes. */
export const LiveCheckData = z.object({
  criteria: z.array(z.object({ n: z.number(), text: z.string() })),
  evidence: z.array(LiveCheckItem),
});
export type LiveCheckData = z.infer<typeof LiveCheckData>;

/** `unclear`: the evidence doesn't settle it. */
export const LiveCheckResult = z.enum(["proved", "wrong", "unclear"]);
export type LiveCheckResult = z.infer<typeof LiveCheckResult>;

/**
 * What a live check task returns, one entry per criterion. Untrusted agent text:
 * `platform/procedures/live-check.schema.json` is the agent's copy; this is the check, and
 * @andy/domain checks each quote against the evidence it cites.
 */
export const LiveCheckOutput = z.object({
  summary: z.string().trim().min(1).max(L.summary),
  criteria: z
    .array(
      z.object({
        /** The criterion's number in the prompt, from 1. */
        n: z.number().int().min(1).max(L.criteria),
        result: LiveCheckResult,
        /** The evidence item the quote is from; null when `unclear`. */
        source: z.string().max(10).nullable(),
        /** The line that settles it, copied from that item; null when `unclear`. */
        quote: z.string().max(L.quote).nullable(),
        /** `unclear`: what evidence is missing. */
        missing: z.string().max(L.missing).nullable(),
      }),
    )
    .max(L.criteria),
  blockers: ResultBlockers,
});
export type LiveCheckOutput = z.infer<typeof LiveCheckOutput>;
