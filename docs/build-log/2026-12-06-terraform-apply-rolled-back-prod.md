# 2026-12-06: A Terraform apply rolled prod back (AI-575)

- **What broke:** at 02:02 UTC Andy's `terraform apply` of `infra/control-plane` (PR 606's new env value) sent `UpdateService` with its stored template, image included, and `traffic: LATEST` (audit log, provider 8.12.0). Cloud Run made revision 00432 from that image and served it, replacing CI's 00788, until the 03:11 deploy.
- **Why:** `ignore_changes` stops Terraform planning a change, not sending the field: the provider sends the whole stored service. A plan saved before a deploy carries an older image. Any Terraform-made revision also skips the smoke test.
- **Fix (ADR-0215, Andy picked "Deploys own the service"):** Terraform ignores the whole template and traffic and writes runtime settings to secret `<service>-runtime-settings`; `cloud-run-safe-deploy` (`settings-secret`) deploys each candidate with them. Same in `infra/modules/project-env` and the template's deploy and release workflows.
- **Evidence without GCP access:** the deploy jobs' "Record the serving revision" lines: `control-plane-00788-jin=100` after the 01:58 deploy, `control-plane-00432-9vg=100` at 02:03.
