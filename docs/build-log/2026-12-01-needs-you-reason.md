# 2026-12-01 — AI-444: Ticket page says why a failed task needs you and what to do

Why: on AI-424: Onboarding baseline, both builds failed at the executor's sandbox check. The ticket said only "Waiting for you"; the reason was a timeline comment that told Andy to start it again, which could not work.

What changed (ADR-0177: A failed agent task stores why its ticket needs Andy):

- A failed task that flags its ticket stores `needsYouReason` on it: what failed, the task's own first line, the task and its log.
- The executor workflow reports `platformFailure` when the agent never ran (sandbox check, setup, run context, credential). The ticket then says the platform needs a fix and offers no restart.
- The ticket page and the inbox show the reason, the next step, links to the task and its log, and "Start build task again". MCP `status` and `list_needs_me` return the same as `needsYou`. The Needs-you email line uses it too.

Not done: the local runner does not send `platformFailure`; a platform failure is still retried once before it flags.
