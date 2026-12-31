import { GitHubApiLimit, type GitHubCall } from "@andy/github";
import { afterEach, describe, expect, it, vi } from "vitest";
import { asCaller, measureReads } from "../read-meter";
import { countGitHubCall, flushGitHubCalls, gitHubCallBudget, gitHubQuotaLow } from "./call-meter";

/** AI-917: GitHub calls counted per caller, logged once a minute. */

const call = (over: Partial<GitHubCall> = {}): GitHubCall => ({
  route: "GET /repos/{owner}/{repo}/pulls/{pull_number}",
  status: 200,
  remaining: 4000,
  limit: 5000,
  refused: false,
  app: false,
  ...over,
});

function lines(): Record<string, unknown>[] {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  flushGitHubCalls();
  const out = log.mock.calls.map(([l]) => JSON.parse(String(l)) as Record<string, unknown>);
  log.mockRestore();
  return out;
}

describe("GitHub call meter (AI-917)", () => {
  afterEach(() => {
    lines();
  });

  it("GivenCallsUnderNamedCallers_WhenFlushed_ThenOneLinePerCallerBusiestFirst", async () => {
    await asCaller("webhook check_run.completed: auto offer", async () => {
      countGitHubCall(call());
      countGitHubCall(call({ status: 304, remaining: 3990 }));
      countGitHubCall(call({ route: "GET /repos/{owner}/{repo}/commits/{ref}/check-runs" }));
    });
    await measureReads(
      async () => countGitHubCall(call({ status: 403, remaining: 0 })),
      "dispatch",
    );
    countGitHubCall(call({ refused: true, status: 0, remaining: null }));
    countGitHubCall(call({ app: true, route: "GET /repos/{owner}/{repo}/installation" }));

    const out = lines();

    expect(out.map((l) => [l.caller, l.calls])).toEqual([
      ["webhook check_run.completed: auto offer", 3],
      ["dispatch", 1],
      ["background", 1],
      ["background (app key)", 1],
    ]);
    expect(out[0]).toMatchObject({
      message: "github calls",
      component: "github-calls",
      notModified: 1,
      failed: 0,
      lowestRemaining: 3990,
      limit: 5000,
      routes: {
        "GET /repos/{owner}/{repo}/pulls/{pull_number}": 2,
        "GET /repos/{owner}/{repo}/commits/{ref}/check-runs": 1,
      },
    });
    expect(out[1]).toMatchObject({ failed: 1, lowestRemaining: 0 });
    expect(out[2]).toMatchObject({ refused: 1, failed: 0 });
    expect(lines()).toEqual([]);
  });
});

describe("what a stored ETag cache would save (AI-1513)", () => {
  afterEach(() => {
    lines();
  });

  it("GivenColdAndOldTokenReads_WhenFlushed_ThenTheLineCountsThem", () => {
    countGitHubCall(call({ coldRead: true }));
    countGitHubCall(call({ oldToken: true, status: 304 }));
    countGitHubCall(call({ oldToken: true }));

    expect(lines()[0]).toMatchObject({
      calls: 3,
      coldReads: 1,
      oldTokenReads: 2,
      oldTokenNotModified: 1,
    });
  });
});

describe("gitHubQuotaLow (AI-917)", () => {
  it("GivenNoReading_ThenNotLow", () => {
    expect(gitHubQuotaLow(new GitHubApiLimit())).toBe(false);
  });

  it("GivenUnderATenthLeft_ThenLow", () => {
    const limit = new GitHubApiLimit();
    limit.observe(1, 200, { "x-ratelimit-remaining": "499", "x-ratelimit-limit": "5000" });
    expect(gitHubQuotaLow(limit)).toBe(true);
    limit.observe(1, 200, { "x-ratelimit-remaining": "501", "x-ratelimit-limit": "5000" });
    expect(gitHubQuotaLow(limit)).toBe(false);
  });

  it("GivenTheLimitUsedUp_ThenLow", () => {
    const limit = new GitHubApiLimit();
    limit.observe(1, 403, {
      "x-ratelimit-remaining": "0",
      "x-ratelimit-reset": String(Math.ceil(Date.now() / 1000) + 600),
    });
    expect(gitHubQuotaLow(limit)).toBe(true);
  });
});

describe("gitHubCallBudget (AI-1062)", () => {
  it("GivenAFreshReading_ThenItsCallsLeft_ElseNull", () => {
    const limit = new GitHubApiLimit();
    expect(gitHubCallBudget(limit)).toBeNull();
    limit.observe(1, 200, { "x-ratelimit-remaining": "1800", "x-ratelimit-limit": "5000" });
    expect(gitHubCallBudget(limit)).toEqual({ remaining: 1800, limit: 5000 });
  });
});
