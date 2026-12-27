import { afterEach, describe, expect, it } from "vitest";
import { loadScope, saveScope, scopeFromPath, scopePath, sectionFromPath } from "./scope";

afterEach(() => window.localStorage.clear());

describe("scope", () => {
  it.each([
    ["/all/inbox", { kind: "all" }],
    ["/all", { kind: "all" }],
    ["/p/ai", { kind: "project", projectId: "ai" }],
    ["/p/ai/t/AI-2", { kind: "project", projectId: "ai" }],
    ["/settings/github", null],
    ["/allotment", null],
    ["/p/%zz/inbox", { kind: "project", projectId: "%zz" }],
  ])("GivenPath%s_WhenParsed_ThenScopeIsNamed", (path, scope) => {
    expect(scopeFromPath(path)).toEqual(scope);
  });

  it.each([
    ["/p/ai", "board"],
    ["/p/ai/t/AI-2", "board"],
    ["/all/board", "board"],
    ["/p/ai/inbox", "inbox"],
    ["/all/inbox", "inbox"],
    // AI-775: the board's views and Insights' views.
    ["/p/ai/milestones", "plan"],
    ["/all/board/list", "list"],
    ["/all/insights", "insights"],
    ["/p/ai/insights/metrics", "metrics"],
    ["/p/ai/insights/improve", "improve"],
    ["/all/insights/improve", "improve"],
    ["/p/ai/insights/releases", "releases"],
    ["/all/insights/releases", null],
    ["/p/ai/product", "product"],
    ["/p/ai/product/brief", "product"],
    ["/p/ai/architecture", "architecture"],
    // AI-1009: the plan change page is reached from Product, so Product is current, not Board.
    ["/p/ai/plan", "product"],
    ["/settings/github", null],
    // AI-379: the setup path is no destination, so the bottom bar doesn't mark Board.
    ["/p/ai/setup", null],
    ["/p/ai/settings", null],
    // AI-405: a milestone's page sits under Plan, its own sidebar link (AI-1291).
    ["/p/ai/m/9b238996-e316-4f1e-a522-52e155bfe6ed", "plan"],
  ])("GivenPath%s_WhenParsed_ThenSectionIs%s", (path, section) => {
    expect(sectionFromPath(path)).toBe(section);
  });

  it("GivenAScopeAndSection_WhenLinked_ThenPathsMatchTheRoutes", () => {
    const ai = { kind: "project", projectId: "ai" } as const;
    expect(scopePath(ai, "board")).toBe("/p/ai");
    expect(scopePath(ai, "inbox")).toBe("/p/ai/inbox");
    expect(scopePath({ kind: "all" }, "board")).toBe("/all/board");
    expect(scopePath({ kind: "all" }, "inbox")).toBe("/all/inbox");
    expect(scopePath(ai, "plan")).toBe("/p/ai/milestones");
    expect(scopePath({ kind: "all" }, "list")).toBe("/all/board/list");
    expect(scopePath(ai, "metrics")).toBe("/p/ai/insights/metrics");
    expect(scopePath({ kind: "all" }, "insights")).toBe("/all/insights");
    expect(scopePath(ai, "releases")).toBe("/p/ai/insights/releases");
    // Releases are per project: under All projects the link opens State.
    expect(scopePath({ kind: "all" }, "releases")).toBe("/all/insights");
    expect(scopePath({ kind: "all" }, "product")).toBe("/all/product");
  });

  it("GivenNothingStored_WhenLoaded_ThenAllProjects", () => {
    expect(loadScope()).toEqual({ kind: "all" });
  });

  it("GivenAProjectSaved_WhenLoaded_ThenThatProject", () => {
    saveScope({ kind: "project", projectId: "ai" });
    expect(loadScope()).toEqual({ kind: "project", projectId: "ai" });
    saveScope({ kind: "all" });
    expect(loadScope()).toEqual({ kind: "all" });
  });

  it("GivenAMalformedProjectId_WhenSavedOrLoaded_ThenItIsIgnored", () => {
    saveScope({ kind: "project", projectId: "ai" });
    saveScope({ kind: "project", projectId: "../evil" });
    expect(loadScope()).toEqual({ kind: "project", projectId: "ai" });
    window.localStorage.setItem("andy.scope", "p:<script>");
    expect(loadScope()).toEqual({ kind: "all" });
  });
});
