import { describe, expect, it } from "vitest";
import { TASK_EVAL_LIMITS, type TaskEvalCandidate, type TaskEvalRun } from "../entities/task-evals";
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
      modelVersion: null,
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
      configuration: null,
      seconds: null,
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
  weekly: false,
  configurations: [],
  comparison: null,
  createdAt: "2026-12-10T01:00:00.000Z",
  updatedAt: "2026-12-10T01:00:00.000Z",
  endedAt: null,
  ...over,
});

/** AI-944: a recorded case, active, from a failed build of AI-1. */
export const taskEvalCandidate = (over: Partial<TaskEvalCandidate> = {}): TaskEvalCandidate => ({
  id: "ai_AI-1",
  projectId: "ai",
  project: "AI",
  ticketKey: "AI-1",
  ticketTitle: "A ticket",
  source: "fixed_failure",
  step: "build",
  runId: null,
  failure: "build_failed",
  repo: "o/r",
  pullRequest: 7,
  baseSha: "a".repeat(40),
  knownGoodSha: "b".repeat(40),
  hiddenTests: ["src/a.test.ts"],
  state: "active",
  stateReason: null,
  acceptedBy: "autopilot",
  createdAt: "2026-12-10T01:00:00.000Z",
  updatedAt: "2026-12-10T01:00:00.000Z",
  ...over,
});

/** `make` must return a store with no runs or cases in it. */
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

    it("GivenNoCase_WhenRead_ThenNone", async () => {
      const store = await make();
      expect(await store.getCandidate("ai_AI-1")).toBeNull();
      expect(await store.listCandidates(5)).toEqual([]);
      expect(await store.listActiveCandidates("ai")).toEqual([]);
      expect(await store.listWaitingCandidates("ai", null)).toEqual([]);
    });

    it("GivenACase_WhenPutTwice_ThenTheLastIsStored", async () => {
      const store = await make();
      await store.putCandidate(taskEvalCandidate({ state: "candidate", acceptedBy: null }));
      const next = taskEvalCandidate({ updatedAt: "2026-12-10T02:00:00.000Z" });
      expect(await store.putCandidate(next)).toEqual(next);
      expect(await store.getCandidate("ai_AI-1")).toEqual(next);
    });

    it("GivenCasesOfTwoProjects_WhenListed_ThenNewestFirstAndActiveOnesPerProjectOldestFirst", async () => {
      const store = await make();
      const at = (m: number) => new Date(Date.UTC(2026, 11, 10, 0, m)).toISOString();
      const put = (id: string, m: number, over: Partial<TaskEvalCandidate> = {}) =>
        store.putCandidate(taskEvalCandidate({ id, createdAt: at(m), updatedAt: at(m), ...over }));
      await put("ai_AI-1", 1);
      await put("ai_AI-2", 3, { ticketKey: "AI-2", state: "dropped", stateReason: "no tests" });
      await put("ai_AI-3", 2, { ticketKey: "AI-3" });
      await put("medi_MEDI-1", 4, { projectId: "medi", project: "MEDI", ticketKey: "MEDI-1" });
      expect((await store.listCandidates(10)).map((c) => c.id)).toEqual([
        "medi_MEDI-1",
        "ai_AI-2",
        "ai_AI-3",
        "ai_AI-1",
      ]);
      expect((await store.listCandidates(1)).map((c) => c.id)).toEqual(["medi_MEDI-1"]);
      expect((await store.listActiveCandidates("ai")).map((c) => c.id)).toEqual([
        "ai_AI-1",
        "ai_AI-3",
      ]);
    });

    it("GivenWaitingCasesOfTwoProjects_WhenListed_ThenOneProjectsLeastRecentlyUpdatedFirst", async () => {
      const store = await make();
      const at = (m: number) => new Date(Date.UTC(2026, 11, 10, 0, m)).toISOString();
      const put = (
        id: string,
        created: number,
        updated: number,
        over: Partial<TaskEvalCandidate> = {},
      ) =>
        store.putCandidate(
          taskEvalCandidate({
            id,
            ticketKey: id.split("_")[1]!,
            state: "candidate",
            acceptedBy: null,
            createdAt: at(created),
            updatedAt: at(updated),
            ...over,
          }),
        );
      await put("ai_AI-1", 1, 9);
      await put("ai_AI-2", 2, 3);
      await put("ai_AI-3", 3, 4, { state: "active", acceptedBy: "autopilot" });
      await put("medi_MEDI-1", 4, 1, { projectId: "medi", project: "MEDI" });
      expect((await store.listWaitingCandidates("ai", null)).map((c) => c.id)).toEqual([
        "ai_AI-2",
        "ai_AI-1",
      ]);
    });

    it("GivenMoreKeptWaitingCasesThanTheCap_WhenUnreadOnesListed_ThenEveryUnreadOneIsRead", async () => {
      const store = await make();
      const at = (m: number) => new Date(Date.UTC(2026, 11, 10, 0, m)).toISOString();
      for (let i = 0; i < TASK_EVAL_LIMITS.activeCaseReads + 1; i++) {
        await store.putCandidate(
          taskEvalCandidate({
            id: `ai_AI-${i}`,
            ticketKey: `AI-${i}`,
            state: "candidate",
            acceptedBy: null,
            createdAt: at(i),
            updatedAt: at(i),
          }),
        );
      }
      // Last by id and by write order: a cap taken over every waiting case would miss it.
      await store.putCandidate(
        taskEvalCandidate({
          id: "ai_ZZ-1",
          ticketKey: "ZZ-1",
          state: "candidate",
          stateReason: "unread",
          acceptedBy: null,
          createdAt: at(500),
          updatedAt: at(500),
        }),
      );
      expect((await store.listWaitingCandidates("ai", "unread")).map((c) => c.id)).toEqual([
        "ai_ZZ-1",
      ]);
      expect(await store.listWaitingCandidates("ai", null)).toHaveLength(
        TASK_EVAL_LIMITS.activeCaseReads,
      );
    });
  });
}
