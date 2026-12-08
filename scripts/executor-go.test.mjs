import { describe, expect, it } from "vitest";
import { downloadEnv, moduleDirs } from "./executor-go.mjs";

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
});
