# Threat model: Entry points — local runner (removed)

**Removed (AI-767, ADR-0294).** The control plane no longer has any local runner entry point or credential:

- The runner claim (`POST /runner/claim`), minting, listing and revoking runners (`/api/runners`, `POST /api/runners/:runnerId/revoke`) and the MCP tools `list_runners` and `revoke_runner` are gone. A runner secret is accepted nowhere.
- Per-run tokens are gone. Run callbacks (`GET /runs/:runId/context`, `POST /runs/:runId/report`) and `POST /github/token` accept only the Actions OIDC token.
- The run heartbeat (`POST /runs/:runId/heartbeat`) and the runner-away watchdog route (`POST /runners/:runnerId/away`) are gone. The lease check (`POST /runs/:runId/lease`) stays so a stored in-flight local run ends.

| Entry point                                                         | Who can reach it                                       | Authn/authz                                                | Notes                                                                                                                   |
| ------------------------------------------------------------------- | ------------------------------------------------------ | ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Lease check `POST /runs/{runId}/lease` (`apps/api/src/watchdog.ts`) | Internet; meant for Cloud Tasks (`run-watchdog` queue) | As the run watchdog: Google OIDC token for `tasks-invoker` | Kept only so a stored in-flight local run ends; shares the watchdog's 30-per-minute cap after verification; else `401`. |

Risks [R-AI-44](risks/R-AI-44.md), [R-AI-294](risks/R-AI-294.md) and [R-AI-351](risks/R-AI-351.md) are closed. AI-830 deletes the runner app and its store.
