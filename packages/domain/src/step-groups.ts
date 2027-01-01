import { RoutedStep, STEP_GROUP_OF, StepGroup, type RunStep } from "@andy/contracts";

/**
 * Steps in five groups (AI-777, ADR-0289), each with one tier on Models: `chat` (the chat box and
 * refining a new ticket), `planning`, `building`, `reviewing` and `weekly-reviews` (AI-1046). The routing editor, the setup
 * path and MCP `get_routing` show steps this way. Membership lives in @andy/contracts
 * (`STEP_GROUP_OF`), as a stored config's upgrade needs it.
 */
export const STEP_GROUPS: readonly StepGroup[] = StepGroup.options;
export type { StepGroup };

/** Steps nothing starts any more, kept in `RunStep` only so stored runs and configs read (AI-770). */
export const RETIRED_STEPS: readonly RunStep[] = [
  "milestone-review",
  "ideate",
  "ideate-chat",
  "milestone-chat",
  "draft-brief",
  "brief-chat",
  "plan-project",
  "plan-chat",
  "summary-chat",
  "summarize",
];

/** The steps that can run, in `RunStep`'s order: what settings and routing screens list (AI-770). */
export const LIVE_STEPS: readonly RoutedStep[] = RoutedStep.options.filter(
  (s) => !RETIRED_STEPS.includes(s),
);

export function stepGroup(step: RoutedStep): StepGroup {
  return STEP_GROUP_OF[step];
}

/**
 * Each group's live steps, in `RunStep`'s order (history-only `scout` and retired ones left out,
 * AI-770).
 */
export function stepsOf(group: StepGroup): RoutedStep[] {
  return LIVE_STEPS.filter((s) => stepGroup(s) === group);
}
