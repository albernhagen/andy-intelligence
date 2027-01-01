import { UNRUN_CHECK_LIMITS, type CodeHost, type UnrunCheck } from "@andy/contracts";
import type { ParseYaml } from "../gate-workflow";
import { MANAGERS, isCheckName, type MergedNames } from "./check-names";
import { isOutputFilter, stagesOf } from "./pipes";
import { log } from "./shared";
import { readSubstitutions } from "./substitutions";

/**
 * Whether a project's CI runs a check its build couldn't (AI-1557, ADR-0785). Read from the
 * workflows on the PR's branch that start on a pull request: their `run:` lines, the local actions
 * and workflows they use, job services, the platform's shared check action, and the
 * `package.json` scripts and `Makefile` targets those commands call. `never` files a ticket, so it
 * is said only when no CI command could be the check: a variable or a command substitution that
 * could stand for it, or the check's words with more around them, make the answer `unknown`.
 *
 * It compares commands, it never runs one, and job conditions and path filters are not evaluated.
 * All of it is text a PR's author can write: it only decides whether a ticket is filed.
 */

/** What the API brings: a YAML parser, and the repo whose actions are the platform's own. */
export interface CiReader {
  parseYaml: ParseYaml;
  platformRepo: string;
}

/**
 * `runs`: CI proves it. `never`: no CI job does. `unknown`: some of CI couldn't be read. `outside`:
 * it needs an outside service, so no CI job is asked to prove it (AI-1582).
 */
export type CiAnswer = "runs" | "never" | "unknown" | "outside";

/** One check: the normalised command, or the kind for the other three. */
export interface CheckAnswer {
  name: string;
  answer: CiAnswer;
}

/** Files read per answer (ADR-0191); past it the rest of CI counts as unread. */
const MAX_FILES = 80;
/** Commands followed into scripts and targets; past it the rest counts as unread too. */
const MAX_COMMANDS = 1000;
const WORKFLOWS = ".github/workflows";
const KIND_NAMES = {
  browser: "browser look",
  live_source: "live source",
  emulator: "emulator",
} as const;
/** How a CI command or action shows it covers a kind. */
const KIND_IN_CI = {
  browser: /playwright|cypress|e2e|screenshot/i,
  emulator: /emulator/i,
} as const;

/** Programs whose `run` adds nothing to what they check. */
const DROPS_RUN = new Set([...MANAGERS, "golangci-lint", "vitest"]);
/** Programs that run a script: its path says what runs, not what is checked. */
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
const PREFIX = /^([A-Za-z_]\w*=.*|sudo|time|env|exec|shell|then|do|if|!|run|re-?run)$/i;
/** Shell words that check nothing. */
const NOT_A_CHECK = new Set(["cd", "echo", "export", "set", "true", "exit", "mkdir", "sleep"]);
/** A workflow expression. The lengths here and below only keep a hostile file from being slow. */
const EXPRESSION = /\$\{\{.{0,2000}?\}\}/g;
/** A shell or Make variable: what it stands for isn't known, so it reads as `$`. */
const VARIABLE = /\$+(\{[^}]{0,500}\}|[A-Za-z_]\w*|[@<^*?#0-9])/g;
/** A shell array being filled, `args=(…)`, and a whole one being used, `"${args[@]}"`. */
const ARRAY_FILL = /\b([A-Za-z_]\w*)(\+?)=\(((?:"[^"]{0,500}"|'[^']{0,500}'|[^)"']){0,2000})\)/g;
const ARRAY_USE = /\$\{([A-Za-z_]\w*)\[[@*]\]\}/g;
/** A package manager's pick of one workspace: the check without it is the wider one. */
const ONE_WORKSPACE = /\s(--filter|--workspace|-F)(=|\s+)\S+/g;
/** Flags that change the output or how often, not what is checked. */
const QUIET = /^(--?|-v|--verbose|-s|--silent|--if-present|-count(=.*)?)$/;
/** Arguments that pick files, not what is checked. */
const NOISE = /^(\.|\.\/.*|\S*(_test|\.test|\.spec)\.\w+)$/;
/** Flags after which an interpreter runs no script file: a later path picks what is checked. */
const NO_SCRIPT = new Set(["-c", "-m", "--test"]);
/** Flags whose value is a file loaded before the script. */
const PRELOADS = new Set(["-r", "--require", "--import", "--loader"]);
/** A word that reads as a script file. */
const SCRIPT_FILE = /\/|\.(sh|py|[cm]?[jt]sx?)$/;
/** Flags whose next word picks single tests. */
const PICKS_TESTS = new Set(["-run", "-t", "-k", "--grep"]);

/**
 * Where the script an interpreter runs stands, `python3 -I scripts/check.py`, also when a runner
 * starts the interpreter (`uv run python x.py`); -1 when there is none.
 */
function scriptAt(words: string[]): number {
  const from = words.findIndex((w) => INTERPRETERS.has(w));
  if (from < 0 || (from > 0 && !/^(run|exec)$/.test(words[from - 1] ?? ""))) return -1;
  const at = words.findIndex((w, i) => {
    if (i <= from) return false;
    const isFile = !w.startsWith("-") && SCRIPT_FILE.test(w) && !PRELOADS.has(words[i - 1] ?? "");
    return isFile || NO_SCRIPT.has(w);
  });
  return NO_SCRIPT.has(words[at] ?? "") ? -1 : at;
}

/** The words that say what a command checks: paths, single-test picks and quiet flags dropped. */
function essential(words: string[]): string[] {
  const script = scriptAt(words);
  return words.flatMap((word, i) => {
    if (i === 0) return [word];
    // `./scripts/a.mjs` is `scripts/a.mjs`; without it one script would read as any other.
    if (i === script) return [word.replace(/^(\.\/)+/, "")];
    if (PICKS_TESTS.has(word) || PICKS_TESTS.has(words[i - 1] ?? "")) return [];
    const isPath = word.includes("/") && !/^-|@/.test(word);
    return isPath || QUIET.test(word) || NOISE.test(word) ? [] : [word];
  });
}

/**
 * The words as written, less quiet flags and a leading `./`: no script or path is dropped, whatever
 * runs it. The project's own check commands are compared this way before one names a ticket.
 */
const written = (words: string[]): string[] =>
  words.flatMap((w, i) => {
    if (i === 0) return [w];
    return QUIET.test(w) ? [] : [w.replace(/^(\.\/)+(?=.)/, "")];
  });

/**
 * The program a runner starts: `npx <tool>`, `pnpm exec <tool>`, `go run <path>/<tool>`. A runner
 * that is a variable (`$(GO) run <path>/<tool>`) is read the same way.
 */
function unwrapped(words: string[]): string[] {
  const [first = "", second = "", third = ""] = words;
  if (first === "npx") return words.slice(second.startsWith("-") ? 2 : 1);
  const hidden = first.endsWith("$");
  if ((MANAGERS.has(first) || hidden) && second === "exec") return words.slice(2);
  const runsGo = first === "go" || (hidden && third.includes("/"));
  if (!runsGo || second !== "run" || third === "") return words;
  return [third.replace(/@.*$/, "").replace(/^.*\//, ""), ...words.slice(3)];
}

/** A program without the folder it was put in: `$RUNNER_TEMP/actionlint`, `./bin/staticcheck`. */
const withoutFolder = (program: string) =>
  program.includes("$") || /\bbin\//.test(program) ? program.replace(/^.*\/(?=.)/, "") : program;

/** One command in a form two ways of writing it share; several for a `make` with many targets. */
function normal(text: string, asWritten: boolean): string[] {
  const words = text
    // `"$GOBIN"/staticcheck` and `out="$1"` are one word each.
    .replace(/(["'])([^"'\s]*)\1/g, "$2")
    .replace(/["'`()]/g, " ")
    .replace(/\s\d?[<>].*$/, "")
    .replace(/(\s-tags) +(?=\S)/, "$1=")
    .split(/\s+/)
    .filter(Boolean);
  const start = words.findIndex((w) => !PREFIX.test(w));
  const found = start < 0 ? [] : words.slice(start);
  const [program, second, ...rest] = asWritten ? written(found) : essential(unwrapped(found));
  if (program === undefined) return [];
  const first = withoutFolder(program);
  if (NOT_A_CHECK.has(first)) return [];
  if (second === undefined) return [first];
  // `pnpm run lint` is `pnpm lint`.
  if (second === "run" && (DROPS_RUN.has(first) || first.includes("$"))) {
    return [[first, ...rest].join(" ")];
  }
  const targets = [second, ...rest];
  if (first === "make" && !targets.some((w) => /^-|=/.test(w))) {
    return targets.map((target) => `make ${target}`);
  }
  return [[first, ...targets].join(" ")];
}

/**
 * A script with its arrays read: words that fill one are a command on a line of their own, as the
 * array may be run (`cmd=(make lint)`, `"${cmd[@]}"`). One filled with such words only is then
 * nothing unknown, so its use reads as no word at the start of a command; any other stays a `$`.
 */
function withArrays(text: string): string {
  const known = new Map<string, boolean>();
  const filled = text.replace(ARRAY_FILL, (_, name: string, adds: string, words: string) => {
    const first = words.replace(/^[\s"']+/, "").charAt(0);
    // A word added later (`cmd+=(lint)`) belongs to a command read without it.
    const isKnown = first !== "$" && (adds === "" || first === "-");
    known.set(name, isKnown && known.get(name) !== false);
    return first === "$" || first === "-" ? "" : `\n${words.replace(/\s+/g, " ")}\n`;
  });
  return filled.replace(ARRAY_USE, (_, name: string, at: number) => {
    const starts = /(^|[\n;&|])[ \t"]*$/.test(filled.slice(Math.max(0, at - 50), at));
    return starts && known.get(name) ? "" : "$";
  });
}

/** One command line's commands: those of a pipe in one list, without its output filters. */
function pipeline(line: string, asWritten: boolean): string[][] {
  const [first = [], ...later] = stagesOf(line).map((stage) => normal(stage, asWritten));
  const fed = later.flat().filter((command) => !isOutputFilter(command));
  return fed.length === 0 ? first.map((command) => [command]) : [[...first, ...fed]];
}

/**
 * The commands in `script`, each in its shared form, in one list per pipe; `$` where a word isn't
 * known. `withInner` adds what command substitutions run; without it backticks are code marks.
 */
function pipelines(script: string, withInner: boolean, asWritten = false): string[][] {
  const code = (withInner ? script : script.replace(/`/g, " "))
    .split("\n")
    .filter((line) => !line.trim().startsWith("#"))
    .join("\n")
    .replace(/\\\r?\n/g, " ")
    // Before the split: an expression may hold `||`, brackets or spaces.
    .replace(EXPRESSION, "$$")
    .replace(/\$[({]MAKE[)}]/g, "make");
  const { text, inner } = readSubstitutions(code);
  return withArrays(withInner ? [text, ...inner].join("\n") : text)
    .replace(VARIABLE, "$$")
    .split("\n")
    .flatMap((line) => line.split(/&&|\|\||;/))
    .flatMap((line) => pipeline(line, asWritten));
}

/** The commands a check names, in order. */
export const normalCommands = (script: string): string[] => pipelines(script, false).flat();

/** The same commands with their paths and runners kept (AI-1576). */
const writtenCommands = (script: string): string[] => pipelines(script, false, true).flat();

/** The commands CI runs for a script: also those in its substitutions, `test -z "$(gofmt -l .)"`. */
const ciCommands = (script: string): string[] => pipelines(script, true).flat();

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

/**
 * CI's command could be the check, so "never" can't be said. Either it holds every word of the
 * check with more around them (a flag's value, `golangci-lint run --timeout 5m`), or a variable
 * stands in it and the words that are known fit.
 */
function mayCover(ci: string, check: string): boolean {
  const has = ci.split(" ");
  const wants = check.split(" ");
  if (wants.every((w) => has.includes(w))) return true;
  if (!ci.includes("$")) return false;
  const [first = ""] = has;
  // A word straight after a flag may be that flag's value, which says nothing of the check.
  const isValue = (i: number) => /^-[^=]*$/.test(has[i - 1] ?? "");
  const known = has.filter((w, i) => !w.includes("$") && !w.startsWith("-") && !isValue(i));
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

/** What a Makefile's targets run, by target: what it depends on, then its own lines. */
function makeTargets(text: string): Map<string, string[]> {
  const targets = new Map<string, string[]>();
  let open: string[] = [];
  for (const line of text.replace(/\\\r?\n/g, " ").split("\n")) {
    if (line.startsWith("\t")) {
      open.push(line.replace(/^\t\s*[@-]*/, ""));
      continue;
    }
    const at = line.indexOf(":");
    if (at <= 0 || line[at + 1] === "=" || /^[\s#]/.test(line)) continue;
    const needs = line.slice(at + 1).replace(/#.*$/, "");
    open = needs.trim() ? [`make ${needs}`] : [];
    for (const name of line.slice(0, at).trim().split(/\s+/)) targets.set(name, open);
  }
  return targets;
}

/** The scripts of a `package.json`'s text, by name. */
function packageScripts(text: string | null): Map<string, string[]> {
  const scripts = mapOf(mapOf(text === null ? null : JSON.parse(text)).scripts);
  return new Map(Object.entries(scripts).map(([k, v]) => [k, typeof v === "string" ? [v] : []]));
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
    /** The project's own check commands as written, which may name a ticket (AI-1576). */
    readonly own: ReadonlySet<string>,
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
        if (this.commands.size > MAX_COMMANDS) {
          this.complete = false;
          break;
        }
        for (const inner of this.inside(command, true).flat()) this.commands.add(inner);
      }
    } catch (err) {
      this.complete = false;
      log("WARNING", "project CI not read", { repo: this.at.repo, error: String(err) });
    }
  }

  /** Whether CI runs `command`, or everything the script or target it names runs. */
  runs(command: string): boolean {
    const direct = (c: string) => [...this.commands].some((ci) => covers(ci, c));
    const inner = this.inside(command).flat();
    return direct(command) || (inner.length > 0 && inner.every(direct));
  }

  /** Whether one of CI's commands could be `command`, so that "never" can't be said. */
  mayRun(command: string): boolean {
    // Both ways round: the script the check names may hold the variable (`$(GO) test ./...`).
    const fits = (ci: string, c: string) => mayCover(ci, c) || (c.includes("$") && mayCover(c, ci));
    const direct = (c: string) => [...this.commands].some((ci) => fits(ci, c));
    const inner = this.inside(command);
    // One stage of a pipe is enough: which of them is the check isn't known.
    return direct(command) || (inner.length > 0 && inner.every((pipe) => pipe.some(direct)));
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

  /** What the package script or make targets `command` names run, in one list per pipe. */
  private inside(command: string, withInner = false): string[][] {
    const [tool = "", ...words] = command.split(" ");
    const [name = ""] = words;
    const linesOf = (lines: string[] = []) => lines.flatMap((line) => pipelines(line, withInner));
    // Every word, as a target may follow flags: `make -j 4 ci`.
    if (tool === "make") return words.flatMap((w) => linesOf(this.targets.get(w)));
    if (!MANAGERS.has(tool) || name.includes("$")) return [];
    // Not a script: a tool the package manager starts (`pnpm prettier --check .`).
    return this.scripts.has(name)
      ? linesOf(this.scripts.get(name))
      : pipelines(command.slice(tool.length), false);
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
        for (const c of ciCommands(step.run)) this.commands.add(c);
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
const HIDDEN_RUN = /^(\$( -|$)|(make|npm|pnpm|yarn|bun) .*\$)/;

function commandAnswers(ci: CiRead, check: UnrunCheck): CheckAnswer[] {
  const asked = normalCommands(check.command);
  // Named without its workspace: a CI job that runs the whole of it covers the part.
  const whole = check.command.replace(ONE_WORKSPACE, "");
  const wide = normalCommands(whole);
  const full = writtenCommands(whole);
  return wide.map((shared, i) => {
    const forms = [shared, asked[i] ?? shared];
    // One of the project's own check commands, not known by its shared form, keeps its paths:
    // `pnpm tsx scripts/verify.ts` must not stand for every `pnpm tsx`.
    const mine = full[i] ?? shared;
    const isOwn = ci.own.has(mine) && !isCheckName(shared, ci.merged, new Set());
    const name = isOwn ? mine : shared;
    if (forms.some((c) => ci.runs(c))) return { name, answer: "runs" };
    const unsure = !ci.complete || forms.some((c) => ci.mayRun(c));
    const named = isCheckName(name, ci.merged, ci.own);
    return { name, answer: unsure || !named ? "unknown" : "never" };
  });
}

function answersOf(ci: CiRead, check: UnrunCheck): CheckAnswer[] {
  if (check.kind === "command") return commandAnswers(ci, check);
  if (check.kind === "live_source") return [{ name: KIND_NAMES.live_source, answer: "outside" }];
  const commands = normalCommands(check.command);
  const sign = KIND_IN_CI[check.kind];
  const seen = [...ci.commands];
  const shown = seen.some((c) => sign.test(c));
  const runs = shown || (commands.length > 0 && commands.every((c) => ci.runs(c)));
  const unsure =
    !ci.complete ||
    seen.some((c) => HIDDEN_RUN.test(c)) ||
    (commands.length > 0 && commands.every((c) => ci.mayRun(c)));
  return [{ name: KIND_NAMES[check.kind], answer: runs ? "runs" : unsure ? "unknown" : "never" }];
}

/**
 * What the CI of `at`'s branch says of each check, one entry per name: several commands in one
 * check are asked one by one, the same name is asked once, and at most as many names come back as
 * a result may list checks (one check can name many). A command no CI job runs is `never` only
 * when it may name a ticket: `projectChecks` are the project's own check commands, which may.
 * Never throws: what can't be read makes the answer `unknown`.
 */
export async function ciAnswers(
  host: Host,
  reader: CiReader,
  at: Ref,
  checks: readonly UnrunCheck[],
  projectChecks: readonly string[],
): Promise<CheckAnswer[]> {
  // In the form a check is named: without a pick of one workspace.
  const own = projectChecks.flatMap((c) => writtenCommands(c.replace(ONE_WORKSPACE, "")));
  const ci = new CiRead(host, reader, at, new Set(own));
  await ci.collect();
  const byName = new Map<string, CheckAnswer>();
  for (const a of checks.flatMap((c) => answersOf(ci, c))) {
    if (!byName.has(a.name)) byName.set(a.name, a);
  }
  return [...byName.values()].slice(0, UNRUN_CHECK_LIMITS.max);
}
