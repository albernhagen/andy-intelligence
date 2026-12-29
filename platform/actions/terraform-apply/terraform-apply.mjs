#!/usr/bin/env node
// AI-1360 (ADR-0658): plan and apply Terraform roots from GitHub Actions after a merge to main.
//
//   check <root>...  plan each root against what is live; write the job outputs `plans` (JSON:
//                    root → plan text), `auto` and `approval` (space-separated roots that change)
//   apply <root>...  plan each root again and apply it, only if its plan text still equals the
//                    one in APPROVED_PLANS (the check job's `plans`). With --auto it also refuses a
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
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

/** Resource types whose change alters who can do what: these always wait for approval. */
const ACCESS_TYPE =
  /(_iam_|_iam$|^google_service_account$|^google_service_account_key$|iam_custom_role|workload_identity|^google_organization_policy|^google_project_organization_policy)/;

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
function verb(actions) {
  const a = [...actions].sort().join(",");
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
};

/** Why one change needs approval, or null when it may apply by itself. Pure. */
function approvalReason(rc, address, what) {
  if (settingsVersion(rc)) return null; // counted as replaced, needs no approval
  if (what !== "created" && what !== "updated in-place") return `${address} ${what}`;
  if (ACCESS_TYPE.test(rc.type ?? "")) return `${address} changes access`;
  return null;
}

/**
 * The plan's changes from `terraform show -json`: counts, one line per changed resource, and why
 * it needs approval (empty when it may apply by itself). Pure; reads only addresses, types and
 * actions, never values.
 */
export function classify(plan) {
  const counts = { add: 0, change: 0, destroy: 0, replace: 0, forget: 0 };
  const lines = [];
  const reasons = [];
  for (const rc of plan.resource_changes ?? []) {
    const what = verb(rc.change?.actions ?? []);
    if (!what) continue;
    const address = maskAddress(rc.address ?? "?");
    lines.push(`${address} will be ${what}`);
    counts[COUNT_KEY[what]]++;
    const reason = approvalReason(rc, address, what);
    if (reason) reasons.push(reason);
  }
  const outputs = Object.values(plan.output_changes ?? {}).some(
    (o) => !(o.actions ?? []).every((x) => x === "no-op"),
  );
  const resources = lines.length > 0;
  let summary = "No changes.";
  if (resources)
    summary = `Plan: ${counts.add} to add, ${counts.change} to change, ${counts.destroy} to destroy, ${counts.replace} to replace, ${counts.forget} to forget.`;
  else if (outputs) summary = "Only outputs change.";
  lines.sort();
  return {
    needed: resources || outputs,
    summary,
    lines,
    reasons,
    text: [summary, ...lines].join("\n"),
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
export function applyRefusal(result, approvedText, auto) {
  if (approvedText === undefined)
    return "the check job didn't plan this root, so nothing was applied";
  if (result.text !== approvedText)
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
  run(["init", "-input=false", "-no-color", "-lockfile=readonly"], "init");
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

/** `check`: plans every root and sorts the changed ones into `auto` and `approval`. */
export function check(io, roots) {
  const tmp = io.tempDir();
  const plans = {};
  const lanes = { auto: [], approval: [] };
  try {
    for (const root of roots) {
      const { result, tfvarsFile } = planRoot(io, root, "check", tmp);
      io.remove(tfvarsFile);
      plans[root] = result.text;
      const lane = route(result);
      if (lane) lanes[lane].push(root);
      io.log(`::notice title=Terraform plan (${root})::${result.summary}`);
      for (const l of result.lines.slice(0, 30)) io.log(l);
      io.summary(markdown(root, "plan", result));
    }
  } finally {
    for (const root of roots) io.remove(join(root, "terraform.tfvars"));
    io.remove(tmp);
  }
  io.output("plans", JSON.stringify(plans));
  io.output("auto", lanes.auto.join(" "));
  io.output("approval", lanes.approval.join(" "));
  return lanes;
}

/** `apply`: plans each root again and applies it only when it is the checked plan. */
export function apply(io, roots, { auto }) {
  let approved;
  try {
    approved = JSON.parse(io.env.APPROVED_PLANS || "{}");
  } catch {
    throw new Stop("APPROVED_PLANS isn't JSON");
  }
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
