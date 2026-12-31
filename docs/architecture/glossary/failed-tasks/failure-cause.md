---
term: Failure cause
order: 2
---

Why an agent task failed, from fixed rules over its reason, report and checks (ADR-0236): platform limit, sandbox blocked, setup failed, checks failed, turn limit, timed out, usage limit, result rejected, not started (GitHub kept its job queued twice, AI-1495), runner lost, unknown. An executor limit or sandbox block the executor reports, or an edit the task runner refused on a build that opened no PR (AI-965), is the platform's fault.
