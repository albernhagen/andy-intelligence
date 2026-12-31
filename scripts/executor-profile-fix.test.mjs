import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_PROFILE, buildProfile } from "./executor-profile.mjs";

for (const key of Object.keys(process.env)) {
  if (key.startsWith("GIT_")) delete process.env[key];
}

const profile = JSON.parse(readFileSync(DEFAULT_PROFILE, "utf8"));
const ROOT = "/work/proj";
const SCRIPT = join(import.meta.dirname, "executor-profile.mjs");

describe("a fix's own PR files (AI-1471, ADR-0731)", () => {
  const codeowners = "**/.github/** @andy\n/AGENTS.md @andy\n/platform/actions/** @andy\n";
  const denies = (step, prFiles) =>
    buildProfile({ profile, step, codeowners, root: ROOT, prFiles }).permissions.deny;

  it("GivenThePrChangesASharedAction_WhenAFixIsBuilt_ThenOnlyThatRuleIsLeftOut", () => {
    const deny = denies("fix", ["platform/actions/e2e/action.yml", "src/a.ts"]);
    expect(deny.filter((r) => r.includes("platform/actions"))).toEqual([]);
    expect(deny).toContain("Edit(//work/proj/AGENTS.md)");
    expect(deny).toContain("Edit(//**/.github/**)");
    expect(deny).toContain("Edit(//work/proj/.github/**)");
  });

  it("GivenThePrChangesAnOwnedFile_WhenAFixIsBuilt_ThenItsRuleIsLeftOut", () => {
    const deny = denies("fix", ["AGENTS.md"]);
    expect(deny.filter((r) => r.includes("AGENTS.md"))).toEqual([]);
    expect(deny).toContain("Edit(//work/proj/platform/actions/**)");
  });

  it("GivenThePrChangesAFileTheProfileDenies_WhenAFixIsBuilt_ThenItStaysDenied", () => {
    const deny = denies("fix", [".github/CODEOWNERS", "platform/executor/profile.json"]);
    expect(deny).toContain("Edit(//**/CODEOWNERS)");
    expect(deny).toContain("Edit(//**/platform/executor/**)");
  });

  it("GivenThePrChangesTerraform_WhenAFixIsBuilt_ThenItStaysDenied", () => {
    // AI-1453 (ADR-0718): only a build changes infra/.
    const deny = denies("fix", ["infra/main.tf"]);
    expect(deny).toContain("Edit(//**/infra/**)");
    expect(deny).toContain("Edit(//work/proj/infra/**)");
  });

  it("GivenPrFiles_WhenAnyOtherStepIsBuilt_ThenNothingIsLeftOut", () => {
    const files = ["AGENTS.md", "platform/actions/e2e/action.yml", ".github/dependabot.yml"];
    for (const step of ["build", "sync", "improve"])
      expect(denies(step, files)).toEqual(denies(step, []));
  });

  it("GivenAPrFilesList_WhenTheCommandRuns_ThenTheInstalledRulesFollowIt", () => {
    const dir = mkdtempSync(join(tmpdir(), "pr-files-"));
    const [list, out] = [join(dir, "list"), join(dir, "settings.json")];
    writeFileSync(list, "platform/actions/a b/action.yml\0src/a.ts\0");
    const args = ["--step", "fix", "--root", dir, "--pr-files", list, "--out", out];
    execFileSync(process.execPath, [SCRIPT, ...args], { stdio: "pipe" });
    const { deny } = JSON.parse(readFileSync(out, "utf8")).permissions;
    expect(deny.filter((r) => r.includes("platform/actions"))).toEqual([]);
    expect(deny).toContain("Edit(//**/.github/**)");
  });
});
