# Threat model: Entry points — local runner (ADR-0089, retired)

Removed by AI-767 (ADR-0294). The control plane no longer registers any local-runner route: `POST /runner/claim`, `/api/runners` (list, mint, revoke), `POST /runs/{id}/heartbeat`, `POST /runners/{id}/away`, and per-run tokens on the run callbacks and `POST /github/token` all answer as unknown routes or `401`. MCP `list_runners`, `revoke_runner` and `set_executor` are gone. Risks R-AI-44, R-AI-294 and R-AI-351 are closed.

Left for AI-830: `apps/local-runner` and the runner store (`RunnerStore`, the `runners` collection) stay in the repo, unreferenced by the control plane.

| Entry point                                    | Who can reach it   | Authn/authz                                                            | Notes                                                                                                |
| ---------------------------------------------- | ------------------ | ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Lease check `POST /runs/{id}/lease` (ADR-0089) | The watchdog queue | Google OIDC token for the invoker service account, as the run watchdog | Kept so a local agent task in flight at the deploy still ends and flags Needs-you; AI-830 removes it |
