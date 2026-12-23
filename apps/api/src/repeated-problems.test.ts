import { InMemoryConfigChangeStore, InMemoryReviewFindingSource } from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ActionsClaims } from "./github/token";
import { REPO, createdApp, githubApp } from "./github/test-app";
import {
  REPEATED_PROBLEMS_PATH,
  REPEATED_PROBLEMS_RATE_LIMIT,
  repeatedProblemsCaller,
} from "./repeated-problems";

/** AI-519: the "Repeated problems" PR check, end to end. */

const HEAD = "a".repeat(40);
const checkRef = (pr: number) =>
  `${REPO}/.github/workflows/repeated-problems.yml@refs/pull/${pr}/merge`;

async function setup() {
  const log = new InMemoryReviewFindingSource();
  let claims: ActionsClaims = { repository: REPO, workflow_ref: checkRef(3) };
  const verify = vi.fn(async (jwt: string) => {
    if (jwt !== "oidc") throw new Error("bad token");
    return claims;
  });
  const changes = new InMemoryConfigChangeStore();
  const t = githubApp(
    { verifyActionsToken: verify },
    { reviewFindings: log, configChanges: changes },
  );
  await t.connections.save({ ...createdApp, connectedAt: "2026-11-03T00:00:00Z" });
  // Autopilot off (AI-717): these tests decide proposals by hand.
  await t.tracker.updateProject(
    (await t.tracker.createProject({ name: "AI", key: "AI", repos: [REPO] })).id,
    { autopilot: false },
  );
  const post = (token: string | null = "oidc") =>
    t.call(REPEATED_PROBLEMS_PATH, { method: "POST" }, token);
  const seed = (prs: number[], kind = "missing-test") =>
    log.add(
      ...prs.map((pr) => ({
        severity: "should-fix" as const,
        kind,
        title: "No test for the [error](https://evil.example) path",
        file: null,
        projectId: "ai",
        repo: REPO,
        pullNumber: pr,
        reviewer: "adversarial" as const,
        headSha: HEAD,
        recordedAt: "2026-11-03T00:00:00.000Z",
      })),
    );
  return { t, post, seed, changes, as: (c: ActionsClaims) => (claims = c) };
}

describe("POST /review/repeated-problems", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  it("GivenFindingsRepeatedOnPrs1To3_WhenPr3sCheckRuns_ThenItSweepsAndFlagsThePrWithoutReviewerText", async () => {
    const s = await setup();
    s.seed([1, 2, 3]);
    const res = await s.post();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      projectId: "ai",
      swept: true,
      problems: [{ kind: "missing-test", source: "review_findings", count: 3, thisPr: true }],
    });
    expect(JSON.stringify(body)).not.toContain("evil");
  });

  it("GivenASweepAMinuteAgo_WhenAnotherPrsCheckRuns_ThenItDoesNotSweepButStillListsProblems", async () => {
    const s = await setup();
    s.seed([1, 2, 3]);
    await s.post();
    s.as({ repository: REPO, workflow_ref: checkRef(9) });
    const body = await (await s.post()).json();
    expect(body).toMatchObject({
      swept: false,
      problems: [{ kind: "missing-test", thisPr: false }],
    });
  });

  it("GivenTheSweepRecordedTheProblem_WhenTheCheckRuns_ThenItIsWaitingForImproveNotAPendingProposal", async () => {
    const s = await setup();
    s.seed([1, 2, 3]);
    await s.post();
    expect(await s.changes.listPending("ai")).toEqual([]);
    expect((await s.changes.listForImprove("ai")).map((c) => c.status)).toEqual(["for_improve"]);
  });

  it("GivenTheStoreFailsToRecordOrList_WhenTheCheckRuns_ThenItStillAnswers200WithNoProblems", async () => {
    const s = await setup();
    s.seed([1, 2, 3]);
    vi.spyOn(s.changes, "recordForImprove").mockRejectedValue(new Error("store down"));
    vi.spyOn(s.changes, "listForImprove").mockRejectedValue(new Error("store down"));
    const res = await s.post();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ projectId: "ai", swept: false, problems: [] });
  });

  it.each([
    ["no token", null],
    ["a bad token", "forged"],
  ])("GivenACallWith%s_WhenPosted_Then401", async (_name, token) => {
    const s = await setup();
    expect((await s.post(token)).status).toBe(401);
  });

  it.each([
    [
      "a review workflow",
      {
        repository: REPO,
        workflow_ref: `${REPO}/.github/workflows/security-review.yml@refs/pull/3/merge`,
      },
    ],
    [
      "the check on main",
      {
        repository: REPO,
        workflow_ref: `${REPO}/.github/workflows/repeated-problems.yml@refs/heads/main`,
      },
    ],
    ["another repo naming this repo", { repository: "evil/repo", workflow_ref: checkRef(3) }],
    [
      "a repo in no project",
      {
        repository: "someone/else",
        workflow_ref: "someone/else/.github/workflows/repeated-problems.yml@refs/pull/1/merge",
      },
    ],
  ])("GivenATokenFrom%s_WhenPosted_Then403", async (_name, claims) => {
    const s = await setup();
    s.as(claims);
    expect((await s.post()).status).toBe(403);
  });

  it("GivenTheRateLimitReached_WhenPostedAgain_Then429", async () => {
    const s = await setup();
    for (let i = 0; i < REPEATED_PROBLEMS_RATE_LIMIT; i++) await s.post();
    expect((await s.post()).status).toBe(429);
  });
});

describe("repeatedProblemsCaller", () => {
  it("GivenTheCheckRef_WhenParsed_ThenRepoAndPrComeFromIt", () => {
    expect(repeatedProblemsCaller({ repository: REPO, workflow_ref: checkRef(12) })).toEqual({
      repo: REPO,
      pullNumber: 12,
    });
  });
});
