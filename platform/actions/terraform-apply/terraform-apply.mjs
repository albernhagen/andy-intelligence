#!/usr/bin/env node
// AI-1360 (ADR-0658): plan and apply Terraform roots from GitHub Actions after a merge to main.
//
//   check <root>...  plan each root against what is live; write the job outputs `plans` (root →
//                    plan digest), `auto` and `approval` (space-separated roots that change)
//   apply <root>...  plan each root again and apply it, only if its plan text still equals the
//                    one in APPROVED_PLANS (the check job's `plans`: base64 JSON, root → digest). With --auto it also refuses a
//                    plan that now needs approval. Sets `settings=true` when a root's runtime
//                    settings secret changed, so the caller ships them with a deploy.
//
// Andy's choice (Dec 29): a plan applies by itself unless it destroys, replaces or forgets a
// resource or changes who can do what (an IAM grant, service account, custom role, key or
// identity federation); those wait for his approval in the `apply-approval` environment.
//
// The repo is public, so only counts and resource addresses are printed, never a value. Each
// root's settings come from TFVARS_<ROOT> (the root's folder name, upper case, `-` as `_`),
// written to terraform.tfvars for the run and deleted after.
import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import { scryptSync } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

/** Fixed: the check and apply jobs must get the same digest for the same plan. */
const DIGEST_SALT = "andy-intelligence/terraform-apply/plan-digest";

/**
 * Resource types whose change alters who can do what: these always wait for approval. Sign-in
 * (Identity Platform) and Firestore rules count: they decide who reads what.
 */
const ACCESS_TYPE =
  /(_iam_|_iam$|^google_service_account$|^google_service_account_key$|iam_custom_role|workload_identity|organization_policy|^google_identity_platform_|^google_firebaserules_)/;

/**
 * AI-1374: the only resource types that may apply without approval. None of them runs code at
 * plan or apply or mints an identity; everything else (terraform_data, null_resource, scheduler
 * jobs, workflows, Eventarc triggers, any new type) waits for Andy. Add a type here only when it
 * can't do either.
 */
export const SAFE_TYPES = new Set([
  "google_artifact_registry_repository",
  "google_billing_budget",
  "google_cloud_run_domain_mapping",
  "google_cloud_run_v2_service",
  "google_cloud_tasks_queue",
  "google_firebase_project",
  "google_firebase_web_app",
  "google_firestore_backup_schedule",
  "google_firestore_database",
  "google_firestore_field",
  "google_logging_metric",
  "google_logging_project_exclusion",
  "google_monitoring_alert_policy",
  "google_monitoring_notification_channel",
  "google_monitoring_uptime_check_config",
  "google_project_service",
  "google_pubsub_topic",
  "google_secret_manager_secret",
  "google_secret_manager_secret_version",
]);

/** AI-1374: data sources a root may read with the plan still applying by itself. */
export const SAFE_DATA = new Set(["google_project", "google_firebase_web_app_config"]);

/**
 * AI-1374: the providers a root may load. Checked in the lock file before `terraform init`, so
 * no provider that runs local code (external, null, local, http) loads, even during plan.
 */
export const ALLOWED_PROVIDERS = new Set([
  "registry.terraform.io/hashicorp/google",
  "registry.terraform.io/hashicorp/google-beta",
]);

/** The lock file's providers that aren't allowed. Indented blocks count too. Pure. */
export function disallowedProviders(lockText) {
  const names = [...(lockText ?? "").matchAll(/^\s*provider\s+"([^"]+)"/gm)].map((m) => m[1]);
  return names.filter((n) => !ALLOWED_PROVIDERS.has(n));
}

/** The providers `terraform version -json` says init selected that aren't allowed. Pure. */
export function disallowedSelections(versionJson) {
  let names;
  try {
    names = Object.keys(JSON.parse(versionJson).provider_selections ?? {});
  } catch {
    return ["(terraform version gave no JSON)"];
  }
  return names.filter((n) => !ALLOWED_PROVIDERS.has(n));
}

/** Folders in a root from which Terraform loads provider binaries by itself. */
const LOCAL_PLUGIN_DIRS = ["terraform.d", ".terraform"];

/**
 * A module source in this repo, or a platform module pinned to a commit (a managed project's
 * `git::https://github.com/albernhagen/andy-intelligence.git//infra/modules/X?ref=<sha>`, as the
 * platform files write it, AI-1370): code reviewed where it lives. Anything else (a branch, a tag,
 * another repo, a registry module) is fetched by init from outside review.
 */
const LOCAL_SOURCE =
  /^(\.\.?\/|git::https:\/\/github\.com\/albernhagen\/andy-intelligence\.git\/\/infra\/modules\/[\w-]+\?ref=[0-9a-f]{40}$)/;

/** Why one configured resource needs approval, or null. Pure. */
function resourceConfigReason(r, at) {
  if ((r.provisioners ?? []).length > 0) return `${at} has a provisioner`;
  if (r.mode === "data")
    return SAFE_DATA.has(r.type) ? null : `${at} isn't a data source that applies by itself`;
  // Ephemeral resources (and any later mode) run at plan and apply, outside the allowlists.
  return r.mode === "managed" ? null : `${at} is a ${r.mode ?? "unknown"} resource`;
}

/**
 * Why the configuration needs approval, whatever changes: a provisioner (runs local code at
 * apply), a data source outside SAFE_DATA, an ephemeral resource, or a module from outside this
 * repo, in the root or any module. Pure.
 */
export function configReasons(configuration) {
  const out = [];
  const walk = (mod, prefix) => {
    for (const r of mod?.resources ?? []) {
      const reason = resourceConfigReason(r, `${prefix}${r.address ?? `${r.type}.${r.name}`}`);
      if (reason) out.push(reason);
    }
    for (const [name, call] of Object.entries(mod?.module_calls ?? {})) {
      if (!LOCAL_SOURCE.test(call.source ?? ""))
        out.push(`${prefix}module.${name} comes from outside this repo`);
      walk(call.module, `${prefix}module.${name}.`);
    }
  };
  walk(configuration?.root_module, "");
  return out.sort();
}

/** A field naming the identity a resource runs as or signs tokens with. */
const IDENTITY_FIELD = /^(service_account(_email|_name)?|serviceAccount)$/;

/** The runtime settings that decide access: who may sign in, which identities and secrets. */
const ACCESS_SETTING =
  /^(env\.ALLOWED_EMAILS|env\.[A-Z_]*_INVOKER_EMAIL|serviceAccount|secrets(\..*)?)$/;

/** Every value under a key `match` accepts, as `path=value` lines, sorted. Pure. */
export function collect(value, match, path = "") {
  const out = [];
  const walk = (v, p, key) => {
    if (key !== null && match(key, p)) out.push(`${p}=${JSON.stringify(v ?? null)}`);
    else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${p}[${i}]`, null));
    else if (v && typeof v === "object")
      for (const [k, x] of Object.entries(v)) walk(x, p ? `${p}.${k}` : k, k);
  };
  walk(value, path, null);
  return out.sort();
}

/** Whether a change sets or changes the identity a resource runs as. Pure; prints nothing. */
export function changesIdentity(rc) {
  const pick = (v) => collect(v, (k) => IDENTITY_FIELD.test(k));
  return pick(rc.change?.before).join("\n") !== pick(rc.change?.after).join("\n");
}

/** The access-deciding runtime settings in a settings secret's `secret_data`; null if unreadable. */
function accessSettings(data) {
  try {
    return collect(JSON.parse(data), (_, p) => ACCESS_SETTING.test(p)).join("\n");
  } catch {
    return null;
  }
}

/**
 * A settings secret's new version, made before the old one goes (create_before_destroy): a
 * settings change, not a loss, so it applies by itself like an update.
 */
export function settingsVersion(rc) {
  const actions = rc.change?.actions ?? [];
  return (
    rc.type === "google_secret_manager_secret_version" &&
    /(^|\.)runtime_settings(\[|$)/.test(rc.address ?? "") &&
    actions.length === 2 &&
    actions[0] === "create" &&
    actions[1] === "delete"
  );
}

/**
 * Whether a settings version change alters who may sign in, the runtime identity, the invoker
 * identities or which secrets it reads. Unreadable before or after counts as a change.
 */
export function settingsChangeAccess(rc) {
  const before = accessSettings(rc.change?.before?.secret_data);
  const after = accessSettings(rc.change?.after?.secret_data);
  return before === null || after === null || before !== after;
}

/** A key in an address can be an email (google_x.a["me@example.com"]): never print it. */
export function maskAddress(address) {
  return address.replace(/"[^"]*@[^"]*"/g, '"..."');
}

/** The env var that holds a root's terraform.tfvars text. */
export function tfvarsVar(root) {
  return `TFVARS_${basename(root)
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "_")}`;
}

/** What one resource change does, in Terraform's words; null for a no-op or a read. */
function verb(actions, rc = {}) {
  const a = [...actions].sort().join(",");
  if (a === "no-op" && rc.change?.importing) return "imported";
  if (a === "no-op" && rc.previous_address) return "moved";
  if (a === "create") return "created";
  if (a === "update") return "updated in-place";
  if (a === "delete") return "destroyed";
  if (a === "create,delete") return "replaced";
  if (a === "forget") return "removed from state";
  if (a === "create,forget") return "replaced (old copy kept)";
  return null; // no-op, read
}

const COUNT_KEY = {
  created: "add",
  "updated in-place": "change",
  destroyed: "destroy",
  replaced: "replace",
  "replaced (old copy kept)": "replace",
  "removed from state": "forget",
  imported: "import",
  moved: "move",
};

/** Why one change needs approval, or null when it may apply by itself. Pure. */
function approvalReason(rc, address, what) {
  if (settingsVersion(rc))
    return settingsChangeAccess(rc) ? `${address} changes access settings` : null;
  if (what === "moved") return null; // state only
  if (what !== "created" && what !== "updated in-place") return `${address} ${what}`;
  if (rc.change?.importing) return `${address} imported`;
  if (ACCESS_TYPE.test(rc.type ?? "")) return `${address} changes access`;
  if (changesIdentity(rc)) return `${address} changes the identity it runs as`;
  if (!SAFE_TYPES.has(rc.type)) return `${address} isn't a type that applies by itself`;
  return null;
}

/**
 * The plan's changes from `terraform show -json`: counts, one line per changed resource, and why
 * it needs approval (empty when it may apply by itself). Pure; reads only addresses, types and
 * actions, never values.
 */
export function classify(plan) {
  const counts = { add: 0, change: 0, destroy: 0, replace: 0, forget: 0, import: 0, move: 0 };
  const lines = [];
  const full = [];
  const reasons = [];
  for (const rc of plan.resource_changes ?? []) {
    const what = verb(rc.change?.actions ?? [], rc);
    if (!what) continue;
    const address = maskAddress(rc.address ?? "?");
    lines.push(`${address} will be ${what}`);
    full.push(`${rc.previous_address ?? ""}>${rc.address} ${what}`);
    counts[COUNT_KEY[what]]++;
    const reason = approvalReason(rc, address, what);
    if (reason) reasons.push(reason);
  }
  reasons.push(...configReasons(plan.configuration));
  const outputs = Object.values(plan.output_changes ?? {}).some(
    (o) => !(o.actions ?? []).every((x) => x === "no-op"),
  );
  const resources = lines.length > 0;
  let summary = "No changes.";
  if (resources)
    summary =
      `Plan: ${counts.add} to add, ${counts.change} to change, ${counts.destroy} to destroy, ${counts.replace} to replace, ${counts.forget} to forget` +
      (counts.import || counts.move
        ? `, ${counts.import} to import, ${counts.move} to move.`
        : ".");
  else if (outputs) summary = "Only outputs change.";
  lines.sort();
  full.sort();
  const text = [summary, ...lines].join("\n");
  return {
    needed: resources || outputs,
    summary,
    lines,
    reasons,
    text,
    // Compared, never printed: the masked text alone can't tell two emails in an address apart.
    // scrypt, not a plain hash: an address can hold an email, and the digest leaves the runner
    // as a job output, so it must not be cheap to match against guesses.
    digest: scryptSync([summary, ...full, ...reasons].join("\n"), DIGEST_SALT, 32).toString("hex"),
  };
}

/** Which job a checked root goes to: `approval`, `auto`, or null when nothing changes. Pure. */
export function route(result) {
  if (!result.needed) return null;
  return result.reasons.length > 0 ? "approval" : "auto";
}

/**
 * Whether the apply job may apply a fresh plan: it must equal the checked one, and in the `auto`
 * job still need no approval. Returns null when it may, else the reason. Pure.
 */
export function applyRefusal(result, approved, auto) {
  if (approved === undefined) return "the check job didn't plan this root, so nothing was applied";
  if (result.digest !== approved)
    return "the plan is no longer the one the check job showed, so nothing was applied. Run Terraform apply again to see the new one";
  if (auto && result.reasons.length > 0)
    return `the plan now needs approval (${result.reasons.join("; ")}), so nothing was applied`;
  return null;
}

/** Terraform's one-line error headlines, without what they quote (that can be a value). Pure. */
export function errorHeadlines(output) {
  return [
    ...new Set(
      output
        .split("\n")
        .filter((l) => /^(│ )?Error: /.test(l))
        .map((l) =>
          l
            .replace(/^│ /, "")
            .replace(/"[^"]*"/g, '"..."')
            .replace(/[^ ]+@[^ ]+/g, "..."),
        ),
    ),
  ].slice(0, 20);
}

function markdown(root, mode, result) {
  const out = [`### Terraform ${mode}: ${root}`, "", result.summary];
  if (result.lines.length) out.push("", "```text", ...result.lines, "```");
  if (result.reasons.length) {
    out.push(
      "",
      "**Waits for approval** (destroys, replaces or changes access):",
      ...result.reasons.map((r) => `- ${r}`),
    );
  }
  return out.join("\n") + "\n";
}

/** The real side: terraform, files, GitHub's output files. Tests pass their own. */
export function realIo(env = process.env) {
  return {
    env,
    terraform(cwd, args) {
      const r = spawnSync(env.TERRAFORM || "terraform", args, {
        cwd,
        encoding: "utf8",
        maxBuffer: 256 * 1024 * 1024,
      });
      if (r.error) throw new Error(`terraform: ${r.error.message}`);
      return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
    },
    exists: existsSync,
    read: (p) => (existsSync(p) ? readFileSync(p, "utf8") : null),
    write: writeFileSync,
    remove: (p) => rmSync(p, { force: true, recursive: true }),
    tempDir: () => mkdtempSync(join(tmpdir(), "tf-apply-")),
    output(name, value) {
      const f = env.GITHUB_OUTPUT;
      if (!f) return;
      appendFileSync(f, `${name}<<TF_APPLY_EOF\n${value}\nTF_APPLY_EOF\n`);
    },
    summary(text) {
      if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, text);
    },
    log: (line) => console.log(line),
  };
}

class Stop extends Error {}

/** Writes the root's terraform.tfvars, plans it and returns the classified plan. */
function planRoot(io, root, mode, tmp) {
  const varName = tfvarsVar(root);
  const tfvars = io.env[varName];
  if (!tfvars) throw new Stop(`${root}: this environment has no ${varName} secret`);
  const file = join(root, "terraform.tfvars");
  // On a laptop this would replace the real settings.
  if (io.exists(file)) throw new Stop(`${root}: terraform.tfvars exists; this runs in CI only`);
  io.write(file, tfvars.endsWith("\n") ? tfvars : `${tfvars}\n`);
  const planFile = join(tmp, `${basename(root)}.tfplan`);
  const run = (args, what) => {
    const r = io.terraform(root, args);
    if (r.status !== 0) {
      for (const h of errorHeadlines(`${r.stdout}\n${r.stderr}`)) io.log(`::error::${root}: ${h}`);
      throw new Stop(`${root}: terraform ${what} failed`);
    }
    return r;
  };
  const local = `which may not load here; plan and apply it locally`;
  const lockText = io.read(join(root, ".terraform.lock.hcl"));
  if (lockText === null) throw new Stop(`${root}: there is no .terraform.lock.hcl; ${local}`);
  const providers = disallowedProviders(lockText);
  if (providers.length)
    throw new Stop(`${root}: the lock file names ${providers.join(", ")}, ${local}`);
  for (const dir of LOCAL_PLUGIN_DIRS)
    if (io.exists(join(root, dir))) throw new Stop(`${root}: ${dir}/ is in the checkout; ${local}`);
  run(["init", "-input=false", "-no-color", "-lockfile=readonly"], "init");
  // Init downloads but runs no provider; check what it selected before plan starts any.
  const selected = disallowedSelections(run(["version", "-json"], "version").stdout);
  if (selected.length) throw new Stop(`${root}: init selected ${selected.join(", ")}, ${local}`);
  const lock = mode === "apply" ? ["-lock-timeout=5m"] : ["-lock=false"];
  run(["plan", "-input=false", "-no-color", ...lock, `-out=${planFile}`], "plan");
  const shown = run(["show", "-json", planFile], "show");
  let json;
  try {
    json = JSON.parse(shown.stdout);
  } catch {
    throw new Stop(`${root}: terraform show -json gave no JSON`);
  }
  return { result: classify(json), planFile, json, tfvarsFile: file };
}

/** The `plans` output: base64 JSON, so no line of it can match a masked secret line. */
export const encodePlans = (plans) => Buffer.from(JSON.stringify(plans)).toString("base64");
export function decodePlans(text) {
  try {
    return JSON.parse(Buffer.from(text || "", "base64").toString("utf8") || "{}");
  } catch {
    throw new Stop("APPROVED_PLANS isn't the check job's plans output");
  }
}

/**
 * `check`: plans every root and sorts the changed ones into `auto` and `approval`. A root that
 * fails to plan doesn't hold back the others: their outputs are written, then the job fails.
 */
export function check(io, roots) {
  const tmp = io.tempDir();
  const plans = {};
  const lanes = { auto: [], approval: [] };
  const failed = [];
  try {
    for (const root of roots) {
      let planned;
      try {
        planned = planRoot(io, root, "check", tmp);
      } catch (e) {
        if (!(e instanceof Stop)) throw e;
        io.log(`::error::${e.message}`);
        failed.push(root);
        continue;
      }
      const { result, tfvarsFile } = planned;
      io.remove(tfvarsFile);
      plans[root] = result.digest;
      // AI-1374: a push that changed this workflow or action can't vouch for itself. Kept out of
      // `reasons`, so the approval job's plan still matches this digest.
      const forced = io.env.FORCE_APPROVAL === "true" && result.needed;
      const lane = forced ? "approval" : route(result);
      if (lane) lanes[lane].push(root);
      if (forced)
        io.log(`${root}: waits for approval: this push changed the apply workflow or action`);
      io.log(`::notice title=Terraform plan (${root})::${result.summary}`);
      for (const l of result.lines.slice(0, 30)) io.log(l);
      io.summary(markdown(root, "plan", result));
    }
  } finally {
    for (const root of roots) io.remove(join(root, "terraform.tfvars"));
    io.remove(tmp);
  }
  io.output("plans", encodePlans(plans));
  io.output("auto", lanes.auto.join(" "));
  io.output("approval", lanes.approval.join(" "));
  if (failed.length)
    throw new Stop(`couldn't plan ${failed.join(", ")}; the other roots still apply`);
  return lanes;
}

/** `apply`: plans each root again and applies it only when it is the checked plan. */
export function apply(io, roots, { auto }) {
  const approved = decodePlans(io.env.APPROVED_PLANS);
  const tmp = io.tempDir();
  let settings = false;
  try {
    for (const root of roots) {
      const { result, planFile, json, tfvarsFile } = planRoot(io, root, "apply", tmp);
      const refusal = applyRefusal(result, approved[root], auto);
      if (refusal) throw new Stop(`${root}: ${refusal}`);
      const r = io.terraform(root, ["apply", "-input=false", "-no-color", planFile]);
      io.remove(tfvarsFile);
      if (r.status !== 0) {
        for (const h of errorHeadlines(`${r.stdout}\n${r.stderr}`))
          io.log(`::error::${root}: ${h}`);
        throw new Stop(`${root}: terraform apply failed`);
      }
      const done = /^Apply complete!.*$/m.exec(r.stdout)?.[0] ?? "Applied.";
      io.log(`::notice title=Terraform apply (${root})::${done}`);
      io.summary(markdown(root, "apply", result) + `\n${done}\n`);
      if (
        (json.resource_changes ?? []).some(
          (rc) =>
            rc.type === "google_secret_manager_secret_version" &&
            /(^|\.)runtime_settings(\[|$)/.test(rc.address ?? "") &&
            verb(rc.change?.actions ?? []),
        )
      )
        settings = true;
    }
  } finally {
    for (const root of roots) io.remove(join(root, "terraform.tfvars"));
    io.remove(tmp);
  }
  io.output("settings", String(settings));
  return { settings };
}

/** Command line: `check|apply [--auto] <root>...`; roots are folders relative to the repo. */
export function main(argv, io = realIo()) {
  const [mode, ...rest] = argv;
  const auto = rest.includes("--auto");
  const roots = rest.filter((a) => a !== "--auto");
  if ((mode !== "check" && mode !== "apply") || roots.length === 0) {
    io.log("usage: terraform-apply.mjs check|apply [--auto] <root>...");
    return 2;
  }
  for (const r of roots) {
    if (!/^[\w./-]+$/.test(r) || r.split("/").includes("..")) {
      io.log(`::error::not a root folder: ${r}`);
      return 2;
    }
  }
  try {
    if (mode === "check") check(io, roots);
    else apply(io, roots, { auto });
    return 0;
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
    io.log(`::error::${e.message}`);
    return 1;
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
