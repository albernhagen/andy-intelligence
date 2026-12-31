import { afterEach, describe, expect, it } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { PAGE_LOAD, renderApp } from "@/test/harness";
import { stubResizeObserver } from "@/test/resize-observer";
import type { TaskEvalCaseResult } from "@andy/contracts";
import { taskEvalCandidate, taskEvalRun } from "@andy/contracts/testing";
import { caseFacts, commitLine, recordedCaseFacts, verdictLine } from "./TaskEvals";

// Models renders Radix Switch, which needs ResizeObserver (AI-376).
stubResizeObserver();

/** AI-700: task evals on Settings → Default models, against the in-process API. */

const sha = (c: string) => c.repeat(40);

async function modelsPage(withCase: boolean) {
  const h = renderApp("/settings/models", { githubConnected: true });
  const project = await h.tracker.createProject({
    name: "Andy Intelligence",
    key: "AI",
    repos: ["albernhagen/andy-intelligence"],
  });
  await h.tracker.updateProject(project.id, { buildEnabled: true, runsAtOnce: 2 });
  if (withCase) {
    h.codeHost.files.set(
      "platform/evals/tasks/build-ai-cost.json",
      JSON.stringify({
        id: "build-ai-cost",
        step: "build",
        project: "AI",
        why: "A small build with tests.",
        baseSha: sha("a"),
        knownGoodSha: sha("b"),
        ticket: { key: "AI-424", title: "Show cost on tickets", size: "S" },
      }),
    );
  }
  await h.queryClient.invalidateQueries();
  const panel = await screen.findByRole("region", { name: "Task evals" }, PAGE_LOAD);
  return { h, panel };
}

afterEach(() => window.localStorage.clear());

describe("Task evals", () => {
  it("GivenACase_WhenAndyStartsARun_ThenItsFirstCaseRunsAndTheButtonWaits", async () => {
    const { h, panel } = await modelsPage(true);
    expect(within(panel).getByText("No eval run yet.")).toBeTruthy();

    await h.user.click(within(panel).getByRole("button", { name: "Start eval run" }));

    await waitFor(() => expect(within(panel).getByText("build-ai-cost")).toBeTruthy());
    expect(within(panel).getByText("Running", { selector: "span.w-16" })).toBeTruthy();
    expect(within(panel).getByRole("link", { name: "Agent task" })).toBeTruthy();
    expect(
      within(panel).getByRole<HTMLButtonElement>("button", { name: "Start eval run" }).disabled,
    ).toBe(true);
    expect((await h.taskEvals.listRecent(5))[0]?.cases[0]?.state).toBe("running");
  });

  it("GivenASkippedWeeklyRun_WhenShown_ThenItIsMarkedWeeklyWithWhyItWasSkipped (AI-1163)", async () => {
    const { h, panel } = await modelsPage(false);
    await h.taskEvals.put(
      taskEvalRun({
        id: "w1",
        status: "stopped",
        weekly: true,
        trigger: "Weekly run on main",
        harnessSha: sha("c"),
        stopReason:
          "Weekly run skipped: Main has no new commit since main's last finished eval run.",
      }),
      null,
    );
    await h.queryClient.invalidateQueries();

    await waitFor(() =>
      expect(within(panel).getByText("Platform commit ccccccc on main (weekly run)")).toBeTruthy(),
    );
    expect(within(panel).getByText("· Weekly", { selector: "span" })).toBeTruthy();
    expect(within(panel).getByText(/^Weekly run skipped: Main has no new commit/)).toBeTruthy();
  });

  it("GivenAComparisonRun_WhenShown_ThenEachCaseRowNamesItsConfiguration (AI-1193)", async () => {
    const { h, panel } = await modelsPage(false);
    const base = finished;
    await h.taskEvals.put(
      taskEvalRun({
        id: "cmp1",
        cases: [
          { ...base, caseId: "a-build", configuration: "opus-high" },
          { ...base, caseId: "a-build", configuration: "sonnet-medium" },
        ],
      }),
      null,
    );
    await h.queryClient.invalidateQueries();

    await waitFor(() => expect(within(panel).getByText("opus-high")).toBeTruthy());
    expect(within(panel).getByText("sonnet-medium")).toBeTruthy();
    expect(within(panel).getAllByText("a-build")).toHaveLength(2);
  });

  it("GivenABranch_WhenAndyStartsARunOnIt_ThenTheRunRecordsTheBranchAndItsCommit", async () => {
    const { h, panel } = await modelsPage(true);
    h.codeHost.branches.set("albernhagen/andy-intelligence#AI-883/try", sha("d"));

    await h.user.type(
      within(panel).getByRole("textbox", { name: "Branch whose procedures to run (empty: main)" }),
      "AI-883/try",
    );
    await h.user.click(within(panel).getByRole("button", { name: "Start eval run" }));

    await waitFor(() =>
      expect(
        within(panel).getByText("Platform commit ddddddd on branch AI-883/try (procedures only)"),
      ).toBeTruthy(),
    );
    expect((await h.taskEvals.listRecent(5))[0]).toMatchObject({
      branch: "AI-883/try",
      harnessSha: sha("d"),
    });
  });

  it("GivenABranchTheRepoHasNot_WhenAndyStartsARunOnIt_ThenTheRefusalShows", async () => {
    const { h, panel } = await modelsPage(true);
    await h.user.type(
      within(panel).getByRole("textbox", { name: "Branch whose procedures to run (empty: main)" }),
      "nope",
    );
    await h.user.click(within(panel).getByRole("button", { name: "Start eval run" }));
    expect((await within(panel).findByRole("alert")).textContent).toMatch(/no branch nope/);
  });

  it("GivenNoCaseFile_WhenAndyStartsARun_ThenTheRefusalShows", async () => {
    const { h, panel } = await modelsPage(false);
    await h.user.click(within(panel).getByRole("button", { name: "Start eval run" }));
    expect((await within(panel).findByRole("alert")).textContent).toMatch(/no usable eval case/);
  });

  it("GivenCasesFromFixedFailures_ThenEachShowsItsStateFactsAndReason", async () => {
    const { h, panel } = await modelsPage(false);
    expect(within(panel).getByText("No case recorded yet.")).toBeTruthy();
    await h.taskEvals.putCandidate(
      taskEvalCandidate({ id: "ai_AI-5", ticketKey: "AI-5", ticketTitle: "Fix the board" }),
    );
    await h.taskEvals.putCandidate(
      taskEvalCandidate({
        id: "ai_AI-6",
        ticketKey: "AI-6",
        ticketTitle: "Fix the list",
        failure: "fix_task",
        state: "dropped",
        stateReason: "The merged PR changed no test file.",
        acceptedBy: null,
        createdAt: "2026-12-11T01:00:00.000Z",
      }),
    );
    await h.queryClient.invalidateQueries();
    const cases = await within(panel).findByRole("group", { name: "Recorded cases" });
    await waitFor(() => expect(within(cases).getByText("AI-5: Fix the board")).toBeTruthy());
    expect(within(cases).getByText("Active")).toBeTruthy();
    expect(within(cases).getByText("Dropped")).toBeTruthy();
    expect(within(cases).getByText("The merged PR changed no test file.")).toBeTruthy();
    expect(
      within(cases).getByText(
        "build failed · PR #7 · base aaaaaaa · known good bbbbbbb · 1 test file",
      ),
    ).toBeTruthy();
  });
});

describe("recordedCaseFacts (AI-1195)", () => {
  it("GivenACaseAddedFromAPastTask_ThenItSaysSoWithItsStepAndStartingCommit", () => {
    const c = taskEvalCandidate({
      source: "agent_task",
      step: "refine",
      runId: "r1",
      failure: null,
      pullRequest: null,
      knownGoodSha: null,
      hiddenTests: [],
    });
    expect(recordedCaseFacts(c)).toBe("added from a past refine task · started at aaaaaaa");
  });
});

const finished: TaskEvalCaseResult = {
  caseId: "c",
  step: "build",
  project: "AI",
  ticketKey: "AI-1",
  state: "failed",
  runId: "r",
  projectId: "ai",
  model: "opus",
  modelVersion: null,
  effort: "high",
  costUsd: 0.456,
  turns: 150,
  capped: true,
  blocked: false,
  failureCause: "turn_limit",
  reason: null,
  failedCheck: null,
  criteriaMet: null,
  criteriaTotal: null,
  configuration: null,
  seconds: null,
};

describe("caseFacts", () => {
  it("GivenAFinishedCase_ThenOneLineOfItsNumbers", () => {
    expect(caseFacts(finished)).toBe(
      "opus, high effort · 150 turns · ~$0.46 at API prices · hit its turn or time limit",
    );
  });

  it("GivenACaseWithItsTaskVersion_ThenTheExactVersionReplacesTheFamilyName (AI-1422)", () => {
    expect(caseFacts({ ...finished, modelVersion: "claude-opus-9-1", capped: false })).toBe(
      "claude-opus-9-1, high effort · 150 turns · ~$0.46 at API prices",
    );
  });

  it("GivenAGradedCase_ThenItsCriteriaAndFailedCheckFollow", () => {
    expect(
      caseFacts({
        ...finished,
        capped: false,
        failedCheck: "pnpm test",
        criteriaMet: 2,
        criteriaTotal: 3,
      }),
    ).toBe(
      "opus, high effort · 150 turns · ~$0.46 at API prices · 2 of 3 criteria met · failed check: pnpm test",
    );
  });
});

describe("verdictLine", () => {
  it("GivenAFirstRun_ThenItsOwnNumbersOnly", () => {
    expect(
      verdictLine({
        state: "no_baseline",
        passRate: 60,
        costPerCompletedUsd: 1.5,
        baselineRunId: null,
        baselinePassRate: null,
        baselineCostPerCompletedUsd: null,
        reasons: [],
      }),
    ).toBe("60% passed · ~$1.50 per passed case");
  });

  it("GivenABaseline_ThenItsNumbersFollow", () => {
    expect(
      verdictLine({
        state: "failed",
        passRate: 40,
        costPerCompletedUsd: null,
        baselineRunId: "b",
        baselinePassRate: 80,
        baselineCostPerCompletedUsd: 2,
        reasons: ["Pass rate fell 40 points."],
      }),
    ).toBe("40% passed · no case passed (main's last run: 80% passed · ~$2.00 per passed case)");
  });
});

describe("commitLine (AI-882)", () => {
  const sha = "abcdef1".padEnd(40, "0");
  it("GivenEachKindOfRun_ThenTheCommitAndWhereItRan", () => {
    expect(
      commitLine({ harnessSha: null, pullRequest: null, mergedAt: null, branch: null }),
    ).toBeNull();
    expect(commitLine({ harnessSha: sha, pullRequest: null, mergedAt: null, branch: null })).toBe(
      "Platform commit abcdef1 on main",
    );
    expect(commitLine({ harnessSha: sha, pullRequest: 42, mergedAt: null, branch: null })).toBe(
      "Platform commit abcdef1 on PR #42",
    );
    expect(
      commitLine({
        harnessSha: sha,
        pullRequest: 42,
        mergedAt: "2026-12-20T00:00:00.000Z",
        branch: null,
      }),
    ).toBe("Platform commit abcdef1 on PR #42, merged");
    // AI-883: a branch run names its branch.
    expect(
      commitLine({ harnessSha: sha, pullRequest: null, mergedAt: null, branch: "AI-883/try" }),
    ).toBe("Platform commit abcdef1 on branch AI-883/try (procedures only)");
    // AI-1163: the weekly run on main is marked.
    expect(
      commitLine({
        harnessSha: sha,
        pullRequest: null,
        mergedAt: null,
        branch: null,
        weekly: true,
      }),
    ).toBe("Platform commit abcdef1 on main (weekly run)");
  });
});
