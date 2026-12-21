# Threat model: Entry points — local runner (removed)

**Removed (AI-767, ADR-0294; AI-926, ADR-0376).** The control plane has no local runner entry point or credential:

- The runner claim (`POST /runner/claim`), minting, listing and revoking runners (`/api/runners`, `POST /api/runners/:runnerId/revoke`) and the MCP tools `list_runners` and `revoke_runner` are gone. A runner secret is accepted nowhere.
- Per-run tokens are gone. Run callbacks (`GET /runs/:runId/context`, `POST /runs/:runId/report`) and `POST /github/token` accept only the Actions OIDC token.
- The run heartbeat (`POST /runs/:runId/heartbeat`), the runner-away watchdog route (`POST /runners/:runnerId/away`) and the lease check (`POST /runs/:runId/lease`, removed by AI-926) are gone. A call to any of them gets `404`.

Risks [R-AI-44](risks/R-AI-44.md), [R-AI-294](risks/R-AI-294.md) and [R-AI-351](risks/R-AI-351.md) are closed. AI-830 deleted the runner app and its store; AI-926 deleted the runner schemas and the local-run fields on runs.
