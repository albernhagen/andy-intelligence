import { UNRUN_CHECK_LIMITS, type CodeHost, type UnrunCheck } from "@andy/contracts";
import type { ParseYaml } from "../gate-workflow";
import { MANAGERS, isCheckName, type MergedNames } from "./check-names";
import { log } from "./shared";

/**
 * Whether a project's CI runs a check its build couldn't (AI-1557, ADR-0785). Read from the
 * workflows on the PR's branch that start on a pull request: their `run:` lines, the local actions
 * and workflows they use, job services, the platform's shared check action, and the
 * `package.json` scripts and `Makefile` targets those commands call. A variable in a CI command
 * reads as "could be the check", so the answer is `unknown`, never `never`.
 *
 * It compares commands, it never runs one, and job conditions and path filters are not evaluated.
 * All of it is text a PR's author can write: it only decides whether a ticket is filed.
 */

/** What the API brings: a YAML parser, and the repo whose actions are the platform's own. */
export interface CiReader {
  parseYaml: ParseYaml;
  platformRepo: string;
}

/** `runs`: CI proves it. `never`: no CI job does. `unknown`: some of CI couldn't be read. */
export type CiAnswer = "runs" | "never" | "unknown";

/** One check as tickets name it: the normalised command, or the kind for the other three. */
export interface CheckAnswer {
  name: string;
  answer: CiAnswer;
}

/** Files read per answer (ADR-0191); past it the rest of CI counts as unread. */
const MAX_FILES = 80;
/** Commands followed into scripts and targets. */
const MAX_COMMANDS = 1000;
const WORKFLOWS = ".github/workflows";
const KIND_NAMES = {
  browser: "browser look",
  live_source: "live source",
  emulator: "emulator",
} as const;
/** How a CI command or action shows it covers a kind; nothing in CI proves a live source. */
const KIND_IN_CI = {
  browser: /playwright|cypress|e2e|screenshot/i,
  live_source: null,
  emulator: /emulator/i,
} as const;

/** Programs whose `run` adds nothing to what they check. */
const DROPS_RUN = new Set([...MANAGERS, "golangci-lint", "vitest"]);
/** Programs whose first argument is the script they run, not a file they check. */
const INTERPRETERS = new Set(["node", "bash", "sh", "python", "python3", "tsx"]);
/** What the parts of the shared check action run (platform/actions/ci-check/check.sh). */
const SHARED_CHECK: Record<string, string[]> = {
  lint: ["pnpm lint", "node scripts/context-budget.mjs"],
  typecheck: ["pnpm typecheck"],
  test: ["pnpm test"],
  build: ["pnpm build"],
  actionlint: ["actionlint"],
  terraform: ["terraform fmt -check -recursive", "terraform validate", "terraform test"],
};
/** Words before a command that don't change what it checks. */
const PREFIX = /^([A-Za-z_]\w*=.*|sudo|time|env|exec|then|do|if|!|run|re-?run)$/i;
/** Shell words that check nothing. */
const NOT_A_CHECK = new Set(["cd", "echo", "export", "set", "true", "exit", "mkdir", "sleep"]);
/** A shell, Make or workflow variable: what it stands for isn't known, so it reads as `$`. */
const VARIABLE = /\$+(\{\{.*?\}\}|\{[^}]*\}|\([A-Za-z_]\w*\)|[A-Za-z_]\w*|[@<^*?#0-9])/g;
/** A package manager's pick of one workspace: the check without it is the wider one. */
const ONE_WORKSPACE = /\s(--filter|--workspace|-F)(=|\s+)\S+/g;
/** Arguments that pick files or output, not what is checked. */
const NOISE =
  /^(--|\.|\.\/.*|-v|--verbose|-s|--silent|--if-present|-count(=.*)?|\S*(_test|\.test|\.spec)\.\w+)$/;
/** Flags whose next word picks single tests. */
const PICKS_TESTS = new Set(["-run", "-t", "-k", "--grep"]);

/** The words that say what a command checks: paths, single-test picks and quiet flags dropped. */
function essential(words: string[]): string[] {
  return words.filter((word, i) => {
    if (i === 0) return true;
    if (PICKS_TESTS.has(word) || PICKS_TESTS.has(words[i - 1] ?? "")) return false;
    const script = i === 1 && INTERPRETERS.has(words[0] ?? "");
    const isPath = !script && word.includes("/") && !/^-|@/.test(word);
    return !isPath && !NOISE.test(word);
  });
}

/** The program a runner starts: `npx <tool>`, `pnpm exec <tool>`, `go run <path>/<tool>`. */
function unwrapped(words: string[]): string[] {
  const [first = "", second = "", third = ""] = words;
  if (first === "npx") return words.slice(second.startsWith("-") ? 2 : 1);
  if (MANAGERS.has(first) && second === "exec") return words.slice(2);
  if (first !== "go" || second !== "run" || third === "") return words;
  return [third.replace(/@.*$/, "").replace(/^.*\//, ""), ...words.slice(3)];
}

/** One command in a form two ways of writing it share; several for a `make` with many targets. */
function normal(text: string): string[] {
  const words = text
    .replace(/["'`()]/g, " ")
    .replace(/\s\d?[<>].*$/, "")
    .replace(/(\s-tags) +(?=\S)/, "$1=")
    .split(/\s+/)
    .filter(Boolean);
  const start = words.findIndex((w) => !PREFIX.test(w));
  const [program, second, ...rest] = essential(unwrapped(start < 0 ? [] : words.slice(start)));
  // `$RUNNER_TEMP/actionlint` is `actionlint`, wherever it was put.
  const first = program?.replace(/^.*\$.*\/(?=.)/, "");
  if (first === undefined || NOT_A_CHECK.has(first)) return [];
  if (second === undefined) return [first];
  // `pnpm run lint` is `pnpm lint`.
  if (second === "run" && DROPS_RUN.has(first)) {
    return [[first, ...rest].join(" ")];
  }
  const targets = [second, ...rest];
  if (first === "make" && !targets.some((w) => /^-|=/.test(w))) {
    return targets.map((target) => `make ${target}`);
  }
  return [[first, ...targets].join(" ")];
}

/** The commands in a script, in order, each in its shared form. */
export function normalCommands(script: string): string[] {
  return (
    script
      .replace(/\\\r?\n/g, " ")
      // Before the split: an expression may hold `||` or spaces.
      .replace(/\$[({]MAKE[)}]/g, "make")
      .replace(VARIABLE, "$$")
      .split("\n")
      .filter((line) => !line.trim().startsWith("#"))
      .flatMap((line) => line.split(/&&|\|\||;/))
      // What a pipe feeds (tail, grep) only shows the output.
      .flatMap((command) => normal(command.replace(/\|.*$/, "")))
  );
}

/** True when no word says what the command runs: `"${args[@]}"`, `$file.md`. */
const onlyVariables = (command: string) =>
  command.split(" ").every((w) => w.includes("$") || w.startsWith("-"));

/**
 * A step's commands. A command of variables only stands for a check when it is the whole step
 * (`run: ${{ matrix.command }}`); inside a longer script it is the script's own plumbing.
 */
function stepCommands(script: string): string[] {
  const all = normalCommands(script);
  return all.length > 1 ? all.filter((c) => !onlyVariables(c)) : all;
}

/** CI's command covers the check's: every word of it, and nothing more than flags on top. */
function covers(ci: string, check: string): boolean {
  const has = ci.split(" ");
  const wants = check.split(" ");
  return (
    has[0] === wants[0] &&
    wants.every((w) => has.includes(w)) &&
    has.every((w) => w.startsWith("-") || wants.includes(w))
  );
}

/** A variable stands where a word of the CI command says what it checks: it could be `check`. */
function mayCover(ci: string, check: string): boolean {
  const words = ci.split(" ").filter((w) => !w.startsWith("-"));
  if (!words.some((w) => w.includes("$"))) return false;
  const wants = check.split(" ");
  const known = words.filter((w) => !w.includes("$"));
  const [first = ""] = words;
  const program = first === wants[0] || first.includes("$");
  return program && known.every((w) => wants.includes(w));
}

type Json = Record<string, unknown>;
const mapOf = (v: unknown): Json =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : {};
const listOf = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

function startsOnPullRequest(on: unknown): boolean {
  const events = typeof on === "string" ? [on] : Array.isArray(on) ? on : Object.keys(mapOf(on));
  return events.includes("pull_request") || events.includes("pull_request_target");
}

/** The commands a Makefile's targets run, by target: what it depends on, then its own lines. */
function makeTargets(text: string): Map<string, string[]> {
  const targets = new Map<string, string[]>();
  let open: string[] = [];
  for (const line of text.replace(/\\\r?\n/g, " ").split("\n")) {
    if (line.startsWith("\t")) {
      open.push(...normalCommands(line.replace(/^\t\s*[@-]*/, "")));
      continue;
    }
    const at = line.indexOf(":");
    if (at <= 0 || line[at + 1] === "=" || /^[\s#]/.test(line)) continue;
    const needs = line.slice(at + 1).replace(/#.*$/, "");
    open = normalCommands(needs.trim() ? `make ${needs}` : "");
    for (const name of line.slice(0, at).trim().split(/\s+/)) targets.set(name, open);
  }
  return targets;
}

/** The scripts of a `package.json`'s text, by name, in their shared form. */
function packageScripts(text: string | null): Map<string, string[]> {
  const scripts = mapOf(mapOf(text === null ? null : JSON.parse(text)).scripts);
  return new Map(
    Object.entries(scripts).map(([k, v]) => [k, typeof v === "string" ? normalCommands(v) : []]),
  );
}

type Host = Pick<CodeHost, "getRepo" | "listFiles" | "readFile">;
type Ref = { repo: string; ref: string };

/** What one branch's CI runs on a pull request, collected file by file. */
class CiRead {
  /** Commands CI runs, and the names of the actions it uses. */
  readonly commands = new Set<string>();
  /** False when a part of CI couldn't be read, so "CI never runs it" can't be said. */
  complete = true;
  /** What the default branch names: a PR's own branch can't add a name a ticket may carry. */
  merged: MergedNames = { targets: new Set(), scripts: new Set() };
  private scripts = new Map<string, string[]>();
  private targets = new Map<string, string[]>();
  private readonly seen = new Set<string>();

  constructor(
    private readonly host: Host,
    private readonly reader: CiReader,
    private readonly at: Ref,
  ) {}

  async collect(): Promise<void> {
    try {
      const names = await this.host.listFiles(this.at.repo, WORKFLOWS, this.at.ref);
      // The build's own workflow lives there, so no folder means it couldn't be read.
      if (!names) this.complete = false;
      const files = (names ?? []).filter((name) => /\.ya?ml$/.test(name));
      await Promise.all(files.map((name) => this.workflow(`${WORKFLOWS}/${name}`, false)));
      ({ scripts: this.scripts, targets: this.targets } = await this.build(this.at.ref));
      await this.readMerged();
      // A Set walk also visits what is added on the way.
      for (const command of this.commands) {
        if (this.commands.size > MAX_COMMANDS) break;
        for (const inner of this.inside(command)) this.commands.add(inner);
      }
    } catch (err) {
      this.complete = false;
      log("WARNING", "project CI not read", { repo: this.at.repo, error: String(err) });
    }
  }

  /** Whether CI runs `command`, or everything the script or target it names runs. */
  runs(command: string, match: (ci: string, check: string) => boolean = covers): boolean {
    const direct = (c: string) => [...this.commands].some((ci) => match(ci, c));
    const inner = this.inside(command);
    return direct(command) || (inner.length > 0 && inner.every(direct));
  }

  /** Whether a variable in one of CI's commands could stand for `command`. */
  mayRun(command: string): boolean {
    return this.runs(command, (ci, c) => covers(ci, c) || mayCover(ci, c));
  }

  private async build(ref: string) {
    const read = (path: string) => this.host.readFile(this.at.repo, path, ref);
    const scripts = packageScripts(await read("package.json"));
    return { scripts, targets: makeTargets((await read("Makefile")) ?? "") };
  }

  private async readMerged(): Promise<void> {
    const base = (await this.host.getRepo(this.at.repo))?.defaultBranch;
    if (!base) {
      this.complete = false;
      return;
    }
    const { scripts, targets } = await this.build(base);
    this.merged = { scripts: new Set(scripts.keys()), targets: new Set(targets.keys()) };
  }

  /** The commands of the package script or make target `command` runs. */
  private inside(command: string): string[] {
    const [tool = "", name = ""] = command.split(" ");
    if (name.includes("$")) return [];
    if (tool === "make") return this.targets.get(name) ?? [];
    if (!MANAGERS.has(tool)) return [];
    // Not a script: a tool the package manager starts (`pnpm prettier --check .`).
    return this.scripts.get(name) ?? normalCommands(command.slice(tool.length));
  }

  /** A YAML file as data, once per `as`; null when read before or unreadable (not complete then). */
  private async yaml(path: string, as = path): Promise<Json | null> {
    if (this.seen.has(as)) return null;
    this.seen.add(as);
    const text =
      this.seen.size > MAX_FILES ? null : await this.host.readFile(this.at.repo, path, this.at.ref);
    try {
      if (text !== null) return mapOf(this.reader.parseYaml(text));
    } catch {
      // Not YAML the parser takes: unread, as a missing file is.
    }
    this.complete = false;
    return null;
  }

  /** The steps of a workflow that starts on a pull request, or that one `called`. */
  private async workflow(path: string, called: boolean): Promise<void> {
    // Seen apart, so a workflow listed before its caller is still read for the caller.
    const root = await this.yaml(path, called ? `called ${path}` : path);
    if (!root || (!called && !startsOnPullRequest(root.on))) return;
    for (const job of Object.values(mapOf(root.jobs)).map(mapOf)) {
      if (typeof job.uses === "string") await this.reusable(job.uses);
      // An emulator may be a service of the job, with no command that starts it.
      for (const [name, service] of Object.entries(mapOf(job.services))) {
        this.commands.add(`${name} ${String(mapOf(service).image)}`);
      }
      await this.steps(job.steps);
    }
  }

  private async reusable(uses: string): Promise<void> {
    if (uses.startsWith("./")) return this.workflow(uses.slice(2), true);
    // The platform's own workflows run its tasks, not the project's checks.
    if (!uses.startsWith(`${this.reader.platformRepo}/`)) this.complete = false;
  }

  private async steps(steps: unknown): Promise<void> {
    for (const step of listOf(steps).map(mapOf)) {
      if (typeof step.run === "string") {
        for (const c of stepCommands(step.run)) this.commands.add(c);
      }
      if (typeof step.uses === "string") await this.action(step.uses, mapOf(step.with).part);
    }
  }

  private async action(uses: string, part: unknown): Promise<void> {
    const path = uses.replace(/@.*$/, "");
    if (path.endsWith("/platform/actions/ci-check")) {
      const one = typeof part === "string" ? SHARED_CHECK[part] : undefined;
      for (const c of one ?? Object.values(SHARED_CHECK).flat()) this.commands.add(c);
      return;
    }
    // `golangci/golangci-lint-action` runs golangci-lint.
    this.commands.add(path.replace(/^.*\//, "").replace(/-action$/, ""));
    if (!path.startsWith("./")) return;
    const file = await this.yaml(`${path.slice(2).replace(/\/$/, "")}/action.yml`);
    await this.steps(mapOf(file?.runs).steps);
  }
}

/** A runner whose target or script is a variable: it could run any kind of check. */
const HIDDEN_RUN = /^(\$$|(make|npm|pnpm|yarn|bun) .*\$)/;

function commandAnswers(ci: CiRead, check: UnrunCheck): CheckAnswer[] {
  const asked = normalCommands(check.command);
  // Named without its workspace: a CI job that runs the whole of it covers the part.
  const wide = normalCommands(check.command.replace(ONE_WORKSPACE, ""));
  return wide.map((name, i) => {
    const forms = [name, asked[i] ?? name];
    if (forms.some((c) => ci.runs(c))) return { name, answer: "runs" };
    const unsure = !ci.complete || forms.some((c) => ci.mayRun(c));
    return { name, answer: unsure || !isCheckName(name, ci.merged) ? "unknown" : "never" };
  });
}

function answersOf(ci: CiRead, check: UnrunCheck): CheckAnswer[] {
  if (check.kind === "command") return commandAnswers(ci, check);
  const commands = normalCommands(check.command);
  const sign = KIND_IN_CI[check.kind];
  const seen = [...ci.commands];
  const shown = sign !== null && seen.some((c) => sign.test(c));
  const runs = shown || (commands.length > 0 && commands.every((c) => ci.runs(c)));
  const unsure = !ci.complete || (sign !== null && seen.some((c) => HIDDEN_RUN.test(c)));
  return [{ name: KIND_NAMES[check.kind], answer: runs ? "runs" : unsure ? "unknown" : "never" }];
}

/**
 * What the CI of `at`'s branch says of each check, one entry per name: several commands in one
 * check are asked one by one, the same name is asked once, and at most as many names come back as
 * a result may list checks (one check can name many). Never throws: what can't be read makes the
 * answer `unknown`.
 */
export async function ciAnswers(
  host: Host,
  reader: CiReader,
  at: Ref,
  checks: readonly UnrunCheck[],
): Promise<CheckAnswer[]> {
  const ci = new CiRead(host, reader, at);
  await ci.collect();
  const byName = new Map<string, CheckAnswer>();
  for (const a of checks.flatMap((c) => answersOf(ci, c))) {
    if (!byName.has(a.name)) byName.set(a.name, a);
  }
  return [...byName.values()].slice(0, UNRUN_CHECK_LIMITS.max);
}
