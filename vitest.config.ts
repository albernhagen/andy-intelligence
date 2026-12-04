import { configDefaults, defineConfig } from "vitest/config";
import api from "./apps/api/vitest.config.ts";
import web from "./apps/web/vitest.config.ts";
import contracts from "./packages/contracts/vitest.config.ts";
import domain from "./packages/domain/vitest.config.ts";
import github from "./packages/github/vitest.config.ts";
import { everyPackage, mockingTests, sharedProjects } from "./vitest.isolation.ts";

// Coverage floors (AI-407, AI-417): each package's measured coverage (2026-11-30) minus about 5
// points, rounded down (first about 2, which failed PRs on noise). CI fails a PR that drops a
// package below its floor. Raise a floor when a package rises well above it; lower one only with
// Andy's agreement. `store` is low because its tests run against the Firestore emulator in their
// own workflow (firestore-suite), not in `check`. `platform` keeps its 2026-11-28 floors.
const floors = {
  "apps/api/src/**": { lines: 90, statements: 87, functions: 87, branches: 77 },
  "apps/local-runner/src/**": { lines: 73, statements: 71, functions: 71, branches: 63 },
  "apps/web/src/**": { lines: 86, statements: 86, functions: 84, branches: 79 },
  "packages/contracts/src/**": { lines: 94, statements: 94, functions: 93, branches: 90 },
  "packages/domain/src/**": { lines: 91, statements: 89, functions: 91, branches: 85 },
  "packages/github/src/**": { lines: 90, statements: 83, functions: 90, branches: 69 },
  "packages/store/src/**": { lines: 6, statements: 5, functions: 2, branches: 2 },
  "platform/**": { lines: 63, statements: 63, functions: 74, branches: 68 },
  "scripts/**": { lines: 73, statements: 73, functions: 78, branches: 68 },
};

const SCRIPT_TESTS = ["scripts/**/*.test.mjs", "platform/**/*.test.mjs"];
const SCRIPT_MOCKS = mockingTests(".", ["scripts", "platform"]);

export default defineConfig({
  test: {
    globalSetup: ["./vitest.temp-dir.ts"],
    // Test coverage (AI-407): off for a plain `pnpm test` (`pnpm test --coverage` turns it on); the
    // `ci-check` action turns it on. Feature doc: docs/features/test-coverage.md.
    coverage: {
      provider: "v8",
      include: [
        "packages/*/src/**/*.{ts,tsx}",
        "apps/*/src/**/*.{ts,tsx}",
        "scripts/**/*.mjs",
        "platform/**/*.mjs",
      ],
      exclude: ["**/*.test.*", "**/*testlib*", "**/src/test/**", "**/*.gen.ts", "**/*.d.ts"],
      reporter: ["text-summary", "json-summary", "json"],
      thresholds: floors,
    },
    // AI-511: most projects share one module graph per worker; files that mock modules run in an
    // `-isolated` twin (vitest.isolation.ts). `store` (emulator, its own workflow) and
    // `local-runner` (one file at a time, real processes) keep vitest's per-file isolation.
    projects: everyPackage([
      ...sharedProjects("packages/contracts", contracts),
      ...sharedProjects("packages/domain", domain),
      ...sharedProjects("packages/github", github),
      "packages/store",
      ...sharedProjects("apps/api", api),
      ...sharedProjects("apps/web", web, ["src", "scripts"]),
      "apps/local-runner",
      {
        test: {
          name: "scripts",
          include: SCRIPT_TESTS,
          exclude: [...configDefaults.exclude, ...SCRIPT_MOCKS],
          isolate: false,
          // AI-219: the executor tests build git repos and run git subprocesses per test, which
          // passed the 5 s default under load. Same as local-runner (AI-138).
          testTimeout: 30_000,
        },
      },
      ...(SCRIPT_MOCKS.length
        ? [{ test: { name: "scripts-isolated", include: SCRIPT_MOCKS, testTimeout: 30_000 } }]
        : []),
    ]),
  },
});
