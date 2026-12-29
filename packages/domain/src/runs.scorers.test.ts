import {
  InMemoryCodeHost,
  InMemoryRunStore,
  InMemoryWorkTracker,
  Project,
  RunContextResponse,
  RunReportRequest,
  SCORER_TASKS_DAILY_CAP,
  ScorerGrade,
  type Run,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { RunService } from "./runs";
import {
  decideScorerSampling,
  scorerGradesOf,
  scorerSampleRateOf,
  scorersForStep,
} from "./runs/scorer-sampling";
import { WorkflowExecutor, buildOutput } from "./test-executor";

const REPO = {
  fullName: "albernhagen/andy-intelligence",
  defaultBranch: "main",
  private: false,
  url: "https://github.com/albernhagen/andy-intelligence",
};
const NOW = new Date("2026-12-26T12:00:00.000Z");

const grade = (scorer: ScorerGrade["scorer"], extra: Partial<ScorerGrade> = {}): ScorerGrade => ({
  scorer,
  label: "good",
  score: 0.8,
  passMark: 0.7,
  passed: true,
  reasoning: "Small diff, tests added.",
  ...extra,
});

describe("AI-1256: scorer contracts", () => {
  it("GivenAScoreOutside0To1OrLongReasoning_WhenParsed_ThenRejected", () => {
    expect(ScorerGrade.safeParse(grade("efficiency")).success).toBe(true);
    expect(ScorerGrade.safeParse(grade("efficiency", { score: 1.01 })).success).toBe(false);
    expect(ScorerGrade.safeParse(grade("efficiency", { score: -0.1 })).success).toBe(false);
    expect(ScorerGrade.safeParse(grade("efficiency", { reasoning: "x".repeat(501) })).success).toBe(
      false,
    );
    expect(ScorerGrade.safeParse(grade("efficiency", { reasoning: "x".repeat(500) })).success).toBe(
      true,
    );
  });

  it("GivenAProjectWithNoSetting_WhenParsed_ThenTheSampleRateIs25", () => {
    const stored = new InMemoryWorkTracker(() => NOW);
    return stored.createProject({ name: "AI", key: "AI", repos: [REPO.fullName] }).then((p) => {
      const { scorerSampleRate: _drop, ...older } = p;
      expect(Project.parse(older).scorerSampleRate).toBe(25);
      expect(scorerSampleRateOf({})).toBe(25);
      expect(Project.safeParse({ ...p, scorerSampleRate: 101 }).success).toBe(false);
    });
  });

  it("GivenAReportOrContextWithoutTheScorerFields_WhenParsed_ThenTheyStillParse", () => {
    expect(
      RunReportRequest.safeParse({
        status: "succeeded",
        summary: null,
        tokensIn: null,
        tokensOut: null,
        costUsd: null,
      }).success,
    ).toBe(true);
    expect(
      RunContextResponse.shape.scorers.safeParse({
        sampled: true,
        scorers: ["efficiency"],
        capped: false,
      }).success,
    ).toBe(true);
  });
});

describe("AI-1256: the sampling decision", () => {
  const decide = (rate: number, roll: number, scored: number | null = 0) =>
    decideScorerSampling({
      step: "build",
      rate,
      random: () => roll,
      scoredToday: async () => scored,
    });

  it("GivenRate0_WhenATaskStarts_ThenNeverSampled", async () => {
    await expect(decide(0, 0)).resolves.toEqual({ sampled: false, scorers: [], capped: false });
  });

  it("GivenRate100_WhenATaskStarts_ThenAlwaysSampledWithItsStepsScorers", async () => {
    await expect(decide(100, 0.9999)).resolves.toEqual({
      sampled: true,
      scorers: ["code_quality", "efficiency", "procedure_compliance"],
      capped: false,
    });
  });

  it("GivenAnInjectedRoll_WhenBelowOrAtTheRate_ThenSampledOnlyBelow", async () => {
    expect((await decide(25, 0.24)).sampled).toBe(true);
    expect((await decide(25, 0.25)).sampled).toBe(false);
  });

  it("GivenTheCapReachedOrUncounted_WhenSampled_ThenNoScorersAndCapped", async () => {
    await expect(decide(100, 0, SCORER_TASKS_DAILY_CAP)).resolves.toEqual({
      sampled: true,
      scorers: [],
      capped: true,
    });
    expect((await decide(100, 0, null)).capped).toBe(true);
    expect((await decide(100, 0, SCORER_TASKS_DAILY_CAP - 1)).capped).toBe(false);
  });

  it("GivenEachStep_WhenItsScorersAreListed_ThenCodeQualityOnlyForBuildAndFix", () => {
    expect(scorersForStep("fix")).toContain("code_quality");
    expect(scorersForStep("refine")).toEqual(["efficiency", "procedure_compliance"]);
    expect(scorersForStep("review")).toEqual(["efficiency", "procedure_compliance"]);
  });
});

describe("AI-1256: RunService sampling at task start", () => {
  let tracker: InMemoryWorkTracker;
  let runs: InMemoryRunStore;
  let service: RunService;
  let projectId: string;

  const readyTicket = async () => {
    const t = await tracker.createTicket(
      projectId,
      {
        type: "feature",
        title: "Board",
        body: "Andy can't see his tickets.",
        acceptanceCriteria: ["WHEN Andy opens the board THE SYSTEM SHALL list his tickets"],
        size: "S",
        sizeReason: "one screen",
      },
      "andy",
    );
    return tracker.updateTicket(
      projectId,
      t.id,
      { stage: { to: "ready", forced: false, reason: null } },
      "andy",
    );
  };
  const startBuild = async () => {
    const run = await service.start(projectId, (await readyTicket()).id, "build");
    const context = await service.context(run.id, run.executor!);
    return { run: (await runs.get(run.id))!, context };
  };
  /** A finished task in the last day that was given scorers. */
  const scoredBefore = async (like: Run) => {
    const r = await runs.create({
      projectId,
      ticketId: null,
      step: "refine",
      route: like.route,
      tier: null,
    });
    await runs.update(
      r.id,
      {
        status: "succeeded",
        endedAt: new Date(NOW.getTime() - 3_600_000).toISOString(),
        scorerSampling: { sampled: true, scorers: ["efficiency"], capped: false },
      },
      ["queued"],
    );
  };

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    tracker = new InMemoryWorkTracker(() => NOW);
    runs = new InMemoryRunStore(() => NOW);
    service = new RunService(
      tracker,
      runs,
      new WorkflowExecutor(new InMemoryCodeHost([REPO])),
      () => NOW,
    );
    projectId = (await tracker.createProject({ name: "AI", key: "AI", repos: [REPO.fullName] })).id;
    await tracker.updateProject(projectId, { buildEnabled: true });
  });

  it("GivenTheDefaultRateAndALowRoll_WhenABuildStarts_ThenTheRunAndItsContextCarryTheScorers", async () => {
    service.setRandom(() => 0.1);
    const { run, context } = await startBuild();
    const expected = {
      sampled: true,
      scorers: ["code_quality", "efficiency", "procedure_compliance"],
      capped: false,
    };
    expect(run.scorerSampling).toEqual(expected);
    expect(context.scorers).toEqual(expected);
    // A second context call reads the stored decision, not a new roll.
    service.setRandom(() => 0.99);
    expect((await service.context(run.id, run.executor!)).scorers).toEqual(expected);
  });

  it("GivenRate0_WhenABuildStarts_ThenNotSampled", async () => {
    await tracker.updateProject(projectId, { scorerSampleRate: 0 });
    service.setRandom(() => 0);
    const { context } = await startBuild();
    expect(context.scorers).toEqual({ sampled: false, scorers: [], capped: false });
    expect(context.scorerModel).toBeNull();
  });

  it("GivenASampledBuild_WhenItsContextIsRead_ThenItNamesTheCheapTierModelTheScorersRunOn", async () => {
    service.setRandom(() => 0.1);
    const { context } = await startBuild();
    expect(context.scorerModel).toEqual(expect.stringMatching(/^[a-z0-9][a-z0-9.-]{0,99}$/));
    expect(RunContextResponse.safeParse(context).success).toBe(true);
  });

  it("GivenTheScorerCapReached_WhenASampledBuildStarts_ThenNoScorersAndTheCapIsRecorded", async () => {
    service.setRandom(() => 0);
    const first = await startBuild();
    for (let i = 0; i < SCORER_TASKS_DAILY_CAP - 1; i++) await scoredBefore(first.run);
    const { run, context } = await startBuild();
    expect(run.scorerSampling).toEqual({ sampled: true, scorers: [], capped: true });
    expect(context.scorers).toEqual({ sampled: true, scorers: [], capped: true });
  });

  /** `n` unscored tasks that ended in the last day, at `at(i)` ms before now. */
  const endedBefore = async (like: Run, n: number, at: (i: number) => number) => {
    for (let i = 0; i < n; i++) {
      const r = await runs.create({
        projectId,
        ticketId: null,
        step: "refine",
        route: like.route,
        tier: null,
      });
      await runs.update(
        r.id,
        { status: "succeeded", endedAt: new Date(NOW.getTime() - at(i)).toISOString() },
        ["queued"],
      );
    }
  };

  it("GivenMoreEndedRunsThanOneReadButFewScored_WhenASampledBuildStarts_ThenItIsStillGraded", async () => {
    service.setRandom(() => 0);
    const first = await startBuild();
    // 250 ended runs (more than one 200-run read) spread over the day; 3 of them scored.
    await endedBefore(first.run, 250, (i) => (i + 1) * 300_000);
    for (let i = 0; i < 3; i++) await scoredBefore(first.run);
    const { run } = await startBuild();
    expect(run.scorerSampling).toEqual({
      sampled: true,
      scorers: ["code_quality", "efficiency", "procedure_compliance"],
      capped: false,
    });
  });

  it("GivenACutReadThatCantBeSplit_WhenASampledBuildStarts_ThenTheCapCountsAsReached", async () => {
    service.setRandom(() => 0);
    const first = await startBuild();
    // 250 runs ending in the same millisecond: no half window holds fewer than 200.
    await endedBefore(first.run, 250, () => 60_000);
    const { run } = await startBuild();
    expect(run.scorerSampling).toEqual({ sampled: true, scorers: [], capped: true });
  });

  it("GivenASampledBuild_WhenItReportsGrades_ThenOnlyValidGradesOfItsScorersAreStored", async () => {
    service.setRandom(() => 0);
    const { run } = await startBuild();
    await service.report(run.id, run.executor!, {
      status: "succeeded",
      summary: "done",
      output: buildOutput,
      tokensIn: 1000,
      tokensOut: 200,
      costUsd: 0.42,
      scorerGrades: [grade("efficiency"), grade("code_quality", { score: 7 }), "junk"],
    });
    expect((await runs.get(run.id))!.scorerGrades).toEqual([grade("efficiency")]);
  });

  it("GivenAnUnsampledRun_WhenGradesArrive_ThenNoneAreKept", async () => {
    await tracker.updateProject(projectId, { scorerSampleRate: 0 });
    const { run } = await startBuild();
    expect(scorerGradesOf(run, [grade("efficiency")])).toEqual([]);
  });
});
