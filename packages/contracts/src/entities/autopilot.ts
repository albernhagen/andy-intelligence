import { z } from "zod";
import { Id, Timestamp } from "./common";

/**
 * Autopilot (AI-716, ADR-0247): with a project's `autopilot` switch on, the platform takes the
 * recommended action itself on Needs-you items where Andy's only job would be to press the main
 * button. Every action it takes is logged here, per project, with an Undo. Items it leaves for
 * Andy say why (`AutopilotAskReason`).
 */

/** Actions one project's log keeps; the oldest drop first (ADR-0028). */
export const AUTOPILOT_LOG_MAX = 100;

/** What Autopilot did. Later slices of AI-716 add kinds (restart, move, answer, approve). */
export const AutopilotActionKind = z.enum(["accept_config_change", "reject_config_change"]);
export type AutopilotActionKind = z.infer<typeof AutopilotActionKind>;

/** The Needs-you item an action settled. */
export const AutopilotSubject = z.strictObject({
  type: z.enum(["config_change"]),
  id: Id,
  /** One line naming the item, as the inbox row shows it. */
  title: z.string().min(1).max(200),
});
export type AutopilotSubject = z.infer<typeof AutopilotSubject>;

export const AutopilotAction = z.strictObject({
  id: z.string().regex(/^[A-Za-z0-9-]{1,64}$/),
  projectId: Id,
  kind: AutopilotActionKind,
  subject: AutopilotSubject,
  /** Why it took this action: the recommendation it followed. */
  reason: z.string().min(1).max(500),
  at: Timestamp,
  /** The PR the action opened (an accepted config change's rules PR); null when none. */
  pullRequest: z.object({ number: z.number().int().positive(), url: z.url() }).nullable(),
  undoneAt: Timestamp.nullable(),
  undoneBy: z.string().max(200).nullable(),
});
export type AutopilotAction = z.infer<typeof AutopilotAction>;

export const AutopilotLogState = z.object({
  /** Oldest first. */
  actions: z.array(AutopilotAction).max(AUTOPILOT_LOG_MAX),
});
export type AutopilotLogState = z.infer<typeof AutopilotLogState>;

/**
 * Why Autopilot left an item for Andy. Each has a sentence in the domain's
 * `AUTOPILOT_ASK_TEXT`, shown on the item (AI-721).
 */
export const AutopilotAskReason = z.enum([
  /** The project's switch is off. */
  "off",
  /** Nothing recommends one choice over another. */
  "no_recommendation",
  /** Andy undid Autopilot's earlier choice on this item. */
  "undone",
  /** The project's daily cap of automatic actions is used up. */
  "daily_cap",
  /** Platform feedback, filed on its own under its own daily cap (ADR-0214); past it, Andy's. */
  "platform_feedback",
  /** It spends money beyond what the caps already allow. */
  "spend",
  /** It touches secrets or cloud settings. */
  "secrets_or_cloud",
  /** It merges a kept path, which only Andy merges (ADR-0124). */
  "kept_path",
  /** Accepting would change a file that is not a kept path, so it could land unreviewed. */
  "lands_unreviewed",
  /** It changes what the project is for (a brief, a project plan). */
  "goal_change",
]);
export type AutopilotAskReason = z.infer<typeof AutopilotAskReason>;

/** A project's Autopilot, as Settings and MCP `list_autopilot_actions` show it. */
export const AutopilotView = z.object({
  projectId: Id,
  enabled: z.boolean(),
  /** Newest first. */
  actions: z.array(AutopilotAction),
  /** Actions in the last 24 hours, against `perDay`. */
  lastDay: z.number().int().nonnegative(),
  perDay: z.number().int().positive(),
});
export type AutopilotView = z.infer<typeof AutopilotView>;
