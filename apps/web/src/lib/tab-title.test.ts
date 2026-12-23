import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { APP_TITLE, pageTitle, tabTitle, waitingInScope } from "./tab-title";

describe("tab title (AI-553)", () => {
  it.each([
    ["/p/medi/inbox", "Inbox · medi"],
    ["/all/inbox", "Inbox · all projects"],
    ["/p/ai", "Board · ai"],
    ["/all/board", "Board · all projects"],
    ["/p/ai/board/list", "List · ai"],
    ["/all/board/plan", "Plan · all projects"],
    ["/all/insights", "Insights · all projects"],
    ["/p/ai/insights/metrics", "Metrics · ai"],
    ["/p/ai/insights/improve", "Improve · ai"],
    ["/p/ai/insights/releases", "Releases · ai"],
    ["/p/ai/product/brief", "Brief · ai"],
    ["/p/ai/m/9b238996", "Milestone · ai"],
    ["/p/ai/ready", "Ready · ai"],
    ["/p/ai/settings", "Settings · ai"],
    ["/p/ai/runs/r1", "Run · ai"],
    ["/p/ai/t/AI-553", "AI-553 · ai"],
    ["/p/ai/t/ai-7/", "AI-7 · ai"],
    ["/p/ai/t/12", "AI-12 · ai"],
    ["/settings/models", "Default models"],
    ["/settings/github/callback", "GitHub"],
    ["/projects/new", "Add project"],
  ])("GivenPath%s_WhenTitled_ThenTheTabReads%s", (path, title) => {
    expect(pageTitle(path)).toBe(title);
  });

  it.each(["/nowhere", "/p/ai/unknown", "/allotment"])(
    "GivenAnUnknownPath%s_WhenTitled_ThenTheTabKeepsTheAppName",
    (path) => {
      expect(pageTitle(path)).toBeNull();
      expect(tabTitle(path, null)).toBe(APP_TITLE);
    },
  );

  it("GivenItemsWaiting_WhenTitled_ThenTheCountLeadsInBrackets", () => {
    expect(tabTitle("/p/medi/inbox", 3)).toBe("[3] Inbox · medi");
    expect(tabTitle("/p/medi/inbox", 0)).toBe("Inbox · medi");
    expect(tabTitle("/p/medi/inbox", null)).toBe("Inbox · medi");
  });

  it("GivenCounts_WhenScoped_ThenAProjectCountsItsOwnAndAllCountsTheTotal", () => {
    const counts = { total: 5, byProject: new Map([["ai", 2]]) };
    expect(waitingInScope(counts, { kind: "all" })).toBe(5);
    expect(waitingInScope(counts, { kind: "project", projectId: "ai" })).toBe(2);
    expect(waitingInScope(counts, { kind: "project", projectId: "medi" })).toBe(0);
    expect(waitingInScope(null, { kind: "all" })).toBeNull();
  });

  it("GivenEveryRouteInTheRouter_WhenTitled_ThenEachNamesItsPage", () => {
    const router = readFileSync(path.join(import.meta.dirname, "../router.tsx"), "utf8");
    const paths = [...router.matchAll(/path: "([^"]+)"/g)]
      .map((m) => m[1] ?? "")
      // "/" only redirects; the ticket route is relative to the board's.
      .filter((p) => p !== "/")
      .map((p) => (p.startsWith("/") ? p : `/p/$projectId/${p}`))
      .map((p) => p.replace(/\$[A-Za-z]+/g, (param) => (param === "$ticketRef" ? "AI-1" : "ai")));
    expect(paths.length).toBeGreaterThan(20);
    for (const path of paths) expect([path, pageTitle(path)]).not.toEqual([path, null]);
  });
});
