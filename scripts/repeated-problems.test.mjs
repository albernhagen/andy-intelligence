/* global Response, console, URL */
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { cleanProblems, main, report } from "./repeated-problems.mjs";

const BASE = "https://cp.example";
const p = (over = {}) => ({
  kind: "missing-test",
  source: "review_findings",
  count: 3,
  thisPr: true,
  ...over,
});

describe("report", () => {
  it("GivenAProblemNamingThisPr_WhenReported_ThenANoticeAndATableRowLinkToTheInbox", () => {
    const r = report(
      {
        projectId: "ai",
        swept: true,
        problems: [p(), p({ kind: "x", thisPr: false, source: "agent_tasks" })],
      },
      BASE,
    );
    expect(r.notices).toHaveLength(1);
    expect(r.notices[0]).toContain("https://cp.example/p/ai/inbox");
    expect(r.summary).toContain("| `missing-test` | 3 PR reviews | yes |");
    expect(r.summary).toContain("| `x` | 3 agent tasks |  |");
    expect(r.summary).toContain("Swept just now.");
  });

  it("GivenNoProblems_WhenReported_ThenTheSummarySaysSoAndNoNotice", () => {
    const r = report({ projectId: "ai", swept: false, problems: [] }, BASE);
    expect(r.notices).toEqual([]);
    expect(r.summary).toContain("No repeated problems");
    expect(r.summary).toContain("Not swept by this check");
    expect(r.summary).not.toContain("10 minutes");
  });

  it("GivenMarkupInTheAnswer_WhenReported_ThenItIsDropped", () => {
    const r = report(
      { projectId: "../evil", problems: [p({ kind: "[x](https://evil)" }), p({ count: "3" })] },
      BASE,
    );
    expect(r.summary).not.toContain("evil");
    expect(r.notices).toEqual([]);
    expect(cleanProblems("nope")).toEqual([]);
  });
});

describe("main", () => {
  const env = {
    CONTROL_PLANE_URL: BASE,
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.example/token?x=1",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token",
  };

  it("GivenAnAnswer_WhenRun_ThenItPostsWithTheOidcTokenAndWritesTheSummary", async () => {
    const summaryFile = join(mkdtempSync(join(tmpdir(), "rp-")), "summary.md");
    const fetchImpl = vi.fn(async (url) =>
      new URL(String(url)).host === "oidc.example"
        ? new Response(JSON.stringify({ value: "jwt" }))
        : new Response(JSON.stringify({ projectId: "ai", swept: true, problems: [p()] })),
    );
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await main({ ...env, GITHUB_STEP_SUMMARY: summaryFile }, fetchImpl);
    const [url, init] = fetchImpl.mock.calls[1];
    expect(url).toBe("https://cp.example/review/repeated-problems");
    expect(init.headers.authorization).toBe("Bearer jwt");
    expect(readFileSync(summaryFile, "utf8")).toContain("`missing-test`");
    expect(log.mock.calls.flat().join(" ")).not.toContain("jwt");
    log.mockRestore();
  });

  it.each([
    [
      "the control plane is down",
      async () => {
        throw new TypeError("fetch failed");
      },
    ],
    ["the control plane refuses", async () => new Response("{}", { status: 403 })],
  ])("Given%s_WhenRun_ThenAWarningAndNoThrow", async (_n, fetchImpl) => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await main(env, fetchImpl);
    expect(log.mock.calls.flat().join(" ")).toContain("::warning title=repeated-problems::");
    log.mockRestore();
  });

  it.each([
    ["no control plane URL", { ...env, CONTROL_PLANE_URL: "" }],
    ["no OIDC token", { ...env, ACTIONS_ID_TOKEN_REQUEST_URL: "" }],
  ])("Given%s_WhenRun_ThenNothingIsFetched", async (_n, e) => {
    const fetchImpl = vi.fn();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await main(e, fetchImpl);
    expect(fetchImpl).not.toHaveBeenCalled();
    log.mockRestore();
  });
});
