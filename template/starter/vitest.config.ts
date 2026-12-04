import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { configDefaults, defineConfig } from "vitest/config";

// Fast tests (AI-511, AI-513): test files share one module graph per worker (`isolate: false`)
// instead of re-importing every module per file. A file that swaps modules (`vi.mock`,
// `vi.doMock`) can't share a graph, so the scan below finds those on every run and gives them
// their own project with a fresh graph per file. Nothing to list by hand. Only test files are
// scanned: a mock made in a setup file or a shared helper isn't found, so move it into the test file
// or add that file to `MOCKING` below.
const ROOT = fileURLToPath(new URL(".", import.meta.url));
const SKIP = new Set(["node_modules", "dist", "coverage", ".git"]);
const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$/;
const MOCKS = /\bvi\.(mock|doMock|unmock|doUnmock)\(/;

function mockingTests(dir = "") {
  return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
    const rel = dir ? `${dir}/${e.name}` : e.name;
    if (e.isDirectory()) return SKIP.has(e.name) ? [] : mockingTests(rel);
    return TEST_FILE.test(e.name) && MOCKS.test(readFileSync(join(ROOT, rel), "utf8")) ? [rel] : [];
  });
}
const MOCKING = mockingTests();

// Test coverage (AI-407): CI (the baseline `ci-check` action) runs the tests with `--coverage` and
// fails when coverage drops below these floors. Raise them as the project's coverage grows; a
// floor a little under the measured number catches regressions without blocking every PR.
// `pnpm test --coverage` runs it locally.
export default defineConfig({
  test: {
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      // main.ts only starts the server; its pieces are tested in server.test.ts.
      exclude: ["src/**/*.test.ts", "src/main.ts"],
      reporter: ["text-summary", "json-summary", "json"],
      thresholds: { lines: 80, statements: 80, functions: 80, branches: 70 },
    },
    projects: [
      {
        test: {
          name: "unit",
          isolate: false,
          exclude: [...configDefaults.exclude, ...MOCKING],
        },
      },
      ...(MOCKING.length ? [{ test: { name: "unit-isolated", include: MOCKING } }] : []),
    ],
  },
});
