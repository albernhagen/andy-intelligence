import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  InMemoryImproveRunStore,
  type ImproveRun,
  type Project,
  type Run,
  type RunStore,
} from "@andy/contracts";
import {
  IMPROVE_STARTS_PER_PASS,
  ImproveService,
  improveProblems,
  shareImproveFixes,
  withPullRequests,
} from "./improve-weekly";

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
    reviews?: ConstructorParameters<typeof ImproveService>[0]["reviews"];
    now?: Date;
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
    reviews: opts.reviews ?? null,
    start,
    now: () => opts.now ?? NOW,
    platformRepo: "o/platform",
  });
  return { service, store, start, runs, projects };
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

  it("GivenBlockersAndOpenWeeklyReviewFindings_WhenThePassRuns_ThenBothAreInputs", async () => {
    const blocked = run({
      id: "old",
      step: "build",
      status: "succeeded",
      createdAt: "2026-12-16T00:00:00.000Z",
      blockers: [{ kind: "missing_tool", detail: "no terraform" }] as Run["blockers"],
    });
    const reviewRuns = [
      {
        type: "architecture",
        source: { kind: "weekly_review" },
        findings: [
          { id: "f1", status: "open" },
          { id: "f2", status: "accepted" },
        ],
      },
      { type: "design", source: { kind: "on_demand" }, findings: [{ id: "f3", status: "open" }] },
    ];
    const { service, store, start } = setup({
      ended: { runs: [blocked], complete: true },
      reviews: { list: () => Promise.resolve(reviewRuns as never) },
    });
    await service.pass();
    const prompt = start.mock.calls[0]?.[1] ?? "";
    expect(prompt).toContain('{"source":"blockers","key":"missing_tool","count":1}');
    expect(prompt).toContain('"key":"architecture:f1"');
    expect(prompt).not.toContain("design:f3");
    expect((await store.get("p", WEEK))?.inputs).toEqual([
      { kind: "failure_causes", items: 0, complete: true },
      { kind: "blockers", items: 1, complete: true },
      { kind: "weekly_review_findings", items: 1, complete: true },
    ]);
  });

  it("GivenTheReviewFindingsCantBeRead_WhenThePassRuns_ThenTheTaskStillStartsWithoutThem", async () => {
    const { service, store } = setup({
      reviews: { list: () => Promise.reject(new Error("down")) },
    });
    expect((await service.pass())[0]).toMatchObject({ outcome: "started" });
    expect((await store.get("p", WEEK))?.inputs.map((i) => i.kind)).toEqual([
      "failure_causes",
      "blockers",
    ]);
  });

  it("GivenAnImproveTaskInFlight_WhenThePassRuns_ThenNoneStarts", async () => {
    const { service, start } = setup({ active: [run({ status: "running" })] });
    expect((await service.pass())[0]).toMatchObject({ outcome: "recorded" });
    expect(start).not.toHaveBeenCalled();
  });

  it("GivenTheActiveRunsCantBeRead_WhenThePassRuns_ThenNoneStarts", async () => {
    const { service, runs, start } = setup();
    vi.spyOn(runs, "listActive").mockRejectedValue(new Error("down"));
    expect((await service.pass())[0]).toMatchObject({ outcome: "unreadable", reason: "down" });
    expect(start).not.toHaveBeenCalled();
  });

  it("GivenTheProjectsCantBeListed_WhenThePassRuns_ThenItReturnsNothing", async () => {
    const service = new ImproveService({
      tracker: {
        listProjects: () => Promise.reject(new Error("down")),
        getProject: () => Promise.resolve(null),
      },
      store: new InMemoryImproveRunStore(),
      runs: { listActive: vi.fn(), listEndedBetween: vi.fn() },
      reviews: null,
      start: vi.fn(),
      now: () => NOW,
    });
    expect(await service.pass()).toEqual([]);
  });

  it("GivenTheWeekCantBeClaimed_WhenThePassRuns_ThenThatProjectErrorsAndTheNextPassRetries", async () => {
    const { service, store, start } = setup();
    vi.spyOn(store, "create").mockRejectedValueOnce(new Error("write failed"));
    expect((await service.pass())[0]).toMatchObject({ outcome: "error", reason: "write failed" });
    expect(start).not.toHaveBeenCalled();
    expect((await service.pass())[0]).toMatchObject({ outcome: "started" });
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

  it("GivenTheWeekReadFails_WhenATaskEnds_ThenItDoesNotThrow", async () => {
    const { service, store } = await started();
    vi.spyOn(store, "get").mockRejectedValue(new Error("down"));
    await expect(service.ended(run({ projectId: "p" }), "timed out")).resolves.toBeUndefined();
  });

  it("GivenTheProjectLostItsRepo_WhenApplied_ThenTheWeekFails", async () => {
    const { service, store, projects } = await started();
    (projects[0] as { repos: string[] }).repos = [];
    const applied = await service.applyRun(run({ projectId: "p" }), { fixes: [fix(1)] });
    expect(applied).toEqual({ error: "the project has no repo; nothing was recorded" });
    expect((await store.get("p", WEEK))?.outcome).toBe("failed");
  });

  it("GivenATaskCreatedJustAfterTheWeekTurned_WhenApplied_ThenTheClaimedWeekIsFound", async () => {
    const { service, store } = setup({ now: new Date("2026-12-27T23:59:59.900Z") });
    await service.pass();
    const applied = await service.applyRun(
      run({ projectId: "p", createdAt: "2026-12-28T00:00:00.100Z" }),
      { fixes: [fix(1)] },
    );
    expect(applied).toHaveProperty("summary");
    expect((await store.get("p", WEEK))?.outcome).toBe("recorded");
  });

  it("GivenATaskThatIsntTheWeeksOwn_WhenApplied_ThenNothingIsRecorded", async () => {
    const { service, store } = await started();
    const applied = await service.applyRun(run({ id: "other", projectId: "p" }), { fixes: [] });
    expect(applied).toHaveProperty("error");
    expect((await store.get("p", WEEK))?.outcome).toBe("started");
  });
});

describe("the improve step's files on the executor", () => {
  const read = (name: string) =>
    readFileSync(new URL(`../../../platform/procedures/${name}`, import.meta.url), "utf8");

  // The executor loads `<step>.md` and `<step>.schema.json` and passes the schema as
  // `--json-schema '<compact JSON>'` (scripts/executor-procedure.mjs): it must be a JSON object
  // with no single quote, or the week's task fails at start.
  it("GivenTheImproveStep_WhenItsFilesAreLoaded_ThenTheyMakeValidExecutorArgs", () => {
    expect(read("improve.md")).toMatch(/^# \/improve /);
    const schema: unknown = JSON.parse(read("improve.schema.json"));
    expect(schema).toMatchObject({ type: "object" });
    expect(JSON.stringify(schema)).not.toContain("'");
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

describe("withPullRequests (AI-1189)", () => {
  it("GivenAFixDroppedAsCovered_WhenPrsAreMatched_ThenEachKeepsItsOwnPlace", () => {
    const all = [fix(1), fix(2), fix(3)] as never[];
    const kept = [all[0], all[2]] as never[];
    const problems = improveProblems(
      { fixes: kept },
      {
        project: "o/p",
        platform: "o/platform",
      },
    );
    const prs = [
      { fix: 1, number: 21 },
      { fix: 2, number: 22 },
      { fix: 3, number: 23 },
    ];
    expect(withPullRequests(all, kept, problems, prs, "o/p").map((p) => p.pullRequest)).toEqual([
      { repo: "o/p", number: 21 },
      { repo: "o/p", number: 23 },
    ]);
  });

  it("GivenAFixForAnotherRepo_WhenPrsAreMatched_ThenNoPrIsRecordedOnIt", () => {
    const all = [fix(1, { scope: "platform" })] as never[];
    const problems = improveProblems(
      { fixes: all },
      {
        project: "o/p",
        platform: "o/platform",
      },
    );
    expect(withPullRequests(all, all, problems, [{ fix: 1, number: 5 }], "o/p")[0]).toMatchObject({
      pullRequest: null,
    });
  });
});

describe("shareImproveFixes (AI-948)", () => {
  const pr = { repo: "o/platform", number: 5 };
  const other = (
    scope: "platform" | "project",
    key = "timeout-1",
    over: Record<string, unknown> = {},
  ) => ({ source: "failure_causes" as const, key, scope, pullRequest: pr, ...over }) as never;
  const mine = (over: Record<string, unknown> = {}) => fix(1, over) as never;

  it("GivenAnotherProjectHasThePlatformFixWithAPr_WhenSharing_ThenThisFixIsDropped", () => {
    const r = shareImproveFixes([mine(), mine({ scope: "platform" })], [other("platform")]);
    expect(r).toEqual({ fixes: [], covered: ["timeout-1", "timeout-1"] });
  });

  it("GivenTheOtherPlatformFixHasNoPr_WhenSharing_ThenThisFixIsKept", () => {
    const r = shareImproveFixes([mine()], [other("platform", "timeout-1", { pullRequest: null })]);
    expect(r.fixes).toEqual([mine()]);
  });

  it("GivenTheOtherPrWasClosedUnmerged_WhenSharing_ThenItStillCounts_KnownGap", () => {
    // A record holds only repo and number, not the PR's state, so a closed PR is still cover.
    const r = shareImproveFixes([mine()], [other("platform", "timeout-1", { pullRequest: pr })]);
    expect(r.covered).toEqual(["timeout-1"]);
  });

  it("GivenASourceWithProjectSpecificKeys_WhenSharing_ThenThisFixIsKept", () => {
    const r = shareImproveFixes(
      [mine({ source: "weekly_review_findings" })],
      [other("platform", "timeout-1", { source: "weekly_review_findings" })],
    );
    expect(r.fixes).toHaveLength(1);
  });

  it("GivenAnotherProjectHasAProjectFix_WhenSharing_ThenThisFixIsUnchanged", () => {
    const r = shareImproveFixes([mine()], [other("project")]);
    expect(r.fixes).toEqual([mine()]);
  });

  it("GivenNoOtherProjectSawIt_WhenSharing_ThenTheFixIsUnchanged", () => {
    const r = shareImproveFixes([mine()], [other("platform", "other-key")]);
    expect(r.fixes).toEqual([mine()]);
    expect(r.covered).toEqual([]);
  });
});

describe("ImproveService.applyRun across projects (AI-948)", () => {
  it("GivenTheSameProblemInTwoProjects_WhenBothApply_ThenOnlyOnePlatformFixIsStored", async () => {
    const ctx = setup({ projects: [project("p"), project("q")] });
    await ctx.service.pass();
    const a = await ctx.service.applyRun(run({ id: "r1", projectId: "p" }), {
      fixes: [fix(1, { scope: "platform" })],
    });
    expect(a).toHaveProperty("summary");
    const stored = (await ctx.store.get("p", WEEK)) as ImproveRun;
    await ctx.store.put({
      ...stored,
      problems: stored.problems.map((x) => ({
        ...x,
        pullRequest: { repo: "o/platform", number: 5 },
      })),
    });
    const b = await ctx.service.applyRun(run({ id: "r1", projectId: "q" }), { fixes: [fix(1)] });
    expect((b as { summary: string }).summary).toContain("Already a platform fix");
    const p = (await ctx.store.get("p", WEEK)) as ImproveRun;
    const q = (await ctx.store.get("q", WEEK)) as ImproveRun;
    expect(p.problems.map((x) => [x.scope, x.repo])).toEqual([["platform", "o/platform"]]);
    expect(q.problems).toEqual([]);
  });

  it("GivenOtherProjectsCantBeRead_WhenApplied_ThenTheFixIsStoredAsGiven", async () => {
    const ctx = setup({ projects: [project("p"), project("q")] });
    await ctx.service.pass();
    vi.spyOn(ctx.store, "list").mockRejectedValue(new Error("down"));
    await ctx.service.applyRun(run({ id: "r1", projectId: "p" }), { fixes: [fix(1)] });
    expect(((await ctx.store.get("p", WEEK)) as ImproveRun).problems).toHaveLength(1);
  });
});
