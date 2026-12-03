---
last_run: 2026-12-03
result: pass
---

# System security review coverage

Written by CI after each system security review (AI-493: coverage proof), from the agent's own Read calls; the agent never edits it. A run below a floor fails and opens no PR.

- Changed since: `111581fe` (last merged review)
- Files read in total: 278
- Agent session: success, 289 turns
- Changed files over the 120-file cap (least churn, not required): 104
- Run: https://github.com/albernhagen/andy-intelligence/actions/runs/47140608782

| Scope                                                 | Required | Read | Coverage | Floor |
| ----------------------------------------------------- | -------- | ---- | -------- | ----- |
| Security area files (`docs/security/*.md`)            | 30       | 30   | 100%     | 100%  |
| Risk files not closed                                 | 104      | 104  | 100%     | 100%  |
| Entry points (routes, auth, workflows, IAM Terraform) | 35       | 35   | 100%     | 100%  |
| Security-relevant files changed since the last review | 120      | 120  | 100%     | 80%   |
