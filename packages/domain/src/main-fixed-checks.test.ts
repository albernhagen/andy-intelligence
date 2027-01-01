import type { Run } from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mainFixedSync, mainRetryDue, mainRetryOf, testFilesIn } from "./main-fixed-checks";

// AI-1529: which test files a stopped task's checks failed in, and which stop gets its retry early.

describe("testFilesIn", () => {
  it.each([
    ["FAIL  infra/plan.test.ts > writes: EROFS", ["infra/plan.test.ts"]],
    ["❯ ./src/a.spec.tsx:12:3 and (b/c_test.go:9).", ["src/a.spec.tsx", "b/c_test.go"]],
    ["FAILED tests/test_api.py::test_x - OSError", ["tests/test_api.py"]],
    ["in infra/main.tftest.hcl, FooTest.java", ["infra/main.tftest.hcl", "FooTest.java"]],
    ["/home/runner/work/medi/infra/x.test.ts:1", ["/home/runner/work/medi/infra/x.test.ts"]],
    // Files that passed, sources, commands and dependencies say nothing about the failure.
    ["✓ src/ok.test.ts (3 tests) PASS b.test.ts ok c_test.go", []],
    [" ✓ |@andy/domain| src/ok.test.ts (3 tests)\n ↓ |@andy/domain| src/skip.test.ts", []],
    ["\u001b[32m✓\u001b[39m |\u001b[32m@andy/web\u001b[39m| src/ok.test.ts 5ms", []],
    [
      "✓ |@andy/domain| src/ok.test.ts 5ms FAIL |@andy/domain| src/bad.test.ts > works",
      ["src/bad.test.ts"],
    ],
    [" ❯ |@andy/domain| src/bad.test.ts (3 tests | 1 failed)", ["src/bad.test.ts"]],
    ["pnpm test failed: src/a.ts:3 node_modules/x/a.test.js latest.ts https://x.dev/a", []],
  ])("GivenOutput_%s_WhenRead_ThenItsFailedTestFiles", (text, files) => {
    expect(testFilesIn([null, text])).toEqual(files);
  });

  it("GivenManyOrRepeatedFiles_WhenRead_ThenEachOnceAndAtMostTwenty", () => {
    const many = Array.from({ length: 30 }, (_, i) => `a${i}.test.ts`).join(" ");
    expect(testFilesIn(["a0.test.ts", many])).toHaveLength(20);
  });
});

const sha = (c: string) => c.repeat(40);
const PR = { headSha: sha("a"), baseRef: "main" };
const FAILED = { mainSha: sha("1"), failedFiles: ["src/plan.test.ts"] };

describe("mainFixedSync", () => {
  const sync = (id: string, over: object = {}) =>
    ({
      id,
      step: "sync",
      syncRun: { headSha: sha("a"), outcome: "checks_failed", ...FAILED, ...over },
    }) as unknown as Run;
  const host = (...files: string[]) => ({
    listCommitsBetween: vi.fn(async () => ({
      status: "ahead" as const,
      commits: { items: [], complete: true },
      files: { items: files, complete: true },
    })),
  });
  const ask = (h: ReturnType<typeof host>, ...runs: Run[]) =>
    mainFixedSync(h, "o/r", PR, runs, () => true);

  beforeEach(() => void vi.spyOn(console, "log").mockImplementation(() => {}));

  it("GivenMainChangedTheFailedTest_WhenAsked_ThenYesByItsPathInTheRepo", async () => {
    const changed = host("infra/src/plan.test.ts");
    expect(await ask(changed, sync("s"))).toBe(true);
    expect(changed.listCommitsBetween).toHaveBeenCalledWith("o/r", sha("1"), "main");
    expect(await ask(host("infra/src/other-plan.test.ts"), sync("s"))).toBe(false);
  });

  it.each([
    ["the head had its retry", [sync("s2"), sync("s1")]],
    ["the head had a retry that ended with no outcome", [sync("s2", { outcome: null }), sync("s")]],
    ["the stop is on another head", [sync("s", { headSha: sha("b") })]],
    ["it stopped on a conflict", [sync("s", { outcome: "conflict_unresolved" })]],
    ["main's tip at its start is unknown", [sync("s", { mainSha: null })]],
    ["no failed test file is known", [sync("s", { failedFiles: undefined })]],
    [
      "the platform stopped it",
      [
        sync("s", {
          reason:
            "The executor ran the project's checks after the agent and they did not pass (the checks did not run); nothing was pushed.",
        }),
      ],
    ],
  ])("Given_%s_WhenAsked_ThenNoWithoutARead", async (_, runs) => {
    const changed = host("src/plan.test.ts");
    expect(await ask(changed, ...runs)).toBe(false);
    expect(changed.listCommitsBetween).not.toHaveBeenCalled();
  });

  it("GivenGitHubFails_WhenAsked_ThenTheStopHolds", async () => {
    const failing = host();
    failing.listCommitsBetween.mockRejectedValue(new Error("502"));
    expect(await ask(failing, sync("s"))).toBe(false);
  });
});

describe("mainRetryOf", () => {
  const fix = (id: string, over: object = {}) =>
    ({
      id,
      step: "fix",
      fixRun: { headSha: sha("a"), outcome: "not_fixed", ...FAILED, ...over },
    }) as unknown as Run;

  it("GivenTheOnlyFixOnTheHeadStoppedByTests_WhenAsked_ThenItMayRetry", () => {
    const older = fix("f0", { headSha: sha("0"), outcome: "fixed" });
    expect(mainRetryOf([fix("f1"), older], sha("a"))?.id).toBe("f1");
  });

  it.each([
    ["another fix ran on the head", [fix("f2"), fix("f1")]],
    ["it already had it", [fix("f1", { mainRetryAt: "2026-12-31T00:00:00.000Z" })]],
    ["it is that retry", [fix("f2"), fix("f1", { headSha: sha("0"), mainRetryAt: "x" })]],
    [
      "it is that retry, on the merge's known head",
      [fix("f2"), fix("f1", { headSha: sha("0"), mainRetryAt: "x", mainRetryHeadSha: sha("a") })],
    ],
    ["it follows a stopped update from main", [fix("f1", { afterSync: "s1" })]],
    ["it stopped on no test file", [fix("f1", { failedFiles: undefined })]],
    ["the PR has a newer head", [fix("f1", { headSha: sha("0") })]],
    ["the PR has no fix task", []],
  ])("Given_%s_WhenAsked_ThenNone", (_, fixes) => {
    expect(mainRetryOf(fixes, sha("a"))).toBeNull();
  });

  it("GivenTheMergesHeadIsKnown_WhenALaterHeadsFixStops_ThenItMayRetryToo", () => {
    const merged = { headSha: sha("0"), mainRetryAt: "x", mainRetryHeadSha: sha("b") };
    expect(mainRetryOf([fix("f2"), fix("f1", merged)], sha("a"))?.id).toBe("f2");
  });

  it.each([
    [true, ["src/plan.test.ts"]],
    [false, undefined],
  ])(
    "GivenThePrsFileListIsComplete_%s_WhenDue_ThenOnlyThenItIsTrusted",
    async (complete, files) => {
      const host = {
        listCommitsBetween: async () => ({
          status: "ahead" as const,
          commits: { items: [], complete: true },
          files: { items: ["src/plan.test.ts"], complete: true },
        }),
        listChangedFiles: async () => ({ items: [], complete }),
      };
      const due = await mainRetryDue(host, "o/r", { ...PR, number: 1 }, [fix("f1")]);
      expect(due?.files).toEqual(files);
    },
  );
});
