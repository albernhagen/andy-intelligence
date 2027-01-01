import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  CLI,
  CONFIG_SECTIONS,
  NOT_COMPARED,
  applyCommand,
  checkCommand,
  cliFreshness,
  cliTag,
  configFor,
  configGuard,
  guardSections,
  repoGuard,
  skippedNote,
  repoConfig,
  deployKindFor,
  loadConfig,
  defaultRef,
  manifestAt,
  nextSteps,
  readAt,
  readSource,
  resolveRef,
  parseArgs,
  parseGhResponse,
  repoOfRemote,
} from "./baseline.mjs";
import { pinActions, renderFiles, seedsToWrite } from "./files.mjs";
import {
  ENVIRONMENT_VARIABLES,
  PREFIX,
  PREVIEW_VARIABLES,
  SMOKE_VARIABLE,
} from "../../scripts/cloud-run-caller.mjs";
import { planBaselinePr } from "./plan.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const manifest = JSON.parse(
  readFileSync(path.join(ROOT, "platform/baseline/manifest.json"), "utf8"),
);
const read = (p) => readFileSync(path.join(ROOT, p), "utf8");

describe("manifestAt", () => {
  // A fake source: the older commit has a manifest with one file, the oldest has none.
  const files = { older: { "platform/baseline/manifest.json": '{"managed":[{"path":"a"}]}' } };
  const read = (file, sha) => {
    if (sha === "unknown") throw new Error("read: HTTP 422");
    return files[sha]?.[file] ?? null;
  };
  const current = () => ({ managed: "current" });

  it("GivenOlderCommit_WhenRead_ThenThatCommitsManifest", () => {
    expect(manifestAt("older", read, current)).toEqual({ managed: [{ path: "a" }] });
  });

  it("GivenCommitWithoutManifest_WhenRead_ThenCurrentManifest", () => {
    expect(manifestAt("oldest", read, current)).toEqual({ managed: "current" });
  });

  it("GivenAReadFailure_WhenRead_ThenThrows", () => {
    expect(() => manifestAt("unknown", read, current)).toThrow(/HTTP 422/);
  });
});

describe("GitHub API reads", () => {
  const SHA = "a".repeat(40);
  const stub = (status, data) => {
    const calls = [];
    const api = (method, apiPath) => {
      calls.push(apiPath);
      return { status, data };
    };
    return { api, calls };
  };
  const b64 = (text) => Buffer.from(text).toString("base64");

  it("GivenAFile_WhenRead_ThenDecodedFromTheRef", () => {
    const { api, calls } = stub(200, { content: b64("hello") });
    expect(readSource(".github/workflows/ci.yml", SHA, api)).toBe("hello");
    expect(calls[0]).toBe(
      `repos/albernhagen/andy-intelligence/contents/.github/workflows/ci.yml?ref=${SHA}`,
    );
  });

  it("GivenAMissingFile_WhenRead_ThenNullAndReadAtThrows", () => {
    const { api } = stub(404, {});
    expect(readSource("x.yml", SHA, api)).toBeNull();
    expect(() => readAt(SHA, api)("x.yml")).toThrow("x.yml isn't in");
  });

  it("GivenAnErrorOrNoContent_WhenRead_ThenThrows", () => {
    expect(() => readSource("x", SHA, stub(500, {}).api)).toThrow("HTTP 500");
    expect(() => readSource("big", SHA, stub(200, { content: null }).api)).toThrow("HTTP 200");
  });

  it("GivenABranchWithSlashOrOriginPrefix_WhenResolved_ThenCommitSha", () => {
    const { api, calls } = stub(200, { sha: SHA });
    expect(resolveRef("origin/m1.16/project-baseline", api)).toBe(SHA);
    expect(calls[0]).toBe("repos/albernhagen/andy-intelligence/commits/m1.16%2Fproject-baseline");
  });

  it("GivenAnUnknownRef_WhenResolved_ThenThrowsPushItFirst", () => {
    expect(() => resolveRef("nope", stub(422, {}).api)).toThrow("push it first");
    expect(() => resolveRef("x", stub(200, { sha: "short" }).api)).toThrow("isn't a commit");
  });

  it("GivenThePinnedCli_WhenDefaulted_ThenItsOwnTagElseThrows", () => {
    expect(defaultRef("npx -y github:a/b#v1.3.0")).toBe("v1.3.0");
    expect(cliTag(CLI)).toMatch(/^v\d+\.\d+\.\d+$/);
    expect(() => defaultRef("npx -y github:a/b")).toThrow("pass --ref");
  });
});

describe("npx package (R-AI-409)", () => {
  const pkg = JSON.parse(read("package.json"));

  it("GivenRootPackage_WhenInstalledByNpx_ThenNoInstallHookButTheGuardedPostinstall", () => {
    for (const hook of ["preinstall", "install", "prepare", "prepack", "postpack"])
      expect(pkg.scripts[hook]).toBeUndefined();
    expect(pkg.scripts.postinstall).toBe("node scripts/postinstall.mjs");
    expect(read("scripts/postinstall.mjs")).toMatch(/pnpm-workspace\.yaml/);
  });

  it("GivenPackageFiles_WhenPacked_ThenOnlyTheCliShipsAndNotTheWorkspace", () => {
    expect(pkg.bin).toEqual({ "andy-baseline": "platform/baseline/baseline.mjs" });
    for (const f of pkg.files)
      expect(f).toMatch(/^(platform\/baseline\/|scripts\/(git-env|postinstall)\.mjs$)/);
  });
});

describe("repoOfRemote", () => {
  it("GivenHttpsOrSshRemote_WhenParsed_ThenOwnerRepo", () => {
    expect(repoOfRemote("https://github.com/albernhagen/medi.git\n")).toBe("albernhagen/medi");
    expect(repoOfRemote("git@github.com:albernhagen/medi.git")).toBe("albernhagen/medi");
    expect(repoOfRemote("https://github.com/albernhagen/my.repo")).toBe("albernhagen/my.repo");
  });

  it("GivenANonGitHubRemote_WhenParsed_ThenNull", () => {
    expect(repoOfRemote("https://gitlab.com/a/b.git")).toBeNull();
  });
});

describe("nextSteps", () => {
  it("GivenEverythingDone_WhenListed_ThenNothing", () => {
    expect(nextSteps({ outcome: "pr", token: "set", checked: 0 }, "a/b")).toBeNull();
  });

  it("GivenNoTokenAndDrift_WhenListed_ThenTheTokenCommandAndCheck", () => {
    const text = nextSteps({ outcome: "unchanged", token: "missing", checked: 1 }, "a/b");
    expect(text).toContain(`${CLI} token a/b`);
    expect(text).toContain(`${CLI} check a/b`);
    expect(text).not.toContain("setup-token");
  });

  it("GivenNoEnvironments_WhenListed_ThenSaysTheRepoSecretIsUsed", () => {
    const text = nextSteps(
      { outcome: "pr", token: "set", agent: "unsupported", checked: 0 },
      "a/b",
    );
    expect(text).toContain("no environments");
  });

  it("GivenAPushedRepo_WhenListed_ThenAFirstPr", () => {
    expect(nextSteps({ outcome: "pushed", token: "present", checked: 0 }, "a/b")).toContain(
      "first PR",
    );
  });

  it("GivenTheCli_WhenPrinted_ThenNpxFromGitHub", () => {
    expect(CLI).toMatch(/^npx -y github:albernhagen\/andy-intelligence#v\d+\.\d+\.\d+$/);
  });
});

describe("parseArgs", () => {
  it("GivenToken_WhenParsed_ThenTheTokenCommand", () => {
    expect(parseArgs(["token", "a/b"])).toMatchObject({ command: "token", repo: "a/b" });
  });

  it("GivenDeploy_WhenParsed_ThenTheDeployCommandWithNoArguments", () => {
    expect(parseArgs(["deploy"])).toMatchObject({ command: "deploy", repo: undefined });
    expect(() => parseArgs(["deploy", "a/b"])).toThrow(/deploy takes no arguments/);
    expect(() => parseArgs(["deploy", "--dry-run"])).toThrow(/deploy takes no arguments/);
  });

  it("GivenOnboardWithRef_WhenParsed_ThenOptions", () => {
    expect(parseArgs(["onboard", "albernhagen/scratch", "--ref", "v1.0.0"])).toMatchObject({
      command: "onboard",
      repo: "albernhagen/scratch",
      ref: "v1.0.0",
    });
  });

  it("GivenNoRepoOrRef_WhenParsed_ThenBothLeftForDefaults", () => {
    expect(parseArgs(["onboard"])).toMatchObject({ repo: undefined, ref: undefined });
    expect(parseArgs(["files", "--deploy-kind", "cloud-run"])).toMatchObject({
      repo: undefined,
      deployKind: "cloud-run",
    });
  });

  it("GivenFinishWithoutRef_WhenParsed_ThenError", () => {
    expect(() => parseArgs(["finish", "a/b", "--branch", "baseline/abc1234"])).toThrow(
      "needs --ref",
    );
  });

  it("GivenFinishWithRefAndBaselineBranch_WhenParsed_ThenOptions", () => {
    expect(
      parseArgs(["finish", "a/b", "--ref", "abc1234", "--branch", "baseline/abc1234"]),
    ).toMatchObject({ command: "finish", ref: "abc1234", branch: "baseline/abc1234" });
  });

  it("GivenFinishWithoutABaselineBranch_WhenParsed_ThenError", () => {
    expect(() => parseArgs(["finish", "a/b", "--ref", "abc1234"])).toThrow("--branch");
    expect(() =>
      parseArgs(["finish", "a/b", "--ref", "abc1234", "--branch", "main; rm -rf /"]),
    ).toThrow("--branch");
  });

  it("GivenFilesWithADeployKind_WhenParsed_ThenOptions", () => {
    expect(parseArgs(["files", "a/b", "--ref", "v1", "--deploy-kind", "cloud-run"])).toMatchObject({
      command: "files",
      deployKind: "cloud-run",
    });
  });

  it("GivenAnUnknownDeployKindOrOneOnCheck_WhenParsed_ThenError", () => {
    expect(() => parseArgs(["files", "a/b", "--ref", "v1", "--deploy-kind", "static"])).toThrow(
      "deploy kind must be one of",
    );
    expect(() => parseArgs(["check", "a/b", "--deploy-kind", "cloud-run"])).toThrow(
      "takes no --deploy-kind",
    );
  });

  it("GivenFilesWithEnvironments_WhenParsed_ThenOptions", () => {
    expect(
      parseArgs(["files", "a/b", "--ref", "v1", "--environments", "dev-and-prod"]),
    ).toMatchObject({ environments: "dev-and-prod" });
  });

  it("GivenAnUnknownPolicyOrOneOnFinish_WhenParsed_ThenError", () => {
    expect(() => parseArgs(["files", "a/b", "--ref", "v1", "--environments", "staging"])).toThrow(
      "environments must be one of",
    );
    expect(() =>
      parseArgs([
        "finish",
        "a/b",
        "--ref",
        "abc1234",
        "--branch",
        "baseline/abc1234",
        "--environments",
        "prod-only",
      ]),
    ).toThrow("takes no --environments");
  });

  it("GivenABadRepoOrSection_WhenParsed_ThenError", () => {
    expect(() => parseArgs(["check", "scratch"])).toThrow("owner/name");
    expect(() => parseArgs(["check", "a/b", "--only", "ruleset,secrets"])).toThrow("secrets");
  });
});

describe("deployKindFor", () => {
  it("GivenAFlag_WhenResolved_ThenTheFlagWinsOverTheRecord", () => {
    expect(deployKindFor("none", '{"deployKind":"cloud-run"}')).toBe("none");
  });

  it("GivenNoFlag_WhenResolved_ThenTheRecordElseNone", () => {
    expect(deployKindFor(undefined, '{"deployKind":"cloud-run"}')).toBe("cloud-run");
    expect(deployKindFor(undefined, '{"version":"abc"}')).toBe("none");
    expect(deployKindFor(undefined, null)).toBe("none");
  });

  it("GivenARecordThatIsNotJson_WhenResolved_ThenAsksForTheFlag", () => {
    expect(() => deployKindFor(undefined, "nope")).toThrow("pass --deploy-kind");
  });
});

/**
 * AI-206: M6.17: deploy.yml and release.yml (and AI-207: M6.18: preview.yml) are written only for a
 * `cloud-run` project (ADR-0114),
 * with every andy-intelligence action pinned by SHA.
 */
describe("deploy caller in the platform files", () => {
  const SHA = "f".repeat(40);
  const DEPLOY_FILES = [
    ".github/workflows/deploy.yml",
    ".github/workflows/release.yml",
    ".github/workflows/preview.yml",
  ];
  const render = (deployKind) =>
    renderFiles(manifest, read, { sha: SHA, ref: "v1.0.0", deployKind }).managed;

  it("GivenACloudRunProject_WhenRendered_ThenDeployAndReleaseArePinnedBySha", () => {
    const files = render("cloud-run").filter((f) => DEPLOY_FILES.includes(f.path));
    expect(files.map((f) => f.path)).toEqual(DEPLOY_FILES);
    for (const f of files) {
      const uses = [...f.content.matchAll(/uses:\s+(\S+)/g)].map((m) => m[1]);
      expect(uses.length, f.path).toBeGreaterThan(0);
      for (const u of uses) expect(u, f.path).toMatch(/@[0-9a-f]{40}$/);
      if (!f.path.endsWith("preview.yml")) {
        expect(f.content).toContain(
          `${manifest.source}/platform/actions/cloud-run-safe-deploy@${SHA}`,
        );
      }
      expect(f.content).toContain(
        `${manifest.source}/platform/actions/cloud-run-caller-config@${SHA}`,
      );
    }
  });

  it("GivenACloudRunProject_WhenRendered_ThenPreviewUsesThePinnedPreviewAction", () => {
    const preview = render("cloud-run").find((f) => f.path === ".github/workflows/preview.yml");
    expect(preview.content).toContain(
      `${manifest.source}/platform/actions/cloud-run-preview@${SHA}`,
    );
    expect(preview.content).not.toContain("uses: ./");
  });

  it("GivenACloudRunProject_WhenRendered_ThenTerraformApplyUsesThePinnedActions", () => {
    const wf = render("cloud-run").find((f) => f.path === ".github/workflows/terraform-apply.yml");
    expect(wf.content).toContain(`${manifest.source}/platform/actions/terraform-apply@${SHA}`);
    expect(wf.content).toContain(
      `${manifest.source}/platform/actions/terraform-apply/wait-for-deploy@${SHA}`,
    );
    expect(wf.content).not.toContain("uses: ./");
    // AI-1370: deploy kind `none` (MEDI) never gets it.
    expect(render("none").map((f) => f.path)).not.toContain(
      ".github/workflows/terraform-apply.yml",
    );
  });

  it("GivenADeployKindNoneProject_WhenRendered_ThenNeitherDeployNorRelease", () => {
    const paths = render("none").map((f) => f.path);
    for (const p of DEPLOY_FILES) expect(paths).not.toContain(p);
  });

  it("GivenTheManifest_WhenRead_ThenOnlyTheDeployFilesAndDependabotNeedAKind", () => {
    const kinded = manifest.managed.filter((m) => m.deployKind);
    expect(kinded.map((m) => [m.path, m.deployKind, m.pin])).toEqual([
      [".github/workflows/deploy.yml", "cloud-run", true],
      // AI-1370: applies the seeded infra/ root.
      [".github/workflows/terraform-apply.yml", "cloud-run", true],
      [".github/workflows/release.yml", "cloud-run", true],
      [".github/workflows/preview.yml", "cloud-run", true],
      [".github/workflows/preview-shots.yml", "cloud-run", true],
      // One source per kind (AI-399): `cloud-run` adds the infra/ Terraform root.
      [".github/dependabot.yml", "none", undefined],
      [".github/dependabot.yml", "cloud-run", undefined],
    ]);
  });
});

/**
 * AI-109: M6.22: the deploy scaffold. A `cloud-run` project's platform files PR seeds a template
 * Terraform root in infra/ with one environment (`prod-only`) or two (`dev-and-prod`), each with a
 * budget, its modules pinned by SHA; a `none` project gets none of it.
 */
describe("deploy scaffold in the platform files", () => {
  const SHA = "e".repeat(40);
  const seed = (deployKind, environments) =>
    renderFiles(manifest, read, { sha: SHA, ref: "v1.0.0", deployKind, environments }).seed;
  const file = (files, p) => files.find((f) => f.path === p)?.content ?? "";
  const SCAFFOLD = [
    ".terraform-version",
    "infra/main.tf",
    "infra/variables.tf",
    "infra/outputs.tf",
    "infra/terraform.tfvars.example",
    "infra/tests/plan.tftest.hcl",
  ];
  const repoVariables = (environment, preview) => [
    ...Object.keys(ENVIRONMENT_VARIABLES).map((n) => `${PREFIX[environment]}${n}`),
    ...(preview ? Object.keys(PREVIEW_VARIABLES).map((n) => `${PREFIX[environment]}${n}`) : []),
  ];

  it("GivenDeployKindNone_WhenRendered_ThenNoDeployScaffold", () => {
    const paths = seed("none", "dev-and-prod").map((f) => f.path);
    for (const p of SCAFFOLD) expect(paths).not.toContain(p);
  });

  it("GivenCloudRunProdOnly_WhenRendered_ThenOneEnvironmentWithABudget", () => {
    const files = seed("cloud-run", "prod-only");
    expect(files.map((f) => f.path)).toEqual(expect.arrayContaining(SCAFFOLD));
    const main = file(files, "infra/main.tf");
    expect(main.match(/^module "\w+"/gm)).toEqual(['module "prod"', 'module "prod_budget"']);
  });

  it("GivenCloudRunDevAndProd_WhenRendered_ThenTwoEnvironmentsEachWithABudget", () => {
    const main = file(seed("cloud-run", "dev-and-prod"), "infra/main.tf");
    expect(main.match(/^module "\w+"/gm)).toEqual([
      'module "dev"',
      'module "prod"',
      'module "dev_budget"',
      'module "prod_budget"',
    ]);
  });

  it.each(["prod-only", "dev-and-prod"])(
    "Given%s_WhenRendered_ThenEveryModuleIsPinnedBySha",
    (environments) => {
      const main = file(seed("cloud-run", environments), "infra/main.tf");
      const sources = [...main.matchAll(/^\s*source\s*=\s*"([^"]+)"/gm)]
        .map((m) => m[1])
        .filter((s) => s !== "hashicorp/google");
      expect(sources.length).toBeGreaterThan(0);
      for (const s of sources) {
        expect(s).toMatch(
          new RegExp(
            `^git::https://github.com/${manifest.source}.git//infra/modules/[\\w-]+\\?ref=${SHA}$`,
          ),
        );
      }
    },
  );

  it("GivenProdOnly_WhenRendered_ThenOutputsNameEveryDeployCallerVariable", () => {
    const outputs = file(seed("cloud-run", "prod-only"), "infra/outputs.tf");
    for (const v of [...repoVariables("prod", true), SMOKE_VARIABLE])
      expect(outputs).toMatch(new RegExp(`^\\s+${v}\\s+=`, "m"));
  });

  it("GivenDevAndProd_WhenRendered_ThenOutputsNameEveryDeployCallerVariable", () => {
    const outputs = file(seed("cloud-run", "dev-and-prod"), "infra/outputs.tf");
    for (const v of [
      ...repoVariables("dev", true),
      ...repoVariables("prod", false),
      SMOKE_VARIABLE,
    ])
      expect(outputs).toMatch(new RegExp(`^\\s+${v}\\s+=`, "m"));
  });

  it.each(["prod-only", "dev-and-prod"])(
    "Given%s_WhenRendered_ThenNoRealProjectOrBillingIds",
    (environments) => {
      for (const f of seed("cloud-run", environments).filter((f) => f.path.startsWith("infra/"))) {
        for (const m of f.content.matchAll(/project_id\s*=\s*"([^"]+)"/g))
          expect(m[1], f.path).toMatch(/^example-(dev|prod)-000000$/);
        for (const m of f.content.matchAll(/[0-9A-F]{6}-[0-9A-F]{6}-[0-9A-F]{6}/g))
          expect(m[0], f.path).toBe("000000-000000-000000");
      }
    },
  );
});

describe("parseGhResponse", () => {
  it("GivenHeadersAndJson_WhenParsed_ThenStatusAndData", () => {
    const out = 'HTTP/2.0 200 OK\r\nContent-Type: application/json\r\n\r\n{"enabled":true}';
    expect(parseGhResponse(out)).toEqual({ status: 200, data: { enabled: true } });
  });

  it("GivenNoContent_WhenParsed_ThenNullData", () => {
    expect(parseGhResponse("HTTP/2.0 204 No Content\r\nX: y\r\n\r\n")).toEqual({
      status: 204,
      data: null,
    });
  });

  it("GivenNoStatusLine_WhenParsed_ThenError", () => {
    expect(() => parseGhResponse("", "gh: not logged in")).toThrow("not logged in");
  });
});

describe("baseline consistency", () => {
  it("GivenTheManifest_WhenRead_ThenEverySourceFileExists", () => {
    const entries = [...manifest.managed, ...manifest.lines, ...manifest.seed, ...manifest.starter];
    for (const e of entries) expect(existsSync(path.join(ROOT, e.from)), e.from).toBe(true);
  });

  it("GivenTheManifest_WhenRead_ThenTheDesignFileIsACreateOnlySeed", () => {
    expect(manifest.seed).toContainEqual({ path: "design.md", from: "template/design.md" });
    expect(manifest.managed.map((m) => m.path)).not.toContain("design.md");
    expect(read("template/design.md")).toMatch(/project owner edits this file/);
  });

  it("GivenTheAgentRulesTemplate_WhenRead_ThenUiTicketsFollowTheDesignFile", () => {
    const rules = read("template/AGENTS.md.template");
    expect(rules).toMatch(/changes a UI follows `design\.md`/);
    expect(rules).toMatch(
      /interactive session, ask; an unattended build records the conflict as a deviation/,
    );
  });

  it("GivenTheAgentRulesTemplate_WhenRead_ThenItCarriesTheTokenUseRules", () => {
    const rules = read("template/AGENTS.md.template");
    expect(rules).toMatch(/## Token use/);
    expect(rules).toMatch(/never `cat` a big file/);
    expect(rules).toMatch(/One PR per session/);
    expect(rules).toMatch(/don't re-check on a timer/);
  });

  it("GivenTheAgentRulesTemplate_WhenRead_ThenItCarriesTheTicketFlow", () => {
    const rules = read("template/AGENTS.md.template");
    expect(rules).toMatch(/## Ticket flow/);
    expect(rules).toMatch(/key in the branch \(`<KEY>\/<short-name>`\)/);
    expect(rules).toMatch(/Build only the ticket you were given/);
    expect(rules).toMatch(/Keep unfinished PRs draft/);
  });

  it("GivenPinnedWorkflows_WhenRendered_ThenNoLocalActionsRemain", () => {
    for (const e of manifest.managed.filter((m) => m.pin)) {
      const out = pinActions(read(e.from), {
        source: manifest.source,
        sha: "a".repeat(40),
        ref: "v1.0.0",
      });
      expect(out, e.from).not.toMatch(/uses:\s+\.\//);
    }
  });

  it("GivenTheRulesetForAManagedRepo_WhenComparedWithCallerJobs_ThenEveryRequiredCheckIsAJob", () => {
    const workflows = manifest.managed
      .filter((m) => m.pin)
      .map((m) => read(m.from))
      .join("\n");
    const jobs = new Set([...workflows.matchAll(/^ {2}([\w-]+):\s*$/gm)].map((m) => m[1]));
    const required = requiredChecks(
      configFor(loadConfig(), "albernhagen/managed", manifest.source),
    );
    for (const check of required) expect(jobs.has(check), check).toBe(true);
  });

  it("GivenSourceOnlyChecks_WhenComparedWithThisRepo_ThenEachIsRequiredAndAJobHere", () => {
    const config = loadConfig();
    const workflows = readdirSync(path.join(ROOT, ".github/workflows"))
      .map((f) => read(`.github/workflows/${f}`))
      .join("\n");
    const jobs = new Set([...workflows.matchAll(/^ {2}([\w-]+):\s*$/gm)].map((m) => m[1]));
    expect(config.sourceOnlyChecks.length).toBeGreaterThan(0);
    // AI-945: a check the control plane App posts (task-evals) is pinned to the App, not a job.
    const byApp = new Set(
      config.ruleset.rules
        .find((r) => r.type === "required_status_checks")
        .parameters.required_status_checks.filter(
          (c) => c.integration_id === config.releaseTagAppId,
        )
        .map((c) => c.context),
    );
    // AI-1520: both review checks move to the App together (docs/runbooks/reviews-from-main.md).
    const reviews = ["adversarial-review", "security-review"];
    expect([["task-evals"], [...reviews, "task-evals"]]).toContainEqual([...byApp].sort());
    for (const check of config.sourceOnlyChecks) {
      expect(requiredChecks(config), check).toContain(check);
      expect(jobs.has(check) || byApp.has(check), check).toBe(true);
    }
  });
});

const requiredChecks = (config) =>
  config.ruleset.rules
    .find((r) => r.type === "required_status_checks")
    .parameters.required_status_checks.map((c) => c.context);

describe("repoConfig", () => {
  const app = { actor_id: 7, actor_type: "Integration", bypass_mode: "always" };

  it("GivenTheSource_WhenConfigured_ThenTheAppIdComesFromTheConfig", () => {
    // AI-463: no lookup; a gh login gets 404 for a private App's slug.
    const config = repoConfig(manifest.source, { ...loadConfig(), releaseTagAppId: 7 });
    expect(config.tagCreate.bypass_actors).toContainEqual(app);
  });

  it("GivenTheShippedConfig_WhenConfiguredForTheSource_ThenItNamesAnApp", () => {
    const actors = repoConfig(manifest.source).tagCreate.bypass_actors;
    expect(actors.filter((a) => a.actor_type === "Integration")).toHaveLength(1);
  });

  it("GivenAManagedRepo_WhenConfigured_ThenNoAppBypass", () => {
    const config = repoConfig("albernhagen/managed", { ...loadConfig(), releaseTagAppId: 7 });
    expect(config.tagCreate.bypass_actors.some((a) => a.actor_type === "Integration")).toBe(false);
  });

  it("GivenABadAppId_WhenConfiguredForTheSource_ThenItThrows", () => {
    for (const releaseTagAppId of [undefined, null, "7", 0, -1, 1.5]) {
      expect(() => repoConfig(manifest.source, { ...loadConfig(), releaseTagAppId })).toThrow(
        /release_tag_app_id/,
      );
    }
  });
});

describe("configFor", () => {
  it("GivenTheSourceRepo_WhenConfigured_ThenSourceOnlyChecksStayRequired", () => {
    const config = configFor(loadConfig(), "Albernhagen/Andy-Intelligence", manifest.source);
    expect(requiredChecks(config)).toContain("firestore-suite");
  });

  it("GivenAManagedRepo_WhenConfigured_ThenSourceOnlyChecksAreDroppedAndTheRestKept", () => {
    const base = loadConfig();
    const config = configFor(base, "albernhagen/managed", manifest.source);
    expect(requiredChecks(config)).not.toContain("firestore-suite");
    expect(requiredChecks(config)).toEqual(
      requiredChecks(base).filter((c) => !base.sourceOnlyChecks.includes(c)),
    );
    expect(requiredChecks(base)).toContain("firestore-suite");
  });

  it("GivenAManagedRepoWithoutTheJobs_WhenConfigured_ThenSandboxAndEvalChecksAreNotRequired", () => {
    const evalChecks = ["sandbox-self-test", "task-evals"];
    const base = loadConfig();
    const config = configFor(base, "albernhagen/managed", manifest.source);
    expect(requiredChecks(base)).toEqual(expect.arrayContaining(evalChecks));
    for (const check of evalChecks) expect(requiredChecks(config)).not.toContain(check);
  });

  it("GivenAManagedRepo_WhenConfigured_ThenReleaseNoteAndE2eAreRequiredButNotUiScreenshots", () => {
    // AI-490: release-note and e2e are carried; ui-screenshots is this repo's own.
    const config = configFor(loadConfig(), "albernhagen/managed", manifest.source);
    expect(requiredChecks(config)).toEqual(expect.arrayContaining(["release-note", "e2e"]));
    expect(requiredChecks(config)).not.toContain("ui-screenshots");
  });

  it("GivenTheSourceRepo_WhenConfigured_ThenManagedOnlyChecksAreDropped", () => {
    const base = loadConfig();
    expect(base.managedOnlyChecks).toEqual(["e2e"]);
    for (const tagAppId of [null, 7]) {
      const config = configFor(base, manifest.source, manifest.source, { tagAppId });
      expect(requiredChecks(config)).not.toContain("e2e");
      expect(requiredChecks(config)).toEqual(
        expect.arrayContaining(["release-note", "ui-screenshots"]),
      );
    }
  });
});

/**
 * AI-106: M5.3: the managed-repo caller (ADR-0096). The control plane accepts callbacks and the
 * push grant only from `CLAUDE_EXECUTOR_REF`, so the caller must call exactly that executor.
 */
describe("managed-repo caller", () => {
  const CALLER = "template/.github/workflows/agent-run.yml";
  const executorTs = read("packages/github/src/executor.ts");
  const platformRepo = /PLATFORM_REPO = "([^"]+)"/.exec(executorTs)?.[1];
  const executorRef = `${platformRepo}/.github/workflows/claude-executor.yml@refs/heads/main`;
  const uses = (text) => [...text.matchAll(/^\s+uses:\s+(\S+)/gm)].map((m) => m[1]);
  const withoutComments = (text) =>
    text
      .split("\n")
      .filter((l) => !l.trimStart().startsWith("#"))
      .join("\n");

  it("GivenTheManifest_WhenRead_ThenTheCallerIsAManagedFile", () => {
    expect(manifest.managed).toContainEqual({
      path: ".github/workflows/agent-run.yml",
      from: CALLER,
    });
  });

  it("GivenTheCaller_WhenRead_ThenItCallsTheExecutorTheControlPlaneAccepts", () => {
    expect(executorTs).toContain(
      "export const CLAUDE_EXECUTOR_REF = `${PLATFORM_REPO}/.github/workflows/claude-executor.yml@refs/heads/main`",
    );
    const [only, ...rest] = uses(read(CALLER));
    expect(rest).toEqual([]);
    expect(only.replace(/@main$/, "@refs/heads/main")).toBe(executorRef);
  });

  it("GivenTheCaller_WhenRead_ThenOnlyTheAdrsPermissionsAndInputs", () => {
    const text = read(CALLER);
    expect(text).toMatch(/^permissions: \{\}$/m);
    const jobPermissions = /^ {4}permissions:\n((?: {6}.+\n)+)/m.exec(text)?.[1] ?? "";
    expect(
      jobPermissions
        .split("\n")
        .filter(Boolean)
        .map((l) => l.trim().split(" #")[0]),
    ).toEqual(["contents: read", "id-token: write"]);
    const inputs = /^ {4}inputs:\n((?: {6}.+\n)+)/m.exec(text)?.[1] ?? "";
    expect([...inputs.matchAll(/^ {6}([\w-]+):$/gm)].map((m) => m[1])).toEqual([
      "run_id",
      "credential",
    ]);
  });

  it("GivenTheCaller_WhenRead_ThenItPassesBothCredentialsByNameForTheAgentEnvironment", () => {
    // AI-106: GitHub resolves a passed secret from the executor job's environment (`agent`)
    // first; the caller must still name it, or it reaches the executor empty.
    const text = read(CALLER);
    expect(text).toContain("CLAUDE_CODE_OAUTH_TOKEN: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}");
    expect(text).toContain("ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}");
  });

  it("GivenThisReposCaller_WhenComparedWithTheTemplate_ThenOnlyUsesDiffers", () => {
    const local = withoutComments(read(".github/workflows/agent-run.yml"));
    const template = withoutComments(read(CALLER));
    expect(template.replace(uses(template)[0], "./.github/workflows/claude-executor.yml")).toBe(
      local,
    );
  });
});

/**
 * AI-1521: the managed caller of the reviews started from main (ADR-0773). The control plane starts
 * `REVIEW_DISPATCH_WORKFLOW` and answers only a job that runs `REVIEW_DISPATCH_RUN_REF`.
 */
describe("managed review from main caller", () => {
  const CALLER = "template/.github/workflows/review-dispatch.yml";
  const RUN = ".github/workflows/review-dispatch-run.yml";
  const withoutComments = (text) =>
    text
      .split("\n")
      .filter((l) => !l.trimStart().startsWith("#"))
      .join("\n")
      .trim();

  it("GivenTheManifest_WhenRead_ThenTheCallerIsAManagedFileNamedAsTheControlPlaneStartsIt", () => {
    const gate = read("packages/domain/src/run-gate.ts");
    const workflow = /REVIEW_DISPATCH_WORKFLOW = "([^"]+)"/.exec(gate)?.[1];
    expect(manifest.managed).toContainEqual({
      path: `.github/workflows/${workflow}`,
      from: CALLER,
    });
  });

  it("GivenBothCallers_WhenCompared_ThenTheyCallTheAcceptedRunAndNothingElseDiffers", () => {
    expect(read("apps/api/src/review-dispatch.ts")).toContain(
      `export const REVIEW_DISPATCH_RUN_REF = \`\${PLATFORM_REPO}/${RUN}@refs/heads/main\``,
    );
    const template = withoutComments(read(CALLER));
    const called = `uses: albernhagen/andy-intelligence/${RUN}@main`;
    expect(template.split(called)).toHaveLength(2);
    expect(template.replace(called, `uses: ./${RUN}`)).toBe(
      withoutComments(read(".github/workflows/review-dispatch.yml")),
    );
  });
});

/**
 * AI-491: the managed system security review caller (ADR-0197). The control plane gives the run's
 * `publish` job a repo token only when the caller is `SYSTEM_REVIEW_WORKFLOW` on `main` and the
 * job runs `SYSTEM_REVIEW_RUN_REF`, so the caller must call exactly that workflow.
 */
describe("managed system security review caller", () => {
  const CALLER = "template/.github/workflows/system-security-review.yml";
  const tokenTs = read("apps/api/src/github/token.ts");
  const platformRepo = /PLATFORM_REPO = "([^"]+)"/.exec(
    read("packages/github/src/executor.ts"),
  )?.[1];
  const uses = (text) => [...text.matchAll(/^\s+uses:\s+(\S+)/gm)].map((m) => m[1]);

  it("GivenTheManifest_WhenRead_ThenTheCallerIsAManagedFileNamedAsTheTokenRuleExpects", () => {
    const workflow = /SYSTEM_REVIEW_WORKFLOW = "([^"]+)"/.exec(tokenTs)?.[1];
    expect(workflow).toBe("system-security-review.yml");
    expect(manifest.managed).toContainEqual({
      path: `.github/workflows/${workflow}`,
      from: CALLER,
    });
  });

  it("GivenTheCaller_WhenRead_ThenItCallsTheRunTheControlPlaneAccepts", () => {
    expect(tokenTs).toContain(
      "export const SYSTEM_REVIEW_RUN_REF = `${PLATFORM_REPO}/.github/workflows/system-security-review-run.yml@refs/heads/main`",
    );
    const [only, ...rest] = uses(read(CALLER));
    expect(rest).toEqual([]);
    expect(only.replace(/@main$/, "@refs/heads/main")).toBe(
      `${platformRepo}/.github/workflows/system-security-review-run.yml@refs/heads/main`,
    );
    // This repo's caller runs the same file locally.
    expect(uses(read(".github/workflows/system-security-review.yml"))).toContain(
      "./.github/workflows/system-security-review-run.yml",
    );
  });

  it("GivenTheCaller_WhenRead_ThenOnlyTheRunsPermissionsAndTheReviewToken", () => {
    const text = read(CALLER);
    expect(text).toMatch(/^permissions: \{\}$/m);
    const jobPermissions = /^ {4}permissions:\n((?: {6}.+\n)+)/m.exec(text)?.[1] ?? "";
    expect(
      jobPermissions
        .split("\n")
        .filter(Boolean)
        .map((l) => l.trim().split(" #")[0]),
    ).toEqual(["contents: read", "pull-requests: write", "id-token: write"]);
    expect(text).toContain("CLAUDE_CODE_OAUTH_TOKEN: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}");
    expect(text).not.toContain("secrets: inherit");
  });
});

/** Dependabot by deploy kind (AI-399): a `none` repo gets no entry for a directory it lacks. */
describe("dependabot.yml in the platform files", () => {
  const dependabot = (deployKind) =>
    renderFiles(manifest, read, { sha: "f".repeat(40), ref: "v1.0.0", deployKind }).managed.filter(
      (f) => f.path === ".github/dependabot.yml",
    );
  const body = (text) => text.slice(text.indexOf("version: 2"));

  it("GivenANoneProject_WhenRendered_ThenOneDependabotFileWithNoTerraformOrDocker", () => {
    const files = dependabot("none");
    expect(files).toHaveLength(1);
    expect(files[0].content).toContain("dependency-type: development");
    expect(files[0].content).toContain("dependency-type: production");
    expect(files[0].content).not.toMatch(/package-ecosystem: (terraform|docker)/);
  });

  it("GivenACloudRunProject_WhenRendered_ThenTheNoneEntriesPlusAMonthlyTerraformGroupForInfra", () => {
    const [none] = dependabot("none");
    const files = dependabot("cloud-run");
    expect(files).toHaveLength(1);
    const content = files[0].content;
    expect(content).toContain(body(none.content));
    const terraform = content.slice(content.indexOf("package-ecosystem: terraform"));
    expect(terraform).toContain("directory: /infra");
    expect(terraform).toContain("interval: monthly");
    expect(terraform).toContain('patterns: ["*"]');
    expect(terraform).toContain("default-days: 7");
  });

  it("GivenEitherKind_WhenRendered_ThenActionsAreMonthlyAndNpmWeekly", () => {
    for (const kind of ["none", "cloud-run"]) {
      const [{ content }] = dependabot(kind);
      const actions = content.slice(content.indexOf("package-ecosystem: github-actions"));
      expect(actions.slice(0, actions.indexOf("groups:")), kind).toContain("interval: monthly");
      const npm = content.slice(
        content.indexOf("package-ecosystem: npm"),
        content.indexOf("package-ecosystem: github-actions"),
      );
      expect(npm, kind).toContain("interval: weekly");
    }
  });
});

/**
 * AI-401: a `cloud-run` project starts with a starter Dockerfile (seeded once, like infra/) whose
 * base image is pinned by digest, and its Dependabot file watches it; a `none` project gets neither.
 */
describe("starter Dockerfile in the platform files", () => {
  const SHA = "d".repeat(40);
  const render = (deployKind) =>
    renderFiles(manifest, read, { sha: SHA, ref: "v1.0.0", deployKind });
  const file = (files, p) => files.find((f) => f.path === p)?.content;
  const dockerfile = () => file(render("cloud-run").seed, "Dockerfile") ?? "";
  const dependabot = (deployKind) => file(render(deployKind).managed, ".github/dependabot.yml");

  it("GivenACloudRunProject_WhenRendered_ThenTheSeedHasADockerfileWhoseBaseImagesArePinnedByDigest", () => {
    const froms = [...dockerfile().matchAll(/^FROM\s+(\S+)/gm)].map((m) => m[1]);
    expect(froms.length).toBeGreaterThan(0);
    for (const image of froms) expect(image).toMatch(/^[\w./-]+:[\w.-]+@sha256:[0-9a-f]{64}$/);
  });

  it("GivenACloudRunProject_WhenRendered_ThenTheImageRunsAsTheNonRootNodeUser", () => {
    const users = [...dockerfile().matchAll(/^USER\s+(\S+)/gm)].map((m) => m[1]);
    expect(users.at(-1)).toBe("node");
  });

  it("GivenACloudRunProject_WhenItsDependabotFileIsRendered_ThenAMonthlyDockerEntryWatchesTheRoot", () => {
    const content = dependabot("cloud-run");
    const docker = content.slice(content.indexOf("package-ecosystem: docker"));
    expect(docker).toMatch(/^package-ecosystem: docker\n/);
    expect(docker).toMatch(/^\s+directory: \/$/m);
    expect(docker).toContain("interval: monthly");
    expect(docker).toContain("open-pull-requests-limit: 5");
    expect(docker).toContain("default-days: 7");
    expect(docker).toContain('update-types: ["version-update:semver-major"]');
  });

  it("GivenALaterBaselineRunAndAChangedDockerfile_WhenSeeded_ThenItIsLeftAsItIs", () => {
    const { seed } = render("cloud-run");
    const exists = (p) => p === "Dockerfile";
    const paths = seedsToWrite(seed, exists).map((f) => f.path);
    expect(paths).not.toContain("Dockerfile");
    // A project's own Docker setup gets no seeded .dockerignore next to it (one group).
    expect(paths).not.toContain(".dockerignore");
    const plan = planBaselinePr(
      { ...render("cloud-run"), starter: [] },
      new Map([
        ["package.json", "{}"],
        ["Dockerfile", "FROM scratch\n"],
      ]),
      { source: manifest.source, sha: SHA, ref: "v1.0.0", date: "2026-11-26" },
    );
    expect(plan.files.map((f) => f.path)).not.toContain("Dockerfile");
  });

  it.each([
    ["has its own package.json", { "package.json": "{}" }, true],
    ["is new (gets the starter)", {}, false],
  ])(
    "GivenARepoThat%s_WhenTheAppPlansTheBaselinePr_ThenTheDockerfileNoteSaysSoOnlyForAnOwnApp",
    (_, files, warned) => {
      const plan = planBaselinePr(render("cloud-run"), new Map(Object.entries(files)), {
        source: manifest.source,
        sha: SHA,
        ref: "v1.0.0",
        date: "2026-11-26",
      });
      const note = plan.applied.find((a) => a.path === "Dockerfile")?.note ?? "";
      expect(note).toContain("added (starter file");
      if (warned) expect(note).toContain("edit the install step and `CMD` before the first deploy");
      else expect(note).not.toContain("CMD");
    },
  );

  it("GivenANoneProject_WhenRendered_ThenNeitherADockerfileNorADockerEntry", () => {
    const rendered = render("none");
    const paths = [...rendered.seed, ...rendered.starter].map((f) => f.path);
    for (const p of ["Dockerfile", ".dockerignore", "src/main.ts", "src/server.ts"])
      expect(paths).not.toContain(p);
    expect(dependabot("none")).not.toContain("package-ecosystem: docker");
  });

  it("GivenACloudRunStarter_WhenRendered_ThenTheDockerfileServesItsBuiltEntryOnTheCloudRunPort", () => {
    const starter = render("cloud-run").starter;
    const main = file(starter, "src/main.ts") ?? "";
    const server = file(starter, "src/server.ts") ?? "";
    // project-env sets no container port, so Cloud Run sends PORT (8080 by default); its uptime
    // check and the deploy rollback ask /health for a 2xx.
    expect(main).toContain("process.env.PORT ?? 8080");
    expect(server).toContain('"/health"');
    expect(read("infra/modules/project-env/services.tf")).not.toMatch(/container_port/);
    expect(dockerfile()).toMatch(/^CMD \[.*"dist\/main\.js"\]$/m);
    expect(dockerfile()).toMatch(/^EXPOSE 8080$/m);
    expect(dockerfile()).toMatch(/^RUN pnpm build/m);
  });
});

describe("baseline config guard (AI-603)", () => {
  const record = (extra) =>
    JSON.stringify({ source: "a/b", version: "abc1234", ref: "v1", deployKind: "none", ...extra });
  const off = { state: "off", reason: "not used" };

  it("lets a repo with no record, or one with no deviations, through", () => {
    expect(configGuard(null).configured).toBe(false);
    expect(configGuard(record({})).configured).toBe(false);
    expect(configGuard(record({ overrides: null })).configured).toBe(false);
    expect(configGuard(record({ overrides: { paths: {}, rules: {} } })).configured).toBe(false);
  });

  it("stops on a record with deviations, counting them, never listing them", () => {
    const g = configGuard(
      record({ overrides: { paths: { "a.yml": off }, rules: { "protect-main/x": off } } }),
    );
    expect(g.configured).toBe(true);
    expect(g.why).toContain("records 2 items");
    expect(g.why).not.toContain("a.yml");
    expect(configGuard(record({ overrides: { paths: { "a.yml": off } } })).why).toContain(
      "1 item ",
    );
  });

  it("stops on a record with project required checks (AI-795), counting them", () => {
    const g = configGuard(record({ overrides: { paths: {}, rules: {}, requiredChecks: ["go"] } }));
    expect(g.configured).toBe(true);
    expect(g.why).toBe(".andy/baseline.json records 1 required check of the project's own");
    const both = configGuard(
      record({ overrides: { paths: { "a.yml": off }, rules: {}, requiredChecks: ["go", "x"] } }),
    );
    expect(both.why).toBe(
      ".andy/baseline.json records 1 item this project turned off or keeps local and 2 required checks of the project's own",
    );
    expect(configGuard(record({ overrides: { requiredChecks: "go" } })).configured).toBe(true);
    expect(configGuard(record({ overrides: { requiredChecks: [1] } })).why).toContain("unreadable");
    expect(both.checksOnly).toBeUndefined();
  });

  it("stops when the record can't rule a config out", () => {
    expect(configGuard("{nope").configured).toBe(true);
    expect(configGuard(record({ overrides: "x" })).configured).toBe(true);
    expect(configGuard(record({ overrides: [] })).configured).toBe(true);
    expect(configGuard(record({ overrides: { paths: [] } })).configured).toBe(true);
  });

  it("skips only the sections a config can change", () => {
    const names = [
      "repo",
      "security",
      "actions",
      "labels",
      "ruleset",
      "tags",
      "tag-create",
      "files",
    ];
    expect(guardSections(names, { configured: false })).toEqual({ run: names, skipped: [] });
    expect(guardSections(names, { configured: true, why: "w" })).toEqual({
      run: ["repo", "security", "actions", "labels"],
      skipped: CONFIG_SECTIONS,
    });
    expect(guardSections(["labels", "ruleset"], { configured: true, why: "w" })).toEqual({
      run: ["labels"],
      skipped: ["ruleset"],
    });
  });

  it("reads main's record, and never for the baseline source", () => {
    const reads = [];
    const read = (repo, file) => {
      reads.push(`${repo}:${file}`);
      return record({ overrides: { rules: { "protect-main/x": off } } });
    };
    expect(repoGuard("A/Src", read, "a/src").configured).toBe(false);
    expect(reads).toEqual([]);
    expect(repoGuard("a/managed", read, "a/src").configured).toBe(true);
    expect(reads).toEqual(["a/managed:.andy/baseline.json"]);
  });

  it("says why and where to apply instead", () => {
    expect(skippedNote([], { configured: true, why: "w" })).toBeNull();
    const note = skippedNote(["ruleset", "files"], { configured: true, why: "because" });
    expect(note).toContain("ruleset: skipped (because)\nfiles: skipped (because)");
    expect(note).toContain("Apply settings");
    expect(note).toContain("/settings#baseline");
  });

  it("sends onboard to Apply settings when check skipped, not to fix drift", () => {
    const text = nextSteps({ outcome: "pr", token: "set", checked: NOT_COMPARED }, "a/b");
    expect(text).toContain("Apply settings");
    expect(text).not.toContain("Fix the drift");
  });

  const configured = { configured: true, why: "records 1 item" };
  const refused = () => {
    const calls = [];
    const gh = (method, apiPath) => {
      calls.push(`${method} ${apiPath}`);
      return { status: 403, data: null };
    };
    return { calls, gh };
  };

  it("check of only skipped sections reads nothing and exits not compared, never 0", async () => {
    const { calls, gh } = refused();
    const out = [];
    const code = await checkCommand("a/managed", ["ruleset"], configured, gh, (l) => out.push(l));
    expect(code).toBe(NOT_COMPARED);
    expect(code).not.toBe(0);
    expect(calls).toEqual([]);
    expect(out.join("\n")).toMatch(/^ruleset: skipped \(records 1 item\)$/m);
  });

  it("check still reports the sections it ran, and drift wins over not compared", async () => {
    const out = [];
    const gh = (method, apiPath) =>
      apiPath.includes("/labels/") ? { status: 404, data: null } : { status: 403, data: null };
    const code = await checkCommand("a/managed", ["labels", "ruleset"], configured, gh, (l) =>
      out.push(l),
    );
    expect(out.join("\n")).toMatch(/^labels: drift/m);
    expect(code).toBe(1);
  });

  it("check of a record with only project checks compares the ruleset with them required (AI-795)", async () => {
    const guard = configGuard(
      JSON.stringify({
        version: "abc1234",
        overrides: { paths: {}, rules: {}, requiredChecks: ["check-go"] },
      }),
    );
    expect(guard.checksOnly).toEqual(["check-go"]);
    const live = { id: 7, ...repoConfig("a/managed").ruleset };
    const gh = (method, apiPath) => {
      if (apiPath === "repos/a/managed/rulesets?includes_parents=false")
        return { status: 200, data: [{ id: 7, name: live.name }] };
      if (apiPath === "repos/a/managed/rulesets/7") return { status: 200, data: live };
      return { status: 403, data: null };
    };
    const out = [];
    const code = await checkCommand("a/managed", ["ruleset"], guard, gh, (l) => out.push(l));
    const text = out.join("\n");
    expect(text).toMatch(/^ruleset: drift/m);
    expect(text).toContain("check-go");
    expect(text).not.toContain("skipped");
    expect(code).toBe(1);
    // apply still skips the rulesets on such a repo.
    expect(guardSections(["ruleset"], guard).skipped).toEqual(["ruleset"]);
  });

  it("apply writes nothing to skipped sections and says so", async () => {
    const { calls, gh } = refused();
    const out = [];
    expect(
      await applyCommand("a/managed", true, { guard: configured, gh, log: (l) => out.push(l) }),
    ).toBe(0);
    expect(calls.some((c) => /rulesets|contents/.test(c))).toBe(false);
    expect(out.join("\n")).toContain("tag-create: skipped");
    expect(out.join("\n")).toContain("dry run: nothing changed");
    const wet = refused();
    expect(
      await applyCommand("a/managed", false, { guard: configured, gh: wet.gh, log: () => {} }),
    ).toBe(1);
    expect(wet.calls.some((c) => /rulesets|contents/.test(c))).toBe(false);
    expect(wet.calls.every((c) => c.startsWith("GET "))).toBe(true);
  });
});

describe("cliFreshness (AI-973)", () => {
  const sha = "a".repeat(40);
  const record = JSON.stringify({ version: sha, ref: "main" });
  const base = { source: "o/src", repo: "o/app", tag: "v1.4.0", readRecord: () => record };
  const compare = (status, httpStatus = 200) => {
    const calls = [];
    const api = (method, url) => {
      calls.push(`${method} ${url}`);
      return { status: httpStatus, data: { status } };
    };
    return { api, calls };
  };

  it.each(["ahead", "diverged"])(
    "GivenARecordThatIs%sOfTheCliTag_WhenApplying_ThenItRefusesNamingBoth",
    (status) => {
      const { api, calls } = compare(status);
      const out = cliFreshness({ ...base, api });
      expect(calls).toEqual([`GET repos/o/src/compare/v1.4.0...${sha}`]);
      expect(out.refuse).toContain("v1.4.0");
      expect(out.refuse).toContain("aaaaaaa");
    },
  );

  it.each(["behind", "identical"])("GivenARecord%sTheCliTag_WhenApplying_ThenItRuns", (status) => {
    expect(cliFreshness({ ...base, ...compare(status) })).toEqual({});
  });

  it("GivenNoRecord_WhenApplying_ThenItRunsWithoutComparing", () => {
    const { api, calls } = compare("ahead");
    expect(cliFreshness({ ...base, api, readRecord: () => null })).toEqual({});
    expect(calls).toEqual([]);
  });

  it("GivenTheSourceRepo_WhenApplying_ThenItRunsWithoutComparing", () => {
    const { api, calls } = compare("ahead");
    expect(cliFreshness({ ...base, api, repo: "O/Src" })).toEqual({});
    expect(calls).toEqual([]);
  });

  it.each([
    ["the compare fails", { ...compare("ahead", 404) }],
    ["the CLI pins no tag", { ...compare("ahead"), tag: null }],
    ["the record isn't JSON", { ...compare("ahead"), readRecord: () => "{" }],
    ["the record names no commit", { ...compare("ahead"), readRecord: () => "{}" }],
    [
      "reading the record fails",
      {
        ...compare("ahead"),
        readRecord: () => {
          throw new Error("HTTP 500");
        },
      },
    ],
  ])("GivenThat%s_WhenApplying_ThenItWarnsAndRuns", (_, over) => {
    const out = cliFreshness({ ...base, ...over });
    expect(out.refuse).toBeUndefined();
    expect(out.warn).toBeTruthy();
  });
});
