import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  AddedGoModule,
  GO_MODULE_LIMITS,
  GoModuleFiles,
  GoModuleNeed,
  GoModulePath,
  TaggedGoVersion,
} from "./packages-go";
import {
  PACKAGES_LOCKFILE,
  PackagesProposal,
  PackagesRequest,
  RunPackagesRequest,
} from "./packages-pr";

const file = (path: string) => ({ path, content: "x" });
const baseSha = "a".repeat(40);
const schema = JSON.parse(
  readFileSync(
    new URL("../../../../platform/procedures/build.schema.json", import.meta.url),
    "utf8",
  ),
);

describe("the Go modules a build needs (AI-1474)", () => {
  const good = [
    "golang.org/x/sync",
    "github.com/BurntSushi/toml",
    "gopkg.in/yaml.v3",
    "go.uber.org/zap",
  ];
  const bad = [
    "go",
    "toolchain",
    "fmt",
    "golang.org/x/sync@v0.1.0",
    "golang.org/x/...",
    "https://golang.org/x",
    "-u",
    "golang.org/../x",
    "golang.org//x",
    "Golang.org/x",
    "golang.org/x y",
    "",
  ];

  it("GivenModulePaths_WhenParsed_ThenOnlyAPublicModulesPathIsAccepted", () => {
    for (const p of good) expect(GoModulePath.safeParse(p).success, p).toBe(true);
    for (const p of bad) expect(GoModulePath.safeParse(p).success, p).toBe(false);
  });

  it("GivenTheAgentSchemaFile_WhenCompared_ThenItAcceptsTheSameNamesAndNumberOfModules", () => {
    const field = schema.properties.neededGoModules;
    expect(field.maxItems).toBe(GO_MODULE_LIMITS.maxModules);
    expect([...field.items.required].sort()).toEqual(Object.keys(GoModuleNeed.shape).sort());
    const { module, dir } = field.items.properties;
    expect(module.maxLength).toBe(GO_MODULE_LIMITS.path);
    for (const p of good) expect(p).toMatch(new RegExp(module.pattern));
    for (const p of bad) expect(p).not.toMatch(new RegExp(module.pattern));
    for (const d of [".", "svc/api"]) expect(d).toMatch(new RegExp(dir.pattern));
    for (const d of ["/x", "./x", "x/"]) expect(d).not.toMatch(new RegExp(dir.pattern));
  });

  it("GivenVersions_WhenParsed_ThenACommitWithoutATagIsRefused", () => {
    for (const v of ["v1.2.3", "v0.1.0-rc.1", "v2.0.0+incompatible"])
      expect(TaggedGoVersion.safeParse(v).success, v).toBe(true);
    for (const v of [
      "v0.0.0-20230101000000-abcdefabcdef",
      "v1.2.4-0.20230101000000-abcdefabcdef",
      "v1.2.3-rc.1.0.20230101000000-abcdefabcdef",
      "latest",
      "1.2.3",
    ])
      expect(TaggedGoVersion.safeParse(v).success, v).toBe(false);
  });

  it("GivenFiles_WhenParsed_ThenOnlyWholePairsOfGoModAndGoSumAreAccepted", () => {
    const ok = [file("go.mod"), file("go.sum"), file("svc/go.mod"), file("svc/go.sum")];
    expect(GoModuleFiles.safeParse(ok).success).toBe(true);
    for (const files of [
      [file("go.mod")],
      [file("go.mod"), file("svc/go.sum")],
      [file("go.mod"), file("go.sum"), file("go.sum")],
      [file("go.mod"), file("go.sum"), file("main.go")],
      [file("../go.mod"), file("../go.sum")],
      [file("xgo.mod"), file("xgo.sum")],
    ])
      expect(GoModuleFiles.safeParse(files).success, JSON.stringify(files)).toBe(false);
  });

  it("GivenARequestOrProposal_WhenParsed_ThenNpmAndGoFilesNeverGoTogether", () => {
    const goFiles = [file("go.mod"), file("go.sum")];
    const npm = [file("package.json"), file(PACKAGES_LOCKFILE)];
    const goModules = [{ module: "golang.org/x/sync", dir: "." }];
    const accepts = (r: object) => RunPackagesRequest.safeParse({ baseSha, ...r }).success;
    expect(accepts({ goModules, goFiles })).toBe(true);
    expect(accepts({ files: npm })).toBe(true);
    expect(accepts({ goModules: [], goFiles })).toBe(false);
    expect(accepts({ goModules, goFiles, files: npm })).toBe(false);
    const proposal = { branch: "packages/x", baseSha, message: "x", title: "x", body: "" };
    const proposes = (files: object[]) =>
      PackagesProposal.safeParse({ ...proposal, files }).success;
    expect(proposes(goFiles)).toBe(true);
    expect(proposes(npm)).toBe(true);
    expect(proposes([...goFiles, ...npm])).toBe(false);
  });

  it("GivenATaskStoredBeforeGoModules_WhenParsed_ThenItStillReads", () => {
    const pullRequest = { number: 1, url: "https://x.test/1", ticket: "AI-9", packages: [] };
    const at = "2026-12-30T12:00:00.000Z";
    expect(PackagesRequest.parse({ at, pullRequest }).pullRequest?.goModules).toEqual([]);
    expect(
      AddedGoModule.safeParse({ module: "golang.org/x/sync", dir: ".", version: "v0.1.0" }).success,
    ).toBe(true);
  });
});
