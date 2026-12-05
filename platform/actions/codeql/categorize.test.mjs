// One CodeQL job, a category per language (AI-555): platform/actions/codeql/categorize.mjs.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { categorize, categorizeDir } from "./categorize.mjs";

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

  it("GivenAFolder_WhenCategorized_ThenEachFileTakesItsNamesLanguage", () => {
    const dir = mkdtempSync(join(tmpdir(), "codeql-"));
    for (const lang of ["javascript-typescript", "actions"])
      writeFileSync(join(dir, `${lang}.sarif`), JSON.stringify({ runs: [{}] }));
    writeFileSync(join(dir, "notes.txt"), "ignored");
    expect(categorizeDir(dir).sort()).toEqual(["actions.sarif", "javascript-typescript.sarif"]);
    const js = JSON.parse(readFileSync(join(dir, "javascript-typescript.sarif"), "utf8"));
    expect(js.runs[0].automationDetails.id).toBe("/language:javascript-typescript/");
  });

  it("GivenNoSarif_WhenCategorized_ThenItThrows", () => {
    expect(() => categorizeDir(mkdtempSync(join(tmpdir(), "codeql-")))).toThrow(/no \.sarif/);
  });
});
