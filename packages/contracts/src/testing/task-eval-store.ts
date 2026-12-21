import { describe, expect, it } from "vitest";
import { TASK_EVAL_LIMITS, type TaskEvalRun } from "../entities/task-evals";
import { WorkTrackerError } from "../ports";
import type { TaskEvalStore } from "../ports/task-eval-store";

export const taskEvalRun = (over: Partial<TaskEvalRun> = {}): TaskEvalRun => ({
  id: "e1",
  status: "running",
  startedBy: "system",
  trigger: "Started by hand",
  cases: [
    {
      caseId: "build-ai-small",
      step: "build",
      project: "AI",
      ticketKey: "AI-1",
      state: "waiting",
      runId: null,
      projectId: null,
      model: null,
      effort: null,
      costUsd: null,
      turns: null,
      capped: null,
      blocked: null,
      failureCause: null,
      reason: null,
      failedCheck: null,
      criteriaMet: null,
      criteriaTotal: null,
    },
  ],
  stopReason: null,
  routeKey: null,
  verdict: null,
  harnessSha: null,
  pullRequest: null,
  mergedAt: null,
  branch: null,
  waitingPullRequests: [],
  testsChange: true,
  createdAt: "2026-12-10T01:00:00.000Z",
  updatedAt: "2026-12-10T01:00:00.000Z",
  endedAt: null,
  ...over,
});

/** `make` must return a store with no runs in it. */
export function taskEvalStoreContract(name: string, make: () => Promise<TaskEvalStore>): void {
  describe(`TaskEvalStore contract: ${name}`, () => {
    it("GivenNothingStored_WhenRead_ThenNone", async () => {
      const store = await make();
      expect(await store.get("e1")).toBeNull();
      expect(await store.listRecent(5)).toEqual([]);
    });

    it("GivenANewRun_WhenPutAsNew_ThenReadBack", async () => {
      const store = await make();
      expect(await store.put(taskEvalRun(), null)).toEqual(taskEvalRun());
      expect(await store.get("e1")).toEqual(taskEvalRun());
    });

    it("GivenAStoredRun_WhenPutAsNewAgainOrWithAStaleStamp_ThenConflictAndNothingWritten", async () => {
      const store = await make();
      await store.put(taskEvalRun(), null);
      for (const stamp of [null, "2026-12-01T00:00:00.000Z"]) {
        const err = await store
          .put(taskEvalRun({ status: "stopped" }), stamp)
          .catch((e: unknown) => e);
        expect(err).toBeInstanceOf(WorkTrackerError);
        expect((err as WorkTrackerError).code).toBe("conflict");
      }
      expect((await store.get("e1"))?.status).toBe("running");
    });

    it("GivenAStoredRun_WhenPutWithItsStamp_ThenReplaced", async () => {
      const store = await make();
      const stored = await store.put(taskEvalRun(), null);
      const next = taskEvalRun({ status: "finished", updatedAt: "2026-12-10T02:00:00.000Z" });
      await store.put(next, stored.updatedAt);
      expect(await store.get("e1")).toEqual(next);
    });

    it("GivenManyRuns_WhenListed_ThenNewestFirstWithinTheLimitAndTheCap", async () => {
      const store = await make();
      const count = TASK_EVAL_LIMITS.listed + 2;
      for (let i = 0; i < count; i++) {
        const at = new Date(Date.UTC(2026, 11, 10, 0, i)).toISOString();
        await store.put(taskEvalRun({ id: `e${i}`, createdAt: at, updatedAt: at }), null);
      }
      expect((await store.listRecent(2)).map((r) => r.id)).toEqual([
        `e${count - 1}`,
        `e${count - 2}`,
      ]);
      expect(await store.listRecent(1000)).toHaveLength(TASK_EVAL_LIMITS.listed);
    });
  });
}
