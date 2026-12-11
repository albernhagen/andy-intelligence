---
id: R-AI-44
severity: medium
status: closed
owner: Andy
---

# R-AI-44

**Risk:** Stolen runner secret spends quota; an injected local agent reads the Mac.

**Mitigation / next step:** Seatbelt (agent, platform, install, publish); the agent's network is HTTPS and DNS only; one runner per home, lock taken atomically. Residual: ADR-0098, ADR-0101, ADR-0122, `local-executor.md`.

**Closed (AI-767, ADR-0294):** the control plane no longer serves the local runner: the Runs on setting, Settings → Your computers, `/api/runners`, `POST /runner/claim`, per-run tokens and MCP `list_runners`, `revoke_runner` and `set_executor` are gone. Every agent task runs on Actions. `apps/local-runner` stays, unreferenced, until AI-830 deletes it.
