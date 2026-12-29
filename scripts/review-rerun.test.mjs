import { describe, expect, it } from "vitest";
import { MAX_ATTEMPTS, decideRerun, failedVerdict, runIdOf } from "./review-rerun.mjs";

// AI-1240 (ADR-0648): re-run a failed review after a description fix, never pass one.
const REPO = "o/r";
const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);
const WORKFLOW = ".github/workflows/adversarial-review.yml";
const MARK = (sha) => `<!-- adversarial-review -->\n<!-- reviewed-sha: ${sha} -->\n`;
const FAILED = `${MARK(HEAD)}### ❌ Adversarial review: 1 blocker — fix or ask Andy for \`review-accepted\``;

const check = (over = {}) => ({
  id: 700,
  head_sha: HEAD,
  status: "completed",
  conclusion: "failure",
  app: { slug: "github-actions" },
  details_url: `https://github.com/${REPO}/actions/runs/55/job/700`,
  ...over,
});
const run = (over = {}) => ({
  id: 55,
  path: WORKFLOW,
  head_sha: HEAD,
  status: "completed",
  run_attempt: 1,
  ...over,
});

function decide(over = {}) {
  const runs = over.runs ?? { 55: run() };
  return decideRerun({
    comment: FAILED,
    headSha: HEAD,
    liveHeadSha: HEAD,
    checks: [check()],
    runOf: (id) => runs[id] ?? null,
    workflowPath: WORKFLOW,
    repository: REPO,
    ...over,
  });
}

describe("failedVerdict", () => {
  it("GivenAFailedReviewOfThisHead_WhenRead_ThenItFailed", () => {
    expect(failedVerdict(FAILED, HEAD)).toBe(true);
  });

  it("GivenAPassingReview_WhenRead_ThenNotFailed", () => {
    expect(failedVerdict(`${MARK(HEAD)}### ✅ Adversarial review: no blocker findings`, HEAD)).toBe(
      false,
    );
  });

  it("GivenAFailedReviewOfAnotherHead_WhenRead_ThenNotFailed", () => {
    expect(failedVerdict(FAILED, OTHER)).toBe(false);
  });

  it("GivenANotReviewedComment_WhenRead_ThenNotFailed", () => {
    expect(failedVerdict(`${MARK(HEAD)}### ❌ Adversarial review: not reviewed`, HEAD)).toBe(false);
  });
});

describe("runIdOf", () => {
  it("GivenAJobUrlOfThisRepo_WhenRead_ThenTheRunId", () => {
    expect(runIdOf(check(), REPO)).toBe("55");
  });

  it("GivenAnotherRepoOrJob_WhenRead_ThenNull", () => {
    expect(
      runIdOf(check({ details_url: "https://github.com/x/r/actions/runs/55/job/700" }), REPO),
    ).toBe(null);
    expect(runIdOf(check({ id: 701 }), REPO)).toBe(null);
  });
});

describe("decideRerun", () => {
  it("GivenTheReviewFailedOnThisHead_WhenTheDescriptionChanges_ThenItsRunIsReRun", () => {
    expect(decide()).toEqual({ rerun: true, runId: "55" });
  });

  it("GivenThePrHeadMoved_WhenDecided_ThenNoReRun", () => {
    expect(decide({ liveHeadSha: OTHER })).toMatchObject({ rerun: false });
  });

  it("GivenTheLastReviewPassed_WhenDecided_ThenNoReRun", () => {
    const comment = `${MARK(HEAD)}### ✅ Adversarial review: no blocker findings`;
    expect(decide({ comment })).toMatchObject({ rerun: false });
  });

  it("GivenNoReviewComment_WhenDecided_ThenNoReRun", () => {
    expect(decide({ comment: "" })).toMatchObject({ rerun: false });
  });

  it("GivenAReviewStillRunning_WhenDecided_ThenNoReRun", () => {
    const checks = [check(), check({ id: 800, status: "in_progress", conclusion: null })];
    expect(decide({ checks })).toMatchObject({
      rerun: false,
      reason: expect.stringContaining("running"),
    });
  });

  it("GivenAnotherAppsCheck_WhenDecided_ThenNoReRun", () => {
    expect(decide({ checks: [check({ app: { slug: "other" } })] })).toMatchObject({ rerun: false });
  });

  it("GivenARunOfAnotherWorkflow_WhenDecided_ThenNoReRun", () => {
    const runs = { 55: run({ path: ".github/workflows/ci.yml" }) };
    expect(decide({ runs })).toMatchObject({ rerun: false });
  });

  it("GivenARunOnAnotherCommit_WhenDecided_ThenNoReRun", () => {
    expect(decide({ runs: { 55: run({ head_sha: OTHER }) } })).toMatchObject({ rerun: false });
  });

  it("GivenAnUnreadableRun_WhenDecided_ThenNoReRun", () => {
    expect(decide({ runs: {} })).toMatchObject({ rerun: false });
  });

  it("GivenTheCapReached_WhenDecided_ThenNoReRun", () => {
    const runs = { 55: run({ run_attempt: MAX_ATTEMPTS }) };
    expect(decide({ runs })).toMatchObject({
      rerun: false,
      reason: expect.stringContaining("push"),
    });
    expect(decide({ runs: { 55: run({ run_attempt: MAX_ATTEMPTS - 1 }) } })).toMatchObject({
      rerun: true,
    });
  });

  it("GivenSeveralFailedRuns_WhenDecided_ThenTheNewestIsReRun", () => {
    const checks = [
      check(),
      check({ id: 900, details_url: `https://github.com/${REPO}/actions/runs/66/job/900` }),
    ];
    const runs = { 55: run(), 66: run({ id: 66 }) };
    expect(decide({ checks, runs })).toEqual({ rerun: true, runId: "66" });
  });

  it("GivenNoFailedCheck_WhenDecided_ThenNoReRun", () => {
    expect(decide({ checks: [check({ conclusion: "success" })] })).toMatchObject({ rerun: false });
  });
});
