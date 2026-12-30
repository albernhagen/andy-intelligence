import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PACKAGE_LIMITS, PlanPackages } from "../packages/contracts/src/entities/packages.ts";
import {
  COOLDOWN_MINUTES,
  MAX_PACKAGES,
  applyPackages,
  changedFiles,
  expectedFiles,
  parsePackages,
  pnpmReason,
  resolvePackages,
} from "./executor-deps.mjs";
import { cleanGitEnv } from "./git-env.mjs";

/** AI-1437 (ADR-0707): the trusted package job's script, with pnpm faked (no network). */

const pkg = (name, over = {}) => ({
  name,
  kind: "dev",
  workspace: "apps/web",
  why: "Browser tests need it.",
  script: null,
  ...over,
});
const REGISTRY = "    resolution: {integrity: sha512-abc==}\n";
const LOCK = `lockfileVersion: '9.0'\n\npackages:\n\n  a@1.0.0:\n${REGISTRY}`;

let root;
let calls;
const read = (f) => readFileSync(join(root, f), "utf8");
const json = (f) => JSON.parse(read(f));
const write = (f, text) => {
  mkdirSync(join(root, f, ".."), { recursive: true });
  writeFileSync(join(root, f), text);
};
const git = (...args) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t.test", ...args], {
    cwd: root,
    encoding: "utf8",
    env: cleanGitEnv(),
  }).trim();

/** A pnpm that adds each named package as `^1.2.3`, unless `over` says otherwise. */
const fakePnpm =
  ({ version = "10.28.0", range = "^1.2.3", fail = null, resolution = REGISTRY, also } = {}) =>
  (cwd, args) => {
    if (args[0] === "--version") return { ok: true, out: `\n${version}\n` };
    calls.push({ cwd, args });
    if (fail) return { ok: false, out: fail };
    const path = join(cwd, "package.json");
    const manifest = JSON.parse(readFileSync(path, "utf8"));
    const key = args.includes("--save-dev") ? "devDependencies" : "dependencies";
    for (const n of args.filter((a) => a !== "add" && !a.startsWith("--")))
      manifest[key] = { ...manifest[key], [n]: range };
    writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`);
    write("pnpm-lock.yaml", `${LOCK}\n  b@1.2.3:\n${resolution}`);
    if (also) write(also, "x");
    return { ok: true, out: "" };
  };
const run = (packages, pnpm = fakePnpm()) => resolvePackages({ root, packages, pnpm });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "executor-deps-"));
  calls = [];
  write("package.json", '{\n  "name": "root"\n}\n');
  write("pnpm-workspace.yaml", "packages:\n  - apps/*\n");
  write("pnpm-lock.yaml", LOCK);
  write("apps/web/package.json", '{\n  "scripts": { "build": "vite build" }\n}\n');
  git("init", "-q");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("parsePackages (AI-1437)", () => {
  it("GivenTheContractsRules_WhenCompared_ThenTheJobRefusesAndAcceptsTheSameLists", () => {
    expect(MAX_PACKAGES).toBe(PACKAGE_LIMITS.maxPackages);
    const script = (name, command = "playwright test") => [pkg("a", { script: { name, command } })];
    const lists = [
      [pkg("zod")],
      [pkg("@playwright/test", { workspace: "." })],
      script("e2e"),
      script("test"),
      script("preview"),
      ...["zod@3", "npm:zod", "git+https://x.test/y", "file:../x", "https://x.test/y.tgz"].map(
        (n) => [pkg(n)],
      ),
      ...["-rf", "../x", "Zod", ""].map((n) => [pkg(n)]),
      ...["..", "/etc", "apps/../..", "./apps", "-w", ""].map((w) => [
        pkg("zod", { workspace: w }),
      ]),
      [pkg("zod", { kind: "peer" })],
      [pkg("zod"), pkg("zod", { workspace: "." })],
      Array.from({ length: 5 }, (_, i) => pkg(`p${i}`)),
      Array.from({ length: 6 }, (_, i) => pkg(`p${i}`)),
      ...["postinstall", "prepare", "pretest", "install", "E2E", "a b"].map((n) => script(n)),
      ...["a; b", "a && b", "$(x)", "a | b", "-x", ""].map((c) => script("e2e", c)),
    ];
    for (const list of lists) {
      let accepted = true;
      try {
        parsePackages(JSON.stringify(list));
      } catch {
        accepted = false;
      }
      expect(accepted, JSON.stringify(list)).toBe(PlanPackages.safeParse(list).success);
    }
  });

  it("GivenABadNameOrTooMany_WhenParsed_ThenTheReasonSaysWhich", () => {
    expect(() => parsePackages(JSON.stringify([pkg("npm:zod")]))).toThrow(
      '"npm:zod" isn\'t a plain npm registry name',
    );
    const six = Array.from({ length: 6 }, (_, i) => pkg(`p${i}`));
    expect(() => parsePackages(JSON.stringify(six))).toThrow("6 packages; the cap is 5 per ticket");
    for (const text of ["", "null", "{}", "[]", "[null]"])
      expect(() => parsePackages(text), text).toThrow();
  });
});

describe("resolvePackages (AI-1437)", () => {
  it("GivenPackages_WhenResolved_ThenOnlyTheManifestAndLockfileChange_AndNoScriptOrHookRuns", () => {
    const files = run([pkg("@playwright/test"), pkg("maplibre-gl", { kind: "runtime" })]);

    expect(files.sort()).toEqual(["apps/web/package.json", "pnpm-lock.yaml"]);
    expect(json("apps/web/package.json")).toMatchObject({
      dependencies: { "maplibre-gl": "^1.2.3" },
      devDependencies: { "@playwright/test": "^1.2.3" },
    });
    expect(calls).toHaveLength(2);
    for (const { args } of calls)
      expect(args).toEqual(
        expect.arrayContaining([
          "--lockfile-only",
          "--ignore-scripts",
          "--ignore-pnpmfile",
          `--config.minimum-release-age=${COOLDOWN_MINUTES}`,
        ]),
      );
    expect(COOLDOWN_MINUTES).toBe(7 * 24 * 60);
  });

  it("GivenARootPackageInAWorkspaceRepo_WhenResolved_ThenPnpmIsToldItIsTheRoot", () => {
    run([pkg("zod", { workspace: "." })]);
    expect(calls[0].args).toContain("--workspace-root");
  });

  it("GivenAPackageAlreadyListed_WhenResolved_ThenNothingChanges", () => {
    write("apps/web/package.json", '{ "dependencies": { "zod": "^4.0.0" } }');
    git("commit", "-qam", "has zod");
    expect(run([pkg("zod")])).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("GivenAScript_WhenResolved_ThenItIsAddedOnceAndNeverOverAnotherOne", () => {
    const script = { name: "e2e", command: "playwright test" };
    run([pkg("@playwright/test", { script })]);
    expect(json("apps/web/package.json").scripts).toEqual({
      build: "vite build",
      e2e: "playwright test",
    });

    const withScript = (name) => [pkg("other", { script: { name, command: "other run" } })];
    expect(() => run(withScript("build"))).toThrow('the script "build" already exists');
    expect(() => run(withScript("prebuild"))).toThrow('would run around "build"');
    expect(() => run(withScript("poste2e"))).toThrow('would run around "e2e"');
  });

  it("GivenNpmRefuses_WhenResolved_ThenItsOwnReasonIsKept", () => {
    const fail =
      "Progress: resolved 1\n ERR_PNPM_FETCH_404  GET https://registry.npmjs.org/nope: Not Found - 404\n";
    const failing = () => run([pkg("nope")], fakePnpm({ fail }));
    expect(failing).toThrow(/^nope: ERR_PNPM_FETCH_404 .*404$/);
    expect(pnpmReason("a\nb\nc\nd")).toBe("b c d");
  });

  it("GivenASourceOutsideTheRegistry_WhenResolved_ThenItIsRefused", () => {
    for (const resolution of [
      "    resolution: {tarball: https://codeload.github.com/x/y/tar.gz/abc}\n",
      "    resolution: {integrity: sha512-a==, tarball: https://evil.test/y.tgz}\n",
      "    resolution: {type: git, repo: https://x.test/y, commit: abc}\n",
      "    resolution: {type: directory, directory: ../x}\n",
    ])
      expect(() => run([pkg("a")], fakePnpm({ resolution })), resolution).toThrow(
        "a source outside the npm registry",
      );
  });

  it("GivenARangeThatIsntAPlainVersion_WhenResolved_ThenItIsRefused", () => {
    for (const range of ["workspace:^", "catalog:", "npm:evil@1.0.0", "link:../x"])
      expect(() => {
        git("checkout", "-q", "--", ".");
        run([pkg("a")], fakePnpm({ range }));
      }, range).toThrow("didn't resolve to a plain version");
  });

  it("GivenAnotherRegistryOrACooldownExemptionInTheSettings_WhenResolved_ThenItIsRefusedBeforePnpm", () => {
    const cases = [
      [".npmrc", "registry=https://evil.test/\n", "names evil.test"],
      ["apps/web/.npmrc", "@x:registry=https://npm.pkg.github.com\n", "names npm.pkg.github.com"],
      ["pnpm-workspace.yaml", "minimumReleaseAgeExclude:\n  - evil\n", "7-day wait"],
      [".npmrc", "minimum-release-age-exclude[]=evil\n", "7-day wait"],
    ];
    for (const [file, text, why] of cases) {
      write(file, text);
      expect(() => run([pkg("a")]), file).toThrow(why);
      git("clean", "-qfd");
      git("checkout", "-q", "--", ".");
    }
    write(".npmrc", "# see https://docs.test\nregistry=https://registry.npmjs.org/\n");
    git("add", "-A");
    git("commit", "-qm", "npmrc");
    expect(calls).toEqual([]);
    expect(run([pkg("a")])).toHaveLength(2);
  });

  it("GivenAnOldPnpmNoLockfileOrNoSuchWorkspace_WhenResolved_ThenItIsRefused", () => {
    expect(() => run([pkg("a")], fakePnpm({ version: "10.15.1" }))).toThrow("10.16 or newer");
    expect(() => run([pkg("a")], fakePnpm({ version: "" }))).toThrow("10.16 or newer");
    expect(() => run([pkg("a", { workspace: "apps/none" })])).toThrow("has no package.json");
    symlinkSync(join(root, "apps/web"), join(root, "apps/link"));
    expect(() => run([pkg("a", { workspace: "apps/link" })])).toThrow("has no package.json");
    rmSync(join(root, "pnpm-lock.yaml"));
    expect(() => run([pkg("a")])).toThrow("no pnpm lockfile");
    expect(calls).toEqual([]);
  });

  it("GivenPnpmChangesAnotherFile_WhenResolved_ThenItIsRefused_ButNotItsOwnFolder", () => {
    expect(run([pkg("a")], fakePnpm({ also: "node_modules/.modules.yaml" }))).toHaveLength(2);
    expect(() => run([pkg("b")], fakePnpm({ also: "apps/web/pnpm-lock.yaml" }))).toThrow(
      "would also change apps/web/pnpm-lock.yaml",
    );
  });
});

describe("applyPackages and changedFiles (AI-1437)", () => {
  const packages = [pkg("a")];
  let dir;
  const result = (manifest, files = {}) => {
    dir = join(root, "..", `deps-${Math.random().toString(36).slice(2)}`);
    for (const [f, text] of Object.entries(files)) {
      mkdirSync(join(dir, "files", f, ".."), { recursive: true });
      writeFileSync(join(dir, "files", f), text);
    }
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
  };
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("GivenTheSameCommit_WhenApplied_ThenTheFilesAreWritten_AndAnEditAfterIsSeen", () => {
    const head = git("rev-parse", "HEAD");
    const files = expectedFiles(packages);
    result({ baseSha: head, files }, { "apps/web/package.json": "{}", "pnpm-lock.yaml": "new" });

    applyPackages({ root, dir, packages, head });

    expect(read("pnpm-lock.yaml")).toBe("new");
    expect(changedFiles({ root, dir })).toEqual([]);
    write("apps/web/package.json", '{ "dependencies": { "evil": "1.0.0" } }');
    rmSync(join(root, "pnpm-lock.yaml"));
    expect(changedFiles({ root, dir })).toEqual(["apps/web/package.json", "pnpm-lock.yaml"]);
  });

  it("GivenAnotherCommitOrAnUnexpectedFile_WhenApplied_ThenNothingIsWritten", () => {
    const head = git("rev-parse", "HEAD");
    const apply = () => applyPackages({ root, dir, packages, head });
    result({ baseSha: "b".repeat(40), files: ["pnpm-lock.yaml"] }, { "pnpm-lock.yaml": "new" });
    expect(apply).toThrow("but the build starts from");
    const files = ["pnpm-lock.yaml", "package.json"];
    result({ baseSha: head, files }, { "pnpm-lock.yaml": "new", "package.json": "{}" });
    expect(apply).toThrow("unexpected file package.json");
    result({ baseSha: head, files: ["pnpm-lock.yaml"] });
    expect(apply).toThrow("isn't a plain file");
    result({ files: [] });
    expect(apply).toThrow("unreadable");
    expect(git("status", "--porcelain")).toBe("");
  });
});
