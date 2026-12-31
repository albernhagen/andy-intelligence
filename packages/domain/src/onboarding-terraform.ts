import {
  APPLY_APPROVAL_ENVIRONMENT,
  APPLY_ENVIRONMENT,
  PLAN_APPROVAL_ENVIRONMENT,
  PLAN_ENVIRONMENT,
  TERRAFORM_ENVIRONMENTS,
  type OnboardingCheck,
  type OnboardingStep,
  type TerraformEnvironment,
} from "@andy/contracts";

/**
 * The setup step for the GitHub environments Terraform plans and applies wait in (AI-1483,
 * ADR-0734). The App creates them when a platform files PR merges; this shows what GitHub holds
 * now. Split from `onboarding.ts` for size; pure like it.
 */

/** One Terraform environment as the App reads it from GitHub. */
export interface TerraformEnvironmentFact {
  name: TerraformEnvironment;
  /**
   * `right`: as the App creates it. `app_creates`: missing, and the App's to make. `needs_andy`:
   * it differs, which the App never changes, or it is missing and the App can't make it.
   */
  state: "right" | "app_creates" | "needs_andy";
  /** Why it needs Andy; null otherwise. */
  detail: string | null;
  /** Secrets a workflow reads in it that neither it nor the repo has. Names only. */
  missingSecrets: string[];
}

/** A workflow job that runs in one of the Terraform environments, and the secrets it reads. */
export interface TerraformEnvironmentUse {
  environment: TerraformEnvironment;
  secrets: string[];
}

const isTerraform = (name: string | undefined): name is TerraformEnvironment =>
  (TERRAFORM_ENVIRONMENTS as readonly string[]).includes(name ?? "");

/** The indent of the first line with text. */
const indentOf = (lines: readonly string[]) =>
  /^ */.exec(lines.find((l) => l.trim()) ?? "")?.[0] ?? "";

/** The environment a job's lines name (`environment: x`, `{ name: x }` or a nested `name: x`). */
function jobEnvironment(job: readonly string[]): string | undefined {
  const indent = indentOf(job);
  const key = `${indent}environment:`;
  const at = job.findIndex((l) => l.startsWith(key));
  const [line, ...next] = at < 0 ? [] : job.slice(at);
  if (line === undefined) return undefined;
  const inline = line.slice(key.length).trim();
  const end = next.findIndex((l) => l.trim() && !l.startsWith(`${indent} `));
  const nested = next.slice(0, end < 0 ? undefined : end).find((l) => /^ *name:/.test(l));
  const value = /name:\s*([^,}]+)/.exec(inline)?.[1] ?? (inline || nested?.replace(/^ *name:/, ""));
  return value?.trim().replace(/^(["'])(.*)\1$/, "$2");
}

/**
 * The jobs in a workflow file that run in a Terraform environment. Reads the plain block layout
 * every workflow here uses; the text is the project's own and only names are taken from it.
 */
export function terraformEnvironmentUses(workflow: string): TerraformEnvironmentUse[] {
  const lines = workflow.split(/\r?\n/).map((l) => l.replace(/(^|\s)#.*$/, "").trimEnd());
  const start = lines.indexOf("jobs:");
  if (start < 0) return [];
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => /^\S/.test(l));
  const body = end < 0 ? rest : rest.slice(0, end);
  const indent = indentOf(body);
  const jobs: string[][] = [];
  for (const line of body) {
    if (line.startsWith(indent) && /^\S/.test(line.slice(indent.length))) jobs.push([]);
    else jobs.at(-1)?.push(line);
  }
  return jobs.flatMap((job) => {
    const environment = jobEnvironment(job);
    if (!isTerraform(environment)) return [];
    const names = [...job.join("\n").matchAll(/\bsecrets\.([A-Za-z_]\w*)/g)].map((m) => m[1] ?? "");
    const secrets = [...new Set(names)].filter((n) => n !== "GITHUB_TOKEN");
    return [{ environment, secrets }];
  });
}

const RULES: Record<TerraformEnvironment, string> = {
  [PLAN_APPROVAL_ENVIRONMENT]: "waits for your approval, any branch, no secrets",
  [PLAN_ENVIRONMENT]: "behind the App's secrets check, any branch",
  [APPLY_APPROVAL_ENVIRONMENT]: "waits for your approval, main only",
  [APPLY_ENVIRONMENT]: "main only",
};

const MISSING = {
  /** The platform files PR isn't merged yet: its merge creates the environment. */
  before: "the App creates it when the platform files PR merges",
  /** It merged, so this one came later or its create failed: only the next such merge tries again. */
  after:
    "missing: the App creates it when the next platform files PR merges. If it couldn't, Needs-you says why. To have it now, create it in the browser with these rules",
};

type Fact =
  { kind: "read"; value: TerraformEnvironmentFact[] } | { kind: "unknown"; error: string };

function environmentCheck(e: TerraformEnvironmentFact, filesMerged: boolean): OnboardingCheck {
  const label = `Environment ${e.name}: ${RULES[e.name]}`;
  if (e.state === "right") return { label, status: "done", detail: null };
  const detail =
    e.state === "app_creates"
      ? MISSING[filesMerged ? "after" : "before"]
      : `${e.name}: ${e.detail}`;
  return { label, status: "not_yet", detail };
}

/**
 * A secret nobody set. Before the guided deploy it is that step's to set. After, the app can't
 * tell a needed secret from an optional one, so Andy adds it or marks the step done. A mark covers
 * the whole step, so it is offered (`unknown`) only once every environment is right: it must never
 * hide an environment that is missing or differs.
 */
function secretsCheck(
  e: TerraformEnvironmentFact,
  deployDone: boolean,
  allRight: boolean,
): OnboardingCheck {
  const label = `Secrets for ${e.name}`;
  const names = e.missingSecrets.join(", ");
  if (!deployDone) {
    const detail = `${names} not set in ${e.name} yet: the guided deploy sets it (step Deploy environments)`;
    return { label, status: "not_yet", detail };
  }
  const unset = `${names} not set in ${e.name} or the repo; only you have the values. Add them in the browser`;
  return allRight
    ? {
        label,
        status: "unknown",
        detail: `${unset}, or mark this step done if the workflow works without them`,
      }
    : { label, status: "not_yet", detail: `${unset}. Fix the environments above first` };
}

/** The Terraform environments step. Its link is set only while Andy has something to fix. */
export function terraformEnvironmentsStep(input: {
  /** An empty list: no workflow and no deploy uses Terraform. Undefined: the repo wasn't read. */
  fact: Fact | undefined;
  /** Why the repo couldn't be read, when `fact` is undefined. */
  why: string | null;
  /** Every platform file is on main, so the merge that creates the environments has happened. */
  filesMerged: boolean;
  /** The guided deploy has run, or this project has none. */
  deployDone: boolean;
  /** The repo's environments page. */
  link: OnboardingStep["link"];
}): Omit<OnboardingStep, "status" | "marked" | "label" | "owner"> {
  const { fact, filesMerged, deployDone, link } = input;
  const step = { key: "terraform_environments" as const, commands: [], how: "live" as const };
  if (fact?.kind !== "read") {
    const detail = fact?.error ?? input.why;
    return {
      ...step,
      instruction: "The GitHub environments Terraform waits in couldn't be read. Nothing to run.",
      link,
      checks: [{ label: "Terraform environments", status: "unknown", detail }],
    };
  }
  if (fact.value.length === 0) {
    return {
      ...step,
      instruction: "Nothing to set up: this project doesn't use Terraform.",
      link: null,
      checks: [{ label: "No Terraform in this project", status: "done", detail: null }],
    };
  }
  const missing = fact.value.filter((e) => e.missingSecrets.length > 0);
  const differs = fact.value.some((e) => e.state === "needs_andy");
  const toCreate = fact.value.some((e) => e.state === "app_creates");
  const forAndy = differs || (filesMerged && toCreate) || (deployDone && missing.length > 0);
  return {
    ...step,
    instruction:
      "The GitHub environments where Terraform plans and applies run, two of them waiting for your approval. The App creates each missing one when a platform files PR merges, and never changes one that exists. Nothing to run. If one differs, fix it in the browser.",
    link: forAndy ? link : null,
    // Nothing may ever merge again to create a missing one, so the brief, plan and builds go on.
    ...(toCreate && !differs ? { canWait: true } : {}),
    checks: [
      ...fact.value.map((e) => environmentCheck(e, filesMerged)),
      ...missing.map((e) => secretsCheck(e, deployDone, !differs && !toCreate)),
    ],
  };
}
