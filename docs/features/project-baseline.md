# Project baseline

Same checks, files and GitHub settings for another repo. A new repo also gets a starter `design.md` (written once, never overwritten; the owner edits it), and its agent rules say a ticket that changes a UI follows it (ADR-0132).

**On registration (AI-113):** a repo added to a project gets a PR from the App with the baseline files it's missing and a report: applied, differs (left unchanged), skipped, left out. Workflows and agent settings are left out (the App can't write them); the report gives the `finish` command that adds them to the PR. GitHub settings are reported only; `apply` sets them. A project whose `deployKind` is `cloud-run` also gets `deploy.yml` and `release.yml` ([deploy caller](deploy-caller.md)); `.andy/baseline.json` records the kind. An empty repo, or any failure, goes to Needs-you with the `onboard` command (ADR-0142).

**How to use:** `npx -y github:albernhagen/andy-intelligence#v1.3.0 onboard <owner/repo>`: no checkout; files from the CLI's own tag; end to end: sets the reviewer token secret, tells a new repo (push) from an existing one (PR with its URL, waits for checks, one merge prompt), then applies settings and runs `check`; run again to resume ([runbook](../runbooks/onboard-a-repo.md))

**Existing non-JS code (AI-424):** a repo onboarded with the starter keeps `check-lint` green: Prettier's failing pre-existing files are ignored (subdirectories, root fixtures and generated files) or formatted (other root files, like `README.md`); fixtures are never reformatted. The PR lists each path ([runbook](../runbooks/onboard-a-repo.md) step 2). Code: `platform/baseline/prettier.mjs`.

**Releases (AI-416):** the CLI's tag is cut on merge. A PR that bumps `BASELINE_CLI` merges, and the control plane App creates that `v*` tag at the merge commit (ADR-0168). Only admins and, on andy-intelligence only, the App create `v*` tags; only admins move or delete them.

**Settings on release (AI-429):** when a CLI release is tagged, the App applies that release's GitHub settings to every managed repo (not andy-intelligence), up to 10 per release (ADR-0173). A repo it can't finish (for example before Andy grants the App Administration: runbook `github-app.md` §8) is named on its project's Needs-you ticket "Baseline GitHub settings not applied" with the `apply` command (one open ticket per project).

**PR checks carried (AI-490):** every managed repo gets `release-note` (the PR description's release-note block) and `e2e` (its Playwright specs, if it has any; screenshots never fail it), both required. `e2e` passes, naming why, in a repo with no Playwright config, and on a PR that changes nothing under the folders listed in the repo's own `.github/e2e-paths` (no file: always runs). A PR that removes the last Playwright config fails it. It runs in 4 parallel shard jobs behind the one `e2e` result (AI-513). Every managed repo also gets the slow-check warning (`check-time.yml`, [pr-checks.md](pr-checks.md#fast-checks-ai-513)).
