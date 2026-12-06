// One CodeQL job, a category per language (AI-555): platform/actions/codeql/categorize.mjs.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { categorize, categorizeDir, inputName } from "./categorize.mjs";

describe("categorize", () => {
  it("GivenRuns_WhenCategorized_ThenEachRunGetsTheLanguageCategory", () => {
    const log = { version: "2.1.0", runs: [{ tool: {} }, { automationDetails: { id: "/x/" } }] };
    const out = categorize(log, "actions");
    expect(out.runs.map((r) => r.automationDetails.id)).toEqual([
      "/language:actions/",
      "/language:actions/",
    ]);
    expect(out.version).toBe("2.1.0");
  });

  it("GivenTheFilesAnalyzeWrites_WhenCategorized_ThenEachTakesTheInputLanguageName", () => {
    // codeql-action writes javascript.sarif for the javascript-typescript input (seen on PR 598).
    const dir = mkdtempSync(join(tmpdir(), "codeql-"));
    for (const lang of ["javascript", "actions"])
      writeFileSync(join(dir, `${lang}.sarif`), JSON.stringify({ runs: [{}] }));
    writeFileSync(join(dir, "notes.txt"), "ignored");
    const files = categorizeDir(dir, ["javascript-typescript", "actions"]);
    expect(files.sort()).toEqual(["actions.sarif", "javascript.sarif"]);
    const id = (f) => JSON.parse(readFileSync(join(dir, f), "utf8")).runs[0].automationDetails.id;
    expect(id("javascript.sarif")).toBe("/language:javascript-typescript/");
    expect(id("actions.sarif")).toBe("/language:actions/");
  });

  it("GivenAliasesOrNoMatch_WhenNamed_ThenMapsBackOrKeepsTheFileLanguage", () => {
    expect(inputName("javascript", ["javascript-typescript"])).toBe("javascript-typescript");
    expect(inputName("java", ["java-kotlin"])).toBe("java-kotlin");
    expect(inputName("cpp", ["c-cpp"])).toBe("c-cpp");
    expect(inputName("python", ["python"])).toBe("python");
    expect(inputName("go", ["actions"])).toBe("go");
  });

  it("GivenNoSarif_WhenCategorized_ThenItThrows", () => {
    expect(() => categorizeDir(mkdtempSync(join(tmpdir(), "codeql-")))).toThrow(/no \.sarif/);
  });
});
