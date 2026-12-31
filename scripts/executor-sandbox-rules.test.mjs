import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_PROFILE, buildProfile } from "./executor-profile.mjs";
import { otherHomes } from "./executor-sandbox-rules.mjs";

const profile = JSON.parse(readFileSync(DEFAULT_PROFILE, "utf8"));
const ROOT = "/work/proj";

describe("the sandbox's write limits (AI-1490)", () => {
  it("GivenOtherHomes_WhenASandboxedStepIsBuilt_ThenTheyAreWriteDeniedAfterTheProfilesOwn", () => {
    const homes = ["/home/linuxbrew"];
    const made = (step) => buildProfile({ profile, step, root: ROOT, homes });
    const own = buildProfile({ profile, step: "build", root: ROOT }).sandbox.filesystem.denyWrite;
    expect(made("build").sandbox.filesystem.denyWrite).toEqual([...own, ...homes]);
    expect(made("refine").sandbox).toBeUndefined();
  });

  it("GivenAFolderOfHomes_WhenListed_ThenTheUsersOwnAndLinksAndFilesAreLeftOut", () => {
    const base = mkdtempSync(join(tmpdir(), "homes-"));
    for (const name of ["runner", "linuxbrew", "packer"]) mkdirSync(join(base, name));
    symlinkSync(join(base, "packer"), join(base, "link"));
    writeFileSync(join(base, "file"), "");
    expect(otherHomes(base, "runner")).toEqual([join(base, "linuxbrew"), join(base, "packer")]);
    expect(otherHomes(join(base, "absent"), "runner")).toEqual([]);
  });

  it("GivenBuild_WhenBuilt_ThenNoWritableFolderIsInsideADeniedOne", () => {
    // A denyWrite beats an allowWrite inside it, and every Bash call then fails (AI-1490).
    const { allowWrite, denyWrite } = buildProfile({ profile, step: "build", root: ROOT }).sandbox
      .filesystem;
    for (const dir of allowWrite) {
      expect(denyWrite.filter((d) => `${dir}/`.startsWith(`${d}/`))).toEqual([]);
    }
  });
});
