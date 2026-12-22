import type { PreviewDeployReport, Project } from "@andy/contracts";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { AuthEnv } from "./auth";
import type { ActionsClaims } from "./github/token";
import {
  PREVIEW_REPORT_PATH,
  PREVIEW_REPORT_PER_PR_LIMIT,
  PREVIEW_REPORT_RATE_LIMIT,
  previewWorkflowPr,
  registerPreviewReports,
} from "./preview-reports";

/** AI-879 (ADR-0458): `preview.yml` on a PR reports its preview; only its own PR's. */
const REPO = "acme/medi";
const HEAD = "a".repeat(40);
const project = { id: "medi", key: "MEDI", enabled: true, repos: [REPO] } as unknown as Project;
const claims = (overrides: Partial<ActionsClaims> = {}): ActionsClaims => ({
  repository: REPO,
  workflow_ref: `${REPO}/.github/workflows/preview.yml@refs/pull/7/merge`,
  event_name: "pull_request",
  sha: "c".repeat(40),
  ...overrides,
});
const body = (pr = 7): PreviewDeployReport => ({
  pr,
  headSha: HEAD,
  url: `https://pr-${pr}---medi-api-preview-abc-uc.a.run.app`,
});

function setup(projects: Record<string, Project> = { [REPO]: project }) {
  vi.spyOn(console, "log").mockImplementation(() => {});
  const app = new Hono<AuthEnv>();
  const reported = vi.fn(async () => ({ outcome: "started" as const, runId: "r1" }));
  registerPreviewReports(app, {
    // Stand-in for Actions OIDC verification: the bearer is the JSON of its claims.
    verify: async (jwt) => {
      if (!jwt.startsWith("{")) throw new Error("bad signature");
      return JSON.parse(jwt) as ActionsClaims;
    },
    registeredProject: async (repo) => projects[repo] ?? null,
    reports: { reported },
    now: () => new Date("2026-12-22T12:00:00.000Z"),
  });
  const post = (payload: unknown, token: ActionsClaims | string | null = claims()) =>
    app.request(PREVIEW_REPORT_PATH, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token === null
          ? {}
          : {
              authorization: `Bearer ${typeof token === "string" ? token : JSON.stringify(token)}`,
            }),
      },
      body: typeof payload === "string" ? payload : JSON.stringify(payload),
    });
  return { post, reported };
}

describe("previewWorkflowPr", () => {
  it.each([
    [{}, 7],
    [{ event_name: "push" }, null],
    [{ event_name: "pull_request_target" }, null],
    [{ workflow_ref: `${REPO}/.github/workflows/preview.yml@refs/heads/main` }, null],
    [{ workflow_ref: `${REPO}/.github/workflows/deploy.yml@refs/pull/7/merge` }, null],
    [{ workflow_ref: `other/repo/.github/workflows/preview.yml@refs/pull/7/merge` }, null],
    [{ workflow_ref: `${REPO}/.github/workflows/preview.yml@refs/pull/7/head` }, null],
  ])("GivenClaims %j_ThenThePrIs %s", (overrides, pr) => {
    expect(previewWorkflowPr(claims(overrides as Partial<ActionsClaims>))).toBe(pr);
  });
});

describe("preview deploy reports", () => {
  it("GivenPreviewYmlOnItsOwnPr_WhenItReports_ThenTheReportGoesToThePreviewChecks", async () => {
    const { post, reported } = setup();

    const res = await post(body());

    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ outcome: "started" });
    expect(reported).toHaveBeenCalledWith(project, REPO, body());
  });

  it("GivenAReportForAnotherPr_WhenItArrives_ThenItIsRefused", async () => {
    const { post, reported } = setup();

    const res = await post(body(8));

    expect(res.status).toBe(403);
    expect(reported).not.toHaveBeenCalled();
  });

  it.each([
    ["no token", null, 401],
    ["a bad signature", "garbage", 401],
    [
      "the deploy workflow",
      claims({ workflow_ref: `${REPO}/.github/workflows/deploy.yml@refs/heads/main` }),
      403,
    ],
    [
      "an unregistered repo",
      claims({
        repository: "x/y",
        workflow_ref: "x/y/.github/workflows/preview.yml@refs/pull/7/merge",
      }),
      403,
    ],
  ])("GivenACallerWith %s_ThenNothingIsReported", async (_, token, status) => {
    const { post, reported } = setup();

    const res = await post(body(), token);

    expect(res.status).toBe(status);
    expect(reported).not.toHaveBeenCalled();
  });

  it("GivenADisabledProject_ThenTheReportIsRefused", async () => {
    const { post, reported } = setup({ [REPO]: { ...project, enabled: false } });
    expect((await post(body())).status).toBe(403);
    expect(reported).not.toHaveBeenCalled();
  });

  it("GivenABadBody_ThenItIsRefusedBeforeAnyCheck", async () => {
    const { post, reported } = setup();
    expect((await post({ ...body(), extra: 1 })).status).toBe(400);
    expect((await post("x".repeat(2000))).status).toBe(413);
    expect(reported).not.toHaveBeenCalled();
  });

  const prRun = (pr: number) =>
    claims({ workflow_ref: `${REPO}/.github/workflows/preview.yml@refs/pull/${pr}/merge` });

  it("GivenAFloodOfReports_ThenTheInstanceCapsThem", async () => {
    const { post } = setup();
    for (let i = 0; i < PREVIEW_REPORT_RATE_LIMIT; i++)
      expect((await post(body(100 + i), prRun(100 + i))).status).toBe(202);
    expect((await post(body(), prRun(7))).status).toBe(429);
  });

  it("GivenOnePrFloodingReports_ThenOnlyThatPrIsCapped", async () => {
    const { post } = setup();
    for (let i = 0; i < PREVIEW_REPORT_PER_PR_LIMIT; i++)
      expect((await post(body(8), prRun(8))).status).toBe(202);
    for (let i = 0; i < PREVIEW_REPORT_RATE_LIMIT; i++)
      expect((await post(body(8), prRun(8))).status).toBe(429);
    expect((await post(body(9), prRun(9))).status).toBe(202);
  });
});
