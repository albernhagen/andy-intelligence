import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { URL, fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  MAX_DELETE_PATHS,
  checkDeletions,
  deleteFiles,
  deletePathsFrom,
  normalizePaths,
  run,
} from "./executor-delete.mjs";
import { OPEN_INFRA_PROFILE } from "./executor-profile-testlib.mjs";
import { protectedGlobs } from "./executor-publish.mjs";
import { cleanGitEnv } from "./git-env.mjs";

const profilePath = fileURLToPath(new URL("../platform/executor/profile.json", import.meta.url));
const profile = JSON.parse(readFileSync(profilePath, "utf8"));
const globs = protectedGlobs(profile, "/payments/ @andy\n");

const result = (structured, extra = {}) => [
  { type: "system" },
  { type: "result", structured_output: structured, ...extra },
];

const gitIn = (dir, ...args) =>
  execFileSync("git", ["-C", dir, ...args], { env: cleanGitEnv(), stdio: "pipe" });

function repo(files) {
  const dir = mkdtempSync(join(tmpdir(), "executor-delete-"));
  gitIn(dir, "init", "-q");
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  gitIn(dir, "add", "-A");
  gitIn(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "base");
  return dir;
}

function runIn(dir, structured, profileFile = profilePath) {
  const exec = join(dir, "..", `${dir.split("/").pop()}-exec.json`);
  const outFile = join(dir, "..", `${dir.split("/").pop()}-out`);
  writeFileSync(exec, JSON.stringify(result(structured)));
  writeFileSync(outFile, "");
  run({
    PATH: process.env.PATH,
    EXECUTION_FILE: exec,
    WORKSPACE: dir,
    GIT_DIR: join(dir, ".git"),
    PROFILE: profileFile,
    GITHUB_OUTPUT: outFile,
  });
  return readFileSync(outFile, "utf8");
}

describe("executor delete (AI-655)", () => {
  it("GivenASuccessfulResult_WhenRead_ThenItsDeletePathsAreReturned", () => {
    expect(deletePathsFrom(result({ deletePaths: [".idea"] }))).toEqual([".idea"]);
  });

  it("GivenAFailedOrMissingResult_WhenRead_ThenNothingIsDeleted", () => {
    expect(deletePathsFrom(result({ deletePaths: [".idea"] }, { is_error: true }))).toEqual([]);
    expect(deletePathsFrom(result({}))).toEqual([]);
    expect(deletePathsFrom(null)).toEqual([]);
  });

  it("GivenPathsWithATrailingSlash_WhenNormalized_ThenTheSlashIsDropped", () => {
    expect(normalizePaths([".idea/", "apps/api/.vscode"])).toEqual([".idea", "apps/api/.vscode"]);
  });

  it.each([
    ["/etc/passwd"],
    ["../outside"],
    ["a/../../b"],
    ["a//b"],
    ["./a"],
    [".git/config"],
    ["a\\b"],
    ["a\nb"],
    [""],
  ])("GivenTheUnsafePath %j_WhenNormalized_ThenItIsRefused", (path) => {
    expect(() => normalizePaths([path])).toThrow();
  });

  it("GivenMoreThanTheCap_WhenNormalized_ThenItIsRefused", () => {
    const many = Array.from({ length: MAX_DELETE_PATHS + 1 }, (_, i) => `f${i}`);
    expect(() => normalizePaths(many)).toThrow(/cap/);
  });

  it("GivenProtectedOrUntrackedPaths_WhenChecked_ThenEachIsAReason", () => {
    const reasons = checkDeletions(
      new Map([
        [".idea", [".idea/workspace.xml"]],
        [".github", [".github/actions/setup/action.yml"]],
        ["payments", ["payments/a.ts"]],
        ["nope", []],
      ]),
      globs,
    );
    expect(reasons).toEqual([
      ".github/actions/setup/action.yml: protected (**/.github/actions/**)",
      "payments/a.ts: protected (payments/**)",
      "nope: not tracked",
    ]);
  });

  it("GivenTrackedIdeFolders_WhenRun_ThenTheirFilesAreDeletedAndCounted", () => {
    const dir = repo({
      ".idea/workspace.xml": "x",
      ".idea/modules.xml": "y",
      "apps/api/main.go": "package main",
    });
    expect(runIn(dir, { deletePaths: [".idea/"] })).toBe("deleted=2\n");
    expect(existsSync(join(dir, ".idea/workspace.xml"))).toBe(false);
    expect(existsSync(join(dir, "apps/api/main.go"))).toBe(true);
  });

  it("GivenOneProtectedPath_WhenRun_ThenNothingIsDeletedAndTheReasonIsOutput", () => {
    const dir = repo({ ".idea/a.xml": "x", ".github/dependabot.yml": "version: 2" });
    const out = runIn(dir, { deletePaths: [".idea", ".github/dependabot.yml"] });
    expect(out).toMatch(/^error=The agent's deletePaths were refused: .*protected/);
    expect(existsSync(join(dir, ".idea/a.xml"))).toBe(true);
  });

  it("GivenCodeownersAtTheBaseCommit_WhenRun_ThenItsKeptPathsAreRefused", () => {
    const dir = repo({ ".github/CODEOWNERS": "/billing/ @andy\n", "billing/a.ts": "x" });
    expect(runIn(dir, { deletePaths: ["billing"] })).toMatch(/billing\/a.ts: protected/);
    expect(existsSync(join(dir, "billing/a.ts"))).toBe(true);
  });

  it("GivenAProfileAndCodeownersWithoutInfra_WhenAskedToDeleteInfra_ThenItIsRefused", () => {
    // AI-1452: only a build's own edits change infra/, never its deletePaths.
    const dir = repo({ ".github/CODEOWNERS": "/billing/ @andy\n", "infra/main.tf": "x" });
    const out = runIn(dir, { deletePaths: ["infra"] }, OPEN_INFRA_PROFILE);
    expect(out).toMatch(/infra\/main\.tf: protected/);
    expect(existsSync(join(dir, "infra/main.tf"))).toBe(true);
  });

  it("GivenAnUntrackedPath_WhenRun_ThenItIsRefused", () => {
    const dir = repo({ "a.txt": "x" });
    writeFileSync(join(dir, "scratch.txt"), "y");
    expect(runIn(dir, { deletePaths: ["scratch.txt"] })).toMatch(/scratch.txt: not tracked/);
    expect(existsSync(join(dir, "scratch.txt"))).toBe(true);
  });

  it("GivenAGlobLikePath_WhenRun_ThenItIsTakenLiterally", () => {
    const dir = repo({ "a.txt": "x", "b.txt": "y" });
    expect(runIn(dir, { deletePaths: ["*.txt"] })).toMatch(/\*\.txt: not tracked/);
    expect(existsSync(join(dir, "a.txt"))).toBe(true);
  });

  it("GivenADirectorySwappedForASymlink_WhenDeleted_ThenNothingOutsideIsTouched", () => {
    const dir = repo({ ".idea/a.xml": "x" });
    const outside = mkdtempSync(join(tmpdir(), "executor-delete-outside-"));
    writeFileSync(join(outside, "a.xml"), "keep");
    execFileSync("rm", ["-rf", join(dir, ".idea")]);
    symlinkSync(outside, join(dir, ".idea"));
    expect(() => deleteFiles({ root: dir, files: [".idea/a.xml"] })).toThrow(/symlinked/);
    expect(readFileSync(join(outside, "a.xml"), "utf8")).toBe("keep");
  });

  it("GivenAFileAlreadyGone_WhenDeleted_ThenItIsSkipped", () => {
    const dir = repo({ "a/b.txt": "x" });
    execFileSync("rm", ["-rf", join(dir, "a")]);
    expect(deleteFiles({ root: dir, files: ["a/b.txt"] })).toEqual([]);
  });

  it("GivenNoDeletePaths_WhenRun_ThenZeroIsOutput", () => {
    const dir = repo({ "a.txt": "x" });
    expect(runIn(dir, { summary: "s" })).toBe("deleted=0\n");
  });
});
