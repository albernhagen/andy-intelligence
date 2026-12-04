# PR checks

Lint, typecheck, tests, build, secret/CodeQL/dependency/Terraform scans, security-review and adversarial-review agents (skipped, passing with the reason, for docs-only PRs and Dependabot minor or patch bumps that change only manifests and lockfiles); weekly system review PRs too

**How to use:** Automatic; override: labels `security-accepted` / `review-accepted`

## Fast checks (AI-513)

Every PR check should take a few minutes, here and in every managed repo.

- **Slow-check warning:** when a PR or main workflow finishes, any job that ran past 5 minutes is named, with its time, in a neutral `slow check: <workflow>` check on that commit. It never fails a PR. Change the budget with the repo variable `CHECK_TIME_BUDGET_MINUTES` (1 to 120). Workflow `check-time.yml` (baseline-managed).
- **Managed e2e in 4 shards:** a managed repo's `e2e` runs its Playwright tests in 4 parallel jobs (Playwright `--shard`); the required `e2e` job passes when all do. Set `fullyParallel: true` in the Playwright config to split by test rather than by file.
- **Unit tests:** new projects' `vitest.config.ts` shares one module graph per worker ([test-coverage.md](test-coverage.md#speed-ai-511)).
