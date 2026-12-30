import type { BaselineRepoStatus, CatchUpView, ProjectBaselineStatus } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import { groupRollouts, type RolloutInput } from "./baseline-rollouts";

/** AI-1057: one row per platform change, each readable project's state in it. */

const LATEST = "abcdef1234567890abcdef1234567890abcdef12";

const read = (repo: string, over: Partial<Extract<BaselineRepoStatus, { state: "read" }>> = {}) =>
  ({
    repo,
    state: "read",
    record: { version: LATEST, updated: "2026-12-01", deployKind: null },
    latest: LATEST,
    upToDate: true,
    behind: false,
    drift: [],
    deviations: [],
    missingChecks: [],
    appFixable: 0,
    openPr: null,
    readAt: "2026-12-23T00:00:00.000Z",
    ...over,
  }) satisfies BaselineRepoStatus;

const differs = { path: "lefthook.yml", kind: "differs", note: "", fixer: "app" } as const;

const catchUp = (over: Partial<CatchUpView>): CatchUpView => ({
  id: "vitest-isolate",
  title: "Turn off vitest isolate",
  source: "AI-513",
  status: "done",
  ticketKey: null,
  stage: null,
  note: null,
  canStart: false,
  ...over,
});

const project = (
  projectId: string,
  repos: BaselineRepoStatus[],
  catchUps: CatchUpView[] = [],
  catchUpError: string | null = null,
): RolloutInput => ({
  projectId,
  name: projectId.toUpperCase(),
  status: {
    connected: true,
    repos,
    cli: "",
    catchUps,
    catchUpError,
    settingsTicket: null,
  } satisfies ProjectBaselineStatus,
  error: null,
});

describe("groupRollouts", () => {
  it("shows one rollout for the latest version with each project applied, in progress or failed", () => {
    const rollouts = groupRollouts([
      project("medi", [read("a/medi")]),
      project("shop", [
        read("a/shop", {
          upToDate: false,
          drift: [differs],
          appFixable: 1,
          openPr: { number: 7, url: "https://github.com/a/shop/pull/7", current: true },
        }),
      ]),
      project("blog", [read("a/blog", { upToDate: false, drift: [differs], appFixable: 1 })]),
    ]);
    expect(rollouts).toHaveLength(1);
    const [version] = rollouts;
    expect(version?.kind).toBe("version");
    expect(version?.key).toBe(LATEST);
    expect(version?.title).toBe("Platform files at abcdef1");
    expect(version?.projects.map((p) => [p.projectId, p.state])).toEqual([
      ["medi", "applied"],
      ["shop", "in_progress"],
      ["blog", "failed"],
    ]);
    expect(version?.projects[1]?.prUrl).toBe("https://github.com/a/shop/pull/7");
    expect(version?.counts).toEqual({ applied: 1, in_progress: 1, failed: 1, not_checked: 0 });
  });

  it("gives a failed project's cause", () => {
    const [version] = groupRollouts([
      project("blog", [
        read("a/blog", {
          upToDate: false,
          drift: [differs],
          appFixable: 1,
          openPr: { number: 3, url: "https://github.com/a/blog/pull/3", current: false },
        }),
      ]),
    ]);
    expect(version?.projects[0]?.note).toBe(
      "a/blog: 1 file differs (lefthook.yml); PR #3 is open but doesn't hold this version",
    );
  });

  it("shows a project whose repos couldn't be read, or are past the cap, as not checked with the reason", () => {
    const [version] = groupRollouts([
      project("medi", [read("a/medi"), { repo: "a/api", state: "error", error: "404" }]),
      project("shop", [
        read("a/shop"),
        { repo: "a/six", state: "skipped", error: "only the first 5 repos are checked" },
      ]),
    ]);
    expect(version?.projects.map((p) => [p.state, p.note])).toEqual([
      ["not_checked", "a/api: couldn't read it: 404"],
      ["not_checked", "a/six: not checked: only the first 5 repos are checked"],
    ]);
  });

  it("shows a project that wasn't read at all as not checked in every rollout", () => {
    const rollouts = groupRollouts([
      project("medi", [read("a/medi")], [catchUp({})]),
      {
        projectId: "shop",
        name: "SHOP",
        status: null,
        error: "only the first 10 managed projects are checked",
      },
    ]);
    expect(rollouts.map((r) => r.projects.find((p) => p.projectId === "shop")?.state)).toEqual([
      "not_checked",
      "not_checked",
    ]);
    expect(rollouts[1]?.projects.find((p) => p.projectId === "shop")?.note).toBe(
      "only the first 10 managed projects are checked",
    );
  });

  it("groups manual updates by entry with each project's ticket state", () => {
    const rollouts = groupRollouts([
      project("medi", [read("a/medi")], [catchUp({ status: "done" })]),
      project(
        "shop",
        [read("a/shop")],
        [catchUp({ status: "ticketed", ticketKey: "SHOP-4", stage: "in_progress" })],
      ),
      project(
        "blog",
        [read("a/blog")],
        [
          catchUp({
            status: "ticketed",
            ticketKey: "BLOG-2",
            stage: "cancelled",
            canStart: true,
            note: "BLOG-2 ended (cancelled) and it still applies",
          }),
        ],
      ),
      project("docs", [read("a/docs")], [catchUp({ status: "not_applicable" })]),
    ]);
    const manual = rollouts[1];
    expect(manual?.kind).toBe("manual_update");
    expect(manual?.key).toBe("vitest-isolate");
    expect(manual?.title).toBe("Manual update: Turn off vitest isolate (from AI-513)");
    expect(manual?.projects.map((p) => [p.projectId, p.state, p.ticketKey])).toEqual([
      ["medi", "applied", null],
      ["shop", "in_progress", "SHOP-4"],
      ["blog", "failed", "BLOG-2"],
    ]);
    expect(manual?.projects[2]?.note).toContain("ended (cancelled)");
  });

  it("shows a project whose manual updates couldn't be read as not checked in each manual update", () => {
    const rollouts = groupRollouts([
      project("medi", [read("a/medi")], [catchUp({})]),
      project("shop", [read("a/shop")], [], "ledger down"),
    ]);
    expect(rollouts[1]?.projects.find((p) => p.projectId === "shop")).toMatchObject({
      state: "not_checked",
      note: "its manual updates couldn't be read: ledger down",
    });
  });

  it("leaves out the platform source repo and a project with no managed repo", () => {
    const rollouts = groupRollouts([
      project("ai", [{ repo: "albernhagen/andy-intelligence", state: "source", error: null }]),
    ]);
    expect(rollouts).toEqual([]);
  });

  it("lists and counts only the projects it is given", () => {
    const [version] = groupRollouts([project("medi", [read("a/medi")])]);
    expect(version?.projects.map((p) => p.projectId)).toEqual(["medi"]);
    expect(version?.counts.applied).toBe(1);
  });

  it("shows a failed automatic update's cause: in progress while its retry waits, failed after it (AI-1059)", () => {
    const failing = (
      updateFailure: NonNullable<Extract<BaselineRepoStatus, { state: "read" }>["updateFailure"]>,
    ) =>
      project("medi", [
        read("a/medi", { upToDate: false, drift: [differs], appFixable: 1, updateFailure }),
      ]);
    const base = { cause: "rate_limit" as const, error: "API rate limit exceeded" };
    const [waiting] = groupRollouts([
      failing({ ...base, retryAt: "2026-12-23T01:00:00.000Z", retried: false }),
    ]);
    expect(waiting?.projects[0]).toEqual(
      expect.objectContaining({
        state: "in_progress",
        note: "a/medi: the update PR couldn't open: GitHub's API limit for the App: API rate limit exceeded; the App tries once more at 2026-12-23T01:00:00.000Z",
      }),
    );
    const [after] = groupRollouts([failing({ ...base, retryAt: null, retried: true })]);
    expect(after?.projects[0]?.state).toBe("failed");
    expect(after?.projects[0]?.note).toContain(
      "the one retry failed too, so it isn't retried again",
    );
  });
});
