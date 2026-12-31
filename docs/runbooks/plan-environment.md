# Runbook: the `plan` environment for CI's Terraform plan

AI-1280 (ADR-0622). CI's `terraform plan` signs in as the read-only `tf-plan` identity and reads the `TF_VAR_*` secrets. This moves both behind the secrets check, so a PR that edits a workflow can't reach them. A PR that changes `infra/` also waits for your approval in a second environment, `plan-approval` (AI-1451, ADR-0720). This repo only: in a managed repo the App creates both environments (AI-1483, ADR-0734) and you run nothing. About 10 minutes, after the AI-1280 PR merges and deploys.

**Already set up before AI-1451?** After its PR merges and deploys, run `pnpm plan-env --no-apply`. It adds `plan-approval` and changes nothing else that is already right. Until then, PRs that change `infra/` get no plan.

**Run `pnpm plan-env` on your Mac** (signed in to `gh` as the repository's owner, `terraform` on PATH). It does steps 0 to 3, 5 and 6 below, only what is missing, so it's safe to run again. The values come from `infra/control-plane/terraform.tfvars` (or the same names exported as `TF_VAR_*`). It deletes the repo copies only once `main`'s `terraform-plan.yml` names `plan`. Then it runs `terraform apply` in `infra/bootstrap`, which shows the plan and asks first. A repo-level `ANTHROPIC_API_KEY` moves into `agent` when you export `$ANTHROPIC_API_KEY`; otherwise it says so and keeps it. `--no-apply` skips the apply. It reads `plan-approval` back and stops with an error if GitHub stored anything else than you as the only reviewer and no secrets. After it finishes, do step 4 as the check.

By hand:

| #   | Where                                             | Do                                                                                                                                                                                                                                                                                  |
| --- | ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0   | Repo → Settings → Environments                    | **New environment** `plan-approval` (or open it if a PR's run created it). **Required reviewers**: only you. Leave **Prevent self-review** off (you open PRs yourself). No wait timer, no branch limit, no secrets.                                                                 |
| 1   | Repo → Settings → Environments                    | **New environment** `plan` (or open it if a plan run created it). Deployment branches: **No restriction** (PRs plan). No reviewers, no wait timer.                                                                                                                                  |
| 2   | `plan` → Environment secrets                      | Add `TF_VAR_ALLOWED_EMAILS` and `TF_VAR_ALERT_EMAIL`, plus `TF_VAR_EMAIL_ENABLED`, `TF_VAR_EMAIL_FROM` and `TF_VAR_EMAIL_TO` if you set them, with the same values as the repo secrets (`m0-setup.md` step 3, `billing.md`).                                                        |
| 3   | `plan` → Deployment protection rules              | Tick `andy-intelligence-control` → **Save protection rules** (as `github-app.md` §14 step 6).                                                                                                                                                                                       |
| 4   | Actions → Terraform plan → **Run workflow**       | Check: the `plan` job shows environment `plan`, its run page shows "Andy Intelligence secrets check", and the plan passes.                                                                                                                                                          |
| 5   | Your Mac, `infra/bootstrap`                       | `terraform plan` shows the pool provider's `attribute.plan_env` mapping changed (and, the first time, `tf_plan_wif` replaced); then `terraform apply`. Re-run step 4: it still passes. A `getAccessToken` denial means the mapping doesn't match GitHub's subject format (AI-1314). |
| 6   | Repo → Settings → Secrets and variables → Actions | Delete the repo secrets `TF_VAR_*`. If `ANTHROPIC_API_KEY` or `AGENT_EVALS_ANTHROPIC_API_KEY` is a repo secret, delete it; to keep pay-per-use, add `ANTHROPIC_API_KEY` to the `agent` environment instead (`agent-environment.md` step 3).                                         |

Check: the repo's Actions secrets list holds no `TF_VAR_*`, and the next PR that changes `infra/control-plane/` still plans.

## Approve an infra PR's plan

1. Read the PR's Terraform changes first. Approving lets that commit's providers, modules and data sources run as the plan identity, which can read the Terraform state and its secret values. Look for new providers, module sources and `external` data sources.
2. On the PR, open the **Terraform plan** run → **Review deployments** → tick `plan-approval` → **Approve and deploy**.
3. The secrets check then opens `plan`, and the plan's summary shows on the run.

Each new commit starts a new run and needs a new approval. You can merge without a plan: the PR reaches your merge card either way, and the apply plans again after the merge. If `plan` is refused although you approved, its run page says why; if a read failed, re-run the workflow and approve again. Runs from `main` ask for nothing.

**A PR that changes a workflow and `infra/control-plane/` together** gets no CI plan: the secrets check refuses it the environment, and the job fails naming the reason. Plan it locally.

**Undo the approval step:** builds must not be able to edit `infra/` (ADR-0720). Then revert AI-1451's PR and delete the `plan-approval` environment.

**Undo everything:** `git checkout <previous commit> -- infra/bootstrap` and apply, then put the secrets back as repo secrets.
