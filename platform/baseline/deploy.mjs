// `deploy`: the guided first deploy of a managed project (AI-1335). Runs in the managed repo on
// Andy's machine and works through a list of steps, stopping where only a person can act. Run it
// again after a stop: steps whose check passes are skipped, so it resumes at the first one that
// isn't done. Non-secret choices (project IDs, billing account, region, alert email) live in a
// gitignored file, never in exported shell variables. Pure where it can be; git, the tools and the terminal are passed in as `io`.
//
// A step (later tickets add them: AI-1336, AI-1337; a managed repo declares its own, AI-1339):
//   { id, title, folder?: repo-relative folder its commands run in (default the repo root),
//     check(ctx) => true when done, else false or a string saying what is missing,
//     action?(ctx) => runs it (no person needed); a string it returns stops the deploy with that
//       message, or
//     person?: { action: what Andy does, link: where, confirm?(ctx): runs when he says it's
//       done, before the check, so his word is the check } (the CLI waits for him) }
// ctx: { root, cwd (the step's folder), choices, run(cmd, args) in cwd, io }.
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import {
  CLOUD_RUN_CHOICES,
  CLOUD_RUN_FINISH_STEPS,
  CLOUD_RUN_SETUP_STEPS,
  LIFECYCLE_FILE,
  listProjects,
} from "./deploy-cloud-run.mjs";
import { DONE_FILE, loadDeclaredSteps } from "./deploy-declared.mjs";
import { GITHUB_APPLY_STEP } from "./deploy-github-apply.mjs";
import { INFRA, PLAN_FILE, TERRAFORM_STEPS, TFVARS } from "./deploy-terraform.mjs";

/** The choices file, from the repo root: gitignored, never committed. */
export const CHOICES_FILE = ".andy/deploy-choices.json";

/**
 * The files the deploy writes in the managed repo. Each must be a plain file git doesn't track,
 * in plain folders, or whoever merges to that repo picks where it writes or what it reads
 * (R-AI-1339).
 */
const LOCAL_FILES = [
  CHOICES_FILE,
  DONE_FILE,
  `${INFRA}/${TFVARS}`,
  LIFECYCLE_FILE,
  `${INFRA}/${PLAN_FILE}`,
];

/**
 * The choices `deploy` asks for once and saves. Each has a strict pattern, so nothing shaped like
 * a token or key can be saved under it. Optional: `options(io)` lists picks (from gcloud),
 * `fallback` (a value, or `(io) => value`) is what a blank answer takes, and `when(io, root)` says
 * whether this repo needs it (AI-1337).
 */
export const CHOICES = [
  {
    key: "projectId",
    question: "Google Cloud project ID for prod",
    pattern: /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/,
    options: listProjects,
  },
  CLOUD_RUN_CHOICES.devProjectId,
  CLOUD_RUN_CHOICES.billingAccount,
  {
    key: "region",
    question: "Cloud Run region",
    pattern: /^[a-z]+-[a-z]+\d$/,
    fallback: "us-central1",
  },
  CLOUD_RUN_CHOICES.alertEmail,
];

/**
 * The steps of the first deploy: cloud-run setup (AI-1337), the repo's own `before-terraform`
 * steps (AI-1339), Terraform (AI-1336), the repo variables (AI-1337), the repo's `end` steps, then
 * Terraform applies from GitHub (AI-1376), last so saying no to it leaves nothing else undone.
 */
export function deploySteps(declared = { "before-terraform": [], end: [] }) {
  return [
    ...CLOUD_RUN_SETUP_STEPS,
    ...declared["before-terraform"],
    ...TERRAFORM_STEPS,
    ...CLOUD_RUN_FINISH_STEPS,
    ...declared.end,
    GITHUB_APPLY_STEP,
  ];
}

/** The shared steps alone, as a repo with no step file gets them. */
export const DEPLOY_STEPS = deploySteps();

/**
 * The tools the steps need, and how to tell each is installed and signed in. A sign-in check is a
 * command and what its result must show; `quiet` ones may print a token, so nothing is captured.
 */
const hasOutput = (r) => r.status === 0 && r.stdout.trim() !== "";
const exitsZero = (r) => r.status === 0;
export const TOOLS = [
  {
    name: "gcloud",
    version: ["--version"],
    signedIn: [
      {
        args: ["auth", "list", "--filter=status:ACTIVE", "--format=value(account)"],
        ok: hasOutput,
      },
      { args: ["auth", "application-default", "print-access-token"], quiet: true, ok: exitsZero },
    ],
    login: "gcloud auth login && gcloud auth application-default login",
  },
  // Terraform signs in through gcloud's application-default login, checked above.
  { name: "terraform", version: ["version"], signedIn: [], login: null },
  {
    name: "gh",
    version: ["--version"],
    signedIn: [{ args: ["auth", "status"], ok: exitsZero }],
    login: "gh auth login",
  },
];

const SECRET_SHAPES = [
  /sk-ant-/i,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /github_pat_/i,
  /\bAIza[0-9A-Za-z_-]{20,}/,
  /\bya29\./,
  /-----BEGIN/,
];

/** Whether `value` looks like a token, key or other secret. */
export function looksSecret(value) {
  return typeof value !== "string" || SECRET_SHAPES.some((re) => re.test(value));
}

/** Problems with saved `choices`: unknown keys, bad shapes, anything secret-looking. */
export function choiceProblems(choices, declared = CHOICES) {
  const problems = [];
  for (const [key, value] of Object.entries(choices)) {
    const c = declared.find((d) => d.key === key);
    if (!c) problems.push(`${key}: not a deploy choice`);
    else if (looksSecret(value)) problems.push(`${key}: looks like a secret; never saved`);
    else if (!c.pattern.test(value))
      problems.push(`${key}: "${value}" isn't a valid ${c.question}`);
  }
  return problems;
}

/** The repo root from `cwd`, or null outside a git repository. */
export function repoRoot(io, cwd) {
  const r = io.exec("git", ["rev-parse", "--show-toplevel"], { cwd });
  return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null;
}

/**
 * The tools that are missing or signed out, one line each (empty when all are ready). Every tool
 * is checked, so Andy sees the whole list at once.
 */
export function preflight(io, tools = TOOLS) {
  const problems = [];
  for (const t of tools) {
    if (io.exec(t.name, t.version).status !== 0) {
      problems.push(`${t.name}: not installed`);
      continue;
    }
    if (t.signedIn.some((c) => !c.ok(io.exec(t.name, c.args, { quiet: c.quiet }))))
      problems.push(`${t.name}: signed out (run \`${t.login}\`)`);
  }
  return problems;
}

/** Why the deploy won't touch its local file `file` (from the repo root), or null. */
function localFileProblem(io, root, file) {
  // Every folder on the way too. With no symlink among them, the path can't leave the repo.
  const parts = file.split("/");
  for (let i = 1; i <= parts.length; i++) {
    const at = parts.slice(0, i).join("/");
    if (io.isSymlink(path.join(root, at)))
      return `${at} is a symlink; replace it with a real file or folder`;
  }
  // icase: a Mac's disk reads a committed `Infra/Terraform.tfvars` as this file. Submodules too.
  const r = io.exec("git", ["ls-files", "--recurse-submodules", "--", `:(icase)${file}`], {
    cwd: root,
  });
  if (r.status !== 0) return `couldn't check whether git tracks ${file}`;
  const tracked = r.stdout.trim();
  return tracked
    ? `git tracks ${tracked}, but the deploy keeps that file local: remove it from the repo, and check any values in your copy are yours`
    : null;
}

/**
 * `io` that checks a local file again at each use: a pull mid-run could have replaced it.
 * `checkLocal` is that check alone, for a file a tool reads or writes itself (the saved plan).
 */
function guardedIo(io, root) {
  const local = new Map(LOCAL_FILES.map((file) => [path.join(root, file), file]));
  const checkLocal = (target) => {
    const problem = local.has(target) && localFileProblem(io, root, local.get(target));
    if (problem) throw new Error(problem);
  };
  const guard =
    (use) =>
    (target, ...args) => {
      checkLocal(target);
      return use(target, ...args);
    };
  return {
    ...io,
    checkLocal,
    readFile: guard(io.readFile),
    writeFile: guard(io.writeFile),
    modifiedAt: guard(io.modifiedAt),
  };
}

/** The saved choices, or {} when there is no file yet. Throws on a file it won't trust. */
export function readChoices(io, root, declared = CHOICES) {
  const text = io.readFile(path.join(root, CHOICES_FILE));
  if (text === null) return {};
  let choices;
  try {
    choices = JSON.parse(text);
  } catch {
    throw new Error(`${CHOICES_FILE} isn't JSON; fix or delete it and run deploy again`);
  }
  if (!choices || typeof choices !== "object" || Array.isArray(choices))
    throw new Error(`${CHOICES_FILE} must hold one JSON object`);
  const problems = choiceProblems(choices, declared);
  if (problems.length) throw new Error(`${CHOICES_FILE}: ${problems.join("; ")}`);
  return choices;
}

/** Saves `choices` after checking them; makes sure git ignores the file first. */
export function saveChoices(io, root, choices, declared = CHOICES) {
  const problems = choiceProblems(choices, declared);
  if (problems.length) throw new Error(`not saved: ${problems.join("; ")}`);
  io.ensureIgnored(root, CHOICES_FILE);
  io.writeFile(path.join(root, CHOICES_FILE), `${JSON.stringify(choices, null, 2)}\n`);
}

/** A choice's fallback for this repo, or "" when it has none or it doesn't fit the pattern. */
function fallbackFor(c, io) {
  const value = typeof c.fallback === "function" ? c.fallback(io) : c.fallback;
  return typeof value === "string" && c.pattern.test(value) ? value : "";
}

/** Andy's answer to a choice: a number picks from `options`, a blank takes the fallback. */
export function answerFor(answer, options, fallback) {
  const a = answer.trim();
  const n = /^\d+$/.test(a) ? Number(a) : 0;
  if (n >= 1 && n <= options.length) return options[n - 1].value;
  return a || fallback;
}

/**
 * Asks for each missing choice this repo needs and saves them. A choice with options lists them
 * (numbered) first; a blank answer takes its fallback.
 */
export async function ensureChoices(io, root, declared = CHOICES) {
  const choices = readChoices(io, root, declared);
  const missing = declared.filter(
    (c) => choices[c.key] === undefined && (!c.when || c.when(io, root)),
  );
  if (missing.length === 0) return choices;
  if (!io.interactive)
    throw new Error(
      `no terminal to ask for: ${missing.map((c) => c.question).join(", ")}. Run deploy in a terminal.`,
    );
  for (const c of missing) {
    // The lists only help Andy pick; a failed gcloud call falls back to typing the value.
    let options = [];
    let fallback = "";
    try {
      options = c.options ? c.options(io) : [];
      fallback = fallbackFor(c, io);
    } catch (e) {
      io.log(`Couldn't list choices for ${c.question}: ${e.message}. Type the value instead.`);
    }
    if (options.length)
      io.log(
        `\n${c.question}, from gcloud:\n${options.map((o, i) => `  ${i + 1}. ${o.label}`).join("\n")}`,
      );
    for (;;) {
      const pick = options.length ? " (a number, or type one)" : "";
      const hint = fallback ? ` [${fallback}]` : "";
      const answer = answerFor(await io.ask(`${c.question}${pick}${hint}: `), options, fallback);
      const problems = choiceProblems({ [c.key]: answer }, declared);
      if (problems.length === 0) {
        choices[c.key] = answer;
        break;
      }
      io.log(problems.join("; "));
    }
  }
  saveChoices(io, root, choices, declared);
  io.log(`Saved to ${CHOICES_FILE} (gitignored); edit or delete it to change them.`);
  return choices;
}

/** The step's folder under `root`; throws when it leaves the repo or the step can't run. */
export function stepFolder(root, step) {
  const cwd = path.resolve(root, step.folder ?? ".");
  const rel = path.relative(root, cwd);
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel))
    throw new Error(`step ${step.id}: folder ${step.folder} is outside the repo`);
  if (!step.person && typeof step.action !== "function")
    throw new Error(`step ${step.id}: needs an action or a person`);
  return cwd;
}

/** A check's result: null when it passes, else what's missing. */
async function checkStep(step, ctx) {
  const r = await step.check(ctx);
  if (r === true) return null;
  return typeof r === "string" && r ? r : "not done";
}

/** Waits for Andy to do a person step; true once its check passes, false if he stops. */
async function waitForPerson(step, ctx, io, failed) {
  // With `confirm` nothing can be checked: his Enter is what marks the step done (AI-1482).
  const then = step.person.confirm
    ? "The deploy can't check this step. Do it at the link, then press Enter to mark it done."
    : `Not done yet: ${failed}`;
  io.log(`\nYour turn: ${step.person.action}\n  ${step.person.link}\n${then}`);
  if (!io.interactive) {
    io.log("Do it, then run deploy again.");
    return false;
  }
  for (;;) {
    const answer = await io.ask("Press Enter when done, or type q to stop: ");
    if (answer.trim().toLowerCase() === "q") return false;
    if (step.person.confirm) await step.person.confirm(ctx);
    const still = await checkStep(step, ctx);
    if (still === null) return true;
    io.log(`Still not done: ${still}`);
  }
}

/**
 * Runs the steps in order. A step whose check passes is skipped; one that needs no person runs its
 * action and must then pass its check; a person step waits for Andy. Returns the exit code: 0
 * when every step is done, 1 at the first that isn't.
 */
export async function runSteps(steps, { root, choices }, io) {
  for (const [i, step] of steps.entries()) {
    const label = `[${i + 1}/${steps.length}] ${step.id}: ${step.title}`;
    const cwd = stepFolder(root, step);
    const ctx = {
      root,
      cwd,
      choices,
      io,
      run: (cmd, args, opts) => io.exec(cmd, args, { ...opts, cwd }),
    };
    const before = await checkStep(step, ctx);
    if (before === null) {
      io.log(`${label}: already done`);
      continue;
    }
    if (step.person) {
      if (!(await waitForPerson(step, ctx, io, before))) {
        io.log(`Stopped at ${label}.`);
        return 1;
      }
    } else {
      io.log(`${label}: running`);
      const stop = await step.action(ctx);
      if (typeof stop === "string" && stop) {
        io.error(`Stopped at ${label}: ${stop}`);
        return 1;
      }
      const after = await checkStep(step, ctx);
      if (after !== null) {
        io.error(`Stopped at ${label}: its check failed after the action: ${after}`);
        return 1;
      }
    }
    io.log(`${label}: done`);
  }
  return 0;
}

/**
 * `deploy`, end to end: repo root, its local files (a symlinked or tracked one stops it here), the
 * repo's declared steps (a bad step file stops it here, before any step), tools and sign-ins,
 * choices, then the steps.
 */
export async function deployCommand(io, { cwd = process.cwd(), steps } = {}) {
  const root = repoRoot(io, cwd);
  if (!root) {
    io.error("deploy must run inside the managed repo: no git repository here.");
    return 1;
  }
  // A Set: a symlinked folder is the same problem for each file in it.
  const unsafe = new Set(LOCAL_FILES.map((file) => localFileProblem(io, root, file)));
  unsafe.delete(null);
  if (unsafe.size) {
    io.error(`Not deploying; fix these, then run deploy again:\n  ${[...unsafe].join("\n  ")}`);
    return 1;
  }
  io = guardedIo(io, root);
  if (!steps) {
    try {
      steps = deploySteps(
        loadDeclaredSteps(
          io,
          root,
          DEPLOY_STEPS.map((s) => s.id),
        ),
      );
    } catch (e) {
      io.error(`Not deploying; fix the repo's step file, then run deploy again:\n  ${e.message}`);
      return 1;
    }
  }
  const problems = preflight(io);
  if (problems.length) {
    io.error(`Not ready to deploy; fix these, then run deploy again:\n  ${problems.join("\n  ")}`);
    return 1;
  }
  const choices = await ensureChoices(io, root);
  if (steps.length === 0) {
    io.log("Tools and choices are ready. No deploy steps yet.");
    return 0;
  }
  const code = await runSteps(steps, { root, choices }, io);
  if (code === 0) io.log("\nEvery deploy step is done.");
  return code;
}

/**
 * Git, the tools, the files, the network and the terminal for `deploy`. `ask` is the terminal
 * prompt; `askHidden` one that echoes nothing (for secrets, AI-1339); `api` is `ghApi` (AI-1376).
 */
export function deployIo({ ask, askHidden, api, env = process.env }) {
  const exec = (cmd, args, { cwd, quiet, live, input } = {}) => {
    // Sign-in checks may print a token; it goes nowhere (never captured, never shown). A `live`
    // command (terraform apply) prints as it runs; only its stderr is kept, for the failure message.
    // `input` (a secret, AI-1339) goes to the command's stdin only.
    const stdin = input === undefined ? "ignore" : "pipe";
    const stdio = quiet
      ? [stdin, "ignore", "ignore"]
      : live
        ? [stdin, "inherit", "pipe"]
        : [stdin, "pipe", "pipe"];
    // A plan's JSON can pass spawnSync's 1 MB default.
    const r = spawnSync(cmd, args, {
      cwd,
      encoding: "utf8",
      stdio,
      input,
      maxBuffer: 256 * 1024 * 1024,
    });
    return { status: r.error ? null : r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  };
  return {
    interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    exec,
    ask,
    askHidden,
    api,
    env,
    // One GET with a 15-second limit; the body is null when it isn't JSON.
    fetchJson: async (url, headers) => {
      const signal = globalThis.AbortSignal.timeout(15_000);
      const r = await globalThis.fetch(url, { headers, signal });
      return { status: r.status, body: await r.json().catch(() => null) };
    },
    log: (s) => console.log(s),
    error: (s) => console.error(s),
    readFile: (file) => (existsSync(file) ? readFileSync(file, "utf8") : null),
    isSymlink: (file) => Boolean(lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()),
    modifiedAt: (file) => statSync(file).mtimeMs,
    writeFile: (file, text) => {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, text, { mode: 0o600 });
    },
    removeFile: (file) => rmSync(file, { force: true }),
    // Repos onboarded before AI-1335 lack the .gitignore line: the clone's own exclude file then.
    ensureIgnored: (root, file) => {
      if (exec("git", ["check-ignore", "-q", file], { cwd: root }).status === 0) return;
      const r = exec("git", ["rev-parse", "--git-path", "info/exclude"], { cwd: root });
      if (r.status !== 0) throw new Error(`can't make git ignore ${file}`);
      const exclude = path.resolve(root, r.stdout.trim());
      mkdirSync(path.dirname(exclude), { recursive: true });
      appendFileSync(exclude, `\n/${file}\n`);
    },
  };
}
