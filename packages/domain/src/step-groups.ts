import { RunStep } from "@andy/contracts";

/**
 * Steps in two groups (AI-439), by where they run and what pays for them: `chat` is a turn Andy
 * waits on in the web app, a direct Claude API call paid per use; `background` is an agent task
 * on GitHub Actions or the local runner, or a job nobody waits on, on the subscription by default.
 * The routing editor, the setup path and MCP `get_routing` show steps this way.
 */
export const STEP_GROUPS = ["chat", "background"] as const;
export type StepGroup = (typeof STEP_GROUPS)[number];

const CHAT_STEPS: ReadonlySet<RunStep> = new Set<RunStep>(["brief-chat", "plan-chat"]);

export function stepGroup(step: RunStep): StepGroup {
  return CHAT_STEPS.has(step) ? "chat" : "background";
}

/** Each group's steps, in `RunStep`'s order. */
export function stepsOf(group: StepGroup): RunStep[] {
  return RunStep.options.filter((s) => stepGroup(s) === group);
}
