import { execFileSync } from "node:child_process";
import { cleanGitEnv } from "./git-env.mjs";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  END,
  START,
  buildTable,
  ciReport,
  filesOfNameStatus,
  isStoredImage,
  parseTable,
  repoOfRemote,
  replaceSection,
} from "./screenshot-table.mjs";

const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);
const DIR = "apps/web/e2e/__screenshots__";
const table = (files) => buildTable({ owner: "o", repo: "r", baseSha: BASE, headSha: HEAD, files });

describe("buildTable", () => {
  it("GivenAChangedImage_WhenBuilt_ThenARowWithBaseAndHeadRawUrlsPinnedToShas", () => {
    const out = table([{ path: `${DIR}/board.png`, status: "modified" }]);
    expect(out).toContain(START);
    expect(out).toContain(END);
    expect(out).toContain(
      `| \`${DIR}/board.png\` | ![before](https://raw.githubusercontent.com/o/r/${BASE}/${DIR}/board.png) | ![after](https://raw.githubusercontent.com/o/r/${HEAD}/${DIR}/board.png) |`,
    );
  });

  it("GivenAnAddedImage_WhenBuilt_ThenBeforeSaysNew", () => {
    const out = table([{ path: `${DIR}/new.png`, status: "added" }]);
    expect(out).toContain(`| \`${DIR}/new.png\` | new | ![after](`);
  });

  it("GivenARemovedImage_WhenBuilt_ThenAfterSaysRemoved", () => {
    const out = table([{ path: `${DIR}/old.png`, status: "removed" }]);
    expect(out).toMatch(/\| !\[before\]\([^)]+old\.png\) \| removed \|$/m);
  });

  it("GivenNoStoredImageChanged_WhenBuilt_ThenNull", () => {
    expect(table([{ path: "apps/web/src/App.tsx", status: "modified" }])).toBeNull();
    expect(table([])).toBeNull();
  });

  it("GivenABranchNameInsteadOfASha_WhenBuilt_ThenThrows", () => {
    expect(() =>
      buildTable({ owner: "o", repo: "r", baseSha: "main", headSha: HEAD, files: [] }),
    ).toThrow(/full SHAs/);
  });

  it("GivenAnUnsafePath_WhenBuilt_ThenItIsLeftOut", () => {
    expect(table([{ path: `${DIR}/../x.png`, status: "added" }])).toBeNull();
    expect(table([{ path: `${DIR}/a b|c.png`, status: "added" }])).toBeNull();
  });
});

describe("parseTable", () => {
  it("GivenABuiltTable_WhenParsed_ThenEveryRowComesBack", () => {
    const body = `What changed: x\n\n${table([
      { path: `${DIR}/a.png`, status: "modified" },
      { path: `${DIR}/b.png`, status: "added" },
      { path: `${DIR}/c.png`, status: "removed" },
    ])}`;
    const parsed = parseTable(body);
    expect(parsed.invalid).toEqual([]);
    expect(parsed.rows.map((r) => [r.path, r.before.present, r.after.present])).toEqual([
      [`${DIR}/a.png`, true, true],
      [`${DIR}/b.png`, false, true],
      [`${DIR}/c.png`, true, false],
    ]);
    expect(parsed.rows[0].after).toMatchObject({ owner: "o", repo: "r", sha: HEAD });
  });

  it("GivenNoMarkers_WhenParsed_ThenNull", () => {
    expect(parseTable("## Before and after\n| `x.png` | new | new |")).toBeNull();
  });

  it("GivenRowsOfTheWrongShape_WhenParsed_ThenReportedAsInvalidAndNotUsed", () => {
    const body = [
      START,
      `| \`${DIR}/a.png\` | new | ![after](https://evil.example/${HEAD}/${DIR}/a.png) |`,
      `| \`${DIR}/b.png\` | new | ![after](https://raw.githubusercontent.com/o/r/main/${DIR}/b.png) |`,
      `| \`${DIR}/c.png\` | new | ![after](https://raw.githubusercontent.com/o/r/${HEAD}/${DIR}/other.png) |`,
      `| \`$(rm -rf /).png\` | new | removed |`,
      END,
    ].join("\n");
    const parsed = parseTable(body);
    expect(parsed.rows).toEqual([]);
    expect(parsed.invalid).toHaveLength(4);
  });
});

describe("replaceSection", () => {
  const t1 = `${START}\nold\n${END}`;
  it("GivenNoTable_WhenReplaced_ThenAppended", () => {
    expect(replaceSection("Body", t1)).toBe(`Body\n\n${t1}`);
  });
  it("GivenATable_WhenReplaced_ThenOnlyItChanges", () => {
    expect(replaceSection(`Top\n\n${t1}\n\nBottom`, `${START}\nnew\n${END}`)).toBe(
      `Top\n\n${START}\nnew\n${END}\n\nBottom`,
    );
  });
  it("GivenATableAndNoChangedImage_WhenReplaced_ThenTheTableIsRemoved", () => {
    expect(replaceSection(`Top\n\n${t1}`, null)).toBe("Top");
  });
});

describe("helpers", () => {
  it("GivenPaths_WhenChecked_ThenOnlyPngsUnderScreenshotsAreStoredImages", () => {
    expect(isStoredImage(`${DIR}/a.png`)).toBe(true);
    expect(isStoredImage("apps/web/public/logo.png")).toBe(false);
    expect(isStoredImage(`${DIR}/a.txt`)).toBe(false);
  });
  it("GivenRemotes_WhenParsed_ThenOwnerAndRepo", () => {
    expect(repoOfRemote("https://github.com/o/r.git")).toEqual({ owner: "o", repo: "r" });
    expect(repoOfRemote("git@github.com:o/r.git")).toEqual({ owner: "o", repo: "r" });
    expect(() => repoOfRemote("https://gitlab.com/o/r")).toThrow();
  });
  it("GivenNameStatus_WhenParsed_ThenARenameIsARemovalAndAnAddition", () => {
    expect(filesOfNameStatus("M\ta.png\nA\tb.png\nD\tc.png\nR100\td.png\te.png\n")).toEqual([
      { path: "a.png", status: "modified" },
      { path: "b.png", status: "added" },
      { path: "c.png", status: "removed" },
      { path: "d.png", status: "removed" },
      { path: "e.png", status: "added" },
    ]);
  });
});

describe("ciReport (AI-417)", () => {
  const IMG = `${DIR}/board.png`;
  const changed = [{ path: IMG, status: "modified" }];
  const report = (files, body, extra = {}) =>
    ciReport({
      owner: "o",
      repo: "r",
      baseSha: BASE,
      headSha: HEAD,
      files,
      body,
      uiSrc: "apps/web/src",
      isPrivate: false,
      ...extra,
    });

  it("GivenAChangedImageAndNoTable_WhenReported_ThenTheTableIsBuiltAndAWarningSaysHow", () => {
    const { summary, warnings } = report(changed, "What changed: x");
    expect(summary).toBe(table(changed));
    expect(warnings).toEqual([expect.stringContaining("pnpm screenshots:table --write")]);
  });

  it("GivenTheDescriptionCarriesTheHeadsTable_WhenReported_ThenNoWarning", () => {
    expect(report(changed, table(changed)).warnings).toEqual([]);
  });

  it("GivenATableFromAnOlderCommit_WhenReported_ThenWarnsItIsBehind", () => {
    const old = buildTable({
      owner: "o",
      repo: "r",
      baseSha: BASE,
      headSha: "c".repeat(40),
      files: changed,
    });
    expect(report(changed, old).warnings).toEqual([expect.stringContaining("behind the head")]);
  });

  it("GivenOnlyARemovedImage_WhenReported_ThenATableWithoutItIsNotBehind", () => {
    const removed = [{ path: IMG, status: "removed" }];
    expect(report(removed, table(removed)).warnings).toEqual([]);
  });

  it("GivenWebSourceChangedAndNoImage_WhenReported_ThenWarnsOnly", () => {
    const out = report([{ path: "apps/web/src/App.tsx", status: "modified" }], "");
    expect(out).toEqual({ summary: null, warnings: [expect.stringContaining("apps/web/src/")] });
  });

  it("GivenNothingOfTheWebApp_WhenReported_ThenSilent", () => {
    expect(report([{ path: "README.md", status: "modified" }], "")).toEqual({
      summary: null,
      warnings: [],
    });
  });

  it("GivenAPrivateRepo_WhenReported_ThenSkippedWithANote", () => {
    const out = report(changed, "", { isPrivate: true });
    expect(out.warnings).toEqual([]);
    expect(out.summary).toContain("public repo");
  });

  it("GivenAnUnsafeImageName_WhenReported_ThenCountedNeverPrinted", () => {
    const bad = `${DIR}/a|b.png`;
    const out = report([{ path: bad, status: "added" }], "");
    expect(out.summary).toBeNull();
    expect(out.warnings.join("\n")).not.toContain(bad);
    expect(out.warnings[0]).toContain("1 stored screenshot name(s)");
  });
});

describe("cli --ci (AI-417)", { timeout: 30_000 }, () => {
  const script = join(dirname(fileURLToPath(import.meta.url)), "screenshot-table.mjs");
  /** A repo whose HEAD is a PR's merge commit (when `merge`) adding one stored image. */
  const setup = (merge) => {
    const dir = mkdtempSync(join(tmpdir(), "screenshot-ci-"));
    const git = (...args) =>
      execFileSync(
        "git",
        [
          "-c",
          "user.name=t",
          "-c",
          "user.email=t@example.com",
          "-c",
          "commit.gpgsign=false",
          ...args,
        ],
        // Hooks export GIT_DIR and friends: without this the temp repo's commands write to the
        // repository running the hook (AI-20).
        { cwd: dir, encoding: "utf8", env: cleanGitEnv() },
      ).trim();
    git("init", "-q", "-b", "main");
    writeFileSync(join(dir, "a.txt"), "a");
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    git("checkout", "-q", "-b", "pr");
    mkdirSync(join(dir, DIR), { recursive: true });
    writeFileSync(join(dir, DIR, "new.png"), "png");
    git("add", "-A");
    git("commit", "-q", "-m", "image");
    const head = git("rev-parse", "HEAD");
    if (merge) {
      git("checkout", "-q", "main");
      git("merge", "-q", "--no-ff", "-m", "merge", "pr");
    }
    const event = join(dir, "event.json");
    writeFileSync(
      event,
      JSON.stringify({ repository: { private: false }, pull_request: { body: "" } }),
    );
    const summary = join(dir, "summary.md");
    writeFileSync(summary, "");
    const out = execFileSync("node", [script, "--ci", "HEAD^1"], {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      env: {
        ...cleanGitEnv(),
        GITHUB_EVENT_PATH: event,
        GITHUB_REPOSITORY: "o/r",
        GITHUB_STEP_SUMMARY: summary,
      },
    });
    return { out, head, summary: readFileSync(summary, "utf8") };
  };

  it("GivenAMergeCommitAddingAnImage_WhenRun_ThenTheSummaryHoldsThePrHeadsTableAndItWarns", () => {
    const { out, head, summary } = setup(true);
    expect(summary).toContain(
      `| \`${DIR}/new.png\` | new | ![after](https://raw.githubusercontent.com/o/r/${head}/${DIR}/new.png) |`,
    );
    expect(out).toContain("::warning::Before and after: 1 stored screenshot(s) changed");
  });

  it("GivenACheckoutThatIsNotAMergeCommit_WhenRun_ThenWarnsNotBuiltAndExitsZero", () => {
    const { out, summary } = setup(false);
    expect(out).toContain("::warning::Before and after: not built");
    expect(summary).toBe("");
  });
});
