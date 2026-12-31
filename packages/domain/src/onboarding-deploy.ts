import type { DeployKind, OnboardingCheck, OnboardingStep } from "@andy/contracts";
import { globMatches } from "./dispatch-conflicts";
import type { ParseYaml } from "./gate-workflow";

/**
 * The setup step for the deploy environments (AI-109: M6.22), and which of a repo's workflows
 * deploy (AI-1505): a project whose deploy kind is `none` may still ship on every merge, and then
 * nothing checks, records or fixes those deploys. Split from `onboarding.ts` for size; pure like
 * it. Workflow text is untrusted: only a file's name is ever shown.
 */

/** One of the repo's own workflow files; `text` is null when it couldn't be read. */
export interface WorkflowFile {
  name: string;
  text: string | null;
}

type Fact<T> = { kind: "read"; value: T } | { kind: "unknown"; error: string };
type Data = Record<string, unknown>;

const isMap = (v: unknown): v is Data => typeof v === "object" && v !== null && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : v == null ? [] : [v]);
const str = (v: unknown) => (typeof v === "string" ? v : "");

/** The first three names, and how many more. */
export const firstNames = (names: readonly string[]) =>
  `${names.slice(0, 3).join(", ")}${names.length > 3 ? ` and ${names.length - 3} more` : ""}`;

/**
 * Whether branch patterns cover `branch`: as on GitHub, the last match wins and `!` excludes.
 * Its rarer signs (`?`, `+`, `[]`) are read as plain characters.
 */
function covers(patterns: unknown, branch: string): boolean {
  const last = list(patterns)
    .map(String)
    .findLast((p) => globMatches(p.replace(/^!/, ""), branch));
  return last !== undefined && !last.startsWith("!");
}

/** Whether a workflow's `on` starts it on a push to `branch`. */
function runsOnPush(on: unknown, branch: string): boolean {
  if (!isMap(on)) return list(on).includes("push");
  if (!Object.hasOwn(on, "push")) return false;
  const push = isMap(on.push) ? on.push : {};
  if (push.branches != null) return covers(push.branches, branch);
  if (push["branches-ignore"] != null) return !covers(push["branches-ignore"], branch);
  // With only tag filters, a push to a branch starts nothing.
  return push.tags == null && push["tags-ignore"] == null;
}

/** A step's action, or a job's reusable workflow, without its owner and version. */
const actionOf = (step: Data) => (str(step.uses).split("@")[0] ?? "").replace(/^[^/]*\//, "");
/** A step's script without its comment lines. */
const scriptOf = (step: Data) => str(step.run).replace(/^[ \t]*#.*$/gm, "");

/** Our own Terraform apply waits for a running deploy (`terraform-apply/wait-for-deploy`). */
const ships = (step: Data) =>
  (/deploy/i.test(actionOf(step)) && !/terraform/i.test(actionOf(step))) ||
  /\bgcloud[\s\\]+run[\s\\]+deploy\b/.test(scriptOf(step));

const usesTerraform = (step: Data) => /terraform|tofu/i.test(actionOf(step) + scriptOf(step));

/** Checks out, signs in, installs a tool or prints: work any workflow does around its real job. */
const prepares = (step: Data) =>
  /^actions\//.test(str(step.uses)) ||
  /(^|\/)(auth|login|setup|configure)[\w-]*$/.test(actionOf(step)) ||
  (step.uses === undefined &&
    scriptOf(step)
      .split("\n")
      .every((line) => /^\s*((echo|printf|set|cd)\b.*)?$/.test(line)));

/** Plans or applies Terraform and does nothing else, whatever its name says. */
const onlyTerraform = (steps: Data[]) =>
  steps.some(usesTerraform) && steps.every((s) => usesTerraform(s) || prepares(s));

const NAMED_DEPLOY = /(?<![a-z0-9])deploy(?![a-z0-9])/i;

/** Whether a workflow deploys on push to `branch`. Throws when its text isn't YAML. */
function deploys(parseYaml: ParseYaml, name: string, text: string, branch: string): boolean {
  // Most files name neither: a broken one that can't deploy raises no doubt.
  if (!text.includes("push") || !/deploy/i.test(name + text)) return false;
  const root = parseYaml(text);
  if (!isMap(root) || !runsOnPush(root.on, branch)) return false;
  const jobs = Object.values(isMap(root.jobs) ? root.jobs : {}).filter(isMap);
  const steps = jobs.flatMap((job) => [job, ...list(job.steps).filter(isMap)]);
  const named = NAMED_DEPLOY.test(name) || NAMED_DEPLOY.test(str(root.name));
  return steps.some(ships) || (named && !onlyTerraform(steps));
}

/**
 * The names of the workflows that deploy on push to `branch`. Unknown when none is found but one
 * couldn't be read: that one may deploy.
 * @public Used by apps/api through `exports.gen.ts`, which knip doesn't follow.
 */
export function deployWorkflows(
  parseYaml: ParseYaml,
  files: readonly WorkflowFile[],
  branch: string,
): Fact<string[]> {
  const found: string[] = [];
  const unread: string[] = [];
  for (const { name, text } of files) {
    try {
      if (text === null) unread.push(name);
      else if (deploys(parseYaml, name, text, branch)) found.push(name);
    } catch {
      unread.push(name);
    }
  }
  return found.length === 0 && unread.length > 0
    ? { kind: "unknown", error: `couldn't read ${firstNames(unread)}` }
    : { kind: "read", value: found };
}

type Spec = Omit<OnboardingStep, "status" | "marked" | "label" | "owner">;

/** The step while the deploy kind is `none`: done only when no workflow deploys either. */
function noKindStep(input: Parameters<typeof deployEnvStep>[0]): Spec {
  const { workflows, why, branch, marked, github } = input;
  const step = { key: "deploy_env" as const, commands: [], link: null };
  if (workflows?.kind !== "read") {
    const detail = workflows?.error ?? why;
    return {
      ...step,
      instruction:
        "Can't tell whether this project deploys: its deploy kind is none, but its workflows couldn't be read. Press Check again.",
      how: "live",
      checks: [{ label: "Workflows that deploy on push", status: "unknown", detail }],
    };
  }
  const [first] = workflows.value;
  if (first === undefined) {
    return {
      ...step,
      instruction: `Nothing to apply: the deploy kind is none, and no workflow deploys on push to ${branch}.`,
      how: "live",
      checks: [{ label: "Deploy kind none", status: "done", detail: null }],
    };
  }
  const names = firstNames(workflows.value);
  const check: OnboardingCheck = marked
    ? { label: `Deploys its own way: ${names}`, status: "done", detail: null }
    : {
        label: `Deploys on push to ${branch}: ${names}`,
        status: "not_yet",
        detail: "set the deploy kind, or mark this step done",
      };
  return {
    ...step,
    instruction: `This project deploys on push to ${branch} (${names}), but its deploy kind is none, so the platform doesn't check or record those deploys, or fix a failed one. If the repo ships one image to one Cloud Run service, set the deploy kind to cloud-run in project settings → Defaults: that opens a platform files PR that adds deploy.yml and replaces terraform-apply.yml. Otherwise mark this step done: the project deploys its own way, and the platform doesn't follow those deploys.`,
    link: github("Open the workflow", `/actions/workflows/${encodeURIComponent(first)}`),
    how: "hand",
    checks: [check],
  };
}

/**
 * Applying the template Terraform root the platform files PR seeds in `infra/` (AI-109: M6.22) and
 * setting the repo variables from its output, by the guided deploy command (AI-1338). A project
 * with deploy kind `none` has nothing to apply, so the step only looks for a workflow that deploys
 * all the same (AI-1505). Any kind but `none` seeds a root with a `repo_variables` output
 * (ADR-0114: the release contract), so the commands hold for a later kind too.
 */
export function deployEnvStep(input: {
  deployKind: DeployKind;
  /** The project has a succeeded deployment. */
  deployed: boolean;
  /** The workflows that deploy on push. Undefined: the repo wasn't read, and `why` says why. */
  workflows: Fact<string[]> | undefined;
  why: string | null;
  /** The repo's default branch. */
  branch: string;
  /** Andy marked the step done. */
  marked: boolean;
  /** A link to a page of the repo; null when the project has none. */
  github: (label: string, path: string) => OnboardingStep["link"];
  /** The guided deploy's command line. */
  command: string;
}): Spec {
  if (input.deployKind === "none") return noKindStep(input);
  const link = input.github("Open Actions variables", "/settings/variables/actions");
  // Applied before this step existed: a succeeded deployment proves it; never re-apply.
  if (input.deployed) {
    return {
      key: "deploy_env",
      instruction: "Already applied: the project has a succeeded deployment. Nothing to run.",
      commands: [],
      link,
      how: "live",
      checks: [{ label: "A deployment succeeded", status: "done", detail: null }],
    };
  }
  return {
    key: "deploy_env",
    instruction:
      "Once, for a project not yet deployed. After the platform files PR merges, run the guided deploy in a clone of the repo. It creates the environments, applies them after you type yes, and sets the repo variables. Steps already done are skipped, so run it again after any stop (runbook project-env.md).",
    commands: [{ label: "Deploy the environments", text: input.command }],
    link,
    how: "hand",
    checks: [],
  };
}
