# andy-intelligence — Glossary

The only words for the system's concepts, one per concept (ADR-0058: Ticket model; ADR-0131: Milestones). UI, MCP tool descriptions, Claude prompts, docs, agent rules and tickets use these and nothing else. A `code name` differs only where the code is older; it stays in code, never in copy.

**Banned synonyms** (ESLint `glossary/terms`, AI-635, fails any user-facing string in `apps/*/src` and `packages/*/src`): story, user story, slice → ticket; subtask → child ticket; work item → ticket; sprint → milestone. The list lives in `eslint.config.js`; add a word there when a new synonym shows up.

## Planning

| Term          | Meaning                                                                                                                                                             |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Project**   | One product with its own repo, tickets and settings; key in capitals (`AI`).                                                                                        |
| **Milestone** | An ordered stage of a project's roadmap with an outcome and a status (not reviewed, approved, parked); groups epics. ID and title, e.g. "M4: Epics + ticket board". |
| **Epic**      | A ticket of type `epic` that groups child tickets under one outcome and Done-when list; belongs to one milestone; never runs itself.                                |
| **Ticket**    | One unit of work, key `<PROJECT>-<n>` (`AI-42`): one PR, built by an agent or Andy. A ticket under an epic is its child ticket.                                     |

| Term                    | Meaning                                                                                                                                  |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| **Brief**               | A project's product brief, `docs/product/brief.md`: goals, non-goals, users. Drafted from Andy's notes.                                  |
| **Project plan**        | The ordered milestones drafted from the brief, for Andy's approval; approving creates them with one epic each.                           |
| **Milestone interview** | Claude's chat with Andy on an approved milestone; it proposes epics and their child tickets (`stories` in code).                         |
| **Epic breakdown**      | An epic's draft child tickets, for Andy's approval; approving creates them in Ideas.                                                     |
| **Idea**                | Andy's free text for something new; Ideate turns it into an epic in Ideas and a spec draft.                                              |
| **Spec**                | `specs/<slug>.md` in the project's repo: what an epic builds.                                                                            |
| **Candidate tickets**   | Rough ticket titles in a project plan or an ideate proposal (`slices` in code); refine cuts the real tickets.                            |

## Stages

`Stage` in code. Backlog → Ready → In progress → Ready for review → (Verifying) → Done; Cancelled. Backlog has two parts: **Ideas** (nothing runs) and **Up next** (refine starts). **Definition of Ready**: what a ticket needs to enter Ready. **Needs-you**: a flag (not a stage) on anything waiting on Andy, with a reason and an action.

## Running work

| Term           | Meaning                                                                                                                        |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| **Step**       | What a model does: refine, plan, build, review, verify, … (`RunStep`). Settings → Models sets each step's tier.                |
| **Agent task** | One step run by an agent on Actions or the local runner (`Run` in code).                         |
| **Chat turn**  | One direct Claude call in the web app (the `*-chat` steps); a step set to inline runs as one.                                  |
| **Build plan** | The plan step's output: how a ticket will be built, approved before the build when the project's plan approval covers its size. |
| **Findings**   | What a review produces (PR review, milestone review, weekly review), each with a severity.                                     |
| **Tier**       | frontier, strong, fast, cheap: a step's or ticket's model class, routed to models per project.                                 |

## Ticket types

| Type        | Meaning                                                                                             |
| ----------- | --------------------------------------------------------------------------------------------------- |
| **epic**    | Groups child tickets (above).                                                                       |
| **feature** | New behaviour; acceptance criteria in EARS form ("… shall …").                                      |
| **chore**   | Upkeep with no new behaviour (docs, config, refactors); a "done when" checklist.                    |
| **bug**     | Wrong behaviour; criteria state the expected behaviour, and the build commits a failing test first. |
| **spike**   | A question answered in a findings doc under `docs/`; no product code.                               |

## Naming

Write every milestone or ticket reference as `ID: title`: "M4: Epics + ticket board", "AI-205: M4.27: One glossary". `M<N>.<n>` in a ticket title is its place in milestone `M<N>`; branches use the ticket key instead: `<KEY>/<short-name>`.

## Chat

| Term                            | Meaning                                                                                                                                                                                                                 |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Chat with Andy Intelligence** | The chat drawer Andy opens from any item (Needs-you row, ticket, run, epic, milestone) or the project; run step and UI step `chat`. Its model comes from the project's routing, never a named provider (ADR-0234). |
| **Anchor**                      | The item a chat conversation is about (`project`, `ticket`, `run`, `milestone`); one stored conversation per anchor.                                                                                                    |
| **Proposed action**             | An MCP action the chat suggests with its exact arguments; it changes nothing until Andy confirms it.                                                                                                                   |

## Failed tasks

| Term              | Meaning                                                                                                                                                                                                                      |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Blocker** | What in its environment stopped an agent task, as its result lists it (ADR-0241): sandbox network, sandbox path, missing tool, missing credential or other, with one line of detail. Untrusted agent text: read first for the failure cause, never proof of a platform fault on its own. |
| **Failure cause** | Why an agent task failed, from fixed rules over its reason, report and checks (ADR-0236): executor limit, sandbox blocked, setup failed, checks failed, turn limit, timed out, usage limit, result rejected, runner lost, unknown. An executor limit or sandbox block the executor reports is the platform's fault. |
| **Platform fix**  | A `bug` ticket in project `ai`, "Fix platform: …", filed when a build fails for the platform's fault (ADR-0237). The failed ticket waits on it (`blockedBy`) and its build restarts when the fix is Done. |
