# Needs-you email

Email per Needs-you ticket (AI-77) unless a device has push working (AI-793, AI-1363); batched every 10 minutes, at most 20 a day; off until configured. An epic's drafted tickets waiting for Andy get one too, with the ticket count, required and optional questions and the next step, linked to the epic's Breakdown (AI-536).

**Blocking all work, at once** (AI-901, ADR-0299): anything that stops all progress (a red default branch held past its cap, a fix waiting for your merge or flagged, a platform fault, quota at the pause level) skips the 10-minute window: a sweep every 15 minutes emails what wasn't emailed yet, in one email ("1 item is blocking all work"), each with why and its link. Once per item while it lasts; settled and back, again. At most 6 such emails a day, apart from the 20. A project with email off is left out.

**How it works:** the API batches flagged tickets and sends one email per 10-minute window when the queue calls its flush endpoint. A separate sweep every 15 minutes emails items blocking all work. Both stay off until email is configured.

**How to use:** Runbook `email-notifications.md`; Settings → Notifications → Needs-you email (`/settings/notifications`, AI-1238: one switch per project; project settings has no Notifications section, and `#notifications` opens this page) (status, Send test; when off, a link to the runbook: AI-476; a malformed key turns email off, not the service, and the row says so with the fix: AI-479); MCP `set_setting` `emailNotifications`, `test_email` (AI-289: same send and 20-a-day cap)
