# Agent rules files

Builds, fixes and updates from main leave `CLAUDE.md` and `AGENTS.md` files alone unless a rule for agents, or a command the file names, really changes (AI-1575, ADR-0792). Ordinary feature pull requests then don't wait for Andy, or conflict, over a few words of description.

**How it works:** the task's result names each edit it keeps and the rule or command behind it. The executor's publish step takes any other edit out before it pushes, says so on the pull request and keeps the words as a note. Once a week the project's [Improve run](improve.md) turns the notes into one catch-up pull request, which Andy merges.

**How to use:** nothing to turn on, in any project. When a catch-up pull request opens, check that no rule was lost, then merge it.

## Product

- **Kept edit:** the pull request shows the file, `rule` or `command`, and the reason. Andy merges it, as before.
- **Left-out edit:** a build's pull request description lists the file; a fix or an update from main says it in a comment.
- **Only such edits and no reason:** the task is refused with the reason, and a new try can name the rule.
- **Update from main:** a rules file in conflict still stops for Andy.
- **Catch-up:** at most one pull request a week per project, "Bring CLAUDE.md and AGENTS.md up to date". It changes Markdown files only and moves long descriptions to doc files. It covers notes whose ticket is Done; the others wait. Closing it unmerged drops its notes.
- **Not covered:** edits by Andy or an interactive session, and pull requests the GitHub App opens itself.

## Architecture

- Publish: `scripts/executor-publish-agent-files.mjs` (which edits stay, the notes, putting files back, the text on the pull request), used by the build, fix and sync jobs. The catch-up is in `executor-publish-improve.mjs`, on `improve/<run>/agent-files`.
- Contracts: `entities/agent-files.ts` (`AgentFileEdit`, `AgentFileNote`, `AgentFilesCatchUp` and the caps); the report carries `agentFileNotes` and `agentFilesPullRequest`.
- Domain: `AgentFileNotes` (`agent-file-notes.ts`) stores, lists and settles notes; `RunService.report` stores them and `ImproveService` hands them out and settles them.
- Store: `configChanges` documents with status `agent_file_note` (`listAgentFileNotes`, `settleAgentFileNotes`).
