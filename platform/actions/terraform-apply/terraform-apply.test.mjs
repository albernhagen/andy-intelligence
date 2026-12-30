import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  applyRefusal,
  changesIdentity,
  ALLOWED_PROVIDERS,
  classify,
  configReasons,
  decodePlans,
  disallowedProviders,
  disallowedSelections,
  SAFE_DATA,
  SAFE_TYPES,
  encodePlans,
  errorHeadlines,
  main,
  maskAddress,
  route,
  tfvarsVar,
} from "./terraform-apply.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const rc = (address, type, actions) => ({ address, type, change: { actions } });

describe("classify", () => {
  it("lets adds and in-place updates apply by themselves", () => {
    const r = classify({
      resource_changes: [
        rc("google_cloud_run_v2_service.control_plane", "google_cloud_run_v2_service", ["update"]),
        rc("google_monitoring_alert_policy.x", "google_monitoring_alert_policy", ["create"]),
        rc("google_storage_bucket.y", "google_storage_bucket", ["no-op"]),
        rc("data.google_project.this", "google_project", ["read"]),
      ],
    });
    expect(r.needed).toBe(true);
    expect(r.reasons).toEqual([]);
    expect(route(r)).toBe("auto");
    expect(r.summary).toBe("Plan: 1 to add, 1 to change, 0 to destroy, 0 to replace, 0 to forget.");
    expect(r.lines).toEqual([
      "google_cloud_run_v2_service.control_plane will be updated in-place",
      "google_monitoring_alert_policy.x will be created",
    ]);
  });

  it("sends destroys, replaces and forgets to approval", () => {
    const r = classify({
      resource_changes: [
        rc("google_storage_bucket.a", "google_storage_bucket", ["delete"]),
        rc("google_pubsub_topic.b", "google_pubsub_topic", ["delete", "create"]),
        rc("google_pubsub_topic.c", "google_pubsub_topic", ["create", "delete"]),
        rc("google_pubsub_topic.d", "google_pubsub_topic", ["forget"]),
      ],
    });
    expect(route(r)).toBe("approval");
    expect(r.reasons).toEqual([
      "google_storage_bucket.a destroyed",
      "google_pubsub_topic.b replaced",
      "google_pubsub_topic.c replaced",
      "google_pubsub_topic.d removed from state",
    ]);
    expect(r.summary).toContain("1 to destroy, 2 to replace, 1 to forget");
  });

  it.each([
    "google_project_iam_member",
    "google_service_account_iam_member",
    "google_cloud_run_v2_service_iam_member",
    "google_service_account",
    "google_service_account_key",
    "google_project_iam_custom_role",
    "google_iam_workload_identity_pool_provider",
    "google_storage_bucket_iam_binding",
  ])("sends an access change (%s) to approval, even an add", (type) => {
    const r = classify({ resource_changes: [rc(`${type}.x`, type, ["create"])] });
    expect(route(r)).toBe("approval");
    expect(r.reasons).toEqual([`${type}.x changes access`]);
  });

  it.each(["google_identity_platform_config", "google_firebaserules_release"])(
    "sends a sign-in or rules change (%s) to approval",
    (type) => {
      expect(route(classify({ resource_changes: [rc(`${type}.x`, type, ["update"])] }))).toBe(
        "approval",
      );
    },
  );

  it("sends a change of the identity a resource runs as to approval", () => {
    const job = (before, after) => ({
      address: "google_cloud_run_v2_service.j",
      type: "google_cloud_run_v2_service",
      change: { actions: before ? ["update"] : ["create"], before, after },
    });
    const sa = (email) => ({ http_target: [{ oidc_token: [{ service_account_email: email }] }] });
    expect(changesIdentity(job(sa("a"), sa("a")))).toBe(false);
    expect(route(classify({ resource_changes: [job(sa("a"), sa("b"))] }))).toBe("approval");
    expect(classify({ resource_changes: [job(null, sa("a"))] }).reasons).toEqual([
      "google_cloud_run_v2_service.j changes the identity it runs as",
    ]);
    const plain = job({ schedule: "1" }, { schedule: "2" });
    expect(route(classify({ resource_changes: [plain] }))).toBe("auto");
  });

  it("sends a move to auto and an import to approval", () => {
    const moved = { ...rc("a.new", "a", ["no-op"]), previous_address: "a.old" };
    const r = classify({ resource_changes: [moved] });
    expect(route(r)).toBe("auto");
    expect(r.summary).toMatch(/0 to import, 1 to move\.$/);
    const imp = rc("a.b", "a", ["no-op"]);
    imp.change.importing = { id: "x" };
    expect(classify({ resource_changes: [imp] }).reasons).toEqual(["a.b imported"]);
  });

  it("treats a new runtime settings version as a settings change", () => {
    const settings = (env, extra = {}) =>
      JSON.stringify({
        env: { ALLOWED_EMAILS: "a@b.dev", ...env },
        serviceAccount: "rt",
        ...extra,
      });
    const version = (before, after, actions = ["create", "delete"]) => ({
      address: "google_secret_manager_secret_version.runtime_settings",
      type: "google_secret_manager_secret_version",
      change: {
        actions,
        before: before && { secret_data: before },
        after: after && { secret_data: after },
      },
    });
    const r = classify({
      resource_changes: [version(settings({ PUBLIC_URL: "x" }), settings({ PUBLIC_URL: "y" }))],
    });
    expect(route(r)).toBe("auto");
    for (const after of [
      settings({ ALLOWED_EMAILS: "c@d.dev" }),
      settings({ WATCHDOG_INVOKER_EMAIL: "z" }),
      settings({}, { serviceAccount: "other" }),
      settings({}, { secrets: { K: "s:latest" } }),
      null,
    ]) {
      const changed = classify({ resource_changes: [version(settings({}), after)] });
      expect(changed.reasons).toEqual([
        "google_secret_manager_secret_version.runtime_settings changes access settings",
      ]);
    }
    // Destroy first loses the settings for a moment: that one waits.
    const first = classify({
      resource_changes: [
        rc(
          "google_secret_manager_secret_version.runtime_settings",
          "google_secret_manager_secret_version",
          ["delete", "create"],
        ),
      ],
    });
    expect(route(first)).toBe("approval");
    const other = classify({
      resource_changes: [
        rc("google_secret_manager_secret_version.api_key", "google_secret_manager_secret_version", [
          "create",
          "delete",
        ]),
      ],
    });
    expect(route(other)).toBe("approval");
  });

  it("says when nothing or only outputs change", () => {
    expect(route(classify({ resource_changes: [] }))).toBeNull();
    expect(classify({}).text).toBe("No changes.");
    const out = classify({ output_changes: { url: { actions: ["update"] } } });
    expect(out).toMatchObject({ needed: true, summary: "Only outputs change." });
    expect(route(out)).toBe("auto");
  });

  it("never prints an email in an address", () => {
    const r = classify({
      resource_changes: [rc('google_x.a["me@example.com"]', "google_x", ["create"])],
    });
    expect(r.text).not.toContain("example.com");
    expect(maskAddress('a["x@y.z"].b["plain"]')).toBe('a["..."].b["plain"]');
  });
});

describe("allowlist (AI-1374)", () => {
  it.each(["terraform_data", "null_resource", "google_cloud_scheduler_job", "google_new_thing"])(
    "sends a type outside the allowlist (%s) to approval, even an add",
    (type) => {
      const r = classify({ resource_changes: [rc(`${type}.x`, type, ["create"])] });
      expect(route(r)).toBe("approval");
      expect(r.reasons).toEqual([`${type}.x isn't a type that applies by itself`]);
    },
  );

  it("sends a provisioner or an unknown data source, in the root or a module, to approval", () => {
    const configuration = {
      root_module: {
        resources: [
          { address: "data.google_project.this", mode: "data", type: "google_project" },
          {
            address: "google_pubsub_topic.t",
            mode: "managed",
            type: "google_pubsub_topic",
            provisioners: [{ type: "local-exec" }],
          },
        ],
        module_calls: {
          m: {
            source: "../modules/m",
            module: {
              module_calls: {
                n: {
                  source: "./n",
                  module: {
                    resources: [
                      { address: "data.external.x", mode: "data", type: "external" },
                      {
                        address: "ephemeral.google_service_account_access_token.t",
                        mode: "ephemeral",
                        type: "google_service_account_access_token",
                      },
                    ],
                  },
                },
                r: { source: "github.com/x/y", module: {} },
                pinned: {
                  source: `git::https://github.com/albernhagen/andy-intelligence.git//infra/modules/project-env?ref=${"a".repeat(40)}`,
                  module: {},
                },
                tagged: {
                  source:
                    "git::https://github.com/albernhagen/andy-intelligence.git//infra/modules/project-env?ref=v1.8.0",
                  module: {},
                },
              },
            },
          },
        },
      },
    };
    expect(configReasons(configuration)).toEqual([
      "google_pubsub_topic.t has a provisioner",
      "module.m.module.n.data.external.x isn't a data source that applies by itself",
      "module.m.module.n.ephemeral.google_service_account_access_token.t is a ephemeral resource",
      "module.m.module.r comes from outside this repo",
      "module.m.module.tagged comes from outside this repo",
    ]);
    const r = classify({
      configuration,
      resource_changes: [rc("google_pubsub_topic.u", "google_pubsub_topic", ["update"])],
    });
    expect(route(r)).toBe("approval");
    expect(
      route(classify({ configuration: { root_module: {} }, resource_changes: [] })),
    ).toBeNull();
  });

  it("allows only the Google providers", () => {
    const lock = [...ALLOWED_PROVIDERS, "registry.terraform.io/hashicorp/external"]
      .map((p) => `provider "${p}" {\n  version = "1"\n}`)
      .join("\n");
    expect(disallowedProviders(lock)).toEqual(["registry.terraform.io/hashicorp/external"]);
    expect(disallowedProviders('  provider  "registry.terraform.io/hashicorp/null" {')).toEqual([
      "registry.terraform.io/hashicorp/null",
    ]);
    expect(
      disallowedSelections(
        JSON.stringify({
          provider_selections: {
            "registry.terraform.io/hashicorp/google": "7.0.0",
            "registry.terraform.io/hashicorp/local": "2.0.0",
          },
        }),
      ),
    ).toEqual(["registry.terraform.io/hashicorp/local"]);
    expect(disallowedSelections("nope")).toEqual(["(terraform version gave no JSON)"]);
  });

  it("covers every type the applied roots use: safe, or waiting by design", () => {
    const modules = readdirSync(join(root, "infra/modules")).map((m) => `infra/modules/${m}`);
    const templates = readdirSync(join(root, "template/infra/cloud-run")).map(
      (e) => `template/infra/cloud-run/${e}`,
    );
    const text = ["infra/control-plane", "infra/billing", ...modules, ...templates]
      .flatMap((dir) =>
        readdirSync(join(root, dir))
          .filter((f) => f.endsWith(".tf"))
          .map((f) => readFileSync(join(root, dir, f), "utf8")),
      )
      .join("\n");
    const found = [...text.matchAll(/^\s*(resource|data|ephemeral)\s+"([a-z0-9_]+)"/gm)];
    // Types that wait on purpose: access types (their own reason) and these, which run things.
    const byDesign = new Set([
      "google_cloud_scheduler_job",
      "google_eventarc_trigger",
      // A push subscription signs requests with a service account's OIDC token (AI-1348).
      "google_pubsub_subscription",
      "google_workflows_workflow",
    ]);
    const accessType = (type) =>
      !classify({ resource_changes: [rc(`${type}.x`, type, ["update"])] }).reasons[0]?.endsWith(
        "isn't a type that applies by itself",
      );
    const unsorted = found
      .filter(([, mode, type]) =>
        mode === "data"
          ? !SAFE_DATA.has(type)
          : mode !== "resource" ||
            (!SAFE_TYPES.has(type) && !byDesign.has(type) && !accessType(type)),
      )
      .map(([, mode, type]) => `${mode} ${type}`);
    // A new type here: add it to SAFE_TYPES if it runs no code and mints no identity, else to byDesign.
    expect(unsorted).toEqual([]);
    for (const type of byDesign) expect(SAFE_TYPES.has(type)).toBe(false);
  });
});

describe("applyRefusal", () => {
  const safe = classify({
    resource_changes: [rc("google_pubsub_topic.b", "google_pubsub_topic", ["update"])],
  });
  const risky = classify({ resource_changes: [rc("a.b", "a", ["delete"])] });

  it("applies only the checked plan", () => {
    expect(applyRefusal(safe, safe.digest, true)).toBeNull();
    expect(applyRefusal(risky, risky.digest, false)).toBeNull();
    expect(applyRefusal(safe, classify({}).digest, true)).toMatch(/no longer the one/);
    expect(applyRefusal(safe, undefined, false)).toMatch(/didn't plan this root/);
  });

  it("refuses a plan that needs approval in the job that has none", () => {
    expect(applyRefusal(risky, risky.digest, true)).toMatch(/needs approval/);
  });

  it("tells two masked emails apart", () => {
    const a = classify({ resource_changes: [rc('x.y["a@b.dev"]', "x", ["update"])] });
    const b = classify({ resource_changes: [rc('x.y["c@d.dev"]', "x", ["update"])] });
    expect(a.text).toBe(b.text);
    expect(applyRefusal(b, a.digest, true)).toMatch(/no longer the one/);
  });
});

describe("helpers", () => {
  it("names each root's tfvars secret", () => {
    expect(tfvarsVar("infra/control-plane")).toBe("TFVARS_CONTROL_PLANE");
    expect(tfvarsVar("infra/billing")).toBe("TFVARS_BILLING");
  });

  it("keeps error headlines and drops quoted values", () => {
    const out =
      'noise\n│ Error: bad value "secret-1" for me@example.com\n│ Error: bad value "x" for a@b.c\n';
    expect(errorHeadlines(out)).toEqual(['Error: bad value "..." for ...']);
  });
});

/** A fake terraform: `show` answers with the given plan per root; records every call. */
const GOOGLE_LOCK = 'provider "registry.terraform.io/hashicorp/google" {\n}\n';

const GOOGLE_SELECTED = JSON.stringify({
  provider_selections: { "registry.terraform.io/hashicorp/google": "7.0.0" },
});

function fakeIo(
  plans,
  {
    env = {},
    fail = null,
    exists = () => false,
    lock = GOOGLE_LOCK,
    selected = GOOGLE_SELECTED,
  } = {},
) {
  const calls = [];
  const outputs = {};
  const files = new Map();
  const logs = [];
  return {
    calls,
    outputs,
    files,
    logs,
    env,
    terraform(cwd, args) {
      calls.push([cwd, args[0]]);
      if (fail && fail === args[0]) return { status: 1, stdout: "", stderr: '│ Error: no "v"\n' };
      if (args[0] === "version") return { status: 0, stdout: selected, stderr: "" };
      if (args[0] === "show") return { status: 0, stdout: JSON.stringify(plans[cwd]), stderr: "" };
      if (args[0] === "apply")
        return { status: 0, stdout: "Apply complete! Resources: 1 added.", stderr: "" };
      return { status: 0, stdout: "", stderr: "" };
    },
    exists,
    read: () => lock,
    write: (p, v) => files.set(p, v),
    remove: (p) => files.delete(p),
    tempDir: () => "/tmp/x",
    output: (k, v) => (outputs[k] = v),
    summary: () => {},
    log: (l) => logs.push(l),
  };
}

const CP = "infra/control-plane";
const BILL = "infra/billing";
const env = { TFVARS_CONTROL_PLANE: "a = 1", TFVARS_BILLING: "b = 2" };

describe("main", () => {
  it("check sorts roots into auto and approval and cleans up tfvars", () => {
    const io = fakeIo(
      {
        [CP]: {
          resource_changes: [rc("google_pubsub_topic.b", "google_pubsub_topic", ["update"])],
        },
        [BILL]: { resource_changes: [rc("c.d", "google_project_iam_member", ["create"])] },
      },
      { env },
    );
    expect(main(["check", CP, BILL], io)).toBe(0);
    expect(io.outputs.auto).toBe(CP);
    expect(io.outputs.approval).toBe(BILL);
    expect(Object.keys(decodePlans(io.outputs.plans))).toEqual([CP, BILL]);
    expect(io.outputs.plans).toMatch(/^[A-Za-z0-9+/=]+$/);
    expect(io.files.size).toBe(0);
  });

  it("check still writes the outputs of the roots that planned when one fails", () => {
    const io = fakeIo(
      {
        [CP]: {
          resource_changes: [rc("google_pubsub_topic.b", "google_pubsub_topic", ["update"])],
        },
      },
      { env: { TFVARS_CONTROL_PLANE: "a = 1" } },
    );
    expect(main(["check", CP, BILL], io)).toBe(1);
    expect(io.outputs.auto).toBe(CP);
    expect(Object.keys(decodePlans(io.outputs.plans))).toEqual([CP]);
    expect(io.logs.join("\n")).toMatch(/TFVARS_BILLING[\s\S]*couldn't plan infra\/billing/);
  });

  it("apply applies the approved plan and flags changed settings", () => {
    const data = (url) => JSON.stringify({ env: { PUBLIC_URL: url }, serviceAccount: "rt" });
    const plan = {
      resource_changes: [
        {
          address: "google_secret_manager_secret_version.runtime_settings",
          type: "google_secret_manager_secret_version",
          change: {
            actions: ["create", "delete"],
            before: { secret_data: data("a") },
            after: { secret_data: data("b") },
          },
        },
      ],
    };
    const approved = { [CP]: classify(plan).digest };
    const io = fakeIo({ [CP]: plan }, { env: { ...env, APPROVED_PLANS: encodePlans(approved) } });
    expect(main(["apply", "--auto", CP], io)).toBe(0);
    expect(io.calls.map((c) => c[1])).toEqual(["init", "version", "plan", "show", "apply"]);
    expect(io.outputs.settings).toBe("true");
    expect(io.files.size).toBe(0);
  });

  it("apply stops before applying a changed plan", () => {
    const io = fakeIo(
      {
        [CP]: {
          resource_changes: [rc("google_pubsub_topic.b", "google_pubsub_topic", ["update"])],
        },
      },
      { env: { ...env, APPROVED_PLANS: encodePlans({ [CP]: classify({}).digest }) } },
    );
    expect(main(["apply", CP], io)).toBe(1);
    expect(io.calls.map((c) => c[1])).not.toContain("apply");
    expect(io.logs.join("\n")).toMatch(/no longer the one/);
  });

  it("refuses to run where terraform.tfvars already exists, or without the secret", () => {
    const local = fakeIo({}, { env, exists: () => true });
    expect(main(["check", CP], local)).toBe(1);
    expect(local.calls).toEqual([]);
    const bare = fakeIo({}, { env: {} });
    expect(main(["check", CP], bare)).toBe(1);
    expect(bare.logs.join("\n")).toMatch(/TFVARS_CONTROL_PLANE/);
  });

  it("prints only error headlines when terraform fails", () => {
    const io = fakeIo({}, { env, fail: "plan" });
    expect(main(["check", CP], io)).toBe(1);
    expect(io.logs.join("\n")).toContain('Error: no "..."');
    expect(io.files.size).toBe(0);
  });

  it("stops before init when the lock file names another provider", () => {
    const io = fakeIo(
      {},
      { env, lock: 'provider "registry.terraform.io/hashicorp/external" {\n}\n' },
    );
    expect(main(["check", CP], io)).toBe(1);
    expect(io.calls).toEqual([]);
    expect(io.logs.join("\n")).toMatch(/hashicorp\/external, which may not load here/);
  });

  it("stops with no lock file, an indented provider, or a plugin folder in the checkout", () => {
    for (const opts of [
      { lock: null },
      { lock: '  provider "registry.terraform.io/hashicorp/external" {\n}\n' },
      { exists: (p) => p.endsWith("terraform.d") },
    ]) {
      const io = fakeIo({}, { env, ...opts });
      expect(main(["check", CP], io)).toBe(1);
      expect(io.calls).toEqual([]);
      expect(io.logs.join("\n")).toMatch(/plan and apply it locally/);
    }
  });

  it("stops before plan when init selected another provider", () => {
    const io = fakeIo(
      {},
      {
        env,
        selected: JSON.stringify({
          provider_selections: { "registry.terraform.io/hashicorp/external": "2.0.0" },
        }),
      },
    );
    expect(main(["check", CP], io)).toBe(1);
    expect(io.calls.map(([, a]) => a)).toEqual(["init", "version"]);
  });

  it("doesn't force approval unless FORCE_APPROVAL is exactly true", () => {
    for (const value of ["", "false", "TRUE"]) {
      const io = fakeIo(
        {
          [CP]: {
            resource_changes: [rc("google_pubsub_topic.b", "google_pubsub_topic", ["update"])],
          },
        },
        { env: { ...env, FORCE_APPROVAL: value } },
      );
      expect(main(["check", CP], io)).toBe(0);
      expect(io.outputs).toMatchObject({ auto: CP, approval: "" });
    }
  });

  it("sends every changed root to approval when the push changed the apply code", () => {
    const io = fakeIo(
      {
        [CP]: {
          resource_changes: [rc("google_pubsub_topic.b", "google_pubsub_topic", ["update"])],
        },
        [BILL]: { resource_changes: [] },
      },
      { env: { ...env, FORCE_APPROVAL: "true" } },
    );
    expect(main(["check", CP, BILL], io)).toBe(0);
    expect(io.outputs).toMatchObject({ auto: "", approval: CP });
    // The approval job's plan, with no forced reason, still matches the checked digest.
    const plan = {
      resource_changes: [rc("google_pubsub_topic.b", "google_pubsub_topic", ["update"])],
    };
    expect(decodePlans(io.outputs.plans)[CP]).toBe(classify(plan).digest);
  });

  it("rejects bad arguments", () => {
    expect(main(["destroy", CP], fakeIo({}))).toBe(2);
    expect(main(["check"], fakeIo({}))).toBe(2);
    expect(main(["check", "../etc"], fakeIo({}))).toBe(2);
  });
});

describe.each([
  [".github/workflows/terraform-apply.yml", "infra/bootstrap/main.tf"],
  // AI-1370: the managed projects' caller, trusted by project-env's mappings.
  ["template/.github/workflows/terraform-apply.yml", "infra/modules/project-env/identities.tf"],
])("%s", (file, trustFile) => {
  const wf = readFileSync(join(root, file), "utf8");
  const tf = readFileSync(join(root, trustFile), "utf8");

  it("is the workflow the apply identities trust, on main", () => {
    expect(tf).toMatch(/\/\.github\/workflows\/terraform-apply\.yml@refs\/heads\/main/);
    expect(wf).toMatch(/push:\n {4}branches: \[main\]/);
    expect(wf).not.toMatch(/pull_request/);
  });

  it("applies without approval only in `apply`, and the rest in `apply-approval`", () => {
    expect(wf).toMatch(/terraform-apply:[\s\S]*?environment: apply\n[\s\S]*?auto: "true"/);
    expect(wf).toMatch(/terraform-apply-approval:[\s\S]*?environment: apply-approval /);
  });

  it("names every root it applies in its push paths and passes their tfvars", () => {
    const roots = /ROOTS: (.+)/.exec(wf)[1].split(" ");
    for (const r of roots) {
      expect(wf).toContain(`- "${r}/**"`);
      expect(wf).toContain(`${tfvarsVar(r)}: \${{ secrets.${tfvarsVar(r)} }}`);
    }
  });
});

it("keeps the managed caller's jobs the same as the control plane's", () => {
  // Only the header, the roots, their tfvars and the state bucket may differ (AI-1370).
  const strip = (text) =>
    text
      .slice(text.indexOf("\nconcurrency:"))
      .replace(" && vars.GCP_TF_STATE_BUCKET != ''", "")
      .split("\n")
      .filter((l) => !/TFVARS_|ROOTS:|TF_CLI_ARGS_init|GCP_TF_STATE_BUCKET|^\s*#/.test(l))
      .join("\n");
  const cp = readFileSync(join(root, ".github/workflows/terraform-apply.yml"), "utf8");
  const managed = readFileSync(
    join(root, "template/.github/workflows/terraform-apply.yml"),
    "utf8",
  );
  expect(strip(managed)).toBe(strip(cp));
});
