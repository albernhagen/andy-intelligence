import { describe, expect, it } from "vitest";
import { main as lintFiles } from "./lint-files.mjs";
import { CONFIG, listProblems, main, sortedListProblems } from "./sorted-lists.mjs";

const spread = { file: "run.ts", list: "Run fields", after: "// Fragments", kind: "spread" };
const RUN = [
  "export const Run = z.object({",
  "  id: Id,",
  "  // Fragments",
  "  /** Cost. */",
  "  ...RunCostFields,",
  "  ...runEvalFields,",
  "  ...runVerifyFields,",
  "});",
  "const later = { ...zFields, ...aFields };",
].join("\n");

const keyed = { file: "map.ts", list: "STEP_GROUP_OF", after: "STEP_GROUP_OF = {", kind: "key" };
const MAP = [
  "export const STEP_GROUP_OF = {",
  '  "architecture-review": {',
  '    zeta: "nested keys are skipped",',
  "  },",
  "  build: 'building',",
  "  // A comment between entries.",
  '  "plan-chat": "planning",',
  "} as const;",
].join("\n");

const exportsSpec = { file: "routes.ts", list: "route modules", kind: "export-from" };
const ROUTES = [
  "// One line per module, sorted by module path.",
  'export { apiRoutes as zed } from "./a-routes";',
  'export { apiRoutes as baselineDrift } from "./github/drift";',
  'export { apiRoutes as improve } from "./improve-runs";',
].join("\n");

/** AI-1210: shared lists stay sorted, so new entries don't all land on the last line. */
describe("sorted-lists (AI-1210)", () => {
  it("GivenSortedLists_WhenChecked_ThenNoProblems", () => {
    expect(listProblems(spread, RUN)).toEqual([]);
    expect(listProblems(keyed, MAP)).toEqual([]);
    expect(listProblems(exportsSpec, ROUTES)).toEqual([]);
  });

  it("GivenAnEntryAppendedOutOfOrder_WhenChecked_ThenNamesTheFileListAndEntry", () => {
    const appended = RUN.replace("  ...runVerifyFields,", "$&\n  ...runFixFields,");
    expect(listProblems(spread, appended)).toEqual([
      'run.ts:8: "runFixFields" in Run fields is out of order: it belongs before "runVerifyFields". Keep the list sorted.',
    ]);
  });

  it("GivenOneMisplacedEntry_WhenChecked_ThenOneProblemIsReported", () => {
    const misplaced = MAP.replace("  build: 'building',", "  zebra: 'x',\n  build: 'building',");
    expect(listProblems(keyed, misplaced)).toEqual([
      'map.ts:6: "build" in STEP_GROUP_OF is out of order: it belongs before "zebra". Keep the list sorted.',
    ]);
  });

  it("GivenAnOutOfOrderModulePath_WhenChecked_ThenItFails", () => {
    const routes = `${ROUTES}\nexport { apiRoutes as board } from "./board";`;
    expect(listProblems(exportsSpec, routes)).toEqual([
      'routes.ts:5: "./board" in route modules is out of order: it belongs before "./improve-runs". Keep the list sorted.',
    ]);
  });

  it("GivenAMissingFileOrList_WhenChecked_ThenNamesIt", () => {
    expect(listProblems(spread, null)).toEqual([
      `run.ts: file not found; fix or remove its lists in ${CONFIG}.`,
    ]);
    expect(listProblems(spread, "export const Run = {};")).toEqual([
      `run.ts: Run fields: list not found (no line has "// Fragments"); fix ${CONFIG}.`,
    ]);
    expect(listProblems(spread, "// Fragments\nconst x = 1;")).toEqual([
      `run.ts: Run fields: list has no entries; fix ${CONFIG}.`,
    ]);
    expect(listProblems({ ...spread, kind: "nope" }, RUN)[0]).toContain('unknown kind "nope"');
  });

  it("GivenChangedFiles_WhenChecked_ThenOnlyTheirListsAreRead", () => {
    const config = { lists: [spread, keyed, exportsSpec] };
    const read = [];
    const reader = (path) => (read.push(path), { "run.ts": RUN, "map.ts": MAP }[path] ?? null);
    expect(sortedListProblems(config, reader, ["./map.ts", "other.ts"])).toEqual([]);
    expect(read).toEqual(["map.ts"]);
    read.length = 0;
    expect(sortedListProblems(config, reader, [CONFIG])).toHaveLength(1);
    expect(read).toEqual(["run.ts", "map.ts", "routes.ts"]);
  });

  it("GivenAProblem_WhenRun_ThenPrintsItAndFails", () => {
    const files = { [CONFIG]: JSON.stringify({ lists: [spread] }), "run.ts": null };
    const lines = [];
    const read = (p) => files[p] ?? null;
    const log = (l) => lines.push(l);
    expect(main(null, read, log)).toBe(1);
    expect(lines).toEqual([
      `sorted-lists: run.ts: file not found; fix or remove its lists in ${CONFIG}.\n`,
    ]);
    expect(main(null, () => null, log)).toBe(1);
    expect(main([], read, log)).toBe(0);
  });

  it("GivenTheRepoConfig_WhenChecked_ThenEveryListIsSorted", () => {
    expect(main(null, undefined, () => {})).toBe(0);
  });

  it("GivenLintChanged_WhenRun_ThenTheCheckGetsTheNamedFilesAndCanFailIt", () => {
    const got = [];
    const code = lintFiles(
      ["--", "a.md", "gone.ts"],
      () => ({ status: 0 }),
      (f) => f !== "gone.ts",
      (files) => (got.push(files), 1),
    );
    expect(got).toEqual([["a.md", "gone.ts"]]);
    expect(code).toBe(1);
  });
});
