import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { makeDirs } from "./executor-profile.mjs";
import { cleanGitEnv } from "./git-env.mjs";

// AI-1417: MEDI keeps CODEOWNERS in .github/, so the root `CODEOWNERS` deny has no file and gets an
// empty stand-in (AI-1405). The drop after the sandbox check must keep it: dropped, the agent got
// the unreadable placeholder back and `prettier --check .` failed with EACCES on every MEDI task.
describe("stand-ins through the sandbox check (AI-1417)", () => {
  const workflow = readFileSync(".github/workflows/claude-executor.yml", "utf8");
  const run = (cmd, args, opts = {}) =>
    spawnSync(cmd, args, { encoding: "utf8", env: cleanGitEnv(), ...opts });

  it("GivenARepoWithCodeownersOnlyInDotGithub_WhenTheCheckIsCleanedUp_ThenTheStandInStays", () => {
    const root = mkdtempSync(join(tmpdir(), "medi-like-"));
    const temp = mkdtempSync(join(tmpdir(), "runner-temp-"));
    run("git", ["init", "-q", root]);
    mkdirSync(join(root, ".github"));
    writeFileSync(join(root, ".github/CODEOWNERS"), "/CLAUDE.md @a\n**/CODEOWNERS @a\n");
    writeFileSync(join(root, "README.md"), "# x\n");
    run("git", ["-C", root, "add", "-A"]);
    const settings = join(temp, "managed-settings.json");
    const built = run("node", [
      "scripts/executor-profile.mjs",
      "--step",
      "sync",
      "--root",
      root,
      "--codeowners",
      join(root, ".github/CODEOWNERS"),
      "--verify-host",
      "x.example.com",
      "--out",
      settings,
    ]);
    expect(built.status, built.stderr).toBe(0);

    // The workflow's own make-dirs and manifest lines, as written (settings from this test).
    const makeDirs = workflow
      .match(
        /node "\$RUNNER_TEMP\/platform\/scripts\/executor-profile\.mjs" --make-dirs[^\n]*\n[^\n]*\n/,
      )[0]
      .replace("/etc/claude-code/managed-settings.json", '"$TEST_SETTINGS"')
      .replace("$RUNNER_TEMP/platform/scripts/", "$TEST_SCRIPTS/");
    const manifest = workflow.match(
      /^ *\{?[^\n]*git ls-files -z --cached --others --exclude-standard[^\n]*workspace-before\.manifest"\n/m,
    )[0];
    const prep = run(
      "bash",
      ["-eo", "pipefail", "-c", `cd "$GITHUB_WORKSPACE"\n${makeDirs}${manifest}`],
      {
        env: {
          ...cleanGitEnv(),
          RUNNER_TEMP: temp,
          GITHUB_WORKSPACE: root,
          TEST_SETTINGS: settings,
          TEST_SCRIPTS: join(process.cwd(), "scripts"),
        },
      },
    );
    expect(prep.status, prep.stderr).toBe(0);
    expect(readFileSync(join(root, "CODEOWNERS"), "utf8")).toBe("");

    const drop = run("node", ["scripts/executor-publish.mjs", "drop-placeholders"], {
      env: {
        ...cleanGitEnv(),
        WORKSPACE: root,
        MANIFEST: join(temp, "workspace-before.manifest"),
      },
    });
    expect(drop.status, drop.stderr).toBe(0);
    expect(drop.stdout).not.toContain("CODEOWNERS");
    // AI-1558: and .terraform-version, on the same list of placeholder names.
    expect(readFileSync(join(root, ".terraform-version"), "utf8")).toBe("");
    expect(readFileSync(join(root, "CODEOWNERS"), "utf8")).toBe("");
    expect(readFileSync(join(root, "CLAUDE.md"), "utf8")).toBe("");
    // Still never collected: git shows only what the repo itself added.
    expect(run("git", ["-C", root, "status", "--porcelain", "--untracked-files=all"]).stdout).toBe(
      "A  .github/CODEOWNERS\nA  README.md\n",
    );
  });

  it("GivenStandInsToMake_WhenMadeWithAList_ThenTheListNamesOnlyTheFiles", () => {
    const root = mkdtempSync(join(tmpdir(), "stand-ins-"));
    run("git", ["init", "-q", root]);
    const list = join(mkdtempSync(join(tmpdir(), "stand-ins-list-")), "stand-ins");
    const anchor = `/${root}`;
    const settings = {
      permissions: { deny: [`Edit(${anchor}/CODEOWNERS)`, `Edit(${anchor}/infra/**)`] },
    };
    const lines = [];
    expect(makeDirs({ settings, root, standIns: list, emit: (l) => lines.push(l) })).toEqual([
      "infra",
      "CODEOWNERS",
    ]);
    expect(lines).toEqual(["infra\n", "CODEOWNERS\n"]);
    expect(readFileSync(list, "utf8")).toBe("CODEOWNERS\0");
    expect(makeDirs({ settings, root, standIns: list })).toEqual([]);
    expect(readFileSync(list, "utf8")).toBe("");
  });
});
