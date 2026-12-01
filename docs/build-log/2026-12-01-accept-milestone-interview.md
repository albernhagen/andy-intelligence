# 2026-12-01: Accept a milestone interview (AI-452)

**What this PR builds (ADR-0182):** the interview panel's Accept button, `POST …/interview/accept` and MCP `milestone_interview_accept`. One accept creates the draft's epics on the milestone and each epic's stories under it in Ideas, links sibling blockers, stores the spec on the milestone, and deletes the interview.

**Choices:**

- Once and resumable: the accept is claimed by an atomic checked write on the project (`updateProject` gained an `ifCurrent` check), held by a lease, and records each ticket as it lands. Every interview write now uses the same check.
- The spec is kept: a new optional `spec` on the milestone, shown on its page as plain text, written through the milestone service (logged, revertible). The ticket didn't ask for it; dropping the interview's main result did not seem right.
- Open questions don't block an accept: Andy decides; the panel says so.

**Needs Andy:** nothing new.
