# 2026-12-01: Baseline settings on release (AI-429)

**Decision (Andy):** baseline settings updates should reach every managed project automatically. On the decision card he chose "App applies, admin permission" over drift detection in the web, a scheduled workflow with an admin token, or staying manual.

**What that means:**

- When the App tags a CLI release (AI-416), the control plane applies that commit's `platform/baseline/github/*.json` to every registered repo but andy-intelligence (ADR-0173).
- The App asks for Administration, Issues and Code scanning alerts write; code allows only the baseline's settings writes (`assertSettingWrite`). Risk R-AI-429.
- Andy grants the three permissions once (runbook `github-app.md` §8). Until then each project gets one Needs-you ticket (no second while it's open).
