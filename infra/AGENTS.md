# Agent rules — `infra/` (Terraform)

Loaded when you work here; the root `AGENTS.md` still applies.

- Terraform version from `.terraform-version` (install with `tenv`); commit `.terraform.lock.hcl` (ADR-0024). Run `terraform fmt` and `terraform validate` per root you touch.
- Never `apply`. After merge, `terraform-apply.yml` applies `infra/control-plane` and `infra/billing` (ADR-0658): adds and in-place updates by themselves; destroys, replaces and access changes (IAM, service accounts, roles, keys, federation) wait for Andy's approval in GitHub. `infra/bootstrap` and `infra/dns` Andy applies locally. In the PR, give the expected plan counts (adds/changes/destroys) and say if it will wait for approval.
- Never commit `*.tfvars`, state, plan files or `.terraform/` (ADR-0015); add a `*.tfvars.example` instead.
- New IAM grant, service account, entry point or credential: update `docs/security/infrastructure.md` and its risk file in `docs/security/risks/` in the same PR. Grant the narrowest role on the narrowest resource.
- Anything that scales or spends gets an explicit cap (ADR-0028), and its guardrail row in ARCHITECTURE §8.1.
- `infra/billing` isn't planned on PRs (`tf-plan` has no billing role, ADR-0029); only the apply workflow's `tf-check` reads the billing account.
