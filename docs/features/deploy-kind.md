# Deploy kind

Each project says how it ships (ADR-0114): `none` (default; the platform follows no deploys) or `cloud-run` (Cloud Run on GCP). Projects stored before the setting read as `none`, with no migration. The environments setting is used only while it is `cloud-run`; with `none` the Settings page marks Environments "Not in use". Owner only, logged in the config change log and revertable there. The baseline PR adds the deploy files and Terraform root for it ([deploy scaffold](deploy-scaffold.md), AI-109); AI-387. Not the same thing as a deployment record's kind (deploy, promote or rollback).

`cloud-run` turns on: the [Verifying stage](verifying-stage.md) with a verify run after each deploy to the first environment, promote and rollback from the UI and MCP, and the setup checklist's Deploy proven. Project AI is `cloud-run`, prod-only since 2026-12-01 (Andy; AI-427): its own `deploy.yml` and `release.yml` meet the same release contract, so it ships like a managed project. The baseline never rewrites them (it skips its own source repo).

**`own-workflow` (AI-1515, ADR-0763):** for a project that deploys with a workflow of its own, such as MEDI. It can't be picked yet. The project names the workflow file and its live URL. When GitHub tells the platform a run of that file on the default branch ended, started by a push or by hand, the platform records one prod deployment: succeeded or failed, with the run's commit, page and times. A cancelled or skipped run records nothing. A re-run is its own deployment, even with the same result, so re-running an older good deploy makes its commit the live one. Releases, deploy frequency and MCP `list_releases` read these records. They name no image, so promote and rollback are refused.

Each recorded deploy is then checked like a `cloud-run` one, on the live URL, and a failed one files the same Fix deploy ticket (AI-1516): [Verifying stage](verifying-stage.md), [merge queue](merge-queue.md).

**A `none` project that deploys anyway (AI-1505):** with `none`, the platform checks no deploy, records no release and files no fix for a failed one. So when one of the repo's workflows deploys on push to the default branch, the setup page's Deploy environments step names it and waits for Andy: set the kind to `cloud-run` if the repo ships one image to one Cloud Run service (this opens a platform files PR that adds `deploy.yml` and replaces `terraform-apply.yml`), or mark the step done if the project deploys its own way. Changing the deploy kind clears that mark. What counts as a deploy: [setup path](setup-path.md).

**How it works:** the API stores `deployKind` in the project's settings and logs each change in the config change log. The baseline PR, the Verifying stage, promote and rollback, and the setup checklist read it.

**How to use:** Project settings → Defaults → Deploy kind; MCP `set_setting` `deployKind`, read by `get_project_settings`
