---
term: Secrets check
order: 10
---

The control plane's answer to a workflow job that waits on a gated environment: it lets the job read that environment's secrets only when the run is the default branch's own commit or its PR changes no protected path (ADR-0596).
