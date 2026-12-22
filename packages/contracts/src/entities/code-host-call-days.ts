import { z } from "zod";
import { Id, Timestamp } from "./common";

/**
 * Code host calls per project and UTC day (AI-1060). The call meter counts every call the code
 * host client makes under the project its work is for, and adds the counts into one record per
 * project and day once a minute. Calls made for no project (an hourly sweep over every project,
 * the App's own setup) count under the platform: `projectId` null. Kept 90 days.
 */

/**
 * Days a record is kept after its day starts; the store deletes it after that. Used by
 * @andy/store through `exports.gen.ts`, which knip doesn't follow.
 * @public
 */
export const CODE_HOST_CALL_DAYS_KEPT = 90;

export const CodeHostCallDay = z.object({
  /** Null: calls made for no project (the platform). */
  projectId: Id.nullable(),
  /** 00:00 UTC. */
  day: Timestamp,
  calls: z.number().int().nonnegative(),
});
export type CodeHostCallDay = z.infer<typeof CodeHostCallDay>;
