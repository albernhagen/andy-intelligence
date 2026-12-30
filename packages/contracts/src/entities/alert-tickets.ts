import { z } from "zod";
import { Id, Timestamp } from "./common";

/**
 * Alert tickets (AI-1347, ADR-0657): a managed project's production alert, delivered by a
 * push subscription with a signed identity token, opens one bug ticket in the project's Up next. The
 * token's service account must be the project's alert identity; the incident is untrusted text.
 */

/**
 * A cloud service account email (`name@project.iam.gserviceaccount.com`): the only kind of
 * caller a push subscription presents, so a person's address can never be an alert identity.
 */
export const AlertIdentity = z
  .string()
  .max(254)
  .regex(
    /^[a-z][a-z0-9-]{4,28}[a-z0-9]@[a-z][a-z0-9-]{4,28}[a-z0-9]\.iam\.gserviceaccount\.com$/,
    "a service account email (name@project.iam.gserviceaccount.com)",
  );
export type AlertIdentity = z.infer<typeof AlertIdentity>;

/**
 * The stored alert identity (AI-1375): a service account email (set by the owner), `"off"` (the
 * owner turned alert tickets off; nothing fills it in again), or null (never set: the default
 * `ai-alerts-push@<prod GCP project>.iam.gserviceaccount.com` is used while the project has a prod
 * GCP project ID). `alertIdentityInUse` in `@andy/domain` reads it.
 */
export const AlertIdentitySetting = z.union([AlertIdentity, z.literal("off")]);
export type AlertIdentitySetting = z.infer<typeof AlertIdentitySetting>;

/** Spread into `Project`: null (default) uses the default identity; `"off"` refuses every push. */
export const projectAlertFields = {
  alertIdentity: AlertIdentitySetting.nullable().default(null),
};

/** Spread into `ProjectPatch`: an email sets it, `"off"` turns it off, null goes back to the default. */
export const projectAlertPatch = {
  alertIdentity: AlertIdentitySetting.nullable().optional(),
};

/** Push bodies are one small incident; anything larger is refused before it is read. */
export const ALERT_PUSH_MAX_BYTES = 32 * 1024;

/** The push envelope; unknown fields are dropped. `data` is the incident, base64-encoded JSON. */
export const AlertPush = z.object({
  message: z.object({
    data: z
      .string()
      .min(1)
      .max(ALERT_PUSH_MAX_BYTES)
      .regex(/^[A-Za-z0-9+/_-]+={0,2}$/, "base64"),
    messageId: z.string().max(200).optional(),
  }),
  subscription: z.string().max(500).optional(),
});
export type AlertPush = z.infer<typeof AlertPush>;

const Text = (max: number) => z.string().max(max);

/** The incident fields a ticket uses (the monitoring notification's JSON); others are dropped. */
export const AlertIncident = z.object({
  incident: z.object({
    incident_id: Text(200).optional(),
    policy_name: Text(1000).min(1),
    condition_name: Text(1000).optional(),
    state: z.preprocess(
      (s) => (typeof s === "string" ? s.toLowerCase() : s),
      z.enum(["open", "closed"]),
    ),
    /** Unix seconds. */
    started_at: z.number().int().nonnegative().nullable().optional(),
    ended_at: z.number().int().nonnegative().nullable().optional(),
    url: Text(2000).optional(),
    resource: z
      .object({
        type: Text(200).optional(),
        labels: z.record(Text(200), Text(1000)).optional(),
      })
      .nullable()
      .optional(),
    /**
     * The alert policy's documentation as the notification renders it (AI-1349): the only log
     * source, so the control plane needs no log read grant. A policy puts log lines here, below a
     * `Log lines:` line, with its label extractors (`${log.extracted_label.KEY}`). A malformed value
     * is dropped, never a reason to refuse the incident. The push body cap already bounds its size.
     */
    documentation: z
      .object({
        content: z.string().max(ALERT_PUSH_MAX_BYTES).optional(),
        mime_type: Text(100).optional(),
      })
      .nullable()
      .optional()
      .catch(null),
  }),
});
export type AlertIncident = z.infer<typeof AlertIncident>;

/** Records one project's ledger keeps; the oldest drop first (ADR-0028). */
export const ALERT_TICKETS_MAX = 200;

/** One ticket opened from an alert policy. */
export const AlertTicketRecord = z.object({
  /** The policy's cleaned name: one open ticket per project and policy. */
  policy: z.string().min(1).max(200),
  /** Null while the ticket is being created (a reservation): it counts as open for a while. */
  ticketId: Id.nullable(),
  ticketKey: z.string().max(30).nullable(),
  at: Timestamp,
});
export type AlertTicketRecord = z.infer<typeof AlertTicketRecord>;

export const AlertTicketState = z.object({
  /** Oldest first. */
  records: z.array(AlertTicketRecord).max(ALERT_TICKETS_MAX),
});
export type AlertTicketState = z.infer<typeof AlertTicketState>;
