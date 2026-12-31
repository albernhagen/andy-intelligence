import { generateKeyPairSync } from "node:crypto";
import { Octokit } from "@octokit/core";
import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_SECONDARY_WAIT_MS,
  EtagCache,
  GitHubApiLimit,
  GitHubLimitedError,
  MAX_ETAG_ENTRIES,
  MAX_LIMITED_MS,
  limitedUntil,
  watchCalls,
  type CallWatch,
  type GitHubCall,
} from "./api-limit";
import { GitHubCodeHost } from "./code-host";

/** AI-917: the App's installation limit, conditional reads and the per-call report. */

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(status === 304 ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

const urlOf = (input: string | URL | Request) =>
  new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);

type Route = (init: RequestInit | undefined) => Response;
function fakeGitHub(routes: Record<string, Route>) {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = urlOf(input);
    const route = routes[`${init?.method ?? "GET"} ${decodeURIComponent(url.pathname)}`];
    return route ? route(init) : json(500, { message: `unexpected ${url.pathname}` });
  });
}

const REPO = "albernhagen/andy-intelligence";
const installed: Record<string, Route> = {
  "GET /repos/albernhagen/andy-intelligence/installation": () =>
    json(200, { id: 42, permissions: { contents: "write", metadata: "read" } }),
  "POST /app/installations/42/access_tokens": () =>
    json(201, {
      token: "ghs_test",
      expires_at: "2099-01-01T00:00:00Z",
      permissions: {},
      repository_selection: "selected",
    }),
};

const RUN = {
  id: 7,
  name: "CI",
  event: "push",
  status: "completed",
  conclusion: "success",
  head_branch: "main",
  head_sha: "a".repeat(40),
  html_url: "https://github.com/albernhagen/andy-intelligence/actions/runs/7",
};
const RUN_PATH = "GET /repos/albernhagen/andy-intelligence/actions/runs/7";

function setup(routes: Record<string, Route>, start = Date.parse("2026-12-13T16:00:00Z")) {
  let clock = start;
  const now = () => clock;
  const limit = new GitHubApiLimit(now);
  const calls: GitHubCall[] = [];
  const fetch = fakeGitHub({ ...installed, ...routes });
  const host = new GitHubCodeHost(
    { appId: "1", slug: "andy-intelligence", privateKey },
    fetch,
    now,
    {
      limit,
      onCall: (c) => calls.push(c),
    },
  );
  return {
    host,
    fetch,
    calls,
    limit,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

const quota = (remaining: number, resetEpoch: number) => ({
  "x-ratelimit-remaining": String(remaining),
  "x-ratelimit-limit": "5000",
  "x-ratelimit-reset": String(resetEpoch),
  "x-ratelimit-resource": "core",
});

describe("GitHubCodeHost limit (AI-917)", () => {
  it("GivenAnAnswerWithAnEtag_WhenTheSameReadRepeats_ThenItAsksConditionallyAndA304ReturnsTheKeptAnswer", async () => {
    const seen: (string | null)[] = [];
    const t = setup({
      [RUN_PATH]: (init) => {
        const tag = new Headers(init?.headers).get("if-none-match");
        seen.push(tag);
        return tag === '"v1"' ? json(304, null) : json(200, RUN, { etag: '"v1"' });
      },
    });

    const first = await t.host.getWorkflowRun(REPO, "7");
    const second = await t.host.getWorkflowRun(REPO, "7");

    expect(seen).toEqual([null, '"v1"']);
    expect(second).toEqual(first);
    expect(second?.conclusion).toBe("success");
    expect(t.calls.filter((c) => c.route.includes("/actions/runs/")).map((c) => c.status)).toEqual([
      200, 304,
    ]);
  });

  it("GivenAnswersShowTheLimitUsedUp_WhenTheNextCallIsMade_ThenItIsRefusedWithoutCallingGitHubUntilTheReset", async () => {
    const reset = Date.parse("2026-12-13T17:00:26Z") / 1000;
    const t = setup({ [RUN_PATH]: () => json(200, RUN, quota(0, reset)) });

    await t.host.getWorkflowRun(REPO, "7");
    const before = t.fetch.mock.calls.length;
    const refused = await t.host.getWorkflowRun(REPO, "7").catch((e: unknown) => e);

    expect(refused).toBeInstanceOf(GitHubLimitedError);
    expect((refused as GitHubLimitedError).status).toBe(403);
    expect(t.fetch.mock.calls.length).toBe(before);
    expect(t.host.rateLimitedUntil()?.toISOString()).toBe("2026-12-13T17:00:26.000Z");
    expect(t.calls.at(-1)).toMatchObject({ refused: true, status: 0 });

    t.advance(61 * 60_000);
    expect(t.host.rateLimitedUntil()).toBeNull();
    await expect(t.host.getWorkflowRun(REPO, "7")).resolves.not.toBeNull();
  });

  it("GivenGitHubAnswers403RateLimitExceeded_WhenCalled_ThenTheErrorPassesOnAndLaterCallsWait", async () => {
    const reset = Date.parse("2026-12-13T16:30:00Z") / 1000;
    const t = setup({
      [RUN_PATH]: () => json(403, { message: "API rate limit exceeded" }, quota(0, reset)),
    });

    await expect(t.host.getWorkflowRun(REPO, "7")).rejects.toMatchObject({ status: 403 });
    await expect(t.host.getWorkflowRun(REPO, "7")).rejects.toBeInstanceOf(GitHubLimitedError);
    expect(t.host.rateLimitedUntil()?.toISOString()).toBe("2026-12-13T16:30:00.000Z");
  });

  it("GivenCallsAreMade_ThenEachIsReportedWithItsRouteTemplateAndQuota", async () => {
    const t = setup({ [RUN_PATH]: () => json(200, RUN, quota(4321, 1)) });

    await t.host.getWorkflowRun(REPO, "7");

    expect(t.calls).toContainEqual(
      expect.objectContaining({
        route: "GET /repos/{owner}/{repo}/actions/runs/{run_id}",
        status: 200,
        remaining: 4321,
        limit: 5000,
        app: false,
      }),
    );
    expect(t.calls).toContainEqual(
      expect.objectContaining({ route: "GET /repos/{owner}/{repo}/installation", app: true }),
    );
  });

  it("GivenACallerChangesAReadAnswer_WhenTheKeptAnswerIsServed_ThenItIsUnchanged", async () => {
    const t = setup({
      [RUN_PATH]: (init) =>
        new Headers(init?.headers).get("if-none-match")
          ? json(304, null)
          : json(200, RUN, { etag: '"v1"' }),
    });
    const first = await t.host.getWorkflowRun(REPO, "7");
    if (first) first.name = "changed";
    expect((await t.host.getWorkflowRun(REPO, "7"))?.name).toBe("CI");
  });
});

describe("what a stored ETag cache would save (AI-1513)", () => {
  const PULLS = "GET /repos/{owner}/{repo}/pulls";
  const owner = { owner: "albernhagen", repo: "andy-intelligence" };

  /** Clients as the code host makes them: one per installation token, sharing one cache. */
  function tokens(answer: Route) {
    const calls: GitHubCall[] = [];
    const watch: CallWatch = {
      limit: new GitHubApiLimit(),
      etags: new EtagCache(),
      onCall: (c) => calls.push(c),
    };
    const fetch = fakeGitHub({ "GET /repos/albernhagen/andy-intelligence/pulls": answer });
    const client = (mark: string) => {
      const c = new Octokit({ request: { fetch } });
      watchCalls(c, 42, watch, mark);
      return c;
    };
    return { calls, client };
  }

  it("GivenNothingInMemory_WhenAHotReadIsAnswered_ThenOnlyTheFirstCountsAsCold", async () => {
    const t = tokens((init) =>
      new Headers(init?.headers).get("if-none-match")
        ? json(304, null)
        : json(200, [], { etag: '"v1"' }),
    );
    const first = t.client("a");

    await first.request(PULLS, owner);
    await first.request(PULLS, owner);

    expect(t.calls.map((c) => [c.status, c.coldRead, c.oldToken])).toEqual([
      [200, true, false],
      [304, false, false],
    ]);
  });

  it("GivenAnEtagFromAnEarlierToken_WhenGitHubAnswers304_ThenItCountsOncePerToken", async () => {
    const t = tokens((init) =>
      new Headers(init?.headers).get("if-none-match")
        ? json(304, null)
        : json(200, [], { etag: '"v1"' }),
    );
    await t.client("a").request(PULLS, owner);
    const second = t.client("b");

    await second.request(PULLS, owner);
    await second.request(PULLS, owner);

    expect(t.calls.map((c) => [c.status, c.oldToken])).toEqual([
      [200, false],
      [304, true],
      [304, false],
    ]);
  });

  it("GivenAnEtagFromAnEarlierToken_WhenGitHubSendsTheBodyAgain_ThenItIsNotColdButIsOldToken", async () => {
    const t = tokens(() => json(200, [], { etag: '"v2"' }));
    await t.client("a").request(PULLS, owner);

    await t.client("b").request(PULLS, owner);

    expect(t.calls[1]).toMatchObject({ status: 200, coldRead: false, oldToken: true });
  });

  it.each([
    ["too big", () => json(200, ["x".repeat(130_000)], { etag: '"v2"' })],
    ["without an ETag", () => json(200, ["x"])],
  ])(
    "GivenAKeptAnswer_WhenTheNextOneIsNotKept_%s_ThenItsOldEtagIsNotAskedOrCountedAgain",
    async (_, notKept) => {
      const asked: (string | null)[] = [];
      const t = tokens((init) => {
        asked.push(new Headers(init?.headers).get("if-none-match"));
        return asked.length === 1 ? json(200, [], { etag: '"v1"' }) : notKept();
      });
      await t.client("a").request(PULLS, owner);
      const second = t.client("b");

      await second.request(PULLS, owner);
      await second.request(PULLS, owner);

      expect(asked).toEqual([null, '"v1"', null]);
      expect(t.calls.map((c) => [c.coldRead, c.oldToken])).toEqual([
        [true, false],
        [false, true],
        [false, false],
      ]);
    },
  );

  it.each([404, 500])(
    "GivenAnEtagFromAnEarlierToken_WhenTheReadFailsWith%i_ThenItIsNotCountedAsOldToken",
    async (status) => {
      let reads = 0;
      const t = tokens(() => (reads++ ? json(status, {}) : json(200, [], { etag: '"v1"' })));
      await t.client("a").request(PULLS, owner);

      await expect(t.client("b").request(PULLS, owner)).rejects.toMatchObject({ status });

      expect(t.calls.at(-1)).toMatchObject({ status, oldToken: false });
    },
  );

  it("GivenTheCodeHost_WhenAPrsFilesAreReadUnderANewToken_ThenTheFirstIsColdAndTheNextOldToken", async () => {
    let grants = 0;
    let tokenCount = 0;
    const t = setup({
      // A changed grant makes the code host mint another token once the installation is re-read.
      "GET /repos/albernhagen/andy-intelligence/installation": () =>
        json(200, {
          id: 42,
          permissions: grants++ ? { contents: "read" } : { contents: "write" },
        }),
      "POST /app/installations/42/access_tokens": () =>
        json(201, {
          token: `ghs_${++tokenCount}`,
          expires_at: `2099-01-01T0${tokenCount}:00:00Z`,
          permissions: {},
          repository_selection: "selected",
        }),
      "GET /repos/albernhagen/andy-intelligence/pulls/7/files": (init) =>
        new Headers(init?.headers).get("if-none-match")
          ? json(304, null)
          : json(200, [], { etag: '"v1"' }),
    });

    await t.host.listChangedFiles(REPO, 7);
    t.advance(24 * 60 * 60_000);
    await t.host.listChangedFiles(REPO, 7);

    const reads = t.calls.filter((c) => c.route.endsWith("/files"));
    expect(reads.map((c) => [c.status, c.coldRead, c.oldToken])).toEqual([
      [200, true, false],
      [304, false, true],
    ]);
  });

  it("GivenAReadOutsideTheHotPaths_WhenItIsTheFirst_ThenItIsNotCold", async () => {
    const t = setup({ [RUN_PATH]: () => json(200, RUN, { etag: '"v1"' }) });

    await t.host.getWorkflowRun(REPO, "7");

    expect(t.calls.at(-1)).toMatchObject({ status: 200, coldRead: false });
  });
});

describe("limitedUntil (AI-917)", () => {
  const now = Date.parse("2026-12-13T16:58:16Z");

  it("GivenRemainingZero_ThenTheResetTime", () => {
    expect(limitedUntil(200, quota(0, now / 1000 + 120), now)).toBe(now + 120_000);
  });

  it("GivenCallsLeft_ThenNull", () => {
    expect(limitedUntil(200, quota(10, now / 1000 + 120), now)).toBeNull();
  });

  it("GivenASecondaryLimitWithRetryAfter_ThenThatLong", () => {
    expect(limitedUntil(403, { "retry-after": "30" }, now)).toBe(now + 30_000);
  });

  it("GivenA403WithRemainingZeroAndNoReset_ThenTheDefaultWait", () => {
    expect(limitedUntil(403, { "x-ratelimit-remaining": "0" }, now)).toBe(
      now + DEFAULT_SECONDARY_WAIT_MS,
    );
  });

  it("GivenAResetFarAhead_ThenCappedAtAnHour", () => {
    expect(limitedUntil(200, quota(0, now / 1000 + 86_400), now)).toBe(now + MAX_LIMITED_MS);
  });

  it("GivenAnotherResource_ThenNull", () => {
    expect(
      limitedUntil(200, { ...quota(0, now / 1000 + 60), "x-ratelimit-resource": "search" }, now),
    ).toBeNull();
  });

  it("GivenAPlain403_ThenNull", () => {
    expect(limitedUntil(403, {}, now)).toBeNull();
  });
});

describe("GitHubApiLimit.remaining (AI-917)", () => {
  it("GivenALowReadingFromBeforeTheReset_WhenTheResetPasses_ThenItNoLongerCounts", () => {
    let clock = Date.parse("2026-12-13T16:50:00Z");
    const limit = new GitHubApiLimit(() => clock);
    limit.observe(1, 200, quota(300, Date.parse("2026-12-13T17:00:26Z") / 1000));
    expect(limit.remaining()).toMatchObject({ remaining: 300 });
    clock = Date.parse("2026-12-13T17:00:30Z");
    expect(limit.remaining()).toBeNull();
  });
});

describe("EtagCache (AI-917)", () => {
  it("GivenMoreThanTheCap_ThenTheOldestGoes", () => {
    const cache = new EtagCache();
    const answer = { etag: "x", status: 200, url: "u", headers: {}, data: 1 };
    for (let i = 0; i <= MAX_ETAG_ENTRIES; i++) cache.set(`k${i}`, answer);
    expect(cache.size).toBe(MAX_ETAG_ENTRIES);
    expect(cache.get("k0")).toBeUndefined();
    expect(cache.get(`k${MAX_ETAG_ENTRIES}`)).toBeDefined();
  });
});
