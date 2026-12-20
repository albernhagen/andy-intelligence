import { describe, expect, it } from "vitest";
import {
  coverageFloors,
  coverageGateProblems,
  floorProblems,
  ignoreEntries,
  knipProblems,
  parseJsonc,
  prLabels,
  knipMoveProblems,
  ratchetProblems,
  vitestFloorProblems,
  ratchetReport,
  suppressionProblems,
} from "./ratchet.mjs";

const suppressions = (counts) =>
  JSON.stringify(
    Object.fromEntries(
      Object.entries(counts).map(([file, rules]) => [
        file,
        Object.fromEntries(Object.entries(rules).map(([rule, count]) => [rule, { count }])),
      ]),
    ),
  );

describe("suppressionProblems", () => {
  const base = suppressions({ "a.ts": { complexity: 2 }, "b.ts": { complexity: 1 } });

  it("GivenARuleCountRises_WhenChecked_ThenNamesTheRuleAndFile", () => {
    const head = suppressions({ "a.ts": { complexity: 3 }, "b.ts": { complexity: 1 } });
    expect(suppressionProblems(base, head)).toEqual([
      "eslint-suppressions.json: rule complexity rose from 3 to 4 suppressed findings (a.ts: 2 to 3)",
    ]);
  });

  it("GivenANewRuleSuppressed_WhenChecked_ThenFails", () => {
    const head = suppressions({
      "a.ts": { complexity: 2, "max-params": 1 },
      "b.ts": { complexity: 1 },
    });
    expect(suppressionProblems(base, head)).toEqual([
      "eslint-suppressions.json: rule max-params rose from 0 to 1 suppressed findings (a.ts: 0 to 1)",
    ]);
  });

  it("GivenCountsLoweredOrMovedBetweenFiles_WhenChecked_ThenPasses", () => {
    expect(suppressionProblems(base, suppressions({ "a.ts": { complexity: 1 } }))).toEqual([]);
    expect(suppressionProblems(base, suppressions({ "c.ts": { complexity: 3 } }))).toEqual([]);
    expect(suppressionProblems(base, null)).toEqual([]);
  });

  it("GivenNoFileOnTheBase_WhenOneIsAdded_ThenEveryRuleCountsFromZero", () => {
    expect(suppressionProblems(null, suppressions({ "a.ts": { complexity: 1 } }))).toHaveLength(1);
  });
});

describe("parseJsonc", () => {
  it("GivenCommentsAndTrailingCommas_WhenParsed_ThenKeepsStrings", () => {
    const text = '// head\n{ "url": "https://x//y", /* note */ "a": [1, 2,], }\n';
    expect(parseJsonc(text)).toEqual({ url: "https://x//y", a: [1, 2] });
  });
});

describe("ignoreEntries", () => {
  it("GivenIgnoreKeysAtAnyDepth_WhenListed_ThenOneEntryPerValue", () => {
    const config = {
      ignoreExportsUsedInFile: true,
      workspaces: { "apps/api": { ignoreDependencies: ["zod"], entry: ["x"] } },
      ignoreIssues: { "a.ts": ["exports", "types"] },
    };
    expect([...ignoreEntries(config)]).toEqual([
      ".ignoreExportsUsedInFile: true",
      '.workspaces["apps/api"].ignoreDependencies: "zod"',
      '.ignoreIssues["a.ts"]: "exports"',
      '.ignoreIssues["a.ts"]: "types"',
    ]);
  });
});

describe("knipProblems", () => {
  const base = '{ "ignoreIssues": { "a.ts": ["exports"] }, // baseline\n }';

  it("GivenAnAddedIgnoreEntry_WhenChecked_ThenNamesTheFileAndEntry", () => {
    const head = '{ "ignoreIssues": { "a.ts": ["exports", "types"], "b.ts": ["files"] } }';
    expect(knipProblems(base, head, "knip.jsonc")).toEqual([
      'knip.jsonc: added ignore entry ignoreIssues["a.ts"]: "types"',
      'knip.jsonc: added ignore entry ignoreIssues["b.ts"]: "files"',
    ]);
  });

  it("GivenARemovedIgnoreEntry_WhenChecked_ThenPasses", () => {
    expect(knipProblems(base, '{ "ignoreIssues": {} }', "knip.jsonc")).toEqual([]);
  });
});

describe("coverageFloors", () => {
  it("GivenGlobFloorsAndTopLevelMetrics_WhenRead_ThenEachByItsKey", () => {
    const text = `// lines: 1 in a comment
const floors = {
  "src/**": { lines: 90, branches: 77 },
  'lib/**': { lines: 6 },
};
/* exclude */ const exclude = ["**/*.test.*", "src/**"];
export default { test: { coverage: { thresholds: { functions: 80, ...floors } } } };`;
    expect(Object.fromEntries(coverageFloors(text))).toEqual({
      "src/**": { lines: 90, branches: 77 },
      "lib/**": { lines: 6 },
      thresholds: { functions: 80 },
    });
  });
});

describe("floorProblems", () => {
  const base = 'const t = { "src/**": { lines: 90, branches: 77 }, "lib/**": { lines: 6 } };';

  it("GivenALoweredOrRemovedFloor_WhenChecked_ThenNamesFileAndFloor", () => {
    const head = 'const t = { "src/**": { lines: 89, branches: 77 } };';
    expect(floorProblems(base, head, "vitest.config.ts")).toEqual([
      "vitest.config.ts: lowered coverage floor src/** lines from 90 to 89",
      "vitest.config.ts: removed coverage floor lib/** lines (was 6)",
    ]);
  });

  it("GivenARaisedFloor_WhenChecked_ThenPasses", () => {
    const head = 'const t = { "src/**": { lines: 92, branches: 78 }, "lib/**": { lines: 6 } };';
    expect(floorProblems(base, head, "vitest.config.ts")).toEqual([]);
  });
});

describe("coverageGateProblems", () => {
  it("GivenAnAddedOtherSuitesPattern_WhenChecked_ThenFails", () => {
    const base = '{ "otherSuites": [{ "pattern": "a/**" }] }';
    const head = '{ "otherSuites": [{ "pattern": "a/**" }, { "pattern": "b/**" }] }';
    expect(coverageGateProblems(base, head)).toEqual([
      'coverage-gate.json: added otherSuites pattern "b/**" (left out of the gate)',
    ]);
    expect(coverageGateProblems(head, base)).toEqual([]);
  });
});

describe("ratchetProblems", () => {
  it("GivenTrackedFiles_WhenChecked_ThenReadsOnlyTheRatchetedOnes", () => {
    const base = { "knip.jsonc": "{}", "pkg/vitest.config.ts": "t = { x: { lines: 80 } }" };
    const head = {
      "knip.jsonc": '{ "ignore": ["x"] }',
      "pkg/vitest.config.ts": "t = { x: { lines: 70 } }",
    };
    const problems = ratchetProblems(
      ["knip.jsonc", "pkg/vitest.config.ts", "README.md"],
      (p) => head[p],
      (p) => base[p] ?? null,
    );
    expect(problems).toEqual([
      'knip.jsonc: added ignore entry ignore: "x"',
      "pkg/vitest.config.ts: lowered coverage floor x lines from 80 to 70",
    ]);
  });
});

describe("ratchetProblems and coverage-gate.json", () => {
  it("GivenNoGateFileOnTheBase_WhenAPatternIsAdded_ThenItFails", () => {
    const head = { "coverage-gate.json": '{ "otherSuites": [{ "pattern": "a/**" }] }' };
    expect(
      ratchetProblems(
        ["coverage-gate.json"],
        (p) => head[p],
        () => null,
      ),
    ).toEqual(['coverage-gate.json: added otherSuites pattern "a/**" (left out of the gate)']);
  });
});

describe("knipMoveProblems", () => {
  const base = { "knip.jsonc": "{}", "package.json": '{ "name": "x" }' };
  const read = (p) => base[p] ?? null;

  it("GivenTheBaseKnipConfigGone_WhenChecked_ThenItFails", () => {
    expect(knipMoveProblems(["package.json"], (p) => base[p], read)).toEqual([
      expect.stringContaining("knip.jsonc: removed"),
    ]);
  });

  it("GivenAScriptConfigOrAPackageKey_WhenAdded_ThenEachFails", () => {
    const head = { "package.json": '{ "name": "x", "knip": { "ignore": ["**"] } }' };
    expect(
      knipMoveProblems(["knip.jsonc", "knip.config.ts", "package.json"], (p) => head[p], read),
    ).toEqual([
      "knip.config.ts: added a knip config the ratchet can't read",
      "package.json: added a knip key the ratchet can't read",
    ]);
  });

  it("GivenNothingMoved_WhenChecked_ThenItPasses", () => {
    expect(knipMoveProblems(["knip.jsonc", "package.json"], (p) => base[p], read)).toEqual([]);
  });
});

describe("vitestFloorProblems", () => {
  const base = { "pkg/vitest.config.ts": "t = { x: { lines: 80 } }", "pkg/package.json": "{}" };
  const check = (files, head) =>
    vitestFloorProblems(
      files,
      (p) => head[p],
      (p) => base[p] ?? null,
    );

  it("GivenARenamedConfigWithALowerFloor_WhenChecked_ThenItIsComparedWithTheOldName", () => {
    expect(
      check(["pkg/vitest.config.mts", "pkg/package.json"], {
        "pkg/vitest.config.mts": "t = { x: { lines: 10 } }",
      }),
    ).toEqual(["pkg/vitest.config.mts: lowered coverage floor x lines from 80 to 10"]);
  });

  it("GivenAPackageWhoseConfigIsGone_WhenChecked_ThenEveryFloorIsRemoved", () => {
    expect(check(["pkg/package.json"], {})).toEqual([
      "pkg/vitest.config.ts: removed coverage floor x lines (was 80)",
    ]);
  });

  it("GivenARegexLiteralWithAQuoteInTheHead_WhenChecked_ThenItFailsClosed", () => {
    // stripComments doesn't know regex literals: a `/'/` hides the floors after it, which reads
    // as removed floors, never as a pass.
    const head = { "pkg/vitest.config.ts": "const r = /'/; t = { x: { lines: 10 } }" };
    expect(check(["pkg/vitest.config.ts"], head)).not.toEqual([]);
  });
});

describe("ratchetReport", () => {
  it("GivenProblemsWithoutTheLabel_WhenReported_ThenFails", () => {
    const report = ratchetReport(["knip.jsonc: added x"], []);
    expect(report.failed).toBe(true);
    expect(report.lines[0]).toBe("FAIL knip.jsonc: added x");
  });

  it("GivenTheAcceptLabel_WhenReported_ThenPassesAndPrintsAccepted", () => {
    const report = ratchetReport(["knip.jsonc: added x"], ["ratchet-accepted"]);
    expect(report).toEqual({
      lines: ["ACCEPTED (ratchet-accepted) knip.jsonc: added x"],
      failed: false,
    });
  });

  it("GivenNoProblems_WhenReported_ThenOk", () => {
    expect(ratchetReport([], [])).toEqual({ lines: ["ratchet: ok"], failed: false });
  });
});

describe("prLabels", () => {
  it("GivenAPullRequestEvent_WhenRead_ThenItsLabelNames", () => {
    const event = JSON.stringify({ pull_request: { labels: [{ name: "ratchet-accepted" }] } });
    expect(prLabels({ GITHUB_EVENT_PATH: "e.json" }, () => event)).toEqual(["ratchet-accepted"]);
  });

  it("GivenNoEventOrAnUnreadableOne_WhenRead_ThenNone", () => {
    expect(prLabels({})).toEqual([]);
    expect(prLabels({ GITHUB_EVENT_PATH: "e.json" }, () => "not json")).toEqual([]);
  });
});
