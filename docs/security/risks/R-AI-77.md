---
id: R-AI-77
severity: low
status: mitigated
owner: Andy
---

# R-AI-77

**Risk:** Needs-you email (AI-77): a leaked Resend key sends as the domain; agent text could phish.

**Mitigation / next step:** Key in Secret Manager; plain text, links removed; 20/day; flush needs `tasks-invoker`. The daily digest (AI-558) rides the same flush call and adapter: one a day (claimed per local day), only app-origin links, plain lines. Detail: entry-points file.
