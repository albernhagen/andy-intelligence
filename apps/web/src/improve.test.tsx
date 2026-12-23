import { describe, expect, it } from "vitest";
import { screen, within } from "@testing-library/react";
import { ImproveProblem } from "@andy/contracts";
import { improveRunFixture } from "@andy/contracts/testing";
import { PAGE_LOAD, renderApp } from "@/test/harness";

/** AI-1119: Insights' Improve view, over the real API in-process. */

const problem = (key: string, title: string, pr: number | null) =>
  ImproveProblem.parse({
    source: "failure_causes",
    key,
    title,
    evidence: `Evidence for ${title}`,
    change: "adds a check",
    expectedSignal: "fewer failures",
    pullRequest: pr === null ? null : { repo: "albernhagen/andy-intelligence", number: pr },
  });

async function withProjects(path: string) {
  const h = renderApp("/projects");
  const ai = await h.tracker.createProject({ name: "Andy Intelligence", key: "AI" });
  const trl = await h.tracker.createProject({ name: "Trail log", key: "TRL" });
  return { h, ai, trl, open: () => h.router.navigate({ href: path }) };
}

describe("Insights: Improve (AI-1119)", () => {
  it("GivenTwoRuns_WhenTheProjectViewOpens_ThenNewestFirstWithProblemsEvidenceAndPrLinks", async () => {
    const { h, ai, open } = await withProjects("/p/ai/insights/improve");
    await h.improveRuns.put(
      improveRunFixture({
        projectId: ai.id,
        week: "2026-12-14",
        problems: [problem("timeout", "Build tasks time out", 41)],
      }),
    );
    await h.improveRuns.put(
      improveRunFixture({
        projectId: ai.id,
        week: "2026-12-21",
        problems: [problem("missing_tool", "A tool is missing", 42), problem("x", "No PR", null)],
      }),
    );
    await open();

    const list = await screen.findByRole(
      "list",
      { name: "Andy Intelligence Improve runs" },
      PAGE_LOAD,
    );
    const weeks = within(list)
      .getAllByRole("heading", { level: 4 })
      .map((h4) => h4.textContent);
    expect(weeks).toEqual(["Week of 2026-12-21", "Week of 2026-12-14"]);
    expect(screen.getByText("Evidence for A tool is missing")).toBeTruthy();
    expect(screen.getByRole("link", { name: "PR #42" }).getAttribute("href")).toBe(
      "https://github.com/albernhagen/andy-intelligence/pull/42",
    );
    expect(screen.getByRole("link", { name: "PR #41" })).toBeTruthy();
    const views = screen.getByRole("navigation", { name: "Insights views" });
    expect(within(views).getByRole("link", { name: "Improve" }).getAttribute("aria-current")).toBe(
      "page",
    );
  });

  it("GivenNoRuns_WhenTheViewOpens_ThenItSaysNoRunHasHappenedYet", async () => {
    const { open } = await withProjects("/p/ai/insights/improve");
    await open();
    expect(
      await screen.findByText("No Improve run has happened yet.", undefined, PAGE_LOAD),
    ).toBeTruthy();
  });

  it("GivenAllProjects_WhenTheViewOpens_ThenEachProjectWithRunsIsListed", async () => {
    const { h, ai, trl, open } = await withProjects("/all/insights/improve");
    await h.improveRuns.put(improveRunFixture({ projectId: ai.id }));
    await h.improveRuns.put(
      improveRunFixture({ projectId: trl.id, problems: [problem("t", "Trail problem", 7)] }),
    );
    await open();
    expect(
      await screen.findByRole("list", { name: "Trail log Improve runs" }, PAGE_LOAD),
    ).toBeTruthy();
    expect(screen.getByRole("list", { name: "Andy Intelligence Improve runs" })).toBeTruthy();
    expect(screen.getByText("Trail problem")).toBeTruthy();
  });
});
