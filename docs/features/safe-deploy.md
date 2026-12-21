# Safe deploy

A merge reaches Cloud Run only after the new revision passes smoke checks, and the job summary names the revisions and the rollback command. Managed `cloud-run` projects get it through the [deploy caller](deploy-caller.md).

**How it works:** on a merge, the deploy workflow's `cloud-run-safe-deploy` action deploys a no-traffic revision and smoke-tests it with the caller's checks (inputs `smoke-checks`, `smoke-checks-other-hosts`: `<path> <status>` lines; the control plane passes `/health` and `/api/me` from `deploy.yml`). With `keep-tag-prefix` it tags the image `<prefix><digest hex>` before traffic moves, so registry cleanup keeps what prod runs (AI-389: M6.23). Then it moves traffic and checks the public URL.

**How to use:** nothing to do on a good deploy. On a failed one, open the workflow run in GitHub Actions, read the job summary, and roll back per `docs/runbooks/deploy-and-rollback.md`.
