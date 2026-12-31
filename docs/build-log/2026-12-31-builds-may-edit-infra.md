# 2026-12-31: Build agents may edit Terraform (AI-1453)

- Andy (Dec 31): "Yes you can hand build ai-1453". A session wrote the PR, for this ticket only; Andy merges it.
- Builds may edit `infra/` in any folder; `template/infra/` stays blocked. Every PR that changes `infra/`, at any depth, waits for Andy's merge in every mode.
- Must not merge before AI-1451 (no plan credentials until Andy approves the head) is live and AI-1452 (merge card text) is merged.
- Medi's plan job checked: it is behind the control plane's secrets check.
