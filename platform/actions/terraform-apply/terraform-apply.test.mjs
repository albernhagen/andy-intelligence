import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  applyRefusal,
  changesIdentity,
  classify,
  decodePlans,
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
      address: "google_cloud_scheduler_job.j",
      type: "google_cloud_scheduler_job",
      change: { actions: before ? ["update"] : ["create"], before, after },
    });
    const sa = (email) => ({ http_target: [{ oidc_token: [{ service_account_email: email }] }] });
    expect(changesIdentity(job(sa("a"), sa("a")))).toBe(false);
    expect(route(classify({ resource_changes: [job(sa("a"), sa("b"))] }))).toBe("approval");
    expect(classify({ resource_changes: [job(null, sa("a"))] }).reasons).toEqual([
      "google_cloud_scheduler_job.j changes the identity it runs as",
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

describe("applyRefusal", () => {
  const safe = classify({ resource_changes: [rc("a.b", "a", ["update"])] });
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
function fakeIo(plans, { env = {}, fail = null, exists = () => false } = {}) {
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
      if (args[0] === "show") return { status: 0, stdout: JSON.stringify(plans[cwd]), stderr: "" };
      if (args[0] === "apply")
        return { status: 0, stdout: "Apply complete! Resources: 1 added.", stderr: "" };
      return { status: 0, stdout: "", stderr: "" };
    },
    exists,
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
        [CP]: { resource_changes: [rc("a.b", "a", ["update"])] },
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
      { [CP]: { resource_changes: [rc("a.b", "a", ["update"])] } },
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
    expect(io.calls.map((c) => c[1])).toEqual(["init", "plan", "show", "apply"]);
    expect(io.outputs.settings).toBe("true");
    expect(io.files.size).toBe(0);
  });

  it("apply stops before applying a changed plan", () => {
    const io = fakeIo(
      { [CP]: { resource_changes: [rc("a.b", "a", ["update"])] } },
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

  it("rejects bad arguments", () => {
    expect(main(["destroy", CP], fakeIo({}))).toBe(2);
    expect(main(["check"], fakeIo({}))).toBe(2);
    expect(main(["check", "../etc"], fakeIo({}))).toBe(2);
  });
});

describe("terraform-apply.yml", () => {
  const wf = readFileSync(join(root, ".github/workflows/terraform-apply.yml"), "utf8");
  const tf = readFileSync(join(root, "infra/bootstrap/main.tf"), "utf8");

  it("is the workflow the apply identities trust, on main", () => {
    expect(tf).toContain(
      'apply_workflow = "${local.repo_full_name}/.github/workflows/terraform-apply.yml@refs/heads/main"',
    );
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
