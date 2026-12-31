import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { INSTALL_HOOKS as CONTRACT_HOOKS } from "../packages/contracts/src/entities/packages.ts";
import {
  INSTALL_HOOKS,
  add,
  addCommands,
  checkPnpmVersion,
  lockedVersions,
  neededPackages,
  parsePackages,
  runPnpm,
} from "./executor-packages.mjs";
import { ROOT, WORKFLOW, stepBlock, stepScript } from "./executor-workflow-testlib.mjs";

/** AI-1435 (ADR-0706): the packages a stopped build named, resolved without running their code. */

for (const key of Object.keys(process.env)) if (key.startsWith("GIT_")) delete process.env[key];

const LOCK = `lockfileVersion: '9.0'

packages:

  '@a/b@1.0.0':
    resolution: {integrity: sha512-aa==}

  c@2.0.0:
    resolution: {integrity: sha512-bb==}

  c@2.1.0:
    resolution: {integrity: sha512-cc==}

snapshots:

  d@3.0.0: {}
`;
const zod = { name: "zod", kind: "runtime", workspace: "." };
const json = JSON.stringify;

function repo(files = {}) {
  const dir = mkdtempSync(join(tmpdir(), "packages-"));
  const all = {
    "package.json": json({ name: "root", dependencies: { c: "2.0.0" } }),
    "apps/web/package.json": json({ name: "web" }),
    "pnpm-workspace.yaml": "packages:\n  - apps/*\n",
    "pnpm-lock.yaml": LOCK,
    ...files,
  };
  for (const [path, content] of Object.entries(all)) {
    if (content === null) continue;
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  const git = (...a) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@e", ...a], {
      cwd: dir,
      encoding: "utf8",
    });
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "x");
  return { dir, head: git("rev-parse", "HEAD").trim() };
}

/** Stands in for `pnpm add`: writes the packages at `version` and touches the lockfile. */
const fakePnpm =
  ({ version = "4.1.2", extra, source = "{integrity: sha512-dd==}" } = {}) =>
  (args, { cwd }) => {
    const path = join(cwd, args[1], "package.json");
    const manifest = JSON.parse(readFileSync(path, "utf8"));
    const list = args.includes("--save-dev") ? "devDependencies" : "dependencies";
    manifest[list] = { ...manifest[list] };
    for (const name of args.slice(args.indexOf("--") + 1)) manifest[list][name] = version;
    writeFileSync(path, json(manifest));
    writeFileSync(
      join(cwd, "pnpm-lock.yaml"),
      LOCK.replace("packages:\n", `packages:\n\n  zod@${version}:\n    resolution: ${source}\n`),
    );
    if (extra) writeFileSync(join(cwd, extra), "x");
  };
const run = (dir, packages, opts = {}) =>
  add({
    packagesJson: json(packages),
    workspace: dir,
    pnpmVersion: "10.28.0",
    run: fakePnpm(opts),
  });

describe("the packages a build stopped for", () => {
  const report = (output, status = "succeeded") => json({ status, output });

  it("GivenAStoppedBuild_WhenRead_ThenEachNameGetsItsPlansKindAndWorkspace", () => {
    const packages = [{ name: "zod", kind: "runtime", workspace: ".", why: "w" }];
    expect(neededPackages(report({ neededPackages: ["zod"], plan: { packages } }))).toEqual([zod]);
    // Not in the plan: kept, so `add` refuses it with a reason.
    const [bare] = neededPackages(report({ neededPackages: ["zod"], plan: {} }));
    expect(() => parsePackages(json([bare]))).toThrow(/didn't say whether zod/);
  });

  it("GivenAnyOtherReport_WhenRead_ThenThereAreNone", () => {
    for (const r of [undefined, "", "{", report({}), report({ neededPackages: ["zod"] }, "failed")])
      expect(neededPackages(r)).toEqual([]);
  });

  it.each([
    ["a flag", { ...zod, name: "--config.registry=x" }, /isn't an npm package name/],
    ["a URL", { ...zod, name: "https://evil.example/x.tgz" }, /isn't an npm package name/],
    ["a version", { ...zod, name: "zod@1" }, /isn't an npm package name/],
    ["a path out", { ...zod, workspace: "../x" }, /which workspace/],
    ["a workspace flag", { ...zod, workspace: "-w" }, /which workspace/],
    ["no kind", { ...zod, kind: "peer" }, /runtime or dev/],
  ])("GivenA name that is %s_WhenParsed_ThenItIsRefused", (_what, p, why) => {
    expect(() => parsePackages(json([p]))).toThrow(why);
  });

  it("GivenTooManyOrRepeatedPackages_WhenParsed_ThenTheyAreRefused", () => {
    const six = "abcdef".split("").map((name) => ({ ...zod, name }));
    expect(() => parsePackages(json(six))).toThrow(/the cap is 5/);
    expect(() => parsePackages(json([zod, zod]))).toThrow(/named twice/);
  });
});

describe("adding them", () => {
  it("GivenPackages_WhenTheCommandIsBuilt_ThenNoScriptOrHookRunsAndTheWaitApplies", () => {
    const [root, web] = addCommands(
      [zod, { name: "vite", kind: "dev", workspace: "apps/web" }],
      true,
      ["c@2.0.0"],
    );
    for (const flag of [
      "--lockfile-only",
      "--ignore-scripts",
      "--ignore-pnpmfile",
      "--save-exact",
      "--config.minimum-release-age=10080",
      "--workspace-root",
    ])
      expect(root).toContain(flag);
    expect(root.slice(-2)).toEqual(["--", "zod"]);
    // pnpm ignores a list setting given once.
    expect(root.filter((a) => a === "--config.minimum-release-age-exclude=c@2.0.0")).toHaveLength(
      2,
    );
    expect(web.slice(0, 4)).toEqual(["--dir", "apps/web", "add", "--save-dev"]);
  });

  it("GivenALockfile_WhenItsVersionsAreRead_ThenOnlyExactLockedVersionsSkipTheWait", () => {
    expect(lockedVersions(LOCK)).toEqual(["@a/b@1.0.0", "c@2.0.0 || 2.1.0"]);
    expect(lockedVersions("")).toEqual([]);
  });

  it("GivenARepo_WhenAdded_ThenOnlyTheManifestAndLockfileComeBackOnTheirCommit", () => {
    const { dir, head } = repo();
    const result = run(dir, [{ ...zod, workspace: "apps/web" }]);
    expect(result.baseSha).toBe(head);
    expect(result.files.map((f) => f.path)).toEqual(["apps/web/package.json", "pnpm-lock.yaml"]);
    expect(JSON.parse(result.files[0].content).dependencies).toEqual({ zod: "4.1.2" });
  });

  it.each([
    ["pnpm touches another file", {}, { extra: ".npmrc" }, /changed files it may not: \.npmrc/],
    ["a range is written", {}, { version: "^4.1.2" }, /no exact version/],
    [
      "the lockfile gets another source",
      {},
      { source: "{tarball: https://evil.example/x.tgz}" },
      /outside the npm registry/,
    ],
    ["the repo has no pnpm lockfile", { "pnpm-lock.yaml": null }, {}, /only pnpm projects/],
    [
      "the repo exempts packages from the wait",
      { ".npmrc": "minimum-release-age-exclude[]=*\n" },
      {},
      /exempts packages from the 7-day wait/,
    ],
    [
      "the default branch already has it",
      { "package.json": json({ devDependencies: { zod: "4.0.0" } }) },
      {},
      /already has zod; start the build again/,
    ],
  ])("Given%s_WhenAdded_ThenItFailsWithTheReason", (_what, files, opts, why) => {
    expect(() => run(repo(files).dir, [zod], opts)).toThrow(why);
  });

  it("GivenAWorkspaceNotOnTheDefaultBranchOrBehindASymlink_WhenAdded_ThenItIsRefused", () => {
    const { dir } = repo();
    expect(() => run(dir, [{ ...zod, workspace: "apps/new" }])).toThrow(/isn't on the default/);
    symlinkSync(tmpdir(), join(dir, "out"));
    expect(() => run(dir, [{ ...zod, workspace: "out" }])).toThrow(/outside the repo or behind/);
  });

  it("GivenAPnpmWithoutTheWait_WhenChecked_ThenItIsRefused", () => {
    expect(() => checkPnpmVersion("10.18.3\n")).toThrow(/can't enforce the 7-day wait/);
    expect(() => checkPnpmVersion("next")).toThrow(/can't read/);
    for (const v of ["10.19.0", "10.28.0", "11.0.0"]) expect(checkPnpmVersion(v)).toBeUndefined();
  });

  it("GivenPnpmFails_WhenRun_ThenItsOwnReasonIsThrown", () => {
    const spawn = () => ({ status: 1, stdout: " ERR_PNPM_FETCH_404  no such package\nbye\n" });
    expect(() => runPnpm(["add", "--", "zod"], {}, spawn)).toThrow(
      /couldn't add zod: ERR_PNPM_FETCH_404/,
    );
  });
});

describe("a script named with a package (AI-1455)", () => {
  const e2e = { name: "e2e", command: "zod test" };
  const web = { name: "zod", kind: "dev", workspace: "apps/web", script: e2e };

  it("GivenAPlanWithAScript_WhenRead_ThenItGoesWithItsPackage", () => {
    const read = (script) =>
      neededPackages(
        json({
          status: "succeeded",
          output: { neededPackages: ["zod"], plan: { packages: [{ ...web, why: "w", script }] } },
        }),
      )[0];
    expect(read(e2e)).toEqual(web);
    expect(read(null)).not.toHaveProperty("script");
    // Too long: still too long once cut, so `add` refuses it.
    expect(() => parsePackages(json([read({ ...e2e, command: "x".repeat(400) })]))).toThrow(
      /at most 300 characters/,
    );
  });

  it("GivenAScript_WhenAdded_ThenOnlyItsWorkspaceGetsItAndNothingRunsIt", () => {
    const before = { name: "web", scripts: { test: "vitest" } };
    const text = (manifest) => `${JSON.stringify(manifest, null, 4)}\n`;
    const { dir } = repo({ "apps/web/package.json": text(before) });
    // As pnpm does: keeps the file's indentation and last newline. The script isn't there yet.
    const pnpm = (args, opts) => {
      fakePnpm()(args, opts);
      const path = join(dir, "apps/web/package.json");
      const manifest = JSON.parse(readFileSync(path, "utf8"));
      expect(manifest.scripts).toEqual(before.scripts);
      writeFileSync(path, text(manifest));
    };
    const result = add({
      packagesJson: json([{ ...web, script: { name: "e2e", command: "touch ran" } }]),
      workspace: dir,
      pnpmVersion: "10.28.0",
      run: pnpm,
    });
    expect(result.files.map((f) => f.path)).toEqual(["apps/web/package.json", "pnpm-lock.yaml"]);
    expect(result.files[0].content).toBe(
      text({
        name: "web",
        scripts: { test: "vitest", e2e: "touch ran" },
        devDependencies: { zod: "4.1.2" },
      }),
    );
    for (const path of ["ran", "apps/web/ran"]) expect(existsSync(join(dir, path))).toBe(false);
  });

  it("GivenAWorkspaceWithoutScripts_WhenAdded_ThenTheListIsCreated", () => {
    const result = run(repo().dir, [web]);
    expect(JSON.parse(result.files[0].content).scripts).toEqual({ e2e: "zod test" });
  });

  const listed = { name: "c", kind: "runtime", workspace: ".", script: e2e };

  it("GivenAPackageAndScriptTheRepoHas_WhenAnotherIsAdded_ThenOnlyTheOtherIs", () => {
    const root = json({ dependencies: { c: "1.0.0" }, scripts: { e2e: "c test" } });
    const result = run(repo({ "package.json": root }).dir, [listed, web]);
    expect(result.files.map((f) => f.path)).toEqual(["apps/web/package.json", "pnpm-lock.yaml"]);
  });

  it.each([
    ["alone", [listed]],
    ["with a new package", [listed, web]],
  ])("GivenAPackageTheRepoHasWithoutItsScript %s_WhenAdded_ThenItIsRefused", (_what, named) => {
    expect(() => run(repo().dir, named)).toThrow(
      /already has c but no script "e2e", .* add the script to package\.json by hand/,
    );
  });

  it.each([
    ["is taken", { test: "vitest" }, "test", /already has a script "test"/],
    ["is taken by an empty script", { e2e: "" }, "e2e", /already has a script "e2e"/],
    ["runs before another", { test: "vitest" }, "pretest", /would run by itself with "test"/],
    ["runs after another", { test: "vitest" }, "posttest", /would run by itself with "test"/],
  ])("GivenAScriptNameThat %s_WhenAdded_ThenItIsRefusedBeforePnpm", (_what, scripts, name, why) => {
    const { dir } = repo({ "apps/web/package.json": json({ name: "web", scripts }) });
    const pnpm = () => {
      throw new Error("pnpm ran");
    };
    const packagesJson = json([{ ...web, script: { name, command: "x" } }]);
    expect(() => add({ packagesJson, workspace: dir, pnpmVersion: "10.28.0", run: pnpm })).toThrow(
      why,
    );
  });

  it("GivenPreviewWithNoViewScript_WhenAdded_ThenItIsAnOrdinaryName", () => {
    const result = run(repo().dir, [{ ...web, script: { name: "preview", command: "x" } }]);
    expect(JSON.parse(result.files[0].content).scripts).toEqual({ preview: "x" });
  });

  it("GivenAnInstallHook_WhenParsed_ThenItIsRefusedWithTheReason", () => {
    expect(INSTALL_HOOKS).toEqual(CONTRACT_HOOKS);
    for (const name of INSTALL_HOOKS) {
      const named = [{ ...web, script: { name, command: "x" } }];
      expect(() => parsePackages(json(named)), name).toThrow(/an install hook/);
    }
  });

  it.each([
    ["a name with a space", { name: "a b", command: "x" }, /isn't a package.json script name/],
    ["a prototype name", { name: "__proto__", command: "x" }, /isn't a package.json script name/],
    ["no name", { command: "x" }, /isn't a package.json script name/],
    ["text for a script", "e2e", /isn't a package.json script name/],
    ["an empty command", { name: "e2e", command: "" }, /one line of plain text/],
    ["two lines", { name: "e2e", command: "a\nb" }, /one line of plain text/],
    ["a backtick", { name: "e2e", command: "a `b`" }, /one line of plain text/],
    ["a hidden character", { name: "e2e", command: "a‮b" }, /one line of plain text/],
  ])("GivenA script with %s_WhenParsed_ThenItIsRefused", (_what, script, why) => {
    expect(() => parsePackages(json([{ ...web, script }]))).toThrow(why);
  });

  it("GivenOneScriptOnTwoPackages_WhenParsed_ThenOnlyTheSameWorkspaceIsRefused", () => {
    const other = { ...web, name: "vite" };
    expect(() => parsePackages(json([web, other]))).toThrow(/named with two packages/);
    expect(parsePackages(json([web, { ...other, workspace: "." }]))).toHaveLength(2);
  });
});

describe("the executor workflow's packages job", () => {
  const job = WORKFLOW.slice(
    WORKFLOW.indexOf("\n  packages:\n"),
    WORKFLOW.indexOf("\n  publish:\n"),
  );

  it("GivenTheJob_WhenRead_ThenItHoldsNoCredentialAndNeverChecksOutTheAgentsChange", () => {
    expect(job).not.toMatch(/secrets\.|id-token|environment:|contents: write|github\.token/);
    expect(job).toContain("contents: read # checkout");
    expect(job.match(/persist-credentials: false/g)).toHaveLength(2);
    expect(job).toContain("ref: ${{ github.event.repository.default_branch }}");
    expect(job).not.toContain("download-artifact");
    expect(job).not.toContain("pnpm install");
  });

  it("GivenABuildStoppedForPackages_WhenItFinishes_ThenItsPartialChangeIsNotPublished", () => {
    expect(WORKFLOW).toContain(
      "needs.agent.outputs.has_change == 'true' && (needs.agent.outputs.packages == '' || needs.agent.outputs.packages == '[]')",
    );
    expect(stepBlock("Read the packages the build needs").join("\n")).toContain(
      "needs.context.outputs.eval_sha == ''",
    );
  });

  it("GivenAReport_WhenItsPackagesAreRead_ThenEachOutputIsOneLineOfJson", () => {
    const dir = mkdtempSync(join(tmpdir(), "names-"));
    mkdirSync(join(dir, "platform"));
    symlinkSync(join(ROOT, "scripts"), join(dir, "platform/scripts"));
    const out = join(dir, "out");
    const read = (REPORT) => {
      writeFileSync(out, "");
      const r = spawnSync(
        "bash",
        ["-eo", "pipefail", "-c", stepScript("Read the packages the build needs")],
        { env: { ...process.env, RUNNER_TEMP: dir, GITHUB_OUTPUT: out, REPORT }, encoding: "utf8" },
      );
      expect(r.status, r.stderr).toBe(0);
      return readFileSync(out, "utf8");
    };
    const packages = [{ name: "a\npackages=[]", kind: "dev", workspace: "." }];
    const output = { neededPackages: ["a\npackages=[]"], plan: { packages } };
    expect(
      read(json({ status: "succeeded", output }))
        .trim()
        .split("\n"),
    ).toEqual([expect.stringMatching(/^packages=\[\{/), "go_modules=[]"]);
    expect(read("not json")).toBe("packages=[]\ngo_modules=[]\n");
  });

  /** Runs the send step with a fake curl that records the body and answers `codes` in turn. */
  const send = ({ codes, change, error = "" }) => {
    const dir = mkdtempSync(join(tmpdir(), "send-"));
    mkdirSync(join(dir, "bin"));
    if (change) {
      mkdirSync(join(dir, "packages"));
      writeFileSync(join(dir, "packages/packages.json"), change);
    }
    writeFileSync(join(dir, "codes"), `${codes.join("\n")}\n`);
    writeFileSync(
      join(dir, "bin/curl"),
      `#!/usr/bin/env bash
out=""; data=""
while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift ;; --data-binary) data="\${2#@}"; shift ;; https://*) url="$1" ;; esac; shift; done
if [ -z "$out" ]; then printf '{"value":"h.e30.s"}'; exit; fi
cp "$data" "$DIR/sent"; echo "$url" >> "$DIR/urls"; printf refused > "$out"
head -n1 "$DIR/codes" | tr -d '\\n'; sed -i 1d "$DIR/codes"
`,
    );
    writeFileSync(join(dir, "bin/sleep"), "#!/bin/sh\n");
    for (const f of ["curl", "sleep"]) chmodSync(join(dir, "bin", f), 0o755);
    const r = spawnSync(
      "bash",
      ["-eo", "pipefail", "-c", stepScript("Send the packages change to the control plane")],
      {
        env: {
          ...process.env,
          PATH: `${join(dir, "bin")}:${process.env.PATH}`,
          DIR: dir,
          RUNNER_TEMP: dir,
          RUN_ID: "run1",
          PACKAGES_ERROR: error,
          CONTROL_PLANE_URL: "https://cp.test",
          ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.test?x=1",
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: "t",
        },
        encoding: "utf8",
      },
    );
    expect(r.status, r.stderr).toBe(0);
    return {
      sent: readFileSync(join(dir, "sent"), "utf8"),
      urls: readFileSync(join(dir, "urls"), "utf8").trim().split("\n"),
      log: r.stdout,
    };
  };

  it("GivenAResolvedChange_WhenSent_ThenTheFileGoesAsItIsAndAServerErrorIsRetriedOnce", () => {
    const r = send({ codes: [503, 200], change: '{"baseSha":"x"}' });
    expect(r.sent).toBe('{"baseSha":"x"}');
    expect(r.urls).toEqual(Array(2).fill("https://cp.test/runs/run1/packages"));
  });

  it("GivenTheJobFailed_WhenSent_ThenItsReasonGoesAndARefusalNeverFailsTheReport", () => {
    const r = send({ codes: [404], error: "pnpm couldn't add zod: 404" });
    expect(JSON.parse(r.sent)).toEqual({ error: "pnpm couldn't add zod: 404" });
    expect(r.urls).toHaveLength(1);
    expect(r.log).toContain("::warning");
    expect(JSON.parse(send({ codes: [200] }).sent).error).toBe("the job that adds them failed");
  });
});
