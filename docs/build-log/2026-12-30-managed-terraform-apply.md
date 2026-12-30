# 2026-12-30: Managed projects apply Terraform from GitHub (AI-1370)

- Split by the coordinator (Dec 30): AI-1370 ships the workflow and identities. AI-1376 (blocked by AI-1337) adds the guided-deploy step that turns them on. AI-1350 waits on both.
- `cloud-run` projects get `terraform-apply.yml` as a platform file (deploy kind `none`, MEDI included, doesn't). Identities come from `project-env` `terraform_apply` on prod. The template root seeds `infra/.terraform.lock.hcl`. Pinned platform module sources count as reviewed (ADR-0670).
- The identities' variables stay out of `repo_variables`, so the hand setup can't turn the workflow on before `apply-approval` has its reviewer.
