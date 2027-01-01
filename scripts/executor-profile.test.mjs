import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_PROFILE,
  MAX_SCAN_ENTRIES,
  anchoredRules,
  buildProfile,
  checkoutEntries,
  gitEntries,
  trackedFiles,
  codeownersPatterns,
  denyDirs,
  denyFiles,
  makeDenyDirs,
  makeDenyFiles,
  toRulePaths,
} from "./executor-profile.mjs";
import { WEB_SEARCH_STEPS } from "./executor-web-search.mjs";

const profile = JSON.parse(readFileSync(DEFAULT_PROFILE, "utf8"));
const ROOT = "/work/proj";
// Claude Code leaves these writable while the credential scrub is on (AI-1490).
const OPENED_BY_SCRUB = ["/tmp", "/var", "/opt", "/run", "/mnt"];
const BUILD_ONLY_DENY = /(\/\.github|\/platform\/actions|(\*\*|proj)\/infra)\/\*\*\)$/;
const build = (step, codeowners = "") =>
  buildProfile({
    profile,
    step,
    codeowners,
    root: ROOT,
    verifyHost: "app.example.run.app",
    previewHost: "pr-3---app-preview-abc123-uc.a.run.app",
    webSearchCap: WEB_SEARCH_STEPS.has(step) ? 5 : 0,
  });

describe("buildProfile", () => {
  it("GivenTheSyncStep_WhenBuilt_ThenItGetsExactlyTheBuildsToolsAndSandbox", () => {
    // But the build-only denies (AI-1281, AI-1453, AI-1471).
    const { permissions, ...rest } = build("sync");
    const { permissions: buildPermissions, ...buildRest } = build("build");
    expect(rest).toEqual(buildRest);
    expect(permissions.allow).toEqual(buildPermissions.allow);
    expect(permissions.deny.filter((r) => !BUILD_ONLY_DENY.test(r))).toEqual(buildPermissions.deny);
    expect(build("sync").sandbox).toMatchObject({ enabled: true, failIfUnavailable: true });
  });

  it("GivenTheFixStep_WhenBuilt_ThenItGetsExactlyTheBuildsToolsAndSandbox", () => {
    // But the build-only denies (AI-1281, AI-1453, AI-1471).
    const { permissions, ...rest } = build("fix");
    const { permissions: buildPermissions, ...buildRest } = build("build");
    expect(rest).toEqual(buildRest);
    expect(permissions.allow).toEqual(buildPermissions.allow);
    expect(permissions.deny.filter((r) => !BUILD_ONLY_DENY.test(r))).toEqual(buildPermissions.deny);
    expect(build("fix").sandbox).toMatchObject({ enabled: true, failIfUnavailable: true });
  });

  it("GivenAKeptPathTheProfileAllows_WhenBuilt_ThenOnlyTheBuildStepMayEditIt", () => {
    // AI-873 (ADR-0413): a build publishes kept-path changes on a PR only Andy merges.
    const codeowners = "/AGENTS.md @andy\n/infra/ @andy\n";
    expect(build("build", codeowners).permissions.deny).not.toContain(
      "Edit(//work/proj/AGENTS.md)",
    );
    for (const step of ["sync", "fix", "verify"]) {
      expect(build(step, codeowners).permissions.deny).toContain("Edit(//work/proj/AGENTS.md)");
    }
  });

  it("GivenAKeptPathTheProfileDenies_WhenBuilt_ThenTheBuildStepStillCantEditIt", () => {
    const { deny } = build("build", "/platform/executor/ @andy\n/.github/ @andy\n").permissions;
    expect(deny).toContain("Edit(//**/platform/executor/**)");
    // AI-1281, AI-1471: a build may edit `.github/`; the kept line holds its PR for Andy.
    expect(deny.filter((r) => r.includes(".github"))).toEqual([]);
  });

  it("GivenAnyWriteStepButBuild_WhenBuilt_ThenGithubFilesAndSharedActionsAreDeniedEvenWithoutCodeowners", () => {
    for (const folder of [".github", "platform/actions"]) {
      for (const step of ["sync", "fix", "improve"]) {
        const { deny } = build(step).permissions;
        expect(deny).toContain(`Edit(//**/${folder}/**)`);
        expect(deny).toContain(`Edit(//work/proj/${folder}/**)`);
      }
      expect(build("build").permissions.deny.filter((r) => r.includes(folder))).toEqual([]);
    }
  });

  it("GivenAnyWriteStep_WhenBuilt_ThenOnlyABuildMayEditInfraWhateverCodeownersSays", () => {
    // AI-1453 (ADR-0718): a build's PR waits for Andy's merge; no other step may touch Terraform,
    // though the profile and CODEOWNERS (none here) don't deny it (AI-1452).
    for (const step of ["sync", "fix", "improve"]) {
      const { deny } = build(step).permissions;
      expect(deny).toContain("Edit(//**/infra/**)");
      expect(deny).toContain("Edit(//work/proj/infra/**)"); // the sandbox binds this one
    }
    const { deny } = build("build", "**/infra/** @andy\n").permissions;
    expect(deny.filter((r) => /^Edit\(.*infra/.test(r))).toEqual([
      "Edit(//**/template/infra/**)",
      "Edit(//work/proj/template/infra/**)",
    ]);
    for (const rule of ["Edit(//**/.terraform-version)", "Read(//**/*.tfvars)"]) {
      expect(deny).toContain(rule);
    }
  });

  it("GivenCodeownersKeepsGithub_WhenASyncOrFixStepIsBuilt_ThenWorkflowsStayDenied", () => {
    for (const step of ["sync", "fix"]) {
      const { deny } = build(step, "/.github/ @andy\n").permissions;
      expect(deny.some((r) => r.startsWith("Edit(") && r.includes(".github/**"))).toBe(true);
    }
  });

  it("GivenAnyStep_WhenBuilt_ThenEnvFileReadsAreDenied", () => {
    for (const step of Object.keys(profile.steps)) {
      const { deny } = build(step).permissions;
      expect(deny).toContain("Read(//**/.env)");
      expect(deny).toContain("Read(//**/.env.*)");
    }
  });

  it("GivenAnyStep_WhenBuilt_ThenProcessEnvironmentAndRunnerFilesAreDenied", () => {
    // The model credential is in the agent's process environment (security review on PR #51).
    for (const step of Object.keys(profile.steps)) {
      const { deny } = build(step).permissions;
      for (const rule of [
        "Read(//proc/**)",
        "Read(//sys/**)",
        "Read(//etc/**)",
        "Read(//home/runner/work/_temp/**)",
        "Read(//home/runner/.config/**)",
      ]) {
        expect(deny).toContain(rule);
      }
    }
  });

  it("GivenAnyStep_WhenBuilt_ThenTfvarsStateAndCredentialReadsAreDenied", () => {
    const { deny } = build("build").permissions;
    for (const rule of [
      "Read(//**/*.tfvars)",
      "Read(//**/*.tfstate)",
      "Read(//**/.terraform/**)",
      "Read(~/.ssh/**)",
      "Read(~/.config/gcloud/**)",
      "Read(~/.claude/.credentials.json)",
    ])
      expect(deny).toContain(rule);
    // AI-1115: a PR changing a review script gets no Claude token (secrets check, ADR-0608).
    expect(deny).not.toContain("Edit(//**/scripts/review-*.mjs)");
  });

  it("GivenCodeownersPath_WhenBuilt_ThenItBecomesAnEditDeny", () => {
    const { deny } = build("fix", "/payments/ @andy\n").permissions;
    expect(deny).toContain("Edit(//work/proj/payments/**)");
  });

  it("GivenRefine_WhenBuilt_ThenNoEditWriteOrBashAllowed", () => {
    const { allow, deny } = build("refine").permissions;
    expect(allow).toEqual(["Read", "Glob", "Grep"]);
    for (const tool of ["Bash", "Edit", "Write", "MultiEdit"]) {
      expect(allow.some((rule) => rule === tool || rule.startsWith(`${tool}(`))).toBe(false);
      expect(deny).toContain(tool);
    }
  });

  it("GivenBuild_WhenBuilt_ThenEditsAndBashAreAllowedOnlyInsideTheSandbox", () => {
    const settings = build("build");
    expect(settings.permissions.allow).toEqual(expect.arrayContaining(["Edit", "Write", "Bash"]));
    expect(settings.sandbox).toMatchObject({
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      network: { allowedDomains: ["registry.npmjs.org"], strictAllowlist: true },
    });
  });

  it("GivenBuild_WhenBuilt_ThenTheCheckoutAndItsGitDirStayWritableInTheSandbox", () => {
    // A denyWrite on .git made every Bash call fail (AI-42): Claude Code's sandbox protects
    // .git/config and .git/hooks itself, and git needs .git/index and its lock files.
    const { filesystem } = build("build").sandbox;
    expect(filesystem.denyWrite ?? []).not.toEqual(
      expect.arrayContaining([expect.stringMatching(/^\/work\/proj(\/\.git)?$/)]),
    );
    expect(filesystem.allowWrite).toEqual(["/agent"]);
  });

  it("GivenBuild_WhenBuilt_ThenSandboxedCommandsCanReadTheCaCertificatesButTheReadToolCantReadEtc", () => {
    // Read denies become sandbox denyReads; Read(//etc/**) hid /etc/ssl from curl (AI-51).
    const settings = build("build");
    expect(settings.sandbox.filesystem.allowRead).toEqual([
      "/etc/ssl/certs",
      "/etc/ssl/openssl.cnf",
      "/etc/ca-certificates",
      "/etc/alternatives",
    ]);
    expect(settings.permissions.deny).toContain("Read(//etc/**)");
  });

  it("GivenBuild_WhenBuilt_ThenThePathsThatSteerGitAreWriteDeniedAndGitsWorkingFilesAreNot", () => {
    const { denyWrite } = build("build").sandbox.filesystem;
    const git = "/work/proj/.git";
    expect(denyWrite).toEqual(
      [
        "commondir",
        "config.worktree",
        "HEAD",
        "packed-refs",
        "refs",
        "info",
        "objects/info",
        "modules",
        "worktrees",
      ]
        .map((p) => `${git}/${p}`)
        .concat(OPENED_BY_SCRUB),
    );
    for (const writable of ["index", "index.lock", "objects", "logs"]) {
      expect(denyWrite.some((d) => `${git}/${writable}`.startsWith(d))).toBe(false);
    }
  });

  it("GivenBuild_WhenBuilt_ThenModelAndGitHubCredentialsAreUnsetForBash", () => {
    const names = build("build").sandbox.credentials.envVars.map((v) => `${v.name}:${v.mode}`);
    for (const name of ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "GITHUB_TOKEN"]) {
      expect(names).toContain(`${name}:deny`);
    }
  });

  it("GivenBuild_WhenBuilt_ThenTheRunnerFileCommandVariablesAreUnsetForBash", () => {
    // AI-655: their files are under runner temp, hidden from the sandbox; a test reporter that
    // writes the step summary failed with ENOENT.
    const names = build("build").sandbox.credentials.envVars.map((v) => `${v.name}:${v.mode}`);
    for (const name of ["GITHUB_STEP_SUMMARY", "GITHUB_OUTPUT", "GITHUB_ENV", "GITHUB_PATH"]) {
      expect(names).toContain(`${name}:deny`);
    }
  });

  it("GivenACheckoutWithNoStackFile_WhenBuilt_ThenOnlyTheNpmRegistryIsOnTheNetworkAllowlist", () => {
    expect(build("build").sandbox.network.allowedDomains).toEqual(["registry.npmjs.org"]);
  });

  const withFiles = (step, paths) =>
    buildProfile({
      profile,
      step,
      root: ROOT,
      scan: () => ({ entries: paths.map((path) => ({ path, dir: false })), tracked: new Set() }),
    });

  it("GivenAGoModule_WhenBuilt_ThenTheGoProxyAndChecksumDatabaseAreAllowed", () => {
    // AI-964: `go run honnef.co/go/tools/cmd/staticcheck@<version>` downloads a new module.
    expect(withFiles("build", ["svc/go.mod"]).sandbox.network.allowedDomains).toEqual([
      "registry.npmjs.org",
      "proxy.golang.org",
      "sum.golang.org",
    ]);
  });

  it("GivenADockerfile_WhenBuilt_ThenThePublicImageRegistriesAreAllowedForDigestLookups", () => {
    for (const file of ["Dockerfile", "api/Dockerfile.prod", "web.Dockerfile", "compose.yaml"]) {
      expect(withFiles("build", [file]).sandbox.network.allowedDomains).toEqual([
        "registry.npmjs.org",
        "registry-1.docker.io",
        "auth.docker.io",
        "gcr.io",
        "ghcr.io",
        "mcr.microsoft.com",
      ]);
    }
  });

  it("GivenAPythonProject_WhenBuilt_ThenPyPiIsAllowed", () => {
    for (const file of ["pyproject.toml", "tools/requirements-dev.txt", "uv.lock"]) {
      expect(withFiles("build", [file]).sandbox.network.allowedDomains).toEqual([
        "registry.npmjs.org",
        "pypi.org",
        "files.pythonhosted.org",
      ]);
    }
  });

  it("GivenSeveralStacks_WhenBuilt_ThenEachHostIsListedOnce", () => {
    const { allowedDomains } = withFiles("fix", ["go.mod", "a/go.mod", "Dockerfile"]).sandbox
      .network;
    expect(allowedDomains).toEqual([...new Set(allowedDomains)]);
    expect(allowedDomains).toEqual(expect.arrayContaining(["proxy.golang.org", "ghcr.io"]));
  });

  it("GivenLookalikeFiles_WhenBuilt_ThenNoRegistryIsAdded", () => {
    const paths = ["go.mod.bak", "docs/Dockerfile-notes.md", "requirements.md", "my-go.mod"];
    expect(withFiles("build", paths).sandbox.network.allowedDomains).toEqual([
      "registry.npmjs.org",
    ]);
  });

  it("GivenAFolderNamedLikeAStackFile_WhenBuilt_ThenNoRegistryIsAdded", () => {
    const settings = buildProfile({
      profile,
      step: "build",
      root: ROOT,
      scan: () => ({ entries: [{ path: "Dockerfile", dir: true }], tracked: new Set() }),
    });
    expect(settings.sandbox.network.allowedDomains).toEqual(["registry.npmjs.org"]);
  });

  it("GivenAStackFileInAReadOnlyStep_WhenBuilt_ThenThereIsStillNoSandboxOrNetwork", () => {
    expect(withFiles("refine", ["go.mod", "Dockerfile"]).sandbox).toBeUndefined();
  });

  it("GivenAStackFile_WhenBuilt_ThenTheCredentialsStayUnsetForBash", () => {
    const names = withFiles("build", ["Dockerfile"]).sandbox.credentials.envVars.map(
      (v) => `${v.name}:${v.mode}`,
    );
    for (const name of ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "GITHUB_TOKEN"]) {
      expect(names).toContain(`${name}:deny`);
    }
  });

  it("GivenReadOnlySteps_WhenBuilt_ThenNoSandboxIsNeeded", () => {
    expect(build("refine").sandbox).toBeUndefined();
  });

  it("GivenTheCatchAllCodeownersLine_WhenBuilt_ThenOnlyTheLinesAfterItBecomeEditDenies", () => {
    const { deny } = build("fix", "* @andy\n/payments/ @andy\n").permissions;
    expect(deny).not.toContain("Edit(//work/proj/**)");
    expect(deny).toContain("Edit(//work/proj/payments/**)");
  });

  it("GivenAnyStep_WhenBuilt_ThenBypassPermissionsModeIsDisabled", () => {
    expect(build("refine").permissions.disableBypassPermissionsMode).toBe("disable");
  });

  it("GivenAnyStep_WhenBuilt_ThenProjectHooksDoNotRun", () => {
    const settings = build("build");
    expect(settings.allowManagedHooksOnly).toBe(true);
    expect(settings.disableAllHooks).toBe(true);
  });

  it("GivenAnyStep_WhenBuilt_ThenOnlyManagedPermissionRulesAndNoProjectMcpServers", () => {
    const settings = build("review");
    expect(settings.allowManagedPermissionRulesOnly).toBe(true);
    expect(settings.allowManagedMcpServersOnly).toBe(true);
    expect(settings.allowedMcpServers).toEqual([]);
  });

  it("GivenAnyStep_WhenBuilt_ThenTrustAnchorEditsAreDenied", () => {
    const { deny } = build("build").permissions;
    for (const rule of [
      "Edit(//**/CODEOWNERS)",
      "Edit(//**/platform/executor/**)",
      "Edit(//**/.claude/**)",
      "Edit(//**/.git/**)",
    ])
      expect(deny).toContain(rule);
  });

  it("GivenAStepWithNoEntry_WhenBuilt_ThenItGetsReadOnlyToolsOnly", () => {
    // ADR-0224: a new read-only procedure needs no profile entry.
    const { allow, deny } = build("new-review").permissions;
    expect(allow).toEqual(expect.arrayContaining(["Read", "Glob", "Grep"]));
    for (const tool of ["Bash", "Edit", "Write", "MultiEdit", "NotebookEdit", "WebFetch"]) {
      expect(allow).not.toContain(tool);
      expect(deny).toContain(tool);
    }
    expect(build("new-review").sandbox).toBeUndefined();
  });

  it("GivenAWriteStepWithNoRulesOrABadName_WhenBuilt_ThenThrows", () => {
    const steps = Object.fromEntries(
      Object.entries(profile.steps).filter(([name]) => name !== "build"),
    );
    for (const step of ["build", "sync", "fix"])
      expect(() => buildProfile({ profile: { ...profile, steps }, step, root: "/r" })).toThrow(
        /unknown step/,
      );
    expect(() => build("toString")).toThrow(/unknown step/);
    expect(() => build("__proto__")).toThrow(/unknown step/);
    expect(() => build("../build")).toThrow(/unknown step/);
  });

  it("GivenTwoBuilds_WhenBuilt_ThenBaseProfileIsNotMutated", () => {
    build("build", "*.ts @andy");
    expect(build("refine").permissions.deny.some((r) => r.includes("*.ts"))).toBe(false);
  });
});

describe("buildProfile: the preview-check step (AI-878, ADR-0424)", () => {
  // The profile's own entry (AI-1144): every case below starts from what the executor runs.
  const previewEntry = profile.steps["preview-check"];
  const { "preview-check": _omitted, ...stepsWithoutPreview } = profile.steps;
  const HOSTNAME = "pr-3---shop-preview-abc123-uc.a.run.app";
  const withEntry = (entry) => ({
    ...profile,
    steps: { ...profile.steps, "preview-check": entry },
  });
  const preview = (entry = previewEntry, previewHost = HOSTNAME, scanEntries = []) =>
    buildProfile({
      profile: withEntry(entry),
      step: "preview-check",
      codeowners: "/infra/ @andy",
      root: ROOT,
      previewHost,
      scan: () => ({ entries: scanEntries, tracked: new Set() }),
    });

  it("GivenTheProfilesEntry_WhenBuilt_ThenItPassesTheSafetyCheckAndKeepsCredentialsOut", () => {
    const settings = preview();
    expect(settings.sandbox.filesystem.allowWrite).toEqual(
      expect.arrayContaining(["/tmp/preview-check/shots", "/tmp/preview-check/tmp"]),
    );
    expect(settings.sandbox.filesystem.denyWrite).toEqual(
      OPENED_BY_SCRUB.filter((dir) => dir !== "/tmp"),
    );
    const denied = settings.sandbox.credentials.envVars.map((v) => v.name);
    expect(denied).toEqual(
      expect.arrayContaining(["CLAUDE_CODE_OAUTH_TOKEN", "ACTIONS_ID_TOKEN_REQUEST_TOKEN"]),
    );
  });

  it("GivenThePreviewCheckEntry_WhenBuilt_ThenEditWriteAndWebSearchAreDenied", () => {
    const { allow, deny } = preview().permissions;
    for (const tool of ["Edit", "Write", "MultiEdit", "WebSearch", "WebFetch"]) {
      expect(deny).toContain(tool);
      expect(allow).not.toContain(tool);
    }
    expect(allow).not.toContain("Bash");
  });

  it("GivenThePreviewCheckEntry_WhenBuilt_ThenTheSandboxReachesThePreviewHostOnly", () => {
    const settings = preview(previewEntry, HOSTNAME, [
      { path: "go.mod", dir: false },
      { path: "Dockerfile", dir: false },
    ]);
    expect(settings.sandbox.network.allowedDomains).toEqual([HOSTNAME]);
    expect(settings.sandbox.network.strictAllowlist).toBe(true);
    expect(settings.sandbox.allowUnsandboxedCommands).toBe(false);
  });

  it("GivenNoPreviewCheckEntry_WhenBuilt_ThenThrowsRatherThanRunReadOnly", () => {
    expect(() =>
      buildProfile({
        profile: { ...profile, steps: stepsWithoutPreview },
        step: "preview-check",
        root: ROOT,
        previewHost: HOSTNAME,
      }),
    ).toThrow(/needs its own entry/);
  });

  it("GivenNoOrABadPreviewHost_WhenBuilt_ThenThrows", () => {
    for (const host of ["", "10.0.0.1", "metadata.google.internal", "localhost"]) {
      expect(() => preview(previewEntry, host)).toThrow(/--preview-host/);
    }
  });

  it("GivenALoosenedPreviewCheckEntry_WhenBuilt_ThenThrows", () => {
    const loosened = [
      { ...previewEntry, deny: previewEntry.deny.filter((t) => t !== "Write") },
      { ...previewEntry, deny: previewEntry.deny.filter((t) => t !== "WebSearch") },
      { ...previewEntry, allow: [...previewEntry.allow, "Bash"] },
      { ...previewEntry, allow: [...previewEntry.allow, "Bash(*)"] },
      { ...previewEntry, allow: [...previewEntry.allow, "Bash(curl *)"] },
      { ...previewEntry, allow: [...previewEntry.allow, "Bash(cat /tmp/preview-check/*)"] },
      { ...previewEntry, deny: previewEntry.deny.filter((t) => t !== "Task") },
      {
        ...previewEntry,
        deny: previewEntry.deny.filter((t) => t !== "Read(//tmp/preview-check/token)"),
      },
      { ...previewEntry, sandbox: { ...previewEntry.sandbox, excludedCommands: ["curl"] } },
      { ...previewEntry, sandbox: { ...previewEntry.sandbox, excludedCommands: ["node"] } },
      { ...previewEntry, sandbox: { ...previewEntry.sandbox, autoAllowBashIfSandboxed: true } },
      { ...previewEntry, sandbox: { ...previewEntry.sandbox, allowUnsandboxedCommands: true } },
      {
        ...previewEntry,
        sandbox: {
          ...previewEntry.sandbox,
          network: {
            ...previewEntry.sandbox.network,
            allowedDomains: ["${PREVIEW_HOST}", "x.com"],
          },
        },
      },
      {
        ...previewEntry,
        sandbox: {
          ...previewEntry.sandbox,
          network: { ...previewEntry.sandbox.network, strictAllowlist: false },
        },
      },
      { ...previewEntry, sandbox: undefined },
    ];
    for (const entry of loosened) expect(() => preview(entry)).toThrow(/unsafe preview-check/);
  });

  it("GivenThePreviewHostFlag_WhenRun_ThenTheCliFillsIt", () => {
    const dir = mkdtempSync(join(tmpdir(), "preview-profile-"));
    const file = join(dir, "profile.json");
    writeFileSync(file, JSON.stringify(withEntry(previewEntry)));
    const out = join(dir, "out.json");
    const script = fileURLToPath(import.meta.resolve("./executor-profile.mjs"));
    const args = ["--step", "preview-check", "--out", out, "--root", dir, "--profile", file];
    const ok = spawnSync(process.execPath, [script, ...args, "--preview-host", HOSTNAME]);
    expect(ok.stderr.toString()).toBe("");
    const settings = JSON.parse(readFileSync(out, "utf8"));
    expect(settings.sandbox.network.allowedDomains).toEqual([HOSTNAME]);
    const missing = spawnSync(process.execPath, [script, ...args]);
    expect(missing.status).toBe(1);
  });
});

describe("buildProfile: the integrate step (AI-1307, R-AI-857)", () => {
  const entry = profile.steps.integrate;
  const { integrate: _omitted, ...stepsWithout } = profile.steps;
  const integrate = (e = entry, codeowners = "/infra/ @andy", scanEntries = []) =>
    buildProfile({
      profile: { ...profile, steps: { ...profile.steps, integrate: e } },
      step: "integrate",
      codeowners,
      root: ROOT,
      scan: () => ({ entries: scanEntries, tracked: new Set() }),
    });

  it("GivenTheProfilesEntry_WhenBuilt_ThenBashRunsInBuildsOwnSandbox", () => {
    const settings = integrate(entry, "", [{ path: "go.mod", dir: false }]);
    const built = buildProfile({
      profile,
      step: "build",
      root: ROOT,
      scan: () => ({ entries: [{ path: "go.mod", dir: false }], tracked: new Set() }),
    });
    expect(settings.sandbox).toEqual(built.sandbox);
    expect(settings.sandbox).toMatchObject({
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
    });
    expect(settings.permissions.allow).toContain("Bash");
  });

  it("GivenTheProfilesEntry_WhenBuilt_ThenEditsWebAndSubagentsAreDenied", () => {
    const { allow, deny } = integrate().permissions;
    for (const tool of [
      "Edit",
      "Write",
      "MultiEdit",
      "NotebookEdit",
      "WebFetch",
      "WebSearch",
      "Task",
    ]) {
      expect(deny).toContain(tool);
      expect(allow).not.toContain(tool);
    }
  });

  it("GivenCodeowners_WhenBuilt_ThenOwnedPathsStayEditDenied", () => {
    expect(integrate().permissions.deny).toContain(`Edit(/${ROOT}/infra/**)`);
  });

  it("GivenNoIntegrateEntry_WhenBuilt_ThenThrowsRatherThanRunReadOnly", () => {
    expect(() =>
      buildProfile({ profile: { ...profile, steps: stepsWithout }, step: "integrate", root: ROOT }),
    ).toThrow(/needs its own entry/);
  });

  it("GivenASandboxFromWithNoSandbox_WhenBuilt_ThenThrows", () => {
    expect(() => integrate({ ...entry, sandboxFrom: "refine" })).toThrow(/sandboxFrom/);
    expect(() => integrate({ ...entry, sandboxFrom: "nope" })).toThrow(/sandboxFrom/);
  });

  it("GivenALoosenedIntegrateEntry_WhenBuilt_ThenThrows", () => {
    const { sandboxFrom: _from, ...withoutSandbox } = entry;
    const buildSandbox = profile.steps.build.sandbox;
    const own = (sandbox) => ({ ...withoutSandbox, sandbox });
    const loosened = [
      { ...entry, deny: entry.deny.filter((t) => t !== "Edit") },
      { ...entry, deny: entry.deny.filter((t) => t !== "Write") },
      { ...entry, deny: entry.deny.filter((t) => t !== "WebFetch") },
      { ...entry, deny: entry.deny.filter((t) => t !== "Task") },
      { ...entry, allow: [...entry.allow, "Edit"] },
      { ...entry, allow: [...entry.allow, "WebFetch(domain:example.com)"] },
      withoutSandbox,
      own({ ...buildSandbox, allowUnsandboxedCommands: true }),
      own({ ...buildSandbox, failIfUnavailable: false }),
      own({ ...buildSandbox, excludedCommands: ["pnpm"] }),
      own({ ...buildSandbox, network: { ...buildSandbox.network, strictAllowlist: false } }),
      own({
        ...buildSandbox,
        credentials: {
          envVars: buildSandbox.credentials.envVars.filter((v) => v.name !== "GITHUB_TOKEN"),
        },
      }),
    ];
    for (const e of loosened) expect(() => integrate(e)).toThrow(/unsafe integrate/);
  });
});

describe("codeownersPatterns", () => {
  it("GivenCommentsBlanksAndOwnerlessLines_WhenParsed_ThenOnlyOwnedPatterns", () => {
    const text = "# owners\n\n*.js @a @b\n/docs/ @org/team # inline\nunowned.txt\n  \n";
    expect(codeownersPatterns(text)).toEqual(["*.js", "/docs/"]);
  });

  it("GivenEscapedSpaceAndHash_WhenParsed_ThenUnescaped", () => {
    expect(codeownersPatterns("my\\ file.txt @a\n\\#notes @b\n")).toEqual([
      "my file.txt",
      "#notes",
    ]);
  });
});

describe("toRulePaths", () => {
  it("GivenLeadingSlash_WhenConverted_ThenAnchoredAtRoot", () => {
    expect(toRulePaths("/package.json", ROOT)).toEqual([
      "//work/proj/package.json",
      "//work/proj/package.json/**",
    ]);
  });

  it("GivenNoSlash_WhenConverted_ThenAnyDepth", () => {
    expect(toRulePaths("*.tf", ROOT)).toEqual(["//work/proj/**/*.tf", "//work/proj/**/*.tf/**"]);
  });

  it("GivenTrailingSlash_WhenConverted_ThenDirectoryContents", () => {
    expect(toRulePaths("apps/", ROOT)).toEqual(["//work/proj/**/apps/**"]);
    expect(toRulePaths("/infra/", ROOT)).toEqual(["//work/proj/infra/**"]);
  });

  it("GivenMiddleSlash_WhenConverted_ThenAnchoredAtRoot", () => {
    expect(toRulePaths("docs/security", ROOT)).toEqual([
      "//work/proj/docs/security",
      "//work/proj/docs/security/**",
    ]);
  });

  it("GivenGlobSuffixes_WhenConverted_ThenKeptAsIs", () => {
    expect(toRulePaths("docs/*", ROOT)).toEqual(["//work/proj/docs/*"]);
    expect(toRulePaths("/apps/**", ROOT)).toEqual(["//work/proj/apps/**"]);
    expect(toRulePaths("**/logs", ROOT)).toEqual(["//work/proj/**/logs", "//work/proj/**/logs/**"]);
  });

  it("GivenStar_WhenConverted_ThenWholeRepo", () => {
    expect(toRulePaths("*", ROOT)).toEqual(["//work/proj/**"]);
  });
});

describe("CLI", () => {
  const script = join(import.meta.dirname, "executor-profile.mjs");
  const dir = mkdtempSync(join(tmpdir(), "executor-profile-"));

  it("GivenStepAndCodeowners_WhenRun_ThenWritesManagedSettings", () => {
    const codeowners = join(dir, "CODEOWNERS");
    writeFileSync(codeowners, "/infra/ @andy\n");
    const out = join(dir, "managed-settings.json");
    const result = spawnSync(
      process.execPath,
      [script, "--step", "refine", "--codeowners", codeowners, "--root", ROOT, "--out", out],
      { encoding: "utf8" },
    );
    expect(result.status).toBe(0);
    const settings = JSON.parse(readFileSync(out, "utf8"));
    expect(settings.permissions.deny).toContain("Edit(//work/proj/infra/**)");
    expect(settings.steps).toBeUndefined();
  });

  it("GivenMissingCodeowners_WhenRun_ThenNoExtraRules", () => {
    const out = join(dir, "no-codeowners.json");
    const result = spawnSync(
      process.execPath,
      [script, "--step", "refine", "--codeowners", join(dir, "nope"), "--root", ROOT, "--out", out],
      { encoding: "utf8" },
    );
    expect(result.status).toBe(0);
    const { deny } = JSON.parse(readFileSync(out, "utf8")).permissions;
    expect(deny.some((rule) => rule.includes("//work/proj"))).toBe(false);
  });

  it("GivenABadStepName_WhenRun_ThenExitsNonZero", () => {
    const result = spawnSync(
      process.execPath,
      [script, "--step", "Deploy", "--out", join(dir, "x.json")],
      {
        encoding: "utf8",
      },
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("unknown step");
  });
});

describe("buildProfile: verify host (AI-188)", () => {
  it("GivenTheVerifyStepAndAHost_WhenBuilt_ThenWebFetchIsAllowedForThatHostOnly", () => {
    const settings = buildProfile({
      profile,
      step: "verify",
      root: ROOT,
      verifyHost: "app.example.run.app",
    });
    expect(settings.permissions.allow).toContain("WebFetch(domain:app.example.run.app)");
    expect(JSON.stringify(settings)).not.toContain("${VERIFY_HOST}");
    expect(settings.permissions.deny).toEqual(expect.arrayContaining(["Bash", "Write", "Edit"]));
    expect(settings.sandbox).toBeUndefined();
  });

  it("GivenTheVerifyStepWithoutOrWithABadHost_WhenBuilt_ThenRefused", () => {
    for (const verifyHost of [
      "",
      "localhost",
      "a.b/c",
      "A.example.com",
      "x.example.com)",
      "*.example.com",
      "169.254.169.254",
      "metadata.google.internal",
      "nas.home.arpa",
    ]) {
      expect(
        () => buildProfile({ profile, step: "verify", root: ROOT, verifyHost }),
        verifyHost,
      ).toThrow(/needs --verify-host/);
    }
  });

  it("GivenAnotherStepAndAHost_WhenBuilt_ThenTheHostIsIgnored", () => {
    const settings = buildProfile({
      profile,
      step: "refine",
      root: ROOT,
      verifyHost: "app.example.com",
    });
    expect(JSON.stringify(settings)).not.toContain("app.example.com");
  });
});

describe("denyDirs (AI-661)", () => {
  it("GivenCodeownersInfraFolder_WhenListed_ThenInfraIsListed", () => {
    const dirs = denyDirs(build("sync", "/infra/** @andy\n/ops/ @andy\n"), ROOT);
    expect(dirs).toContain("infra");
    expect(dirs).toContain("ops");
  });

  it("GivenOnlyTheProfilesAnyDepthRules_WhenListed_ThenTheirRootFoldersAreListed", () => {
    // AI-677: `//**/platform/executor/**` is anchored at the root for the sandbox, so an absent one is made.
    expect(denyDirs(build("build"), ROOT)).toEqual([
      ".claude",
      "platform/executor",
      "template/infra",
    ]);
  });

  it("GivenAReadOnlyStep_WhenListed_ThenNothingIsListed", () => {
    expect(denyDirs(build("refine"), ROOT)).toEqual([]);
  });

  it("GivenCodeownersFolderAndFilePatterns_WhenListed_ThenOnlyTheFoldersAreListed", () => {
    const dirs = denyDirs(
      build("sync", "/ops/ @andy\n/AGENTS.md @andy\n/docs/adr-* @andy\n"),
      ROOT,
    );
    expect(dirs).toContain("ops");
    expect(dirs).not.toContain("AGENTS.md");
    expect(dirs.some((d) => d.includes("*") || d.startsWith("docs"))).toBe(false);
  });

  it("GivenDeniesOutsideTheCheckoutOrReadDenies_WhenListed_ThenNoneIsListed", () => {
    const dirs = denyDirs(build("build"), ROOT);
    expect(dirs).not.toContain("etc/claude-code");
    expect(dirs).not.toContain(".terraform");
    expect(dirs.every((d) => !d.startsWith("/") && !d.split("/").includes(".."))).toBe(true);
  });
});

describe("makeDenyDirs (AI-661)", () => {
  it("GivenAMissingDeniedFolder_WhenMade_ThenItIsAnEmptyDirectory", () => {
    const root = mkdtempSync(join(tmpdir(), "deny-dirs-"));
    mkdirSync(join(root, "platform"));
    const made = makeDenyDirs(root, ["infra", "platform/executor"]);
    expect(made).toEqual(["infra", "platform/executor"]);
    expect(readdirSync(join(root, "infra"))).toEqual([]);
    expect(lstatSync(join(root, "platform/executor")).isDirectory()).toBe(true);
  });

  it("GivenAnExistingFolder_WhenMade_ThenNothingChanges", () => {
    const root = mkdtempSync(join(tmpdir(), "deny-dirs-"));
    mkdirSync(join(root, "infra"));
    writeFileSync(join(root, "infra", "main.tf"), "x");
    expect(makeDenyDirs(root, ["infra"])).toEqual([]);
    expect(readdirSync(join(root, "infra"))).toEqual(["main.tf"]);
  });

  it("GivenASymlinkOrFileOnThePath_WhenMade_ThenNothingIsMadeThroughIt", () => {
    const root = mkdtempSync(join(tmpdir(), "deny-dirs-"));
    const outside = mkdtempSync(join(tmpdir(), "deny-dirs-outside-"));
    symlinkSync(outside, join(root, "platform"));
    writeFileSync(join(root, "infra"), "");
    expect(makeDenyDirs(root, ["platform/executor", "infra/modules"])).toEqual([]);
    expect(existsSync(join(outside, "executor"))).toBe(false);
  });

  it("GivenTheCli_WhenRunWithMakeDirs_ThenItMakesAndPrintsTheMissingFolders", () => {
    const root = mkdtempSync(join(tmpdir(), "deny-dirs-"));
    const settings = join(root, "..", `${root.split("/").pop()}-settings.json`);
    writeFileSync(settings, JSON.stringify(build("fix", "/infra/ @andy\n")).replaceAll(ROOT, root));
    const run = spawnSync(
      process.execPath,
      [
        join(import.meta.dirname, "executor-profile.mjs"),
        "--make-dirs",
        "--settings",
        settings,
        "--root",
        root,
      ],
      { encoding: "utf8" },
    );
    expect(run.status).toBe(0);
    expect(run.stdout.split("\n")).toContain("infra");
    expect(lstatSync(join(root, "infra")).isDirectory()).toBe(true);
  });
});

describe("denyFiles (AI-1405)", () => {
  // MEDI's CODEOWNERS (Dec 30): these lines, for files the repo lacks.
  const medi =
    "/docs/architecture/adr/0124-merge-modes.md @a\n/docs/architecture/adr/0134-*.md @a\n" +
    "/CLAUDE.md @a\n/infra/** @a\n/.terraform-version @a\n**/CODEOWNERS @a\n";

  it("GivenCodeownersFilePatterns_WhenListed_ThenEachPlainFileAndTheRootCodeownersAreListed", () => {
    // AI-1558: .terraform-version too, which a linter reads like any other file.
    expect(denyFiles(build("fix", medi), ROOT)).toEqual([
      ".terraform-version",
      "CLAUDE.md",
      "CODEOWNERS",
      "docs/architecture/adr/0124-merge-modes.md",
    ]);
  });

  it("GivenGlobsFoldersAndToolStartFiles_WhenListed_ThenNoneIsListed", () => {
    const files = denyFiles(build("fix", medi), ROOT);
    expect(files.some((f) => f.includes("*") || f.startsWith("infra"))).toBe(false);
    expect(files).not.toContain(".mcp.json");
    expect(files.some((f) => f.startsWith(".claude") || f.startsWith(".git/"))).toBe(false);
  });

  it("GivenTheBuildStep_WhenListed_ThenOnlyTheProfilesRootFilesAreListed", () => {
    // Build drops the CODEOWNERS denies (AI-873), so only the profile's own root files are left.
    expect(denyFiles(build("build", medi), ROOT)).toEqual([".terraform-version", "CODEOWNERS"]);
  });
});

describe("makeDenyFiles (AI-1405)", () => {
  const repo = () => {
    const root = mkdtempSync(join(tmpdir(), "deny-files-"));
    spawnSync("git", ["init", "-q", root]);
    return root;
  };
  const gitStatus = (root) =>
    spawnSync("git", ["-C", root, "status", "--porcelain", "--untracked-files=all"], {
      encoding: "utf8",
    }).stdout;

  it("GivenAbsentDeniedFiles_WhenMade_ThenEachIsEmptyAndGitDoesNotSeeIt", () => {
    const root = repo();
    mkdirSync(join(root, "docs"));
    const files = ["CLAUDE.md", "docs/runbooks/coordinating-sessions.md", "a [b]*.md"];
    expect(makeDenyFiles(root, files)).toEqual(files);
    for (const f of files) expect(readFileSync(join(root, f), "utf8")).toBe("");
    expect(gitStatus(root)).toBe("");
    expect(readFileSync(join(root, ".git/info/exclude"), "utf8")).toContain("/CLAUDE.md\n");
  });

  it("GivenAnExistingFile_WhenMade_ThenItIsLeftAsIsAndNotExcluded", () => {
    const root = repo();
    writeFileSync(join(root, "CLAUDE.md"), "rules\n");
    expect(makeDenyFiles(root, ["CLAUDE.md"])).toEqual([]);
    expect(readFileSync(join(root, "CLAUDE.md"), "utf8")).toBe("rules\n");
    expect(gitStatus(root)).toBe("?? CLAUDE.md\n");
  });

  it("GivenASymlinkOrFileOnThePath_WhenMade_ThenNothingIsMadeThroughIt", () => {
    const root = repo();
    const outside = mkdtempSync(join(tmpdir(), "deny-files-outside-"));
    symlinkSync(outside, join(root, "docs"));
    symlinkSync(join(outside, "target.md"), join(root, "CLAUDE.md"));
    writeFileSync(join(root, "infra"), "");
    expect(makeDenyFiles(root, ["docs/a.md", "CLAUDE.md", "infra/b.md"])).toEqual([]);
    expect(readdirSync(outside)).toEqual([]);
  });

  it("GivenNoGitFolder_WhenMade_ThenNothingIsMade", () => {
    const root = mkdtempSync(join(tmpdir(), "deny-files-"));
    writeFileSync(join(root, ".git"), "gitdir: elsewhere\n");
    expect(makeDenyFiles(root, ["CLAUDE.md"])).toEqual([]);
    expect(existsSync(join(root, "CLAUDE.md"))).toBe(false);
  });

  it("GivenTheCli_WhenRunWithMakeDirs_ThenItAlsoMakesAndPrintsTheMissingFiles", () => {
    const root = repo();
    const settings = join(root, "..", `${root.split("/").pop()}-settings.json`);
    writeFileSync(
      settings,
      JSON.stringify(build("fix", "/CLAUDE.md @andy\n")).replaceAll(ROOT, root),
    );
    const run = spawnSync(
      process.execPath,
      [
        join(import.meta.dirname, "executor-profile.mjs"),
        "--make-dirs",
        "--settings",
        settings,
        "--root",
        root,
      ],
      { encoding: "utf8" },
    );
    expect(run.status).toBe(0);
    expect(run.stdout.split("\n")).toEqual(expect.arrayContaining(["CLAUDE.md", "CODEOWNERS"]));
    expect(readFileSync(join(root, "CLAUDE.md"), "utf8")).toBe("");
    expect(gitStatus(root)).toBe("");
  });
});

describe("anchoredRules (AI-677)", () => {
  const deny = profile.settings.permissions.deny;
  const entries = [
    { path: "infra", dir: true },
    { path: "infra/prod.tfvars", dir: false },
    { path: "infra/.terraform", dir: true },
    { path: "infra/terraform.tfstate.backup", dir: false },
    { path: "packages/app/.claude", dir: true },
    { path: "packages/app/.env", dir: false },
    { path: "docs/CODEOWNERS", dir: false },
    { path: "scripts/review-gate.mjs", dir: false },
    { path: "scripts/review", dir: false },
    { path: "src/infra.ts", dir: false },
    { path: "src/.claude", dir: false },
  ];
  const rules = anchoredRules(deny, ROOT, entries);

  it("GivenTheProfilesEditDenies_WhenAnchored_ThenEachHasARootRuleEvenWhenAbsent", () => {
    for (const rule of [
      "Edit(//work/proj/CODEOWNERS)",
      "Edit(//work/proj/platform/executor/**)",
      "Edit(//work/proj/template/infra/**)",
      "Edit(//work/proj/.terraform-version)",
      "Edit(//work/proj/.mcp.json)",
      "Edit(//work/proj/.claude/**)",
    ]) {
      expect(rules).toContain(rule);
    }
  });

  it("GivenNestedMatches_WhenAnchored_ThenEachMatchGetsItsOwnRule", () => {
    expect(rules).toContain("Edit(//work/proj/packages/app/.claude/**)");
    expect(rules).toContain("Edit(//work/proj/docs/CODEOWNERS)");
    expect(rules).not.toContain("Edit(//work/proj/scripts/review-gate.mjs)"); // AI-1115
  });

  it("GivenSecretFilesInTheCheckout_WhenAnchored_ThenEachIsReadDenied", () => {
    expect(rules).toContain("Read(//work/proj/infra/prod.tfvars)");
    expect(rules).toContain("Read(//work/proj/infra/.terraform/**)");
    expect(rules).toContain("Read(//work/proj/infra/terraform.tfstate.backup)");
    expect(rules).toContain("Read(//work/proj/packages/app/.env)");
  });

  it("GivenAbsentSecretFilesOrNearMisses_WhenAnchored_ThenNoRuleIsAdded", () => {
    // Read denies only where a match exists; a folder rule only on a folder; globs never at root.
    expect(rules).not.toContain("Read(//work/proj/.terraform/**)");
    expect(rules).not.toContain("Read(//work/proj/.env)");
    expect(rules).not.toContain("Edit(//work/proj/src/.claude/**)");
    expect(rules).not.toContain("Edit(//work/proj/scripts/review-*.mjs)");
    expect(rules.some((r) => r.includes("src/infra.ts") || r.includes("scripts/review)"))).toBe(
      false,
    );
  });

  it("GivenTrackedMatches_WhenAnchored_ThenReadSkipsThemAndEditKeepsThem", () => {
    // A committed .env.example or test key is readable through git anyway; denying it breaks tools.
    const tracked = new Set(["packages/app/.env", "infra/.terraform/x", "docs/CODEOWNERS"]);
    const anchored = anchoredRules(deny, ROOT, entries, tracked);
    expect(anchored).not.toContain("Read(//work/proj/packages/app/.env)");
    expect(anchored).not.toContain("Read(//work/proj/infra/.terraform/**)");
    expect(anchored).toContain("Read(//work/proj/infra/prod.tfvars)");
    expect(anchored).toContain("Edit(//work/proj/docs/CODEOWNERS)");
  });

  it("GivenTheGitRuleOrRulesNotAnyDepth_WhenAnchored_ThenNoneIsAnchored", () => {
    const git = anchoredRules(deny, ROOT, [{ path: "sub/.git", dir: true }]);
    expect(git.some((r) => r.includes(".git/") || r.endsWith(".git)"))).toBe(false);
    expect(git.some((r) => r.includes("etc/claude-code") || r.includes("proc"))).toBe(false);
  });

  it("GivenTheBuildStep_WhenBuilt_ThenTheAnchoredRulesJoinItsDenies", () => {
    const scan = () => ({ entries, tracked: new Set() });
    const settings = buildProfile({ profile, step: "build", root: ROOT, scan });
    expect(settings.permissions.deny).toContain("Edit(//work/proj/platform/executor/**)");
    expect(settings.permissions.deny).not.toContain("Edit(//work/proj/infra/**)"); // AI-1453
    expect(settings.permissions.deny).toContain("Read(//work/proj/infra/prod.tfvars)");
  });

  it("GivenAReadOnlyStep_WhenBuilt_ThenTheCheckoutIsNotScanned", () => {
    let scanned = false;
    const scan = () => {
      scanned = true;
      return { entries, tracked: new Set() };
    };
    const settings = buildProfile({ profile, step: "refine", root: ROOT, scan });
    expect(scanned).toBe(false);
    expect(settings.permissions.deny.some((r) => r.includes("//work/proj"))).toBe(false);
  });
});

describe("checkoutEntries (AI-677)", () => {
  it("GivenACheckout_WhenScanned_ThenEveryEntryButGitAndDependenciesNeverThroughSymlinks", () => {
    const root = mkdtempSync(join(tmpdir(), "scan-"));
    const outside = mkdtempSync(join(tmpdir(), "scan-outside-"));
    writeFileSync(join(outside, "x.tfvars"), "");
    mkdirSync(join(root, "infra/.terraform"), { recursive: true });
    writeFileSync(join(root, "infra/prod.tfvars"), "");
    mkdirSync(join(root, ".git"));
    writeFileSync(join(root, ".git/config"), "");
    mkdirSync(join(root, "node_modules"));
    writeFileSync(join(root, "node_modules/a.tfvars"), "");
    symlinkSync(outside, join(root, "link"));
    const entries = checkoutEntries(root);
    expect(entries).toEqual(
      expect.arrayContaining([
        { path: "infra", dir: true },
        { path: "infra/.terraform", dir: true },
        { path: "infra/prod.tfvars", dir: false },
        { path: "link", dir: false },
      ]),
    );
    expect(entries).toHaveLength(4);
  });

  it("GivenMoreEntriesThanTheCap_WhenScanned_ThenNull", () => {
    const root = mkdtempSync(join(tmpdir(), "scan-"));
    for (const n of ["a", "b", "c"]) writeFileSync(join(root, n), "");
    expect(checkoutEntries(root, 2)).toBeNull();
    expect(checkoutEntries(root, 3)).toHaveLength(3);
    expect(MAX_SCAN_ENTRIES).toBeGreaterThan(100_000);
  });

  it("GivenOverTheCap_WhenGitListsTheCheckout_ThenTrackedAndUntrackedPathsStayAnchored", () => {
    const root = mkdtempSync(join(tmpdir(), "scan-"));
    mkdirSync(join(root, "sub/.claude"), { recursive: true });
    writeFileSync(join(root, "sub/.claude/x.json"), "");
    mkdirSync(join(root, "sub/.terraform/providers"), { recursive: true });
    writeFileSync(join(root, "sub/.terraform/providers/p"), "");
    writeFileSync(join(root, "sub/prod.tfvars"), "");
    mkdirSync(join(root, "node_modules/a"), { recursive: true });
    writeFileSync(join(root, "node_modules/a/b.tfvars"), "");
    writeFileSync(join(root, ".gitignore"), ".terraform/\n*.tfvars\nnode_modules/\n");
    spawnSync("git", ["init", "-q"], { cwd: root });
    spawnSync("git", ["add", ".gitignore", "sub/.claude/x.json"], { cwd: root });
    const entries = gitEntries(root);
    expect(entries).toEqual(
      expect.arrayContaining([
        { path: "sub", dir: true },
        { path: "sub/.claude", dir: true },
        { path: "sub/.terraform", dir: true },
        { path: "sub/prod.tfvars", dir: false },
      ]),
    );
    expect(entries.some((e) => e.path.startsWith("node_modules"))).toBe(false);
    const rules = anchoredRules(profile.settings.permissions.deny, root, entries);
    expect(rules).toContain(`Edit(/${root}/sub/.claude/**)`);
    expect(rules).toContain(`Read(/${root}/sub/.terraform/**)`);
    expect(rules).toContain(`Read(/${root}/sub/prod.tfvars)`);
    expect(() => gitEntries(join(root, "missing"))).toThrow("git can't list");
  });

  it("GivenAGitCheckout_WhenListed_ThenOnlyTrackedFiles", () => {
    const root = mkdtempSync(join(tmpdir(), "scan-"));
    writeFileSync(join(root, ".env.example"), "");
    writeFileSync(join(root, "prod.tfvars"), "");
    spawnSync("git", ["init", "-q"], { cwd: root });
    spawnSync("git", ["add", ".env.example"], { cwd: root });
    expect([...(trackedFiles(root) ?? [])]).toEqual([".env.example"]);
    expect(trackedFiles(join(root, "missing"))).toBeNull();
  });

  it("GivenTheCliForTheBuildStep_WhenRun_ThenTheCheckoutsSecretFilesAreReadDenied", () => {
    const root = mkdtempSync(join(tmpdir(), "scan-"));
    mkdirSync(join(root, "infra"));
    writeFileSync(join(root, "infra/prod.tfvars"), "");
    const out = join(root, "..", `${root.split("/").pop()}-settings.json`);
    const run = spawnSync(
      process.execPath,
      [
        join(import.meta.dirname, "executor-profile.mjs"),
        "--step",
        "build",
        "--root",
        root,
        "--out",
        out,
      ],
      { encoding: "utf8" },
    );
    expect(run.status).toBe(0);
    const { deny } = JSON.parse(readFileSync(out, "utf8")).permissions;
    expect(deny).toContain(`Read(/${root}/infra/prod.tfvars)`);
    expect(deny).toContain(`Edit(/${root}/template/infra/**)`);
    expect(run.stderr).toBe("");
  });
});
