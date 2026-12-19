import {
  InMemoryCodeHost,
  InMemoryRoutingConfigStore,
  InMemoryRunStore,
  InMemoryWorkTracker,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { RunService } from "./runs";
import { WorkflowExecutor } from "./test-executor";

/** AI-891: a started update from main takes its PR's "only you merge it" flag out of Needs-you. */

const REPO = {
  fullName: "albernhagen/andy-intelligence",
  defaultBranch: "main",
  private: false,
  url: "https://github.com/albernhagen/andy-intelligence",
};
const NOW = new Date("2026-12-13T16:00:00.000Z");
const TARGET = {
  buildRunId: "run-1",
  pullRequest: `${REPO.url}/pull/7`,
  number: 7,
  branch: "agent/AI-1/run-1",
  headSha: "a".repeat(40),
};

describe("RunService.startSync and merge_hold (AI-891)", () => {
  let tracker: InMemoryWorkTracker;
  let runs: InMemoryRunStore;
  let service: RunService;
  let projectId: string;

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    tracker = new InMemoryWorkTracker(() => NOW);
    runs = new InMemoryRunStore(() => NOW);
    service = new RunService(
      tracker,
      runs,
      new WorkflowExecutor(new InMemoryCodeHost([REPO])),
      () => NOW,
      null,
      null,
      null,
      new InMemoryRoutingConfigStore(() => NOW),
    );
    projectId = (await tracker.createProject({ name: "AI", key: "AI", repos: [REPO.fullName] })).id;
    await tracker.updateProject(projectId, { buildEnabled: true });
  });

  async function flaggedTicket(cause: "merge_hold" | "fix_cap", note: string) {
    const t = await tracker.createTicket(projectId, { type: "chore", title: "Bump" }, "andy");
    return tracker.updateTicket(
      projectId,
      t.id,
      {
        fields: {
          needsAttention: true,
          needsYouReason: { kind: "system", cause, note, at: NOW.toISOString() },
        },
      },
      "system",
    );
  }

  it("GivenThisPrsMergeHold_WhenAnUpdateFromMainStarts_ThenTheTicketLeavesNeedsYou", async () => {
    const t = await flaggedTicket("merge_hold", "PR #7 is green and only you merge it.");
    await service.startSync(projectId, t.id, TARGET);
    expect((await tracker.getTicket(projectId, t.id))?.needsAttention).toBe(false);
  });

  it("GivenTheBuildTaskFlaggedIt_WhenAnUpdateFromMainClearsTheFlag_ThenTheTaskForgetsItToo", async () => {
    // So the gate flags the clean synced head again.
    const t = await flaggedTicket("merge_hold", "PR #7 is green and only you merge it.");
    const build = await runs.create({
      projectId,
      ticketId: t.id,
      step: "build",
      route: { harness: "claude-code", provider: "claude-sub", model: "sonnet" },
      tier: "fast",
      deadline: null,
    });
    await runs.update(build.id, { status: "running" }, ["queued"]);
    await runs.update(build.id, { status: "succeeded", gateFlaggedAt: NOW.toISOString() }, [
      "running",
    ]);
    await service.startSync(projectId, t.id, { ...TARGET, buildRunId: build.id });
    expect((await runs.get(build.id))?.gateFlaggedAt).toBeNull();
  });

  it("GivenAGaveUpFlag_WhenAnUpdateFromMainStarts_ThenItStays", async () => {
    const t = await flaggedTicket("fix_cap", "Fix tasks are used up for PR #7.");
    await service.startSync(projectId, t.id, TARGET);
    expect((await tracker.getTicket(projectId, t.id))?.needsYouReason).toMatchObject({
      cause: "fix_cap",
    });
  });

  it("GivenAnUpdateFromMainThePlatformRefused_WhenReported_ThenItWaitsOnAPlatformFix (AI-952)", async () => {
    const failed = vi.fn(async () => "AI-900");
    service.setPlatformFixer({ failed, closed: async () => {}, requested: async () => "AI-900" });
    const t = await flaggedTicket("fix_cap", "Fix tasks are used up for PR #7.");
    const run = await service.startSync(projectId, t.id, TARGET);
    await service.context(run.id, run.executor!);
    const why = "The change's added and edited files are 23178325 bytes; the cap is 5242880.";
    await service.report(run.id, run.executor!, {
      status: "failed",
      summary: why,
      executorError: why,
      tokensIn: 1,
      tokensOut: 1,
      costUsd: 0,
    });
    expect(failed).toHaveBeenCalledWith(expect.objectContaining({ id: run.id, step: "sync" }));
  });

  it("GivenACallerWhoCantStartTasks_WhenItAsksForAPlatformFix_ThenItIsRefusedAndNothingIsFiled (AI-952)", async () => {
    const requested = vi.fn(async () => "AI-900");
    service.setPlatformFixer({ failed: async () => null, closed: async () => {}, requested });
    const t = await flaggedTicket("fix_cap", "Fix tasks are used up for PR #7.");
    await expect(service.requestPlatformFix(projectId, t.id, "agent")).rejects.toMatchObject({
      code: "forbidden",
    });
    expect(requested).not.toHaveBeenCalled();
    await expect(service.requestPlatformFix(projectId, t.id, "andy")).resolves.toEqual({
      fix: "AI-900",
    });
  });
});
