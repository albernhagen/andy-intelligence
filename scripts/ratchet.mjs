// Ratchet (AI-823): the excused findings and the coverage floors may only get stricter. A PR fails
// when, against its base, it:
// - raises any rule's total count in `eslint-suppressions.json` (ESLint bulk suppressions);
// - adds an entry under any `ignore*` key of the knip config (`knip.json(c)`, `.knip.json(c)`);
// - lowers or removes a coverage floor (`coverage.thresholds`) in a tracked `vitest.config.*`;
// - adds an `otherSuites` pattern to `coverage-gate.json` (files the changed-line gate leaves to
//   another test suite, `scripts/coverage-report.mjs`).
// Lowering a count, removing an ignore entry or raising a floor passes. Andy allows a rare
// exception with the `ratchet-accepted` label on the PR: the problems print as accepted and the
// check passes. The label is read from the event file, so after adding it, push a commit or close
// and reopen the PR to re-run the check.
//
// Runs inside `scripts/context-budget.mjs` (the lint step of `platform/actions/ci-check`, here and
// in managed repos), with the same base. No base (local run without one): skipped. Reads a few
// small files from git: milliseconds. No dependencies: managed repos run it from the pinned action.
import { readFileSync } from "node:fs";

export const ACCEPT_LABEL = "ratchet-accepted";
export const SUPPRESSIONS_FILE = "eslint-suppressions.json";
export const KNIP_FILES = ["knip.json", "knip.jsonc", ".knip.json", ".knip.jsonc"];
export const COVERAGE_GATE_FILE = "coverage-gate.json";
const VITEST_CONFIG = /(^|\/)vitest\.config\.(ts|mts|cts|js|mjs|cjs)$/;
const METRICS = ["lines", "statements", "functions", "branches"];

/** Labels on the pull request from `$GITHUB_EVENT_PATH`; none outside a pull request. */
export function prLabels(env, read = (path) => readFileSync(path, "utf8")) {
  if (!env.GITHUB_EVENT_PATH) return [];
  try {
    const labels = JSON.parse(read(env.GITHUB_EVENT_PATH)).pull_request?.labels ?? [];
    return labels.map((l) => l?.name).filter((n) => typeof n === "string");
  } catch {
    return [];
  }
}

/** The text without `//` and `/* *\/` comments; quoted strings (', ", `) are kept as they are. */
export function stripComments(text) {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"' || c === "'" || c === "`") {
      const end = endOfString(text, i);
      out += text.slice(i, end);
      i = end - 1;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2);
      if (i === -1) break;
      i++;
    } else {
      out += c;
    }
  }
  return out;
}

function endOfString(text, start) {
  let i = start + 1;
  while (i < text.length && text[i] !== text[start]) i += text[i] === "\\" ? 2 : 1;
  return i + 1;
}

/** JSON with comments and trailing commas (knip.jsonc) parsed. */
export function parseJsonc(text) {
  return JSON.parse(stripComments(text).replace(/,(\s*[}\]])/g, "$1"));
}

/** Per rule: the total count and the count per file. */
export function suppressionCounts(json) {
  const rules = new Map();
  for (const [file, byRule] of Object.entries(json ?? {})) {
    for (const [rule, value] of Object.entries(byRule ?? {})) {
      const count = Number(value?.count ?? 0);
      const entry = rules.get(rule) ?? { total: 0, files: new Map() };
      entry.total += count;
      entry.files.set(file, count);
      rules.set(rule, entry);
    }
  }
  return rules;
}

/** Rules whose suppressed count rose, naming the files where it rose. */
export function suppressionProblems(baseText, headText, file = SUPPRESSIONS_FILE) {
  if (headText === null) return [];
  const base = suppressionCounts(baseText === null ? {} : JSON.parse(baseText));
  const head = suppressionCounts(JSON.parse(headText));
  const problems = [];
  for (const [rule, now] of head) {
    const was = base.get(rule) ?? { total: 0, files: new Map() };
    if (now.total <= was.total) continue;
    const grew = [...now.files]
      .filter(([f, n]) => n > (was.files.get(f) ?? 0))
      .map(([f, n]) => `${f}: ${was.files.get(f) ?? 0} to ${n}`);
    problems.push(
      `${file}: rule ${rule} rose from ${was.total} to ${now.total} suppressed findings (${grew.join("; ")})`,
    );
  }
  return problems;
}

const keyPart = (k) => (/^[A-Za-z_$][\w$]*$/.test(k) ? `.${k}` : `[${JSON.stringify(k)}]`);

/** Every entry under an `ignore*` key, at any depth, as `path: value` strings. */
export function ignoreEntries(config, path = "") {
  const entries = new Set();
  if (!config || typeof config !== "object" || Array.isArray(config)) return entries;
  for (const [key, value] of Object.entries(config)) {
    const at = `${path}${keyPart(key)}`;
    if (/^ignore/.test(key)) {
      for (const entry of flatten(value, at)) entries.add(entry);
    } else {
      for (const entry of ignoreEntries(value, at)) entries.add(entry);
    }
  }
  return entries;
}

function flatten(value, at) {
  if (Array.isArray(value)) return value.map((item) => `${at}: ${JSON.stringify(item)}`);
  if (value && typeof value === "object") {
    return Object.entries(value).flatMap(([k, v]) => flatten(v, `${at}${keyPart(k)}`));
  }
  return [`${at}: ${JSON.stringify(value)}`];
}

/** knip ignore entries the head has and the base doesn't. */
export function knipProblems(baseText, headText, file) {
  if (headText === null) return [];
  const base = baseText === null ? new Set() : ignoreEntries(parseJsonc(baseText));
  return [...ignoreEntries(parseJsonc(headText))]
    .filter((entry) => !base.has(entry))
    .map((entry) => `${file}: added ignore entry ${entry.slice(1)}`);
}

/**
 * Coverage floors in a vitest config's text: each object holding `lines`, `statements`,
 * `functions` or `branches` numbers, by the key it sits under (a glob, or `thresholds`).
 * Innermost objects are read first, then folded away, so outer objects are read too.
 * @returns {Map<string, Record<string, number>>}
 */
export function coverageFloors(text) {
  let rest = stripComments(text);
  const floors = new Map();
  const innermost = /(?:(["'`])([^"'`\n]+)\1|([A-Za-z_$][\w$]*))\s*:\s*\{([^{}]*)\}/g;
  for (;;) {
    let found = false;
    rest = rest.replace(innermost, (_all, _q, quoted, bare, body) => {
      found = true;
      const metrics = {};
      for (const [, metric, value] of body.matchAll(/\b(\w+)\s*:\s*(-?\d+(?:\.\d+)?)\b/g)) {
        if (METRICS.includes(metric)) metrics[metric] = Number(value);
      }
      if (Object.keys(metrics).length > 0) {
        const name = quoted ?? bare;
        let key = name;
        for (let n = 2; floors.has(key); n++) key = `${name} (${n})`;
        floors.set(key, metrics);
      }
      return `${quoted ?? bare}: 0`;
    });
    if (!found) return floors;
  }
}

/** Floors the head lowers or drops, against the base. */
export function floorProblems(baseText, headText, file) {
  if (baseText === null || headText === null) return [];
  const head = coverageFloors(headText);
  const problems = [];
  for (const [key, was] of coverageFloors(baseText)) {
    for (const [metric, value] of Object.entries(was)) {
      const now = head.get(key)?.[metric];
      if (now === undefined) {
        problems.push(`${file}: removed coverage floor ${key} ${metric} (was ${value})`);
      } else if (now < value) {
        problems.push(`${file}: lowered coverage floor ${key} ${metric} from ${value} to ${now}`);
      }
    }
  }
  return problems;
}

/** `otherSuites` patterns in coverage-gate.json the head adds. */
export function coverageGateProblems(baseText, headText, file = COVERAGE_GATE_FILE) {
  if (headText === null) return [];
  const patterns = (text) =>
    new Set((JSON.parse(text).otherSuites ?? []).map((entry) => entry?.pattern));
  const base = baseText === null ? new Set() : patterns(baseText);
  return [...patterns(headText)]
    .filter((p) => !base.has(p))
    .map((p) => `${file}: added otherSuites pattern ${JSON.stringify(p)} (left out of the gate)`);
}

const VITEST_NAMES = ["ts", "mts", "cts", "js", "mjs", "cjs"].map((e) => `vitest.config.${e}`);
const dirOf = (path) => path.slice(0, path.lastIndexOf("/") + 1);

/**
 * Coverage floors per directory, not per path: a config renamed (`.ts` to `.mts`) is compared
 * with the base's config in the same directory, and a package whose config is gone loses every
 * floor it had (AI-823). Directories: the head's vitest configs and package.json files.
 */
export function vitestFloorProblems(files, readHead, readBase) {
  const tracked = new Set(files);
  const dirs = new Set(
    files.filter((f) => VITEST_CONFIG.test(f) || /(^|\/)package\.json$/.test(f)).map(dirOf),
  );
  const problems = [];
  for (const dir of [...dirs].sort()) {
    const names = VITEST_NAMES.map((n) => `${dir}${n}`);
    const basePath = names.find((p) => readBase(p) !== null);
    if (!basePath) continue;
    const headPath = names.find((p) => tracked.has(p)) ?? null;
    // No config left: an empty head, so every floor reads as removed.
    const headText = headPath ? readHead(headPath) : "";
    problems.push(...floorProblems(readBase(basePath), headText, headPath ?? basePath));
  }
  return problems;
}

const OTHER_KNIP_CONFIG = /^\.?knip(\.config)?\.(ts|mts|cts|js|mjs|cjs)$/;

/**
 * A knip config the ratchet can't read (AI-823): the base's JSON config gone from the head, a
 * script config (`knip.ts`, `knip.config.*`), or a new `knip` key in package.json. Each fails, so
 * moving the config can't carry new ignore entries past the ratchet.
 */
export function knipMoveProblems(files, readHead, readBase) {
  const tracked = new Set(files);
  const problems = [];
  const baseJson = KNIP_FILES.filter((f) => readBase(f) !== null);
  if (baseJson.length > 0 && !KNIP_FILES.some((f) => tracked.has(f))) {
    problems.push(`${baseJson[0]}: removed (knip's config must stay in ${KNIP_FILES.join(", ")})`);
  }
  for (const f of files.filter((f) => OTHER_KNIP_CONFIG.test(f))) {
    if (readBase(f) === null) problems.push(`${f}: added a knip config the ratchet can't read`);
  }
  const hasKnipKey = (text) => {
    try {
      return text !== null && Object.hasOwn(JSON.parse(text), "knip");
    } catch {
      return false;
    }
  };
  if (tracked.has("package.json") && hasKnipKey(readHead("package.json"))) {
    if (!hasKnipKey(readBase("package.json"))) {
      problems.push("package.json: added a knip key the ratchet can't read");
    }
  }
  return problems;
}

/**
 * Every ratchet problem for a PR. `files` are the head's tracked files, `readHead(path)` and
 * `readBase(path)` return a file's text, or null when it doesn't exist there.
 */
export function ratchetProblems(files, readHead, readBase) {
  const tracked = new Set(files);
  const pair = (path) => [readBase(path), tracked.has(path) ? readHead(path) : null];
  const problems = [...suppressionProblems(...pair(SUPPRESSIONS_FILE))];
  for (const path of KNIP_FILES) {
    if (tracked.has(path)) problems.push(...knipProblems(...pair(path), path));
  }
  problems.push(...knipMoveProblems(files, readHead, readBase));
  problems.push(...vitestFloorProblems(files, readHead, readBase));
  problems.push(...coverageGateProblems(...pair(COVERAGE_GATE_FILE)));
  return problems;
}

/**
 * The lines to print and whether the check fails. With the `ratchet-accepted` label the
 * problems are printed as accepted and nothing fails.
 */
export function ratchetReport(problems, labels) {
  if (problems.length === 0) return { lines: ["ratchet: ok"], failed: false };
  if (labels.includes(ACCEPT_LABEL)) {
    return {
      lines: problems.map((p) => `ACCEPTED (${ACCEPT_LABEL}) ${p}`),
      failed: false,
    };
  }
  return {
    lines: [
      ...problems.map((p) => `FAIL ${p}`),
      "",
      `Excused findings and coverage floors may only get stricter (AI-823): fix the new finding or test the code instead. A rare exception needs Andy's \`${ACCEPT_LABEL}\` label.`,
    ],
    failed: true,
  };
}
