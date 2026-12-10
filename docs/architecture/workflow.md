# andy-intelligence — Workflow

Overview and reading map: [ARCHITECTURE.md](ARCHITECTURE.md). Section numbers match the overview's headings (ADR-0061).

## 4. Workflow

### 4.1 Stages (`ticket.stage`, shown as columns/groups in the UI)

| Stage | What happens | Exit criteria (automatic unless overridden) |
|---|---|---|
| **Backlog** | Refinement agent enriches; splits epics into child tickets with dependencies; sizes; assigns tier; **asks Andy questions** | **Definition of Ready (DoR)** met |
| **Ready** | Waits for dependencies, a worker that is an agent (ADR-0082), quota/budget | Dispatcher starts a run |
| **In progress** | Build task: plans read-only, then implements (ADR-0050; plan approval below). One automatic retry, then flags Needs-you | PR opened with structured run summary (plan, deviations, verification output) |
| **Ready for review** | Rule-based gate decides auto-merge vs. Andy | Merged: → Done, or → Verifying (below) |
| **Verifying** | Projects whose `deployKind` isn't `none` (ADR-0114, AI-181): the merge deployed; the verify task (AI-188, ADR-0159) checks it by `platform/procedures/verify.md`; only a failed criterion or test fails it; with no criterion checked it goes to Done as "deployed, not verified" (`Ticket.verification`, ADR-0239). The control plane health-checks each deploy first (failed: a failed deploy), and the task runs only for tickets with a criterion marked as visible without sign-in (`postDeployCriteria`, judged at refine); the rest go to Done, deployed, not verified (ADR-0270). Merges changing only `docs/**`, `infra/**`, `*.md` skip it. `VERIFYING_SWITCH` on since AI-188 | Verified → Done; failed → Ready for a fix build, at most 2 per ticket, while the project builds on its own (AI-458, ADR-0184), else In progress + Needs-you. Over 2 hours → Needs-you |
| **Done** | Summary included in rollups | — |
| **Cancelled** | Andy cancelled it; runs stop, questions withdrawn | Andy reopens it to Backlog |

**Stage moves** (`packages/domain`): forward one step, plus back: re-refine (ready → backlog), retry (in progress → ready), rework (ready for review or verifying → in progress). Backlog → ready requires the DoR. A stage change clears Up next: moved back, a ticket lands in Ideas (AI-395). Only the owner forces (reason optional, ADR-0057; history marks it), cancels (not a move), reopens, archives (policy `can`, AI-19); MCP `move_ticket` steps forward or moves back any number of stages (ADR-0163). **Archived** (Done/Cancelled only) hides it from board, inbox, counts.

As built (PR events, build dispatch, plan approval): [`history/workflow-as-built.md`](history/workflow-as-built.md).

**Dispatch (ADR-0079, ADR-0080, ADR-0248):** the build dispatcher takes Ready tickets from the top while `mayDispatch` says start (pause, dial, global and PR caps, quota) and records why. Then a night launch skips its child tickets at its task, token, USD or stop-time limit (caps' reason wins), ending once idle (AI-121). A run's end at the global cap offers others the slot first (AI-91). A ticket whose `touches` overlap a build in flight (empty overlaps any) waits. A project's largest auto-build size (`autoBuildMaxSize`, ADR-0249) holds larger and unsized Ready tickets for Andy's start (`size_held`). Builds record touches and a reserved ADR number (`list_in_flight`, board), from the counter sessions draw on through MCP `reserve_adr_number` (AI-384). **Sync runs (ADR-0083, ADR-0222, ADR-0246):** when `main` moves, each open agent PR, and each ticket's non-draft session PR (`claude/<name>`, `<KEY>/<name>`), that GitHub reports as conflicting gets a run: merge `main`, resolve conflicts, check, push; global cap, not the dial; a conflict it can't resolve or failing checks flag Needs-you (`sync_stopped`, Open PR). **Fix runs (ADR-0178):** a failed required CI check on an open agent PR gets a run with the failing logs: fix, check, push; 2 per PR, one per head; global cap, not the dial.

**Needs-you is a flag, not a stage:** flagged items stay put and appear in the Needs-you inbox (UI + MCP).

### 4.2 Definition of Ready (per type, ADR-0058)
- **Type** set: feature, chore, bug, spike or epic; refine fills it.
- Problem/intent stated (a non-empty body; for a bug, refine asks for steps to reproduce and actual behaviour, not checked mechanically).
- Acceptance criteria: **feature**, at least one, each in **EARS** form, any sentence with "… shall …" ("WHEN … the API shall …"); **bug**, at least one stating the expected behaviour; **chore**, a "done when" checklist, any wording; **spike**, what its findings answer.
- Size S/M/L with one-line justification (`sizeReason`) (rubric in `docs/agent/size-rubric.md`).
- Dependencies declared (ticket "blocked by" links).
- **No open questions** and no held gaps (§4.3). Assumptions listed.
- Tier is not a readiness item: `tierFor` derives it from size through the project's routing `sizeTiers` (default S → `fast`, M and L → `strong`; ADR-0050, ADR-0232); `overrides.tier` pins one (ADR-0062). The stored routing config picks each tier's route, Sonnet and Opus by default (`resolveRoute`, AI-238).
- Per-project policy may allow "proceed on documented assumptions" for S tasks only; default is **require Andy's answers**. Overnight runs (ADR-0049) answer everything before launch; later gaps: night assumptions; failures stop dependants.
- **Epics** need only a stated intent and no open questions (no criteria or size).
- Checked in `packages/domain` (`checkDor`); `dorStatus` is computed on every change, never set by callers.

### 4.3 Refinement and questions
- Backlog has **Ideas** (no agent spend) and **Up next**; entering Up next starts refinement (ADR-0075). The agent drafts, sends back or splits the ticket. Each gap is rated; the control plane makes it a question only if the agent is unsure or a wrong guess is costly to reverse, else an assumption Andy can promote. Zero questions is fine; at most 3 open per ticket, `dailyQuestionCap` per project per 24 hours. A costly gap past a cap is **held** (ADR-0087): the ticket stays in Up next, in Needs-you, until Andy accepts it or it is asked at the first dispatch event the caps allow (no timer).
- Refine also scores the ticket (AI-37): `risk` and `confidence`, each with a one-line reason, by the rubric in `platform/procedures/refine.md`. Filled only when empty; optional, never part of the DoR; the dispatcher ignores them. `startScore` is the one label board and MCP share; sorting Ready by score (`?sort=score`: size, risk, confidence) writes no rank.
- Questions are **structured records** (§5 Question) Andy can answer without the ticket: a question line, context, options with consequences, a recommendation (AI-73); refine output without them fails. Andy answers in the UI, MCP or the `/inbox` skill.
- Answering re-checks the DoR; the last answer moves an Up-next ticket that meets it to Ready (`system`, `ifUpdatedAt`).
- As built (refine dispatch): [`history/workflow-as-built.md`](history/workflow-as-built.md).

### 4.4 Epics
- Ticket types (Epic / Feature / Chore / Bug, ADR-0058) + **child tickets** (`parent_id`).
- Epic breakdown (AI-383, ADR-0155): for a top-level epic in an approved milestone, one direct Claude turn (`epic-chat`, AI-527, ADR-0205; chat off: a read-only `plan-epic` agent task) drafts up to 30 child tickets as a proposal (AI-472; was 12), led by an overview of the epic: what, why, how (AI-636); a bigger epic proposes up to 5 split epics (title, outcome), each created on the same milestone if Andy keeps it on approval (AI-638). Approved, they get `blockedBy` set to sibling keys and go on (AI-639; opt-out keeps them in Ideas): Ready when they meet the Definition of Ready, else Up next. A milestone interview's accepted stories go on the same way; sent back, the redraft starts at once with Andy's note. Open decisions (up to 10, required or optional) are asked as questions on the epic; answering the last required one redrafts with the answers (AI-481, ADR-0191). Every drafting step (breakdown, plan, brief, refine of an epic's child) carries all earlier rounds' answers as settled decisions (AI-559); an accepted milestone interview's answers are kept on the milestone and carried into its epics' breakdowns (AI-576). Caps: one draft per epic in flight; none in all, since Andy starts each.
- A finished milestone has no review of its own (AI-770, ADR-0271, superseding ADR-0200's milestone-end review): the next weekly reviews name it in their input and cover what it shipped; it holds nothing.
- Weekly reviews (AI-588, ADR-0221): the control plane starts one read-only review task per project, type and week (architecture, design, product), on by default everywhere; results land in the system review record (ADR-0218). Caps: 2 starts per type a week, 5 per pass, 80 turns. Then a weekly summary per project (AI-593, ADR-0230): one capped chat turn once the week's runs landed.
- Epic refinement (built) produces child tickets with `blockedBy`: each an end-to-end change, independently mergeable behind flags; no long-lived branches. Exception: an **overnight run** (ADR-0049) merges child tickets into `epic/<key>`, one PR for Andy next morning; AI-122 builds on it, AI-124 merges there (ADR-0107), AI-125 posts the morning report on the epic. The `epic` merge mode (ADR-0124, AI-216) does the same by day: a child ticket builds on `epic/<key>` (made from the default branch's tip if missing), its clean PR merges there through the same path and it is Done; when the epic's last open child ticket is Done, one PR `epic/<key>` → default branch opens for Andy. A ticket with no epic builds on the default branch and waits for Andy, as in `manual`. Epic-branch merges skip the default branch's merge queue (AI-110): they never change the default branch.
- **Just-in-time re-planning** (built, M4.6): dispatch re-runs plans older than a blocker's Done.
- **Blocker Done wakes dependents** (AI-96, AI-679): a ticket reaching Done, by a move or its merged PR, runs the dispatcher of every project with a Ready ticket it blocks, its own included.
- **In progress means a build started** (AI-679): an agent's ticket enters In progress only when its build task starts; a hand move Ready → In progress is refused with the way to start it (Andy's own tickets, and forced moves, still move by hand).
- Epic status, cost and progress roll up; an epic's overrides cascade to its child tickets.
- **An epic's stage follows its tickets** (AI-404, ADR-0164): stored, and kept in step by a tracker wrapper on every ticket write that changes a child's stage, parent, archived flag or type. Over its non-Cancelled children (archived ones count): none or all in Backlog → Backlog (not started); any past Backlog → In progress; all Done → Done, or Ready for review ("waiting for your check") while `needsCheck` is on, until the owner moves it to Done. Child epics roll up level by level (≤ 5). One sync reads the epic and its children's counts per stage (aggregations, not tickets); a sync that still fails flags the epic Needs-you. Only the owner sets `needsCheck`. `move` refuses an epic, forced or not, except the owner closing a waiting one and reopening a Cancelled one; refine never moves one. Epics are left out of board lanes and per-stage counts. Existing data: the idempotent fix-up (runbook `epic-state-fixup.md`).

### 4.5 Review gate (v1.x: rules only)
Detail: [`review-gate.md`](review-gate.md).

### 4.6 Environments and release
- **Deploy kind** (ADR-0114), a project setting: `none` (default: no deploy, merge → Done) or `cloud-run`; other kinds (a static site) are later tickets.
- **Release contract** every kind meets: `deploy.yml` (push to `main` → first environment) and `release.yml` (`workflow_dispatch`: `action`, `environment`, `digest`, `revision`, `request`), each reporting its Deployment (environment, sha, digest, revision, url, status) over the Actions OIDC callback. Promote and rollback (owner, UI or MCP) dispatch it; the API holds no cloud credential.
- `cloud-run` kind: `environments` `prod-only` (`<app>-prod` + PR previews; default) or `dev-and-prod`; builds once and promotes the **same image digest** with the safe-deploy action; rollback pins an earlier revision.
- On merge: deploy to the first environment → one health check of `/health` by the control plane (failed: handled as a failed deploy, ADR-0270) → tickets with no criterion marked as visible without sign-in: Done, deployed, not verified → one `verify` agent task for the other Verifying tickets the deployed commit contains, with only their marked criteria (AI-188, ADR-0159: read-only, WebFetch of the deployed host only; held at caps, quota or pause and retried when a task ends) → pass: Done (verified); nothing checked: Done, deployed, not verified (ADR-0239); fail: In progress + Needs-you with the evidence. A failed deploy sends its tickets back the same way; the next good deploy containing their merged PR re-verifies them (AI-628). With builds and auto-build on and no pause, a failed ticket an agent builds instead goes on to Ready, unflagged, for a fix build whose prompt carries the evidence as untrusted data; 2 per ticket, then Needs-you (AI-458, ADR-0184).
- Deploys are recorded (DORA); release notes from merged PRs' notes.
- Agent write policy: dev writes per project policy; prod read-only.
