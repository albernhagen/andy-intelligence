// AI-1360: the apply environment script against a fake GitHub that keeps state between calls.
import { describe, expect, it } from "vitest";
import {
  APPROVAL_ENV,
  AUTO_ENV,
  BILLING_GRANTS,
} from "../platform/baseline/apply-environments.mjs";
import { billingAccount, parseArgs, readTfvars, run } from "./apply-environment.mjs";

const REPO = "o/r";
const ME = { id: 7, login: "andy" };
const FILES = {
  "infra/control-plane/terraform.tfvars": 'allowed_emails = ["a@b.dev"]\nalert_email = "a@b.dev"\n',
  "infra/billing/terraform.tfvars": 'billing_account_id = "01ABCD-23EFGH-45IJKL"\n',
};

function github({ storeReviewer = true } = {}) {
  const s = { envs: {}, vars: {}, writes: [] };
  const ok = (data = {}) => ({ status: 200, data });
  const api = (method, path, body) => {
    if (method !== "GET") s.writes.push(`${method} ${path}`);
    if (path === "user") return ok(ME);
    let m;
    if ((m = /^repos\/o\/r\/environments\/([\w-]+)$/.exec(path))) {
      if (method === "PUT") {
        const e = (s.envs[m[1]] ??= { branches: [{ id: 1, name: "release" }] });
        e.custom = body.deployment_branch_policy.custom_branch_policies;
        e.reviewers = storeReviewer ? body.reviewers.map((r) => r.id) : [];
        return ok();
      }
      const e = s.envs[m[1]];
      if (!e) return { status: 404, data: null };
      return ok({
        deployment_branch_policy: { custom_branch_policies: e.custom },
        protection_rules: e.reviewers.length
          ? [
              {
                type: "required_reviewers",
                reviewers: e.reviewers.map((id) => ({ reviewer: { id } })),
              },
            ]
          : [],
      });
    }
    if (
      (m = /^repos\/o\/r\/environments\/([\w-]+)\/deployment-branch-policies(?:\/(\d+))?$/.exec(
        path,
      ))
    ) {
      const e = s.envs[m[1]];
      if (method === "POST") e.branches.push({ id: e.branches.length + 10, name: body.name });
      if (method === "DELETE") e.branches = e.branches.filter((b) => b.id !== Number(m[2]));
      return ok({ branch_policies: e.branches });
    }
    if ((m = /^repos\/o\/r\/actions\/variables(?:\/(\w+))?$/.exec(path))) {
      if (method === "GET")
        return m[1] in s.vars ? ok({ value: s.vars[m[1]] }) : { status: 404, data: null };
      s.vars[body.name] = body.value;
      return { status: 201, data: null };
    }
    throw new Error(`unexpected ${method} ${path}`);
  };
  return { s, api };
}

function harness({ answers = ["y", "n"], files = FILES, applied = true, gh } = {}) {
  const { s, api } = gh ?? github();
  const secrets = [];
  const grants = [];
  const logs = [];
  let dispatched = false;
  const queue = [...answers];
  const io = {
    log: (l) => logs.push(l),
    ask: async () => queue.shift() ?? "",
    setSecret: (repo, name, value, env) => secrets.push([env, name, value]),
  };
  const steps = {
    applyBootstrap: () => applied,
    bootstrapOutputs: () => ({
      tf_check_service_account: "tf-check@p.iam.gserviceaccount.com",
      tf_apply_service_account: "tf-apply@p.iam.gserviceaccount.com",
    }),
    grantBilling: (account, email, role) => grants.push([account, email, role]),
    dispatch: () => (dispatched = true),
  };
  const read = (p) => files[p] ?? null;
  return { s, secrets, grants, logs, steps, io, api, read, dispatched: () => dispatched };
}

const go = (h) => run({ api: h.api, io: h.io, repo: REPO, read: h.read, steps: h.steps });

describe("apply-env", () => {
  it("sets up both environments, secrets, grants and the switch, in that order", async () => {
    const h = harness();
    expect(await go(h)).toBe(0);
    expect(h.s.envs[AUTO_ENV]).toMatchObject({
      custom: true,
      reviewers: [],
      branches: [{ name: "main" }],
    });
    expect(h.s.envs[APPROVAL_ENV]).toMatchObject({
      reviewers: [ME.id],
      branches: [{ name: "main" }],
    });
    expect(h.secrets.map(([e, n]) => `${e}/${n}`)).toEqual([
      "apply/TFVARS_CONTROL_PLANE",
      "apply/TFVARS_BILLING",
      "apply-approval/TFVARS_CONTROL_PLANE",
      "apply-approval/TFVARS_BILLING",
    ]);
    expect(h.grants).toHaveLength(BILLING_GRANTS.length);
    expect(h.grants[2]).toEqual([
      "01ABCD-23EFGH-45IJKL",
      "tf-apply@p.iam.gserviceaccount.com",
      "roles/billing.costsManager",
    ]);
    expect(h.s.vars).toEqual({
      GCP_TF_CHECK_SA: "tf-check@p.iam.gserviceaccount.com",
      GCP_TF_APPLY_SA: "tf-apply@p.iam.gserviceaccount.com",
    });
    expect(h.s.writes.at(-1)).toMatch(/variables/);
    expect(h.dispatched()).toBe(false);
    expect(h.logs.join("\n")).not.toContain("a@b.dev");
  });

  it("changes nothing unless Andy says yes", async () => {
    const h = harness({ answers: ["n"] });
    expect(await go(h)).toBe(1);
    expect(h.s.writes).toEqual([]);
    expect(h.secrets).toEqual([]);
  });

  it("leaves the workflow off when the bootstrap apply didn't happen", async () => {
    const h = harness({ applied: false });
    expect(await go(h)).toBe(1);
    expect(h.s.vars).toEqual({});
    expect(h.grants).toEqual([]);
  });

  it("stops before any secret when GitHub didn't keep the approval rule", async () => {
    const h = harness({ gh: github({ storeReviewer: false }) });
    await expect(go(h)).rejects.toThrow(/apply-approval as main only with your approval/);
    expect(h.secrets).toEqual([]);
    expect(h.s.vars).toEqual({});
  });

  it("runs the workflow when asked", async () => {
    const h = harness({ answers: ["yes", "y"] });
    expect(await go(h)).toBe(0);
    expect(h.dispatched()).toBe(true);
  });
});

describe("inputs", () => {
  it("refuses a missing file or an example value", () => {
    expect(() => readTfvars(() => null)).toThrow(/control-plane\/terraform.tfvars is missing/);
    const ex = {
      ...FILES,
      "infra/billing/terraform.tfvars": 'billing_account_id = "XXXXXX-XXXXXX-XXXXXX"\n',
    };
    expect(() => readTfvars((p) => ex[p])).toThrow(/example value of billing_account_id/);
  });

  it("reads the billing account ID", () => {
    expect(billingAccount(FILES["infra/billing/terraform.tfvars"])).toBe("01ABCD-23EFGH-45IJKL");
    expect(() => billingAccount("x = 1")).toThrow(/no billing_account_id/);
  });

  it("parses arguments", () => {
    expect(parseArgs([])).toMatchObject({ repo: "albernhagen/andy-intelligence" });
    expect(parseArgs(["a/b"]).repo).toBe("a/b");
    expect(() => parseArgs(["--x"])).toThrow(/unknown argument/);
  });
});
