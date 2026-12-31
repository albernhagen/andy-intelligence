import { describe, expect, it } from "vitest";
import { Run, RunNeedsYouReason } from "../entities";
import { buildRun } from "./run-support";

// AI-926 (ADR-0376): the local runner and its run fields are gone; records stored before still read.
describe("records stored before the local runner was removed", () => {
  const run = buildRun(
    {
      projectId: "ai",
      ticketId: "t1",
      step: "build",
      route: { harness: "claude-code", provider: "claude-sub", model: "sonnet" },
      tier: null,
      deadline: "2026-11-04T13:00:00.000Z",
      prompt: "Read the ticket.",
      maxTurns: 30,
    },
    "run-1",
    new Date("2026-11-04T12:00:00.000Z"),
  );

  it("GivenAStoredLocalRun_WhenRead_ThenItParsesWithoutTheRunnerFields", () => {
    const stored = {
      ...run,
      status: "failed",
      localRun: {
        runnerId: "r1",
        leaseExpiresAt: "2026-11-04T12:05:00.000Z",
        heartbeatAt: null,
      },
      failure: { cause: "runner_lost", evidence: "your computer went away", platform: false },
    };
    const read = Run.parse(stored);
    expect(read).not.toHaveProperty("localRun");
    expect(read.failure?.cause).toBe("runner_lost");
  });

  it("GivenAStoredLostTaskReason_WhenRead_ThenItParses", () => {
    const reason = {
      kind: "task_lost",
      step: "build",
      runId: "run-1",
      reason: "your computer (local runner) went away",
      logUrl: null,
      at: "2026-11-04T12:10:00.000Z",
    };
    expect(RunNeedsYouReason.parse(reason).kind).toBe("task_lost");
  });

  it("GivenAFailedTaskReason_WhenReadWithOrWithoutAPrLink_ThenTheLinkIsKept (AI-1390)", () => {
    const old = {
      kind: "task_failed",
      step: "fix",
      runId: "run-1",
      reason: "why",
      logUrl: null,
      at: "2026-11-04T12:10:00.000Z",
    };
    expect(RunNeedsYouReason.parse(old)).not.toHaveProperty("pullRequest");
    const url = "https://github.com/o/r/pull/7";
    expect(RunNeedsYouReason.parse({ ...old, pullRequest: url }).pullRequest).toBe(url);
  });
});
