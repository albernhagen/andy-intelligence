---
title: Builds edit agent rules files only when a rule or command changes
status: proposed (AI-1575; accepted when its PR merges)
date: 2027-01-01
amends: 0022 (docs ship with the change), 0413 (builds publish kept paths), 0520 and 0535 (what the weekly Improve task does)
---

# 0792 — Builds edit agent rules files only when a rule or command changes

AI-1575. `CLAUDE.md` and `AGENTS.md` files hold the rules agents follow, so only Andy merges a pull request that changes one. Builds used them as a list of what exists. In MEDI, 24 of the last 100 commits on main edited `apps/api/CLAUDE.md`, and so did 5 of the 6 pull requests that conflicted on 2027-01-01. Andy (2027-01-01) agreed that builds leave these files alone unless a rule really changes, with an occasional catch-up pull request.

## Decision

- **The rule.** A build or fix edits such a file, in any folder, only when a rule agents must follow changes or a command it names becomes wrong. `build.md` and `fix.md` say so, and that they win over the repo's own docs rules and the ticket.
- **The check.** The result names each edit it keeps in `agentFileEdits`: the file, `rule` or `command`, and the reason. The publish step compares that with what git says changed. An edit with no entry is put back as it was before the push, and the pull request names the file. An edit with an entry is published with its reason, and waits for Andy as before.
- **Two edits need no reason.** A fix may put a file back as it was where the pull request left main. An update from main has no reasons to give: its edit to a file that merged cleanly is dropped, and a file in conflict still stops for Andy.
- **Only such edits, none with a reason:** the task is refused, and the next try reads why. Publishing nothing silently could lose a real rule change.
- **The notes.** The words each dropped edit added and removed (at most 1,000 characters, 10 files a task) go with the report and are stored as config changes with status `agent_file_note`, at most 100 waiting per project.
- **The catch-up.** The weekly Improve task gets the notes whose ticket is Done, at most 30. It checks each against the code, moves descriptions to doc files and returns one more change, published on `improve/<run>/agent-files`. It is not one of the 3 fixes. One Improve task a week per project means at most one such pull request a week. Every Improve branch is Andy's merge in every mode, and this one may change Markdown files only.
- **A note stops waiting** when the catch-up pull request that covers it opened, when it needed no change, or when its ticket was cancelled.

Who merges these files doesn't change: CODEOWNERS, the kept path list and the merge gate are untouched.

## Rejected

- **Only telling agents:** the repos' own docs rules ask for the opposite, and agents follow the nearer one.
- **Refusing the whole build:** costs a second build for a few words of description.
- **Letting another model judge whether a rule changed:** a model call per build, and a steered one could drop a real rule. The adversarial review, which already reads the diff, flags a reason that names no rule.
- **A weekly task of its own:** a second schedule, step, route and set of caps for work Improve's task can do in the same checkout.
- **Counting the catch-up as an Improve fix:** it would take a place from a repeated problem.

## Consequences

- A build can still state a false reason. The pull request then shows that reason and waits for Andy, as every such edit did before.
- Closing a catch-up pull request without merging drops its notes. Each merged pull request still shows which files it left out.
- If Andy leaves one catch-up open for over a week, the next one can conflict with it.
- Managed projects get this from the shared executor workflow and the procedures it reads; nothing to install.
- Risk: [R-AI-1575](../../security/risks/R-AI-1575.md).
