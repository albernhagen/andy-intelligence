// Project extension files (AI-772, ADR-0283): where a managed project adds its own CI jobs and
// git hooks. The platform files never write these paths, so an update can't remove what a
// project added. The platform's `lefthook.yml` pulls `lefthook-project.yml` in with `extends`
// (a missing file is fine); GitHub runs `ci-project.yml` as a workflow of its own. Pure functions.

/** The project-owned files, by kind. Never in the manifest's managed, lines or seed lists. */
export const EXTENSIONS = [
  { path: ".github/workflows/ci-project.yml", kind: "workflow" },
  { path: "lefthook-project.yml", kind: "lefthook" },
];

/** At most this many clashes are named in the error; the rest are counted (ADR-0028). */
export const MAX_CLASHES = 10;

const KEY = /^(\s*)(-\s+)?("[^"]*"|'[^']*'|[^\s#'":-][^:#]*?)\s*:(?:\s+(.*?))?\s*$/;

/**
 * The structure lines of a YAML text: indent, key and inline value of each `key:` line; blank and
 * comment lines dropped, other lines kept with a null key. Enough to list map keys at a depth,
 * not a YAML parser: block scalars (`run: |`) sit deeper than their key, so they are never read
 * as a sibling key.
 */
function structure(text) {
  const out = [];
  for (const raw of text.split("\n")) {
    if (raw.trim() === "" || raw.trim().startsWith("#")) continue;
    const m = KEY.exec(raw);
    const at = raw.length - raw.trimStart().length;
    if (!m) {
      out.push({ at, indent: at, key: null, value: null, dash: false });
      continue;
    }
    const dash = Boolean(m[2]);
    out.push({
      at,
      // A list item's key sits after its `- `.
      indent: dash ? at + m[2].length : at,
      key: unquote(m[3]),
      value: m[4] ? scalar(m[4]) : null,
      dash,
    });
  }
  return out;
}

const unquote = (s) => s.trim().replace(/^(["'])(.*)\1$/, "$2");

/** An inline value: a quoted string's text, or a plain one without its trailing comment. */
function scalar(v) {
  const quoted = /^(["'])(.*?)\1/.exec(v);
  return quoted ? quoted[2] : v.replace(/\s+#.*$/, "").trim();
}

/** The direct children of line `i` (or of the top level when `i` is -1): their line indexes. */
function children(lines, i) {
  const parent = i < 0 ? -1 : lines[i].indent;
  const kids = [];
  let depth = null;
  for (let j = i + 1; j < lines.length; j++) {
    const l = lines[j];
    // A list item (`- name: x`) may sit at its parent key's own indent.
    if (l.at <= parent && !(l.dash && l.at === parent)) break;
    if (depth === null) depth = l.indent;
    if (l.indent === depth && l.key !== null) kids.push(j);
  }
  return kids;
}

const childNamed = (lines, i, key) => children(lines, i).find((j) => lines[j].key === key);

/** A workflow's job IDs and job-level `name:` values (the check names GitHub shows). */
export function workflowJobNames(text) {
  const lines = structure(text);
  const names = new Set();
  const jobs = childNamed(lines, -1, "jobs");
  if (jobs === undefined) return names;
  for (const j of children(lines, jobs)) {
    names.add(lines[j].key);
    const name = childNamed(lines, j, "name");
    if (name !== undefined && lines[name].value) names.add(lines[name].value);
  }
  return names;
}

/**
 * AI-795: the check names a workflow's jobs report on a PR: a job's `name:` when it has one, else
 * its job ID (GitHub shows only the name then). A matrix job reports `name (values)`, which this
 * doesn't expand, so such a check is reported missing.
 */
export function workflowCheckNames(text) {
  const lines = structure(text);
  const names = new Set();
  const jobs = childNamed(lines, -1, "jobs");
  if (jobs === undefined) return names;
  for (const j of children(lines, jobs)) {
    const name = childNamed(lines, j, "name");
    names.add(name !== undefined && lines[name].value ? lines[name].value : lines[j].key);
  }
  return names;
}

/**
 * A lefthook config's named steps per hook: `commands` and `scripts` keys and named `jobs`
 * (Map hook -> Set). Lefthook merges an extended file by these names, so a project step with a
 * platform step's name would replace it.
 */
export function lefthookNames(text) {
  const lines = structure(text);
  const hooks = new Map();
  for (const h of children(lines, -1)) {
    const names = new Set();
    for (const part of ["commands", "scripts"]) {
      const at = childNamed(lines, h, part);
      if (at !== undefined) for (const c of children(lines, at)) names.add(lines[c].key);
    }
    const jobs = childNamed(lines, h, "jobs");
    if (jobs !== undefined) {
      for (const item of children(lines, jobs).filter((c) => lines[c].dash)) {
        // A job's keys: the one on its `- ` line and the ones below it at the same depth.
        const own = [item];
        // The next item's `- ` sits left of this item's keys; nested lists sit deeper.
        for (let k = item + 1; k < lines.length && lines[k].at >= lines[item].indent; k++) {
          if (lines[k].at === lines[item].indent) own.push(k);
        }
        const name = own.find((k) => lines[k].key === "name");
        if (name !== undefined && lines[name].value) names.add(lines[name].value);
      }
    }
    if (names.size > 0) hooks.set(lines[h].key, names);
  }
  return hooks;
}

/** A repo-controlled name as an inline code span: no backticks or newlines, at most 60 chars. */
function code(name) {
  const clean = name.replace(/[`\r\n]/g, "'");
  return `\`${clean.length > 60 ? `${clean.slice(0, 57)}...` : clean}\``;
}

/**
 * Names a project extension file reuses from the platform files it would be merged with, as
 * sentences. `managed` is the rendered managed files the update writes (minus the project's
 * off and keep-local paths); `read(path)` returns the repo's text or null.
 */
export function extensionClashes(managed, read) {
  const clashes = [];
  const workflows = managed.filter((f) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(f.path));
  const lefthook = managed.find((f) => f.path === "lefthook.yml");
  for (const ext of EXTENSIONS) {
    const text = read(ext.path);
    if (text === null) continue;
    if (ext.kind === "workflow") {
      const owned = new Set(workflows.flatMap((f) => [...workflowJobNames(f.content)]));
      for (const name of workflowJobNames(text)) {
        if (owned.has(name))
          clashes.push(`\`${ext.path}\` job ${code(name)} reuses a platform job name`);
      }
    } else if (lefthook) {
      const owned = lefthookNames(lefthook.content);
      for (const [hook, names] of lefthookNames(text)) {
        for (const name of names) {
          if (owned.get(hook)?.has(name))
            clashes.push(
              `\`${ext.path}\` ${code(hook)} step ${code(name)} reuses a platform hook name`,
            );
        }
      }
    }
  }
  return clashes;
}

/** Throws, naming each clash, when a project extension file reuses a platform-owned name. */
export function checkExtensions(managed, read) {
  const clashes = extensionClashes(managed, read);
  if (clashes.length === 0) return;
  const shown = clashes.slice(0, MAX_CLASHES);
  const more = clashes.length - shown.length;
  throw new Error(
    `platform files update stopped: ${shown.join("; ")}${more > 0 ? `; and ${more} more` : ""}. Rename the project's step: the update would otherwise replace one of the two (AI-772).`,
  );
}
