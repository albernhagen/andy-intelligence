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
import { describe, expect, it } from "vitest";
import {
  downloadEnv,
  moduleDirProblem,
  moduleDirs,
  withModuleFilesRestored,
} from "./executor-go.mjs";

describe("executor Go modules (AI-655)", () => {
  it("GivenTrackedPaths_WhenModulesAreFound_ThenEachGoModDirectoryIsListedOnce", () => {
    expect(
      moduleDirs(["go.mod", "apps/api/go.mod", "apps/api/main.go", "tools/go.mod", "x/notgo.mod"]),
    ).toEqual([".", "apps/api", "tools"]);
  });

  it("GivenVendoredTestdataOrOddNames_WhenModulesAreFound_ThenTheyAreSkipped", () => {
    expect(
      moduleDirs([
        "vendor/x/go.mod",
        "a/testdata/go.mod",
        "node_modules/p/go.mod",
        ".hidden/go.mod",
        "a b/go.mod",
        "a/$(x)/go.mod",
      ]),
    ).toEqual([]);
  });

  it("GivenAnyRunnerEnvironment_WhenDownloading_ThenOnlyTheProxyAndLocalToolchainAreUsed", () => {
    const env = downloadEnv({
      PATH: "/bin",
      HOME: "/h",
      GOMODCACHE: "/tmp/go-mod",
      GOPROXY: "https://evil.example",
      GOFLAGS: "-insecure",
      ANTHROPIC_API_KEY: "secret",
    });
    expect(env).toMatchObject({
      GOPROXY: "https://proxy.golang.org",
      GOSUMDB: "sum.golang.org",
      GOTOOLCHAIN: "local",
      GOFLAGS: "-mod=mod",
      GOMODCACHE: "/tmp/go-mod",
    });
    expect(env).not.toHaveProperty("ANTHROPIC_API_KEY");
  });

  it("GivenTheDownloadRewritesGoSum_WhenItEnds_ThenTheModuleFilesAreAsBefore", () => {
    // Adversarial review (PR 680): a missing go.sum hash made the platform's download part of
    // the agent's change.
    const dir = mkdtempSync(join(tmpdir(), "executor-go-"));
    writeFileSync(join(dir, "go.mod"), "module m\n");
    withModuleFilesRestored(dir, () => {
      writeFileSync(join(dir, "go.mod"), "module m\n\nrequire x v1\n");
      writeFileSync(join(dir, "go.sum"), "x v1 h1:abc\n");
    });
    expect(readFileSync(join(dir, "go.mod"), "utf8")).toBe("module m\n");
    expect(existsSync(join(dir, "go.sum"))).toBe(false);
  });

  it("GivenTheDownloadFails_WhenItEnds_ThenTheModuleFilesAreStillRestored", () => {
    const dir = mkdtempSync(join(tmpdir(), "executor-go-"));
    writeFileSync(join(dir, "go.sum"), "keep\n");
    expect(() =>
      withModuleFilesRestored(dir, () => {
        writeFileSync(join(dir, "go.sum"), "changed\n");
        throw new Error("network");
      }),
    ).toThrow("network");
    expect(readFileSync(join(dir, "go.sum"), "utf8")).toBe("keep\n");
  });

  it("GivenSymlinkedModuleFilesOrDirectories_WhenChecked_ThenTheModuleIsSkipped", () => {
    // Security review (PR 680): go and the restore would follow them out of the checkout.
    const ws = mkdtempSync(join(tmpdir(), "executor-go-ws-"));
    const outside = mkdtempSync(join(tmpdir(), "executor-go-out-"));
    mkdirSync(join(ws, "ok"));
    writeFileSync(join(ws, "ok", "go.mod"), "module ok\n");
    mkdirSync(join(ws, "sum"));
    writeFileSync(join(ws, "sum", "go.mod"), "module sum\n");
    symlinkSync("/nonexistent/go.sum", join(ws, "sum", "go.sum"));
    symlinkSync(outside, join(ws, "linked"));
    expect(moduleDirProblem(ws, "ok")).toBeNull();
    expect(moduleDirProblem(ws, ".")).toBeNull();
    expect(moduleDirProblem(ws, "sum")).toBe("go.sum is a symlink");
    expect(moduleDirProblem(ws, "linked")).toBe("a symlinked directory");
  });
});
