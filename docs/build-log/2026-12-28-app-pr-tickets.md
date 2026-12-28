# 2026-12-28: Every App PR gets its own ticket (AI-1310)

Follows AI-1309 (PR titles start with a ticket key). The App now files an "App PR: …" ticket in the repo's project before it opens any PR and starts the title with that key; the ticket closes when the PR merges (Done) or closes (Cancelled). The hourly owner sweep does the same for App PRs opened another way (security review, Improve) and for older open ones, by retitling them. The title check no longer skips bot authors; Dependabot still skips it. ADR-0631.
