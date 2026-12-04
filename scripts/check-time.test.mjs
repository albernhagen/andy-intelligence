import { describe, expect, it } from "vitest";
import { budgetOf, check, jobsOf, plain, reportOf, run, slowJobs } from "./check-time.mjs";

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
  const env = {
    GH_REPO: "o/r",
    RUN_ID: "7",
    HEAD_SHA: "a".repeat(40),
    WORKFLOW_NAME: "E2E",
    BUDGET_MINUTES: "",
  };

  it("adds a neutral check run on the commit when a job was slow", () => {
    const posts = [];
    const gh = (args, input) => {
      if (args.includes("POST")) posts.push({ args, body: JSON.parse(input) });
      return args.includes("POST") ? {} : { jobs: [job("shard (1)", 9), job("e2e", 1)] };
    };
    const r = check({ env, gh });
    expect(r.slow.map((j) => j.name)).toEqual(["shard (1)"]);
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
    const gh = (args) => {
      if (args.includes("POST")) throw new Error("should not post");
      return { jobs: [job("e2e", 2)] };
    };
    expect(check({ env, gh }).slow).toEqual([]);
  });

  it("refuses inputs that aren't a repo, run and commit", () => {
    const gh = () => ({ jobs: [] });
    expect(() => check({ env: { ...env, GH_REPO: "o/r/../x" }, gh })).toThrow(/GH_REPO/);
    expect(() => check({ env: { ...env, RUN_ID: "7;x" }, gh })).toThrow(/RUN_ID/);
    expect(() => check({ env: { ...env, HEAD_SHA: "main" }, gh })).toThrow(/HEAD_SHA/);
  });
});

describe("run", () => {
  const env = { GH_REPO: "o/r", RUN_ID: "7", HEAD_SHA: "b".repeat(40), WORKFLOW_NAME: "CI" };

  it("turns an API error into a warning instead of failing", () => {
    const lines = [];
    const gh = (args) => {
      if (args.includes("POST"))
        throw new Error("gh: Resource not accessible by integration (HTTP 403)\nmore");
      return { jobs: [job("check-test", 9)] };
    };
    const r = run({ env, gh, out: (l) => lines.push(l) });
    expect(r.error).toContain("HTTP 403");
    expect(lines).toEqual([
      "::warning title=slow check::Couldn't check job times for CI: gh: Resource not accessible by integration (HTTP 403)",
    ]);
  });

  it("warns naming the slow jobs, or says all were on time", () => {
    const lines = [];
    run({
      env,
      gh: (a) => (a.includes("POST") ? {} : { jobs: [job("lint", 8)] }),
      out: (l) => lines.push(l),
    });
    run({ env, gh: () => ({ jobs: [job("lint", 1)] }), out: (l) => lines.push(l) });
    expect(lines).toEqual([
      "::warning title=slow check::1 job(s) took over 5 min in CI: lint 8 min",
      "Every job of CI finished within 5 min.",
    ]);
  });
});
