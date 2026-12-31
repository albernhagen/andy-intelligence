import {
  InMemoryCodeHost,
  InMemoryRoutingConfigStore,
  InMemoryRunStore,
  InMemorySystemReviewStore,
  InMemoryWorkTracker,
  type Project,
  type WeeklyReviewOutput,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { RunService } from "./runs";
import { SystemReviewAlertsReader } from "./system-review-alerts";
import { WorkflowExecutor } from "./test-executor";
import { WEEKLY_REVIEW_SKIPS_MAX, startedFromCommit } from "./weekly-review-skip";
import { WeeklyReviewService } from "./weekly-reviews";

const REPO = {
  fullName: "albernhagen/trail-log",
  defaultBranch: "main",
  private: false,
  url: "https://github.com/albernhagen/trail-log",
};
const OWNER = "user:uid-1" as const;
const COMMIT = "a".repeat(40);
const output: WeeklyReviewOutput = {
  summary: "Holds up; one port leaks.",
  notApplicable: null,
  findings: [
    { title: "Firestore types outside the store", severity: "high", evidence: "src/x.ts" },
  ],
};

describe("a week with nothing merged (AI-1508)", () => {
  let now: Date;
  let tracker: InMemoryWorkTracker;
  let runs: InMemoryRunStore;
  let store: InMemorySystemReviewStore;
  let host: InMemoryCodeHost;
  let service: RunService;
  let weekly: WeeklyReviewService;
  let project: Project;

  const make = (over: Partial<ConstructorParameters<typeof WeeklyReviewService>[0]> = {}) =>
    new WeeklyReviewService({
      tracker,
      store,
      runs,
      host,
      start: (p, t, prompt) => service.requestWeeklyReview(p, t, prompt),
      queue: null,
      now: () => now,
      live: ["architecture"],
      ...over,
    });
  const mainAt = (sha: string) => host.branches.set(`${REPO.fullName}#main`, sha);
  const nextWeek = () => {
    now = new Date(now.getTime() + 7 * 86_400_000);
  };
  const activeRun = async () => (await runs.listActive(project.id))[0]!;
  const land = async (runId: string, output: unknown) => {
    const caller = (await runs.get(runId))!.executor!;
    await service.context(runId, caller);
    await service.report(runId, caller, {
      status: "succeeded",
      summary: "done",
      output,
      tokensIn: 1,
      tokensOut: 1,
      costUsd: null,
    });
  };
  const reviewed = async () => {
    expect((await weekly.pass())[0]?.outcome).toBe("started");
    await land((await activeRun()).id, output);
  };

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    now = new Date("2026-12-09T12:00:00.000Z");
    tracker = new InMemoryWorkTracker(() => now);
    runs = new InMemoryRunStore(() => now);
    store = new InMemorySystemReviewStore();
    host = new InMemoryCodeHost([REPO]);
    mainAt(COMMIT);
    project = await tracker.createProject({
      name: "Trail log",
      key: "TRL",
      repos: [REPO.fullName],
    });
    project = await tracker.updateProject(project.id, { runsAtOnce: 4 });
    weekly = make();
    service = new RunService(
      tracker,
      runs,
      new WorkflowExecutor(host),
      () => now,
      null,
      null,
      null,
      new InMemoryRoutingConfigStore(() => now),
      null, // spend gate
      null, // project tasks
      null, // digest summaries
      null, // epic tasks
      null, // verify results
      undefined, // model catalog
      weekly,
    );
  });

  it("GivenTheBranchStillAtTheReviewedCommit_WhenThePassRuns_ThenTheWeekIsSkippedAndNoTaskStarts", async () => {
    await reviewed();
    expect((await store.list(project.id, 10))[0]).toMatchObject({ reviewedCommit: COMMIT });
    nextWeek();

    const [result] = await weekly.pass();

    const reason =
      "No changes this week: the default branch is still at commit aaaaaaa, which the review of 2026-12-09 read.";
    expect(result).toEqual({
      projectId: project.id,
      type: "architecture",
      outcome: "skipped",
      reason,
    });
    expect(await runs.listActive(project.id)).toEqual([]);
    expect(await store.get(project.id, "weekly-architecture-2026-12-14")).toMatchObject({
      verdict: "skipped",
      summary: reason,
      findings: [],
      source: { kind: "weekly_review", week: "2026-12-14", runId: null },
    });
    expect((await weekly.pass())[0]?.outcome).toBe("recorded");
  });

  it("GivenAMergeSinceTheLastReview_WhenThePassRuns_ThenItStarts", async () => {
    await reviewed();
    nextWeek();
    mainAt("b".repeat(40));

    expect((await weekly.pass())[0]?.outcome).toBe("started");
  });

  it("GivenAMergeAfterTheTaskStarted_WhenNextWeekComes_ThenTheReviewRunsAgain", async () => {
    await weekly.pass();
    mainAt("b".repeat(40));
    await land((await activeRun()).id, output);
    nextWeek();

    expect((await weekly.pass())[0]?.outcome).toBe("started");
  });

  it("GivenFourSkippedWeeks_WhenThePassRuns_ThenItRunsAndKeepsRunningUntilAReviewLands", async () => {
    await reviewed();
    for (let i = 0; i < WEEKLY_REVIEW_SKIPS_MAX; i += 1) {
      nextWeek();
      expect((await weekly.pass())[0]?.outcome).toBe("skipped");
    }
    const alerts = new SystemReviewAlertsReader({ tracker, store, runs, now: () => now });
    expect(await alerts.read()).not.toContainEqual(expect.objectContaining({ kind: "stale" }));

    nextWeek();
    expect((await weekly.pass())[0]?.outcome).toBe("started");
    const run = await activeRun();
    // The prompt still carries the last review's findings, not a skipped week's none.
    expect(run.prompt).toContain("Firestore types outside the store");
    await land(run.id, { summary: "no findings key" });

    nextWeek();
    await reviewed();
    nextWeek();
    expect((await weekly.pass())[0]?.outcome).toBe("skipped");
  });

  it("GivenTheHeadCannotBeRead_WhenThePassRuns_ThenTheReviewStarts", async () => {
    await reviewed();
    nextWeek();
    vi.spyOn(host, "branchSha").mockRejectedValue(new Error("GitHub is down"));
    await reviewed();
    // That review recorded no commit, so nothing says the branch is unchanged since it.
    vi.mocked(host.branchSha).mockRestore();
    nextWeek();

    expect((await weekly.pass())[0]?.outcome).toBe("started");
  });

  it("GivenAProjectWithTwoRepos_WhenOnlyTheSecondMoved_ThenTheReviewStarts", async () => {
    const infra = "albernhagen/trail-infra";
    host.branches.set(`${infra}#main`, COMMIT);
    const twoRepos = { ...project, repos: [REPO.fullName, infra] };
    vi.spyOn(tracker, "listProjects").mockResolvedValue([twoRepos]);
    await reviewed();
    expect((await store.list(project.id, 1))[0]).toMatchObject({ reviewedCommit: null });
    nextWeek();
    host.branches.set(`${infra}#main`, "b".repeat(40));

    expect((await weekly.pass())[0]?.outcome).toBe("started");
  });

  it("GivenSeveralTypes_WhenThePassRuns_ThenTheHeadIsReadOncePerProject", async () => {
    const read = vi.spyOn(host, "branchSha");
    weekly = make({ live: ["architecture", "design"] });
    await weekly.pass();

    expect(read).toHaveBeenCalledTimes(1);
  });

  it("GivenASkippedWeek_WhenAndyPressesRunNow_ThenItStartsAndItsResultReplacesTheSkip", async () => {
    await reviewed();
    nextWeek();
    await weekly.pass();

    const fresh = (await tracker.getProject(project.id))!;
    const { runId } = await weekly.runNow(fresh, "architecture", OWNER);
    await land(runId!, output);

    expect(await store.get(project.id, "weekly-architecture-2026-12-14")).toMatchObject({
      verdict: "concerns",
      reviewedCommit: COMMIT,
    });
  });

  it("GivenAResultThatLandsDuringTheCheck_WhenTheWeekWouldBeSkipped_ThenTheResultStays", async () => {
    await reviewed();
    nextWeek();
    const landed = {
      ...(await store.list(project.id, 1))[0]!,
      id: "weekly-architecture-2026-12-14",
    };
    const branchSha = host.branchSha.bind(host);
    vi.spyOn(host, "branchSha").mockImplementation(async (repo, branch) => {
      await store.put(landed);
      return branchSha(repo, branch);
    });

    expect((await weekly.pass())[0]?.outcome).toBe("recorded");
    expect(await store.get(project.id, landed.id)).toEqual(landed);
  });

  it("GivenADesignWithNoWebUi_WhenASkippedWeekCameBetween_ThenTheNotApplicableWeekStillCarriesOn", async () => {
    weekly = make({ live: ["design"] });
    await weekly.pass();
    const none = { summary: "None.", notApplicable: "no web UI", findings: [] };
    await weekly.applyRun(await activeRun(), none);
    await runs.update((await activeRun()).id, { status: "succeeded" }, ["queued", "running"]);
    nextWeek();
    expect((await weekly.pass())[0]?.outcome).toBe("skipped");
    nextWeek();
    mainAt("b".repeat(40));

    expect((await weekly.pass())[0]).toMatchObject({
      outcome: "not_applicable",
      reason: "no web UI",
    });
  });

  it("GivenAPromptWithNoReadableCommit_WhenReadBack_ThenNone", () => {
    const prompt = (data: string) => `x\n<review-data>\n${data}\n</review-data>`;
    expect(startedFromCommit(prompt(`{"commit":"${COMMIT}"}`))).toBe(COMMIT);
    expect(startedFromCommit(prompt('{"commit":"main"}'))).toBeNull();
    expect(startedFromCommit(prompt('{"commit":"cut o'))).toBeNull();
    expect(startedFromCommit(null)).toBeNull();
  });
});
