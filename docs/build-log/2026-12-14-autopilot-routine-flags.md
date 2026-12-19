# 2026-12-14 — Autopilot retries tasks that couldn't start and refines not-ready tickets (AI-924)

AI-924 (epic AI-922) came from Andy's Dec 14 digest: 40 of 47 Needs-you items had no Autopilot rule. Two causes were routine: tasks whose agent task wasn't dispatched during the GitHub App limit outage (`start_failed`), and Up next tickets refine left short of the Ready checklist (`not_ready`). ADR-0312 adds both rules, logged with Undo, and `ROUTINE_ACTIONS` for the batch "Do all" (AI-925).

Choices worth knowing: the retry waits an hour (GitHub's limit window) rather than reading the limit, because AI-917's limit-reset hook hadn't merged; a failed dispatch queues the pass itself on the watchdog queue. A plain refine re-run fills only empty fields, which is why `not_ready` repeated; Autopilot's refine carries a `sentBackReason` marker that lets that one run add the missing size reason and rewrite criteria into EARS form. Tickets with held questions stay Andy's.
