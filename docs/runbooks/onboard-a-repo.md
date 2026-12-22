# Onboard a repo to the project baseline — runbook (Andy)

The **project baseline** is the set of guardrails every repo Andy manages gets: CI and security checks, review agents, local hooks, repo files, and GitHub settings (ADR-0031: Project baseline, ADR-0038: Baseline carried by composite actions; inventory in ARCHITECTURE §8.1). One CLI applies and checks it: `platform/baseline/baseline.mjs`. Run it anywhere with `npx -y github:albernhagen/andy-intelligence#v1.6.0 <command>` (no checkout: it reads the baseline files at the ref through the GitHub API, AI-409); it uses your `gh` login (admin on your repos). Never run it in CI. `<owner/repo>` defaults to the current folder's `origin`; `--ref` defaults to the tag the CLI is pinned to (so code and files come from the same tag).

| Term                  | Meaning                                                                                                                                                                                                                        |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Ref                   | A tag (`v1.1.0`), branch (`origin/main`) or SHA of andy-intelligence. It must be pushed: managed repos pin its commit SHA. The file list is that ref's `manifest.json`, so an older tag writes only the files it had (AI-408). |
| Managed file          | Kept identical to the baseline (workflows, hooks, Dependabot, PR template, Prettier config). Edits show up as drift.                                                                                                           |
| Seed file             | Written once if missing (`AGENTS.md`, `.github/CODEOWNERS`, `docs/security/threat-model.md`, `design.md`); the repo owns it after that.                                                                                        |
| Starter               | A minimal TypeScript project (`package.json`, `tsconfig.json` + `tsconfig.build.json`, strict `eslint.config.js`, `knip.jsonc`, `src/`), written only into a repo with no `package.json`.                                      |
| `.andy/baseline.json` | Which andy-intelligence commit the repo's files came from.                                                                                                                                                                     |
| Drift                 | A live setting or managed file that differs from the baseline.                                                                                                                                                                 |

| Command                                                                                 | Does                                                                                                                                                                                                                                                                                                                                                                                                            |
| --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npx -y github:albernhagen/andy-intelligence#v1.6.0 onboard [owner/repo] [--ref <ref>]` | End to end (§3, AI-410): reviewer token, `files`, the PR's checks and one merge prompt (existing repo), `apply`, `check`. Run again to resume                                                                                                                                                                                                                                                                   |
| `… files <owner/repo> [--ref <ref>]`                                                    | Clones the repo, writes the files, runs `pnpm install` (lockfile + hooks). Empty repo: pushes to `main`. Otherwise: opens a PR from `baseline/<sha>`                                                                                                                                                                                                                                                            |
| `… apply <owner/repo> [--dry-run]`                                                      | Sets repo, security, Actions, labels and `protect-main` ruleset (without `github/source-only.json` checks); `--dry-run` only prints the diff. It can't read the project's baseline config: when the repo's `.andy/baseline.json` records deviations, it skips the rulesets (and `check` skips them and the files, exiting 3: not compared) and says to use Apply settings on Settings → Platform files (AI-603) |
| `… check <owner/repo> [--only repo,security,actions,labels,ruleset,tags,files]`         | Prints drift; exit 1 on drift, 2 on error, 3 when it skipped sections (AI-603)                                                                                                                                                                                                                                                                                                                                  |
| `… token <owner/repo>`                                                                  | Sets what's missing of the `CLAUDE_CODE_OAUTH_TOKEN` repo secret and the `agent` environment (main only, own secret); §3 step 1                                                                                                                                                                                                                                                                                 |
| `… finish <owner/repo> --ref <sha> --branch baseline/<sha7>`                            | Adds the workflows and agent settings a registration PR opened before AI-563 left out to that PR's branch; missing ones only (AI-113). Newer PRs hold them                                                                                                                                                                                                                                                      |

Before you start: `gh auth status` shows you logged in; Node 22+; `pnpm` (or `npx` falls back to pnpm 10.28.0). The baseline commit uses your git identity where you run it: if your global `user.email` is private, run from a folder whose git config sets your noreply address (GitHub rejects the push otherwise).

## 1. Bring andy-intelligence itself to the baseline (once, after the M1.16 PR merges)

This section and §1a, §6 change andy-intelligence's own settings right after a PR merges, so they run the CLI at that merge commit (the just-merged config), pinned by SHA, never `#main`: `SHA=$(gh api repos/albernhagen/andy-intelligence/commits/main --jq .sha)`, check it is the merge you reviewed, then use `#$SHA`.

```sh
npx -y github:albernhagen/andy-intelligence#$SHA apply albernhagen/andy-intelligence --dry-run
```

Expected drift on 2026-11-02 (everything else `ok`):

| Setting                                              | Now             | Baseline                                            |
| ---------------------------------------------------- | --------------- | --------------------------------------------------- |
| `security.private_vulnerability_reporting`           | `false`         | `true`                                              |
| `actions.permissions.sha_pinning_required`           | `false`         | `true` (every workflow here pins full SHAs)         |
| `actions.workflow.default_workflow_permissions`      | `write`         | `read` (every workflow sets its own `permissions:`) |
| `labels[0]` (`security-accepted`) color, description | `7E8B33`, empty | `B60205`, the description in `github/labels.json`   |

```sh
npx -y github:albernhagen/andy-intelligence#$SHA apply albernhagen/andy-intelligence
npx -y github:albernhagen/andy-intelligence#$SHA check albernhagen/andy-intelligence    # all ok; files: skipped (source repo)
```

Release tags are automatic. Every command runs the CLI pinned to a tag (`BASELINE_CLI` in `platform/baseline/files.mjs` and `packages/domain/src/onboarding.ts`, R-AI-409). For a new tag, bump both in a PR and merge it: the control plane App creates the tag at the merge commit within seconds (AI-416, ADR-0168). A change to what the CLI ships (`platform/baseline/**` less tests, and the two `scripts/` files in `package.json` `files`) must bump both in the same PR, and every live doc showing the command must name the new tag: `scripts/cli-pin.test.mjs` fails the PR otherwise (AI-973). Without it, the old tag keeps applying old rulesets: v1.3.0 put back the retired per-tool required checks and still said `ruleset: ok`. `apply` now refuses when the repo's `.andy/baseline.json` records a commit newer than the CLI's tag; run the newest tag. The `apply` above sets `protect-release-tags` (`tags`: only admins move or delete tags) and `create-release-tags` (`tag-create`: admins and, here only, the App create them); check both say `ok`. The App is named by its numeric id, `release_tag_app_id` in `platform/baseline/github/source-only.json` (the App is private, so the CLI can't look it up by slug: AI-463); if the App is ever re-created, put the new App ID there. If the tag doesn't appear, Cloud Logging `jsonPayload.message="webhook release tag failed"` says why. An `ERROR` "webhook release tag" with `result: "off-main"` means the tag already existed on a commit `main` lacks: delete it (admin), then redeliver that merge's `pull_request` delivery (GitHub App settings → Advanced → Recent Deliveries) (R-AI-416). Then check the pinned CLI runs:

```sh
npx -y github:albernhagen/andy-intelligence#v1.6.0 check albernhagen/andy-intelligence --only files   # files: skipped (source repo)
```

### 1a. After a PR changes `github/ruleset-main.json` merges

Since AI-577 you don't have to remember this: the merge puts a Needs-you ticket "Apply andy-intelligence's changed ruleset" on project AI with these commands at the merge commit and a link to the rulesets page; move it to Done once applied. The App never applies the source's own rules (ADR-0173; Andy kept that, 2026-12-06). Managed repos need nothing: see below.

Apply only the ruleset to andy-intelligence, then check it took effect (e.g. AI-352 adds `sandbox-self-test`, `agent-evals`):

```sh
npx -y github:albernhagen/andy-intelligence#$SHA apply albernhagen/andy-intelligence --dry-run   # drift only in ruleset required checks; anything else: stop, ask
npx -y github:albernhagen/andy-intelligence#$SHA apply albernhagen/andy-intelligence
npx -y github:albernhagen/andy-intelligence#$SHA check albernhagen/andy-intelligence --only ruleset   # exit 0
```

Then open any PR: the new checks show as **Required** in its checks list.

**Require `task-evals` on `main` (AI-887, this repo only, by hand).** The control plane posts `task-evals` on each ready platform PR (a failed score fails it; a PR with no harness change passes it), and the merge queue merges only PRs whose required checks pass, so requiring it stops a harness change that scores worse. The baseline CLI doesn't know this check (managed projects have no harness), so you add it to the live ruleset yourself, after the Checks grant ([`github-app.md`](github-app.md) §13) and one PR that shows `task-evals`. Pin its source to the control plane App (id `5603505`, `release_tag_app_id` in `platform/baseline/github/source-only.json`), so a workflow job named `task-evals` can't satisfy it:

```sh
gh api repos/albernhagen/andy-intelligence/rulesets/26001673 > "$TMPDIR/ruleset.json"
jq '{name, target, enforcement, bypass_actors, conditions, rules: (.rules | map(if .type == "required_status_checks" then .parameters.required_status_checks += [{context: "task-evals", integration_id: 5603505}] else . end))}' "$TMPDIR/ruleset.json" > "$TMPDIR/new.json"
gh api -X PUT repos/albernhagen/andy-intelligence/rulesets/26001673 --input "$TMPDIR/new.json"
gh api repos/albernhagen/andy-intelligence/rulesets/26001673 --jq '.rules[] | select(.type=="required_status_checks") | .parameters.required_status_checks[] | select(.context=="task-evals")'   # context and integration_id 5603505
```

Check: open a PR that lowers a case's pass rate (or read a failed `task-evals` on any harness PR): it shows **Required**, and the merge queue leaves it unmerged. The CLI's `apply` rewrites the required checks to its own list, which removes this entry, and its `check --only ruleset` then reports drift on that list. After any later `apply` of the ruleset, run the commands above again.

**When a PR renames required checks** (e.g. AI-555: `actionlint` and `terraform` into `check`; `codeql (…)` into `codeql`; `trufflehog`, `dependency-review`, `terraform-misconfig` and the image scan into `scans`; `agent-evals-plumbing` into `sandbox-self-test`): that PR itself never reports the old names, so merge it with your admin bypass, then apply the ruleset above right away. Until you apply it, every other PR waits on old names that no longer report. The `$SHA` is the merge commit.

A managed repo gets the new jobs with its next baseline update PR (`baseline/update-<sha7>`). Since AI-694 that PR no longer has the same problem: when it opens with renamed checks, the App writes the new ruleset right away (other PRs then wait for this one), so approve it (the App wrote it, so code-owner review applies, §1b) and merge it without your bypass. Since AI-577 the control plane then applies the baseline GitHub settings from `main`, ruleset included, to that repo on its own, requiring only the checks the merged `.andy/baseline.json` version (on `main`) also requires. If it can't (e.g. a 403 before the Administration grant, runbook `github-app.md` §8), the project's Needs-you ticket "Platform GitHub settings not applied" names the repo and the reason; fix the cause, then press Apply settings on Settings → Platform files (AI-694), which closes the ticket once it applies.

### 1b. Code-owner review on kept paths (AI-217, once per repo; not enforced: AI-380)

`protect-main` gets `require_code_owner_review: true` (with `required_approving_review_count: 0`) and one bypass actor, the repository-admin role (you), on pull requests only. The GitHub App is not a bypass actor. `.github/CODEOWNERS` lists only the kept paths (ADR-0124).

**GitHub does not enforce it on a repo where you are the only code owner and author every PR (AI-380).** PR #409 changed `platform/actions/**`, showed no review requirement (`reviewDecision` empty, merge state `CLEAN`) and merged with no approval; the rule-suites API logged `pass`, not a bypass. Your sessions open PRs as `albernhagen`. GitHub's docs don't say how they treat an owner-authored PR or code-owner review at 0 approvals. Requiring 1 approval would require it on every PR, so the App could merge none.

**What enforces kept paths:** `mergeVerdict` in the gate and MCP `merge_pr` refuse any PR touching `KEPT_PATHS` (`packages/domain/src/merge-paths.ts`). Those are the App's only merges into the default branch (story PRs merged into an epic branch are judged again as the epic PR). Dependabot auto-merge turns on GitHub auto-merge with the job token for npm updates only (`scripts/dependabot-merge.mjs`), which never touch a kept path. Never merge one with another token (R23).

| PR                         | Who can merge it                                                                                    |
| -------------------------- | --------------------------------------------------------------------------------------------------- |
| Touches no CODEOWNERS path | The App (gate, `merge_pr`) once checks pass; no approval needed                                     |
| Touches a kept path        | You, by hand. The gate and `merge_pr` refuse it; GitHub asks for no review when you authored the PR |

```sh
npx -y github:albernhagen/andy-intelligence#v1.6.0 apply albernhagen/andy-intelligence --dry-run
```

Expected: every section `ok` but the ruleset, then:

```text
ruleset: drift
  bypass_actors: want [{"actor_id":5,"actor_type":"RepositoryRole","bypass_mode":"pull_request"}], have []
  rules[3].parameters.require_code_owner_review: want true, have false
dry run: nothing changed
```

Anything else in the diff: stop, ask. Then:

```sh
npx -y github:albernhagen/andy-intelligence#v1.6.0 apply albernhagen/andy-intelligence
npx -y github:albernhagen/andy-intelligence#v1.6.0 check albernhagen/andy-intelligence --only ruleset   # ruleset: ok, exit 0
gh api repos/albernhagen/andy-intelligence/rulesets/26001673 --jq '{bypass_actors, codeowners: (.rules[] | select(.type=="pull_request") | .parameters.require_code_owner_review), strict: (.rules[] | select(.type=="required_status_checks") | .parameters.strict_required_status_checks_policy)}'
```

The last line shows `bypass_actors` with only `{"actor_id":5,"actor_type":"RepositoryRole","bypass_mode":"pull_request"}` (no `Integration`), `"codeowners": true`, `"strict": false` (ADR-0144). Then check what enforces kept paths, once a PR's checks are green:

- **The real control:** MCP `merge_pr` on a PR touching a kept path refuses it with reason `kept_path` (`merge-verdict.ts`), and the gate leaves it open.
- **GitHub, on a PR you authored:** `gh pr view <n> --json reviewDecision,mergeStateStatus` shows an empty `reviewDecision` (expected: not enforced, AI-380).
- **Cause check, no test PR needed:** on the next PR a non-owner opens on a kept path (a Dependabot GitHub Actions bump touches `.github/**`), run `gh pr view <n> --json author,reviewDecision,mergeStateStatus`. `REVIEW_REQUIRED`: GitHub enforces for non-owner authors, and the gap is only owner-authored PRs. Empty: code-owner review at 0 approvals does nothing. Add the answer to the AI-380 line under Pending decisions in `docs/build-log.md`.
- A PR touching no kept path shows no review requirement and merges by `merge_pr` as before.

## 2. Registering a repo on a project (AI-113)

Adding a repo to a project (UI or MCP `create_project`) makes the App open `baseline/<sha7>` with every file the repo is missing, workflows and `.claude/settings.json` included (AI-563, ADR-0213). Its description is the report (ADR-0142). It never merges on its own (kept paths):

1. Review **Differs: left unchanged**: those files stay as they are unless you change them.
2. Only if the report has **Left out: the App may not write workflows yet**: accept the App's `workflows` permission on the installation page it links, then open the update PR in project settings → Baseline (it adds them).
3. Run **GitHub settings** `apply --dry-run`, then `apply` after the PR merges (the ruleset's checks must exist on `main`).
4. Merge the PR. The project's setup checklist shows "Baseline merged" once every managed file is on `main`.

An empty repo, or a PR the App couldn't open, shows in Needs-you as a ticket `Baseline … <repo>` with the error and the `onboard` command: run it (§3), then move that ticket to Done.

## 3. Onboard a repo (new or existing)

```sh
gh repo create albernhagen/<name> --public    # a new repo only
npx -y github:albernhagen/andy-intelligence#v1.6.0 onboard albernhagen/<name>
```

It uses the CLI's own baseline tag, tells new from existing by itself, and needs nothing by hand but one merge answer (AI-410):

1. **Claude token** (`token`), first, so the baseline PR's review checks have it (without it they report "not reviewed" and fail, ADR-0140). It sets what's missing of: the repo secret `CLAUDE_CODE_OAUTH_TOKEN` (review agents), and the `agent` environment, deployment branches `main` only, with its own `CLAUDE_CODE_OAUTH_TOKEN` (agent runs; `agent-environment.md`). It never takes off another branch rule; it names it. The token comes from, in order: `$CLAUDE_CODE_OAUTH_TOKEN`; your macOS Keychain (item `andy-baseline`); else it runs `claude setup-token` once and asks you to paste the token into a hidden prompt, then offers to keep it in the Keychain so the next repo needs nothing. The token goes to `gh secret set` on stdin; never paste it into chat or a file. A private repo on GitHub Free has no environments: it says so, and agent runs read the repo secret.
2. **Files.** Empty repo: pushes the baseline and starter to `main`. Existing repo: opens a PR from `baseline/<sha7>` and **prints its URL**. In an existing `package.json` it adds what CI needs where it can tell: `packageManager`, `.nvmrc`, `lint`/`typecheck`/`test` scripts when `eslint`/`typescript`/`vitest` are dev dependencies, `lefthook` and its `prepare` script, `@vitest/coverage-v8`. What it can't (e.g. a `build` script) is listed in the PR description and printed. A repo with no `package.json` gets the starter, whose `pnpm lint` runs `prettier --check .`: before the PR opens, code the repo already had and Prettier rejects is kept out (AI-424). A subdirectory (a Go `backend/`) goes into `.prettierignore` as `/backend`; a root fixture or generated file (`golden`, `testdata`, `swagger`…) is ignored by path, never formatted; any other root file (`README.md`) is formatted in the PR. Then it runs `pnpm lint`; the PR description lists every ignored or formatted path, and says so if lint still fails.
3. **Existing repo: the PR.** Waits for its checks. Failing: prints which, and stops; fix them on the PR, then run `onboard` again (it finds the open PR and resumes there). Passing (and green for a minute with no new run): shows the head commit and its author, and asks `Merge <url> at that commit now (squash)? [y/N]`; no checks at all: not offered; `n`, or no terminal, waits for you to merge on GitHub (Ctrl-C stops; run again to resume).
4. **`apply`** the GitHub settings (after the merge, since the ruleset's required checks must exist on `main`), then **`check`**. It prints `<repo> is onboarded` when check exits 0, else only what's left.

Then, for every repo:

1. To manage it from the control plane: Settings → GitHub → **Install on repos** → add it, then create its project with the repo in the UI (`docs/runbooks/github-app.md` §4).

Use a **public** repo: on a free GitHub plan, rulesets and code scanning only work on public repos. An existing repo needs `pnpm lint/typecheck/test/build` scripts, `.nvmrc`, and `lefthook` as a dev dependency with `"prepare": "lefthook install"`; `onboard` adds what it can (step 2).

`ci.yml` runs lint, typecheck, test (the whole suite with coverage, AI-407) and build as parallel `check-*` jobs; only the final `check` gate is required, so the ruleset is the same with an older baseline (AI-402). The `test` script must be vitest and accept `--coverage`; the repo needs `@vitest/coverage-v8` (same version as vitest) and floors in its vitest config (`coverage.thresholds`, reporters `json-summary` and `json`; the starter's `vitest.config.ts` is a template), or `check-test` fails naming what is missing.

## 4. Update a repo to a newer baseline

Dependabot bumps the action pins monthly. `check` then reports `pins …, but .andy/baseline.json says …`: run `files` at the new tag to update every managed file and the record in one PR.

```sh
npx -y github:albernhagen/andy-intelligence#v1.6.0 files albernhagen/<name> --ref v1.6.0
```

### 4a. A project that deploys (`deployKind` `cloud-run`, AI-206: M6.17)

`files`, `onboard` and `finish` take `--deploy-kind none|cloud-run`; without it they use what the repo's `.andy/baseline.json` records, else `none`. `cloud-run` adds `deploy.yml` and `release.yml`; `check` reads the kind from the record. `files` and `onboard` also take `--environments prod-only|dev-and-prod` (default `prod-only`): `cloud-run` seeds the template Terraform root for it in `infra/`, plus `.terraform-version` (AI-109: M6.22; seed files, never overwritten). The App's baseline PR does the same from the project's settings. After setting the project to `cloud-run` (Settings or MCP `set_setting` `deployKind`), once per repo:

```sh
npx -y github:albernhagen/andy-intelligence#v1.6.0 files albernhagen/<name> --deploy-kind cloud-run --environments prod-only
```

Then apply `infra/` and set its repo variables (`project-env.md`): until they are, every push to `main` fails `deploy.yml` at its first step, naming what is missing. Back to `none` leaves both workflows in the repo: delete them by hand. `check` renders from the recorded kind, so it can't see a setting changed since; the App's baseline PR report flags that mismatch on `.andy/baseline.json` with the command to run.

## 5. M1.16: Project baseline v1 demo ("Done when")

Run it before merging, with the PR branch as both the CLI (`#<branch>`) and the files (`--ref <branch>`). The scratch repo gets no Claude token, so both review agents report "not reviewed" under the same check names and use no quota. Since ADR-0140 those two checks fail; add `security-accepted` and `review-accepted` to the test PR.

```sh
gh repo create albernhagen/baseline-scratch --public --description "M1.16 demo; delete after"
npx -y github:albernhagen/andy-intelligence#<branch> onboard albernhagen/baseline-scratch --ref <branch>
```

Expect `pushed Project baseline … to main (empty repo)` and every section `ok`. Then a test PR:

```sh
gh repo clone albernhagen/baseline-scratch /tmp/baseline-scratch && cd /tmp/baseline-scratch
git switch -c test/demo && sed -i '' 's/Hello/Hi/' src/index.ts src/index.test.ts
git commit -am "test: demo change" && git push -u origin HEAD
gh pr create --fill && gh pr checks --watch
```

1. **Same checks as andy-intelligence:** `check`, `codeql`, `scans`, `security-review`, `adversarial-review`, `release-note`, `e2e` all pass (the Terraform pieces with a "no infra/" note; reviews "not reviewed", passing on the two labels).
2. **No drift:** `npx -y github:albernhagen/andy-intelligence#v1.6.0 check albernhagen/baseline-scratch` → every line `ok`, exit 0.
3. **Hand change shows as drift:** Settings → Actions → General → Workflow permissions → **Read and write** → Save. `check` again → `actions: drift`, `workflow.default_workflow_permissions: want "read", have "write"`, exit 1. `apply` puts it back.
4. Clean up: `gh auth refresh -s delete_repo` (once), then `gh repo delete albernhagen/baseline-scratch --yes`.

## 6. Dependabot auto-merge and CODEOWNERS (ADR-0042)

Once, after the PR that adds them merges:

```sh
npx -y github:albernhagen/andy-intelligence#$SHA apply albernhagen/andy-intelligence --dry-run   # expect: repo.allow_auto_merge false → true
npx -y github:albernhagen/andy-intelligence#$SHA apply albernhagen/andy-intelligence
```

Check on the next Dependabot PR:

| Dependabot PR                                             | Expected                                                                                                                                                                    |
| --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| npm patch, or minor of a 1.0+ package                     | `dependabot-auto-merge` job enables auto-merge; GitHub squash-merges after the required checks pass; `Deploy control plane` starts no deploy job for that merge (bot actor) |
| Major, 0.x minor, GitHub Actions, or a Terraform provider | Job logs "… merged by hand"; the PR waits for you                                                                                                                           |
| Any                                                       | No review request: CODEOWNERS lists only the kept paths (§1b). A GitHub Actions bump touches `.github/**`: run the §1b cause check on it                                    |

Your next merge deploys the update. If `Deploy control plane` did deploy the bot's merge, note it in the build log: the `deploy.yml` guard failed.

Managed repos get both with the next baseline tag (§4: Update a repo to a newer baseline).

## Troubleshooting

| Symptom                                                                          | Fix                                                                                                                                       |
| -------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `<ref> isn't a commit on GitHub`                                                 | Push the ref first; managed repos can only pin commits that exist on GitHub.                                                              |
| `push` rejected: would publish a private email                                   | Run from a folder whose git config sets your noreply `user.email` (the baseline commit uses the identity where you run it).               |
| `security: unreadable` / `HTTP 403`                                              | Your `gh` login isn't an admin of that repo.                                                                                              |
| `apply` fails on `private-vulnerability-reporting` or `automated-security-fixes` | Run it again: GitHub enables these after vulnerability alerts, which `apply` turns on first.                                              |
| A check never reports on the new repo's PR                                       | Its job name doesn't match the ruleset; `pnpm test` in andy-intelligence checks this, so the repo's caller file was edited (see `check`). |
| Scratch PR `check` fails on `pnpm install --frozen-lockfile`                     | `pnpm-lock.yaml` wasn't committed: `files` runs `pnpm install` before committing; re-run it.                                              |
| `check` fails: `context budget: can't read base`                                 | Private repo whose CI can't fetch its base branch: set `CONTEXT_BUDGET_BASE: none` in the `check` job's `env` (budgets only; AI-143).     |
