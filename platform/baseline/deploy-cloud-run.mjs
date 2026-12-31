// The cloud-run steps of the guided deploy (AI-1337). They take a `cloud-run` managed repo from no
// Google Cloud project to applied environments: create each chosen project and link billing if
// missing, turn on the APIs Terraform needs first, create the state bucket, fill the repo's own
// facts into terraform.tfvars, then (after the Terraform steps, AI-1336) set the repo variables
// from the root's `repo_variables` output. Each step checks before and after it acts, so a rerun
// skips what is done. A repo without `infra/main.tf` has nothing to do. The pure parts are exported
// and tested; the steps use ctx.run for commands and ctx.io for files (deploy.mjs).
import path from "node:path";
import {
  EXAMPLE,
  INFRA,
  setTfvars,
  stateBucket,
  TFVARS,
  tfvarsValues,
} from "./deploy-terraform.mjs";

/**
 * APIs turned on before Terraform runs. Terraform needs the first three to start; it turns the rest
 * on itself, but a new API takes a while to work everywhere, so a first apply that uses it seconds
 * later can fail (AI-1482). A test keeps the list the same as the Terraform modules'.
 */
export const BOOTSTRAP_APIS = [
  "cloudresourcemanager.googleapis.com",
  "serviceusage.googleapis.com",
  "storage.googleapis.com",
  "artifactregistry.googleapis.com",
  "billingbudgets.googleapis.com",
  "iam.googleapis.com",
  "iamcredentials.googleapis.com",
  "logging.googleapis.com",
  "monitoring.googleapis.com",
  "pubsub.googleapis.com",
  "run.googleapis.com",
  "secretmanager.googleapis.com",
  "sts.googleapis.com",
];
/** The opt-in cost kill switch's own APIs (project-budget module), turned on only with it. */
export const KILL_SWITCH_APIS = ["eventarc.googleapis.com", "workflows.googleapis.com"];
/** Old state versions the bucket keeps (state holds the alert email and IDs; R-AI-109). */
export const KEEP_VERSIONS = 10;
/** The lifecycle rule file for the state bucket, written for one command, then deleted. */
export const LIFECYCLE_FILE = ".andy/state-bucket-lifecycle.json";
/** Most choices listed at a prompt; anything else can be typed. */
const LIST_LIMIT = 50;

const tail = (r) => (r.stderr || r.stdout).trim().split("\n").slice(-5).join("\n  ");
const lines = (text) =>
  text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

/** Whether the repo has a cloud-run Terraform root (the baseline seeds `infra/main.tf`). */
export const isCloudRun = (io, root) => io.readFile(path.join(root, INFRA, "main.tf")) !== null;
/** Whether the root has a dev environment (dev-and-prod): its example sets `dev_project_id`. */
export const hasDev = (io, root) =>
  tfvarsValues(io.readFile(path.join(root, INFRA, EXAMPLE))).has("dev_project_id");

/** Runs a gcloud list command; its lines, or throws with its error so the deploy stops. */
function listed(io, args) {
  const r = io.exec("gcloud", args);
  if (r.status !== 0) throw new Error(`gcloud ${args.slice(0, 3).join(" ")} failed:\n  ${tail(r)}`);
  return lines(r.stdout);
}

/** The projects the signed-in gcloud account can see, as prompt options. */
export function listProjects(io) {
  return listed(io, [
    "projects",
    "list",
    "--sort-by=projectId",
    `--limit=${LIST_LIMIT}`,
    "--format=value(projectId)",
  ]).map((id) => ({ value: id, label: id }));
}

/** The open billing accounts the signed-in gcloud account can see, as prompt options. */
export function listBillingAccounts(io) {
  return listed(io, [
    "billing",
    "accounts",
    "list",
    "--filter=open=true",
    `--limit=${LIST_LIMIT}`,
    "--format=value(name,displayName)",
  ]).map((line) => {
    const [name, ...display] = line.split("\t");
    const id = name.replace(/^billingAccounts\//, "");
    return { value: id, label: display.length ? `${id}  ${display.join(" ")}` : id };
  });
}

/** The signed-in gcloud account: the default alert email. */
export function gcloudAccount(io) {
  return listed(io, ["auth", "list", "--filter=status:ACTIVE", "--format=value(account)"])[0];
}

/**
 * The deploy choices only a cloud-run repo needs, after the project ID: the dev project (dev-and-
 * prod only), the billing account, and the alert email (default: the gcloud account). deploy.mjs
 * places them in CHOICES.
 */
export const CLOUD_RUN_CHOICES = {
  devProjectId: {
    key: "devProjectId",
    question: "Google Cloud project ID for dev",
    pattern: /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/,
    options: listProjects,
    when: (io, root) => isCloudRun(io, root) && hasDev(io, root),
  },
  billingAccount: {
    key: "billingAccount",
    question: "Billing account for the projects",
    pattern: /^[0-9A-Z]{6}-[0-9A-Z]{6}-[0-9A-Z]{6}$/,
    options: listBillingAccounts,
    when: isCloudRun,
  },
  alertEmail: {
    key: "alertEmail",
    question: "Email for usage and prod alerts",
    pattern: /^[^\s@"\\]+@[^\s@"\\]+\.[^\s@"\\]+$/,
    fallback: gcloudAccount,
    when: isCloudRun,
  },
};

/** The chosen project IDs: prod, then dev when chosen. */
export const chosenProjects = (choices) =>
  [choices.projectId, choices.devProjectId].filter(Boolean);

/** Each project's state, by `gcloud projects describe`: null when it can't be seen. */
function projectState(ctx, id) {
  const r = ctx.run("gcloud", ["projects", "describe", id, "--format=value(lifecycleState)"]);
  return r.status === 0 ? r.stdout.trim() : null;
}

/** Creates each chosen project that doesn't exist yet. */
const projectsStep = {
  id: "gcp-projects",
  title: "Create each Google Cloud project",
  check(ctx) {
    if (!isCloudRun(ctx.io, ctx.root)) return true;
    const off = chosenProjects(ctx.choices)
      .map((id) => [id, projectState(ctx, id)])
      .filter(([, state]) => state !== "ACTIVE")
      .map(([id, state]) => `${id} is ${state ? `${state}, not ACTIVE` : "missing"}`);
    return off.length === 0 || off.join("; ");
  },
  action(ctx) {
    for (const id of chosenProjects(ctx.choices)) {
      const state = projectState(ctx, id);
      if (state === "ACTIVE") continue;
      if (state)
        return `${id} is ${state}, not ACTIVE: restore it (gcloud projects undelete ${id}) or pick another ID in .andy/deploy-choices.json.`;
      const r = ctx.run("gcloud", ["projects", "create", id]);
      if (r.status !== 0) return `gcloud projects create ${id} failed:\n  ${tail(r)}`;
    }
  },
};

/** Whether billing is on for a project. */
function billingOn(ctx, id) {
  const r = ctx.run("gcloud", [
    "billing",
    "projects",
    "describe",
    id,
    "--format=value(billingEnabled)",
  ]);
  return r.status === 0 && r.stdout.trim().toLowerCase() === "true";
}

/** Links each chosen project that has no billing to the chosen billing account. */
const billingStep = {
  id: "gcp-billing",
  title: "Link each project to the billing account",
  check(ctx) {
    if (!isCloudRun(ctx.io, ctx.root)) return true;
    const off = chosenProjects(ctx.choices).filter((id) => !billingOn(ctx, id));
    return off.length === 0 || `billing is off for ${off.join(", ")}`;
  },
  action(ctx) {
    for (const id of chosenProjects(ctx.choices)) {
      if (billingOn(ctx, id)) continue;
      const r = ctx.run("gcloud", [
        "billing",
        "projects",
        "link",
        id,
        `--billing-account=${ctx.choices.billingAccount}`,
      ]);
      if (r.status !== 0) return `gcloud billing projects link ${id} failed:\n  ${tail(r)}`;
    }
  },
};

/** The APIs this repo's root uses: its tfvars can opt in to the kill switch. */
function neededApis(ctx) {
  const tfvars = tfvarsValues(ctx.io.readFile(path.join(ctx.root, INFRA, TFVARS)));
  return tfvars.get("kill_switch_enabled") === "true"
    ? [...BOOTSTRAP_APIS, ...KILL_SWITCH_APIS]
    : BOOTSTRAP_APIS;
}

/** The needed APIs a project lacks, or a string when gcloud can't list them. */
function missingApis(ctx, id) {
  const r = ctx.run("gcloud", [
    "services",
    "list",
    "--enabled",
    `--project=${id}`,
    "--format=value(config.name)",
  ]);
  if (r.status !== 0) return `gcloud services list for ${id} failed:\n  ${tail(r)}`;
  const on = new Set(lines(r.stdout));
  return neededApis(ctx).filter((api) => !on.has(api));
}

/** Turns on the APIs before Terraform uses them. */
const apisStep = {
  id: "gcp-apis",
  title: "Turn on the APIs Terraform needs first",
  check(ctx) {
    if (!isCloudRun(ctx.io, ctx.root)) return true;
    const off = [];
    for (const id of chosenProjects(ctx.choices)) {
      const missing = missingApis(ctx, id);
      if (typeof missing === "string") return missing;
      if (missing.length) off.push(`${id} lacks ${missing.join(", ")}`);
    }
    return off.length === 0 || off.join("; ");
  },
  action(ctx) {
    for (const id of chosenProjects(ctx.choices)) {
      const missing = missingApis(ctx, id);
      if (typeof missing === "string") return missing;
      if (missing.length === 0) continue;
      const r = ctx.run("gcloud", ["services", "enable", ...missing, `--project=${id}`]);
      if (r.status !== 0) return `gcloud services enable for ${id} failed:\n  ${tail(r)}`;
    }
  },
};

/** The rule that deletes an old state version once 10 newer ones exist. */
export const LIFECYCLE = {
  rule: [
    { action: { type: "Delete" }, condition: { isLive: false, numNewerVersions: KEEP_VERSIONS } },
  ],
};

/**
 * What a bucket (`gcloud storage buckets describe --format=json`) lacks of the state bucket's
 * settings: uniform access, public access prevention, versioning, the keep-10 rule.
 */
export function bucketProblems(bucket) {
  const problems = [];
  if (bucket?.uniform_bucket_level_access !== true) problems.push("uniform bucket-level access");
  if (bucket?.public_access_prevention !== "enforced") problems.push("public access prevention");
  if (bucket?.versioning_enabled !== true) problems.push("versioning");
  const keeps = (bucket?.lifecycle_config?.rule ?? []).some((r) => {
    const c = r.condition ?? {};
    return (
      r.action?.type === "Delete" &&
      (c.isLive ?? c.is_live) === false &&
      Number(c.numNewerVersions ?? c.num_newer_versions) === KEEP_VERSIONS
    );
  });
  if (!keeps) problems.push(`a rule keeping the last ${KEEP_VERSIONS} old versions`);
  return problems;
}

const bucketUrl = (ctx) => `gs://${stateBucket(ctx.choices.projectId)}`;
const describeBucket = (ctx) =>
  ctx.run("gcloud", ["storage", "buckets", "describe", bucketUrl(ctx), "--format=json"]);

/** Creates the Terraform state bucket in the prod project, private, versioned, keeping 10. */
const bucketStep = {
  id: "state-bucket",
  title: "Create the Terraform state bucket",
  check(ctx) {
    if (!isCloudRun(ctx.io, ctx.root)) return true;
    const r = describeBucket(ctx);
    if (r.status !== 0) return `${bucketUrl(ctx)} is missing`;
    let bucket;
    try {
      bucket = JSON.parse(r.stdout);
    } catch {
      return `${bucketUrl(ctx)}: gcloud gave no settings to check`;
    }
    const problems = bucketProblems(bucket);
    return problems.length === 0 || `${bucketUrl(ctx)} lacks ${problems.join(", ")}`;
  },
  action(ctx) {
    const url = bucketUrl(ctx);
    if (describeBucket(ctx).status !== 0) {
      const r = ctx.run("gcloud", [
        "storage",
        "buckets",
        "create",
        url,
        `--project=${ctx.choices.projectId}`,
        `--location=${ctx.choices.region}`,
        "--uniform-bucket-level-access",
        "--public-access-prevention",
      ]);
      if (r.status !== 0) return `gcloud storage buckets create ${url} failed:\n  ${tail(r)}`;
    }
    const file = path.join(ctx.root, LIFECYCLE_FILE);
    ctx.io.ensureIgnored(ctx.root, LIFECYCLE_FILE);
    ctx.io.writeFile(file, `${JSON.stringify(LIFECYCLE)}\n`);
    try {
      const r = ctx.run("gcloud", [
        "storage",
        "buckets",
        "update",
        url,
        "--uniform-bucket-level-access",
        "--public-access-prevention",
        "--versioning",
        `--lifecycle-file=${file}`,
      ]);
      if (r.status !== 0) return `gcloud storage buckets update ${url} failed:\n  ${tail(r)}`;
    } finally {
      ctx.io.removeFile(file);
    }
  },
};

/** The tfvars inputs this step fills from the repo itself when missing or still the example's. */
export const REPO_INPUTS = ["github_repository", "github_repository_id", "service_name"];

/** A Cloud Run service name from the repo name: 2 to 18 lowercase letters, digits or hyphens. */
export function serviceNameFor(repoName) {
  const name = repoName
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .slice(0, 18)
    .replace(/^[^a-z]+/, "")
    .replace(/-+$/, "");
  // The project-env module's own rule for service_name.
  return /^[a-z][a-z0-9-]{0,16}[a-z0-9]$/.test(name) ? name : null;
}

/** The repo inputs tfvars still lacks: each the example sets that is missing, empty or the example's. */
export function repoInputsNeeded(exampleText, tfvarsText) {
  const example = tfvarsValues(exampleText);
  const have = tfvarsValues(tfvarsText);
  return REPO_INPUTS.filter((key) => {
    if (!example.has(key)) return false;
    const value = have.get(key);
    return value === undefined || value === "" || value === '""' || value === example.get(key);
  });
}

/** Fills github_repository, github_repository_id (from `gh api`) and service_name into tfvars. */
const repoInputsStep = {
  id: "tfvars-repo",
  title: `Set the GitHub repository and service name in ${INFRA}/${TFVARS}`,
  folder: INFRA,
  check(ctx) {
    if (!isCloudRun(ctx.io, ctx.root)) return true;
    const needed = repoInputsNeeded(
      ctx.io.readFile(path.join(ctx.cwd, EXAMPLE)),
      ctx.io.readFile(path.join(ctx.cwd, TFVARS)),
    );
    return needed.length === 0 || `not set yet: ${needed.join(", ")}`;
  },
  action(ctx) {
    const file = path.join(ctx.cwd, TFVARS);
    const example = ctx.io.readFile(path.join(ctx.cwd, EXAMPLE));
    const text = ctx.io.readFile(file) ?? example ?? "";
    // gh fills {owner}/{repo} from this clone's remote: GitHub's exact case and numeric ID.
    const r = ctx.run("gh", [
      "api",
      "repos/{owner}/{repo}",
      "--jq",
      '.full_name + " " + (.id|tostring)',
    ]);
    const m = /^([\w.-]+\/([\w.-]+)) (\d+)$/.exec(r.stdout.trim());
    if (r.status !== 0 || !m) return `gh api repos/{owner}/{repo} failed:\n  ${tail(r)}`;
    const facts = { github_repository: m[1], github_repository_id: m[3] };
    const service = serviceNameFor(m[2]);
    if (service) facts.service_name = service;
    const needed = repoInputsNeeded(example, text).filter((k) => facts[k]);
    if (needed.length === 0)
      return `service_name: can't make one from "${m[2]}"; set it in ${INFRA}/${TFVARS} (2 to 18 lowercase letters, digits or hyphens).`;
    ctx.io.ensureIgnored(ctx.root, `${INFRA}/${TFVARS}`);
    try {
      ctx.io.writeFile(file, setTfvars(text, Object.fromEntries(needed.map((k) => [k, facts[k]]))));
    } catch (e) {
      return e.message;
    }
  },
};

/** The `repo_variables` output as name to value, or a string saying why it can't be read. */
function wantedVariables(ctx) {
  const r = ctx.run("terraform", ["output", "-json", "repo_variables"]);
  let out;
  try {
    out = r.status === 0 ? JSON.parse(r.stdout) : null;
  } catch {
    out = null;
  }
  if (!out || typeof out !== "object" || Array.isArray(out))
    return `terraform output -json repo_variables failed:\n  ${tail(r)}`;
  return out;
}

/** The repo's variables as name to value, or a string saying why gh can't list them. */
function currentVariables(ctx) {
  const r = ctx.run("gh", ["variable", "list", "--json", "name,value"]);
  let list;
  try {
    list = r.status === 0 ? JSON.parse(r.stdout) : null;
  } catch {
    list = null;
  }
  if (!Array.isArray(list)) return `gh variable list failed:\n  ${tail(r)}`;
  return new Map(list.map((v) => [v.name, v.value]));
}

/**
 * The variables to set: each output entry with a value whose repo variable is missing or differs.
 * A name that isn't a plain variable name is refused, so nothing odd reaches gh's arguments.
 */
export function variablesToSet(wanted, current) {
  const set = [];
  for (const [name, value] of Object.entries(wanted)) {
    if (value === null || value === "") continue;
    if (!/^[A-Z][A-Z0-9_]*$/.test(name))
      throw new Error(`repo_variables: "${name}" isn't a variable name`);
    const text = String(value);
    if (current.get(name) !== text) set.push([name, text]);
  }
  return set;
}

/** Sets every repo variable from the root's `repo_variables` output. */
const variablesStep = {
  id: "repo-variables",
  title: "Set the repo variables from the repo_variables output",
  folder: INFRA,
  check(ctx) {
    if (!isCloudRun(ctx.io, ctx.root)) return true;
    const wanted = wantedVariables(ctx);
    if (typeof wanted === "string") return wanted;
    const current = currentVariables(ctx);
    if (typeof current === "string") return current;
    try {
      const set = variablesToSet(wanted, current);
      return set.length === 0 || `not set yet: ${set.map(([n]) => n).join(", ")}`;
    } catch (e) {
      return e.message;
    }
  },
  action(ctx) {
    const wanted = wantedVariables(ctx);
    if (typeof wanted === "string") return wanted;
    const current = currentVariables(ctx);
    if (typeof current === "string") return current;
    let set;
    try {
      set = variablesToSet(wanted, current);
    } catch (e) {
      return e.message;
    }
    for (const [name, value] of set) {
      // One argument each: a multi-line DEPLOY_SMOKE_CHECKS keeps its lines.
      const r = ctx.run("gh", ["variable", "set", name, `--body=${value}`]);
      if (r.status !== 0) return `gh variable set ${name} failed:\n  ${tail(r)}`;
    }
  },
};

/** The cloud-run steps before the Terraform steps, in order. */
export const CLOUD_RUN_SETUP_STEPS = [
  projectsStep,
  billingStep,
  apisStep,
  bucketStep,
  repoInputsStep,
];
/** The cloud-run steps after a successful apply. */
export const CLOUD_RUN_FINISH_STEPS = [variablesStep];
