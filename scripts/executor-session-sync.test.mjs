import { describe, expect, it } from "vitest";
import { runContext } from "./executor-workflow-testlib.mjs";

/**
 * AI-715 (ADR-0246): the context step of `claude-executor.yml`, run as written, lets a sync
 * update a session's PR branch (`claude/<name>`, `<KEY>/<name>`) and nothing else; since AI-1143
 * (ADR-0560) a fix may too, on a `<KEY>/` branch only for the run's own ticket.
 */

const run = (step, branch) => ({
  runId: "run1",
  step,
  model: "sonnet",
  maxTurns: 50,
  prompt: "Update it.",
  ticket: { projectId: "ai", key: "AI-3", title: "A ticket" },
  branch,
  sync: { pullRequest: 4, headSha: "a".repeat(40) },
});

describe("executor session PR branches (AI-715)", () => {
  it.each(["agent/AI-3/run1", "claude/project-thread-1z619a", "AI-3/short-name"])(
    "GivenASyncOn %s_WhenTheContextIsRead_ThenTheBranchIsTheOutput",
    (branch) => {
      const r = runContext(run("sync", branch));
      expect(r.status, r.log).toBe(0);
      expect(r.value("branch")).toBe(branch);
    },
  );

  it.each([
    "main",
    "epic/AI-3",
    "agent/AI-4/run1",
    "claude/",
    "claude/.hidden",
    "claude/a..b",
    "claude/x.lock",
    "release/1",
  ])("GivenASyncOn %s_WhenTheContextIsRead_ThenTheStepFails", (branch) => {
    const r = runContext(run("sync", branch));
    expect(r.status).not.toBe(0);
  });

  // AI-1143 (ADR-0560): a fix may push to a session PR that belongs to the run's ticket.
  it.each(["claude/project-thread-1z619a", "AI-3/short-name"])(
    "GivenAFixOn %s_WhenTheContextIsRead_ThenTheBranchIsTheOutput",
    (branch) => {
      const r = runContext(run("fix", branch));
      expect(r.status, r.log).toBe(0);
      expect(r.value("branch")).toBe(branch);
    },
  );

  it.each(["AI-4/short-name", "main", "baseline/v1", "agent-rules/x", "improve/x", "claude/a..b"])(
    "GivenAFixOn %s_WhenTheContextIsRead_ThenTheStepFails",
    (branch) => {
      const r = runContext(run("fix", branch));
      expect(r.status).not.toBe(0);
    },
  );

  it("GivenASyncOnAnotherTicketsKeyBranch_WhenTheContextIsRead_ThenItStillPassesAsBefore", () => {
    const r = runContext(run("sync", "AI-4/short-name"));
    expect(r.status, r.log).toBe(0);
  });
});
