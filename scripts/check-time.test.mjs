import { describe, expect, it } from "vitest";
import { budgetOf, check, jobsOf, plain, reportOf, run, slowJobs, sweep } from "./check-time.mjs";

const at = (min) => new Date(Date.UTC(2026, 11, 4, 12, 0) + min * 60_000).toISOString();
const job = (name, minutes, extra = {}) => ({
  name,
  started_at: at(0),
  completed_at: at(minutes),
  conclusion: "success",
  html_url: `https://github.com/o/r/actions/runs/1/job/${name.length}`,
  ...extra,
});

describe("budgetOf", () => {
  it("takes a whole number from 1 to 120", () => {
    expect(budgetOf("8")).toBe(8);
    expect(budgetOf("120")).toBe(120);
  });

  it("falls back to 5 for anything else", () => {
    for (const bad of [undefined, "", "0", "-3", "2.5", "121", "five"])
      expect(budgetOf(bad)).toBe(5);
  });
});

describe("plain", () => {
  it("keeps a name on one line without table or link syntax", () => {
    expect(plain("a|b\n`c` [d](e) <f>")).toBe("a b c d (e) f");
    expect(plain("")).toBe("(unnamed)");
    expect(plain("x".repeat(200))).toHaveLength(120);
  });
});

describe("slowJobs", () => {
  it("names the jobs over budget, slowest first", () => {
    const slow = slowJobs([job("fast", 4), job("slow", 6.5), job("slower", 12)], 5);
    expect(slow.map((j) => [j.name, j.minutes])).toEqual([
      ["slower", 12],
      ["slow", 6.5],
    ]);
  });

  it("counts a job at exactly the budget as on time", () => {
    expect(slowJobs([job("edge", 5)], 5)).toEqual([]);
  });

  it("skips skipped and unfinished jobs", () => {
    const jobs = [
      job("skipped", 9, { conclusion: "skipped" }),
      job("running", 9, { completed_at: null }),
      job("queued", 9, { started_at: null }),
    ];
    expect(slowJobs(jobs, 5)).toEqual([]);
  });
});

describe("reportOf", () => {
  it("links each slow job and names the budget", () => {
    const r = reportOf("CI", slowJobs([job("check-test", 7)], 5), 5);
    expect(r.name).toBe("slow check: CI");
    expect(r.title).toBe("1 job(s) took over 5 min");
    expect(r.summary).toContain(
      "| [check-test](https://github.com/o/r/actions/runs/1/job/10) | 7 |",
    );
    expect(r.summary).toContain("CHECK_TIME_BUDGET_MINUTES");
  });

  it("leaves a job without an https link as plain text", () => {
    const r = reportOf("CI", [{ name: "x", minutes: 6, url: "javascript:alert(1)" }], 5);
    expect(r.summary).toContain("| x | 6 |");
  });
});

describe("jobsOf", () => {
  it("reads pages until one comes back short", () => {
    const calls = [];
    const full = Array.from({ length: 100 }, (_, i) => job(`j${i}`, 1));
    const gh = (args) => {
      calls.push(args[1]);
      return { jobs: calls.length === 1 ? full : [job("last", 1)] };
    };
    expect(jobsOf({ gh, repo: "o/r", runId: "7" })).toHaveLength(101);
    expect(calls).toEqual([
      "repos/o/r/actions/runs/7/jobs?per_page=100&page=1",
      "repos/o/r/actions/runs/7/jobs?per_page=100&page=2",
    ]);
  });
});

describe("check", () => {
  const args = { repo: "o/r", runId: 7, sha: "a".repeat(40), workflow: "E2E", budget: 5 };

  it("adds a neutral check run on the commit when a job was slow", () => {
    const posts = [];
    const gh = (a, input) => {
      if (a.includes("POST")) posts.push({ args: a, body: JSON.parse(input) });
      return a.includes("POST") ? {} : { jobs: [job("ui-screenshots", 9), job("check", 1)] };
    };
    const r = check({ ...args, gh });
    expect(r.slow.map((j) => j.name)).toEqual(["ui-screenshots"]);
    expect(posts).toHaveLength(1);
    expect(posts[0].args).toContain("repos/o/r/check-runs");
    expect(posts[0].body).toMatchObject({
      name: "slow check: E2E",
      head_sha: "a".repeat(40),
      status: "completed",
      conclusion: "neutral",
    });
  });

  it("writes nothing when every job was on time", () => {
    const gh = (a) => {
      if (a.includes("POST")) throw new Error("should not post");
      return { jobs: [job("e2e", 2)] };
    };
    expect(check({ ...args, gh }).slow).toEqual([]);
  });

  it("refuses a run id or commit that isn't one", () => {
    const gh = () => ({ jobs: [] });
    expect(() => check({ ...args, runId: "7;x", gh })).toThrow(/run id/);
    expect(() => check({ ...args, sha: "main", gh })).toThrow(/commit/);
  });
});

const WORKFLOW_IDS = { CI: 11, "UI screenshots": 12, Deploy: 13 };

/** A fake API: workflows, their runs, check runs already on commits, and each run's jobs. */
function fakeApi({ runs, flagged = [], jobsByRun = {}, posts = [], pageOf }) {
  const calls = [];
  const gh = (a, input) => {
    const path = a.find((x) => x.startsWith("repos/"));
    calls.push(path);
    if (a.includes("POST")) {
      posts.push(JSON.parse(input));
      return {};
    }
    if (path.includes("/actions/workflows?"))
      return { workflows: Object.entries(WORKFLOW_IDS).map(([name, id]) => ({ name, id })) };
    const listed = /\/workflows\/(\d+)\/runs\?/.exec(path);
    if (listed) {
      if (pageOf) return pageOf(path);
      const name = Object.keys(WORKFLOW_IDS).find((n) => WORKFLOW_IDS[n] === Number(listed[1]));
      return { workflow_runs: runs.filter((r) => r.name === name) };
    }
    if (path.includes("/check-runs?")) {
      const sha = path.split("/commits/")[1].split("/")[0];
      return { total_count: flagged.includes(sha) ? 1 : 0 };
    }
    const id = path.split("/actions/runs/")[1].split("/")[0];
    return { jobs: jobsByRun[id] ?? [] };
  };
  return { gh, calls, posts };
}

const NOW = Date.parse("2026-12-05T07:00:00Z");
const ago = (min) => new Date(NOW - min * 60_000).toISOString();
/** A run that started `took` minutes before it finished, `endedAgo` minutes ago. */
const runOf = (id, name, sha, { took = 10, endedAgo = 5, ...extra } = {}) => ({
  id,
  name,
  head_sha: sha.repeat(40),
  conclusion: "success",
  head_repository: { full_name: "o/r" },
  run_started_at: ago(endedAgo + took),
  updated_at: ago(endedAgo),
  ...extra,
});

describe("sweep", () => {
  const env = { GH_REPO: "o/r", WORKFLOWS: "CI\nUI screenshots\n", BUDGET_MINUTES: "" };

  it("flags each slow run of a watched workflow once, in the window", () => {
    const api = fakeApi({
      runs: [
        runOf(1, "CI", "a"),
        runOf(2, "UI screenshots", "b"),
        runOf(3, "Deploy", "c"), // not watched
        runOf(4, "CI", "d", { head_repository: { full_name: "fork/r" } }),
        runOf(5, "CI", "e", { conclusion: "cancelled" }),
        runOf(6, "CI", "f"), // already flagged
        runOf(7, "CI", "g", { endedAgo: 90 }), // finished before the window
        runOf(8, "CI", "h", { took: 3 }), // the whole run was within budget: no API call
      ],
      flagged: ["f".repeat(40)],
      jobsByRun: { 1: [job("check", 7)], 2: [job("ui-screenshots", 2)], 6: [job("check", 9)] },
    });
    const r = sweep({ env, gh: api.gh, now: NOW });
    expect(r.found.map((f) => f.workflow)).toEqual(["CI"]);
    expect(r.capped).toEqual([]);
    expect(api.posts.map((p) => p.head_sha)).toEqual(["a".repeat(40)]);
    // Listed per watched workflow, by creation time an hour before the 75-minute window.
    const lists = api.calls.filter((c) => c.includes("/runs?"));
    expect(lists).toHaveLength(2);
    expect(lists[0]).toContain(
      "workflows/11/runs?status=completed&created=%3E%3D2026-12-05T04:45:00Z",
    );
    for (const id of [3, 4, 5, 7, 8])
      expect(api.calls.some((c) => c.includes(`/runs/${id}/`) || c.includes("h".repeat(40)))).toBe(
        false,
      );
  });

  it("names a workflow whose runs hit the cap", () => {
    const full = Array.from({ length: 100 }, (_, i) => runOf(1000 + i, "CI", "a", { took: 1 }));
    const api = fakeApi({ runs: [], pageOf: () => ({ workflow_runs: full }) });
    const r = sweep({ env: { ...env, WORKFLOWS: "CI" }, gh: api.gh, now: NOW });
    expect(r.capped).toEqual([11]);
    expect(api.calls.filter((c) => c.includes("/runs?"))).toHaveLength(3);
  });

  it("refuses a repo that isn't owner/repo", () => {
    expect(() => sweep({ env: { ...env, GH_REPO: "o/r/../x" }, gh: () => ({}) })).toThrow(
      /GH_REPO/,
    );
  });
});

describe("run", () => {
  const env = { GH_REPO: "o/r", WORKFLOWS: "CI" };

  it("turns an API error into a warning instead of failing", () => {
    const lines = [];
    const gh = () => {
      throw new Error("gh: Resource not accessible by integration (HTTP 403)\nmore");
    };
    const r = run({ env, gh, out: (l) => lines.push(l) });
    expect(r.error).toContain("HTTP 403");
    expect(lines).toEqual([
      "::warning title=slow check::Couldn't check job times: gh: Resource not accessible by integration (HTTP 403)",
    ]);
  });

  it("warns naming the slow jobs, or says all were on time", () => {
    const lines = [];
    const slow = fakeApi({ runs: [runOf(1, "CI", "a")], jobsByRun: { 1: [job("check", 8)] } });
    const capped = fakeApi({
      runs: [],
      pageOf: () => ({
        workflow_runs: Array.from({ length: 100 }, () => runOf(9, "CI", "a", { took: 1 })),
      }),
    });
    const fast = fakeApi({ runs: [runOf(1, "CI", "a")], jobsByRun: { 1: [job("check", 1)] } });
    run({ env, gh: slow.gh, out: (l) => lines.push(l), now: NOW });
    run({ env, gh: fast.gh, out: (l) => lines.push(l), now: NOW });
    run({ env, gh: capped.gh, out: (l) => lines.push(l), now: NOW });
    expect(lines).toEqual([
      "::warning title=slow check::1 job(s) took over 5 min in CI: check 8 min",
      "Every finished run's jobs took at most 5 min.",
      "::warning title=slow check::Read only the newest 300 runs of 1 workflow(s) (ids 11); older slow runs in the window weren't checked.",
      "Every finished run's jobs took at most 5 min.",
    ]);
  });
});
