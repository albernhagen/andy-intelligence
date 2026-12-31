// The Terraform steps of the guided deploy (AI-1336). They guard against the mistakes of the first
// managed deploy: a mistyped project ID, an example value applied, terraform.tfvars overwritten,
// and a missing value that silently removes live services. All run in `infra/`, the Terraform root
// a `cloud-run` project gets (deploy-scaffold.md); a repo without `infra/main.tf` has nothing to do.
// The pure parts (tfvars merge, input check, plan check) are exported and tested; the steps use
// ctx.run for commands and ctx.io for files and the terminal (deploy.mjs).
import path from "node:path";

export const INFRA = "infra";
export const TFVARS = "terraform.tfvars";
export const EXAMPLE = "terraform.tfvars.example";
/** The saved plan. `*.tfplan` is in the baseline's .gitignore; deleted after every run. */
export const PLAN_FILE = "deploy.tfplan";

const RUNBOOK =
  "https://github.com/albernhagen/andy-intelligence/blob/main/docs/runbooks/project-env.md";
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const assignment = (key) => new RegExp(`^(\\s*${escape(key)}\\s*=\\s*)(.*)$`);
const ASSIGNED = /^\s*([A-Za-z_][\w-]*)\s*=\s*(.*)$/;

/** A value's text without a trailing `#` or `//` comment (outside quotes) and spaces. */
function bare(raw) {
  let quoted = false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (c === '"' && raw[i - 1] !== "\\") quoted = !quoted;
    else if (!quoted && (c === "#" || (c === "/" && raw[i + 1] === "/")))
      return raw.slice(0, i).trim();
  }
  return raw.trim();
}

/** The top-level `key = value` lines of a tfvars text: key to its value text (first wins). */
export function tfvarsValues(text) {
  const values = new Map();
  for (const line of (text ?? "").split("\n")) {
    const m = ASSIGNED.exec(line.replace(/\r$/, ""));
    if (m && !values.has(m[1])) values.set(m[1], bare(m[2]));
  }
  return values;
}

/**
 * `text` with each key in `values` set to its quoted string, every other line kept byte for byte
 * (comments, other values, line endings). A key not there yet is added at the end. Throws when a
 * key's current value isn't a one-line string: that file is Andy's to edit.
 */
export function setTfvars(text, values) {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split("\n");
  for (const [key, value] of Object.entries(values)) {
    const re = assignment(key);
    let found = false;
    for (const [i, line] of lines.entries()) {
      const cr = line.endsWith("\r") ? "\r" : "";
      const m = re.exec(line.slice(0, line.length - cr.length));
      if (!m) continue;
      const rest = /^"[^"\\]*"(.*)$/.exec(m[2]);
      if (!rest) throw new Error(`${key} in ${TFVARS} isn't a one-line string; set it by hand`);
      lines[i] = `${m[1]}"${value}"${rest[1]}${cr}`;
      found = true;
    }
    if (!found) {
      if (lines.at(-1) === "") lines.pop();
      lines.push(`${key} = "${value}"`, "");
    }
  }
  return lines.join("\n").replace(/\r?\n/g, eol);
}

/**
 * The inputs the example sets that tfvars lacks, leaves empty or still sets to the example's value,
 * one line each. Commented-out example lines are optional and not checked.
 */
export function inputProblems(exampleText, tfvarsText) {
  const have = tfvarsValues(tfvarsText);
  const problems = [];
  for (const [key, example] of tfvarsValues(exampleText)) {
    const value = have.get(key);
    if (value === undefined) problems.push(`${key}: missing`);
    else if (value === "" || value === '""') problems.push(`${key}: empty`);
    else if (value === example)
      problems.push(`${key}: still the example value ${example} from ${EXAMPLE}`);
  }
  return problems;
}

/** The project IDs to check: the chosen one, then each `*_project_id` string in tfvars. */
export function projectIds(choices, tfvarsText) {
  const ids = new Set([choices.projectId]);
  for (const [key, value] of tfvarsValues(tfvarsText)) {
    const m = /^"([^"]+)"$/.exec(value);
    if (key.endsWith("_project_id") && m) ids.add(m[1]);
  }
  return [...ids];
}

// Kinds of resource whose loss takes a live app or its domain down.
const LIVE_TYPES = {
  google_cloud_run_v2_service: "deployed Cloud Run service",
  google_cloud_run_service: "deployed Cloud Run service",
  google_cloud_run_domain_mapping: "domain mapping",
};
const REASONS = {
  delete_because_count_index: "its count no longer includes it",
  delete_because_each_key: "its for_each no longer includes it",
  delete_because_no_resource_config: "it is no longer in the config",
  delete_because_no_module: "its module is no longer in the config",
  delete_because_wrong_repetition: "its count or for_each changed shape",
  delete_because_no_move_target: "its moved block has no target",
  replace_because_cannot_update: "a changed setting forces a new one",
  replace_because_tainted: "it is tainted",
  replace_by_request: "a replace was requested",
  replace_by_triggers: "a replace_triggered_by fired",
};

/**
 * The drift in a plan (`terraform show -json`): each resource it would change, destroy, replace or
 * forget (only adds are expected, AI-1337), one line each
 * naming the address, what happens and why; a live service or domain mapping is called out.
 */
export function riskyChanges(plan) {
  const lines = [];
  for (const rc of plan?.resource_changes ?? []) {
    if (rc.mode === "data") continue;
    const actions = rc.change?.actions ?? [];
    const what = actions.includes("forget")
      ? "removed from state (forget)"
      : actions.includes("delete") && actions.includes("create")
        ? "replace"
        : actions.includes("delete")
          ? "destroy"
          : actions.includes("update")
            ? "change in place"
            : null;
    if (!what) continue;
    const live = LIVE_TYPES[rc.type] ? `, a ${LIVE_TYPES[rc.type]}` : "";
    const why = REASONS[rc.action_reason] ? ` (${REASONS[rc.action_reason]})` : "";
    lines.push(`${rc.address}: ${what}${live}${why}`);
  }
  return lines;
}

/** The Terraform state bucket of a prod project (created by the cloud-run steps, AI-1337). */
export const stateBucket = (prodProjectId) => `${prodProjectId}-tfstate`;

const hasRoot = (ctx) => ctx.io.readFile(path.join(ctx.cwd, "main.tf")) !== null;
const tail = (r) => (r.stderr || r.stdout).trim().split("\n").slice(-5).join("\n  ");

const SHOWN_ERRORS = 10;
const API_NOT_ON = /accessNotConfigured|SERVICE_DISABLED|has not been used in project/;

/** `text` on one line, at most `max` characters. */
function oneLine(text, max) {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}...` : flat;
}

/**
 * One error block as text: its resource, first line and file line, then its explanation. Google's
 * errors say it all on the first line; Terraform's own ("Invalid value for variable") explain
 * themselves in the paragraphs after the quoted code.
 */
function errorText(block) {
  const text = block.replace(/^[ \t]*[│|╵╷][ \t]?/gm, "");
  const resource = /^[ \t]*with ([^\n]+),\s*$/m.exec(text)?.[1];
  const where = /^[ \t]*on (\S+ line \d+)/m.exec(text)?.[1];
  const [head, ...rest] = text.split(/\n[ \t]*\n/);
  const detail = rest.filter((p) => !/^\s*(with |on \S+ line )/.test(p)).join(" ");
  return [
    `${resource ? `${resource}: ` : ""}${oneLine(head.split("\n")[0], 500)}`,
    where && `(${where})`,
    oneLine(detail, 500),
  ]
    .filter(Boolean)
    .join(" ");
}

/**
 * What failed in a Terraform command, for the terminal: each error's message, resource and
 * explanation (AI-1482: the last lines alone name a resource but not the problem), or the last
 * lines when Terraform printed no error block. Says so when Google was still turning an API on.
 */
export function terraformErrors(r) {
  const text = r.stderr || r.stdout;
  const blocks = text.split(/^[ \t│|]*Error: /m).slice(1);
  if (blocks.length === 0) return tail(r);
  const shown = blocks.map(errorText);
  const lines = shown.slice(0, SHOWN_ERRORS);
  if (shown.length > SHOWN_ERRORS) lines.push(`and ${shown.length - SHOWN_ERRORS} more`);
  if (API_NOT_ON.test(text))
    lines.push(
      "Google hasn't finished turning on an API this needs: wait 2 minutes, then run deploy again.",
    );
  return lines.join("\n  ");
}

function init(ctx) {
  const tfvars = tfvarsValues(ctx.io.readFile(path.join(ctx.cwd, TFVARS)));
  const prod =
    /^"([^"]+)"$/.exec(tfvars.get("prod_project_id") ?? "")?.[1] ?? ctx.choices.projectId;
  const r = ctx.run("terraform", [
    "init",
    "-input=false",
    "-no-color",
    // A corrected project ID changes the state bucket; without this, init stops on the change.
    "-reconfigure",
    `-backend-config=bucket=${stateBucket(prod)}`,
  ]);
  return r.status === 0 ? null : `terraform init failed:\n  ${terraformErrors(r)}`;
}

/** The tfvars inputs each saved choice sets; the cloud-run choices only when chosen (AI-1337). */
const FROM_CHOICES = {
  prod_project_id: "projectId",
  region: "region",
  dev_project_id: "devProjectId",
  billing_account_id: "billingAccount",
  alert_email: "alertEmail",
};

/** The tfvars values the deploy sets from the saved choices. */
const wanted = (ctx) =>
  Object.fromEntries(
    Object.entries(FROM_CHOICES)
      .filter(([, choice]) => ctx.choices[choice] !== undefined)
      .map(([input, choice]) => [input, ctx.choices[choice]]),
  );

/** Writes the chosen project ID and region into tfvars, keeping every other line. */
const tfvarsStep = {
  id: "tfvars-values",
  title: `Set the project ID and region in ${INFRA}/${TFVARS}`,
  folder: INFRA,
  check(ctx) {
    if (!hasRoot(ctx)) return true;
    const have = tfvarsValues(ctx.io.readFile(path.join(ctx.cwd, TFVARS)));
    const off = Object.entries(wanted(ctx))
      .filter(([k, v]) => have.get(k) !== `"${v}"`)
      .map(([k, v]) => `${k} isn't "${v}"`);
    return off.length === 0 || off.join("; ");
  },
  action(ctx) {
    const file = path.join(ctx.cwd, TFVARS);
    const text = ctx.io.readFile(file) ?? ctx.io.readFile(path.join(ctx.cwd, EXAMPLE)) ?? "";
    ctx.io.ensureIgnored(ctx.root, `${INFRA}/${TFVARS}`);
    ctx.io.writeFile(file, setTfvars(text, wanted(ctx)));
  },
};

/** Andy fills in the inputs that are missing or still the example's. */
const inputsStep = {
  id: "tfvars-inputs",
  title: `Fill in every input in ${INFRA}/${TFVARS}`,
  folder: INFRA,
  check(ctx) {
    if (!hasRoot(ctx)) return true;
    const example = ctx.io.readFile(path.join(ctx.cwd, EXAMPLE));
    if (example === null) return true;
    const problems = inputProblems(example, ctx.io.readFile(path.join(ctx.cwd, TFVARS)));
    return problems.length === 0 || `fix these inputs:\n  ${problems.join("\n  ")}`;
  },
  person: {
    action: `edit ${INFRA}/${TFVARS} and give each input named below its real value (never commit the file)`,
    link: RUNBOOK,
  },
};

/** Each project ID that is missing, not visible to the signed-in account, or not active. */
function projectProblems(ctx) {
  const problems = [];
  for (const id of projectIds(ctx.choices, ctx.io.readFile(path.join(ctx.cwd, TFVARS)))) {
    const r = ctx.run("gcloud", ["projects", "describe", id, "--format=value(lifecycleState)"]);
    const state = r.stdout.trim();
    if (r.status !== 0)
      problems.push(`${id}: doesn't exist, or the signed-in gcloud account can't see it`);
    else if (state !== "ACTIVE")
      problems.push(`${id}: is ${state || "in no known state"}, not ACTIVE`);
  }
  return problems;
}

/** Each project ID exists and is active for the signed-in account, before any Terraform runs. */
const projectsStep = {
  id: "projects",
  title: "Check each Google Cloud project exists and is active",
  folder: INFRA,
  check(ctx) {
    if (!hasRoot(ctx)) return true;
    const problems = projectProblems(ctx);
    return problems.length === 0 || problems.join("; ");
  },
  // Nothing to run: stop, naming each ID, so Andy fixes it before any Terraform runs.
  action: (ctx) =>
    `no Terraform ran. Check these project IDs:\n  ${projectProblems(ctx).join("\n  ")}\n` +
    // prod_project_id and region come from the choices file: the tfvars-values step rewrites them.
    `Fix the chosen project ID in .andy/deploy-choices.json (the deploy copies it into ${TFVARS}), ` +
    `fix any other *_project_id in ${INFRA}/${TFVARS}, or create or restore the project, then run deploy again.`,
};

/** Plans, refuses any change or destroy, shows the plan and applies it once Andy types yes. */
const applyStep = {
  id: "terraform-apply",
  title: "Plan and apply the Terraform root",
  folder: INFRA,
  check(ctx) {
    if (!hasRoot(ctx)) return true;
    const failed = init(ctx);
    if (failed) return failed;
    const r = ctx.run("terraform", ["plan", "-input=false", "-detailed-exitcode", "-no-color"]);
    if (r.status === 0) return true;
    return r.status === 2
      ? "the plan has changes to apply"
      : `terraform plan failed:\n  ${terraformErrors(r)}`;
  },
  async action(ctx) {
    const { io } = ctx;
    // Terraform opens the plan itself, so io's checks don't see it: check before it is written
    // and again before it is applied, as a pull while Andy reads the plan can replace it.
    const checkPlan = () => io.checkLocal(path.join(ctx.cwd, PLAN_FILE));
    try {
      const failed = init(ctx);
      if (failed) return failed;
      checkPlan();
      const plan = ctx.run("terraform", ["plan", "-input=false", "-no-color", `-out=${PLAN_FILE}`]);
      if (plan.status !== 0) return `terraform plan failed:\n  ${terraformErrors(plan)}`;
      const shown = ctx.run("terraform", ["show", "-json", PLAN_FILE]);
      let json;
      try {
        json = JSON.parse(shown.stdout);
      } catch {
        return `terraform show -json gave no plan to check:\n  ${tail(shown)}`;
      }
      const risky = riskyChanges(json);
      if (risky.length)
        return (
          `the plan would change, remove or replace these (drift), so nothing was applied:\n  ${risky.join("\n  ")}\n` +
          `Check ${TFVARS} and the config; if this is intended, apply it by hand (runbook project-env.md), then run deploy again: a plan with no changes lets the later steps, such as the repo variables, run.`
        );
      io.log(ctx.run("terraform", ["show", "-no-color", PLAN_FILE]).stdout);
      // Terraform hides alert_email (sensitive); show it and the region before Andy approves.
      const inputs = tfvarsValues(io.readFile(path.join(ctx.cwd, TFVARS)));
      const shownInputs = ["region", "alert_email"].filter((k) => inputs.has(k));
      if (shownInputs.length)
        io.log(`Inputs: ${shownInputs.map((k) => `${k} = ${inputs.get(k)}`).join(", ")}`);
      if (!io.interactive) return "no terminal to approve the plan; run deploy in a terminal.";
      const answer = await io.ask("Apply this plan? Type yes to apply: ");
      if (answer.trim() !== "yes") return "plan not approved; nothing was applied.";
      checkPlan();
      // Live: a first apply takes minutes, and a silent terminal invites a Ctrl-C mid-apply.
      const applied = ctx.run("terraform", ["apply", "-input=false", "-no-color", PLAN_FILE], {
        live: true,
      });
      if (applied.status !== 0) return `terraform apply failed:\n  ${terraformErrors(applied)}`;
    } finally {
      // The saved plan holds sensitive values in plain text.
      io.removeFile(path.join(ctx.cwd, PLAN_FILE));
    }
  },
};

/** The Terraform steps, in order: values, inputs, projects, then plan and apply. */
export const TERRAFORM_STEPS = [tfvarsStep, inputsStep, projectsStep, applyStep];
