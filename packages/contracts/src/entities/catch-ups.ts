import { z } from "zod";
import { Id, Stage, Timestamp } from "./common";

/**
 * Catch-up tickets (AI-522, ADR-0204): a platform change that existing managed repos must adapt
 * to by hand (a config tweak, a code change, a new convention) declares a catch-up entry in
 * `platform/baseline/catch-up.json`. The control plane opens one ticket per entry in each managed
 * project it applies to, on its own (auto catch-up, a per-project switch, on by default) or by
 * hand. Plain file copies stay with the baseline update PR (ADR-0192, ADR-0202).
 */

/** Records one project's ledger keeps; the oldest drop first (ADR-0028). */
export const CATCH_UPS_MAX = 200;
/** Entries the manifest may hold; the oldest go once every managed project has caught up. */
export const CATCH_UP_ENTRIES_MAX = 50;

const TicketKeyText = z.string().regex(/^[A-Z][A-Z0-9]{0,9}-\d+$/);
/** A repo-relative path: no `..`, no leading `/`, plain characters only. */
const RepoPath = z
  .string()
  .regex(/^(?!\/)(?!.*(^|\/)\.\.(\/|$))[A-Za-z0-9._/-]{1,200}$/, "a plain repo-relative path");

export const CatchUpId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,59}$/, "lowercase-kebab id");

/** A file check: the path exists in a repo's default branch and, if given, contains the text. */
export const CatchUpFileCheck = z.strictObject({
  path: RepoPath,
  contains: z.string().min(1).max(200).optional(),
});
export type CatchUpFileCheck = z.infer<typeof CatchUpFileCheck>;

/** One catch-up, as `platform/baseline/catch-up.json` declares it (a kept path: Andy merges). */
export const CatchUpEntry = z.strictObject({
  id: CatchUpId,
  /** The ticket title is "Manual update: <title>" ("Catch up: <title>" before AI-692). */
  title: z.string().min(1).max(120),
  /** The platform ticket that made the change, e.g. "AI-513". */
  source: TicketKeyText,
  /** What to change and why, for refine and the build agent. */
  body: z.string().min(1).max(4000),
  acceptanceCriteria: z.array(z.string().min(1).max(300)).min(1).max(10),
  /** It applies when any of these is in any of the project's repos; empty: every managed project. */
  appliesIf: z.array(CatchUpFileCheck).max(10).default([]),
  /** Already done when any of these holds in any repo: no ticket (new projects' starters). */
  doneIf: z.array(CatchUpFileCheck).max(10).default([]),
});
export type CatchUpEntry = z.infer<typeof CatchUpEntry>;

export const CatchUpManifest = z
  .object({
    $comment: z.string().optional(),
    entries: z.array(CatchUpEntry).max(CATCH_UP_ENTRIES_MAX),
  })
  .refine((m) => new Set(m.entries.map((e) => e.id)).size === m.entries.length, {
    message: "every manual update id must be unique",
  });
export type CatchUpManifest = z.infer<typeof CatchUpManifest>;

export const CatchUpStarter = z.enum(["auto", "manual"]);
export type CatchUpStarter = z.infer<typeof CatchUpStarter>;

/** One catch-up ticket opened in a project. */
export const CatchUpRecord = z.object({
  entryId: CatchUpId,
  /** Null while the ticket is being created (a reservation): it counts as open for a while. */
  ticketId: Id.nullable(),
  ticketKey: TicketKeyText.nullable(),
  startedBy: CatchUpStarter,
  at: Timestamp,
});
export type CatchUpRecord = z.infer<typeof CatchUpRecord>;

export const CatchUpState = z.object({
  /** Oldest first. */
  records: z.array(CatchUpRecord).max(CATCH_UPS_MAX),
});
export type CatchUpState = z.infer<typeof CatchUpState>;

/**
 * Where one entry stands for a project: `ticketed` (a ticket was opened), `pending` (due, not
 * opened yet: auto off, the daily cap, or a failed start), `done` (a `doneIf` check holds),
 * `not_applicable` (no `appliesIf` match), `unknown` (the repos couldn't be read), `skipped`
 * (the project's baseline configuration skips it, AI-587: no ticket opens; the note has the reason).
 */
export const CatchUpStatus = z.enum([
  "ticketed",
  "pending",
  "done",
  "not_applicable",
  "unknown",
  "skipped",
]);
export type CatchUpStatus = z.infer<typeof CatchUpStatus>;

export const CatchUpView = z.object({
  id: CatchUpId,
  title: z.string(),
  source: z.string(),
  status: CatchUpStatus,
  /** The latest ticket opened for it; null when none. */
  ticketKey: TicketKeyText.nullable(),
  /** That ticket's stage now; null without one or when it can't be read. */
  stage: Stage.nullable(),
  /** Why it is in this status, one line; null when the status says it all. */
  note: z.string().nullable(),
  /** Start manual update may open a ticket by hand: it applies, isn't done and none is open. */
  canStart: z.boolean(),
});
export type CatchUpView = z.infer<typeof CatchUpView>;
