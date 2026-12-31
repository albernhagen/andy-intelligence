import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  BOOTSTRAP_APIS,
  bucketProblems,
  CLOUD_RUN_FINISH_STEPS,
  CLOUD_RUN_SETUP_STEPS,
  KILL_SWITCH_APIS,
  LIFECYCLE,
  listBillingAccounts,
  repoInputsNeeded,
  serviceNameFor,
  variablesToSet,
} from "./deploy-cloud-run.mjs";
import { answerFor, CHOICES_FILE, ensureChoices, runSteps } from "./deploy.mjs";

const ROOT = "/repo";
const INFRA = "/repo/infra";
const BILLING = "0A1B2C-3D4E5F-6A7B8C";
const PROD = { projectId: "widgets-prod", region: "us-central1", billingAccount: BILLING };
const BOTH = { ...PROD, devProjectId: "widgets-dev" };

const EXAMPLE = [
  "# Copy to terraform.tfvars (gitignored) and fill in real values.",
  'prod_project_id      = "example-prod-000000"',
  'service_name         = "example"',
  'github_repository    = "example-owner/example-app"',
  'github_repository_id = "123456789"',
  "",
].join("\n");
const DEV_EXAMPLE = `dev_project_id = "example-dev-000000"\n${EXAMPLE}`;
const repo = (example = EXAMPLE, extra = {}) => ({
  [`${INFRA}/main.tf`]: "terraform {}\n",
  [`${INFRA}/terraform.tfvars.example`]: example,
  ...extra,
});
const GOOD_BUCKET = {
  uniform_bucket_level_access: true,
  public_access_prevention: "enforced",
  versioning_enabled: true,
  lifecycle_config: LIFECYCLE,
};
const OUTPUT = {
  GCP_PROJECT_ID: "widgets-prod",
  GCP_SERVICE_URL: "https://widgets.run.app",
  GCP_PREVIEW_SERVICE: null,
  DEPLOY_SMOKE_CHECKS: "/health 200\n/ready 200,204",
};

/**
 * A fake Google Cloud and GitHub. `projects`: ID to lifecycle state; `billed`, `apis`: what is on;
 * `bucket`: the state bucket's settings (null: none); `vars`: the repo's variables; `fail`: a
 * command-line prefix whose command exits 1 with that stderr.
 */
function cloud({
  files = repo(),
  projects = {},
  billed = [],
  apis = {},
  bucket = null,
  vars = {},
  output = OUTPUT,
  fail = {},
  answers = [],
} = {}) {
  const out = [];
  const calls = [];
  const removed = [];
  const ignored = [];
  const state = { projects, billed: new Set(billed), apis, bucket, vars, files };
  const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" });
  const exec = (cmd, args) => {
    const line = [cmd, ...args].join(" ");
    calls.push(line);
    const failed = Object.keys(fail).find((p) => line.startsWith(p));
    if (failed) return { status: 1, stdout: "", stderr: fail[failed] };
    const [a, b, c, d] = args;
    const project = args.find((x) => x.startsWith("--project="))?.slice(10);
    if (cmd === "gcloud" && a === "projects" && b === "describe")
      return projects[c] ? ok(`${projects[c]}\n`) : { status: 1, stdout: "", stderr: "403" };
    if (cmd === "gcloud" && a === "projects" && b === "create") {
      projects[c] = "ACTIVE";
      return ok();
    }
    if (cmd === "gcloud" && a === "projects" && b === "list")
      return ok("widgets-prod\nother-app\n");
    if (cmd === "gcloud" && a === "billing" && b === "accounts")
      return ok(`billingAccounts/${BILLING}\tMy Billing Account\n`);
    if (cmd === "gcloud" && a === "auth") return ok("andy@example.test\n");
    if (cmd === "gcloud" && a === "billing" && c === "describe")
      return ok(state.billed.has(d) ? "True\n" : "False\n");
    if (cmd === "gcloud" && a === "billing" && c === "link") {
      state.billed.add(d);
      return ok();
    }
    if (cmd === "gcloud" && a === "services" && b === "list")
      return ok([...(apis[project] ?? [])].join("\n"));
    if (cmd === "gcloud" && a === "services" && b === "enable") {
      apis[project] = [...(apis[project] ?? []), ...args.filter((x) => x.endsWith(".com"))];
      return ok();
    }
    if (cmd === "gcloud" && a === "storage" && c === "describe")
      return state.bucket
        ? ok(JSON.stringify(state.bucket))
        : { status: 1, stdout: "", stderr: "404" };
    if (cmd === "gcloud" && a === "storage" && c === "create") {
      state.bucket = { uniform_bucket_level_access: true, public_access_prevention: "enforced" };
      return ok();
    }
    if (cmd === "gcloud" && a === "storage" && c === "update") {
      const file = args.find((x) => x.startsWith("--lifecycle-file="))?.slice(17);
      state.bucket = {
        ...state.bucket,
        versioning_enabled: true,
        lifecycle_config: JSON.parse(files[file]),
      };
      return ok();
    }
    if (cmd === "gh" && a === "api") return ok("Widgets-Owner/Widgets-App 4242\n");
    if (cmd === "terraform" && a === "output") return ok(JSON.stringify(output));
    if (cmd === "gh" && a === "variable" && b === "list")
      return ok(JSON.stringify(Object.entries(vars).map(([name, value]) => ({ name, value }))));
    if (cmd === "gh" && a === "variable" && b === "set") {
      vars[c] = d.slice("--body=".length);
      return ok();
    }
    return ok();
  };
  const io = {
    interactive: true,
    exec: (cmd, args) => exec(cmd, args),
    ask: async (q) => {
      out.push(q);
      if (answers.length === 0) throw new Error(`unexpected question: ${q}`);
      return answers.shift();
    },
    log: (s) => out.push(s),
    error: (s) => out.push(`ERROR ${s}`),
    readFile: (f) => files[f] ?? null,
    writeFile: (f, text) => {
      files[f] = text;
    },
    removeFile: (f) => {
      removed.push(f);
      delete files[f];
    },
    ensureIgnored: (root, f) => ignored.push(f),
  };
  return { io, out, calls, state, removed, ignored, text: () => out.join("\n") };
}

const changes = (calls) =>
  calls.filter((c) => / (create|link|enable|update|set) /.test(c) && !c.includes("describe"));

describe("the cloud-run setup steps", () => {
  it("GivenNoProject_WhenRun_ThenCreatesItLinksBillingTurnsOnApisMakesTheBucketAndFillsTfvars", async () => {
    const w = cloud();
    expect(await runSteps(CLOUD_RUN_SETUP_STEPS, { root: ROOT, choices: PROD }, w.io)).toBe(0);
    expect(changes(w.calls)).toEqual([
      "gcloud projects create widgets-prod",
      `gcloud billing projects link widgets-prod --billing-account=${BILLING}`,
      `gcloud services enable ${BOOTSTRAP_APIS.join(" ")} --project=widgets-prod`,
      "gcloud storage buckets create gs://widgets-prod-tfstate --project=widgets-prod --location=us-central1 --uniform-bucket-level-access --public-access-prevention",
      "gcloud storage buckets update gs://widgets-prod-tfstate --uniform-bucket-level-access --public-access-prevention --versioning --lifecycle-file=/repo/.andy/state-bucket-lifecycle.json",
    ]);
    expect(bucketProblems(w.state.bucket)).toEqual([]);
    expect(w.removed).toEqual(["/repo/.andy/state-bucket-lifecycle.json"]);
    const tfvars = w.state.files[`${INFRA}/terraform.tfvars`];
    expect(tfvars).toContain('github_repository    = "Widgets-Owner/Widgets-App"');
    expect(tfvars).toContain('github_repository_id = "4242"');
    expect(tfvars).toContain('service_name         = "widgets-app"');
    expect(w.ignored).toContain("infra/terraform.tfvars");
    expect(w.calls).toContain('gh api repos/{owner}/{repo} --jq .full_name + " " + (.id|tostring)');
  });

  it("GivenEveryStepDone_WhenRunAgain_ThenSkipsEachAndChangesNothing", async () => {
    const tfvars = EXAMPLE.replace('"example"', '"widgets"')
      .replace('"example-owner/example-app"', '"o/widgets"')
      .replace('"123456789"', '"42"');
    const w = cloud({
      files: repo(EXAMPLE, { [`${INFRA}/terraform.tfvars`]: tfvars }),
      projects: { "widgets-prod": "ACTIVE" },
      billed: ["widgets-prod"],
      apis: { "widgets-prod": BOOTSTRAP_APIS },
      bucket: GOOD_BUCKET,
    });
    expect(await runSteps(CLOUD_RUN_SETUP_STEPS, { root: ROOT, choices: PROD }, w.io)).toBe(0);
    expect(changes(w.calls)).toEqual([]);
    expect(w.calls.some((c) => c.startsWith("gh api"))).toBe(false);
    expect(w.text().match(/already done/g)).toHaveLength(5);
  });

  it("GivenDevAndProd_WhenRun_ThenCreatesAndLinksBothAndTheBucketOnlyInProd", async () => {
    const w = cloud({ files: repo(DEV_EXAMPLE) });
    expect(await runSteps(CLOUD_RUN_SETUP_STEPS, { root: ROOT, choices: BOTH }, w.io)).toBe(0);
    const made = changes(w.calls);
    expect(made).toContain("gcloud projects create widgets-dev");
    expect(made).toContain(`gcloud billing projects link widgets-dev --billing-account=${BILLING}`);
    expect(made.filter((c) => c.includes("buckets create"))).toEqual([
      expect.stringContaining("gs://widgets-prod-tfstate --project=widgets-prod"),
    ]);
  });

  it("GivenAFailingCommand_WhenRun_ThenStopsAtThatStepPrintsItsErrorAndRunsNothingLater", async () => {
    const w = cloud({ fail: { "gcloud billing projects link": "PERMISSION_DENIED: billing" } });
    expect(await runSteps(CLOUD_RUN_SETUP_STEPS, { root: ROOT, choices: PROD }, w.io)).toBe(1);
    expect(w.text()).toContain("Stopped at [2/5] gcp-billing");
    expect(w.text()).toContain("PERMISSION_DENIED: billing");
    expect(w.calls.some((c) => c.startsWith("gcloud services"))).toBe(false);
  });

  it("GivenAProjectPendingDeletion_WhenRun_ThenStopsSayingHowToRestoreIt", async () => {
    const w = cloud({ projects: { "widgets-prod": "DELETE_REQUESTED" } });
    expect(await runSteps(CLOUD_RUN_SETUP_STEPS, { root: ROOT, choices: PROD }, w.io)).toBe(1);
    expect(w.text()).toContain("gcloud projects undelete widgets-prod");
    expect(w.calls.some((c) => c.startsWith("gcloud projects create"))).toBe(false);
  });

  it("GivenABucketWithoutVersioning_WhenRun_ThenUpdatesItWithoutCreatingAnother", async () => {
    const w = cloud({
      projects: { "widgets-prod": "ACTIVE" },
      billed: ["widgets-prod"],
      apis: { "widgets-prod": BOOTSTRAP_APIS },
      bucket: { uniform_bucket_level_access: true, public_access_prevention: "enforced" },
    });
    const steps = CLOUD_RUN_SETUP_STEPS.filter((s) => s.id === "state-bucket");
    expect(await runSteps(steps, { root: ROOT, choices: PROD }, w.io)).toBe(0);
    expect(steps[0].check({ root: ROOT, choices: PROD, io: w.io, run: w.io.exec })).toBe(true);
    expect(w.calls.some((c) => c.includes("buckets update"))).toBe(true);
    expect(w.calls.some((c) => c.includes("buckets create"))).toBe(false);
  });

  it("GivenAndysOwnServiceName_WhenRepoInputsFilled_ThenItIsKept", async () => {
    const tfvars = EXAMPLE.replace('"example"', '"shop"');
    const w = cloud({ files: repo(EXAMPLE, { [`${INFRA}/terraform.tfvars`]: tfvars }) });
    const steps = CLOUD_RUN_SETUP_STEPS.filter((s) => s.id === "tfvars-repo");
    expect(await runSteps(steps, { root: ROOT, choices: PROD }, w.io)).toBe(0);
    expect(w.state.files[`${INFRA}/terraform.tfvars`]).toContain('service_name         = "shop"');
  });

  it("GivenARepoWithoutAnInfraRoot_WhenRun_ThenEveryStepIsAlreadyDone", async () => {
    const w = cloud({ files: {} });
    const steps = [...CLOUD_RUN_SETUP_STEPS, ...CLOUD_RUN_FINISH_STEPS];
    expect(await runSteps(steps, { root: ROOT, choices: PROD }, w.io)).toBe(0);
    expect(w.calls).toEqual([]);
  });
});

describe("the repo-variables step", () => {
  it("GivenAnApply_WhenRun_ThenSetsEachMissingOrChangedVariableWithItsLinesIntact", async () => {
    const vars = { GCP_PROJECT_ID: "widgets-prod", GCP_SERVICE_URL: "https://old.run.app" };
    const w = cloud({ vars });
    expect(await runSteps(CLOUD_RUN_FINISH_STEPS, { root: ROOT, choices: PROD }, w.io)).toBe(0);
    expect(changes(w.calls)).toEqual([
      "gh variable set GCP_SERVICE_URL --body=https://widgets.run.app",
      "gh variable set DEPLOY_SMOKE_CHECKS --body=/health 200\n/ready 200,204",
    ]);
    expect(vars.DEPLOY_SMOKE_CHECKS).toBe("/health 200\n/ready 200,204");
  });

  it("GivenEveryVariableSet_WhenRunAgain_ThenSetsNothing", async () => {
    const vars = Object.fromEntries(Object.entries(OUTPUT).filter(([, v]) => v !== null));
    const w = cloud({ vars });
    expect(await runSteps(CLOUD_RUN_FINISH_STEPS, { root: ROOT, choices: PROD }, w.io)).toBe(0);
    expect(w.text()).toContain("already done");
    expect(changes(w.calls)).toEqual([]);
  });

  it("GivenAFailingGh_WhenRun_ThenStopsWithItsError", async () => {
    const w = cloud({ fail: { "gh variable set": "HTTP 403" } });
    expect(await runSteps(CLOUD_RUN_FINISH_STEPS, { root: ROOT, choices: PROD }, w.io)).toBe(1);
    expect(w.text()).toContain("HTTP 403");
    expect(w.calls.filter((c) => c.startsWith("gh variable set"))).toHaveLength(1);
  });

  it("GivenAnOutputNameThatIsntAVariableName_WhenChecked_ThenRefused", () => {
    expect(() => variablesToSet({ "--repo": "x" }, new Map())).toThrow(/isn't a variable name/);
  });
});

describe("the cloud-run choices", () => {
  it("GivenACloudRunRepo_WhenAsked_ThenListsProjectsAndBillingFromGcloudAndDefaultsTheEmail", async () => {
    const w = cloud({ files: repo(DEV_EXAMPLE), answers: ["1", "new-widgets-dev", "1", "", ""] });
    const choices = await ensureChoices(w.io, ROOT);
    expect(choices).toEqual({
      projectId: "widgets-prod",
      devProjectId: "new-widgets-dev",
      billingAccount: BILLING,
      region: "us-central1",
      alertEmail: "andy@example.test",
    });
    expect(w.text()).toContain("  1. widgets-prod\n  2. other-app");
    expect(w.text()).toContain(`  1. ${BILLING}  My Billing Account`);
    expect(w.text()).toContain("[andy@example.test]");
    expect(JSON.parse(w.state.files[`${ROOT}/${CHOICES_FILE}`])).toEqual(choices);
  });

  it("GivenAProdOnlyRepo_WhenAsked_ThenDoesNotAskForADevProject", async () => {
    const w = cloud({ answers: ["widgets-prod", BILLING, "", ""] });
    expect(Object.keys(await ensureChoices(w.io, ROOT))).toEqual([
      "projectId",
      "billingAccount",
      "region",
      "alertEmail",
    ]);
  });

  it("GivenGcloudCannotList_WhenAsked_ThenPrintsItsErrorAndTakesATypedAnswer", async () => {
    const w = cloud({
      fail: { "gcloud projects list": "auth expired" },
      answers: ["widgets-prod", BILLING, "", ""],
    });
    const choices = await ensureChoices(w.io, ROOT);
    expect(choices.projectId).toBe("widgets-prod");
    expect(choices.billingAccount).toBe(BILLING);
    expect(w.text()).toContain("auth expired");
    expect(w.text()).toContain("Type the value instead");
  });

  it("GivenAnswers_WhenPicked_ThenANumberPicksABlankTakesTheFallbackTextIsKept", () => {
    const options = [{ value: "a-prod", label: "a-prod" }];
    expect(answerFor("1", options, "")).toBe("a-prod");
    expect(answerFor("2", options, "")).toBe("2");
    expect(answerFor(" ", options, "fb")).toBe("fb");
    expect(answerFor("b-prod", options, "")).toBe("b-prod");
  });

  it("GivenBillingAccountLines_WhenListed_ThenTheIdHasNoPrefix", () => {
    const io = { exec: () => ({ status: 0, stdout: `billingAccounts/${BILLING}\tMain\n` }) };
    expect(listBillingAccounts(io)).toEqual([{ value: BILLING, label: `${BILLING}  Main` }]);
  });
});

describe("the pure parts", () => {
  it("GivenABucketWithoutVersioning_WhenChecked_ThenNamesWhatItLacks", () => {
    const w = cloud({
      bucket: { uniform_bucket_level_access: true, public_access_prevention: "enforced" },
    });
    const s = CLOUD_RUN_SETUP_STEPS.find((x) => x.id === "state-bucket");
    expect(s.check({ root: ROOT, choices: PROD, io: w.io, run: w.io.exec })).toBe(
      "gs://widgets-prod-tfstate lacks versioning, a rule keeping the last 10 old versions",
    );
  });

  it("GivenBuckets_WhenChecked_ThenNamesEachMissingSetting", () => {
    expect(bucketProblems(GOOD_BUCKET)).toEqual([]);
    expect(bucketProblems({})).toEqual([
      "uniform bucket-level access",
      "public access prevention",
      "versioning",
      "a rule keeping the last 10 old versions",
    ]);
    const snake = {
      rule: [{ action: { type: "Delete" }, condition: { is_live: false, num_newer_versions: 10 } }],
    };
    expect(bucketProblems({ ...GOOD_BUCKET, lifecycle_config: snake })).toEqual([]);
  });

  it("GivenRepoNames_WhenMadeServiceNames_ThenTheyFitTheModulesRule", () => {
    expect(serviceNameFor("Widgets_App")).toBe("widgets-app");
    expect(serviceNameFor("a-very-long-repository-name")).toBe("a-very-long-reposi");
    expect(serviceNameFor("9lives")).toBe("lives");
    expect(serviceNameFor("x")).toBeNull();
  });

  it("GivenTfvars_WhenRepoInputsChecked_ThenNamesMissingAndExampleOnes", () => {
    const tfvars = 'service_name = "example"\ngithub_repository = "o/n"\n';
    expect(repoInputsNeeded(EXAMPLE, tfvars)).toEqual(["github_repository_id", "service_name"]);
    expect(repoInputsNeeded(null, tfvars)).toEqual([]);
  });
});

describe("the APIs a new project's first apply uses (AI-1482)", () => {
  const read = (file) => readFileSync(new globalThis.URL(`../../${file}`, import.meta.url), "utf8");
  const ENV = "infra/modules/project-env";
  /** The quoted API names in a piece of Terraform. */
  const apisIn = (text) =>
    [...text.matchAll(/"([^"]*)"/g)].map((m) => m[1]).filter((v) => v.endsWith(".googleapis.com"));

  it("GivenTheTerraformModules_WhenCompared_ThenTheDeployTurnsOnEveryApiTheyEnable", () => {
    const sources = [
      `${ENV}/main.tf`,
      "infra/modules/project-alert-channel/main.tf",
      "template/infra/cloud-run/prod-only/main.tf",
      "template/infra/cloud-run/dev-and-prod/main.tf",
    ];
    // Only the enabling blocks: other text names APIs too (metric types, sign-in endpoints).
    const enabled = sources.flatMap((file) =>
      [...read(file).matchAll(/^resource "google_project_service"[\s\S]*?^}/gm)].flatMap(
        ([block]) => apisIn(block),
      ),
    );
    expect([...new Set(enabled)].sort()).toEqual(
      BOOTSTRAP_APIS.filter((api) => !/^(cloudresourcemanager|serviceusage|storage)\./.test(api)),
    );
  });

  it("GivenTheKillSwitch_WhenItsModuleIsRead_ThenTheTwoListsCoverItsApis", () => {
    const list = /kill_switch_api\s*=\s*\[(.*?)\]/s.exec(
      read("infra/modules/project-budget/kill-switch.tf"),
    )[1];
    const apis = apisIn(list);
    expect(apis.filter((api) => !BOOTSTRAP_APIS.includes(api))).toEqual(KILL_SWITCH_APIS);
  });

  it("GivenTfvarsThatTurnOnTheKillSwitch_WhenRun_ThenItsApisAreTurnedOnToo", async () => {
    const steps = CLOUD_RUN_SETUP_STEPS.filter((s) => s.id === "gcp-apis");
    for (const [value, apis] of [
      ["true", KILL_SWITCH_APIS],
      ["false", []],
    ]) {
      const tfvars = `kill_switch_enabled = ${value} # opt in\n`;
      const w = cloud({
        files: repo(EXAMPLE, { [`${INFRA}/terraform.tfvars`]: tfvars }),
        apis: { "widgets-prod": BOOTSTRAP_APIS },
      });
      expect(await runSteps(steps, { root: ROOT, choices: PROD }, w.io)).toBe(0);
      expect(w.state.apis["widgets-prod"]).toEqual([...BOOTSTRAP_APIS, ...apis]);
    }
  });

  it("GivenEachServiceAccountInProjectEnv_WhenRead_ThenItWaitsForTheApis", () => {
    const accounts = ["identities.tf", "terraform-apply.tf"].flatMap((file) =>
      [...read(`${ENV}/${file}`).matchAll(/^resource "google_service_account" [\s\S]*?^}/gm)].map(
        ([block]) => block,
      ),
    );
    expect(accounts).toHaveLength(7);
    for (const block of accounts)
      expect(block).toContain("depends_on = [google_project_service.apis]");
  });
});
