# Threat model: Review pipeline

How PR review findings reach the control plane (ADR-0097: review findings become config proposals). Risks: [R5](risks/R5.md), [R-AI-394](risks/R-AI-394.md), [R-AI-406](risks/R-AI-406.md), [R-AI-548](risks/R-AI-548.md), [R-AI-831](risks/R-AI-831.md). PRs that change this area update this file.

## Trust boundaries and entry points

| Entry point                                                 | Who can reach it                                                                                     | Authn/authz                                                                                                                                                                                                                                                                                      | Notes                                                                                                                                                                                                                                                                                                             |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Review findings `POST /review/findings`                     | Internet; meant for the `*-review-record` jobs in `security-review.yml` and `adversarial-review.yml` | GitHub Actions OIDC token: signature (GitHub JWKS), issuer, audience = service URL, expiry (as `POST /github/token`). `workflow_ref` must be `<repository>/.github/workflows/(security\|adversarial)-review.yml@refs/pull/<n>/merge`, and `repository` must be a project's repo; otherwise `403` | Body ≤ 64 KB, ≤ 50 findings, title and file ≤ 300 chars each; ≤ 60 verdicts/minute per instance, counted after verification; ≤ 100 stored verdicts per project (oldest dropped). R5                                                                                                                               |
| Repeated problems `POST /review/repeated-problems` (AI-519) | Internet; meant for `repeated-problems.yml` on every PR, here and in managed repos                   | Actions OIDC token, checked as above; `workflow_ref` must be `<repository>/.github/workflows/repeated-problems.yml@refs/pull/<n>/merge`, and `repository` a project's repo; otherwise `403`. No body is read                                                                                     | ≤ 60 calls/minute per instance, counted after verification. Runs the capped automatic sweep (AI-515: one per project per 10 min per instance, 5 s, 0 model calls). Answers only kind slugs, sources, counts and whether this PR is evidence: no proposed text or reviewer titles, since check logs are public. R5 |

- **Identity only from the token.** The repo, PR number and reviewer (security or adversarial) come only from `repository` and `workflow_ref`. The body carries just the head SHA (40 hex) and the findings; a strict schema rejects any other field. A finding's severity must be one that reviewer uses.
- **Replay and overwrite.** A verdict replaces the same reviewer's earlier verdict on the same PR, so a repeat post changes nothing new.
- **The job.** It checks out the base SHA, so the poster script comes from the base branch, holds only `contents: read` and `id-token: write`, and is `continue-on-error`: a failed post never fails the review.
- **Forged findings (R5).** A PR can edit its own review workflow and post made-up findings for itself. They are untrusted data: they only feed the config proposals sweep, which also runs on its own after each recorded verdict and each ended agent task (AI-515: at most once per project per 10 minutes per instance; still at most 5 new per source and 10 pending per project), whose titles are sanitized and shown as plain text ([`ui-and-mcp.md`](ui-and-mcp.md)), and nothing changes until Andy accepts a proposal.
- **No new credential.** It reuses the Actions OIDC verifier; no secret, IAM grant or GitHub permission is added.
- **Review discussion (AI-831, ADR-0293).** The review agents' `discussion.md` keeps the PR text and comments of the owner, members and collaborators; the adversarial review also keeps the App's (`discussion-bot`: agent PRs' text, a fix task's answers), labelled agent text; the security review doesn't. Anyone else's are left out. Agent text there is untrusted context: replies settle only an adversarial `should-fix` or `question`, never a blocker or security finding. [R-AI-831](risks/R-AI-831.md).

## System security review coverage (AI-493)

The weekly review (`system-security-review.yml`) must prove what it read. `scripts/security-review-coverage.mjs` (main's code, not agent output) lists the required scope before the agent runs, then reads the agent's execution log and counts its Read calls that returned without an error and asked for at least 50 lines; Grep, Glob and the agent's own JSON don't count. The log's shape is the one `scripts/executor-sandbox.mjs` already reads from the executor's runs. A managed repo's run (AI-491) uses `--profile managed`: entry points are workflows, IAM Terraform anywhere, auth files and route handlers in any source file; changed files are any non-test source, Terraform, workflow or Dockerfile; vendored, built and generated code is left out. At most 150 entry points are required (workflows, IAM Terraform, auth files, then routes); the rest are listed.

- **Floors.** 100% of area files, risk files not closed and entry points (route and auth files, workflows, IAM Terraform); 80% of security-relevant files changed since the last merged review, capped at the 120 with the most churn (the rest are listed, and counted in the report, not required). Below a floor the job fails and no PR opens, so the next run's scope still starts at the last merged review.
- **Record.** After the agent's edits pass the path checks, CI writes [`review-coverage.md`](review-coverage.md) and the threat model's `version` and `last_reviewed`; the agent can't author either. Every passing run opens a PR.
- **No new credential or permission.** Same jobs and tokens; caps (ADR-0028): 400 turns, 60 minutes, on the subscription token.
- **Residual.** A Read proves a file was opened, not understood; the floors stop a skim, not a careless reading.
- **Baseline deviations (AI-587).** `.andy/baseline.json` `overrides` reasons are free text anyone who can commit can write, fed to the agent as `.security-review/baseline-deviations.txt`. Mitigations: the platform's `platform/baseline/deviations.mjs` builds it (one line per reason, 500 characters, 20 KB in all, labelled data), the agent's edit allow-list, and Andy merging the review PR. The control plane's config, not the mirror, is the source of truth.

## UI screenshots check: main's cached renders and the PR (AI-464, ADR-0176, AI-509)

- **What runs.** One job (AI-554), `contents: read`, no secret. A push to `main` renders every screen and caches them as `ui-screens-<sha>` (main's own code, main's cache scope). A PR's run restores that cache for the PR's base commit (read only: a PR's run can write only its own PR scope, which `main` never reads), runs the PR, and uploads the screens that differ as the `screenshot-changes` artifact. The PR never checks out or builds its base. Residual: [R-AI-509](risks/R-AI-509.md).
- **Not a gate on looks.** A visual diff never fails the check, so it can't be used to block a PR, and an unintended visual change can merge if the reviewer misses its row. Assertions about behaviour still fail it.
- **Residual.** The check runs the PR's own copy of its scripts, so a PR could weaken it or upload any PNG as its own "screens"; `platform/actions/**` is kept for Andy (ADR-0120) and the review agents read such a change.

## Merge card evidence (AI-548)

- **What it reads.** For each PR waiting for Andy's merge, with the App's existing read access: the PR (size, head), the branch's required checks, the head's check runs, recorded review findings, and the notes (`check-runs/{id}/annotations`) of at most 2 finished checks from the trusted reporter (`*test*` jobs, then `check`). No new permission or credential.
- **Display only.** Shown on the inbox card and MCP `list_needs_me`; the merge verdict and the gate never read it. Only parsed numbers reach the card and MCP: the coverage line is rebuilt from them, never CI's own words.
- **Forged coverage.** Coverage comes only from a check whose reporter is the one the branch rules trust; a PR's code can still print the notice inside that job, so the card labels it CI-reported. Residual: [R-AI-548](risks/R-AI-548.md).
- **Caps (ADR-0028).** At most 20 PRs per read; about 4 calls per PR plus 2 annotation reads, cached a minute per PR with concurrent reads sharing one fetch.

## Ratchet and changed-line coverage gate (AI-823)

- **What it trusts.** The base's and the head's `eslint-suppressions.json`, knip config, `vitest.config.*` and `coverage-gate.json`, read as data (JSON, or numbers matched in the vitest config's text; never run). The `ratchet-accepted` label, read from the PR event file, turns both checks into a pass; the merge verdict then holds the PR for Andy (`ACCEPTED_LABELS`).
- **Who can bypass it.** Anyone who can label the PR (triage or write access, or a token that can). The merge verdict does not yet hold a labelled PR for Andy's merge. In this repo a PR can also edit `scripts/ratchet.mjs` itself, since `ci.yml` runs the checked-out scripts; managed repos run them from the pinned platform commit. Residual: [R-AI-823](risks/R-AI-823.md).

## Which PRs the review agents skip (AI-394)

The security and adversarial review agents skip, and their checks pass with the reason, for: drafts, forks, runs Dependabot starts (no secrets), docs-only changes (ADR-0030), and Dependabot minor or patch bumps. Rule: `scripts/review-scope.mjs`, called by `platform/actions/agent-review-prepare`.

- **What counts as a bump.** The PR author (`pull_request.user.login`, set by GitHub, not the PR) is `dependabot[bot]`, and the merged change, base to head, is only `package.json` files and pnpm lockfiles (an npm or yarn lockfile always gets reviewed), none under `.github/`, `infra/`, `platform/` or `template/`. Each changed `package.json` keeps every field but the dependency lists byte-for-byte (so no `scripts`, overrides or `packageManager` change), adds or removes no dependency, and moves each version as a plain version or `^`/`~` range, operator unchanged, within its major (`0.x`: within its minor). Each changed `pnpm-lock.yaml` adds no package and resolves every new version within a major already locked for that package, so a transitive major or a new transitive package runs the agents. Anything else, or any failure to read the change, runs the agents.
- **Later pushes.** The rule reads the PR's whole change on every run, so a person or agent pushing code, a workflow or a major bump to a Dependabot PR brings the agents back.
- **Still run on every bump:** CI (`check`, including the lockfile-sources check: npm registry and integrity only), dependency review, CodeQL, the secret scan.
- **No new permission or credential.** The step reads git and the event payload only.
- **Residual (R-AI-394).** No agent reads a skipped bump: a minor or patch release that is itself malicious is caught only by the 7-day cooldown, dependency review and CodeQL.

## Screenshot report (AI-464, ADR-0176)

`screenshot-report.yml` (`workflow_run` of UI screenshots, or `workflow_dispatch` on `main` with input `pr`). Risk: [R-AI-464](risks/R-AI-464.md).

- **Untrusted input.** The images, the run's branch name, the PR description. The PR's code never runs here: its own `ui-screenshots` run (`pull_request`, read-only token, PR cache scope) renders the images and uploads them; a run on `main` that ran PR code could poison `main`'s Actions caches.
- **Write token.** The job's own `GITHUB_TOKEN` (`contents: write`, `pull-requests: write`, `actions: read`), on the default branch's checkout and script only. Runs of forks get no job. The script finds the PR from the run's head commit and branch as GitHub reports them, takes only `before/` and `after/` folders of safely named regular PNG files within caps, writes them as blobs (nothing checked out, no hooks) under `pr-<n>/` on the `screenshots` branch with a plain push, refuses the default branch and protected branches, and replaces only the text between the table's markers in that PR's description, after reading the PR again.
- **Residual.** A PR author chooses the PNGs stored for their PR and shown in its description; the `screenshots` branch grows until deleted. Anyone with write access can start it for any open same-repo PR.

## Slow-check warning (AI-513, ADR-0203, ADR-0210)

`check-time.yml` (hourly schedule over the watched workflows' finished runs, here and in every managed repo; was `workflow_run` until AI-554). Risk: [R-AI-513](risks/R-AI-513.md).

- **Untrusted input.** The finished run's job and workflow names (a PR can change its own workflows). Read through the API as data and made plain text.
- **Write token.** The job's own `GITHUB_TOKEN` (`checks: write`, `actions: read`), on the default branch's checkout and script only; runs from forks are skipped. It writes only a `neutral` `slow check: <workflow>` check run on a run's commit, once per commit and workflow, which can't block a merge.
- **Residual.** A same-repo PR author chooses the job names shown on their own PR's check.

## Which PRs skip the screenshot check (AI-406)

`ui-screenshots` (required: assertions about behaviour, never images, AI-464) passes without running, naming why, for a docs-only change or one where no changed file can affect the web app: `canAffectWebApp` in `scripts/review-scope.mjs`, called by `platform/actions/ui-screenshots`. Only paths on an explicit can't-affect list skip; unknown paths, unreadable diffs, renames, deletions, a change to the gate itself and pushes to `main` run. No new permission. Residual: [R-AI-406](risks/R-AI-406.md).

## Managed repos' e2e check (AI-490)

`e2e` (required on every managed repo, not here) runs the PR's Playwright specs on `pull_request` with `contents: read`, no secret and no persisted credentials, like `check`. It skips, passing with the reason, only when the repo lists web-app paths in `.github/e2e-paths` and the PR touches none of them, nor that file, the workflow, a root install input or the suite itself (a Playwright config, a `*.spec.*` or `*.test.*` file, a top-level `e2e/` or `tests/` folder, a non-root config's folder; `scripts/e2e-scope.mjs`); anything unreadable runs. A PR can't skip its own gate by editing the list: a change to the list runs. A PR that removes the last Playwright config fails; the owner merges it with admin bypass if meant. Residual: [R-AI-490](risks/R-AI-490.md).
