// Fixtures the Needs-you reason tests share (AI-1398). Test-only: no product code imports it.
import type { RunNeedsYouReason } from "@andy/contracts";

export const AT = "2026-12-01T05:00:00.000Z";

/** A failed build task's stored reason, with `over` on top. */
export const reason = (over: Partial<RunNeedsYouReason> = {}): RunNeedsYouReason => ({
  kind: "task_failed",
  step: "build",
  runId: "run-1",
  reason: "Agent stopped: error_max_turns",
  logUrl: "https://github.com/o/r/actions/runs/1",
  at: AT,
  ...over,
});
