---
id: R-AI-44
severity: medium
status: closed
owner: Andy
---

# R-AI-44

**Risk:** Stolen runner secret spends quota; an injected local agent reads the Mac.

**Mitigation / next step:** Seatbelt (agent, platform, install, publish); the agent's network is HTTPS and DNS only; one runner per home, lock taken atomically. Residual: ADR-0098, ADR-0101, ADR-0122 (the local-executor threat model was deleted with AI-830; its history is in git).

**Closed (AI-767, ADR-0294):** the control plane no longer accepts a runner secret or per-run token, and no task runs on the Mac; AI-830 deleted the runner app.
