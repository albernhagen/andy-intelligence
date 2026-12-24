import { z } from "zod";
import { Id, Timestamp } from "./common";

/** Email notifications for the Needs-you inbox (AI-77, ADR-0060). */

/** Spread into `Project`: email for this project's Needs-you items; on by default once configured. */
export const projectNotifyFields = {
  emailNotifications: z.boolean().default(true),
};

/**
 * Spread into `ProjectPatch`: no default, so a patch of another switch can't reset it.
 * @public Used by other contracts modules through `exports.gen.ts`, which knip doesn't follow.
 */
export const projectNotifyPatch = {
  emailNotifications: z.boolean().optional(),
};

/** Items one batch email holds by name; later ones in the same window are only counted. */
export const NOTIFY_PENDING_MAX = 20;

/** One Needs-you item waiting in the batching window. `title` and `line` are untrusted text. */
export const PendingNotice = z.object({
  projectId: Id,
  ticketId: Id,
  /** A ticket key, or `<PROJECT>-plan` for a project plan waiting for Andy (AI-108). */
  key: z.string().regex(/^[A-Z][A-Z0-9]{0,9}-(\d+|plan)$/),
  title: z.string().max(300),
  /** The question line, or why the ticket waits. */
  line: z.string().max(300),
  link: z.url(),
});
export type PendingNotice = z.infer<typeof PendingNotice>;

/** AI-558: the daily digest's hour of day, local to `DIGEST_TIME_ZONE`, when unset. */
export const DIGEST_DEFAULT_HOUR = 7;
/**
 * AI-558: the digest's clock: Andy's zone, as the daily summary's day (ADR-0137).
 * @public Used by @andy/api, @andy/domain through `exports.gen.ts`, which knip doesn't follow.
 */
export const DIGEST_TIME_ZONE = "America/Denver";
/**
 * AI-558: failed sends a day before the digest gives up until tomorrow (ADR-0191 cap).
 * @public Used by @andy/domain through `exports.gen.ts`, which knip doesn't follow.
 */
export const DIGEST_MAX_FAILURES = 4;

/**
 * AI-558 (ADR-0211): the once-a-day Needs-you digest email. On by default; `lastDay` is the
 * local date (`DIGEST_TIME_ZONE`) whose digest ran, so a second trigger that day sends nothing.
 */
export const DigestSettings = z.object({
  enabled: z.boolean().default(true),
  /** Hour of day, 0–23, in `DIGEST_TIME_ZONE`. */
  hour: z.number().int().min(0).max(23).default(DIGEST_DEFAULT_HOUR),
  /** The local day whose digest ran (sent, or nothing pending); null before the first. */
  lastDay: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .nullable()
    .default(null),
  /** What that run did: sent, or skipped because nothing was pending. */
  lastOutcome: z.enum(["sent", "nothing", "failed"]).nullable().default(null),
  /** When the last run claimed the day; also its claim token (only it records the outcome). */
  lastRunAt: Timestamp.nullable().default(null),
  /** Failed sends on `lastDay`; the queue retries until the cap (`DIGEST_MAX_FAILURES`). */
  failures: z.number().int().min(0).default(0),
});
export type DigestSettings = z.infer<typeof DigestSettings>;

/** The digest settings a request may change; at least one field. */
export const DigestSettingsPatch = z
  .object({
    enabled: z.boolean().optional(),
    hour: z.number().int().min(0).max(23).optional(),
  })
  .refine((p) => p.enabled !== undefined || p.hour !== undefined, {
    message: "give enabled or hour",
  });
export type DigestSettingsPatch = z.infer<typeof DigestSettingsPatch>;

/** AI-901: halting blockers a sweep has already emailed, most a record keeps. */
export const CRITICAL_OPEN_MAX = 50;

/**
 * AI-901 (ADR-0299): the at-once email for blockers that stop all work. `open` holds the ids
 * already emailed and still open: a blocker is emailed once, and again only after it was settled
 * and came back. `day` / `sent` are the UTC day's count under its own cap.
 */
export const CriticalEmailState = z.object({
  open: z.array(z.string().min(1).max(500)).max(CRITICAL_OPEN_MAX),
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  sent: z.number().int().min(0),
});
export type CriticalEmailState = z.infer<typeof CriticalEmailState>;

/**
 * The email ledger: the day's count and the open batching window. Stored, so the cap survives
 * restarts and scale-to-zero. `day` is the UTC date the count belongs to.
 */
export const EmailNotifyState = z.object({
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  /** Emails sent that day, the "more waiting" one excluded. */
  sent: z.number().int().min(0),
  /** The day's one "more waiting" email went out; nothing more until the next day. */
  overflowSent: z.boolean(),
  pending: z.array(PendingNotice).max(NOTIFY_PENDING_MAX),
  /** Items that arrived while `pending` was full: counted, not named. */
  pendingExtra: z.number().int().min(0),
  /** When the open window's batch is due; null: no window open. */
  windowEndsAt: Timestamp.nullable(),
  /** AI-558: the daily digest; absent (older records): the defaults, on at 7 AM. */
  digest: DigestSettings.optional(),
  /** AI-901: the at-once email for halting blockers; absent (older records): none sent yet. */
  critical: CriticalEmailState.optional(),
});
export type EmailNotifyState = z.infer<typeof EmailNotifyState>;
