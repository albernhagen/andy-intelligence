---
title: Terraform applies from GitHub after merge; destroys and access changes wait for Andy
status: proposed (AI-1360; accepted when Andy merges its PR)
date: 2026-12-29
amends: 0011 (Andy applies every root), 0029 (no CI identity on the billing account)
---

# 0658 — Terraform applies from GitHub after merge; destroys and access changes wait for Andy

AI-1360. CI plans `infra/control-plane` on PRs (ADR-0622), but Andy applies every root from his Mac after merge. On Autopilot that hand step is the only thing between a merged infra change and production, and it often waits hours. MEDI moved its applies into GitHub Actions on 2026-12-29 (its ADR-0124, approving each apply). Andy asked for the same here and chose (Dec 29) that a plan applies by itself unless it destroys, replaces or changes access.

## Decision

- **`terraform-apply.yml` runs on a push to `main` that changes `infra/control-plane`, `infra/billing` or `infra/modules`, and on dispatch.** Its `terraform-check` job plans each root against what is live and prints counts and resource addresses only (public repo). When nothing changes, it ends there.
- **Two lanes.** A root whose plan only creates or updates in place goes to `terraform-apply`, in environment `apply`, with no approval. A root whose plan destroys, replaces, forgets or imports a resource, or changes access, goes to `terraform-apply-approval`, in environment `apply-approval`, which waits for Andy. Access means an IAM grant, service account, custom role, key, identity federation, organization policy, sign-in settings (Identity Platform) or Firestore rules, a change to the identity a resource runs as (any `service_account*` field), or a runtime settings change to who may sign in, an invoker or runtime identity, or the secrets it reads. Otherwise a new version of a `runtime_settings` secret, made before the old one goes, counts as an update: it is how a settings change looks. The logic is the composite action `platform/actions/terraform-apply`, so managed projects can call it.
- **Each apply plans again** and applies only if the plan's digest (its summary, full addresses and reasons, never printed) equals the checked one; the safe lane also refuses a plan that now needs approval. Plan files never leave the runner (they hold values; artifacts of a public repo are public).
- **Two identities, no keys,** created in `infra/bootstrap`. `tf-check` has `tf-plan`'s read roles plus Billing Account Viewer. `tf-apply` owns the project and has Costs Manager on the billing account. The pool maps `attribute.apply_check` and `attribute.applies` to `yes` only when the token's `workflow_ref` is this workflow on `refs/heads/main` and its subject names the environment (either subject format, AI-1314). Both environments are open to `main` only.
- **Settings live in GitHub** as the environment secrets `TFVARS_CONTROL_PLANE` and `TFVARS_BILLING` (each root's `terraform.tfvars` text), in both environments.
- **One guided command, `pnpm apply-env`,** is the last local apply: it sets both environments and checks GitHub stored their rules, copies the secrets, applies `infra/bootstrap`, makes the three billing account grants with `gcloud` (they need a billing administrator, which no CI identity is), and only then sets the variables that turn the workflow on.
- **`infra/bootstrap` and `infra/dns` stay local.** Bootstrap holds the identities that apply, so CI changing it could lock itself out or widen itself; it rarely changes. DNS needs a Cloudflare token CI doesn't hold.
- **A changed settings secret ships itself:** the apply starts `deploy.yml`.

## Rejected

- **Approve every apply (MEDI's choice).** Andy already merges every `infra/**` PR himself (kept path), so a second click on an add-only plan adds a wait, not a check. The kinds that can lose data or widen access still wait.
- **Apply every plan by itself.** A destroy or an IAM change is where a wrong plan hurts most.
- **Give `tf-plan` the apply or billing roles.** PR jobs can become `tf-plan`.
- **Pass the plan file between jobs.** It holds values, and anyone can download a public repo's artifacts.

## Consequences

- Whoever controls Andy's GitHub account can change the whole project; before, that also took his Google account (R-AI-1360).
- Andy sees counts and addresses before approving, not values; the values are in the PR.
- A kill switch in a managed project's own GCP project (`managed_projects` with `kill_switch_enabled`) needs rights `tf-apply` doesn't have there; those entries still apply locally.
- Managed projects get the same flow in a follow-up: the template's caller workflow and `project-env` identities, with the guided deploy's last step connecting it.
- Undo: delete the variable `GCP_TF_APPLY_SA` (the workflow then skips), then apply `infra/bootstrap` at the previous commit.
