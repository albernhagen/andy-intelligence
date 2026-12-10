import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  BASELINE_FILES,
  BASELINE_SOURCE_PATHS,
  BASELINE_SOURCE_REPO,
  CONDITIONAL_BASELINE_FILES,
  NOT_YET_M6,
  isBaselineSource,
  setupChecklist,
  type RepoFacts,
  type SetupItemKey,
} from "./setup-checklist";

const REPO = "albernhagen/andy-intelligence";
const budgeted = { repos: [REPO], monthlyBudgetUsd: 50 };
const allRead: RepoFacts = {
  kind: "read",
  repo: REPO,
  missingBaselineFiles: [],
  threatModel: true,
};

const statusOf = (list: ReturnType<typeof setupChecklist>, key: SetupItemKey) =>
  list.items.find((i) => i.key === key);

describe("setupChecklist", () => {
  it("GivenEveryStepDoneAndADeployFact_WhenChecked_ThenItIsComplete", () => {
    const list = setupChecklist(budgeted, allRead, true, true);

    expect(list.complete).toBe(true);
    expect(list.items.map((i) => i.status)).toEqual(Array(5).fill("done"));
    expect(list.items.map((i) => i.label)).toEqual([
      "Repo connected",
      "Platform files merged",
      "Deploy proven",
      "Threat model started",
      "Budget caps set",
    ]);
  });

  it("GivenNoDeployFact_WhenChecked_ThenDeployReadsNotYetAndTheListIsIncomplete", () => {
    const list = setupChecklist(budgeted, allRead, false, true);

    expect(statusOf(list, "deploy_proven")).toMatchObject({
      status: "not_yet",
      detail: NOT_YET_M6,
    });
    expect(list.complete).toBe(false);
  });

  it("GivenTheM6ItemsAreHidden_WhenTheRestIsDone_ThenTheyAreLeftOutAndTheListIsComplete", () => {
    const list = setupChecklist({ ...budgeted, monthlyBudgetUsd: null }, allRead, false, false);

    expect(list.items.map((i) => i.key)).toEqual([
      "repo_connected",
      "baseline_merged",
      "threat_model_started",
    ]);
    expect(list.complete).toBe(true);
  });

  it("GivenMissingBaselineFilesAndThreatModel_WhenChecked_ThenBothAreMissingWithWhatIsLeft", () => {
    const list = setupChecklist(budgeted, {
      kind: "read",
      repo: REPO,
      missingBaselineFiles: ["a.yml", "b.yml", "c.yml", "d.yml", "e.yml"],
      threatModel: false,
    });

    expect(statusOf(list, "baseline_merged")).toMatchObject({
      status: "missing",
      detail: "missing a.yml, b.yml, c.yml and 2 more",
    });
    expect(statusOf(list, "threat_model_started")?.status).toBe("missing");
    expect(statusOf(list, "repo_connected")?.status).toBe("done");
  });

  it("GivenNoMonthlyBudget_WhenChecked_ThenBudgetCapsReadNotYet", () => {
    const list = setupChecklist({ ...budgeted, monthlyBudgetUsd: null }, allRead, true, true);

    expect(statusOf(list, "budget_caps_set")).toMatchObject({
      status: "not_yet",
      detail: NOT_YET_M6,
    });
    expect(list.complete).toBe(false);
  });

  it("GivenTheRepoCouldNotBeRead_WhenChecked_ThenRepoItemsAreUnknownWithTheErrorNotDone", () => {
    const list = setupChecklist(
      budgeted,
      { kind: "error", repo: REPO, error: "Bad credentials" },
      false,
      true,
    );

    for (const key of ["repo_connected", "baseline_merged", "threat_model_started"] as const) {
      expect(statusOf(list, key)).toMatchObject({
        status: "unknown",
        detail: `couldn't read ${REPO}: Bad credentials`,
      });
    }
    expect(statusOf(list, "budget_caps_set")?.status).toBe("done");
    expect(list.complete).toBe(false);
  });

  it("GivenTheAppIsNotInstalled_WhenChecked_ThenRepoConnectedIsMissingAndFileItemsUnknown", () => {
    const list = setupChecklist(budgeted, { kind: "not_installed", repo: REPO });

    expect(statusOf(list, "repo_connected")?.status).toBe("missing");
    expect(statusOf(list, "baseline_merged")?.status).toBe("unknown");
    expect(statusOf(list, "threat_model_started")?.status).toBe("unknown");
  });

  it("GivenNoRepo_WhenChecked_ThenRepoConnectedIsMissingAndNoRepoIsNamed", () => {
    const list = setupChecklist({ repos: [], monthlyBudgetUsd: 50 }, { kind: "no_repo" });

    expect(list.repo).toBeNull();
    expect(statusOf(list, "repo_connected")?.status).toBe("missing");
    expect(statusOf(list, "baseline_merged")?.status).toBe("unknown");
  });

  it("GivenRepoNames_WhenAskedIfTheSource_ThenOnlyThePlatformFilesSourceIs", () => {
    expect(isBaselineSource("ALBERNHAGEN/andy-intelligence")).toBe(true);
    expect(isBaselineSource("albernhagen/widgets")).toBe(false);
  });

  it("GivenTheBaselineManifest_WhenRead_ThenItsSourceIsTheSourceRepo", () => {
    const manifest = JSON.parse(
      readFileSync(new URL("../../../platform/baseline/manifest.json", import.meta.url), "utf8"),
    ) as { source: string; managed: { path: string; from: string }[] };
    expect(manifest.source).toBe(BASELINE_SOURCE_REPO);
    // AI-747: each every-repo file's source path is one the manifest copies it from.
    for (const path of BASELINE_FILES) {
      const from = BASELINE_SOURCE_PATHS[path] ?? path;
      expect(manifest.managed.some((f) => f.path === path && f.from === from)).toBe(true);
    }
  });

  it("GivenTheBaselineManifest_WhenComparedWithBaselineFiles_ThenTheyListTheSameManagedFiles", () => {
    const manifest = JSON.parse(
      readFileSync(new URL("../../../platform/baseline/manifest.json", import.meta.url), "utf8"),
    ) as { managed: { path: string; deployKind?: string; ifRepoHas?: string }[] };
    const kinds = new Set(["none", ...manifest.managed.flatMap((f) => f.deployKind ?? [])]);
    // AI-681: a file only for repos with some path (ifRepoHas) isn't in every repo either.
    const inEveryRepo = (path: string) =>
      manifest.managed.some((f) => f.path === path && !f.deployKind && !f.ifRepoHas) ||
      [...kinds].every((k) => manifest.managed.some((f) => f.path === path && f.deployKind === k));

    // Files for one deploy kind only (AI-206: M6.17) aren't in every repo, so they don't count; a
    // path every kind has, from its own source (AI-399: dependabot.yml), does.
    expect([...BASELINE_FILES]).toEqual([
      ...new Set(manifest.managed.filter((f) => inEveryRepo(f.path)).map((f) => f.path)),
    ]);
    // AI-681: files only for repos with some path are still platform files (platform feedback).
    expect([...CONDITIONAL_BASELINE_FILES]).toEqual(
      manifest.managed.filter((f) => f.ifRepoHas).map((f) => f.path),
    );
  });
});
