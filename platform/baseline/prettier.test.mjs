import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  appendIgnore,
  fitPrettier,
  IGNORE_HEADER,
  ignoreLine,
  isFixtureOrGenerated,
  prettierFailures,
  prettierFit,
} from "./prettier.mjs";

// The repo AI-424 came from: albernhagen/medi before onboarding.
const medi = new Set([
  "README.md",
  "backend/medi/main.go",
  "backend/medi/docs/swagger.json",
  "backend/medi/testdata/golden.json",
  "backend/medi/CLAUDE.md",
  "swagger.yaml",
  "golden.json",
  ".github/workflows/go.yml",
]);
const written = new Set([".prettierignore", "package.json", ".github/workflows/ci.yml"]);

describe("prettierFailures", () => {
  it("reads listed files and [error] parse failures", () => {
    const stdout = "README.md\nbackend/medi/docs/swagger.json\n\n";
    const stderr =
      "[error] backend/medi/testdata/golden.json: SyntaxError: Unexpected token (1:2)\n[warn] x\n";
    expect(prettierFailures(stdout, stderr)).toEqual([
      "README.md",
      "backend/medi/docs/swagger.json",
      "backend/medi/testdata/golden.json",
    ]);
  });

  it("returns nothing for clean output", () => {
    expect(prettierFailures()).toEqual([]);
  });
});

describe("prettierFit", () => {
  it("ignores /backend for a pre-existing Go project and formats the root README", () => {
    const fit = prettierFit(
      ["README.md", "backend/medi/CLAUDE.md", "backend/medi/testdata/golden.json"],
      medi,
      written,
    );
    expect(fit).toEqual({ ignore: ["/backend"], format: ["README.md"], own: [] });
  });

  it("never formats a fixture or generated root file; ignores it by path", () => {
    const fit = prettierFit(["golden.json", "swagger.yaml"], medi, written);
    expect(fit).toEqual({ ignore: ["/golden.json", "/swagger.yaml"], format: [], own: [] });
  });

  it("ignores the exact path in a directory the baseline writes into", () => {
    const fit = prettierFit([".github/workflows/go.yml"], medi, written);
    expect(fit.ignore).toEqual(["/.github/workflows/go.yml"]);
  });

  it("leaves baseline-written files to the caller", () => {
    const fit = prettierFit(["package.json"], medi, written);
    expect(fit).toEqual({ ignore: [], format: [], own: ["package.json"] });
  });

  it("escapes gitignore syntax", () => {
    expect(ignoreLine("#notes!.md")).toBe("/\\#notes\\!.md");
    expect(ignoreLine("a[1]*?.md ")).toBe("/a\\[1\\]\\*\\?.md\\ ");
    const odd = new Set(["!x/y.json"]);
    expect(prettierFit(["!x/y.json"], odd).ignore).toEqual(["/\\!x"]);
  });
});

describe("isFixtureOrGenerated", () => {
  it.each([
    ["testdata/a.json", true],
    ["api.generated.ts", true],
    ["__snapshots__/a.snap", true],
    ["openapi.yaml", true],
    ["README.md", false],
    ["docs/agenda.md", false],
  ])("%s → %s", (file, expected) => {
    expect(isFixtureOrGenerated(file)).toBe(expected);
  });
});

describe("appendIgnore", () => {
  it("appends once under a header", () => {
    const once = appendIgnore("dist\nnode_modules", ["/backend"]);
    expect(once).toBe(`dist\nnode_modules\n\n${IGNORE_HEADER}\n/backend\n`);
    expect(appendIgnore(once, ["/backend"])).toBe(once);
    expect(appendIgnore(once, ["/backend", "/golden.json"])).toBe(`${once}/golden.json\n`);
  });

  it("starts an empty file with the header", () => {
    expect(appendIgnore("", ["/x"])).toBe(`${IGNORE_HEADER}\n/x\n`);
  });
});

describe("fitPrettier", () => {
  function fakeRun(lintStatus) {
    const calls = [];
    const run = (cmd, args) => {
      calls.push([cmd, ...args].join(" "));
      if (args.includes("--list-different"))
        return {
          status: 1,
          stdout: "README.md\npackage.json\n",
          stderr: "[error] backend/medi/testdata/golden.json: SyntaxError: x\n",
        };
      if (args[0] === "lint") return { status: lintStatus, stdout: "", stderr: "" };
      return { status: 0, stdout: "", stderr: "" };
    };
    return { run, calls };
  }

  it("ignores, formats, reports, then lints", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "prettier-fit-"));
    writeFileSync(path.join(dir, ".prettierignore"), "dist\n");
    const { run, calls } = fakeRun(0);
    const notes = fitPrettier(dir, { preexisting: medi, written, run });
    expect(readFileSync(path.join(dir, ".prettierignore"), "utf8")).toBe(
      `dist\n\n${IGNORE_HEADER}\n/backend\n`,
    );
    expect(calls).toEqual([
      "pnpm exec prettier --list-different .",
      "pnpm exec prettier --write -- README.md",
      "pnpm lint",
    ]);
    expect(notes).toEqual([
      "- Prettier now ignores pre-existing `/backend` (`.prettierignore`).",
      "- Formatted pre-existing `README.md` with Prettier.",
      "- Baseline files Prettier rejects (a baseline bug): `package.json`.",
    ]);
  });

  it("notes a lint that still fails, and writes .prettierignore when missing", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "prettier-fit-"));
    const { run } = fakeRun(1);
    const notes = fitPrettier(dir, { preexisting: medi, written, run });
    expect(readFileSync(path.join(dir, ".prettierignore"), "utf8")).toBe(
      `${IGNORE_HEADER}\n/backend\n`,
    );
    expect(notes.at(-1)).toMatch(/`pnpm lint` still fails/);
  });

  it("does nothing but lint when Prettier is clean", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "prettier-fit-"));
    const calls = [];
    const run = (cmd, args) => {
      calls.push(args.join(" "));
      return { status: 0 };
    };
    expect(fitPrettier(dir, { preexisting: medi, written, run })).toEqual([]);
    expect(calls).toEqual(["exec prettier --list-different .", "lint"]);
  });
});
