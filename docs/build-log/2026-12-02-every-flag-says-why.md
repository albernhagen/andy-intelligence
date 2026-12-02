# 2026-12-02 — AI-473: Every Needs-you flag says why and what to do

Why: AI-423 sat in Verifying, flagged, and its page said only "Waiting for you". A session had moved it there by hand after its PR merged, so no verify task ran, and the 2-hour watchdog flagged it with a timeline comment only. AI-444 (ADR-0177) covered failed tasks, not this. Andy: "Nothing should ever move to requiring my attention without clear steps and action or asks."

What changed (ADR-0189: Every Needs-you flag stores why and what to do):

- Every system flag stores its cause and note beside `needsAttention`; the tracker refuses a system or agent flag without one.
- All flag sites moved to `flagForAndy` / `TicketService.flag(…, why)` / `questionsFlag`.
- The Verifying watchdog says whether the ticket was moved in by hand; the ticket page offers Move to Done.
- Ticket page, inbox, status line, email and MCP show the headline, note and next step.
