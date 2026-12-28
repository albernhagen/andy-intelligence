import { VERIFY_CAP_MINUTES } from "@andy/contracts";

/**
 * AI-674: the real limits an agent task runs under, stated in its prompt so it can plan to them.
 *
 * Minutes the cloud executor gives the agent step, by task step: a copy of the Claude Code step's
 * `timeout-minutes` in `.github/workflows/claude-executor.yml` (a test keeps the two in step).
 */
export function agentStepMinutes(step: string): number {
  if (step === "build") return 55;
  // AI-1189: an Improve task edits for its fixes, as long as a fix run.
  if (step === "sync" || step === "fix" || step === "improve") return 40;
  if (step === "summarize") return 10;
  if (step === "verify") return VERIFY_CAP_MINUTES;
  // AI-1307: the integrator runs the project's e2e command in the build sandbox.
  if (step === "integrate") return 30;
  return 25;
}

/** The limits line a task's prompt ends with: its turn cap and time limit, and how to use them. */
export function taskLimitsLine(maxTurns: number, step: string): string {
  return `Limits: this task stops after ${maxTurns} turns or ${agentStepMinutes(step)} minutes, whichever comes first, and a stopped task records nothing. Use what the work needs; don't cut it short to save turns, but leave room to write your result.`;
}

/**
 * The prompt the executor gets: the stored prompt plus its limits line, always. A stored prompt
 * is at most `RUN_PROMPT_MAX` (100,000 chars) and both executors accept 200,000, so the line
 * never has to be dropped.
 */
export function withTaskLimits(prompt: string, maxTurns: number, step: string): string {
  return `${prompt}\n${taskLimitsLine(maxTurns, step)}`;
}
