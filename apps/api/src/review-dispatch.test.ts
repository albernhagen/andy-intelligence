import type { Project, ReviewDispatchView } from "@andy/contracts";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { AuthEnv } from "./auth";
import { TOKEN_POLICY, type ActionsClaims } from "./github/token";
import {
  REVIEW_DISPATCH_RATE_LIMIT,
  registerReviewDispatch,
  reviewDispatchRun,
} from "./review-dispatch";

/** AI-1433 (ADR-0715): the two calls of a review run started from the default branch. */
const REPO = "acme/app";
const HEAD = "a".repeat(40);
const ID = "11111111-1111-4111-8111-111111111111";
const project = { id: "ai", enabled: true, repos: [REPO] } as unknown as Project;
const claims = (over: Partial<ActionsClaims> = {}): ActionsClaims => ({
  repository: REPO,
  workflow_ref: `${REPO}/.github/workflows/review-dispatch.yml@refs/heads/main`,
  event_name: "workflow_dispatch",
  run_id: "42",
  ...over,
});
const view: ReviewDispatchView = {
  repo: REPO,
  pullNumber: 7,
  headSha: HEAD,
  baseRef: "main",
  previous: [],
};
const report = {
  headSha: HEAD,
  results: [
    { role: "security", verdict: "passed", body: "ok" },
    { role: "adversarial", verdict: "failed", body: "no" },
  ],
};

function setup(over: { project?: Project | null } = {}) {
  vi.spyOn(console, "log").mockImplementation(() => {});
  const app = new Hono<AuthEnv>();
  const read = vi.fn(async (): Promise<ReviewDispatchView | "starting" | null> => view);
  const take = vi.fn(async () => true);
  registerReviewDispatch(app, {
    // Stand-in for Actions OIDC verification: the bearer is the JSON of its claims.
    verify: async (jwt) => {
      if (!jwt.startsWith("{")) throw new Error("bad signature");
      return JSON.parse(jwt) as ActionsClaims;
    },
    registeredProject: async () => (over.project === undefined ? project : over.project),
    reviews: { read, report: take },
    now: () => new Date("2026-12-31T12:00:00.000Z"),
  });
  const call = (
    method: "GET" | "POST",
    token: ActionsClaims | string | null = claims(),
    body: unknown = report,
    id = ID,
  ) =>
    app.request(`/review/dispatch/${id}`, {
      method,
      headers:
        token === null
          ? {}
          : {
              authorization: `Bearer ${typeof token === "string" ? token : JSON.stringify(token)}`,
            },
      ...(method === "POST"
        ? { body: typeof body === "string" ? body : JSON.stringify(body) }
        : {}),
    });
  return { call, read, take };
}

describe("reviewDispatchRun", () => {
  it.each([
    [{}, { repo: REPO, runId: "42" }],
    [{ event_name: "pull_request" }, null],
    [{ event_name: undefined }, null],
    [{ run_id: undefined }, null],
    [{ workflow_ref: `${REPO}/.github/workflows/review-dispatch.yml@refs/pull/7/merge` }, null],
    [{ workflow_ref: `${REPO}/.github/workflows/review-dispatch.yml@refs/heads/claude/x` }, null],
    [{ workflow_ref: `${REPO}/.github/workflows/security-review.yml@refs/heads/main` }, null],
    [{ workflow_ref: `other/repo/.github/workflows/review-dispatch.yml@refs/heads/main` }, null],
  ])("GivenClaims %j_ThenTheRunIs %j", (over, run) => {
    expect(reviewDispatchRun(claims(over))).toEqual(run);
  });
});

describe("/review/dispatch/:id", () => {
  it("GivenTheRecordsOwnRun_WhenItReads_ThenItGetsItsCommit", async () => {
    const { call, read } = setup();
    const res = await call("GET");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(view);
    expect(read).toHaveBeenCalledWith("ai", REPO, ID, "42");
  });

  it("GivenARunWhoseIdIsntSavedYet_WhenItReads_Then409SoItAsksAgain", async () => {
    const { call, read } = setup();
    read.mockResolvedValue("starting");
    expect((await call("GET")).status).toBe(409);
  });

  it.each(["GET", "POST"] as const)(
    "GivenACallerThatIsntTheRun_When%s_ThenRefusedAndNothingIsTouched",
    async (method) => {
      const { call, read, take } = setup();
      expect((await call(method, null)).status).toBe(401);
      expect((await call(method, "forged")).status).toBe(401);
      expect((await call(method, claims({ event_name: "pull_request" }))).status).toBe(403);
      expect((await call(method, claims(), report, "not-a-record")).status).toBe(403);
      expect((await setup({ project: null }).call(method)).status).toBe(403);
      const paused = { ...project, enabled: false } as Project;
      expect((await setup({ project: paused }).call(method)).status).toBe(403);
      expect(read).not.toHaveBeenCalled();
      expect(take).not.toHaveBeenCalled();
    },
  );

  it("GivenNoOpenReviewForTheRun_WhenItCalls_Then403", async () => {
    const { call, read, take } = setup();
    read.mockResolvedValue(null);
    take.mockResolvedValue(false);
    expect((await call("GET")).status).toBe(403);
    expect((await call("POST")).status).toBe(403);
  });

  it("GivenBothResults_WhenPosted_ThenKept", async () => {
    const { call, take } = setup();
    expect((await call("POST")).status).toBe(201);
    expect(take).toHaveBeenCalledWith("ai", REPO, ID, "42", report);
  });

  it("GivenABadBody_WhenPosted_Then400Or413AndNothingIsKept", async () => {
    const { call, take } = setup();
    const twice = { ...report, results: [report.results[0], report.results[0]] };
    for (const body of ["{", {}, { ...report, pullNumber: 8 }, { ...report, results: [] }, twice]) {
      expect((await call("POST", claims(), body)).status).toBe(400);
    }
    expect((await call("POST", claims(), "x".repeat(600 * 1024))).status).toBe(413);
    expect(take).not.toHaveBeenCalled();
  });

  it("GivenAFlood_WhenOverTheCap_Then429", async () => {
    const { call } = setup();
    for (let i = 0; i < REVIEW_DISPATCH_RATE_LIMIT; i++) await call("GET");
    expect((await call("GET")).status).toBe(429);
  });
});

describe("repo tokens", () => {
  it("GivenTheTokenPolicy_WhenRead_ThenTheReviewRunGetsNone", () => {
    expect(TOKEN_POLICY.filter((e) => e.workflow_ref.includes("review-dispatch"))).toEqual([]);
  });
});
