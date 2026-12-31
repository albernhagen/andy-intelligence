import {
  AddedScript,
  ExactVersion,
  INSTALL_HOOKS,
  PACKAGE_LIMITS,
  PACKAGES_LOCKFILE,
  PackageName,
  type AddedPackage,
  type PackagesFile,
} from "@andy/contracts";

/**
 * What a packages PR may change (AI-1435, ADR-0706), read from the files themselves: a workspace's
 * package.json gains packages at exact versions, at most one script with each (AI-1455, ADR-0732),
 * and nothing else changes; every package in the lockfile comes from the npm registry. Pure; `null`
 * from a check means it passes.
 */

/** What a packages PR adds. */
export interface PackagesAdditions {
  packages: AddedPackage[];
  scripts: AddedScript[];
}

const LISTS = { dependencies: "runtime", devDependencies: "dev" } as const;
type ListName = keyof typeof LISTS;
const isList = (key: string): key is ListName => Object.hasOwn(LISTS, key);

const record = (v: unknown): Record<string, unknown> | null =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

const parse = (text: string): Record<string, unknown> | null => {
  try {
    return record(JSON.parse(text));
  } catch {
    return null;
  }
};

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** The folder a package.json path belongs to, `.` for the root. */
export const workspaceOf = (path: string) =>
  path === "package.json" ? "." : path.slice(0, -"/package.json".length);

/** The packages one dependency list gained, or why its change isn't plain additions. */
function addedTo(
  list: ListName,
  before: unknown,
  after: unknown,
  known: ReadonlySet<string>,
): { name: string; version: string }[] | string {
  const was = before === undefined ? {} : record(before);
  const now = record(after);
  if (!was || !now) return `${list} isn't a list of packages`;
  if (Object.keys(was).some((name) => !Object.hasOwn(now, name) || !same(was[name], now[name]))) {
    return `${list} changes or removes a package the repo has`;
  }
  const added: { name: string; version: string }[] = [];
  for (const [name, version] of Object.entries(now)) {
    if (Object.hasOwn(was, name)) continue;
    if (!PackageName.safeParse(name).success) return `${list} adds something not on npm`;
    if (known.has(name)) return `${name} is already in another list of this package.json`;
    const exact = ExactVersion.safeParse(version);
    if (!exact.success) return `${name} isn't at one exact version`;
    added.push({ name, version: exact.data });
  }
  return added;
}

/**
 * Why a new script can't go in beside the `names` a package.json ends up with; null when it can.
 * An install hook runs by itself on every install, and `pretest` or `posttest` with `test`.
 */
function scriptProblem(name: string, names: readonly string[]): string | null {
  if (INSTALL_HOOKS.includes(name)) return `the script ${name} runs by itself on install`;
  const other = /^(?:pre|post)(.+)$/.exec(name)?.[1];
  return other !== undefined && names.includes(other)
    ? `the script ${name} runs by itself with ${other}`
    : null;
}

/** The scripts a package.json gained, or why its change isn't plain additions. */
function addedScripts(before: unknown, after: unknown, workspace: string): AddedScript[] | string {
  const was = before === undefined ? {} : record(before);
  const now = record(after);
  if (!was || !now) return "scripts isn't a list of scripts";
  if (Object.keys(was).some((name) => !Object.hasOwn(now, name) || !same(was[name], now[name]))) {
    return "it changes or removes a script the repo has";
  }
  const added: AddedScript[] = [];
  for (const [name, command] of Object.entries(now)) {
    if (Object.hasOwn(was, name)) continue;
    const script = AddedScript.safeParse({ name, command, workspace });
    if (!script.success) return "a new script's name or command isn't plain text";
    const problem = scriptProblem(name, Object.keys(now));
    if (problem) return problem;
    added.push(script.data);
  }
  return added;
}

/**
 * The packages and scripts a package.json gains between two versions of it, or a sentence saying
 * why the change is anything more (another field, a changed or removed entry, a range, a URL).
 */
export function manifestAdditions(
  path: string,
  before: string,
  after: string,
): PackagesAdditions | string {
  const was = parse(before);
  const now = parse(after);
  if (!was || !now) return `${path} isn't readable JSON`;
  const keys = new Set([...Object.keys(was), ...Object.keys(now)]);
  const known = new Set(
    [...keys]
      .filter((k) => /dependencies$/i.test(k))
      .flatMap((k) => Object.keys(record(was[k]) ?? {})),
  );
  const packages: AddedPackage[] = [];
  const workspace = workspaceOf(path);
  let scripts: AddedScript[] = [];
  for (const key of keys) {
    if (same(was[key], now[key])) continue;
    if (key === "scripts") {
      const found = addedScripts(was[key], now[key], workspace);
      if (typeof found === "string") return `${path}: ${found}`;
      scripts = found;
      continue;
    }
    if (!isList(key)) return `${path} changes more than its packages (${key.slice(0, 40)})`;
    const found = addedTo(key, was[key], now[key], known);
    if (typeof found === "string") return `${path}: ${found}`;
    packages.push(...found.map((p) => ({ ...p, kind: LISTS[key], workspace })));
  }
  if (packages.length === 0) return `${path} adds no package`;
  // A build names at most one script with each package.
  if (scripts.length > packages.length) return `${path} adds more scripts than packages`;
  return { packages, scripts };
}

/** Why the lockfile can't be taken: a source that isn't the npm registry with a hash. */
export function lockfileProblem(lockfile: string): string | null {
  let resolved = 0;
  for (const line of lockfile.split("\n")) {
    const source = /^\s*resolution:\s*(.*)$/.exec(line)?.[1]?.trim();
    if (source === undefined) continue;
    resolved++;
    if (!/^\{integrity: [^,}]+\}$/.test(source)) {
      return "the lockfile has a package from outside the npm registry";
    }
  }
  return resolved === 0 ? "the lockfile lists no packages" : null;
}

/**
 * What these files add against the default branch's own copies (`before`, by path), or why
 * the change is refused. Each file must change, and the packages stay within one build's cap.
 */
export function checkPackagesFiles(
  files: readonly PackagesFile[],
  before: ReadonlyMap<string, string>,
): PackagesAdditions | string {
  const all: PackagesAdditions = { packages: [], scripts: [] };
  for (const { path, content } of files) {
    if (path === PACKAGES_LOCKFILE) {
      const problem = lockfileProblem(content);
      if (problem) return problem;
      continue;
    }
    const was = before.get(path);
    if (was === undefined) return `${path} isn't on the default branch`;
    const added = manifestAdditions(path, was, content);
    if (typeof added === "string") return added;
    all.packages.push(...added.packages);
    all.scripts.push(...added.scripts);
  }
  if (all.packages.length > PACKAGE_LIMITS.maxPackages) {
    return `${all.packages.length} packages; one build may add ${PACKAGE_LIMITS.maxPackages}`;
  }
  return all;
}
