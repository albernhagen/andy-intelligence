# Live checks

A ticket that asks what really happened after a deploy (did a task's commit reach the PR, what did a log say, was a check right) is answered by the platform itself. In Ready it runs a read-only agent task instead of a build, opens no PR, and the finding is a comment on the ticket (AI-1468, ADR-0733). Before this, such tickets waited for a Claude session, since a build has no network and fails without a PR.

- **Proved:** every criterion holds. The ticket moves to Done; the comment quotes the line that shows each one, with a link to where it is.
- **Wrong:** one bug ticket is filed in Ideas, linked to this ticket, listing each wrong criterion. This ticket waits in Ready, blocked by the bug, and runs again once the bug is Done.
- **Not enough evidence:** the ticket goes back to Ideas and says what is missing. It isn't flagged Needs-you. If nothing it lists could be read, no task runs.
- **Private repos:** a task's workflow log shows its prompt. So a check that runs in a public repo never reads evidence from a private one; it says to file the check in that project instead.
- **Limits:** at most 10 reads, 30 pieces of evidence and 60,000 characters (8,000 each; a log keeps its end); 20 criteria; 30 turns; 3 tasks per ticket, then Needs-you (your own start isn't capped). A failed task runs once more.
- **It reads, it doesn't act:** a ticket that needs something started, clicked or signed in to isn't a live check.

**How it works:** refine sets `liveCheck.reads` on the ticket: tickets, PRs, workflow runs or agent tasks, in this project or one the ticket's text names. A ticket read brings its PR and last 3 agent tasks. The API reads them with the GitHub access it already has (`apps/api/src/live-check-evidence.ts`) and puts them in the prompt as untrusted data. The agent follows `platform/procedures/live-check.md` with Read, Glob and Grep only. The API then looks for each quoted line in the evidence; a verdict without one counts as not enough evidence.

**How to use:** move the ticket to Up next and let refine mark it, or set it over MCP: `edit_ticket` with `liveCheck: { "reads": [{ "kind": "ticket", "project": "AI", "id": "AI-1448" }] }`; `null` makes it a build again. Auto-build starts it from Ready; with auto-build off, use Start build task on the ticket. Works in every managed project, with builds off too when you start it.
