import { z } from "zod";
import { Actor, Id, Timestamp } from "./common";
import { configChangeProposalFields } from "./config-proposals";

/**
 * `accepted` (ADR-0097): Andy agreed to a proposal; applying it is separate (`applied`).
 * `routed` (AI-567, ADR-0214): filed as a platform-feedback ticket instead (`platformTicket`).
 * `for_improve` (AI-1118, ADR-0514): a repeated problem waiting for the project's next Improve
 * run; `given_to_improve`: a run took it (`decidedBy` names the run).
 * `agent_file_note` (AI-1575, ADR-0792): an edit to an agent rules file left out of a pull request,
 * waiting for the project's weekly catch-up; dealt with, it is `given_to_improve` too.
 */
export const ConfigChangeStatus = z.enum([
  "pending",
  "accepted",
  "applied",
  "reverted",
  "rejected",
  "routed",
  "for_improve",
  "given_to_improve",
  "agent_file_note",
]);
export type ConfigChangeStatus = z.infer<typeof ConfigChangeStatus>;

export const ConfigChange = z.object({
  id: Id,
  entity: z.string().min(1),
  entityId: z.string().min(1),
  diff: z.record(z.string(), z.unknown()),
  actor: Actor,
  reason: z.string(),
  status: ConfigChangeStatus,
  createdAt: Timestamp,
  appliedAt: Timestamp.nullable(),
  ...configChangeProposalFields,
});
export type ConfigChange = z.infer<typeof ConfigChange>;

/**
 * What Andy's decision on pending config changes did (AI-540): the decided changes and, for an
 * accept, the one PR the App opened adding their text to the file (null when every rule was
 * already there, and for a reject).
 */
export const ConfigDecisionResult = z.object({
  changes: z.array(ConfigChange),
  pullRequest: ConfigChange.shape.pullRequest,
  /**
   * Ids that stayed pending because marking them failed after the PR opened (decided meanwhile,
   * a store error); they are in the PR, so wait for it before accepting them again.
   */
  failed: z.array(z.string()).default([]),
  /**
   * AI-897: the accept was recorded and its PR opens in the background; `changes` are still
   * pending with `prOpening` set, and `pullRequest` is null until then.
   */
  queued: z.boolean().optional(),
});
export type ConfigDecisionResult = z.infer<typeof ConfigDecisionResult>;
