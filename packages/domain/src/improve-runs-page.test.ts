import {
  IMPROVE_RUN_READ_LIMITS,
  ImproveProblem,
  InMemoryImproveRunStore,
  InMemoryWorkTracker,
} from "@andy/contracts";
import { improveRunFixture } from "@andy/contracts/testing";
import { describe, expect, it } from "vitest";
import { ImproveRunsPage } from "./improve-runs-page";

const problem = ImproveProblem.parse({
  source: "failure_causes",
  key: "timeout",
  title: "Build tasks time out",
  evidence: "7 timeouts in 2 weeks: AI-1, AI-2",
  change: "adds a check that fails on a missing timeout",
  expectedSignal: "fewer timeout failures",
});

/** Mondays going back from 2026-12-21, one per week. */
const weeks = (n: number) =>
  Array.from({ length: n }, (_, i) =>
    new Date(Date.UTC(2026, 11, 21 - 7 * i)).toISOString().slice(0, 10),
  );

async function setup() {
  const tracker = new InMemoryWorkTracker();
  const store = new InMemoryImproveRunStore();
  const ai = await tracker.createProject({ name: "Andy Intelligence", key: "AI", repos: [] });
  const other = await tracker.createProject({ name: "Trail log", key: "TRL", repos: [] });
  return { tracker, store, ai, other, page: new ImproveRunsPage(store, tracker) };
}

describe("ImproveRunsPage", () => {
  it("GivenNoRuns_WhenReadForAProject_ThenEmptyAndNoMore", async () => {
    const { page, ai } = await setup();
    expect(await page.project(ai.id)).toEqual({
      projectId: ai.id,
      projectKey: "AI",
      projectName: "Andy Intelligence",
      runs: [],
      more: false,
    });
  });

  it("GivenARunWithAnOpenedPr_WhenRead_ThenItsProblemEvidenceAndPrLinkShow", async () => {
    const { page, store, ai } = await setup();
    await store.put(
      improveRunFixture({
        projectId: ai.id,
        problems: [
          { ...problem, pullRequest: { repo: "albernhagen/andy-intelligence", number: 42 } },
          { ...problem, key: "checks_failed" },
        ],
      }),
    );
    const [run] = (await page.project(ai.id)).runs;
    expect(run?.problems[0]).toMatchObject({
      evidence: problem.evidence,
      pullRequest: {
        repo: "albernhagen/andy-intelligence",
        number: 42,
        url: "https://github.com/albernhagen/andy-intelligence/pull/42",
      },
    });
    expect(run?.problems[1]?.pullRequest).toBeNull();
  });

  it("GivenMoreRunsThanTheCap_WhenRead_ThenNewestFirstCappedAndMoreIsSaid", async () => {
    const { page, store, ai } = await setup();
    const all = weeks(IMPROVE_RUN_READ_LIMITS.project + 2);
    for (const week of all) await store.put(improveRunFixture({ projectId: ai.id, week }));
    const read = await page.project(ai.id);
    expect(read.runs.map((r) => r.week)).toEqual(all.slice(0, IMPROVE_RUN_READ_LIMITS.project));
    expect(read.more).toBe(true);
  });

  it("GivenAnUnknownProject_WhenRead_ThenNotFound", async () => {
    const { page } = await setup();
    await expect(page.project("nope")).rejects.toThrow("no project nope");
  });

  it("GivenAllProjects_WhenRead_ThenOnlyReadableProjectsAndThePerProjectCap", async () => {
    const { page, store, ai, other } = await setup();
    for (const week of weeks(IMPROVE_RUN_READ_LIMITS.allProjects + 1))
      await store.put(improveRunFixture({ projectId: ai.id, week }));
    await store.put(improveRunFixture({ projectId: other.id }));
    const read = await page.all(async (id) => id === ai.id);
    expect(read.map((p) => p.projectId)).toEqual([ai.id]);
    expect(read[0]?.runs).toHaveLength(IMPROVE_RUN_READ_LIMITS.allProjects);
    expect(read[0]?.more).toBe(true);
  });
});
