import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileDrift } from "./files.mjs";
import {
  heldToAdd,
  HELD_BY_APP,
  pathsToRead,
  planBaselinePr,
  RECORD_PATH,
  renderReport,
} from "./plan.mjs";
import { parseReleaseNote, prSectionProblems } from "../../packages/domain/src/release-note.ts";

const SOURCE = "albernhagen/andy-intelligence";
const SHA = "a".repeat(40);
const opts = { source: SOURCE, sha: SHA, ref: "main", date: "2026-11-22" };

const rendered = {
  managed: [
    {
      path: ".github/workflows/ci.yml",
      content: `uses: ${SOURCE}/platform/actions/ci@${SHA} # main\n`,
    },
    { path: ".claude/settings.json", content: "{}\n" },
    { path: "lefthook.yml", content: "pre-commit: {}\n" },
    { path: ".prettierrc.json", content: "{}\n" },
  ],
  lines: [{ path: ".gitignore", lines: ["*.tfvars", ".env*"] }],
  seed: [{ path: "AGENTS.md", content: "# Rules\n" }],
  starter: [{ path: "src/index.ts", content: "export {};\n" }],
};

const plan = (files, extra = {}) =>
  planBaselinePr(rendered, new Map(Object.entries(files)), { ...opts, ...extra });

describe("planBaselinePr", () => {
  it("GivenARepoWithNoBaselineFiles_WhenPlanned_ThenItWritesAllButHeldFilesAndRecordsTheVersion", () => {
    const p = plan({ "package.json": "{}" });
    expect(p.files.map((f) => f.path)).toEqual([
      "lefthook.yml",
      ".prettierrc.json",
      ".gitignore",
      "AGENTS.md",
      RECORD_PATH,
    ]);
    expect(JSON.parse(p.files.at(-1).content)).toMatchObject({ source: SOURCE, version: SHA });
    expect(p.held).toEqual([
      { path: ".github/workflows/ci.yml", note: "missing" },
      { path: ".claude/settings.json", note: "missing" },
    ]);
    expect(p.differs).toEqual([]);
  });

  it("GivenFilesThatDiffer_WhenPlanned_ThenTheyAreReportedAndNeverWritten", () => {
    const p = plan({
      "package.json": "{}",
      "lefthook.yml": "mine: true\n",
      ".github/workflows/ci.yml": "mine: true\n",
    });
    expect(p.files.map((f) => f.path)).not.toContain("lefthook.yml");
    expect(p.files.map((f) => f.path)).not.toContain(".github/workflows/ci.yml");
    expect(p.differs).toContainEqual({
      path: "lefthook.yml",
      note: "differs from the platform files; left unchanged",
    });
    expect(p.held).toContainEqual({
      path: ".github/workflows/ci.yml",
      note: "differs from the platform files; left unchanged",
    });
  });

  it("GivenAWorkflowPinnedToAnotherSha_WhenPlanned_ThenItCountsAsTheSame", () => {
    const other = `uses: ${SOURCE}/platform/actions/ci@${"b".repeat(40)} # v1\n`;
    const p = plan({ "package.json": "{}", ".github/workflows/ci.yml": other });
    expect(p.held.map((h) => h.path)).not.toContain(".github/workflows/ci.yml");
  });

  it("GivenAnExistingSeedAndGitignore_WhenPlanned_ThenTheSeedIsSkippedAndOnlyMissingLinesAppended", () => {
    const p = plan({ "package.json": "{}", "AGENTS.md": "# Ours\n", ".gitignore": "*.tfvars\n" });
    expect(p.skipped).toContainEqual({
      path: "AGENTS.md",
      note: "already there (starter file: the project's own)",
    });
    const gitignore = p.files.find((f) => f.path === ".gitignore");
    expect(gitignore.content).toBe("*.tfvars\n\n# Project baseline (andy-intelligence)\n.env*\n");
  });

  it("GivenNoPackageJson_WhenPlanned_ThenStarterFilesAreSkippedForTheCli", () => {
    const p = plan({});
    expect(p.files.map((f) => f.path)).not.toContain("src/index.ts");
    expect(p.skipped.map((s) => s.path)).toContain("src/index.ts");
  });

  it("GivenARecordOfAnotherBaseline_WhenPlanned_ThenItIsLeftAndReported", () => {
    const p = plan({
      "package.json": "{}",
      [RECORD_PATH]: JSON.stringify({ version: "c".repeat(40) }),
    });
    expect(p.files.map((f) => f.path)).not.toContain(RECORD_PATH);
    expect(p.differs.map((d) => d.path)).toContain(RECORD_PATH);
  });

  it("GivenHoldWorkflowsFalse_WhenPlanned_ThenWorkflowsAndAgentSettingsArePlannedLikeManagedFiles", () => {
    const p = planBaselinePr(
      rendered,
      new Map(Object.entries({ "package.json": "{}", ".github/workflows/ci.yml": "mine: true\n" })),
      { ...opts, holdWorkflows: false },
    );
    expect(p.held).toEqual([]);
    expect(p.files.map((f) => f.path)).toContain(".claude/settings.json");
    expect(p.differs).toContainEqual({
      path: ".github/workflows/ci.yml",
      note: "differs from the platform files; left unchanged",
    });
  });

  it("GivenSkippedPaths_WhenPlanned_ThenTheyAreNeitherWrittenNorReported", () => {
    const p = plan(
      { "package.json": "{}", "lefthook.yml": "mine: true\n" },
      { holdWorkflows: false, skip: ["lefthook.yml", ".prettierrc.json", ".gitignore"] },
    );
    const touched = [...p.files, ...p.applied, ...p.differs, ...p.held].map((e) => e.path);
    for (const path of ["lefthook.yml", ".prettierrc.json", ".gitignore"])
      expect(touched).not.toContain(path);
    expect(p.files.map((f) => f.path)).toContain(".github/workflows/ci.yml");
  });

  it("GivenOverrides_WhenTheRecordIsWrittenOrDiffers_ThenItMirrorsThemOrIsReported", () => {
    const overrides = {
      paths: { "lefthook.yml": { state: "keep-local", reason: "Own hooks" } },
      rules: {},
    };
    const fresh = plan({ "package.json": "{}" }, { overrides });
    const written = JSON.parse(fresh.files.find((f) => f.path === RECORD_PATH).content);
    expect(written.overrides).toEqual(overrides);

    const same = JSON.stringify({ version: SHA, overrides });
    expect(plan({ [RECORD_PATH]: same }, { overrides }).differs).toEqual(
      expect.not.arrayContaining([expect.objectContaining({ path: RECORD_PATH })]),
    );
    expect(plan({ [RECORD_PATH]: same }).differs).toContainEqual({
      path: RECORD_PATH,
      note: "records other platform files overrides",
    });
    const none = JSON.stringify({ version: SHA });
    expect(plan({ [RECORD_PATH]: none }).differs).toEqual(
      expect.not.arrayContaining([expect.objectContaining({ path: RECORD_PATH })]),
    );
    expect(
      JSON.parse(plan({}).files.find((f) => f.path === RECORD_PATH).content),
    ).not.toHaveProperty("overrides");
  });

  it("GivenEveryPlannedPath_WhenListed_ThenPathsToReadCoversThem", () => {
    const paths = pathsToRead(rendered);
    for (const f of plan({}).files) expect(paths).toContain(f.path);
    expect(paths).toContain("package.json");
  });
});

describe("planBaselinePr with a file only for some repos (AI-681)", () => {
  const split = {
    ...rendered,
    managed: [
      ...rendered.managed,
      { path: "scripts/eslint-split.mjs", content: "// split\n", ifRepoHas: "pnpm-workspace.yaml" },
    ],
  };
  const planWith = (files) => planBaselinePr(split, new Map(Object.entries(files)), opts);
  const written = (p) => p.files.map((f) => f.path);

  it("GivenARepoWithoutAPnpmWorkspace_WhenPlanned_ThenTheLintSplitScriptIsNeitherWrittenNorReported", () => {
    const p = planWith({ "package.json": "{}" });
    expect(written(p)).not.toContain("scripts/eslint-split.mjs");
    expect(p.applied.map((e) => e.path)).not.toContain("scripts/eslint-split.mjs");
  });

  it("GivenAPnpmWorkspace_WhenPlanned_ThenTheLintSplitScriptIsWritten", () => {
    const p = planWith({ "package.json": "{}", "pnpm-workspace.yaml": "packages: []\n" });
    expect(written(p)).toContain("scripts/eslint-split.mjs");
  });

  it("GivenAConditionalFile_WhenPathsAreListed_ThenItsConditionPathIsRead", () => {
    expect(pathsToRead(split)).toContain("pnpm-workspace.yaml");
  });
});

describe("HELD_BY_APP", () => {
  it.each([".github/workflows/ci.yml", ".GitHub/Workflows/x.yml", ".claude/settings.json"])(
    "GivenTheHeldPath%s_WhenTested_ThenHeld",
    (p) => expect(HELD_BY_APP.test(p)).toBe(true),
  );
  it.each([".github/dependabot.yml", ".github/CODEOWNERS", "lefthook.yml"])(
    "GivenTheWritablePath%s_WhenTested_ThenNotHeld",
    (p) => expect(HELD_BY_APP.test(p)).toBe(false),
  );
});

describe("planBaselinePr with a recorded deploy kind", () => {
  const record = (deployKind) =>
    JSON.stringify({ version: SHA, ...(deployKind ? { deployKind } : {}) });
  const planFor = (recorded, deployKind) =>
    planBaselinePr(rendered, new Map([[RECORD_PATH, record(recorded)]]), { ...opts, deployKind });

  it("GivenARecordedNoneAndACloudRunProject_WhenPlanned_ThenTheRecordIsReportedWithTheCommand", () => {
    const p = planFor("none", "cloud-run");
    expect(p.differs).toContainEqual({
      path: RECORD_PATH,
      note: "records deploy kind `none`, but the project's is `cloud-run`: run `files <repo> --ref <ref> --deploy-kind cloud-run --environments prod-only`",
    });
  });

  it("GivenARecordFromBeforeTheFieldAndACloudRunProject_WhenPlanned_ThenItReadsAsNone", () => {
    expect(
      planFor(undefined, "cloud-run")
        .differs.map((d) => d.note)
        .join(),
    ).toContain("records deploy kind `none`");
  });

  it("GivenTheSameKind_WhenPlanned_ThenTheRecordIsNotReported", () => {
    expect(planFor("cloud-run", "cloud-run").differs.map((d) => d.path)).not.toContain(RECORD_PATH);
  });
});

describe("renderReport", () => {
  const p = plan({ "package.json": "{}", "lefthook.yml": "mine\n" });
  const base = {
    repo: "albernhagen/web",
    source: SOURCE,
    sha: SHA,
    ref: "main",
    branch: "baseline/aaaaaaa",
    plan: p,
  };

  it("GivenHeldFiles_WhenRendered_ThenItLinksWhereWorkflowsAreAcceptedAndHasNoFinishCommand", () => {
    // AI-563: held only when the installation hasn't accepted `workflows`; no CLI step.
    const url = "https://github.com/settings/installations/7";
    const md = renderReport({
      ...base,
      settings: { results: [] },
      appAccess: { workflows: false, acceptUrl: url },
    });
    expect(md).toContain("### Left out: the App may not write workflows yet (");
    expect(md).toContain(`[the App's installation page](${url})`);
    expect(md).toContain("- `.github/workflows/ci.yml`: missing");
    expect(md).not.toContain(" finish ");
    expect(md).toContain("- `lefthook.yml`: differs from the platform files; left unchanged");
    expect(md).toContain("### Applied (");
  });

  it("GivenNothingHeld_WhenRendered_ThenThereIsNoLeftOutSectionAndItSaysItNeverMergesItself", () => {
    const all = plan({ "package.json": "{}" }, { holdWorkflows: false });
    const md = renderReport({ ...base, plan: all, settings: { results: [] } });
    expect(md).not.toContain("Left out");
    expect(md).toContain("It never merges on its own");
    expect(md).toContain("- `.github/workflows/ci.yml`: added");
  });

  it("GivenAReport_WhenParsed_ThenItsReleaseNoteBlockPassesTheCheck", () => {
    // AI-490: the platform files PR brings the required release-note check, so it must pass it.
    for (const ref of ["v1.3.0", "a".repeat(40)]) {
      const md = renderReport({ ...base, ref, settings: { results: [] } });
      expect(parseReleaseNote(md).problems).toEqual([]);
      // AI-666: and the required sections.
      expect(prSectionProblems(md)).toEqual([]);
    }
  });

  it("GivenSettingsResults_WhenRendered_ThenEachSectionAndItsDifferencesAreListedWithApply", () => {
    const md = renderReport({
      ...base,
      settings: {
        results: [
          { section: "labels", status: "ok", diffs: [] },
          {
            section: "ruleset",
            status: "drift",
            diffs: [{ setting: "", want: "present", have: "`missing`" }],
          },
          { section: "actions", status: "unreadable", diffs: [] },
        ],
      },
    });
    expect(md).toContain("- labels: matches");
    expect(md).toContain("- ruleset: differs; left unchanged");
    expect(md).toContain(`  - \`(whole)\`: want \`"present"\`, have \`"'missing'"\``);
    expect(md).toContain("- actions: couldn't read (the App has no administration permission)");
    expect(md).toContain(
      "npx -y github:albernhagen/andy-intelligence#v1.3.0 apply albernhagen/web --dry-run",
    );
  });

  it("GivenManySettingDifferences_WhenRendered_ThenTheyAreCapped", () => {
    const diffs = Array.from({ length: 40 }, (_, i) => ({ setting: `s${i}`, want: 1, have: 2 }));
    const md = renderReport({
      ...base,
      settings: { results: [{ section: "repo", status: "drift", diffs }] },
    });
    expect(md).toContain("and 10 more differences");
  });

  it("GivenASettingsReadError_WhenRendered_ThenTheErrorAndApplyCommandAreShown", () => {
    const md = renderReport({ ...base, settings: { error: "HTTP 500" } });
    expect(md).toContain(`Couldn't read them: \`"HTTP 500"\`.`);
  });
});

describe("heldToAdd", () => {
  it("GivenABranchWithADifferingWorkflow_WhenChosen_ThenOnlyMissingHeldFilesAreAddedAndNothingIsOverwritten", () => {
    const has = new Set([".github/workflows/ci.yml", "lefthook.yml"]);
    expect(heldToAdd(rendered, (p) => has.has(p)).map((f) => f.path)).toEqual([
      ".claude/settings.json",
    ]);
  });

  it("GivenABranchWithNothing_WhenChosen_ThenNoNonHeldFileIsAdded", () => {
    expect(heldToAdd(rendered, () => false).map((f) => f.path)).toEqual([
      ".github/workflows/ci.yml",
      ".claude/settings.json",
    ]);
  });
});

describe("record written before workflows", () => {
  it("GivenTheMergedPrWithItsRecordButNoWorkflows_WhenDriftIsChecked_ThenMissingAndDifferingFilesStillShow", () => {
    const p = plan({ "package.json": "{}", "lefthook.yml": "mine\n" });
    const repo = new Map([...p.files.map((f) => [f.path, f.content]), ["lefthook.yml", "mine\n"]]);
    const drift = fileDrift(rendered, (path) => repo.get(path) ?? null, {
      source: SOURCE,
      version: SHA,
    });
    expect(drift).toContainEqual({ path: ".github/workflows/ci.yml", issue: "missing" });
    expect(drift).toContainEqual({ path: "lefthook.yml", issue: "differs from the baseline" });
  });

  it("GivenARepoWithTheRecordAtThisSha_WhenPlannedAgain_ThenMissingWorkflowsAreStillHeld", () => {
    const first = plan({ "package.json": "{}" });
    const again = plan(
      Object.fromEntries([["package.json", "{}"], ...first.files.map((f) => [f.path, f.content])]),
    );
    expect(again.files).toEqual([]);
    expect(again.held.map((h) => h.path)).toContain(".github/workflows/ci.yml");
  });
});

describe("report escaping", () => {
  it("GivenRepoControlledMarkdownInASetting_WhenRendered_ThenItIsInsideACodeSpan", () => {
    const p = plan({ "package.json": "{}" });
    const md = renderReport({
      repo: "albernhagen/web",
      source: SOURCE,
      sha: SHA,
      ref: "main",
      branch: "baseline/aaaaaaa",
      plan: p,
      settings: {
        results: [
          {
            section: "labels",
            status: "drift",
            diffs: [
              {
                setting: "[0].description",
                want: "x",
                have: "[click](https://evil) @someone\n# h",
              },
            ],
          },
        ],
      },
    });
    expect(md).toContain('have `"[click](https://evil) @someone\\n# h"`');
  });
});

// AI-772: project-owned CI jobs and hooks live in files the platform files never write.
describe("planBaselinePr with project extension files (AI-772)", () => {
  const ciJobs = "jobs:\n  check:\n    runs-on: ubuntu-latest\n";
  const hooks = "pre-commit:\n  commands:\n    prettier:\n      run: prettier\n";
  const withHooks = {
    ...rendered,
    managed: [
      { path: ".github/workflows/ci.yml", content: ciJobs },
      { path: "lefthook.yml", content: hooks },
    ],
  };
  const projectCi = "jobs:\n  check-go:\n    runs-on: ubuntu-latest\n";
  const projectHooks = "pre-commit:\n  commands:\n    gofmt:\n      run: gofmt -l .\n";
  const repo = (files) =>
    new Map(
      Object.entries({
        "package.json": "{}",
        ".github/workflows/ci.yml": "jobs:\n  check:\n    runs-on: old\n",
        "lefthook.yml": "pre-commit: {}\n",
        ...files,
      }),
    );
  const update = (files) =>
    planBaselinePr(withHooks, repo(files), { ...opts, holdWorkflows: false });

  it("GivenARepoWithProjectJobsAndHooks_WhenUpdated_ThenOnlyPlatformFilesChangeAndExtensionsStay", () => {
    const p = update({
      ".github/workflows/ci-project.yml": projectCi,
      "lefthook-project.yml": projectHooks,
    });
    const touched = [...p.files, ...p.differs].map((f) => f.path);
    expect(touched).toEqual(expect.arrayContaining([".github/workflows/ci.yml", "lefthook.yml"]));
    expect(touched).not.toContain(".github/workflows/ci-project.yml");
    expect(touched).not.toContain("lefthook-project.yml");
  });

  it("GivenARepoWithoutExtensions_WhenUpdated_ThenThePlanIsTheSame", () => {
    const p = update({});
    expect(p.differs.map((f) => f.path)).toEqual([".github/workflows/ci.yml", "lefthook.yml"]);
  });

  it("GivenExtensionFiles_WhenListed_ThenPathsToReadReadsThem", () => {
    expect(pathsToRead(withHooks)).toEqual(
      expect.arrayContaining([".github/workflows/ci-project.yml", "lefthook-project.yml"]),
    );
  });

  it("GivenAProjectJobWithAPlatformJobName_WhenUpdated_ThenItFailsNamingTheClash", () => {
    const clash = "jobs:\n  check:\n    runs-on: ubuntu-latest\n";
    expect(() => update({ ".github/workflows/ci-project.yml": clash })).toThrow(
      /\.github\/workflows\/ci-project\.yml.*job `check`/,
    );
  });

  it("GivenAProjectHookWithAPlatformHookName_WhenUpdated_ThenItFailsNamingTheClash", () => {
    const clash = "pre-commit:\n  commands:\n    prettier:\n      run: echo mine\n";
    expect(() => update({ "lefthook-project.yml": clash })).toThrow(
      /lefthook-project\.yml.*pre-commit.*`prettier`/,
    );
  });

  it("GivenAPlatformFileTheProjectKeepsLocal_WhenUpdated_ThenItsNamesDoNotClash", () => {
    const clash = "pre-commit:\n  commands:\n    prettier:\n      run: echo mine\n";
    expect(() =>
      planBaselinePr(withHooks, repo({ "lefthook-project.yml": clash }), {
        ...opts,
        holdWorkflows: false,
        skip: ["lefthook.yml"],
      }),
    ).not.toThrow();
  });
});

describe("the platform's own lefthook.yml (AI-772)", () => {
  it("GivenTheSourceLefthookConfig_WhenRead_ThenItExtendsTheProjectHooksFile", () => {
    const text = readFileSync(new globalThis.URL("../../lefthook.yml", import.meta.url), "utf8");
    expect(text).toMatch(/^extends:\n\s+- lefthook-project\.yml$/m);
  });
});
