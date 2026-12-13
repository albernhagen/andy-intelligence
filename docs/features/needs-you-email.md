# Needs-you email

Email per Needs-you ticket (AI-77); batched every 10 minutes, at most 20 a day; off until configured. An epic's drafted tickets waiting for Andy get one too, with the ticket count, required and optional questions and the next step, linked to the epic's Breakdown (AI-536).

**How to use:** Runbook `email-notifications.md`; settings (status, Send test; when off, a link to the runbook: AI-476; a malformed key turns email off, not the service, and the row says so with the fix: AI-479); MCP `set_setting` `emailNotifications`, `test_email` (AI-289: same send and 20-a-day cap)
