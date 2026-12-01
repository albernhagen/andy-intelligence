# 2026-12-01: Milestone interview (AI-434)

**What this PR builds (ADR-0181):** an approved milestone's page has Interview with Claude. Claude asks about the milestone a round at a time; Andy answers each question in its own box; every round shows the spec so far and the epics and stories Claude proposes, handed back through a `propose_breakdown` tool and stored on the project as a draft. MCP `milestone_interview` and `milestone_interview_reset` reach the same interview.

**Split:** AI-434 was size L, so it is three tickets. This one creates nothing. AI-452: Accept a milestone interview to create its epics and stories. AI-453: Roadmap and milestone lead into the milestone interview.

**Choices:** one interview per project at a time (the project record holds it); the chat reads the brief, the milestones and the milestone's epic titles, not the repo. The security page for the chat steps moved to `docs/security/chat-steps.md` to stay in its word budget.

**Needs Andy:** nothing new. The interview turns on with the brief chat (runbook `claude-chat.md`).
