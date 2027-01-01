import {
  InMemoryReviewDispatchLedger,
  InMemoryReviewFindingSource,
  type ChangedFile,
} from "@andy/contracts";
import { openFindingsFor } from "@andy/domain";
import { describe, expect, it, vi } from "vitest";
import type { ActionsClaims } from "./github/token";
import { REPO as PLATFORM, createdApp, githubApp, repo } from "./github/test-app";
import { REVIEW_FINDINGS_PATH } from "./review-findings";

/** AI-1518 (ADR-0762): what a review from main found, from its report to the findings store. */

const HEAD = "a".repeat(40);
const ID = "11111111-1111-4111-8111-111111111111";
const FINDING = { severity: "should-fix", kind: "missing-test", title: "No test", file: "a.ts" };
const claimsOf = (REPO: string): Record<string, ActionsClaims> => ({
  main: {
    repository: REPO,
    workflow_ref: `${REPO}/.github/workflows/review-dispatch.yml@refs/heads/main`,
    job_workflow_ref: `${PLATFORM}/.github/workflows/review-dispatch-run.yml@refs/heads/main`,
    event_name: "workflow_dispatch",
    run_id: "42",
  },
  own: {
    repository: REPO,
    workflow_ref: `${REPO}/.github/workflows/adversarial-review.yml@refs/pull/7/merge`,
  },
});

async function setup(REPO: string) {
  vi.spyOn(console, "log").mockImplementation(() => {});
  const findings = new InMemoryReviewFindingSource();
  const ledger = new InMemoryReviewDispatchLedger();
  const t = githubApp(
    { verifyActionsToken: async (jwt) => claimsOf(REPO)[jwt]! },
    { reviewFindings: findings, reviewDispatches: ledger },
  );
  await t.connections.save({ ...createdApp, connectedAt: "2026-11-03T00:00:00Z" });
  t.host.install(repo(REPO));
  t.host.files.set(".github/workflows/review-dispatch.yml", "name: Review from main\n");
  await t.tracker.createProject({ name: "AI", key: "AI", repos: [REPO] });
  t.host.pullRequests.set(7, {
    pullRequest: { number: 7, headSha: HEAD } as never,
    files: { items: [{ path: ".github/workflows/ci.yml" } as ChangedFile], complete: true },
    checks: { items: [], complete: true },
    commits: { items: [], complete: true },
  });
  /** An open review of the PR, started as run 42. */
  const start = () =>
    ledger.update("ai", () => ({
      state: {
        dispatches: [
          {
            id: ID,
            repo: REPO,
            pullNumber: 7,
            headSha: HEAD,
            baseRef: "main",
            attempt: 1,
            runId: "42",
            status: "open" as const,
            results: [],
            createdAt: "2026-12-31T10:00:00.000Z",
            endedAt: null,
          },
        ],
      },
      result: null,
    }));
  const post = async (path: string, body: unknown, as: string) =>
    (await t.call(path, { method: "POST", body: JSON.stringify(body) }, as)).status;
  const report = (found?: unknown[]) =>
    post(
      `/review/dispatch/${ID}`,
      {
        headSha: HEAD,
        results: [
          { role: "security", verdict: "passed", body: "ok" },
          { role: "adversarial", verdict: "failed", body: "no", ...(found && { findings: found }) },
        ],
      },
      "main",
    );
  const ownReview = (found: unknown[]) =>
    post(REVIEW_FINDINGS_PATH, { headSha: HEAD, findings: found }, "own");
  const stored = () => findings.forPull("ai", REPO, 7);
  return { ...t, findings, ledger, start, report, ownReview, stored };
}

describe.each([
  ["this repo", PLATFORM],
  ["a managed repo", "acme/managed"],
])("findings of a review started from main, in %s", (_, REPO) => {
  it("GivenAReportWithFindings_WhenPosted_ThenTheMergeCheckReadsThemAndTheAppComments", async () => {
    const t = await setup(REPO);
    await t.start();
    expect(await t.report([FINDING])).toBe(201);
    expect(await t.stored()).toMatchObject([
      { ...FINDING, reviewer: "adversarial", headSha: HEAD, projectId: "ai", pullNumber: 7 },
    ]);
    const pr = { number: 7, headSha: HEAD };
    expect(await openFindingsFor(t.findings, "ai", REPO, pr, "test")).toBe(1);
    expect(t.host.prComments.get(7)?.map((c) => [c.author, c.body.split("\n")[0]])).toEqual([
      ["control-app[bot]", "<!-- security-review-main -->"],
      ["control-app[bot]", "<!-- adversarial-review-main -->"],
    ]);
  });

  it("GivenThatPrsOwnWorkflow_WhenItPostsACleanVerdict_Then403AndTheFindingsStay", async () => {
    const t = await setup(REPO);
    expect(await t.ownReview([])).toBe(403); // before any review of it started
    await t.start();
    await t.report([FINDING]);
    // The PR has since dropped its workflow change.
    t.host.pullRequests.get(7)!.files.items = [{ path: "a.ts", previousPath: null }];
    expect(await t.ownReview([])).toBe(403);
    expect(await t.stored()).toHaveLength(1);
  });

  it("GivenAReportWithoutFindings_WhenPosted_ThenTheVerdictIsKeptAndTheFindingsStay", async () => {
    const t = await setup(REPO);
    await t.start();
    await t.report([FINDING]);
    await t.start();
    expect(await t.report()).toBe(201);
    expect((await t.ledger.get("ai"))?.dispatches[0]?.status).toBe("done");
    expect(await t.stored()).toHaveLength(1);
    await t.start();
    expect(await t.report([])).toBe(201);
    expect(await t.stored()).toEqual([]);
  });

  it("GivenASeverityTheReviewerDoesntUse_WhenPosted_Then400AndTheReviewStaysOpen", async () => {
    const t = await setup(REPO);
    await t.start();
    expect(await t.report([{ ...FINDING, severity: "high" }])).toBe(400);
    expect((await t.ledger.get("ai"))?.dispatches[0]?.status).toBe("open");
    expect(await t.stored()).toEqual([]);
  });

  it("GivenAPrItsOwnWorkflowsReview_WhenItPosts_ThenRecordedUnlessItsFilesCantBeRead", async () => {
    const t = await setup(REPO);
    t.host.pullRequests.get(7)!.files.items = [{ path: "a.ts", previousPath: null }];
    expect(await t.ownReview([FINDING])).toBe(201);
    // AI-1521: a workflow PR in a repo with no review from main keeps its own review.
    const [pr, workflows] = [t.host.pullRequests.get(7)!, t.host.files];
    pr.files.items = [{ path: ".github/workflows/ci.yml", previousPath: null }];
    workflows.delete(".github/workflows/review-dispatch.yml");
    expect(await t.ownReview([FINDING])).toBe(201);
    t.host.listChangedFiles = () => Promise.reject(new Error("502"));
    expect(await t.ownReview([])).toBe(503);
    expect(await t.stored()).toHaveLength(1);
  });
});
