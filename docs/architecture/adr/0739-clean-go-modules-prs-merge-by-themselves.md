---
title: A clean pull request that adds Go modules merges by itself, and an agent's new Go module waits until it was looked up
status: proposed (AI-1475; accepted when its PR merges)
date: 2026-12-31
amends: 0737 (Andy merged every PR that adds Go modules), 0710 (only new npm packages held an agent's PR)
---

# 0739 — A clean pull request that adds Go modules merges by itself

ADR-0737 left every PR that adds Go modules to Andy, because nothing looked the modules up. An agent's ordinary PR could add one and merge with no such check at all.

## Decision

- **The security review looks up every module a `go.mod` gains**, in the step that already looks up npm packages (AI-1440): source repository, versions, what it needs, its hash and its age. It calls three fixed public hosts and sends no credential.
- **Age comes from the checksum database, not the commit.** The proxy's date is the commit's, which its author can set. sum.golang.org is an append-only log whose records are numbered in order. index.golang.org says when versions were first seen. The script takes up to 15 versions of different owners that the index saw 1 to 5 hours before the 7-day mark and finds their record numbers; a module's version with a lower number than all of them is at least 7 days old. Different owners and hours, so one author can't fill the sample with versions recorded late. Fewer than 8 answers means the age is unknown.
- **The review's comment names each module, at its version, that passed every part of the lookup**, in a hidden marker for that commit. A module that is too new, has another hash than the database, or couldn't be read is listed as not checked, with the reason.
- **A Go modules PR merges alone under All clean and Low risk** when it is the App's one signed commit on `go.mod` and `go.sum` files, only adds modules, dependency review and the security review passed, every other check is green, and the marker names every added module. A raised version always waits for Andy.
- **An agent's ordinary PR that adds a Go module waits for Andy** unless dependency review passed and the marker names it on that commit (Andy, 2026-12-31). So does a line that replaces a module by anything but a folder, a replacement taken away (what it replaced is then fetched), a file that can't be read, and a `go.mod` that is a link. This applies on and off Autopilot, since no Go file was on the protected lists.

## Alternatives considered

- **Search the index for the version itself.** It is a feed ordered by time with no lookup by module, so the search starts at the commit date and can run through days of entries; a release tagged long after its commit is never found in time.
- **Trust the proxy's date.** One request, but a backdated commit passes.
- **Hold ordinary PRs only on Autopilot, as for `package.json`.** Off Autopilot every `package.json` waits already; a `go.mod` doesn't, so the weaker mode would have had no hold.

## Consequences

- Good: a clean Go modules PR needs nobody, and a feature PR can't get around the check.
- Bad: adding a module often raises a shared one, and those PRs still wait. So do PRs with more than 60 added modules, the lookup's cap.
- Bad: a repo on older platform files names no Go module, so its new modules wait for Andy until its next update.
