# Needs-you actions settle their cause

Every Needs-you box leads with one action that can settle what flagged the ticket, never a restart that fails the same way (AI-656). Each cause declares its action and whether starting the same task again can help (`CAUSE_RULES` in `packages/domain/src/needs-you-reason.ts`: `repeats`, `may_repeat`, `helps`, `none`); a test refuses a cause with no action, or a `start` for a cause whose restart repeats.

- **Refine has nothing left to ask, or hit its cap** (`not_ready`, `refine_cap`): **Refine with Claude** opens the ticket's chat instead of another blind refine run; an epic, which has no chat, gets **Fill the missing fields**.
- **Only held questions keep it out of Ready** (`not_ready`, AI-1000): a held question is a gap a question cap turned into an assumption, and only accepting or asking settles it, so the chat would be a dead end. The box lists each held question with its recommendation and leads with **Accept the recommendation**; **Ask me instead** makes it an open question. When fields are missing too, **Refine with Claude** still leads and the held questions are listed below it with Accept and Ask me instead. MCP `status` returns the same action (`accept_assumption` with its `assumptionId`) and the `held` list.
- **Your own start isn't capped** (ADR-0191): Start build, plan or refine from the box or MCP runs even past the per-ticket run caps (4 builds, 3 plans, 3 refines); automatic starts stay capped.
- **Your start queues when no slot is free** (AI-899, ADR-0298): at the project's dial or the cap across all projects, Start build or refine (web, MCP) queues the task, clears the flag and says "Queued: … starts when an agent task slot frees"; it starts first when a slot frees. Old plan-approval flags (`plan_review`, `plan_rejected`) clear on their own; their tickets go back to Ready for auto-build.
- **A platform failure** offers its log, never a restart.

Audit of every cause and the follow-ups: [2026-12-08 audit](../build-log/2026-12-08-needs-you-actions-audit.md).

**How to use:** the Needs-you box on a ticket or in the inbox; MCP `status` / `list_needs_me` return the same `needsYou.action` (`refine_chat` → MCP `refine_chat`). Adding a cause: give it a `CAUSE_RULES` entry.
