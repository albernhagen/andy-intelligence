import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  configDefaults,
  type TestProjectInlineConfiguration,
  type UserWorkspaceConfig,
} from "vitest/config";

/**
 * AI-511: faster `check-test`. A test project runs its files with one module graph per worker
 * (`isolate: false`) instead of one per file: re-importing every module for every file was ~40% of
 * the run. A file that swaps modules (`vi.mock`, `vi.doMock`) can't share a graph, since a module
 * another file loaded first would ignore its mock, so it runs in a `<name>-isolated` twin project
 * with a fresh graph per file. The scan below finds those files on every run.
 */
const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$/;
const MOCKS = /\bvi\.(mock|doMock|unmock|doUnmock)\(/;

/** The test files under `dirs` (relative to `root`) that mock a module, as paths relative to `root`. */
export function mockingTests(root: string, dirs: string[]): string[] {
  return dirs.flatMap((dir) =>
    readdirSync(join(root, dir), { recursive: true, encoding: "utf8" })
      .filter((f) => TEST_FILE.test(f) && !f.split(/[\\/]/).includes("node_modules"))
      .map((f) => `${dir}/${f.split("\\").join("/")}`)
      .filter((f) => MOCKS.test(readFileSync(join(root, f), "utf8"))),
  );
}

/**
 * A project directory's vitest config as a shared-graph project plus, when any of its files mock a
 * module, an isolated twin for those files. `dirs` are where its tests live, relative to `dir`.
 */
export function sharedProjects(
  dir: string,
  config: UserWorkspaceConfig,
  dirs = ["src"],
): TestProjectInlineConfiguration[] {
  const root = fileURLToPath(new URL(`./${dir}/`, import.meta.url));
  const isolated = mockingTests(root, dirs);
  const test = config.test ?? {};
  return [
    {
      ...config,
      root,
      test: { ...test, isolate: false, exclude: [...configDefaults.exclude, ...isolated] },
    },
    ...(isolated.length
      ? [{ ...config, root, test: { ...test, name: `${test.name}-isolated`, include: isolated } }]
      : []),
  ];
}

const repoRoot = fileURLToPath(new URL("./", import.meta.url));

/**
 * The project list is explicit (each shared project needs its config imported), so a new package
 * or app with a vitest config would silently go untested. This fails the run instead.
 */
export function everyPackage<T>(projects: T[]): T[] {
  const listed = new Set(
    projects.map((p) =>
      typeof p === "string" ? p : ((p as { root?: string }).root ?? "").replace(repoRoot, ""),
    ),
  );
  const missing = ["packages", "apps"]
    .flatMap((parent) => readdirSync(join(repoRoot, parent)).map((d) => `${parent}/${d}`))
    .filter((dir) => existsSync(join(repoRoot, dir, "vitest.config.ts")))
    .filter((dir) => !listed.has(dir) && !listed.has(`${dir}/`));
  if (missing.length)
    throw new Error(`vitest.config.ts: add ${missing.join(", ")} to \`projects\` (AI-511)`);
  return projects;
}
