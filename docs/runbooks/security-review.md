# Security review — runbook (Andy)

Manual steps for per-PR scans, the security-review agent and the system security review (ADR-0025: Agentic security review, ADR-0030: Security review automation choices). Do step 3 **before** merging PR "M1.10: Security review automation" (`dependency-review` fails until the dependency graph is on); steps 1, 2, 4–6 after it merges.

| Term                      | Meaning                                                                                                                                                                                                            |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `CLAUDE_CODE_OAUTH_TOKEN` | Repository Actions secret: a one-year Claude subscription token from `claude setup-token`. It can only make model requests.                                                                                        |
| `security-accepted`       | PR label: Andy accepts the high/critical findings. Write why in the PR. Removed automatically on the next push.                                                                                                    |
| Skipped / not reviewed    | Skipped by design (draft, Dependabot, docs-only): the check passes. Should have run and didn't (no token, quota, outage): "not reviewed", the check fails until a push re-runs it or you add the label (ADR-0140). |

## 1. Reviewer token secret

Never paste the token into chat, a file, or a commit.

```sh
claude setup-token                                                     # browser approval; prints the token once
gh secret set CLAUDE_CODE_OAUTH_TOKEN --repo albernhagen/andy-intelligence   # paste at the hidden prompt
```

Clear your terminal scrollback afterwards. Rotate yearly (same commands; set a calendar reminder for 2027-10).

## 2. Label

```sh
gh label create security-accepted --repo albernhagen/andy-intelligence \
  --color B60205 --description "Andy accepts the security-review high/critical findings (reason in the PR)"
```

## 3. Repo settings

Steps 2–4 are now declared in `platform/baseline/github/` and applied with `npx -y github:albernhagen/andy-intelligence#v1.17.0 apply albernhagen/andy-intelligence` (`docs/runbooks/onboard-a-repo.md` §1). The tables below say what they set.

| Where (Settings →)                       | Set                                                                                                                                                 |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Advanced Security                        | Dependency graph **on**; Dependabot alerts **on**; Dependabot security updates **on**; secret scanning + push protection **on** (already, ADR-0015) |
| Advanced Security → Code scanning        | Leave **default setup off** (`security-scans.yml` is the advanced setup; both at once conflict)                                                     |
| Actions → General → Workflow permissions | Tick **Allow GitHub Actions to create and approve pull requests** (the system review opens PRs). Default token stays read-only.                     |

## 4. Required checks (ruleset on `main`)

Settings → Rules → Rulesets → New branch ruleset, target `main`, enforcement Active:

- **Require a pull request before merging** (0 approvals is fine; you merge).
- **Require status checks to pass**, add: `check`, `codeql`, `scans`, `security-review`. The full list, with `firestore-suite`, `adversarial-review`, `release-note`, `ui-screenshots`, `sandbox-self-test` and `task-evals`, is `platform/baseline/github/ruleset-main.json`.
- **Require code scanning results**: tool `CodeQL`, alerts **Errors**, security alerts **High or higher**.
- **Block force pushes.**

Checks appear in the picker only after they ran once (on the M1.10 PR).

## 5. Check the per-PR review works (M1.10 "Done when")

```sh
git switch -c test/security-review-demo origin/main
# Planted issue: give the CI plan identity Owner.
perl -pi -e 's|^(\s+)"roles/viewer",|$1"roles/viewer",\n$1"roles/owner",|' infra/bootstrap/main.tf
git commit -am "test: planted over-broad IAM role (do not merge)" && git push -u origin HEAD
gh pr create --title "test: security review demo (do not merge)" --body "Planted roles/owner on tf-plan."
```

1. Wait for **Security review**: a PR comment lists a `high`/`critical` finding on `infra/bootstrap/main.tf`; the `security-review` check fails. (`terraform-misconfig` may fail too; that's fine.)
2. Add the `security-accepted` label: the check re-runs and passes (agent not re-run; comment unchanged).
3. Push any commit: the label is removed and the review runs again (fails again).
4. Close the PR and delete the branch.

## 6. System security review

Runs Mondays 14:00 UTC if anything merged in the last 7 days. **Run it by hand at the end of every milestone** and before closing one:

```sh
gh workflow run system-security-review.yml --repo albernhagen/andy-intelligence
gh run watch --repo albernhagen/andy-intelligence
```

- The run must prove its coverage (AI-493): CI lists the required scope (area files, open risks, entry points, security-relevant files changed since the last merged review), counts the agent's Read calls and fails below 100% / 100% / 100% / 80%. The run summary shows the table.
- Every passing run opens a PR "Security: system review YYYY-MM-DD" with `docs/security/review-coverage.md` and any threat-model edits. The `publish` job opens it with a repo token from the control plane (ADR-0043), so its checks run on their own; review and merge. Needs GitHub connected and the App installed here: `docs/runbooks/github-app.md`.
- To check only the token path (no agent, no quota, no PR): `gh workflow run system-security-review.yml --repo albernhagen/andy-intelligence -f token_check=true` (`docs/runbooks/github-app.md` §5).
- Milestone gate: no `open` high/critical risk in `docs/security/risks/` (`pnpm risks`), unless you set it to `accepted` with a reason. `R-AI-1466` follows the project's merge mode instead (below).
- The review edits only `docs/security/threat-model.md` and the risk files in `docs/security/risks/` (it may add one, never delete one); the area files beside it are updated by the PRs that change those areas.

The run also calls `terraform-plan.yml` for a drift summary (addresses only, no values) with the read-only `tf-plan` identity.

**Model (AI-1046).** The review runs on the model of the project's Weekly reviews group (Project settings → Models, Frontier/Fable by default). The run's `changes` job asks the control plane (`GET /github/system-review-model`) and its log says `model: <id>`; if the control plane can't answer, a warning names why and the run uses Fable. Nothing to set by hand.

**Merge mode (AI-1466, ADR-0735).** The same answer carries the project's merge mode, and the run writes `docs/security/risks/R-AI-1466.md` from it: `accepted` on Low risk and Merge when green, `open` on Manual, where a session holding your GitHub sign-in could still merge directly. To change it, change the merge mode; an edit to the file lasts until the next run. If the control plane can't answer, the file stays as it was.

**Managed repos (AI-491).** Each gets the same review from its baseline file `.github/workflows/system-security-review.yml`, which calls this repo's reusable `system-security-review-run.yml@main` (ADR-0197): same schedule, coverage floors and caps, no drift summary (its PR says so). It needs the repo's `CLAUDE_CODE_OAUTH_TOKEN` (onboarding `token` step) and the repo registered to an enabled project, else the control plane refuses the PR token. Run it by hand from the repo's Actions tab (System security review → Run workflow), for example at a milestone end. Risks it finds go in the repo's `docs/security/threat-model.md` table, or in `docs/security/risks/` if the repo has that folder.

**Baseline deviations (AI-587).** Every run also reads the repo's baseline deviations with their reasons (`platform/baseline/deviations.mjs` over `.andy/baseline.json` `overrides`, the mirror of Project settings → Baseline configuration). Security-relevant ones (every ruleset rule; security, review, scan, dependency and agent workflows; `.claude/`; `CODEOWNERS`) must be named in its findings.

**Checked against the control plane (AI-627).** The mirror can be edited by anyone who can commit, so the run should compare it with the control plane's own config: `GET /github/baseline-deviations` answers the repo's deviations to the review's `changes` job (Actions OIDC, audience = service URL plus that path; the same caller rule as the review's repo token). `deviations.mjs --control-plane <answer>` lists the control plane's deviations and names every mirror mismatch as a finding. Until the workflow passes the answer, each run's deviations list says "Not compared with the control plane" and the agent names that as a finding.

One-time step for Andy: `.github/` is a kept path, so add the fetch to `.github/workflows/system-security-review-run.yml` by hand:

1. In the `changes` job, add the output `baseline_deviations: ${{ steps.deviations.outputs.answer }}`, and after the `sha` step add:

   ```yaml
   # AI-627: the control plane's own baseline deviations, so the review can check the repo's
   # mirror. Own audience: this token can't get a repo token at /github/token. No agent here.
   - id: deviations
     env:
       AUDIENCE: https://ai.andybernhagen.com/github/baseline-deviations
     run: |
       oidc=$(curl -sS --fail-with-body -H "Authorization: bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN" \
         "$ACTIONS_ID_TOKEN_REQUEST_URL&audience=$AUDIENCE" | jq -r .value) || oidc=""
       echo "::add-mask::$oidc"
       body=$(curl -sS --max-time 30 -H "Authorization: Bearer $oidc" "$AUDIENCE" | jq -c . 2>/dev/null) \
         || body='{"error":"the control plane could not be reached"}'
       [ -n "$body" ] || body='{"error":"empty answer"}'
       echo "answer=$body" >> "$GITHUB_OUTPUT"
   ```

2. In the `review` job's "Prepare review inputs" step, add `CP_DEVIATIONS: ${{ needs.changes.outputs.baseline_deviations }}` to its `env`, and replace the `deviations.mjs` call with:

   ```bash
   printf '%s' "$CP_DEVIATIONS" > "$RUNNER_TEMP/cp-deviations.json"
   node "$PLATFORM/platform/baseline/deviations.mjs" . "$PROFILE" --control-plane "$RUNNER_TEMP/cp-deviations.json" \
     > .security-review/baseline-deviations.txt \
     || echo "The baseline deviations couldn't be read (deviations.mjs failed): name that as a finding." > .security-review/baseline-deviations.txt
   head -n 3 .security-review/baseline-deviations.txt # the comparison's verdict, in the run log
   ```

3. Run the review by hand once (Actions → System security review → Run workflow) and check that the "Prepare review inputs" log line says the mirror matches the control plane's config or lists mismatches, not "couldn't be read". Then set [R-AI-627](../security/risks/R-AI-627.md) to `mitigated`.

## Troubleshooting

| Symptom                                                                | Fix                                                                                                                                                                                                                                                   |
| ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Comment says "not reviewed: … CLAUDE_CODE_OAUTH_TOKEN is not set"      | Step 1                                                                                                                                                                                                                                                |
| "the agent run failed"                                                 | Open the run log: quota exhausted or token expired → wait or redo step 1, then push to re-run. The check fails meanwhile (ADR-0140).                                                                                                                  |
| "the agent used … turns, at or past its limit"                         | The review reached `--max-turns` without a finished answer (one that did finish past the limit counts as a normal review, AI-1447). Split the PR, or raise the limit in the review's workflow (both `--max-turns` and the Finish step's `max-turns`). |
| Docs-only PR: "skipped"                                                | Expected: the agent is skipped to save quota (ADR-0030). Agent rule files (`AGENTS.md`, `CLAUDE.md`, `docs/BUILD-PROMPT.md`, `platform/procedures/`) are always reviewed.                                                                             |
| "Shallow review: … read, floor …"                                      | The agent stopped early (turn cap, quota, or it skipped files). The summary lists files not read. Re-run by hand; if it keeps hitting the 400-turn cap, raise `--max-turns` in `system-security-review-run.yml`.                                      |
| Reviewer uses too much quota                                           | Each comment shows turns, tokens and an API-equivalent estimate. Lower `--max-turns` in `security-review.yml`, or move the reviewer to an API key with a spend cap.                                                                                   |
| Dependabot PR: "skipped"                                               | Expected: Dependabot runs get no repo secrets. Dependency review and CodeQL still gate it.                                                                                                                                                            |
| "the App updated this PR and …"                                        | The App's base-branch merge changed the PR's diff or the earlier verdict didn't pass, so nothing carried forward (ADR-0140). Push a commit to re-run.                                                                                                 |
| Dependabot Terraform PR: `Terraform plan` fails on missing `TF_VAR_*`  | Expected (no Dependabot secrets). Plan locally before merging.                                                                                                                                                                                        |
| System review fails "changed files other than the threat model"        | The agent overstepped; nothing was pushed. Re-run; if it repeats, tighten `platform/procedures/threat-model.md`.                                                                                                                                      |
| System review can't open the PR ("Control plane refused a repo token") | Here: step 3, Actions setting. A managed repo: register it to an enabled project and install the App on it (ADR-0197)                                                                                                                                 |
