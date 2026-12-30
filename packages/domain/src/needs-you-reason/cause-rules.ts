import type { NeedsYouCause } from "@andy/contracts";
import { FAILED_TASK_RULES } from "./failed-tasks";
import { PLATFORM_RULES } from "./platform";
import { PR_MERGE_RULES } from "./pr-merge";
import { QUESTION_RULES } from "./questions";
import type { CauseRule } from "./types";

/** Every kind's rules in one map; the type refuses a cause no kind has. */
const RULES: Record<NeedsYouCause, CauseRule> = {
  ...FAILED_TASK_RULES,
  ...PLATFORM_RULES,
  ...PR_MERGE_RULES,
  ...QUESTION_RULES,
};

/**
 * Every cause's action (AI-656), gathered from each kind's file (AI-1398): a new cause goes in
 * its kind's rules. A new cause can't compile without one, `cause-rules.test.ts` refuses a cause
 * in two kinds, and `action.test.ts` refuses a `start` for a cause whose restart `repeats` and a
 * cause with no action. Per-ticket run caps don't refuse Andy's own start (ADR-0191: only
 * automatic spend is capped), so a cap cause's start does run. Keys sorted, as `map-order.test.ts`
 * expects (AI-1209).
 */
export const CAUSE_RULES = Object.fromEntries(
  Object.entries(RULES).sort(([a], [b]) => (a < b ? -1 : 1)),
) as Record<NeedsYouCause, CauseRule>;
