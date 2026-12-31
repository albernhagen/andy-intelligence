import { describe, expect, it } from "vitest";
import {
  inputProblems,
  PLAN_FILE,
  projectIds,
  riskyChanges,
  setTfvars,
  TERRAFORM_STEPS,
  terraformErrors,
  tfvarsValues,
} from "./deploy-terraform.mjs";
import { DEPLOY_STEPS, runSteps } from "./deploy.mjs";

const ROOT = "/repo";
const INFRA = "/repo/infra";
const CHOICES = { projectId: "widgets-prod", region: "europe-west1" };

const EXAMPLE = [
  "# Copy to terraform.tfvars (gitignored) and fill in real values.",
  'prod_project_id      = "example-prod-000000"',
  'service_name         = "example"',
  'alert_email          = "alerts@example.com"',
  "# prod_budget_usd       = 10",
  "",
].join("\n");

const FILLED = [
  'prod_project_id = "widgets-prod"',
  'region          = "europe-west1"',
  'service_name    = "widgets"',
  'alert_email     = "ops@widgets.test"',
  "",
].join("\n");

/** One `resource_changes` entry of `terraform show -json`. */
const change = (address, type, actions, action_reason) => ({
  address,
  mode: "managed",
  type,
  name: address.split(".").at(-1).replace(/\[.*$/, ""),
  change: { actions, before: {}, after: actions.includes("delete") ? null : {} },
  ...(action_reason ? { action_reason } : {}),
});
const planJson = (...changes) => ({
  format_version: "1.2",
  terraform_version: "1.16.0",
  resource_changes: [
    change('module.prod.google_project_service.apis["run"]', "google_project_service", ["no-op"]),
    change("module.prod.google_service_account.runtime", "google_service_account", ["create"]),
    {
      address: "data.google_project.p",
      mode: "data",
      type: "google_project",
      change: { actions: ["read"] },
    },
    ...changes,
  ],
});

const DESTROY = planJson(
  change(
    "module.prod.google_service_account.preview_runtime",
    "google_service_account",
    ["delete"],
    "delete_because_no_resource_config",
  ),
);
const REPLACE = planJson(
  change(
    "module.prod.google_iam_workload_identity_pool_provider.github",
    "google_iam_workload_identity_pool_provider",
    ["delete", "create"],
    "replace_because_cannot_update",
  ),
);
const COUNT_ZERO = planJson(
  change(
    "module.prod.google_cloud_run_v2_service.preview[0]",
    "google_cloud_run_v2_service",
    ["delete"],
    "delete_because_count_index",
  ),
  change(
    "google_cloud_run_domain_mapping.app[0]",
    "google_cloud_run_domain_mapping",
    ["delete"],
    "delete_because_count_index",
  ),
);
const SAFE = planJson();

/**
 * A fake `io` and the commands the steps run. `files`: the disk; `projects`: ID to lifecycle state
 * (absent: describe fails); `plan`: the JSON `terraform show -json` prints; `planStatus`: the
 * `-detailed-exitcode` plan's exit code; `answers`: what Andy types.
 */
function world({
  files = {},
  projects = {},
  plan = SAFE,
  planStatus = 2,
  answers = [],
  interactive = true,
} = {}) {
  const out = [];
  const calls = [];
  const removed = [];
  const io = {
    interactive,
    exec: (cmd, args, { cwd } = {}) => {
      const line = [cmd, ...args].join(" ");
      calls.push(`${cwd}: ${line}`);
      if (line.startsWith("gcloud projects describe ")) {
        const state = projects[args[2]];
        return state
          ? { status: 0, stdout: `${state}\n`, stderr: "" }
          : { status: 1, stdout: "", stderr: "403" };
      }
      if (line.includes("-detailed-exitcode"))
        return { status: planStatus, stdout: "", stderr: "" };
      if (line === `terraform show -json ${PLAN_FILE}`)
        return { status: 0, stdout: JSON.stringify(plan), stderr: "" };
      if (line === `terraform show -no-color ${PLAN_FILE}`)
        return { status: 0, stdout: "Plan: 1 to add, 1 to change, 0 to destroy.", stderr: "" };
      return { status: 0, stdout: "", stderr: "" };
    },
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
    removeFile: (f) => removed.push(f),
    ensureIgnored: () => {},
    checkLocal: () => {},
  };
  return { io, out, calls, files, removed, text: () => out.join("\n") };
}

const ctxFor = (w) => ({
  root: ROOT,
  cwd: INFRA,
  choices: CHOICES,
  io: w.io,
  run: (cmd, args, opts) => w.io.exec(cmd, args, { ...opts, cwd: INFRA }),
});
const step = (id) => TERRAFORM_STEPS.find((s) => s.id === id);
const root = {
  [`${INFRA}/main.tf`]: "terraform {}\n",
  [`${INFRA}/terraform.tfvars.example`]: EXAMPLE,
};
const ready = (extra = {}) => ({ ...root, [`${INFRA}/terraform.tfvars`]: FILLED, ...extra });
const active = { "widgets-prod": "ACTIVE" };

describe("setTfvars", () => {
  it("GivenAnExistingFile_WhenValuesSet_ThenOnlyThoseChangeAndEveryOtherValueIsKept", () => {
    const text = [
      "# my notes",
      'prod_project_id      = "old-prod" # keep this comment',
      'service_name         = "widgets"',
      "runtime_project_roles = [",
      '  "roles/datastore.user",',
      "]",
      "prod_budget_usd = 25",
      "",
    ].join("\n");
    const merged = setTfvars(text, { prod_project_id: "widgets-prod", region: "europe-west1" });
    expect(merged).toBe(
      [
        "# my notes",
        'prod_project_id      = "widgets-prod" # keep this comment',
        'service_name         = "widgets"',
        "runtime_project_roles = [",
        '  "roles/datastore.user",',
        "]",
        "prod_budget_usd = 25",
        'region = "europe-west1"',
        "",
      ].join("\n"),
    );
  });

  it("GivenCrlfLineEndings_WhenValuesSet_ThenTheyAreKept", () => {
    const merged = setTfvars('a = "1"\r\nprod_project_id = "x"\r\n', {
      prod_project_id: "y",
      region: "r",
    });
    expect(merged).toBe('a = "1"\r\nprod_project_id = "y"\r\nregion = "r"\r\n');
  });

  it("GivenAValueThatIsntAOneLineString_WhenSet_ThenThrowsRatherThanGuess", () => {
    expect(() => setTfvars("region = var.x\n", { region: "r" })).toThrow(/set it by hand/);
  });

  it("GivenACommentedOutKey_WhenSet_ThenTheCommentStaysAndTheValueIsAdded", () => {
    expect(setTfvars('# region = "us-central1"', { region: "r" })).toBe(
      '# region = "us-central1"\nregion = "r"\n',
    );
  });
});

describe("inputProblems", () => {
  it("GivenMissingEmptyAndExampleValues_WhenChecked_ThenNamesEachInput", () => {
    const tfvars = 'prod_project_id = "widgets-prod"\nservice_name = "example"\nalert_email = ""\n';
    expect(inputProblems(EXAMPLE, tfvars)).toEqual([
      'service_name: still the example value "example" from terraform.tfvars.example',
      "alert_email: empty",
    ]);
    expect(inputProblems(EXAMPLE, null)).toEqual([
      "prod_project_id: missing",
      "service_name: missing",
      "alert_email: missing",
    ]);
  });

  it("GivenEveryInputFilled_WhenChecked_ThenNoneAndCommentedOptionalsAreNotRequired", () => {
    expect(inputProblems(EXAMPLE, FILLED)).toEqual([]);
  });

  it("GivenAValueWithATrailingComment_WhenParsed_ThenTheCommentIsDropped", () => {
    expect(tfvarsValues('a = "x # y" # note\nb = 3 // n').get("a")).toBe('"x # y"');
    expect(tfvarsValues("b = 3 // n").get("b")).toBe("3");
  });
});

describe("projectIds", () => {
  it("GivenTheChoiceAndTfvars_WhenListed_ThenEveryProjectIdOnce", () => {
    const tfvars = 'prod_project_id = "widgets-prod"\ndev_project_id = "widgets-dev"\n';
    expect(projectIds(CHOICES, tfvars)).toEqual(["widgets-prod", "widgets-dev"]);
  });
});

describe("riskyChanges", () => {
  it("GivenAPlanWithADestroy_WhenChecked_ThenNamesTheResourceAndWhy", () => {
    expect(riskyChanges(DESTROY)).toEqual([
      "module.prod.google_service_account.preview_runtime: destroy (it is no longer in the config)",
    ]);
  });

  it("GivenAPlanWithAReplace_WhenChecked_ThenNamesTheResource", () => {
    expect(riskyChanges(REPLACE)).toEqual([
      "module.prod.google_iam_workload_identity_pool_provider.github: replace (a changed setting forces a new one)",
    ]);
  });

  it("GivenACountZeroDropOfALiveServiceAndDomain_WhenChecked_ThenCallsThemOut", () => {
    expect(riskyChanges(COUNT_ZERO)).toEqual([
      "module.prod.google_cloud_run_v2_service.preview[0]: destroy, a deployed Cloud Run service (its count no longer includes it)",
      "google_cloud_run_domain_mapping.app[0]: destroy, a domain mapping (its count no longer includes it)",
    ]);
  });

  it("GivenAForget_WhenChecked_ThenNamed", () => {
    const plan = planJson(change("google_storage_bucket.b", "google_storage_bucket", ["forget"]));
    expect(riskyChanges(plan)).toEqual(["google_storage_bucket.b: removed from state (forget)"]);
  });

  it("GivenAnInPlaceChange_WhenChecked_ThenNamedAsDrift", () => {
    const plan = planJson(
      change("module.prod.google_monitoring_alert_policy.p", "google_monitoring_alert_policy", [
        "update",
      ]),
    );
    expect(riskyChanges(plan)).toEqual([
      "module.prod.google_monitoring_alert_policy.p: change in place",
    ]);
  });

  it("GivenOnlyCreatesNoOpsAndReads_WhenChecked_ThenNothing", () => {
    expect(riskyChanges(SAFE)).toEqual([]);
    expect(riskyChanges({})).toEqual([]);
  });
});

describe("the Terraform steps", () => {
  it("GivenARepoWithoutAnInfraRoot_WhenRun_ThenEveryStepIsAlreadyDone", async () => {
    const w = world();
    expect(await runSteps(TERRAFORM_STEPS, { root: ROOT, choices: CHOICES }, w.io)).toBe(0);
    expect(w.calls).toEqual([]);
    expect(DEPLOY_STEPS.map((s) => s.id)).toEqual([
      "gcp-projects",
      "gcp-billing",
      "gcp-apis",
      "state-bucket",
      "tfvars-repo",
      "tfvars-values",
      "tfvars-inputs",
      "projects",
      "terraform-apply",
      "repo-variables",
      "github-apply",
    ]);
  });

  it("GivenCloudRunChoices_WhenValuesStepRuns_ThenBillingEmailAndDevProjectAreSetToo", () => {
    const choices = {
      ...CHOICES,
      devProjectId: "widgets-dev",
      billingAccount: "0A1B2C-3D4E5F-6A7B8C",
      alertEmail: "andy@widgets.test",
    };
    const w = world({ files: ready() });
    const s = step("tfvars-values");
    const ctx = { ...ctxFor(w), choices };
    expect(s.check(ctx)).toContain('billing_account_id isn\'t "0A1B2C-3D4E5F-6A7B8C"');
    s.action(ctx);
    const tfvars = w.files[`${INFRA}/terraform.tfvars`];
    expect(tfvars).toContain('alert_email     = "andy@widgets.test"');
    expect(tfvars).toContain('dev_project_id = "widgets-dev"');
    expect(tfvars).toContain('billing_account_id = "0A1B2C-3D4E5F-6A7B8C"');
    expect(s.check(ctx)).toBe(true);
  });

  it("GivenNoTfvars_WhenValuesStepRuns_ThenStartsFromTheExampleAndSetsTheChoices", async () => {
    const w = world({ files: { ...root } });
    const s = step("tfvars-values");
    expect(s.check(ctxFor(w))).toBe(
      'prod_project_id isn\'t "widgets-prod"; region isn\'t "europe-west1"',
    );
    s.action(ctxFor(w));
    expect(w.files[`${INFRA}/terraform.tfvars`]).toBe(
      EXAMPLE.replace('"example-prod-000000"', '"widgets-prod"') + 'region = "europe-west1"\n',
    );
    expect(s.check(ctxFor(w))).toBe(true);
  });

  it("GivenTfvarsWithAnotherProjectIdAndRegion_WhenValuesStepRuns_ThenTheChoicesWinAndTheRestIsKept", () => {
    const tfvars = FILLED.replace('"widgets-prod"', '"widgts-prod"').replace(
      '"europe-west1"',
      '"us-central1"',
    );
    const w = world({ files: ready({ [`${INFRA}/terraform.tfvars`]: tfvars }) });
    const s = step("tfvars-values");
    expect(s.check(ctxFor(w))).toBe(
      'prod_project_id isn\'t "widgets-prod"; region isn\'t "europe-west1"',
    );
    s.action(ctxFor(w));
    expect(w.files[`${INFRA}/terraform.tfvars`]).toBe(FILLED);
  });

  it("GivenAMissingChosenProject_WhenRun_ThenSaysToFixItInTheChoicesFile", async () => {
    const w = world({ files: ready(), projects: {} });
    expect(await runSteps(TERRAFORM_STEPS, { root: ROOT, choices: CHOICES }, w.io)).toBe(1);
    expect(w.text()).toContain("Fix the chosen project ID in .andy/deploy-choices.json");
  });

  it("GivenAnyRun_WhenTerraformInits_ThenItReconfiguresSoACorrectedBucketDoesNotStopIt", async () => {
    const w = world({ files: ready(), projects: active, planStatus: 0 });
    expect(await runSteps(TERRAFORM_STEPS, { root: ROOT, choices: CHOICES }, w.io)).toBe(0);
    expect(w.calls).toContain(
      `${INFRA}: terraform init -input=false -no-color -reconfigure -backend-config=bucket=widgets-prod-tfstate`,
    );
  });

  it("GivenAnInputStillTheExample_WhenRun_ThenStopsBeforePlanningAndNamesIt", async () => {
    const tfvars = FILLED.replace('"widgets"', '"example"');
    const w = world({
      files: ready({ [`${INFRA}/terraform.tfvars`]: tfvars }),
      interactive: false,
      projects: active,
    });
    expect(await runSteps(TERRAFORM_STEPS, { root: ROOT, choices: CHOICES }, w.io)).toBe(1);
    expect(w.text()).toContain('service_name: still the example value "example"');
    expect(w.calls.some((c) => c.includes("terraform"))).toBe(false);
  });

  it("GivenAProjectThatIsMissingOrNotActive_WhenRun_ThenNamesItAndRunsNoTerraform", async () => {
    const tfvars = `${FILLED}dev_project_id = "widgets-dev"\n`;
    const w = world({
      files: ready({ [`${INFRA}/terraform.tfvars`]: tfvars }),
      projects: { "widgets-prod": "DELETE_REQUESTED" },
    });
    expect(await runSteps(TERRAFORM_STEPS, { root: ROOT, choices: CHOICES }, w.io)).toBe(1);
    expect(w.text()).toContain("widgets-prod: is DELETE_REQUESTED, not ACTIVE");
    expect(w.text()).toContain(
      "widgets-dev: doesn't exist, or the signed-in gcloud account can't see it",
    );
    expect(w.calls.some((c) => c.includes("terraform"))).toBe(false);
  });

  it.each([
    ["a destroy", DESTROY, "preview_runtime: destroy"],
    ["a replace", REPLACE, "github: replace"],
    ["a count-0 drop", COUNT_ZERO, "preview[0]: destroy, a deployed Cloud Run service"],
    [
      "an in-place change",
      planJson(
        change("google_monitoring_alert_policy.p", "google_monitoring_alert_policy", ["update"]),
      ),
      "google_monitoring_alert_policy.p: change in place",
    ],
  ])("GivenAPlanWith%s_WhenRun_ThenStopsNamingItAndAppliesNothing", async (_, plan, named) => {
    const w = world({ files: ready(), projects: active, plan });
    expect(await runSteps(TERRAFORM_STEPS, { root: ROOT, choices: CHOICES }, w.io)).toBe(1);
    expect(w.text()).toContain(named);
    expect(w.text()).toContain("nothing was applied");
    expect(w.text()).toContain("then run deploy again");
    expect(w.calls.some((c) => c.includes("terraform apply"))).toBe(false);
    expect(w.removed).toEqual([`${INFRA}/${PLAN_FILE}`]);
  });

  it("GivenASafePlan_WhenAndyTypesYes_ThenShowsItAndAppliesTheSavedPlan", async () => {
    let applied = false;
    const w = world({ files: ready(), projects: active, answers: ["yes"] });
    let applyOpts;
    const exec = w.io.exec;
    w.io.exec = (cmd, args, opts) => {
      if (args[0] === "apply") {
        applied = true;
        applyOpts = opts;
      }
      if (args.includes("-detailed-exitcode"))
        return { status: applied ? 0 : 2, stdout: "", stderr: "" };
      return exec(cmd, args, opts);
    };
    expect(await runSteps(TERRAFORM_STEPS, { root: ROOT, choices: CHOICES }, w.io)).toBe(0);
    expect(w.text()).toContain("Plan: 1 to add, 1 to change, 0 to destroy.");
    // alert_email is sensitive in the plan, so it and the region are shown before Andy approves.
    expect(w.text()).toContain('Inputs: region = "europe-west1", alert_email = "ops@widgets.test"');
    expect(w.calls).toContain(
      `${INFRA}: terraform init -input=false -no-color -reconfigure -backend-config=bucket=widgets-prod-tfstate`,
    );
    expect(w.calls).toContain(`${INFRA}: terraform apply -input=false -no-color ${PLAN_FILE}`);
    // Apply prints as it runs, not after minutes of silence.
    expect(applyOpts).toMatchObject({ live: true, cwd: INFRA });
    expect(w.removed).toEqual([`${INFRA}/${PLAN_FILE}`]);
  });

  it("GivenASafePlan_WhenAndyDoesNotApprove_ThenNothingIsApplied", async () => {
    for (const [answers, interactive, said] of [
      [["no"], true, "plan not approved"],
      [[], false, "no terminal to approve the plan"],
    ]) {
      const w = world({ files: ready(), projects: active, answers, interactive });
      expect(await runSteps(TERRAFORM_STEPS, { root: ROOT, choices: CHOICES }, w.io)).toBe(1);
      expect(w.text()).toContain(said);
      expect(w.calls.some((c) => c.includes("terraform apply"))).toBe(false);
    }
  });
});

describe("terraformErrors", () => {
  const error = (name, message) =>
    `\nError: ${message}\nDetails:\n[\n  { "reason": "x" }\n]\n, accessNotConfigured\n\n  with ${name},\n  on main.tf line 57, in resource "x" "y":\n  57: resource "x" "y" {\n`;

  it("GivenSeveralErrors_WhenShown_ThenEachNamesItsResourceAndMessageAndSaysToWaitForTheApi", () => {
    const stderr = error("module.prod.a", "IAM API off") + error("module.prod.b[0]", "also off");
    expect(terraformErrors({ stderr, stdout: "" }).split("\n  ")).toEqual([
      "module.prod.a: IAM API off (main.tf line 57)",
      "module.prod.b[0]: also off (main.tf line 57)",
      expect.stringContaining("wait 2 minutes, then run deploy again"),
    ]);
  });

  it("GivenABoxedErrorWithNoResource_WhenShown_ThenTheMessageOnly", () => {
    expect(terraformErrors({ stderr: "╷\n│ Error: No configuration files\n│\n╵\n" })).toBe(
      "No configuration files",
    );
  });

  it("GivenAFailedValidation_WhenShown_ThenTheVariableFileAndReasonToo", () => {
    const stderr = [
      "╷",
      "│ Error: Invalid value for variable",
      "│ ",
      '│   on main.tf line 58, in module "prod":',
      "│   58:   runtime_project_roles = var.runtime_project_roles",
      "│     ├────────────────",
      "│     │ var.runtime_project_roles is list of string with 1 element",
      "│ ",
      "│ Basic roles such as roles/editor are refused.",
      "│ ",
      "│ This was checked by the validation rule at variables.tf:70,3-13.",
      "╵",
    ].join("\n");
    expect(terraformErrors({ stderr })).toBe(
      "Invalid value for variable (main.tf line 58) Basic roles such as roles/editor are refused. This was checked by the validation rule at variables.tf:70,3-13.",
    );
  });

  it("GivenManyErrors_WhenShown_ThenTenAndACount", () => {
    const stderr = Array.from({ length: 12 }, (_, i) => `\nError: e${i}\n`).join("");
    const shown = terraformErrors({ stderr }).split("\n  ");
    expect(shown).toHaveLength(11);
    expect(shown.at(-1)).toBe("and 2 more");
  });

  it("GivenNoErrorBlock_WhenShown_ThenTheLastLines", () => {
    expect(terraformErrors({ stderr: "", stdout: "1\n2\n3\n4\n5\n6" })).toBe(
      "2\n  3\n  4\n  5\n  6",
    );
  });
});
