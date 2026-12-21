# Test coverage

Every CI run measures test coverage (vitest, `@vitest/coverage-v8`) and fails `check` when a package drops below its floor. The floors live in the repo's `vitest.config.ts` (`coverage.thresholds`): here, each package's coverage on 2026-11-30 minus about 5 points (AI-417; first about 2, which failed PRs on noise); a new managed project starts at 80% lines, statements and functions and 70% branches. The `check-test` job's summary shows a table per package and, on a PR, how many changed code lines the tests run, with the lines they miss. Under 80% fails `check` and lists those lines (AI-823); a PR that changes no measured code lines passes. Files another suite tests are listed apart and left out of the share: `coverage-gate.json` `otherSuites` (here `packages/store/src/**`, which the Firestore emulator suite covers; its 6% unit floor stays as it is). Adding a pattern there, or lowering a floor, fails the ratchet ([`lint-ratchet.md`](lint-ratchet.md)); Andy's `ratchet-accepted` label allows a rare exception for both. The changed-line share is also left as a `Changed-line coverage` notice on the check run, which the merge card reads (AI-548). Managed projects get it from the baseline `ci-check` action. A repo that already has its own app adds `@vitest/coverage-v8` (same version as vitest) and floors itself. Until it does, CI fails with an error that says so.

**How it works:** vitest measures coverage in the CI `check-test` job on every run. It compares each package to the floors in `vitest.config.ts`, writes the job summary and fails `check` when a package drops below its floor.

**How to use:** Automatic on every PR. Locally: `pnpm test --coverage`. Raise a floor when a package rises well above it; lowering one needs Andy's `ratchet-accepted` label.

## Speed (AI-511)

`check-test` runs most test projects with one module graph per worker (`isolate: false`) instead of one per file; re-importing every module for every file was about 40% of the run. A test file that mocks a module (`vi.mock`, `vi.doMock`) can't share a graph, so `vitest.isolation.ts` finds those files on every run and puts them in a `<project>-isolated` twin with a fresh graph per file. Nothing to list by hand. `store` and `local-runner` keep per-file isolation. A new package or app with a `vitest.config.ts` must be added to `projects` in the root `vitest.config.ts`; the run fails until it is.

**Managed projects (AI-513):** a new project's starter `vitest.config.ts` runs its tests with `isolate: false` and scans for files that mock modules, which run in an `unit-isolated` project. A repo with its own app opts in by copying that config's `projects` and scan. The baseline doesn't rewrite a repo's vitest config.

**Writing tests:** don't leave global state behind a file. Stub globals with a helper that restores them (`apps/web/src/test/resize-observer.ts`, `vi.stubGlobal` plus `vi.unstubAllGlobals`). The web setup clears toasts and `<body>` after every test.
