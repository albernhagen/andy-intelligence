import type { ChangedFile, CodeHost, PullRequest } from "@andy/contracts";
import type { SecurityFromMain } from "./gate-access";
import { shown } from "./gate-manifest";
import type { ReviewedHead } from "./review-dispatch";

/**
 * Which GitHub workflow edits merge without Andy (AI-1434, ADR-0745). `.github/` is kept because a
 * merged workflow runs with whatever access it names. An edit that adds no access may merge on
 * green once both reviews started from the default branch passed on this head (ADR-0715): the PR's
 * own review workflows give such a PR no agent review.
 *
 * Three questions, all answered from the parsed files, never from the diff's text:
 * - May this file change without Andy at all? Not when it deploys, merges, posts checks, reviews
 *   PRs, holds an identity token (`CHECKS_ITS_JOBS` is the exception) or reads any secret but the
 *   model credential.
 * - Does the edit add access? Any new secret, write permission, environment, trigger, action,
 *   runner or container does, and so does a value newly pasted into a script.
 * - Does it change a job that holds an identity token (`id-token`)? That token deploys, gets tokens
 *   that push to repos, or reports as the platform, so any change to such a job holds.
 *
 * What it can't see is a changed script line in a job that already holds the model credential:
 * the two reviews are the only check on that (R-AI-1434). Fail closed: a file that is new, gone,
 * renamed, unread or not in the expected shape holds the PR.
 */

const WORKFLOW = /^\.github\/workflows\/[\w.-]+\.ya?ml$/;
/** Workflows read per PR (ADR-0028: two host reads each); more are held. */
export const MAX_WORKFLOWS = 10;
const MAX_WHY = 5;

/**
 * A job with an identity token acts on what the jobs before it hand over, so its whole file waits.
 * Not this one: its other jobs are untrusted by design (an agent's own output), and the jobs with
 * the token check everything they take from them. A change to those jobs themselves still waits.
 */
const CHECKS_ITS_JOBS = [".github/workflows/claude-executor.yml"];

/** Environments that hold only the model credential (`GATED_ENVIRONMENTS` lists the others). */
const MODEL_ENVIRONMENTS = ["agent", "preview-check"];
const MODEL_SECRETS = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "GITHUB_TOKEN"];

type Json = Record<string, unknown>;
const isMap = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/** Every key GitHub documents. Another one may be new access this file doesn't know. */
const KEYS = {
  workflow: "name run-name on permissions env defaults concurrency jobs",
  job: "name permissions needs if runs-on environment concurrency outputs env defaults steps timeout-minutes strategy continue-on-error container services uses with secrets",
  step: "id if name uses run working-directory shell with env continue-on-error timeout-minutes",
};
const onlyKnown = (map: Json, level: keyof typeof KEYS) =>
  Object.keys(map).every((k) => KEYS[level].split(" ").includes(k));

interface Workflow {
  root: Json;
  jobs: Record<string, Json>;
}

/**
 * Reads YAML as plain data. Must throw on anything two parsers could read differently: a syntax
 * error or warning, a repeated key, an alias. The API brings it, so the domain needs no package.
 */
export type ParseYaml = (text: string) => unknown;

/** The file as data; null when it isn't a plain workflow (unreadable YAML or an unknown key). */
function parseWorkflow(parseYaml: ParseYaml, text: string): Workflow | null {
  try {
    const root = parseYaml(text);
    if (!isMap(root) || !isMap(root.jobs) || !onlyKnown(root, "workflow")) return null;
    const jobs: [string, Json][] = [];
    for (const [id, job] of Object.entries(root.jobs)) {
      if (!isMap(job) || !onlyKnown(job, "job")) return null;
      const steps = job.steps ?? [];
      if (!Array.isArray(steps) || !steps.every((s) => isMap(s) && onlyKnown(s, "step"))) {
        return null;
      }
      jobs.push([id, job]);
    }
    // Not by assignment: that would lose a job named `__proto__`.
    return { root, jobs: Object.fromEntries(jobs) };
  } catch {
    return null;
  }
}

/**
 * The `${{ }}` expressions in a value. Read as GitHub does: a `}}` inside a quoted string doesn't
 * end one. An expression with no end is returned to the end of the text.
 */
export function expressions(text: string): string[] {
  const found: string[] = [];
  let from = text.indexOf("${{");
  while (from >= 0) {
    let at = from + 3;
    for (let quoted = false; at < text.length; at++) {
      if (text[at] === "'") quoted = !quoted;
      else if (!quoted && text.startsWith("}}", at)) break;
    }
    found.push(text.slice(from + 3, at).trim());
    from = text.indexOf("${{", at);
  }
  return found;
}

interface Expression {
  /** Where it is, without the step's place in the list: `steps.env.TOKEN`. */
  path: string;
  /** The step's or job's own `uses`: which action gets the value. */
  uses: string;
  text: string;
}

/** Every expression under `value`; an `if` is one with or without its braces. */
function expressionsIn(value: unknown, path = "", uses = ""): Expression[] {
  if (typeof value === "string") {
    const inIf = /(^|\.)if$/.test(path) && !value.includes("${{");
    return (inIf ? [value] : expressions(value)).map((text) => ({ path, uses, text }));
  }
  if (Array.isArray(value)) return value.flatMap((v) => expressionsIn(v, path, uses));
  if (!isMap(value)) return [];
  const own = typeof value.uses === "string" ? value.uses : uses;
  return Object.entries(value).flatMap(([k, v]) => [
    // A key can hold an expression too.
    ...expressions(k).map((text) => ({ path: `${path}.(key)`, uses: own, text })),
    ...expressionsIn(v, path ? `${path}.${k}` : k, own),
  ]);
}

const readsSecrets = (e: Expression) => /\bsecrets\b/i.test(e.text);
/** Whether an expression reads named model secrets only; `secrets[x]` or all of them don't count. */
const modelSecretsOnly = (e: Expression) => {
  const reads = e.text.match(/\bsecrets\b/gi) ?? [];
  const named = [...e.text.matchAll(/\bsecrets\.([\w-]+)/gi)].map((m) => m[1] ?? "");
  return named.length === reads.length && named.every((n) => MODEL_SECRETS.includes(n));
};

/** A job's write grants, its own or the workflow's; `default`: neither says, so the repo decides. */
function writes(job: Json, root: Json): string[] {
  const granted = job.permissions ?? root.permissions;
  if (granted === undefined || granted === null) return ["default"];
  if (typeof granted === "string") return granted === "read-all" ? [] : [granted];
  if (!isMap(granted)) return ["default"];
  return Object.entries(granted).flatMap(([k, v]) => (v === "read" || v === "none" ? [] : [k]));
}

const environmentOf = (job: Json): string | null => {
  const env = isMap(job.environment) ? job.environment.name : job.environment;
  if (env === undefined || env === null) return null;
  return typeof env === "string" ? env : JSON.stringify(env);
};

/** Why nobody but Andy changes this workflow, whatever the edit; null when an edit may merge. */
function ownAccess(path: string, { root, jobs }: Workflow): string | null {
  const all = Object.values(jobs);
  const environments = all.map(environmentOf).filter((e) => e !== null);
  if (environments.some((e) => !MODEL_ENVIRONMENTS.includes(e))) {
    return "it uses an environment that holds more than the model token";
  }
  if (all.some((job) => writes(job, root).some((w) => w !== "id-token"))) {
    return "it has a write permission";
  }
  if (!CHECKS_ITS_JOBS.includes(path) && all.some((job) => writes(job, root).length > 0)) {
    return "it has a job that holds an identity token";
  }
  if (
    all.some((job) => job.secrets === "inherit") ||
    expressionsIn(root).some((e) => readsSecrets(e) && !modelSecretsOnly(e))
  ) {
    return "it reads more secrets than the model token";
  }
  return null;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Values of `head` left over once each of `base`'s is taken away once. */
function gained(base: string[], head: string[]): string[] {
  const left = [...base];
  return head.filter((value) => {
    const at = left.indexOf(value);
    if (at >= 0) left.splice(at, 1);
    return at < 0;
  });
}

/** What a workflow runs on or with: any value the default branch's copy doesn't have is new. */
function machinery({ jobs }: Workflow): { actions: string[]; machines: string[] } {
  const list = Object.values(jobs);
  const steps = list.flatMap((job) => (job.steps ?? []) as Json[]);
  const values = (all: unknown[]) =>
    all.filter((v) => v !== undefined).map((v) => JSON.stringify(v));
  return {
    actions: values([...list, ...steps].map((x) => x.uses)),
    machines: values(list.flatMap((job) => [job["runs-on"], job.container, job.services])),
  };
}

/** The access a job has in `head` and not in `base` (null: a new job), in plain words. */
function jobGains(id: string, base: Json | null, head: Json, from: Json, to: Json): string[] {
  const why: string[] = [];
  const name = shown(id);
  const grants = gained(base ? writes(base, from) : [], writes(head, to));
  if (grants.length > 0) why.push(`job ${name} gets write permission (${grants.join(", ")})`);
  if (environmentOf(head) !== (base ? environmentOf(base) : null)) {
    why.push(`job ${name} changes its environment`);
  }
  const secrets = (job: Json) =>
    expressionsIn(job)
      .filter(readsSecrets)
      .map((e) => JSON.stringify(e));
  if (
    gained(base ? secrets(base) : [], secrets(head)).length > 0 ||
    (head.secrets === "inherit" && base?.secrets !== "inherit")
  ) {
    why.push(`job ${name} reads a secret in a new place`);
  }
  // Its token proves which workflow runs: it deploys, pushes to repos or reports as the platform.
  const settings = (job: Json | null, root: Json) => [root.env, root.defaults, job];
  if (writes(head, to).includes("id-token") && !same(settings(base, from), settings(head, to))) {
    why.push(`job ${name} holds an identity token, so any change to it waits`);
  }
  return why;
}

/** Expressions GitHub pastes into a script before it runs: untrusted text there is code. */
const pasted = (w: Workflow) =>
  expressionsIn(w.root)
    .filter((e) => /\.steps\.(run|with\.script)$/.test(e.path))
    .map((e) => e.text);

/**
 * Why a change of workflow `path` from `base` to `head` (their texts) is Andy's to merge, in plain words;
 * empty when it adds no access. Null text: a new or deleted file, or one that couldn't be read.
 */
export function workflowChange(
  parseYaml: ParseYaml,
  path: string,
  base: string | null,
  head: string | null,
): string[] {
  if (base === null) return ["it is new, or its base couldn't be read"];
  if (head === null) return ["it is deleted, or couldn't be read"];
  const [from, to] = [parseWorkflow(parseYaml, base), parseWorkflow(parseYaml, head)];
  if (!from || !to) return ["its content couldn't be read as a plain workflow"];
  const own = ownAccess(path, from);
  if (own) return [own];

  const why: string[] = [];
  if (!same(from.root.on, to.root.on)) why.push("it changes when the workflow runs");
  const [had, has] = [machinery(from), machinery(to)];
  if (has.actions.some((a) => !had.actions.includes(a))) why.push("it runs a new action");
  if (has.machines.some((m) => !had.machines.includes(m))) {
    why.push("it changes the machine or container it runs on");
  }
  const secretEnv = (w: Workflow) => JSON.stringify(expressionsIn(w.root.env).filter(readsSecrets));
  if (secretEnv(from) !== secretEnv(to)) why.push("it changes a secret every job reads");
  const scripts = new Set(pasted(from));
  if (pasted(to).some((e) => !scripts.has(e))) why.push("it pastes a new value into a script");
  for (const [id, job] of Object.entries(to.jobs)) {
    const before = Object.hasOwn(from.jobs, id) ? (from.jobs[id] ?? null) : null;
    why.push(...jobGains(id, before, job, from.root, to.root));
  }
  return why;
}

export interface WorkflowVerdict {
  /** Changed workflows that hold no PR by themselves. */
  cleared: string[];
  /** One line per workflow that does hold it. */
  notes: string[];
}

/**
 * Whether both reviews started from the default branch passed on this exact commit, from the
 * control plane's own record (`ReviewDispatches.passedOn`): a check's name can be faked by the PR.
 */
export type ReviewedFromMain = (
  projectId: string,
  repo: string,
  pr: Pick<PullRequest, "number" | "headSha">,
) => Promise<boolean>;

/** What the API brings to judge a workflow edit; null where it isn't wired: every one holds. */
export interface WorkflowChecks {
  parseYaml: ParseYaml;
  reviewed: ReviewedFromMain;
  /**
   * AI-1518: the kept security review, for what it says about access and new packages; null when
   * the PR's own workflows review it.
   */
  securityReview: (head: ReviewedHead) => ReturnType<SecurityFromMain>;
}

const UNREVIEWED = "both reviews started from the default branch haven't passed on this commit";

/** Judges each workflow the PR changes. Reads nothing when it changes none. */
export async function judgeWorkflows(
  host: Pick<CodeHost, "readFile">,
  checks: WorkflowChecks | null,
  head: {
    projectId: string;
    repo: string;
    pr: Pick<PullRequest, "number" | "headSha" | "baseRef">;
    files: readonly ChangedFile[];
  },
): Promise<WorkflowVerdict> {
  const { repo, pr } = head;
  // A renamed workflow counts under both names: never cleared.
  const paths = head.files.filter((f) => WORKFLOW.test(f.path) && !f.previousPath);
  const verdict: WorkflowVerdict = { cleared: [], notes: [] };
  const read = paths.slice(0, MAX_WORKFLOWS).map((f) => f.path);
  if (paths.length > read.length) {
    verdict.notes.push(`${paths.length - read.length} more workflows weren't read`);
  }
  if (!checks) {
    verdict.notes.push(...read.map((path) => `${shown(path)}: ${UNREVIEWED}`));
    return verdict;
  }
  const clean: string[] = [];
  await Promise.all(
    read.map(async (path) => {
      let why: string[];
      try {
        const [base, text] = await Promise.all([
          host.readFile(repo, path, pr.baseRef),
          host.readFile(repo, path, pr.headSha),
        ]);
        why = workflowChange(checks.parseYaml, path, base, text);
      } catch {
        why = ["it couldn't be read"];
      }
      if (why.length === 0) clean.push(path);
      else verdict.notes.push(`${shown(path)}: ${why.slice(0, MAX_WHY).join("; ")}`);
    }),
  );
  if (clean.length === 0) return verdict;
  const passed = await checks.reviewed(head.projectId, repo, pr).catch(() => false);
  if (passed) verdict.cleared.push(...clean);
  else verdict.notes.push(...clean.map((path) => `${shown(path)}: ${UNREVIEWED}`));
  return verdict;
}
