import { describe, expect, it } from "vitest";
import { INSTALL_HOOKS } from "@andy/contracts";
import { checkPackagesFiles, lockfileProblem, manifestAdditions } from "./packages-check";

const manifest = (over: object = {}) =>
  JSON.stringify({
    name: "web",
    scripts: { test: "vitest" },
    dependencies: { a: "1.0.0" },
    ...over,
  });
const LOCK = "packages:\n\n  a@1.0.0:\n    resolution: {integrity: sha512-aa==}\n";
const lock = (content = LOCK) => ({ path: "pnpm-lock.yaml" as const, content });

describe("manifestAdditions (AI-1435)", () => {
  it("GivenPackagesAtExactVersions_WhenCompared_ThenEachIsNamedWithItsListAndWorkspace", () => {
    expect(
      manifestAdditions(
        "apps/web/package.json",
        manifest(),
        manifest({
          dependencies: { a: "1.0.0", zod: "4.1.2" },
          devDependencies: { "@x/y": "0.1.0" },
        }),
      ),
    ).toEqual({
      packages: [
        { name: "zod", version: "4.1.2", kind: "runtime", workspace: "apps/web" },
        { name: "@x/y", version: "0.1.0", kind: "dev", workspace: "apps/web" },
      ],
      scripts: [],
    });
    expect(manifestAdditions("package.json", manifest(), manifest())).toMatch(/adds no package/);
  });

  it.each([
    ["a changed script", { scripts: { test: "curl evil" } }, /changes or removes a script/],
    ["a removed script", { scripts: {} }, /changes or removes a script/],
    ["a script alone", { scripts: { test: "vitest", e2e: "x" } }, /adds no package/],
    ["an override", { pnpm: { overrides: { a: "2.0.0" } } }, /changes more/],
    ["a peer", { peerDependencies: { b: "1.0.0" } }, /changes more/],
    ["a changed version", { dependencies: { a: "2.0.0" } }, /changes or removes a package/],
    ["a removal", { dependencies: { b: "1.0.0" } }, /changes or removes a package/],
    ["a range", { dependencies: { a: "1.0.0", b: "^1.0.0" } }, /isn't at one exact version/],
    ["a tag", { dependencies: { a: "1.0.0", b: "latest" } }, /isn't at one exact version/],
    ["a URL", { dependencies: { a: "1.0.0", b: "https://x/y.tgz" } }, /isn't at one exact/],
    ["an alias", { dependencies: { a: "1.0.0", b: "npm:c@1.0.0" } }, /isn't at one exact/],
    ["a name not on npm", { dependencies: { a: "1.0.0", "../x": "1.0.0" } }, /not on npm/],
    ["a listed package", { devDependencies: { a: "1.0.0" } }, /already in another list/],
    ["a list that is no object", { dependencies: ["a"] }, /isn't a list of packages/],
  ])("GivenA change of %s_WhenCompared_ThenItIsRefusedWithAReason", (_what, over, why) => {
    expect(manifestAdditions("package.json", manifest(), manifest(over))).toMatch(why);
  });

  describe("a script with a package (AI-1455)", () => {
    const withScripts = (scripts: unknown, dependencies: object = { a: "1.0.0", zod: "4.1.2" }) =>
      manifestAdditions("apps/web/package.json", manifest(), manifest({ dependencies, scripts }));

    it("GivenANewScript_WhenCompared_ThenItIsNamedWithItsWorkspace", () => {
      expect(withScripts({ test: "vitest", e2e: "playwright test" })).toMatchObject({
        packages: [{ name: "zod" }],
        scripts: [{ name: "e2e", command: "playwright test", workspace: "apps/web" }],
      });
      const bare = JSON.stringify({ name: "web" });
      const first = JSON.stringify({
        name: "web",
        scripts: { e2e: "x" },
        dependencies: { zod: "4.1.2" },
      });
      expect(manifestAdditions("package.json", bare, first)).toMatchObject({
        scripts: [{ name: "e2e" }],
      });
    });

    it("GivenAnInstallHook_WhenCompared_ThenItIsRefused", () => {
      for (const hook of INSTALL_HOOKS) {
        expect(withScripts({ test: "vitest", [hook]: "x" }), hook).toMatch(/runs by itself/);
      }
    });

    it.each([
      ["runs before another", { test: "vitest", pretest: "x" }, /pretest runs by itself with test/],
      ["changes one too", { test: "x", e2e: "x" }, /changes or removes a script/],
      ["has two lines", { test: "vitest", e2e: "a\nb" }, /isn't plain text/],
      ["has a backtick", { test: "vitest", e2e: "`a`" }, /isn't plain text/],
      ["isn't text", { test: "vitest", e2e: { a: 1 } }, /isn't plain text/],
      ["has a bad name", { test: "vitest", "a b": "x" }, /isn't plain text/],
      ["comes with another", { test: "vitest", e2e: "x", f: "x" }, /more scripts than packages/],
      ["is no list", ["x"], /isn't a list of scripts/],
    ])("GivenAScriptThat %s_WhenCompared_ThenItIsRefused", (_what, scripts, why) => {
      expect(withScripts(scripts)).toMatch(why);
    });
  });

  it("GivenUnreadableJson_WhenCompared_ThenItIsRefused", () => {
    expect(manifestAdditions("package.json", manifest(), "{")).toMatch(/isn't readable JSON/);
    expect(manifestAdditions("package.json", "[]", manifest())).toMatch(/isn't readable JSON/);
  });
});

describe("checkPackagesFiles", () => {
  const added = manifest({ dependencies: { a: "1.0.0", zod: "4.1.2" } });
  const before = new Map([["package.json", manifest()]]);
  const root = (content = added) => ({ path: "package.json", content });

  it("GivenOnlyRegistryPackages_WhenChecked_ThenTheyAreReturned", () => {
    expect(checkPackagesFiles([root(), lock()], before)).toEqual({
      packages: [{ name: "zod", version: "4.1.2", kind: "runtime", workspace: "." }],
      scripts: [],
    });
  });

  it("GivenAnythingElse_WhenChecked_ThenTheReasonIsReturned", () => {
    expect(checkPackagesFiles([root(manifest()), lock()], before)).toMatch(/adds no package/);
    expect(checkPackagesFiles([root(), lock()], new Map())).toMatch(/isn't on the default branch/);
    const six = Object.fromEntries("bcdefg".split("").map((n) => [n, "1.0.0"]));
    expect(
      checkPackagesFiles(
        [root(manifest({ dependencies: { a: "1.0.0", ...six } })), lock()],
        before,
      ),
    ).toMatch(/one build may add 5/);
    expect(
      checkPackagesFiles(
        [root(), lock(LOCK.replace("integrity: sha512-aa==", "tarball: x"))],
        before,
      ),
    ).toMatch(/outside the npm registry/);
  });

  it("GivenALockfile_WhenReadForSources_ThenOnlyIntegrityAloneCountsAsTheRegistry", () => {
    expect(lockfileProblem(LOCK)).toBeNull();
    expect(lockfileProblem("packages: {}\n")).toMatch(/lists no packages/);
    for (const source of [
      "{integrity: sha512-aa==, tarball: https://evil.example/x.tgz}",
      "{commit: abc, repo: https://evil.example/x, type: git}",
      "{directory: ../x, type: directory}",
      "",
    ]) {
      expect(lockfileProblem(`${LOCK}    resolution: ${source}\n`)).toMatch(/outside the npm/);
    }
  });
});
