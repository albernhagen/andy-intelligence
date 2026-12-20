import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  coverageNotice,
  changedLineCoverage,
  changedLines,
  gateOutput,
  groupOf,
  lineHits,
  ranges,
  render,
  summarize,
} from "./coverage-report.mjs";

const metrics = (covered, total) =>
  Object.fromEntries(
    ["lines", "statements", "functions", "branches"].map((m) => [m, { covered, total }]),
  );

// An istanbul record with one statement per line: `hits` maps line → run count.
const record = (hits) => ({
  statementMap: Object.fromEntries(
    Object.keys(hits).map((line, i) => [i, { start: { line: Number(line) } }]),
  ),
  s: Object.fromEntries(Object.values(hits).map((count, i) => [i, count])),
});

const diff = [
  "diff --git a/src/a.ts b/src/a.ts",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -1,0 +2,3 @@",
  "+x",
  "+y",
  "+z",
  "@@ -9 +12 @@",
  "+w",
  "diff --git a/old.ts b/old.ts",
  "--- a/old.ts",
  "+++ /dev/null",
  "@@ -1,2 +0,0 @@",
].join("\n");

describe("groupOf", () => {
  it.each([
    ["apps/api/src/x.ts", "apps/api"],
    ["packages/domain/src/a/b.ts", "packages/domain"],
    ["scripts/x.mjs", "scripts"],
    ["src/index.ts", "src"],
    ["index.ts", "(root)"],
    ["apps/x.ts", "apps"],
  ])("GivenFile%s_WhenGrouped_ThenItsPackage", (file, group) => {
    expect(groupOf(file)).toBe(group);
  });
});

describe("summarize", () => {
  it("GivenFilesInTwoPackages_WhenSummarized_ThenSumsPerPackageSortedAndSkipsTotal", () => {
    const rows = summarize(
      {
        total: metrics(0, 0),
        "/r/packages/b/src/x.ts": metrics(1, 4),
        "/r/packages/b/src/y.ts": metrics(2, 4),
        "/r/apps/a/src/z.ts": metrics(0, 0),
      },
      "/r",
    );
    expect(rows.map((r) => r.name)).toEqual(["apps/a", "packages/b"]);
    expect(rows[0].lines).toBe(100);
    expect(rows[1].lines).toBe(37.5);
  });
});

describe("changedLines", () => {
  it("GivenADiff_WhenRead_ThenAddedLinesPerFileAndDeletedFilesSkipped", () => {
    const files = changedLines(diff);
    expect([...files.keys()]).toEqual(["src/a.ts"]);
    expect([...files.get("src/a.ts")]).toEqual([2, 3, 4, 12]);
  });

  it("GivenAPureDeletionHunk_WhenRead_ThenNoLines", () => {
    const files = changedLines("+++ b/a.ts\n@@ -3,2 +2,0 @@\n");
    expect([...files.get("a.ts")]).toEqual([]);
  });
});

describe("lineHits", () => {
  it("GivenTwoStatementsOnALine_WhenRead_ThenSumsTheirHits", () => {
    const hits = lineHits({
      statementMap: { 0: { start: { line: 5 } }, 1: { start: { line: 5 } } },
      s: { 0: 0, 1: 2 },
    });
    expect(hits.get(5)).toBe(2);
  });
});

describe("changedLineCoverage", () => {
  it("GivenChangedLinesSomeRun_WhenMeasured_ThenCountsOnlyCodeLines", () => {
    const result = changedLineCoverage(
      { "/r/src/a.ts": record({ 2: 1, 3: 0, 4: 0, 50: 0 }), "/r/src/b.ts": record({ 1: 0 }) },
      diff,
      "/r",
    );
    expect(result).toMatchObject({ covered: 1, total: 3, percent: 33.3 });
    expect(result.files).toEqual([{ file: "src/a.ts", total: 3, missed: [3, 4] }]);
  });

  it("GivenNoMeasuredLinesChanged_WhenMeasured_ThenPercentNull", () => {
    expect(changedLineCoverage({}, diff, "/r").percent).toBeNull();
  });

  // AI-823: files another suite tests are listed apart, not counted.
  it("GivenAFileAnotherSuiteTests_WhenMeasured_ThenListedApartAndNotCounted", () => {
    const result = changedLineCoverage({ "/r/src/a.ts": record({ 2: 0, 3: 0 }) }, diff, "/r", [
      { pattern: "src/**", suite: "emulator" },
    ]);
    expect(result.percent).toBeNull();
    expect(result.elsewhere).toEqual([{ file: "src/a.ts", total: 2, suite: "emulator" }]);
  });
});

describe("ranges", () => {
  it("GivenSortedLines_WhenCollapsed_ThenRanges", () => {
    expect(ranges([3, 4, 5, 9, 11, 12])).toBe("3-5, 9, 11-12");
  });
});

describe("render", () => {
  const rows = [{ name: "src", lines: 90, statements: 90, functions: 90, branches: 80 }];

  const low = {
    covered: 1,
    total: 3,
    percent: 33.3,
    files: [{ file: "src/a.ts", total: 3, missed: [3, 4] }],
    elsewhere: [],
  };

  it("GivenNoPr_WhenRendered_ThenTableOnlyAndNoFailure", () => {
    const { markdown, failure } = render(rows, null);
    expect(markdown).toContain("| src | 90.0% | 90.0% | 90.0% | 80.0% |");
    expect(markdown).not.toContain("Changed lines");
    expect(failure).toBeNull();
  });

  it("GivenLowChangedLineCoverage_WhenRendered_ThenListsMissedLinesAndFails", () => {
    const { markdown, failure } = render(rows, low);
    expect(markdown).toContain("| `src/a.ts` | 3-4 |");
    expect(failure).toContain("33.3%");
  });

  it("GivenHighOrNoMeasuredChange_WhenRendered_ThenNoFailure", () => {
    const changed = { covered: 9, total: 10, percent: 90, files: [] };
    expect(render(rows, changed).failure).toBeNull();
    const none = { covered: 0, total: 0, percent: null, files: [] };
    expect(render(rows, none).failure).toBeNull();
  });

  it("GivenFilesAnotherSuiteTests_WhenRendered_ThenNamesTheSuite", () => {
    const changed = { ...low, elsewhere: [{ file: "s/x.ts", total: 4, suite: "emulator" }] };
    expect(render(rows, changed).markdown).toContain("| `s/x.ts` | 4 | emulator |");
  });
});

describe("gateOutput", () => {
  const changed = { files: [{ file: "src/a.ts", total: 3, missed: [3, 4] }] };

  it("GivenAFailure_WhenPrinted_ThenErrorAndTheUncoveredLines", () => {
    expect(gateOutput(changed, "Changed-line coverage is 33.3%", [])).toEqual({
      lines: [
        "::error title=Changed-line coverage::Changed-line coverage is 33.3%",
        "  src/a.ts: 3-4",
      ],
      failed: true,
    });
  });

  it("GivenTheAcceptLabel_WhenPrinted_ThenWarnsAndPasses", () => {
    const out = gateOutput(changed, "low", ["ratchet-accepted"]);
    expect(out.failed).toBe(false);
    expect(out.lines[0]).toBe("::warning::low (accepted: ratchet-accepted label)");
  });

  it("GivenNoFailure_WhenPrinted_ThenNothing", () => {
    expect(gateOutput(changed, null, [])).toEqual({ lines: [], failed: false });
  });
});

describe("CLI", () => {
  const script = join(import.meta.dirname, "coverage-report.mjs");

  it("GivenACoverageDirAndDiff_WhenRun_ThenAppendsSummaryAndFailsOnTheGate", () => {
    // Real path: on macOS tmpdir() is /var/…, but process.cwd() there reports /private/var/….
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "coverage-report-")));
    writeFileSync(
      join(dir, "coverage-summary.json"),
      JSON.stringify({ [join(dir, "src/a.ts")]: metrics(1, 2) }),
    );
    writeFileSync(
      join(dir, "coverage-final.json"),
      JSON.stringify({ [join(dir, "src/a.ts")]: record({ 2: 0, 3: 0 }) }),
    );
    writeFileSync(join(dir, "pr.diff"), diff);
    const summary = join(dir, "summary.md");
    const env = { ...process.env, GITHUB_STEP_SUMMARY: summary };
    delete env.GITHUB_EVENT_PATH;
    const result = spawnSync("node", [script, dir, join(dir, "pr.diff")], {
      cwd: dir,
      env,
      encoding: "utf8",
    });
    const out = result.stdout;
    expect(result.status).toBe(1);
    expect(readFileSync(summary, "utf8")).toContain("| src | 50.0%");
    expect(out).toContain("::error title=Changed-line coverage::Changed-line coverage is 0.0%");
    expect(out).toContain("  src/a.ts: 2-3");
    expect(out).toContain(
      "::notice title=Changed-line coverage::0.0% (0 of 2 changed code lines run in tests)",
    );
  });

  it("GivenNoMeasuredChange_WhenNoticed_ThenNone", () => {
    expect(coverageNotice(null)).toBeNull();
    expect(coverageNotice({ percent: null, covered: 0, total: 0, files: [] })).toBeNull();
    expect(coverageNotice({ percent: 87.5, covered: 7, total: 8, files: [] })).toBe(
      "::notice title=Changed-line coverage::87.5% (7 of 8 changed code lines run in tests)",
    );
  });

  it("GivenNoSummaryFile_WhenRun_ThenFails", () => {
    // Real path: on macOS tmpdir() is /var/…, but process.cwd() there reports /private/var/….
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "coverage-report-")));
    expect(() => execFileSync("node", [script, dir], { cwd: dir, stdio: "pipe" })).toThrow();
  });
});
