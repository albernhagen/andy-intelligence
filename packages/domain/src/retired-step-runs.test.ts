import { InMemoryCodeHost, InMemoryRunStore, InMemoryWorkTracker } from "@andy/contracts";
import { describe, expect, it, vi } from "vitest";
import { RunService } from "./runs";
import { EXECUTOR_REF, WorkflowExecutor } from "./test-executor";

/** AI-1535: a digest summary task that was running when its step was removed still ends cleanly. */

const REPO = { fullName: "o/r", defaultBranch: "main", private: false, url: "https://x.test/o/r" };

describe("a stored run of the retired summarize step", () => {
  it.each(["succeeded", "failed"] as const)(
    "GivenASummarizeTaskInFlight_WhenItReports %s_ThenItIsRecordedAndReadable",
    async (status) => {
      vi.spyOn(console, "log").mockImplementation(() => {});
      const tracker = new InMemoryWorkTracker();
      const store = new InMemoryRunStore();
      const executor = new WorkflowExecutor(new InMemoryCodeHost([REPO]));
      const runs = new RunService(tracker, store, executor);
      const project = await tracker.createProject({ name: "AI", key: "AI", repos: ["o/r"] });
      const created = await store.create({
        projectId: project.id,
        ticketId: null,
        step: "summarize",
        route: { harness: "claude-code", provider: "claude-sub", model: "sonnet" },
        tier: "fast",
        prompt: "Summarize the day.",
        maxTurns: 3,
      });
      const ref = { repo: "o/r", ref: EXECUTOR_REF, externalId: "9" };
      await store.update(created.id, { status: "running", executor: ref }, ["queued"]);

      const result = await runs.report(created.id, ref, {
        status,
        summary: "done",
        output: { summary: "A quiet day.", lines: [] },
        tokensIn: 1,
        tokensOut: 1,
        costUsd: null,
      });

      expect(result).toBe("recorded");
      expect(await store.get(created.id)).toMatchObject({ step: "summarize", status });
      expect(await store.listActive(project.id)).toEqual([]);
    },
  );
});
