import { afterEach, describe, expect, it } from "vitest";
import { screen, within } from "@testing-library/react";
import { PAGE_LOAD, renderApp } from "@/test/harness";
import { stubResizeObserver } from "@/test/resize-observer";
import type { TaskEvalCaseResult } from "@andy/contracts";
import { taskEvalRun } from "@andy/contracts/testing";
import { configurationOf, scoreCells } from "./TaskEvalComparison";

// Models renders Radix Switch, which needs ResizeObserver (AI-376).
stubResizeObserver();

/** AI-1194: task eval comparisons on Settings → Default models, against the in-process API. */

const sha = (c: string) => c.repeat(40);

const caseFile = (id: string) =>
  JSON.stringify({
    id,
    step: "build",
    project: "AI",
    why: "A small build with tests.",
    baseSha: sha("a"),
    knownGoodSha: sha("b"),
    ticket: { key: "AI-424", title: "Show cost on tickets", size: "S" },
  });

async function modelsPage(caseIds: string[], opts: Parameters<typeof renderApp>[1] = {}) {
  const h = renderApp("/settings/models", { githubConnected: true, ...opts });
  const project = await h.tracker.createProject({
    name: "Andy Intelligence",
    key: "AI",
    repos: ["albernhagen/andy-intelligence"],
  });
  await h.tracker.updateProject(project.id, { buildEnabled: true, runsAtOnce: 2 });
  for (const id of caseIds) h.codeHost.files.set(`platform/evals/tasks/${id}.json`, caseFile(id));
  await h.queryClient.invalidateQueries();
  return { h, project };
}

const panelOf = () => screen.findByRole("region", { name: "Task evals" }, PAGE_LOAD);

const result = (over: Partial<TaskEvalCaseResult>): TaskEvalCaseResult => ({
  ...taskEvalRun().cases[0]!,
  caseId: "a-build",
  state: "passed",
  runId: "r1",
  projectId: "p1",
  ...over,
});

afterEach(() => window.localStorage.clear());

describe("Task eval comparisons", () => {
  it("GivenACase_WhenAndyStartsAComparison_ThenItRunsUnderEachConfigurationInProgress", async () => {
    const { h } = await modelsPage(["build-ai-cost"]);
    const panel = await panelOf();
    const form = within(panel).getByRole("group", { name: "Compare configurations" });
    await h.user.click(
      within(within(form).getByRole("group", { name: "Configuration 1 effort" })).getByRole(
        "button",
        { name: "high" },
      ),
    );

    await h.user.click(within(form).getByRole("button", { name: "Start comparison" }));

    const table = await within(panel).findByRole("table", { name: "Comparison" });
    expect(within(table).getByRole("columnheader", { name: "Opus high" })).toBeTruthy();
    expect(within(table).getByRole("columnheader", { name: "Sonnet default" })).toBeTruthy();
    expect(within(table).getAllByText("When it ends").length).toBe(6);
    const run = (await h.taskEvals.listRecent(5))[0]!;
    expect(run.configurations.map((k) => k.name)).toEqual(["Opus high", "Sonnet default"]);
    expect(run.configurations[0]!.build).toEqual({
      provider: "claude-sub",
      model: "opus",
      effort: "high",
    });
    expect(run.cases.map((c) => c.configuration)).toEqual(["Opus high", "Sonnet default"]);
    expect(
      within(form).getByRole<HTMLButtonElement>("button", { name: "Start comparison" }).disabled,
    ).toBe(true);
  });

  it("GivenTwoConfigurationsWithOneName_WhenStarted_ThenTheApiReasonShows", async () => {
    const { h } = await modelsPage(["build-ai-cost"]);
    const panel = await panelOf();
    const form = within(panel).getByRole("group", { name: "Compare configurations" });
    await h.user.click(
      within(within(form).getByRole("group", { name: "Configuration 2 model" })).getByRole(
        "button",
        { name: "Opus" },
      ),
    );

    await h.user.click(within(form).getByRole("button", { name: "Start comparison" }));

    expect((await within(form).findByRole("alert")).textContent).toMatch(
      /two configurations are named Opus default/,
    );
    expect(await h.taskEvals.listRecent(5)).toEqual([]);
  });

  it("GivenFiveCasesAndThreeConfigurations_WhenStarted_ThenTheCasesThatFitTheTaskCapRun", async () => {
    const { h } = await modelsPage(["c-1", "c-2", "c-3", "c-4", "c-5"]);
    const panel = await panelOf();
    const form = within(panel).getByRole("group", { name: "Compare configurations" });
    await h.user.click(within(form).getByRole("button", { name: "Add configuration" }));

    await h.user.click(within(form).getByRole("button", { name: "Start comparison" }));

    // AI-1136: 10 tasks over 3 configurations: the first 3 cases, each under all 3.
    await within(panel).findByRole("table", { name: "Comparison" });
    const run = (await h.taskEvals.listRecent(5))[0]!;
    expect(new Set(run.cases.map((c) => c.caseId))).toEqual(new Set(["c-1", "c-2", "c-3"]));
    expect(run.cases).toHaveLength(9);
  });

  it("GivenAComparisonStoppedAtTheReserve_ThenItsFiguresSideBySideWithTheReasonAndTaskLinks", async () => {
    const { h } = await modelsPage([]);
    const configurations = [
      configurationOf({ model: "opus", effort: "high" }),
      configurationOf({ model: "sonnet", effort: null }),
    ];
    await h.taskEvals.put(
      taskEvalRun({
        id: "cmp1",
        status: "stopped",
        stopReason: "Stopped at the 80% quota reserve; skipped: b-build",
        configurations,
        cases: [
          result({ configuration: "Opus high", runId: "r1" }),
          result({ configuration: "Sonnet default", runId: "r2", state: "failed" }),
          result({ caseId: "b-build", configuration: "Opus high", runId: null, state: "skipped" }),
          result({ caseId: "b-build", configuration: "Sonnet default", runId: "r4" }),
        ],
        comparison: [
          {
            name: "Opus high",
            cases: 2,
            passed: 1,
            skipped: 1,
            passRate: 100,
            costPerPassedUsd: 0.4125,
            seconds: 754,
          },
          {
            name: "Sonnet default",
            cases: 2,
            passed: 1,
            skipped: 0,
            passRate: 50,
            costPerPassedUsd: 0.2,
            seconds: 45,
          },
        ],
      }),
      null,
    );
    await h.queryClient.invalidateQueries();
    const panel = await panelOf();

    const table = await within(panel).findByRole("table", { name: "Comparison" });
    const row = (name: string) =>
      Array.from(
        within(table).getByRole("rowheader", { name }).closest("tr")!.querySelectorAll("td"),
        (td) => td.textContent,
      );
    expect(row("Pass rate")).toEqual(["100% (1 of 1, 1 skipped)", "50% (1 of 2)"]);
    expect(row("Cost per passed case")).toEqual(["~$0.4125", "~$0.20"]);
    expect(row("Time")).toEqual(["12 min 34 s", "45 s"]);
    expect(row("b-build")).toEqual(["Skipped", "Passed"]);
    expect(
      within(table)
        .getByRole("link", { name: "Failed: agent task for a-build under Sonnet default" })
        .getAttribute("href"),
    ).toBe("/p/p1/runs/r2");
    expect(
      within(panel).getByText(/Stopped at the 80% quota reserve; skipped: b-build/),
    ).toBeTruthy();
  });

  it("GivenTheReadFails_WhenAndyRetries_ThenTheComparisonShows", async () => {
    let fail = true;
    const { h } = await modelsPage([], {
      beforeFetch: async (req) => {
        if (fail && new URL(req.url).pathname === "/api/task-evals") throw new Error("offline");
      },
    });
    await h.taskEvals.put(
      taskEvalRun({
        configurations: [
          configurationOf({ model: "opus", effort: null }),
          configurationOf({ model: "haiku", effort: null }),
        ],
        cases: [
          result({ configuration: "Opus default" }),
          result({ configuration: "Haiku default" }),
        ],
      }),
      null,
    );
    const alerts = await screen.findAllByText("offline", {}, PAGE_LOAD);
    expect(screen.queryByRole("region", { name: "Task evals" })).toBeNull();
    fail = false;
    for (const a of alerts)
      await h.user.click(within(a.closest("[role=alert]")!).getByRole("button", { name: "Retry" }));

    const table = await within(await panelOf()).findByRole("table", { name: "Comparison" });
    expect(within(table).getByRole("columnheader", { name: "Haiku default" })).toBeTruthy();
  });
});

describe("scoreCells", () => {
  it("GivenNoCaseRanOrPassed_ThenItSaysSo", () => {
    expect(
      scoreCells({
        name: "x",
        cases: 2,
        passed: 0,
        skipped: 2,
        passRate: null,
        costPerPassedUsd: null,
        seconds: 0,
      }),
    ).toEqual({ passRate: "No case ran, 2 skipped", costPerPassed: "No case passed", time: "0 s" });
  });
});
