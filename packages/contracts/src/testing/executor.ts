import { describe, expect, it } from "vitest";
import { AgentJob, RunHandle, RunReport, type Executor, type RunRequest } from "../ports";

/** @public Used by @andy/github through `exports.gen.ts`, which knip doesn't follow. */
export function executorContract(
  name: string,
  make: () => Promise<{ executor: Executor; request: (runId: string) => RunRequest }>,
): void {
  describe(`Executor contract: ${name}`, () => {
    it("starts a run and reports a valid status", async () => {
      const { executor, request } = await make();
      const handle = await executor.start(request("run-1"));
      expect(RunHandle.parse(handle).runId).toBe("run-1");
      const report = await executor.status(handle);
      expect(RunReport.parse(report).runId).toBe("run-1");
    });

    it("is idempotent by runId", async () => {
      const { executor, request } = await make();
      const a = await executor.start(request("run-2"));
      const b = await executor.start(request("run-2"));
      expect(b.externalId).toBe(a.externalId);
    });

    // AI-1495: a run whose job never left the queue is cancelled, then dispatched again.
    it("starts a cancelled run again as a new executor run", async () => {
      const { executor, request } = await make();
      const first = await executor.start(request("run-4"));
      expect(AgentJob.safeParse(await executor.agentJob(first)).success).toBe(true);
      await executor.cancel(first);
      const second = await executor.start(request("run-4"));
      expect(second.externalId).not.toBe(first.externalId);
    });

    it("cancel leaves the run in a terminal state", async () => {
      const { executor, request } = await make();
      const handle = await executor.start(request("run-3"));
      await executor.cancel(handle);
      const { status } = await executor.status(handle);
      expect(["cancelled", "succeeded", "failed"]).toContain(status);
    });
  });
}
