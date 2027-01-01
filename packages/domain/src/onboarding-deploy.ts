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

/** Whether a trigger's branch filters let `branch` through; without any, every branch does. */
function coversBranch(trigger: Data, branch: string): boolean {
  if (trigger.branches != null) return covers(trigger.branches, branch);
  const ignored = trigger["branches-ignore"];
  return ignored == null || !covers(ignored, branch);
}

/** Whether a workflow's `on` starts it on a push to `branch`. */
function runsOnPush(on: unknown, branch: string): boolean {
  if (!isMap(on)) return list(on).includes("push");
  if (!Object.hasOwn(on, "push")) return false;
  const push = isMap(on.push) ? on.push : {};
  // With only tag filters, a push to a branch starts nothing.
  const tagsOnly = push.tags != null || push["tags-ignore"] != null;
  const anyBranch = push.branches == null && push["branches-ignore"] == null;
  return !(tagsOnly && anyBranch) && coversBranch(push, branch);
}

/** Whether workflow file `text` starts on a push to `branch`. Throws when it isn't YAML. */
export function startsOnPush(parseYaml: ParseYaml, text: string, branch: string): boolean {
  const root = parseYaml(text);
  return isMap(root) && runsOnPush(root.on, branch);
}

/** A step's action, or a job's reusable workflow, without its owner and version. */
const actionOf = (step: Data) => (str(step.uses).split("@")[0] ?? "").replace(/^[^/]*\//, "");
/** A step's script without its comment lines. */
const scriptOf = (step: Data) => str(step.run).replace(/^[ \t]*#.*$/gm, "");

/** Our own Terraform apply waits for a running deploy (`terraform-apply/wait-for-deploy`). */
const ships = (step: Data) =>
  (/deploy/i.test(actionOf(step)) && !/terraform/i.test(actionOf(step))) ||
  /\bgcloud[\s\\]+run[\s\\]+deploy\b/.test(scriptOf(step));

/** What a script's text holds that must not split it: `${{ }}`, an escape, a string, a comment. */
const QUOTED = /\$\{\{[^{}]*\}\}|\\[\s\S]|'[^']*'|"(?:[^"\\]|\\[\s\S])*"|(?<=\s)#.*/g;
const SEPARATOR = /\n|&&|\|\|?|;|(?<![<>])&(?!>)|\$\((?!\()|`/;
/** Shell words and variables before a command: `if ! TF_LOG=info terraform plan`. */
const LEAD =
  /^(?:(?:if|then|else|elif|while|until|do|time|!|[({])(?=\s|$)|\(|[A-Za-z_]\w*=\S*|\s)+/;

/**
 * A script's commands, one by one. Strings are blanked, but a command inside one (`"$(…)"`) is
 * kept. Not a full shell reader: what it misreads counts as a command of its own, so the step
 * is noticed rather than missed.
 */
const commandsOf = (step: Data) =>
  scriptOf(step)
    .replace(QUOTED, (text) => {
      if (text === "\\\n" || text.startsWith("#")) return " ";
      const inner = text.startsWith('"') ? text.search(/\$\((?!\()|`/) : -1;
      return inner < 0 ? "_" : `_${text.slice(inner, -1)}`;
    })
    .split(SEPARATOR)
    .map((command) => command.replace(LEAD, "").trim())
    .filter((command) => command !== "");

const isTerraform = (command: string) => /^(?:terraform|tofu)(?=\s|\)|$)/.test(command);
/** Prints, moves around or tests something: ships nothing itself. */
const isHarmless = (command: string) =>
  /^(?:(?:echo|printf|set|cd|export|mkdir|cat|tee|grep|jq|test|true|exit|for|done|fi|\[\[?)(?=[\s)]|$)|[)}])/.test(
    command,
  );

/** Checks out, signs in or installs a tool: work any workflow does around its real job. */
const prepares = (step: Data) =>
  /^actions\//.test(str(step.uses)) ||
  /(^|\/)(auth|login|setup|configure)[\w-]*$/.test(actionOf(step));

/** Whether a step runs Terraform, and whether it does any other real work. */
function workOf(step: Data): { terraform: boolean; other: boolean } {
  if (step.uses !== undefined) {
    const terraform = /terraform|tofu/i.test(actionOf(step));
    return { terraform, other: !terraform && !prepares(step) };
  }
  const commands = commandsOf(step);
  return {
    terraform: commands.some(isTerraform),
    other: commands.some((c) => !isTerraform(c) && !isHarmless(c)),
  };
}

const NAMED_DEPLOY = /(?<![a-z0-9])deploy(?![a-z0-9])/i;
const FOLDER = ".github/workflows/";

/** What one workflow file says, as far as deploying goes. */
interface Workflow {
  file: string;
  /** What another workflow's `workflow_run` calls it: its name, else its path. */
  title: string;
  onPush: boolean;
  /** The workflows it runs after (`workflow_run`), when that covers the default branch. */
  follows: string[];
  /** The repo's workflow files its jobs call. */
  calls: string[];
  named: boolean;
  ships: boolean;
  terraform: boolean;
  other: boolean;
}

/** Reads one file; null when it isn't a workflow. Throws when its text isn't YAML. */
function readWorkflow(
  parseYaml: ParseYaml,
  { name, text }: { name: string; text: string },
  branch: string,
  files: ReadonlySet<string>,
): Workflow | null {
  const root = parseYaml(text);
  if (!isMap(root)) return null;
  const after = isMap(root.on) && isMap(root.on.workflow_run) ? root.on.workflow_run : null;
  const calls: string[] = [];
  const steps: Data[] = [];
  for (const job of Object.values(isMap(root.jobs) ? root.jobs : {}).filter(isMap)) {
    const called = str(job.uses).replace(/^\.\//, "").replace(FOLDER, "");
    // A called file that wasn't read is judged by its name, as an action is.
    if (str(job.uses).startsWith(`./${FOLDER}`) && files.has(called)) calls.push(called);
    else steps.push(job, ...list(job.steps).filter(isMap));
  }
  const work = steps.map(workOf);
  return {
    file: name,
    title: str(root.name) || FOLDER + name,
    onPush: runsOnPush(root.on, branch),
    follows: after && coversBranch(after, branch) ? list(after.workflows).map(String) : [],
    calls,
    named: NAMED_DEPLOY.test(name) || NAMED_DEPLOY.test(str(root.name)),
    ships: steps.some(ships),
    terraform: work.some((w) => w.terraform),
    other: work.some((w) => w.other),
  };
}

/**
 * The workflows a push starts: directly, or after another one (`workflow_run`). One that follows a
 * workflow we didn't read (the platform's own `ci.yml`, say) counts: most of those run on push.
 */
function startedByPush(workflows: readonly Workflow[]): Set<Workflow> {
  const read = new Set(workflows.map((w) => w.title));
  const started = new Set(workflows.filter((w) => w.onPush));
  const titles = new Set([...started].map((w) => w.title));
  for (let before = -1; before !== started.size;) {
    before = started.size;
    for (const w of workflows) {
      if (!w.follows.some((title) => titles.has(title) || !read.has(title))) continue;
      started.add(w);
      titles.add(w.title);
    }
  }
  return started;
}

/** A workflow and every one it calls, directly or not. */
function withCalled(start: Workflow, byFile: ReadonlyMap<string, Workflow>): Workflow[] {
  const all = new Set([start]);
  // A set visits what is added while it is walked.
  for (const w of all) {
    for (const file of w.calls) {
      const called = byFile.get(file);
      if (called) all.add(called);
    }
  }
  return [...all];
}

/**
 * The names of the workflows that deploy on push to `branch`; one that calls a deploy workflow is
 * named itself, since the push starts it. Unknown when none is found but one couldn't be read:
 * that one may deploy.
 * @public Used by apps/api through `exports.gen.ts`, which knip doesn't follow.
 */
export function deployWorkflows(
  parseYaml: ParseYaml,
  files: readonly WorkflowFile[],
  branch: string,
): Fact<string[]> {
  const unread: string[] = [];
  const workflows: Workflow[] = [];
  const readable = new Set(files.filter((f) => f.text !== null).map((f) => f.name));
  for (const { name, text } of files) {
    try {
      const workflow =
        text === null ? null : readWorkflow(parseYaml, { name, text }, branch, readable);
      if (text === null) unread.push(name);
      else if (workflow) workflows.push(workflow);
    } catch {
      // Most files don't name a deploy: a broken one that can't deploy raises no doubt.
      if (/deploy/i.test(name + text) && /push|workflow_(run|call)/.test(text ?? "")) {
        unread.push(name);
      }
    }
  }
  const byFile = new Map(workflows.map((w) => [w.file, w]));
  /** Plans or applies Terraform and does nothing else, whatever its name says. */
  const onlyTerraform = (all: Workflow[]) =>
    all.some((w) => w.terraform) && !all.some((w) => w.other);
  const deploys = (w: Workflow) => w.ships || (w.named && !onlyTerraform(withCalled(w, byFile)));
  const started = startedByPush(workflows);
  const found = workflows
    .filter((w) => started.has(w) && withCalled(w, byFile).some(deploys))
    .map((w) => w.file);
  return found.length === 0 && unread.length > 0
    ? { kind: "unknown", error: `couldn't read ${firstNames(unread)}` }
    : { kind: "read", value: found };
}

/**
 * Of the workflows that deploy, those a push starts itself: the only ones Own workflow takes
 * (AI-1517), so the only ones the setup page offers it for. One that follows another
 * (`workflow_run`) deploys too, but saving it is refused.
 * @public Used by apps/api through `exports.gen.ts`, which knip doesn't follow.
 */
export function startedDirectly(
  parseYaml: ParseYaml,
  files: readonly WorkflowFile[],
  deploys: Fact<string[]>,
  branch: string,
): string[] {
  if (deploys.kind !== "read") return [];
  // `deployWorkflows` named only files it could read, so none of these throws.
  return deploys.value.filter((name) => {
    const text = files.find((f) => f.name === name)?.text;
    return text != null && startsOnPush(parseYaml, text, branch);
  });
}

const workflowPage = (file: string) => `/actions/workflows/${encodeURIComponent(file)}`;

type Spec = Omit<OnboardingStep, "status" | "marked" | "label" | "owner">;

/** The step while the deploy kind is `none`: done only when no workflow read here deploys. */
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
      instruction: `Nothing to apply: the deploy kind is none, and none of the repo's own workflows deploys on push to ${branch}. A file with a platform file's name, such as ci.yml or e2e.yml, isn't read, so a deploy in one doesn't show here.`,
      how: "live",
      checks: [{ label: "Deploy kind none", status: "done", detail: null }],
    };
  }
  const names = firstNames(workflows.value);
  // Own workflow is the fix only for a file saving would take.
  const own = input.ownWorkflows?.[0];
  const check: OnboardingCheck = marked
    ? { label: `Deploys its own way: ${names}`, status: "done", detail: null }
    : {
        label: `Deploys on push to ${branch}: ${names}`,
        status: "not_yet",
        detail: own
          ? "set the deploy kind to Own workflow"
          : "started by another workflow: mark this step done",
      };
  const unfollowed = `This project deploys on push to ${branch} (${names}), but its deploy kind is none, so the platform doesn't check or record those deploys, or fix a failed one.`;
  const cloudRun =
    "it opens a platform files PR that adds deploy.yml and replaces terraform-apply.yml";
  return {
    ...step,
    instruction: own
      ? `${unfollowed} Set the deploy kind to Own workflow in project settings → Defaults and name the file: the platform then follows its deploys. If the repo ships one image to one Cloud Run service, Cloud Run adds promote and rollback: ${cloudRun}.`
      : `${unfollowed} Another workflow starts this deploy, and Own workflow can't follow that yet: its file must run on push itself. If the repo ships one image to one Cloud Run service, set the deploy kind to cloud-run in project settings → Defaults: ${cloudRun}. Otherwise mark this step done: the platform doesn't follow those deploys.`,
    link: github("Open the workflow", workflowPage(own ?? first)),
    ...(own && { settings: "defaults" as const }),
    how: "hand",
    checks: [check],
  };
}

/**
 * Applying the template Terraform root the platform files PR seeds in `infra/` (AI-109: M6.22) and
 * setting the repo variables from its output, by the guided deploy command (AI-1338). A project
 * with deploy kind `none` has nothing to apply, so the step only looks for a workflow that deploys
 * all the same (AI-1505); `own-workflow` has nothing to apply either: its workflow deploys it
 * (AI-1517). Any other kind seeds a root with a `repo_variables` output
 * (ADR-0114: the release contract), so the commands hold for a later kind too.
 */
export function deployEnvStep(input: {
  deployKind: DeployKind;
  /** The file an `own-workflow` project names. */
  deployWorkflow: string | null;
  /** The project has a succeeded deployment. */
  deployed: boolean;
  /** The workflows that deploy on push. Undefined: the repo wasn't read, and `why` says why. */
  workflows: Fact<string[]> | undefined;
  /** Those of them a push starts itself, which Own workflow takes. */
  ownWorkflows: readonly string[] | undefined;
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
  if (input.deployKind === "own-workflow") {
    const file = input.deployWorkflow;
    return {
      key: "deploy_env",
      instruction:
        "Nothing to apply: this project deploys itself with its own workflow, and the platform follows those deploys.",
      commands: [],
      link: file === null ? null : input.github("Open the workflow", workflowPage(file)),
      how: "live",
      checks: [
        {
          label: `Deploys with its own workflow${file ? `: ${file}` : ""}`,
          status: "done",
          detail: null,
        },
      ],
    };
  }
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
