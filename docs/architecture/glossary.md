# andy-intelligence — Glossary

The only words for the system's concepts, one per concept (ADR-0058: Ticket model; ADR-0131: Milestones). UI, MCP tool descriptions, Claude prompts, docs, agent rules and tickets use these and nothing else. A `code name` differs only where the code is older; it stays in code, never in copy.

**Banned synonyms** (ESLint `glossary/terms`, AI-635, fails any user-facing string in `apps/*/src` and `packages/*/src`): each term's file in `docs/glossary/` lists its banned synonyms (`banned:`, as `regex => word to use instead`); the lint reads them there (AI-715, AI-728). Web copy also never cites a bare ADR or ticket number (`ADR-0217`, `AI-42`): say it in plain words or link the ticket (AI-693). A word joined to a path or id (`baseline-config`, `platform/baseline/`), a string that is one lowercase word (except as a JSX attribute value, plain or in braces, or a copy key's value like `title:`, AI-706), a compared value and a log line are code, not copy. Add a `banned:` entry to the term's file when a new synonym shows up.

**Editing:** this page is generated. One file per term in `docs/glossary/` (`<slug>.md`: `term:`, `section:`, optional `banned:`, then the meaning), sections in `docs/glossary/_sections/`, so two PRs on different terms never conflict (AI-728). After an edit run `node scripts/glossary.mjs`; `pnpm lint` fails when the page is out of date.

## Planning

| Term                    | Meaning                                                                                                                                                             |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Brief**               | A project's product brief, `docs/product/brief.md`: goals, non-goals, users. Drafted from Andy's notes.                                                             |
| **Candidate tickets**   | Rough ticket titles in a project plan or a shape-an-idea proposal (`slices` in code); refine cuts the real tickets.                                                 |
| **Epic**                | A ticket of type `epic` that groups child tickets under one outcome and Done-when list; belongs to one milestone; never runs itself.                                |
| **Epic breakdown**      | An epic's draft child tickets, for Andy's approval; approving creates them in Ideas.                                                                                |
| **Idea**                | Andy's free text for something new; Shape an idea turns it into an epic in Ideas and a spec draft.                                                                  |
| **Milestone**           | An ordered stage of a project's roadmap with an outcome and a status (not reviewed, approved, parked); groups epics. ID and title, e.g. "M4: Epics + ticket board". |
| **Milestone interview** | Claude's chat with Andy on an approved milestone; it proposes epics and their child tickets (`stories` in code).                                                    |
| **Project**             | One product with its own repo, tickets and settings; key in capitals (`AI`).                                                                                        |
| **Project plan**        | The ordered milestones drafted from the brief, for Andy's approval; approving creates them with one epic each.                                                      |
| **Spec**                | `specs/<slug>.md` in the project's repo: what an epic builds.                                                                                                       |
| **Ticket**              | One unit of work, key `<PROJECT>-<n>` (`AI-42`): one PR, built by an agent or Andy. A ticket under an epic is its child ticket.                                     |

## Stages

`Stage` in code. Backlog → Ready → In progress → Ready for review → (Verifying) → Done; Cancelled. Backlog has two parts: **Ideas** (nothing runs) and **Up next** (refine starts).

| Term                | Meaning                                                                        |
| ------------------- | ------------------------------------------------------------------------------ |
| **Needs-you**       | A flag (not a stage) on anything waiting on Andy, with a reason and an action. |
| **Ready checklist** | What a ticket needs to enter Ready (`dor` in code; was Definition of Ready).   |

## Running work

Step ids (`verify`, `scout`, `ideate`), routes and stored fields keep their names; copy uses the names in this section (AI-692). The Verifying stage keeps its name.

| Term                  | Meaning                                                                                                                              |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| **Agent task**        | One step run by an agent on GitHub Actions or your computer (local runner) (`Run` in code).                                          |
| **Build plan**        | The plan step's output: how a ticket will be built, approved before the build when the project's plan approval covers its size.      |
| **Chat turn**         | One direct Claude call in the web app (the `*-chat` steps); a step set to inline runs as one.                                        |
| **Findings**          | What a review produces (PR review, milestone review, weekly review), each with a severity.                                           |
| **Model check**       | The weekly look for new or cheaper models (`scout` step).                                                                            |
| **Post-deploy check** | After a deploy, an agent checks the live app against the ticket's acceptance criteria and moves it out of Verifying (`verify` step). |
| **Shape an idea**     | Turns an idea into an epic in Ideas and a spec draft, by chat or agent task (`ideate` step).                                         |
| **Step**              | What a model does: refine, plan, build, review, post-deploy check, … (`RunStep`). Settings → Models sets each step's tier.           |
| **Tier**              | frontier, strong, fast, cheap: a step's or ticket's model class, routed to models per project.                                       |

## Ticket types

A ticket has one type: `epic` (groups child tickets; see Epic), `feature`, `chore`, `bug` or `spike`.

| Term        | Meaning                                                                                             |
| ----------- | --------------------------------------------------------------------------------------------------- |
| **bug**     | Wrong behaviour; criteria state the expected behaviour, and the build commits a failing test first. |
| **chore**   | Upkeep with no new behaviour (docs, config, refactors); a "done when" checklist.                    |
| **feature** | New behaviour; acceptance criteria in EARS form ("… shall …").                                      |
| **spike**   | A question answered in a findings doc under `docs/`; no product code.                               |

## Naming

Write every milestone or ticket reference as `ID: title`: "M4: Epics + ticket board", "AI-205: M4.27: One glossary". `M<N>.<n>` in a ticket title is its place in milestone `M<N>`; branches use the ticket key instead: `<KEY>/<short-name>`.

## Chat

| Term                            | Meaning                                                                                                                                                                                                            |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Anchor**                      | The item a chat conversation is about (`project`, `ticket`, `run`, `milestone`); one stored conversation per anchor.                                                                                               |
| **Chat with Andy Intelligence** | The chat drawer Andy opens from any item (Needs-you row, ticket, run, epic, milestone) or the project; run step and UI step `chat`. Its model comes from the project's routing, never a named provider (ADR-0234). |
| **Proposed action**             | An MCP action the chat suggests with its exact arguments; it changes nothing until Andy confirms it.                                                                                                               |

## Where tasks run

Code keeps `executor`, `runner`, `harness`, `dispatch` and `dor`; copy never does (AI-691).

| Term               | Meaning                                                                                                         |
| ------------------ | --------------------------------------------------------------------------------------------------------------- |
| **Agent tool**     | The coding agent a route uses: Claude Code, Jules or OpenCode.                                                  |
| **Auto-build**     | Starting builds of Ready tickets on its own, in order, under the project's caps; paused per project.            |
| **Autopilot**      | A project's switch to take the recommended choice on routine Needs-you items for Andy, logged with Undo.        |
| **Platform limit** | A limit the platform enforces on a task's change (patch size, protected path, publish); not the ticket's fault. |
| **Runs on**        | Where a ticket's agent tasks run: GitHub Actions or your computer; a project default and a ticket pick.         |
| **Your computer**  | A Mac registered to run agent tasks (the local runner program); Settings → Your computers.                      |

## Merging

Code keeps the older names (`KEPT_PATHS`, mode `all-clean`, `gate-service.ts`, step `sync`); copy never uses them (AI-690).

| Term                 | Meaning                                                                                                                            |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| **Merge check**      | The rule that judges an agent PR against its checks, reviews and merge mode, and merges or holds it.                               |
| **Merge when green** | The merge mode where any clean, non-draft PR merges on its own (stored as `all-clean`, ADR-0223).                                  |
| **Owner-merge file** | A file only Andy merges in every merge mode: what decides who merges, what judges a PR, what needs his hands (ADR-0124, ADR-0224). |
| **Update from main** | Merging `main` into a PR's branch so it can merge; an update-from-main task does it when there are conflicts.                      |

## Platform files

What andy-intelligence copies into every managed repo (AI-689). Code, routes, branch names (`baseline/…`), `.andy/baseline.json` and stored ids keep the older name `baseline`; copy never does.

| Term                           | Meaning                                                                                                                                          |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Manual update**              | A platform change a repo must adopt by hand, filed as a ticket "Manual update: …" (`catch-up` in code and `platform/baseline/catch-up.json`).    |
| **Out-of-date platform files** | A repo's platform files differ from the current version; the App's update PR brings them up to date.                                             |
| **Platform files**             | The workflows, check configs, agent settings and GitHub settings the platform copies into every managed repo; Project settings → Platform files. |
| **Platform-owned file**        | A platform file the update PR replaces on every update; local edits are overwritten unless the project keeps its own.                            |
| **Starter file**               | A file the platform adds once when missing (e.g. `design.md`); the repo owns it from then on.                                                    |

## Failed tasks

| Term              | Meaning                                                                                                                                                                                                                                                                                                             |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Blocker**       | What in its environment stopped an agent task, as its result lists it (ADR-0241): sandbox network, sandbox path, missing tool, missing credential or other, with one line of detail. Untrusted agent text: read first for the failure cause, never proof of a platform fault on its own.                            |
| **Failure cause** | Why an agent task failed, from fixed rules over its reason, report and checks (ADR-0236): platform limit, sandbox blocked, setup failed, checks failed, turn limit, timed out, usage limit, result rejected, runner lost, unknown. An executor limit or sandbox block the executor reports is the platform's fault. |
| **Platform fix**  | A `bug` ticket in project `ai`, "Fix platform: …", filed when a build fails for the platform's fault (ADR-0237). The failed ticket waits on it (`blockedBy`) and its build restarts when the fix is Done.                                                                                                           |
