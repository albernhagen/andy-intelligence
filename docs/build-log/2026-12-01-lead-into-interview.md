# 2026-12-01: Roadmap and milestone lead into the interview (AI-453)

**What this PR builds:** each roadmap milestone carries a derived `nextStep`: start its interview (approved, no epics, chat on), reopen it (under way, proposal waiting, accept stopped), wait for another milestone's interview, or chat off with the reason. The roadmap row and the milestone page show it as one line with a link to the interview; MCP `roadmap` returns it.

**Choices:** derived on read, never stored (`milestoneNextStep` in `packages/domain/src/roadmap.ts`). Chat status is asked only for a project that has a row needing it; a failed status read drops the hint, not the roadmap. On the milestone page the chat-off and busy cases are left to the interview section, which already says them.

**Needs Andy:** nothing.
