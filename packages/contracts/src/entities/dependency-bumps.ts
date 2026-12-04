import { z } from "zod";
import { Id, Stage, Timestamp } from "./common";

/**
 * Security bumps started from Needs-you's alert groups (AI-518): one bump ticket per repo and
 * package, started on its own (auto-bump, a per-project switch, on by default) or by hand. The
 * ledger keeps one record per project so dedupe and the daily cap hold across instances.
 */

/** Records one project's ledger keeps; the oldest drop first (ADR-0028). */
export const DEPENDENCY_BUMPS_MAX = 100;

const TicketKeyText = z.string().regex(/^[A-Z][A-Z0-9]{0,9}-\d+$/);

export const DependencyBumpStarter = z.enum(["auto", "manual"]);
export type DependencyBumpStarter = z.infer<typeof DependencyBumpStarter>;

/** One bump ticket started for an alert group. */
export const DependencyBump = z.object({
  /** The alert group's id: project, repo, ecosystem and package (`DependencyAlertGroup.id`). */
  groupId: z.string().min(1).max(500),
  fixVersion: z.string().min(1).max(100),
  /** Null while the ticket is being created (a reservation): it counts as open for a while. */
  ticketId: Id.nullable(),
  ticketKey: TicketKeyText.nullable(),
  startedBy: DependencyBumpStarter,
  at: Timestamp,
});
export type DependencyBump = z.infer<typeof DependencyBump>;

export const DependencyBumpState = z.object({
  /** Oldest first. */
  bumps: z.array(DependencyBump).max(DEPENDENCY_BUMPS_MAX),
});
export type DependencyBumpState = z.infer<typeof DependencyBumpState>;

/** A group's bump ticket as the inbox row and MCP show it. */
export const DependencyBumpView = z.object({
  ticketKey: TicketKeyText,
  /** Its stage now; null when the ticket can no longer be read. */
  stage: Stage.nullable(),
  /** Not Done, Cancelled or archived: no other bump starts for the group meanwhile. */
  open: z.boolean(),
  fixVersion: z.string(),
  startedBy: DependencyBumpStarter,
  at: Timestamp,
});
export type DependencyBumpView = z.infer<typeof DependencyBumpView>;
