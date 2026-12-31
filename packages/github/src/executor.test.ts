import { InMemoryCodeHost, type WorkflowJob } from "@andy/contracts";
import { executorContract } from "@andy/contracts/testing";
import { describe, expect, it } from "vitest";
import { agentJobOf, CLAUDE_EXECUTOR_REF, ClaudeCodeActionsExecutor } from "./executor";

const repo = {
  fullName: "albernhagen/andy-intelligence",
  defaultBranch: "main",
  private: false,
  url: "https://github.com/albernhagen/andy-intelligence",
};

const request = (runId: string, billingType: "subscription" | "pay_per_use" = "subscription") => ({
  runId,
  projectRef: repo.fullName,
  ticketRef: "AI-1",
  step: "refine" as const,
  route: { harness: "claude-code" as const, provider: "claude-sub" as const, model: "sonnet" },
  billingType,
  instructions: "Read the ticket.",
  callbackUrl: null,
});

executorContract("claude-code on actions (in-memory code host)", async () => ({
  executor: new ClaudeCodeActionsExecutor(new InMemoryCodeHost([repo])),
  request,
}));

describe("ClaudeCodeActionsExecutor", () => {
  it("GivenASubscriptionProvider_WhenStarted_ThenOnlyTheRunIdAndCredentialKindAreSent", async () => {
    const host = new InMemoryCodeHost([repo]);
    const handle = await new ClaudeCodeActionsExecutor(host).start(request("r1"));
    const dispatched = host.workflowRuns.get(handle.externalId);
    expect(dispatched?.workflow).toBe("agent-run.yml");
    expect(dispatched?.inputs).toEqual({ run_id: "r1", credential: "subscription" });
    expect(handle.executor).toEqual({
      repo: repo.fullName,
      ref: CLAUDE_EXECUTOR_REF,
      externalId: handle.externalId,
    });
  });

  it("GivenAPayPerUseProvider_WhenStarted_ThenTheApiKeyCredentialIsChosen", async () => {
    const host = new InMemoryCodeHost([repo]);
    const handle = await new ClaudeCodeActionsExecutor(host).start(request("r2", "pay_per_use"));
    expect(host.workflowRuns.get(handle.externalId)?.inputs.credential).toBe("api_key");
  });

  // ADR-0096: a registered project's repo gets its own agent-run.yml dispatched.
  it("GivenAManagedRepo_WhenStarted_ThenAgentRunIsDispatchedInThatRepo", async () => {
    const managed = {
      ...repo,
      fullName: "albernhagen/other",
      url: "https://github.com/albernhagen/other",
    };
    const host = new InMemoryCodeHost([managed]);
    const handle = await new ClaudeCodeActionsExecutor(host).start({
      ...request("r5"),
      projectRef: managed.fullName,
    });
    expect(host.workflowRuns.get(handle.externalId)).toMatchObject({
      repo: managed.fullName,
      workflow: "agent-run.yml",
    });
    expect(handle.executor).toMatchObject({ repo: managed.fullName, ref: CLAUDE_EXECUTOR_REF });
  });

  it("GivenADefaultBranchOtherThanMain_WhenStarted_ThenItFailsBeforeDispatch", async () => {
    const host = new InMemoryCodeHost([{ ...repo, defaultBranch: "trunk" }]);
    await expect(new ClaudeCodeActionsExecutor(host).start(request("r6"))).rejects.toThrow(
      /default branch to be main/,
    );
    expect(host.workflowRuns.size).toBe(0);
  });

  it("GivenTheAppIsNotInstalled_WhenStarted_ThenItFails", async () => {
    const executor = new ClaudeCodeActionsExecutor(new InMemoryCodeHost([]));
    await expect(executor.start(request("r3"))).rejects.toThrow(/isn.t installed/);
  });

  it("GivenACancelledWorkflowRun_WhenStatusIsRead_ThenTheRunIsCancelled", async () => {
    const executor = new ClaudeCodeActionsExecutor(new InMemoryCodeHost([repo]));
    const handle = await executor.start(request("r4"));
    await executor.cancel(handle);
    expect((await executor.status(handle)).status).toBe("cancelled");
  });
});

/** AI-1495: which of a run's jobs says whether the agent started. */
describe("agentJobOf", () => {
  const at = "2026-12-31T14:04:53.000Z";
  const job = (name: string, status: WorkflowJob["status"], skipped = false): WorkflowJob => ({
    name: `agent-run / ${name}`,
    status,
    skipped,
    createdAt: at,
  });
  const context = job("context", "completed");
  const skipped = (name: string) => job(name, "completed", true);

  it.each<[string, WorkflowJob[], string, string | null]>([
    ["no job yet (behind another run)", [], "queued", null],
    ["the first job queued", [job("context", "queued")], "queued", at],
    ["the first job running", [job("context", "in_progress")], "pending", null],
    ["the first job done, the next not listed", [context], "pending", null],
    ["the agent job queued", [context, skipped("preview"), job("agent", "queued")], "queued", at],
    ["the agent job held for an approval", [context, job("agent", "held")], "pending", null],
    ["the agent job running", [context, job("agent", "in_progress")], "started", null],
    ["a preview check queued", [context, skipped("agent"), job("preview", "queued")], "queued", at],
    [
      "a later job queued after the agent",
      [context, skipped("preview"), job("agent", "completed"), job("publish", "queued")],
      "started",
      null,
    ],
    [
      "only the report left after a failed first job",
      [context, skipped("agent"), skipped("preview"), job("report", "queued")],
      "started",
      null,
    ],
  ])("Given_%s_WhenRead_ThenItsState", (_name, jobs, state, queuedSince) => {
    expect(agentJobOf(jobs)).toEqual({ state, queuedSince });
  });

  it("GivenARunWithNoJobs_WhenItCompleted_ThenItIsOverAndNotQueued", async () => {
    const host = new InMemoryCodeHost([repo]);
    const executor = new ClaudeCodeActionsExecutor(host);
    const handle = await executor.start(request("r8"));
    expect((await executor.agentJob(handle)).state).toBe("queued");
    // A startup failure: GitHub completes the run without creating a job.
    const entry = host.workflowRuns.get(handle.externalId)!;
    entry.run = { ...entry.run, status: "completed", conclusion: "failure" };
    expect(await executor.agentJob(handle)).toEqual({ state: "started", queuedSince: null });
    expect((await executor.status(handle)).status).toBe("failed");
  });

  it("GivenARunGitHubDoesNotKnow_WhenRead_ThenPending", async () => {
    const executor = new ClaudeCodeActionsExecutor(new InMemoryCodeHost([repo]));
    const handle = await executor.start(request("r7"));
    expect(await executor.agentJob({ ...handle, externalId: "99" })).toEqual({
      state: "pending",
      queuedSince: null,
    });
  });
});
