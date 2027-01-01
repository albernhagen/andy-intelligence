// Go tools for the build sandbox (AI-1558, ADR-0788): the ones a project's check commands or
// Makefiles run as `go run <package>@<version>`, e.g. staticcheck. `go run` ignores the project's
// go.mod there, so the modules executor-go.mjs downloads don't cover them. Used by executor-go.mjs.
//
// Both inputs are untrusted (an earlier agent may have written the Makefile): only a public package
// path at an exact version is taken from them, and nothing of the tool runs here.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/** At most this many tools are downloaded; the rest are skipped. */
export const MAX_TOOLS = 10;
/** A make line, or a line with its variables filled in, longer than this is skipped. */
const MAX_LINE = 4096;
/** A public package path (the pattern of `MODULE` in executor-go-modules.mjs) at an exact version:
 * a Go version, or a release tag in digits such as staticcheck's 2025.1.1. */
const TOOL =
  /^[a-z0-9][a-z0-9-]*(\.[a-z0-9-]+)+(\/[A-Za-z0-9_~-][A-Za-z0-9._~-]*)+@(v\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+incompatible)?|\d+(\.\d+)+)$/;
const GO_RUN = /(?<![\w.-])go\s+run\s+(?:-\S+\s+)*["']?([^\s"'@]+@[^\s"';|&)]+)/g;
const ASSIGNMENT = /^\s*(?:(?:export|override)\s+)*([A-Za-z_][\w.-]*)\s*(?:\?|:{1,3})?=\s*(.*)$/;
const REFERENCE = /\$(?:\(([\w.-]+)\)|\{([\w.-]+)\})/g;

/** True for a tool this module may download. */
export const isTool = (tool) => typeof tool === "string" && tool.length <= 250 && TOOL.test(tool);

/** A Makefile's lines, continued ones joined, without comments; and the variables it sets. */
function parseMakefile(text) {
  const lines = text
    .replace(/\\\r?\n/g, " ")
    .split(/\r?\n/)
    .filter((l) => l.length <= MAX_LINE && !/^\s*@?#/.test(l));
  const vars = new Map();
  for (const line of lines) {
    const [, name, value] = line.startsWith("\t") ? [] : (ASSIGNMENT.exec(line) ?? []);
    if (name && !vars.has(name)) vars.set(name, value.replace(/\s#.*$/, "").trim());
  }
  return { lines, vars };
}

/** `line` with the variables `read` knows filled in, a few levels deep. */
function expand(line, read) {
  for (let depth = 0; depth < 5 && line.includes("$") && line.length <= MAX_LINE; depth++) {
    line = line.replace(REFERENCE, (ref, round, curly) => read(round ?? curly) ?? ref);
  }
  return line.length <= MAX_LINE ? line : "";
}

/**
 * The tools named in the check commands and in the text of the repo's makefiles, each once, as
 * `<package>@<version>`. Every make target is read, not only the ones a check names: a target can
 * call others, and agents run targets the repo's rules name. A variable another file sets (an
 * included versions.mk) counts when its own file doesn't set it.
 */
export function goTools({ checks, makefiles }) {
  const parsed = makefiles.map(parseMakefile);
  const shared = new Map();
  for (const { vars } of parsed) {
    for (const [name, value] of vars) if (!shared.has(name)) shared.set(name, value);
  }
  const lines = [
    ...checks,
    ...parsed.flatMap((m) =>
      m.lines.map((line) => expand(line, (name) => m.vars.get(name) ?? shared.get(name))),
    ),
  ];
  const named = lines.flatMap((line) => [...line.matchAll(GO_RUN)].map((match) => match[1]));
  return [...new Set(named.filter(isTool))].slice(0, MAX_TOOLS);
}

/** A module path or version as the module cache spells it: `!x` for a capital X. */
const cached = (name) => name.replace(/[A-Z]/g, (c) => `!${c.toLowerCase()}`);

/**
 * The cache keeps a release tag such as 2025.1.1 only as the Go version it stands for. Saves the
 * tag's own record beside it, as the public proxy serves it, so `@2025.1.1` resolves offline too.
 */
function recordTag(tool, go, cache) {
  const [pkg, tag] = tool.split("@");
  for (let path = pkg; path.includes("/"); path = dirname(path)) {
    let version;
    try {
      version = go(["list", "-m", "-f", "{{.Version}}", `${path}@${tag}`]).trim();
    } catch {
      continue; // not a module: try the folder above
    }
    const dir = join(cache, "cache/download", cached(path), "@v");
    copyFileSync(join(dir, `${cached(version)}.info`), join(dir, `${tag}.info`));
    return;
  }
}

/**
 * Downloads each tool and the modules it needs into `env.GOMODCACHE`. `go install -n` resolves the
 * tool as `go run` does, then prints the build instead of doing it: no tool, module or project code
 * runs. It works in an empty folder, so no go.mod of the project plays a part. A failure, or no
 * time left at `until`, only warns: the agent's check then fails and it reports why.
 */
export function downloadTools({ tools, env, until, log }) {
  const cwd = mkdtempSync(join(tmpdir(), "go-tools-"));
  const go = (args) => {
    const timeout = until - Date.now();
    if (timeout <= 0) throw new Error("out of time");
    return execFileSync("go", args, {
      cwd,
      env,
      timeout,
      encoding: "utf8",
      maxBuffer: 256 << 20,
      stdio: ["ignore", "pipe", "pipe"],
    });
  };
  for (const tool of tools) {
    try {
      go(["install", "-n", tool]);
      if (!tool.includes("@v")) recordTag(tool, go, env.GOMODCACHE);
      log(`go install -n ${tool} (downloads only)`);
    } catch (err) {
      // Go's reason is its last line; a stopped download's last line is only a build command.
      const said = err.code === "ETIMEDOUT" ? "out of time" : err.stderr || err.message;
      const why = said.trim().replace(/^[\s\S]*[\r\n]/, "");
      log(
        `::warning title=claude-executor::Couldn't download ${tool}; a check that runs it may fail: ${why.slice(0, 300)}`,
      );
    }
  }
}
