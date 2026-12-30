# PR checks

Lint, typecheck, tests, build, secret/CodeQL/dependency/Terraform scans, security-review and adversarial-review agents (skipped, passing with the reason, for docs-only PRs and Dependabot minor or patch bumps that change only manifests and lockfiles); weekly system review PRs too.

**How it works:** GitHub Actions workflows run on every PR and push to `main`; the review agents read the diff and post their findings as checks. Managed repos get the same workflows from the platform files.

**How to use:** nothing to do: they run on their own when a PR opens or is pushed. To accept a finding Andy agrees to, he adds the label `security-accepted` or `review-accepted`. On agent PRs, should-fix findings left after the review fix tasks run out become follow-up tickets in Up next, and the platform's `review-deferred` label passes the adversarial check (ADR-0481). A finding whose subject an open ticket already carries (a follow-up from another PR, or a ticket in Up next or later) is not filed again; a look-alike still in Ideas or Backlog doesn't count: the PR comment names that ticket, marked already open, and the deferral goes on (AI-1414). Each review's PR comment shows its verdict, the findings that fail the check and a link; the rest is folded, and the full report (whole finding text, summary, usage) is the PR's `adversarial-review` or `security-review` artifact on the Artifacts tab, one per reviewed commit (ADR-0593).

## Fast checks (AI-513)

Every PR check should take a few minutes, here and in every managed repo.

- **Slow-check warning:** an hourly sweep names any job of a PR or main workflow that ran past 5 minutes, with its time, in a neutral `slow check: <workflow>` check on that commit (once per commit). It never fails a PR. Change the budget with the repo variable `CHECK_TIME_BUDGET_MINUTES` (1 to 120). Workflow `check-time.yml` (baseline-managed).
- **One job per check (AI-554):** `check` runs lint, typecheck, test and build side by side in one job; `ui-screenshots` runs the whole Playwright suite in one job (4 workers, against a prebuilt app: about 1.5 min of tests); a managed repo's `e2e` is one job too. Parallel inside the job, not shard jobs, so a PR lists about 20 checks, not 34. To speed up a managed `e2e`, set `workers: 4` and `fullyParallel: true` in its Playwright config.
- **Determinism off the PR path (AI-600):** no e2e retries. `E2E stress` (`e2e-stress.yml`) runs every Playwright test 5 times, retries 0, 6 workers, weekly and from the Actions tab (Run workflow); its summary names each test that failed in some repeats. It never runs on a PR, so PR checks stay a few minutes.
- **Unit tests:** new projects' `vitest.config.ts` shares one module graph per worker ([test-coverage.md](test-coverage.md#speed-ai-511)).
