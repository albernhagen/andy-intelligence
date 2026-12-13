---
term: Health check
order: 7.5
---

After a deploy, the control plane asks the deployed app's `/health` once, with no agent; a failed one counts as a failed deploy (ADR-0270). It checks that the app answers, not a ticket's criteria.
