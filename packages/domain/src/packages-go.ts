import {
  GO_MODULE_LIMITS,
  GoModulePath,
  TaggedGoVersion,
  type AddedGoModule,
  type GoModuleFile,
  type GoModuleNeed,
  type PackagesProposal,
} from "@andy/contracts";
import { appPrBody } from "./app-pr-note";

/**
 * The Go side of a packages PR (AI-1474, ADR-0737), apart from `packages-check.ts` and
 * `packages-prs.ts` for its size: what a change to go.mod and go.sum may hold, read from the files
 * themselves, and the PR's text. A go.mod gains modules or raises versions, each at a tagged
 * version, and nothing else in it changes; a go.sum only gains hashes. Pure.
 */

/** A module a go.mod gains (`from` null) or raises. */
export interface GoModuleChange extends AddedGoModule {
  from: string | null;
}

interface Requirement {
  version: string;
  comment: string;
}

export interface GoMod {
  requires: Map<string, Requirement>;
  /** Every other line, in order: `module`, `go`, `replace`, `exclude`, comments, ... */
  rest: string[];
}

const REQUIRE = /^([^\s"`()]+)\s+([^\s"`()/]+)(?:\s*\/\/\s*(.*))?$/;

/** Reads one requirement into `requires`; false when it can't be read or is there twice. */
function addRequirement(requires: GoMod["requires"], text: string): boolean {
  const [, module, version, comment = ""] = REQUIRE.exec(text) ?? [];
  if (!module || !version || requires.has(module)) return false;
  requires.set(module, { version, comment });
  return true;
}

/** Opens a block; a line in it means the same as one with the word in front. */
const BLOCK =
  /^(require|replace|exclude|retract|tool|godebug|ignore|use|module|go|toolchain)\s*\($/;

/** A go.mod's requirements and its other lines; null when a requirement can't be read. */
export function readGoMod(text: string): GoMod | null {
  const requires: GoMod["requires"] = new Map();
  const rest: string[] = [];
  let block: string | null = null;
  for (const raw of text.split("\n").map((l) => l.trim())) {
    const opened: string | undefined = block === null ? BLOCK.exec(raw)?.[1] : undefined;
    if (opened) block = opened;
    else if (block !== null && raw === ")") block = null;
    else if (raw) {
      const line: string = block !== null && !raw.startsWith("//") ? `${block} ${raw}` : raw;
      const required = /^require\s+(?!\()(.*)$/.exec(line)?.[1];
      if (required === undefined) rest.push(line);
      else if (!addRequirement(requires, required)) return null;
    }
  }
  return block === null ? { requires, rest } : null;
}

const HARMLESS = /^(\/\/|(module|go|toolchain|tool|godebug|retract|exclude|use|ignore)\s+[^\s(])/;
const REPLACE = /^replace\s.*=>/;
const BY_FOLDER = /^replace\s+\S+(\s+v\S+)?\s+=>\s+\.{1,2}\/\S*$/;

/**
 * Whether a change of the lines that aren't requirements could bring a module in (AI-1475): a new
 * replacement by anything but a folder, a replacement taken away (what it replaced is then
 * fetched), or a line this can't read. `scripts/review-go-modules.mjs` has the same rule.
 */
export function couldBringModuleIn(before: readonly string[], after: readonly string[]): boolean {
  const same = (l: string) => l.replace(/\s+/g, " ");
  const [was, now] = [new Set(before.map(same)), new Set(after.map(same))];
  return (
    after.some((l) => !was.has(same(l)) && !HARMLESS.test(l) && !BY_FOLDER.test(l)) ||
    before.some((l) => REPLACE.test(l) && !now.has(same(l)))
  );
}

/**
 * One go.mod line as a requirement of a public module at a tagged version, with or without its
 * `require`; null for any other line.
 */
export function readGoRequirement(line: string): { module: string; version: string } | null {
  const [, module, version, comment = ""] = REQUIRE.exec(line.replace(/^require\s+/, "")) ?? [];
  if (!GoModulePath.safeParse(module).success || !TaggedGoVersion.safeParse(version).success) {
    return null;
  }
  return module && version && ["", "indirect"].includes(comment) ? { module, version } : null;
}

/** Why the lines that aren't requirements differ; null when they don't. */
function restProblem(before: string[], after: string[]): string | null {
  if (before.join("\n") === after.join("\n")) return null;
  const goLines = (lines: string[]) => lines.filter((l) => /^(go|toolchain)\s/.test(l)).join("\n");
  return goLines(before) === goLines(after)
    ? "changes more than the modules it requires"
    : "changes its Go version";
}

/** `v1.2.3-rc.1` as comparable parts; build metadata (`+incompatible`) doesn't order. */
function versionParts(version: string) {
  const [, numbers = "", pre] = /^v([\d.]+)(?:-([^+]+))?/.exec(version) ?? [];
  return { numbers: numbers.split(".").map(Number), pre: pre?.split(".") ?? null };
}

/** Semantic version order of two pre-release parts: numbers by value and before words. */
function comparePart(a: string, b: string): number {
  const [x, y] = [a, b].map((p) => (/^\d+$/.test(p) ? Number(p) : null));
  if (x != null && y != null) return x - y;
  if (x != null || y != null) return x != null ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Whether Go orders version `a` after `b`. */
export function isLaterGoVersion(a: string, b: string): boolean {
  const [x, y] = [versionParts(a), versionParts(b)];
  for (let i = 0; i < 3; i++) {
    const d = (x.numbers[i] ?? 0) - (y.numbers[i] ?? 0);
    if (d) return d > 0;
  }
  if (!x.pre || !y.pre) return !x.pre && !!y.pre;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const [p, q] = [x.pre[i], y.pre[i]];
    if (p === undefined || q === undefined) return q === undefined;
    const d = comparePart(p, q);
    if (d) return d > 0;
  }
  return false;
}

/** Why one requirement can't become `now` from `was` (undefined: a new one); null when it may. */
function requirementProblem(
  module: string,
  was: Requirement | undefined,
  now: Requirement,
): string | null {
  // Go itself adds and drops the `// indirect` mark; any other comment must have been there.
  if (!["", "indirect", was?.comment].includes(now.comment)) return "adds a comment";
  if (was?.version === now.version) return null;
  if (!was && !GoModulePath.safeParse(module).success) {
    return "adds something that isn't a public module";
  }
  if (!TaggedGoVersion.safeParse(now.version).success) {
    return `needs ${module.slice(0, 80)} at a commit with no version tag`;
  }
  return was && !isLaterGoVersion(now.version, was.version) ? "lowers a module's version" : null;
}

/** The modules a go.mod gains or raises, or a sentence saying why the change is anything more. */
export function goModChanges(
  dir: string,
  before: string,
  after: string,
): GoModuleChange[] | string {
  const was = readGoMod(before);
  const now = readGoMod(after);
  if (!was || !now) return "has a requirement that can't be read";
  const problem = restProblem(was.rest, now.rest);
  if (problem) return problem;
  if ([...was.requires.keys()].some((m) => !now.requires.has(m))) return "removes a module";
  const changes: GoModuleChange[] = [];
  for (const [module, required] of now.requires) {
    const old = was.requires.get(module);
    const refused = requirementProblem(module, old, required);
    if (refused) return refused;
    const { version } = required;
    if (old?.version !== version)
      changes.push({ module, dir, version, from: old?.version ?? null });
  }
  return changes;
}

const HASH = /^(\S+ v[^\s/]+(?:\/go\.mod)?) (h1:[A-Za-z0-9+/]{43}=)$/;

/** Why a go.sum isn't the old one with hashes added, one for each of `changes`; else null. */
export function goSumProblem(
  before: string,
  after: string,
  changes: readonly GoModuleChange[],
): string | null {
  const lines = (text: string) => text.split(/\r?\n/).filter(Boolean);
  const was = new Set(lines(before));
  const now = new Set(lines(after));
  if ([...was].some((l) => !now.has(l))) return "removes a hash";
  const known = new Set([...was].map((l) => l.slice(0, l.lastIndexOf(" "))));
  for (const line of now) {
    if (was.has(line)) continue;
    const key = HASH.exec(line)?.[1];
    if (!key) return "has a line that isn't a module's hash";
    if (known.has(key)) return "gives a second hash for a module version";
    known.add(key);
  }
  const bare = changes.find((c) => !known.has(`${c.module} ${c.version}/go.mod`));
  return bare ? `has no hash for ${bare.module}` : null;
}

/**
 * What these files change against the default branch's own copies (`before`, by path), or why the
 * change is refused. Every named module must be added in its folder with its code's hash.
 */
export function checkGoFiles(
  files: readonly GoModuleFile[],
  named: readonly GoModuleNeed[],
  before: ReadonlyMap<string, string>,
): GoModuleChange[] | string {
  const content = new Map(files.map((f) => [f.path, f.content]));
  const all: GoModuleChange[] = [];
  for (const [path, after] of content) {
    if (!path.endsWith("go.mod")) continue;
    const was = before.get(path);
    if (was === undefined) return `${path} isn't on the default branch`;
    const dir = path === "go.mod" ? "." : path.slice(0, -"/go.mod".length);
    const changes = goModChanges(dir, was, after);
    if (typeof changes === "string") return `${path} ${changes}`;
    const sum = path.replace(/mod$/, "sum");
    const sums = content.get(sum) ?? "";
    const problem = goSumProblem(before.get(sum) ?? "", sums, changes);
    if (problem) return `${sum} ${problem}`;
    const wanted = named.filter((n) => n.dir === dir);
    if (wanted.length === 0) return `${path} changes for no module the build named`;
    for (const { module } of wanted) {
      const added = changes.find((c) => c.module === module && c.from === null);
      if (!added) return `${path} doesn't add ${module}`;
      if (!sums.includes(`${module} ${added.version} h1:`))
        return `${sum} has no hash for ${module}`;
    }
    all.push(...changes);
  }
  if (named.some((n) => !all.some((c) => c.dir === n.dir))) return "a named folder has no change";
  return all.length > GO_MODULE_LIMITS.maxChanges
    ? `${all.length} modules would change; one pull request may change ${GO_MODULE_LIMITS.maxChanges}`
    : all;
}

/** The changes that are the modules the build named, at the versions the job picked. */
export function addedGoModules(
  changes: readonly GoModuleChange[],
  named: readonly GoModuleNeed[],
): AddedGoModule[] {
  return named.flatMap(({ module, dir }) =>
    changes
      .filter((c) => c.module === module && c.dir === dir)
      .map(({ version }) => ({ module, dir, version })),
  );
}

/** Who merges a PR that adds Go modules (`goModulesMiss`, AI-1475), for people. */
export const GO_MERGE_RULE =
  "It merges by the project's merge mode once the security review has looked every module up. It waits for Andy if it raises a version, or if a module couldn't be looked up or shown to be 7 days old.";

const where = (dir: string) => (dir === "." ? "the root" : `\`${dir}\``);
const line = (c: GoModuleChange) =>
  c.from === null
    ? `- \`${c.module}\` ${c.version} in ${where(c.dir)}`
    : `- \`${c.module}\` from ${c.from} to ${c.version} in ${where(c.dir)}`;
const list = (heading: string, changes: GoModuleChange[]) =>
  changes.length > 0 ? ["", heading, "", ...changes.map(line)] : [];

/**
 * The PR's description. Paths passed `GoModulePath` and new versions `TaggedGoVersion`; an old
 * version is the repo's own text, held to `REQUIRE`.
 */
export function goModulesBody(
  ticketKey: string,
  changes: readonly GoModuleChange[],
  named: readonly GoModuleNeed[],
): PackagesProposal["body"] {
  const isNamed = (c: GoModuleChange) =>
    named.some((n) => n.module === c.module && n.dir === c.dir);
  const count = named.length === 1 ? "a Go module" : `${named.length} Go modules`;
  return appPrBody(
    {
      whatChanged: `This repo gets ${count} a build needs.`,
      howItWorks:
        "The build stopped for what it lacked. A job with no credentials picked the newest tagged version whose commit is at least 7 days old and ran no module code. The build starts again once this merges.",
      risks:
        "New code from public repositories that no person has read. The 7-day wait uses the commit's date, which its author can set earlier; before this merges on its own, the security review checks each version's age in Go's checksum database instead. If it waits for you, read the list above: is each name the module you expect? Closing this pull request hands the build back to you.",
      howVerified:
        "The platform checked that only go.mod and go.sum change, by added modules, raised versions and their hashes. Go checked the hashes against sum.golang.org. This repo's own checks run on this pull request.",
    },
    [
      `Needed by ${ticketKey}, whose build waits for this. ${GO_MERGE_RULE}`,
      "",
      ...changes.filter(isNamed).map(line),
      ...list(
        "Pulled in with that:",
        changes.filter((c) => c.from === null && !isNamed(c)),
      ),
      ...list(
        "Versions this raises:",
        changes.filter((c) => c.from !== null),
      ),
    ].join("\n"),
  );
}
