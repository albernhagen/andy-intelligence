import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { cleanGitEnv } from "./git-env.mjs";
import {
  addedLines,
  addedSince,
  isExempt,
  placeholderProblems,
  placeholderReport,
} from "./placeholder-check.mjs";

const DIGEST_PLACEHOLDER = "@sha256:REPLACE_WITH_DIGEST";

describe("isExempt", () => {
  it.each([
    "docs/runbooks/deploy.md",
    "README.md",
    "apps/web/docs/setup.txt",
    "scripts/foo.test.mjs",
    "src/a.spec.ts",
    "pkg/x_test.go",
    "test/fixtures/Dockerfile",
    "src/__fixtures__/image.json",
    "tests/test_app.py",
    "scripts/placeholder-check.mjs",
  ])("GivenADocOrTestPath_WhenChecked_ThenExempt: %s", (path) => {
    expect(isExempt(path)).toBe(true);
  });

  it.each(["Dockerfile", "infra/main.tf", ".github/workflows/e2e.yml", "src/testing-utils.ts"])(
    "GivenCodeOrConfig_WhenChecked_ThenNotExempt: %s",
    (path) => {
      expect(isExempt(path)).toBe(false);
    },
  );
});

describe("addedLines", () => {
  it("GivenAUnifiedDiff_WhenParsed_ThenReturnsAddedLinesWithNewFileLineNumbers", () => {
    const diff = [
      "diff --git a/Dockerfile b/Dockerfile",
      "index 1..2 100644",
      "--- a/Dockerfile",
      "+++ b/Dockerfile",
      "@@ -1 +1 @@",
      "-FROM node:22",
      `+FROM node:22${DIGEST_PLACEHOLDER}`,
      "@@ -10,0 +11,2 @@",
      "+RUN a",
      "+++counter",
      "diff --git a/gone.txt b/gone.txt",
      "--- a/gone.txt",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-bye",
    ].join("\n");
    expect(addedLines(diff)).toEqual([
      { path: "Dockerfile", line: 1, text: `FROM node:22${DIGEST_PLACEHOLDER}` },
      { path: "Dockerfile", line: 11, text: "RUN a" },
      { path: "Dockerfile", line: 12, text: "++counter" },
    ]);
  });
});

describe("placeholderProblems", () => {
  const at = (path, text, line = 3) => [{ path, line, text }];

  it("GivenAnAddedDigestPlaceholder_WhenChecked_ThenNamesFileLineAndPattern", () => {
    expect(placeholderProblems(at("Dockerfile", `FROM node:22${DIGEST_PLACEHOLDER}`))).toEqual([
      { path: "Dockerfile", line: 3, pattern: "REPLACE_WITH_", match: "REPLACE_WITH_DIGEST" },
    ]);
  });

  it.each([
    ["REPLACE_ME", "token: REPLACE_ME"],
    ["CHANGE_ME", "password = CHANGEME"],
    ["TODO-digest", "image: app@sha256:todo-digest"],
    ["all-zero digest", `image: app@sha256:${"0".repeat(64)}`],
  ])("GivenPattern %s_WhenChecked_ThenFlagged", (pattern, text) => {
    expect(placeholderProblems(at("deploy.yml", text)).map((p) => p.pattern)).toEqual([pattern]);
  });

  it("GivenAPlaceholderInADocOrTest_WhenChecked_ThenNotFlagged", () => {
    const lines = [...at("docs/runbook.md", DIGEST_PLACEHOLDER), ...at("a.test.ts", "REPLACE_ME")];
    expect(placeholderProblems(lines)).toEqual([]);
  });

  it.each([
    "el.replaceWith(other)",
    "const changeMe = 1;",
    `image: app@sha256:${"a".repeat(64)}`,
    "MY_REPLACE_WITH_X = 1",
  ])("GivenOrdinaryCode_WhenChecked_ThenNotFlagged: %s", (text) => {
    expect(placeholderProblems(at("src/a.ts", text))).toEqual([]);
  });
});

describe("placeholderReport", () => {
  const problem = {
    path: "Dockerfile",
    line: 4,
    pattern: "REPLACE_WITH_",
    match: "REPLACE_WITH_X",
  };

  it("GivenNoProblems_WhenReported_ThenPasses", () => {
    expect(placeholderReport([])).toEqual({ lines: ["placeholders: ok"], failed: false });
  });

  it("GivenAProblem_WhenReportedLocally_ThenFailsNamingFileAndLine", () => {
    const report = placeholderReport([problem]);
    expect(report.failed).toBe(true);
    expect(report.lines[0]).toBe(
      'FAIL Unresolved placeholder at Dockerfile:4: "REPLACE_WITH_X" (REPLACE_WITH_)',
    );
  });

  it("GivenAProblemOnActions_WhenReported_ThenAnErrorAnnotationWithEscapedFile", () => {
    const report = placeholderReport([{ ...problem, path: "a,b:c" }], { annotate: true });
    expect(report.lines[0]).toBe(
      '::error file=a%2Cb%3Ac,line=4::Unresolved placeholder at a,b:c:4: "REPLACE_WITH_X" (REPLACE_WITH_)',
    );
  });
});

/** A temp git repo with `base` committed, then `head` written over it (not committed). */
function repoWith(base, head) {
  const dir = mkdtempSync(join(tmpdir(), "placeholder-"));
  const env = cleanGitEnv();
  const git = (...args) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
      cwd: dir,
      env,
    });
  const write = (files) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(dir, dirname(path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
  };
  git("init", "-q");
  write(base);
  git("add", "-A");
  git("commit", "-qm", "base");
  write(head);
  return { dir, env };
}

describe("addedSince", () => {
  it("GivenAPlaceholderOnTheBase_WhenThePrAddsOnlyOtherLines_ThenOnlyNewOnesAreFound", () => {
    const { dir } = repoWith(
      { Dockerfile: `FROM a${DIGEST_PLACEHOLDER}\nRUN x\n` },
      {
        Dockerfile: `FROM a${DIGEST_PLACEHOLDER}\nRUN x\nRUN y\n`,
        "new/compose.yml": "x: 1\nimage: b:REPLACE_ME\n",
        "docs/how.md": "REPLACE_ME\n",
      },
    );
    const problems = placeholderProblems(addedSince(dir, "HEAD"));
    expect(problems).toEqual([
      { path: "new/compose.yml", line: 2, pattern: "REPLACE_ME", match: "REPLACE_ME" },
    ]);
  });
});

describe("CLI (context-budget)", () => {
  const script = join(import.meta.dirname, "context-budget.mjs");

  it("GivenAPrAddingAPlaceholder_WhenTheLintStepRunsWithABase_ThenExitsOneNamingFileAndLine", () => {
    const { dir, env } = repoWith(
      { "AGENTS.md": "rules\n", Dockerfile: "FROM a\n" },
      { Dockerfile: `FROM a${DIGEST_PLACEHOLDER}\n` },
    );
    delete env.GITHUB_ACTIONS;
    const run = () =>
      spawnSync(process.execPath, [script, dir, "--base", "HEAD"], { encoding: "utf8", env });
    const failed = run();
    expect(failed.status).toBe(1);
    expect(failed.stdout).toContain(
      'FAIL Unresolved placeholder at Dockerfile:1: "REPLACE_WITH_DIGEST" (REPLACE_WITH_)',
    );
    writeFileSync(join(dir, "Dockerfile"), `FROM a@sha256:${"b".repeat(64)}\n`);
    const passed = run();
    expect(passed.status).toBe(0);
    expect(passed.stdout).toContain("placeholders: ok");
  });
});
