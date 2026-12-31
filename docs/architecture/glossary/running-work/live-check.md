---
term: Live check
order: 8.75
---

An agent task that answers a ticket asking what really happened, from evidence the control plane read (`live-check` step, ADR-0733). It opens no PR. Every criterion proved moves the ticket to Done, a wrong one files a bug ticket, and too little evidence sends the ticket back to Ideas saying what is missing. Not the post-deploy check, which looks at the deployed app.
