import type { CodeHostEvent, Project, Run } from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { pathsOutsideTouches } from "./dispatch-conflicts";
import { PrTouchesCheck } from "./pr-touches-check";

/** AI-854: changed files against the build's touches: a warning on the ticket, never a hold. */

describe("pathsOutsideTouches", () => {
  it("lists paths no entry covers; a literal covers what is under it", () => {
    expect(
      pathsOutsideTouches(
        ["packages/domain/src/gate.ts", "apps/web/**", "docs/features"],
        ["packages/domain/src/gate.ts", "apps/web/a/b.ts", "docs/features/x.md", "README.md"],
      ),
    ).toEqual(["README.md"]);
  });
  it("is null for prose or empty touches: nothing to compare", () => {
    expect(pathsOutsideTouches(["PR checks", "ticket detail"], ["a.ts"])).toBeNull();
    expect(pathsOutsideTouches([], ["a.ts"])).toBeNull();
  });
});

const project = { id: "p1" } as Project;
const baseRun = {
  id: "r1",
  projectId: "p1",
  ticketId: "t1",
  step: "build",
  status: "succeeded",
  branch: "agent/AI-1/r1",
  outcome: null,
  touches: ["apps/web/**"],
  touchesCheck: null,
  touchesOutside: [],
} as unknown as Run;

const event = (action = "synchronize", headRef = "agent/AI-1/r1"): CodeHostEvent =>
  ({
    kind: "pull_request",
    action,
    repo: "o/r",
    deliveryId: "d",
    pullRequest: { number: 7, headRef, fromFork: false, state: "open" },
  }) as unknown as CodeHostEvent;

describe("PrTouchesCheck", () => {
  let run: Run;
  let files: { items: { path: string; previousPath: string | null }[]; complete: boolean };
  let listError: Error | null;
  let comments: string[];
  let check: PrTouchesCheck;
  let narrowed: string[][];
  let narrows: boolean;
  let wakes: string[];
  let wakeError: Error | null;

  beforeEach(() => {
    narrows = true;
    wakes = [];
    wakeError = null;
    run = { ...baseRun };
    files = { items: [], complete: true };
    listError = null;
    comments = [];
    narrowed = [];
    check = new PrTouchesCheck(
      {
        listChangedFiles: async () => {
          if (listError) throw listError;
          return files;
        },
      },
      {
        getTicket: async () => ({ id: "t1", projectId: "p1", key: "AI-1" }) as never,
        addComment: async (_p: string, _t: string, body: string) => {
          comments.push(body);
          return {} as never;
        },
      },
      {
        get: async () => run,
        update: vi.fn(async (_id: string, patch: Partial<Run>) => {
          run = { ...run, ...patch };
          return run;
        }),
      },
      {
        narrow: async (_p: string, _t: string, changed: readonly string[]) => {
          narrowed.push([...changed]);
          return narrows;
        },
      },
      async (projectId: string) => {
        if (wakeError) throw wakeError;
        wakes.push(projectId);
      },
    );
  });

  it("warns on the ticket with the file outside the touches, and counts it on the run", async () => {
    files.items = [
      { path: "apps/web/a.ts", previousPath: null },
      { path: "packages/x.ts", previousPath: null },
    ];
    expect(await check.check(event(), project)).toEqual({ result: "outside", commented: true });
    expect(comments).toHaveLength(1);
    expect(comments[0]).toContain("packages/x.ts");
    expect(comments[0]).not.toContain("apps/web/a.ts");
    expect(run.touchesCheck).toBe("outside");
    expect(run.touchesOutside).toEqual(["packages/x.ts"]);
  });

  it("shows no warning when every file is within the touches", async () => {
    files.items = [{ path: "apps/web/a.ts", previousPath: null }];
    expect(await check.check(event(), project)).toEqual({ result: "ok", commented: false });
    expect(comments).toEqual([]);
  });

  it("says `touches check unavailable` when the files can't be read", async () => {
    listError = new Error("rate limited");
    expect(await check.check(event(), project)).toEqual({ result: "unavailable", commented: true });
    expect(comments[0]).toContain("touches check unavailable");
    // The same result on the next push stays quiet.
    expect(await check.check(event(), project)).toEqual({
      result: "unavailable",
      commented: false,
    });
    expect(comments).toHaveLength(1);
  });

  it("treats a cut-short listing with nothing outside as unavailable", async () => {
    files = { items: [{ path: "apps/web/a.ts", previousPath: null }], complete: false };
    expect((await check.check(event(), project)).result).toBe("unavailable");
  });

  it("warns once per finding, again when the finding changes", async () => {
    files.items = [{ path: "a.ts", previousPath: null }];
    await check.check(event(), project);
    await check.check(event(), project);
    files.items.push({ path: "b.ts", previousPath: null });
    await check.check(event(), project);
    expect(comments).toHaveLength(2);
  });

  it("narrows the ticket's lease to every changed path on a complete listing (AI-1168)", async () => {
    files.items = [{ path: "apps/web/b.ts", previousPath: "old/b.ts" }];
    await check.check(event(), project);
    expect(narrowed).toEqual([["apps/web/b.ts", "old/b.ts"]]);
    files.complete = false;
    await check.check(event(), project);
    listError = new Error("rate limited");
    await check.check(event(), project);
    expect(narrowed).toHaveLength(1);
  });

  it("GivenThePrOpensBeforeItsBuildReports_WhenChecked_ThenTheLeaseNarrowsAndTheRunRecordsIt (AI-1395)", async () => {
    // The executor opens the PR seconds before the build task reports; the branch isn't recorded yet.
    run = { ...baseRun, status: "running", branch: null };
    files.items = [
      { path: "apps/web/a.ts", previousPath: null },
      { path: "packages/x.ts", previousPath: null },
    ];
    expect(await check.check(event("opened"), project)).toEqual({
      result: "outside",
      commented: true,
    });
    expect(narrowed).toEqual([["apps/web/a.ts", "packages/x.ts"]]);
    expect(run.touchesCheck).toBe("outside");
  });

  it("GivenARunningBuildOnAnotherBranchOrAFailedOne_WhenChecked_ThenIgnored (AI-1395)", async () => {
    files.items = [{ path: "apps/web/a.ts", previousPath: null }];
    run = { ...baseRun, status: "running", branch: "agent/AI-1/other" };
    expect(await check.check(event("opened"), project)).toEqual({ result: "ignored" });
    run = { ...baseRun, status: "failed", branch: null };
    expect(await check.check(event("opened"), project)).toEqual({ result: "ignored" });
    run = { ...baseRun, status: "running", branch: null, step: "fix" };
    expect(await check.check(event("opened"), project)).toEqual({ result: "ignored" });
    expect(narrowed).toEqual([]);
  });

  it("GivenALeaseNarrowed_WhenChecked_ThenTheProjectsBuildQueueIsWoken (AI-1232)", async () => {
    files.items = [{ path: "apps/web/a.ts", previousPath: null }];
    await check.check(event(), project);
    expect(wakes).toEqual(["p1"]);
  });

  it("GivenALeaseAlreadyNarrowed_WhenChecked_ThenNoWake (AI-1232)", async () => {
    narrows = false;
    files.items = [{ path: "apps/web/a.ts", previousPath: null }];
    await check.check(event(), project);
    expect(narrowed).toHaveLength(1);
    expect(wakes).toEqual([]);
  });

  it("GivenAWakeThatFails_WhenChecked_ThenTheCheckStillFinishes (AI-1232)", async () => {
    wakeError = new Error("queue down");
    files.items = [{ path: "apps/web/a.ts", previousPath: null }];
    expect(await check.check(event(), project)).toEqual({ result: "ok", commented: false });
    expect(narrowed).toHaveLength(1);
  });

  it("checks a rename's old path too", async () => {
    files.items = [{ path: "apps/web/b.ts", previousPath: "old/b.ts" }];
    expect((await check.check(event(), project)).result).toBe("outside");
  });

  it("ignores prose or empty touches even when the file listing fails", async () => {
    listError = new Error("rate limited");
    for (const touches of [["PR checks"], []]) {
      run = { ...baseRun, touches };
      expect(await check.check(event(), project)).toEqual({ result: "ignored" });
    }
    expect(comments).toEqual([]);
  });

  it("ignores prose touches, other branches and closed events", async () => {
    files.items = [{ path: "a.ts", previousPath: null }];
    run = { ...run, touches: ["PR checks"] };
    expect(await check.check(event(), project)).toEqual({ result: "ignored" });
    run = { ...baseRun };
    expect(await check.check(event("synchronize", "feature/x"), project)).toEqual({
      result: "ignored",
    });
    expect(await check.check(event("closed"), project)).toEqual({ result: "ignored" });
    expect(comments).toEqual([]);
  });
});
