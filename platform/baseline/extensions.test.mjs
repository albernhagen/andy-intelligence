import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  checkExtensions,
  EXTENSIONS,
  extensionClashes,
  lefthookNames,
  MAX_CLASHES,
  workflowCheckNames,
  workflowJobNames,
} from "./extensions.mjs";

const repoFile = (p) => readFileSync(new globalThis.URL(`../../${p}`, import.meta.url), "utf8");
const manifest = JSON.parse(repoFile("platform/baseline/manifest.json"));

describe("EXTENSIONS (AI-772)", () => {
  it("GivenTheManifest_WhenListed_ThenNoExtensionPathIsPlatformOwned", () => {
    const owned = [...manifest.managed, ...manifest.lines, ...manifest.seed, ...manifest.starter];
    for (const ext of EXTENSIONS) expect(owned.map((f) => f.path)).not.toContain(ext.path);
  });
});

describe("workflowJobNames", () => {
  it("GivenThePlatformCiWorkflow_WhenRead_ThenItsOnlyJobIsCheck", () => {
    expect([...workflowJobNames(repoFile(".github/workflows/ci.yml"))]).toEqual(["check"]);
  });

  it("GivenJobsWithNamesStepsAndScripts_WhenRead_ThenOnlyJobIdsAndJobNamesAreListed", () => {
    const text = [
      "name: Go",
      "on: [pull_request]",
      "jobs:",
      "  check-go:",
      '    name: "Go checks" # shown',
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - name: vet",
      "        run: |",
      "          go vet ./...",
      "          echo check: done",
      "  lint-go:",
      "    runs-on: ubuntu-latest",
    ].join("\n");
    expect([...workflowJobNames(text)]).toEqual(["check-go", "Go checks", "lint-go"]);
  });

  it("GivenNoJobs_WhenRead_ThenNoNames", () => {
    expect(workflowJobNames("name: x\n").size).toBe(0);
  });
});

describe("lefthookNames", () => {
  it("GivenThePlatformLefthookConfig_WhenRead_ThenEachHookListsItsCommands", () => {
    const names = lefthookNames(repoFile("lefthook.yml"));
    expect([...names.get("pre-commit")]).toEqual([
      "prettier",
      "eslint",
      "terraform-fmt",
      "actionlint",
    ]);
    expect([...names.get("pre-push")]).toEqual(["typecheck", "test"]);
    expect(names.has("extends")).toBe(false);
  });

  it("GivenNamedJobsAndScripts_WhenRead_ThenTheyAreListed", () => {
    const text = [
      "pre-commit:",
      "  jobs:",
      "    - run: echo unnamed",
      "    - name: gofmt",
      "      run: gofmt -l .",
      "    - run: go vet ./...",
      "      exclude:",
      "        - vendor/**",
      "      name: 'go-vet'",
      "  scripts:",
      '    "check.sh":',
      "      runner: bash",
    ].join("\n");
    expect([...lefthookNames(text).get("pre-commit")].sort()).toEqual([
      "check.sh",
      "go-vet",
      "gofmt",
    ]);
  });
});

describe("extensionClashes", () => {
  const managed = [
    { path: ".github/workflows/ci.yml", content: repoFile(".github/workflows/ci.yml") },
    { path: "lefthook.yml", content: repoFile("lefthook.yml") },
  ];
  const repo = (files) => (p) => files[p] ?? null;

  it("GivenNoExtensionFiles_WhenChecked_ThenNoClashes", () => {
    expect(extensionClashes(managed, repo({}))).toEqual([]);
  });

  it("GivenGoJobsAndHooksWithTheirOwnNames_WhenChecked_ThenNoClashes", () => {
    const files = {
      ".github/workflows/ci-project.yml": "jobs:\n  check-go:\n    runs-on: ubuntu-latest\n",
      "lefthook-project.yml": "pre-commit:\n  commands:\n    gofmt:\n      run: gofmt -l .\n",
    };
    expect(extensionClashes(managed, repo(files))).toEqual([]);
  });

  it("GivenAJobNamedLikeTheRequiredCheck_WhenChecked_ThenTheClashIsNamed", () => {
    const files = {
      ".github/workflows/ci-project.yml": "jobs:\n  go:\n    name: check\n",
    };
    expect(extensionClashes(managed, repo(files))).toEqual([
      "`.github/workflows/ci-project.yml` job `check` reuses a platform job name",
    ]);
  });

  it("GivenTheSameNameUnderAnotherHook_WhenChecked_ThenNoClash", () => {
    const files = { "lefthook-project.yml": "pre-push:\n  commands:\n    eslint:\n      run: x\n" };
    expect(extensionClashes(managed, repo(files))).toEqual([]);
  });

  it("GivenManyClashes_WhenChecked_ThenTheErrorNamesTheFirstAndCountsTheRest", () => {
    const steps = Array.from({ length: MAX_CLASHES + 2 }, (_, i) => `    c${i}:\n      run: x`);
    const owned = [
      { path: "lefthook.yml", content: `pre-commit:\n  commands:\n${steps.join("\n")}\n` },
    ];
    const files = { "lefthook-project.yml": owned[0].content };
    expect(() => checkExtensions(owned, repo(files))).toThrow(/`c9`.*; and 2 more\./);
  });

  it("GivenARepoControlledNameWithBackticks_WhenNamed_ThenItStaysOneCodeSpan", () => {
    const files = { ".github/workflows/ci-project.yml": "jobs:\n  go:\n    name: 'a`b'\n" };
    const withName = [
      { path: ".github/workflows/x.yml", content: "jobs:\n  y:\n    name: 'a`b'\n" },
    ];
    expect(extensionClashes(withName, repo(files))).toEqual([
      "`.github/workflows/ci-project.yml` job `a'b` reuses a platform job name",
    ]);
  });
});

describe("workflowCheckNames (AI-795)", () => {
  it("GivenJobsWithAndWithoutName_WhenRead_ThenTheNameReplacesTheIdAsTheCheck", () => {
    const text = [
      "jobs:",
      "  check-go:",
      "    runs-on: ubuntu-latest",
      "  lint:",
      "    name: Lint Go",
      "    runs-on: ubuntu-latest",
      "",
    ].join("\n");
    expect([...workflowCheckNames(text)]).toEqual(["check-go", "Lint Go"]);
    expect([...workflowCheckNames("name: x\n")]).toEqual([]);
  });
});
