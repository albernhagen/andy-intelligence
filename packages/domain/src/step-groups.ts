import { RoutedStep, type RunStep } from "@andy/contracts";
import { CHAT_STEPS } from "./chat-route";

/**
 * Steps in two groups (AI-439), by where they run and what pays for them: `chat` is a turn Andy
 * waits on in the web app, a direct Claude API call paid per use; `background` is an agent task
 * on GitHub Actions or the local runner, or a job nobody waits on, on the subscription by default.
 * The routing editor, the setup path and MCP `get_routing` show steps this way.
 */
export const STEP_GROUPS = ["chat", "background"] as const;
export type StepGroup = (typeof STEP_GROUPS)[number];

/** The chat steps are the ones the chat gateway serves (`CHAT_STEPS`). */
const CHAT: ReadonlySet<RunStep> = new Set<RunStep>(CHAT_STEPS);

export function stepGroup(step: RunStep): StepGroup {
  return CHAT.has(step) ? "chat" : "background";
}

/** Each group's routed steps, in `RunStep`'s order (history-only `scout` is not one). */
export function stepsOf(group: StepGroup): RoutedStep[] {
  return RoutedStep.options.filter((s) => stepGroup(s) === group);
}
