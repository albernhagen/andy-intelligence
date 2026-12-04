#!/usr/bin/env node
// Managed parity (AI-521, ADR-0031): every workflow and platform action built here says how
// managed projects get it, so nothing lands "control plane only" by accident. Runs in `pnpm lint`.
//
// Fails when:
// - a `.github/workflows/*.yml` is not a managed file in `platform/baseline/manifest.json`, not
//   called by one (a reusable workflow such as `claude-executor.yml`), and not in
//   `platform/baseline/parity.json` `sourceOnly` with a reason;
// - a `template/.github/workflows/*.yml` is not the source of a managed file (it would reach no repo);
// - a `platform/actions/<name>` is not named in the ARCHITECTURE §8.1 inventory;
// - a `sourceOnly` entry is stale (no such workflow, or it is also managed or called).
// Reads only local files: a few milliseconds.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The §8.1 inventory: the section in `template-and-baseline.md` and the two files it splits into. */
export const INVENTORY_FILES = [
  "docs/architecture/template-and-baseline.md",
  "docs/architecture/baseline-github-settings.md",
  "docs/architecture/baseline-build-and-reads.md",
];

const MANIFEST = "platform/baseline/manifest.json";
const PARITY = "platform/baseline/parity.json";
const INVENTORY = "ARCHITECTURE §8.1 (docs/architecture/template-and-baseline.md)";

/** `a/{b,c}` → [`a/b`, `a/c`]; one brace group is all the inventory uses. */
function expandBraces(ref) {
  const match = /^(.*)\{([^}]*)\}(.*)$/.exec(ref);
  if (!match) return [ref];
  const [, head, list, tail] = match;
  return list.split(",").map((part) => `${head}${part.trim()}${tail}`);
}

/** Action names the inventory text names: `platform/actions/<name>`, braces and `*` globs. */
export function namedActions(text, actions) {
  const named = new Set();
  for (const [ref] of text.matchAll(/platform\/actions\/[\w*{},-]+/g)) {
    for (const path of expandBraces(ref)) {
      const name = path.slice("platform/actions/".length).replace(/,+$/, "");
      if (!name) continue;
      if (name.includes("*")) {
        const glob = new RegExp(`^${name.split("*").map(escapeRegExp).join(".*")}$`);
        for (const action of actions) if (glob.test(action)) named.add(action);
      } else {
        named.add(name);
      }
    }
  }
  return named;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Problems, one line each with the fix. Pure: the caller reads the files.
 * @param {{
 *   workflows: string[],          // file names in .github/workflows
 *   templateWorkflows: string[],  // file names in template/.github/workflows
 *   actions: string[],            // folder names in platform/actions
 *   manifest: { source?: string, managed: { path: string, from: string }[] },
 *   parity: { sourceOnly?: Record<string, string> },
 *   managedSources: Record<string, string>, // a managed entry's `from` → its text
 *   inventory: string,
 * }} input
 * @returns {string[]}
 */
export function parityProblems(input) {
  const { workflows, templateWorkflows, actions, manifest, parity, managedSources, inventory } =
    input;
  const problems = [];
  const managed = new Set(manifest.managed.flatMap((entry) => [entry.path, entry.from]));
  const source = manifest.source ?? "albernhagen/andy-intelligence";
  const called = new Set();
  for (const text of Object.values(managedSources)) {
    const pattern = new RegExp(`${escapeRegExp(source)}/\\.github/workflows/([\\w.-]+)@`, "g");
    for (const [, name] of text.matchAll(pattern)) called.add(name);
  }
  const sourceOnly = parity.sourceOnly ?? {};

  for (const name of workflows) {
    const path = `.github/workflows/${name}`;
    const carried = managed.has(path) || called.has(name);
    const reason = sourceOnly[path];
    if (carried && reason !== undefined) {
      problems.push(`${path}: carried to managed projects, so drop it from ${PARITY} sourceOnly.`);
    } else if (!carried && (typeof reason !== "string" || reason.trim() === "")) {
      problems.push(
        `${path}: managed projects don't get this workflow. Carry it (a managed entry in ${MANIFEST}, ` +
          `or its template in template/.github/workflows/), or add it to ${PARITY} sourceOnly ` +
          `with the reason it stays here; record either in ${INVENTORY}.`,
      );
    }
  }
  for (const path of Object.keys(sourceOnly)) {
    if (!workflows.includes(path.replace(/^\.github\/workflows\//, ""))) {
      problems.push(`${PARITY}: sourceOnly names ${path}, which doesn't exist; drop it.`);
    }
  }
  for (const name of templateWorkflows) {
    const path = `template/.github/workflows/${name}`;
    if (!managed.has(path)) {
      problems.push(
        `${path}: no managed entry in ${MANIFEST} uses it, so no repo gets it; add one.`,
      );
    }
  }
  const named = namedActions(inventory, actions);
  for (const name of actions) {
    if (!named.has(name)) {
      problems.push(
        `platform/actions/${name}: not in the ${INVENTORY} inventory. Add or extend a row naming ` +
          `\`platform/actions/${name}\` and how managed projects get it (or why they don't).`,
      );
    }
  }
  return problems;
}

/** The §8.1 section of `template-and-baseline.md` (to the next heading) and the other two files. */
function readInventory(root) {
  const [main, ...rest] = INVENTORY_FILES.map((file) => readFileSync(join(root, file), "utf8"));
  const start = main.indexOf("### 8.1");
  const section = start < 0 ? "" : main.slice(start);
  const end = section.slice(1).search(/\n#{1,3} /);
  return [end < 0 ? section : section.slice(0, end + 1), ...rest].join("\n");
}

function yamlFiles(dir) {
  try {
    return readdirSync(dir).filter((name) => /\.ya?ml$/.test(name));
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

/** Reads the repo at `root` and returns its problems. */
export function checkRepo(root) {
  const manifest = JSON.parse(readFileSync(join(root, MANIFEST), "utf8"));
  const parity = JSON.parse(readFileSync(join(root, PARITY), "utf8"));
  const managedSources = {};
  for (const entry of manifest.managed) {
    if (/\.ya?ml$/.test(entry.from)) {
      managedSources[entry.from] = readFileSync(join(root, entry.from), "utf8");
    }
  }
  const actions = readdirSync(join(root, "platform/actions"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
  return parityProblems({
    workflows: yamlFiles(join(root, ".github/workflows")),
    templateWorkflows: yamlFiles(join(root, "template/.github/workflows")),
    actions,
    manifest,
    parity,
    managedSources,
    inventory: readInventory(root),
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const problems = checkRepo(root);
  for (const problem of problems) {
    process.stdout.write(`::error::Managed parity (AI-521): ${problem}\n`);
  }
  if (problems.length > 0) process.exit(1);
  process.stdout.write(
    "Managed parity: every workflow and platform action says how managed projects get it.\n",
  );
}
