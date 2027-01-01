---
title: A check a build couldn't run is settled against the project's CI, with one ticket per project for a real gap
status: proposed (AI-1557; accepted when its PR merges); amended by 0796 (a target or script names a ticket only when it reads as a check; so may the project's own check commands); amended by 0798 (a live source files no ticket)
date: 2027-01-01
amends: 0452 (unrun checks are no longer hand-off steps; a repeated platform step joins its open ticket)
---

# 0785 — A check a build couldn't run is settled against the project's CI

AI-1557. Andy, on MEDI's Ideas: "why are there so many? … Let's solve the root cause of this." Of its 275 tickets, about 170 were checks a build had filed for itself: "run staticcheck", "run the emulator test", "look at the page".

## Cause

The build procedure told the agent to hand off every check it couldn't run, and each hand-off became a ticket (ADR-0452). The build sandbox has no emulator, no outside network and often no browser, so nearly every build left the same checks. Nothing compared them with the project's CI, which had already run `pnpm lint` on each of those PRs, or with the tickets filed before. So nobody saw the one real gap: MEDI's CI never ran staticcheck.

## Decision

- **Apart from hand-offs:** a build lists such checks in `unrunChecks` (the command, a kind, the reason). The PR description names them under "Not run in the build".
- **CI is the proof:** when the build reports, the control plane reads the workflows on the PR's branch that start on a pull request, with the local actions, job services, package scripts and make targets they use. A check they run files nothing, and so does a filtered or single-file form of one. It compares commands in a shared form (paths, single-test picks and quiet flags dropped) and never runs one. A variable or command substitution in a CI command (`$(GO) test`, `make ${{ matrix.target }}`) makes the checks it could stand for "unknown". So does a CI command that holds the check's words and more, as in `golangci-lint run --timeout 5m`. Each stage of a pipe is read as a command, except output filters such as `tail` and `grep`; what `xargs` starts is also "unknown".
- **One standing ticket per gap:** a check no CI job runs gets one ticket per project, "CI never runs: make staticcheck", at the end of Up next. Later builds are added to it. The name is the command, or "browser look", "live source" or "emulator".
- **Only verifiable names:** a command names a ticket when it is a make target or package script of the default branch, or a known check tool with a subcommand and flags from fixed lists. Anything else is listed in the build's comment only.
- **Closed means settled:** once that ticket is Done or cancelled, the same check is never filed again in that project. Otherwise a check Andy doesn't want, or one CI runs in a way the platform can't see, would come back with every build and start paid work each time.
- **Unreadable CI files nothing:** a failed read, a workflow that isn't plain YAML, or a job from another repo's workflow makes the answer "unknown". The build's comment says so.
- **Repeated hand-offs:** a platform step is compared with the project's open hand-off tickets, ignoring case, spaces and code marks. A match adds the build to that ticket. Andy-only steps and decisions are filed as before.

## Trust

ADR-0452 kept agent-made tickets in Ideas, so a build couldn't chain paid runs. A standing ticket goes to Up next without Andy. These limits hold that: its text is the platform's own, and the agent only picks a name the platform can verify (at most 80 characters) or one of the three fixed ones; at most 5 are open per project and 5 are filed in 7 days, closed ones counted; the build of a standing ticket files none; and each name is filed once, ever. Refine and the Ready checklist still apply, and a change to a workflow file keeps its own merge rules (ADR-0745).

## Rejected

- **Wait for the PR's CI, then decide:** every report would hang on CI for an answer the workflow files already give. A required check that fails blocks the merge anyway.
- **Any plain command as the name:** ordinary prose passes a character filter, so a steered agent could write a buildable ticket's criterion.
- **Trust a required check for any listed check command when CI can't be read:** the result is the same, no ticket, but the comment would claim a proof nobody saw.
- **A store of repeated checks with a threshold:** the ticket's own list of builds is the count.

## Consequences

- Good: Ideas holds work, and a gap in CI is named after the first build that meets it.
- Bad: job conditions and path filters aren't evaluated, so a check in a job that is skipped counts as run.
- Bad: a check CI runs only inside a shell script isn't seen. It costs one ticket, once.
- Bad: a gap in a check the platform can't name (a tool off the list, with no make target or package script) gets no ticket.
- Managed projects get it with no change: the control plane does this for every project.
