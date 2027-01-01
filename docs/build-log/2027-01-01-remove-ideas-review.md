# 2027-01-01: Ideas review removed (AI-1540)

- Row 15 of the AI-1510 removal plan. Board → Ideas no longer suggests a move per idea; MCP `review_ideas` and Autopilot's daily review are gone. Decision in [ADR-0774](../architecture/adr/0774-ideas-review-removed.md).
- Stored reviews (`config/idea-review-{projectId}`) are left in place and never read.
