import { describe, expect, it, vi } from "vitest";
import {
  InMemoryImproveRunStore,
  type ImproveRun,
  type Project,
  type Run,
  type RunStore,
} from "@andy/contracts";
import { IMPROVE_STARTS_PER_PASS, ImproveService, improveProblems } from "./improve-weekly";

const NOW = new Date("2026-12-23T12:00:00.000Z");
const WEEK = "2026-12-21";

const project = (id: string, over: Partial<Project> = {}) =>
  ({
    id,
    key: id.toUpperCase(),
    name: id,
    enabled: true,
    paused: false,
    repos: [`o/${id}`],
    ...over,
  }) as unknown as Project;

const run = (over: Partial<Run> = {}) =>
  ({
    id: "r1",
    projectId: "p",
    step: "improve",
    status: "running",
    createdAt: NOW.toISOString(),
    blockers: [],
    ...over,
  }) as unknown as Run;

const fix = (n: number, over: Record<string, unknown> = {}) => ({
  source: "failure_causes",
  key: `timeout-${n}`,
  title: `Fix ${n}`,
  evidence: "4 build tasks timed out",
  change: "adds a check",
  expectedSignal: "fewer timeout failures",
  scope: "project",
  paths: ["src/check.ts"],
  ...over,
});

function setup(
  opts: {
    projects?: Project[];
    start?: (projectId: string, prompt: string) => Promise<Run>;
    ended?: { runs: Run[]; complete: boolean };
    active?: Run[];
  } = {},
) {
  const store = new InMemoryImproveRunStore();
  const projects = opts.projects ?? [project("p")];
  const start = vi.fn(opts.start ?? ((projectId: string) => Promise.resolve(run({ projectId }))));
  const runs: Pick<RunStore, "listActive" | "listEndedBetween"> = {
    listActive: () => Promise.resolve(opts.active ?? []),
    listEndedBetween: () => Promise.resolve(opts.ended ?? { runs: [], complete: true }),
  };
  const service = new ImproveService({
    tracker: {
      listProjects: () => Promise.resolve(projects),
      getProject: (id: string) => Promise.resolve(projects.find((p) => p.id === id) ?? null),
    },
    store,
    runs,
    reviews: null,
    start,
    now: () => NOW,
    platformRepo: "o/platform",
  });
  return { service, store, start };
}

describe("ImproveService.pass", () => {
  it("GivenAProjectWithNoRunThisWeek_WhenThePassRuns_ThenOneTaskStartsAndTheWeekIsRecorded", async () => {
    const { service, store, start } = setup();
    const results = await service.pass();
    expect(results).toEqual([{ projectId: "p", outcome: "started", runId: "r1" }]);
    expect(start).toHaveBeenCalledTimes(1);
    expect(start.mock.calls[0]?.[1]).toContain("<improve-data>");
    expect(await store.get("p", WEEK)).toMatchObject({ outcome: "started", runId: "r1" });
    // A second pass the same week starts nothing.
    expect(await service.pass()).toEqual([{ projectId: "p", outcome: "recorded" }]);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("GivenTheDialOrACapRefuses_WhenThePassRuns_ThenTheWeekIsSkippedWithTheReason", async () => {
    const { service, store, start } = setup({
      start: () => Promise.reject(new Error("project P is at its agent-tasks-at-once dial")),
    });
    expect((await service.pass())[0]).toMatchObject({ outcome: "skipped" });
    expect(await store.get("p", WEEK)).toMatchObject({
      outcome: "skipped",
      reason: "project P is at its agent-tasks-at-once dial",
      runId: null,
    });
    await service.pass();
    expect(start).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["paused", { paused: true }, "auto-build is paused"],
    ["disabled", { enabled: false }, "the project is disabled"],
    ["repo-less", { repos: [] }, "the project has no repo"],
  ])(
    "GivenA%sProject_WhenThePassRuns_ThenNothingStartsAndTheSkipIsRecorded",
    async (_name, over, reason) => {
      const { service, store, start } = setup({ projects: [project("p", over)] });
      expect((await service.pass())[0]).toMatchObject({ outcome: "skipped", reason });
      expect(start).not.toHaveBeenCalled();
      expect(await store.get("p", WEEK)).toMatchObject({ outcome: "skipped", reason });
    },
  );

  it("GivenTheWeeksRunsCantBeCounted_WhenThePassRuns_ThenNoneStartsAndNothingIsRecorded", async () => {
    const { service, store, start } = setup({ ended: { runs: [], complete: false } });
    expect((await service.pass())[0]).toMatchObject({ outcome: "unreadable" });
    expect(start).not.toHaveBeenCalled();
    expect(await store.get("p", WEEK)).toBeNull();
  });

  it("GivenTheRecordCantBeRead_WhenThePassRuns_ThenNoneStarts", async () => {
    const { service, store, start } = setup();
    vi.spyOn(store, "get").mockRejectedValue(new Error("down"));
    expect((await service.pass())[0]).toMatchObject({ outcome: "unreadable" });
    expect(start).not.toHaveBeenCalled();
  });

  it("GivenAnImproveTaskStartedThisWeek_WhenThePassRuns_ThenNoneStarts", async () => {
    const { service, start } = setup({
      ended: { runs: [run({ status: "failed" })], complete: true },
    });
    expect((await service.pass())[0]).toMatchObject({ outcome: "recorded" });
    expect(start).not.toHaveBeenCalled();
  });

  it("GivenMoreProjectsThanThePassCap_WhenThePassRuns_ThenTheRestWaitForTheNextPass", async () => {
    const projects = Array.from({ length: IMPROVE_STARTS_PER_PASS + 1 }, (_, i) =>
      project(`p${i}`),
    );
    const { service, start } = setup({ projects });
    const results = await service.pass();
    expect(start).toHaveBeenCalledTimes(IMPROVE_STARTS_PER_PASS);
    expect(results.at(-1)).toMatchObject({ outcome: "pass_cap" });
  });

  it("GivenFailedRunsLastWeek_WhenThePassRuns_ThenThePromptRanksTheirCauses", async () => {
    const failed = run({
      id: "old",
      step: "build",
      status: "failed",
      createdAt: "2026-12-16T00:00:00.000Z",
      failure: { cause: "timeout", evidence: "x", platform: false },
    });
    const { service, store, start } = setup({ ended: { runs: [failed, failed], complete: true } });
    await service.pass();
    expect(start.mock.calls[0]?.[1]).toContain(
      '"problems":[{"source":"failure_causes","key":"timeout","count":2}]',
    );
    expect((await store.get("p", WEEK))?.inputs).toContainEqual({
      kind: "failure_causes",
      items: 2,
      complete: true,
    });
  });
});

describe("ImproveService.applyRun", () => {
  async function started() {
    const ctx = setup();
    await ctx.service.pass();
    return ctx;
  }

  it("GivenAValidResult_WhenApplied_ThenTheFixesAreStoredWithTheirRepoAndKeptPaths", async () => {
    const { service, store } = await started();
    const applied = await service.applyRun(run({ projectId: "p" }), {
      fixes: [
        fix(1),
        fix(2, { scope: "platform", paths: ["platform/procedures/build.md", "docs/x.md"] }),
      ],
    });
    expect(applied).toHaveProperty("summary");
    const stored = (await store.get("p", WEEK)) as ImproveRun;
    expect(stored.outcome).toBe("recorded");
    expect(stored.problems.map((p) => [p.repo, p.keptPaths])).toEqual([
      ["o/p", []],
      ["o/platform", ["platform/procedures/build.md"]],
    ]);
  });

  it("GivenMoreThanThreeFixes_WhenApplied_ThenTheRunFailsAndNothingIsStored", async () => {
    const { service, store } = await started();
    const applied = await service.applyRun(run({ projectId: "p" }), {
      fixes: [fix(1), fix(2), fix(3), fix(4)],
    });
    expect(applied).toHaveProperty("error");
    const stored = (await store.get("p", WEEK)) as ImproveRun;
    expect(stored.outcome).toBe("failed");
    expect(stored.problems).toEqual([]);
  });

  it("GivenAResultThatFailsItsSchema_WhenApplied_ThenTheRunFails", async () => {
    const { service, store } = await started();
    const applied = await service.applyRun(run({ projectId: "p" }), {
      fixes: [fix(1, { paths: ["../secrets"] })],
    });
    expect(applied).toHaveProperty("error");
    expect((await store.get("p", WEEK))?.outcome).toBe("failed");
  });

  it("GivenATaskThatFailed_WhenEnded_ThenTheWeekIsRecordedAsFailed", async () => {
    const { service, store } = await started();
    await service.ended(run({ projectId: "p", status: "failed" }), "timed out");
    expect(await store.get("p", WEEK)).toMatchObject({ outcome: "failed", reason: "timed out" });
  });

  it("GivenATaskThatIsntTheWeeksOwn_WhenApplied_ThenNothingIsRecorded", async () => {
    const { service, store } = await started();
    const applied = await service.applyRun(run({ id: "other", projectId: "p" }), { fixes: [] });
    expect(applied).toHaveProperty("error");
    expect((await store.get("p", WEEK))?.outcome).toBe("started");
  });
});

describe("improveProblems", () => {
  it("GivenAProjectFix_WhenMapped_ThenItGoesToTheProjectRepoAndAKeptPathMeansAndyMerges", () => {
    const [p] = improveProblems(
      { fixes: [fix(1, { paths: [".github/workflows/ci.yml"] })] } as never,
      { project: "o/p", platform: "o/platform" },
    );
    expect(p).toMatchObject({ repo: "o/p", keptPaths: [".github/workflows/ci.yml"] });
  });
});
