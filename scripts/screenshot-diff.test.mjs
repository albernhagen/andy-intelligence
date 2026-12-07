import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { INCOMPLETE, MAX_SCREENS, diffScreens, summaryOf } from "./screenshot-diff.mjs";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "screenshot-diff.mjs");

function folders(base, head) {
  const root = mkdtempSync(join(tmpdir(), "diff-test-"));
  const dirs = {
    baseDir: join(root, "base"),
    headDir: join(root, "head"),
    outDir: join(root, "o"),
  };
  mkdirSync(dirs.baseDir);
  mkdirSync(dirs.headDir);
  for (const [name, data] of Object.entries(base)) writeFileSync(join(dirs.baseDir, name), data);
  for (const [name, data] of Object.entries(head)) writeFileSync(join(dirs.headDir, name), data);
  return dirs;
}
const list = (dir) => {
  try {
    return readdirSync(dir).sort();
  } catch {
    return [];
  }
};

describe("diffScreens", () => {
  it("GivenAChangedANewAndASameScreen_ThenOnlyTheChangedAndNewAreCopied", () => {
    const dirs = folders(
      { "board.png": "old", "same.png": "x" },
      { "board.png": "new", "same.png": "x", "inbox.png": "n" },
    );
    expect(diffScreens(dirs)).toEqual({
      screens: [
        { name: "board.png", isNew: false },
        { name: "inbox.png", isNew: true },
      ],
      more: 0,
    });
    expect(list(join(dirs.outDir, "before"))).toEqual(["board.png"]);
    expect(list(join(dirs.outDir, "after"))).toEqual(["board.png", "inbox.png"]);
    expect(readFileSync(join(dirs.outDir, "before", "board.png"), "utf8")).toBe("old");
    expect(readFileSync(join(dirs.outDir, "after", "board.png"), "utf8")).toBe("new");
  });

  it("GivenNoDifference_ThenNothingIsWritten", () => {
    const dirs = folders({ "a.png": "x" }, { "a.png": "x" });
    expect(diffScreens(dirs)).toEqual({ screens: [], more: 0 });
    expect(list(dirs.outDir)).toEqual([]);
  });

  it("GivenFilesThatAreNotSafelyNamedPngs_ThenTheyAreIgnored", () => {
    const dirs = folders({}, { "notes.txt": "x", "a b.png": "x", ".hidden.png": "x" });
    expect(diffScreens(dirs).screens).toEqual([]);
  });

  it("GivenIncompleteMainRenders_ThenAScreenMissingFromThemIsNotShownAsNew", () => {
    const dirs = folders(
      { "board.png": "old", [INCOMPLETE]: "" },
      { "board.png": "new", "inbox.png": "n" },
    );
    expect(diffScreens(dirs).screens).toEqual([{ name: "board.png", isNew: false }]);
    expect(list(join(dirs.outDir, "after"))).toEqual(["board.png"]);
  });

  it("GivenMoreChangesThanTheCap_ThenTheRestAreCounted", () => {
    const head = Object.fromEntries(
      Array.from({ length: MAX_SCREENS + 2 }, (_, i) => [
        `s${String(i).padStart(3, "0")}.png`,
        "x",
      ]),
    );
    const dirs = folders({}, head);
    const out = diffScreens(dirs);
    expect(out.screens).toHaveLength(MAX_SCREENS);
    expect(out.more).toBe(2);
    expect(list(join(dirs.outDir, "after"))).toHaveLength(MAX_SCREENS);
  });
});

describe("summaryOf", () => {
  it("GivenChanges_ThenAListThatSaysItIsInformation", () => {
    const text = summaryOf({ screens: [{ name: "a.png", isNew: true }], more: 3 });
    expect(text).toContain("4 screen(s)");
    expect(text).toContain("not a failure");
    expect(text).toContain("- `a.png` (new)");
    expect(text).toContain("and 3 more");
  });

  it("GivenNoChanges_ThenOneLine", () => {
    expect(summaryOf({ screens: [], more: 0 })).toMatch(/no screen renders differently/);
  });
});

describe("command line", () => {
  it("GivenFolders_WhenRun_ThenItPrintsTheSummaryAndTheCount", () => {
    const dirs = folders({ "a.png": "1" }, { "a.png": "2" });
    const output = join(dirs.outDir, "..", "github-output");
    const out = execFileSync("node", [SCRIPT, dirs.baseDir, dirs.headDir, dirs.outDir], {
      encoding: "utf8",
      env: { ...process.env, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: "" },
    });
    expect(out).toContain("- `a.png`");
    expect(readFileSync(output, "utf8")).toBe("count=1\n");
  });
});
