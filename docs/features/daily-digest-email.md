# Daily digest email

Once a day, at Andy's hour (7 AM Mountain time by default), one plain-text email lists everything waiting on him across every project: brief, plan and milestone-interview questions, epic breakdowns to approve, tickets in Needs-you with their first question or reason, milestone reviews, PRs waiting for his merge and security alert groups. Each line links to the page where he settles it. Nothing waiting: no email. On by default for every project, no setup per project (AI-558, ADR-0211). One a day at most: the local day is claimed once; a failed send is retried every 15 minutes, up to 4 times that day.

**How to use:** Settings → Email (`/settings/email`): Daily digest on or off, Send at (hour), next and last send, **Send digest now** (counts toward the 20-a-day email cap); MCP `set_daily_digest` (no fields reads the settings) and `send_digest_now`. Needs email configured ([runbook](../runbooks/email-notifications.md)).
