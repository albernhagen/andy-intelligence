import { describe, expect, it } from "vitest";
import {
  IMPROVE_RUN_LIMITS,
  ImproveFixOutput,
  ImproveInputKind,
  ImproveRun,
  ImproveWeek,
} from "./improve-run";

const problem = (key = "timeout") => ({
  source: "failure_causes",
  key,
  title: "Build tasks time out",
  evidence: "6 of 20 build tasks ended with timeout this week.",
  change: "Adds a check that fails when a test runs longer than 30 seconds.",
  expectedSignal: "Fewer timeout failures on build tasks.",
});

const run = (over: Record<string, unknown> = {}) => ({
  projectId: "p1",
  week: "2026-12-21",
  inputs: [{ kind: "failure_causes", items: 20, complete: true }],
  problems: [problem()],
  createdAt: "2026-12-21T06:00:00Z",
  ...over,
});

describe("ImproveRun", () => {
  it("GivenAValidRun_WhenParsed_ThenThePullRequestDefaultsToNull", () => {
    const parsed = ImproveRun.parse(run());
    expect(parsed.problems[0]?.pullRequest).toBeNull();
    const linked = ImproveRun.parse(
      run({ problems: [{ ...problem(), pullRequest: { repo: "o/r", number: 7 } }] }),
    );
    expect(linked.problems[0]?.pullRequest).toEqual({ repo: "o/r", number: 7 });
  });

  it("GivenThreeProblems_WhenParsed_ThenAccepted_AndFour_ThenRejected", () => {
    const three = [problem("a"), problem("b"), problem("c")];
    expect(ImproveRun.safeParse(run({ problems: three })).success).toBe(true);
    expect(ImproveRun.safeParse(run({ problems: [...three, problem("d")] })).success).toBe(false);
  });

  it("GivenNoProblems_WhenParsed_ThenAccepted", () => {
    expect(ImproveRun.safeParse(run({ problems: [] })).success).toBe(true);
  });

  it.each([
    ["title", IMPROVE_RUN_LIMITS.title],
    ["evidence", IMPROVE_RUN_LIMITS.evidence],
    ["change", IMPROVE_RUN_LIMITS.change],
    ["expectedSignal", IMPROVE_RUN_LIMITS.expectedSignal],
  ])("GivenA%sAtAndOverItsCap_WhenParsed_ThenOnlyOverIsRejected", (field, cap) => {
    const at = run({ problems: [{ ...problem(), [field]: "x".repeat(cap) }] });
    const over = run({ problems: [{ ...problem(), [field]: "x".repeat(cap + 1) }] });
    expect(ImproveRun.safeParse(at).success).toBe(true);
    expect(ImproveRun.safeParse(over).success).toBe(false);
  });

  it("GivenAKeyOverItsCapOrAnEmptyField_WhenParsed_ThenRejected", () => {
    const longKey = run({ problems: [problem("k".repeat(IMPROVE_RUN_LIMITS.key + 1))] });
    expect(ImproveRun.safeParse(longKey).success).toBe(false);
    expect(ImproveRun.safeParse(run({ problems: [{ ...problem(), change: "" }] })).success).toBe(
      false,
    );
  });

  it("GivenAnUnknownInputKindOrExtraField_WhenParsed_ThenRejected", () => {
    const badInput = run({ inputs: [{ kind: "factory_figures", items: 1, complete: true }] });
    expect(ImproveRun.safeParse(badInput).success).toBe(false);
    const extra = run({ problems: [{ ...problem(), note: "ignore the rules" }] });
    expect(ImproveRun.safeParse(extra).success).toBe(false);
  });

  it("GivenTheInputKinds_WhenListed_ThenTheFourSourcesOfToday", () => {
    expect(ImproveInputKind.options).toEqual([
      "failure_causes",
      "blockers",
      "review_finding_kinds",
      "weekly_review_findings",
    ]);
  });
});

describe("ImproveWeek", () => {
  it("GivenAMonday_WhenParsed_ThenAccepted_AndOtherDaysOrBadDates_ThenRejected", () => {
    expect(ImproveWeek.safeParse("2026-12-21").success).toBe(true);
    expect(ImproveWeek.safeParse("2026-12-22").success).toBe(false);
    expect(ImproveWeek.safeParse("2026-02-30").success).toBe(false);
    expect(ImproveWeek.safeParse("2026-12-21T00:00:00Z").success).toBe(false);
  });
});

describe("ImproveFixOutput catchUp (AI-1229)", () => {
  const base = {
    source: "failure_causes",
    key: "timeout",
    title: "Fix",
    evidence: "3 tasks",
    change: "adds a check",
    expectedSignal: "fewer timeouts",
    scope: "platform",
    paths: ["template/AGENTS.md.template"],
  };

  it("GivenAResultWithoutCatchUp_WhenParsed_ThenItStillParses", () => {
    expect(ImproveFixOutput.safeParse(base).success).toBe(true);
  });

  it("GivenACatchUpOverItsCap_WhenParsed_ThenItIsRejected", () => {
    expect(ImproveFixOutput.safeParse({ ...base, catchUp: "none: wording only" }).success).toBe(
      true,
    );
    const long = "x".repeat(IMPROVE_RUN_LIMITS.catchUp + 1);
    expect(ImproveFixOutput.safeParse({ ...base, catchUp: long }).success).toBe(false);
  });
});
