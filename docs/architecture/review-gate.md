# andy-intelligence — Review gate (v1.x: rules only)

§4.5 body moved unchanged from [workflow.md](workflow.md) (AI-221).

- **Hard vetoes → Andy reviews:** protected paths (CODEOWNERS: auth, payments, migrations, infra), dependency changes, CI not green, new behavior without new tests, no verification output in the run summary (ADR-0040), diff > N lines, any agent-raised concern.
- **Otherwise:** the gate merges an agent PR only when `mergeVerdict` (`packages/domain/src/merge-verdict.ts`, AI-215) says so under the ticket's merge mode (ADR-0124; the project's saved mode, or a stricter ticket or epic override): every required check and both review agents passed, the head contains the latest default branch (the product's check; GitHub doesn't require up-to-date branches, and the merge queue syncs before each merge: ADR-0144, below), labels read with no `review-accepted` / `security-accepted`, no open blocker, should-fix, high or critical finding (the review checks fail on each, ADR-0134; a findings store, when wired, is read too), no kept path (`merge-paths.ts`, every mode), in `low-risk`, no high-risk path, and the default branch not red (`main_red`: a required check failed on its tip; still running is not red; ADR-0154), unless the PR fixes it (contains main's tip and passes every red check on its head: AI-596, ADR-0219). Any fact it can't read means wait. No mode saved: nothing merges (ADR-0134). The mode and verdict are recorded on the Run.
- **Built (M1.8: Build + gate):** vetoes for no verification output, protected or tooling path, and a required or review check not passing; diff size and new-behaviour-without-tests are a follow-up. Facts: the host's PR and check webhooks, never PR text. `wouldAutoMerge` is the gate's own answer, recorded with `gateReasons` under every policy; the policy only decides whether to merge. Merge: squash with the App token, pinned to the assessed head, one attempt per head; a failure flags the ticket; no merge while a sync is pending (`sync_pending`). Outcome and metrics come from the close webhook, on the Run.
- **Dependabot** (ADR-0042): npm patches and 1.0+ minors auto-merge once checks pass, deploying with Andy's next merge; the rest go to Andy. CODEOWNERS lists only the kept paths (ADR-0124, AI-217): they are protected paths above, and the gate refuses them in code (`KEPT_PATHS`); `protect-main`'s code-owner review does not stop a merge here (AI-380, R23); other PRs request no review.
- **Adversarial review** on every PR (ADR-0026): a fresh reviewer session looks for reasons not to merge, each finding with a concrete failing scenario. Three passes: bugs and logic, plus (from M1.8: Build + gate) compliance with the ticket's acceptance criteria and approved plan; nits capped at 5 (ADR-0040). The implementer answers every finding. An unresolved `blocker` or `should-fix` fails the check unless Andy labels `review-accepted` (should-fix since ADR-0134). From M9 the reviewer is a different vendor than the implementer.
- Security review on every PR (§9.1). A high/critical security finding is a hard veto unless Andy marks it `security-accepted`.

## Reviewer seam (AI-361)

What any reviewer, ours or a hosted one, must post for `mergeVerdict` to count it. From the code on 2026-11-23; each row names its source so drift can be checked.

| The gate reads | Exactly | Source |
| --- | --- | --- |
| Two check runs on the head | `adversarial-review` and `security-review`, required on every PR even if the branch rules omit them | `packages/domain/src/gate.ts` `REVIEW_CHECKS` |
| Reporter | The GitHub App (`sourceId`) the branch rules name for that check, else for other checks; another reporter's check of that name is ignored | `gate.ts` `assessChecks` |
| Pass | `completed` + `success` only; `neutral`, `skipped` or missing is not a pass | `gate.ts` `reviewPasses` |
| Labels | `review-accepted` or `security-accepted` → `wait` (`accepted_label`): Andy's merge, never the gate's | `packages/domain/src/merge-verdict.ts` `ACCEPTED_LABELS` |
| Stored findings | Open findings for this repo, PR and head SHA → `wait`; a failed or cut-short read → `wait` | `merge-verdict.ts` `openFindingsOn`; `gate-service.ts` `openFindings` |

**Severity words.** Each check fails on its blocking words, so a passing check means a clean PR (ADR-0134); the gate's `OPEN_FINDING_SEVERITIES` is their union. Any other word makes the output invalid: "not reviewed", which fails (`parseFindings`).

| Check | Words | Blocking | Source |
| --- | --- | --- | --- |
| `adversarial-review` | `blocker`, `should-fix`, `question` | `blocker`, `should-fix` | `scripts/review-gate.mjs` `ROLES`; `platform/procedures/adversarial-review.schema.json` |
| `security-review` | `critical`, `high`, `medium`, `low`, `info` | `critical`, `high` | `ROLES`; `security-review.schema.json` |

**Where findings live.**

- **Sticky PR comment** per check, by `github-actions[bot]`, starting `<!-- adversarial-review -->` or `<!-- security-review -->`. Only a completed review adds `<!-- reviewed-sha: <40-hex head> -->`, so the next incremental review never skips unreviewed commits (`review-gate.mjs` `evaluate`, `platform/actions/agent-review-finish`); the carry-forward over an App base-branch merge reads it (`scripts/review-carry.mjs`, ADR-0140). The gate never reads comments.
- **Findings store**: `POST /review/findings` with the job's Actions OIDC token, whose `workflow_ref` must be `.github/workflows/(security|adversarial)-review.yml@refs/pull/<n>/merge`; body: head SHA plus each finding's severity, kind, title, file (`apps/api/src/review-findings.ts`, `scripts/review-findings.mjs`, ADR-0097). Wired in production (`apps/api/src/main.ts`).

**Accepted labels** pass their check without re-running the agent (⚠️ in the comment) and are removed on the next push (`platform/actions/agent-review-prepare`); `mergeVerdict` still waits.

**Modes** (ADR-0140): skipped by design (docs-only, draft, Dependabot) passes; should have run and didn't fails unless labelled; forks pass only with the label.

**A hosted reviewer** must report both check names from the trusted reporter, `success` only with no blocking word open on that head, and honour the labels. Using the findings store needs a new caller in `reviewCaller`.

**Frozen, no new features** (`docs/build-log/2026-11-23-review-outcome.md`): `scripts/coordinator/`. Worker sessions rely on Auto-fix for CI failures, conflicts and comments, so more PR babysitting would duplicate it; bug fixes still land. **Revisit a hosted reviewer** only when one is open to a personal account, comparing it with these reviews on ten real PRs.

## Merge queue (AI-110)

Every control-plane merge into a default branch goes through the repo's merge queue (ADR-0150, `packages/domain/src/merge-queue.ts`): the gate's merges of agent PRs and MCP `merge_pr`'s of session PRs.

- **Joins:** a PR whose verdict is `merge`, or `wait` for `conflicts_with_default_branch` alone. Under `all-clean` a session PR joins on its own (AI-614, ADR-0223): the webhook offers it when its last required check passes or it is made ready, reopened or relabeled, as `system`, capped at 60 offers per project per hour; dropped if its mode is no longer `all-clean`. Order: oldest first, judged in order; the first one in flight stops the scan; one parked on its sync is passed over until an event about it arrives.
- **Lease:** judging and merging happen under a lease on the repo's `mergeQueues` record (compare-and-set, 90 s, renewed just before the merge call; a lost lease aborts it; an expired lease is taken over), so it holds across instances.
- **Head** (AI-607, ADR-0222): clean → merges at once, pinned to the judged head, **whether or not it contains the latest `main`**; a merge never makes the other PRs sync. GitHub reports a conflict (`mergeable_state: dirty`) → one sync round per head (sync tick for agent PRs, GitHub's update-branch with the App's identity for the rest); then wait for checks and reviews on the new head and re-judge. Two PRs green alone but broken together are caught by `main`'s own checks: the hold and re-run below.
- **Drops:** failed checks, a conflict the update-branch can't merge, 20 PRs per repo, 3 syncs per PR, 60 minutes from first judged → dropped and the ticket flagged (Needs-you). No longer clean → dropped with a ticket comment. Closed → dropped, logged.
- **Held while main is red** (AI-382, ADR-0154): a PR whose verdict waits on `main_red` joins (or keeps its place) and waits: no merge, no sync, no drop; its own 60-minute cap is paused, and the queue judges the next entry, so a fix behind it merges (ADR-0219: a fix's merge doesn't release the hold). The repo's record keeps `mainRed` (since when, failing checks). The first judgement with main not red releases it. Held over 30 minutes: one comment on the queue head's ticket naming the checks, and a `main_red` action on What's next linking main's checks; no Needs-you flag (ADR-0199). Shown in the digest (`merge_held`) and MCP `status` (`mergeHolds`).
- **Re-run once before holding** (AI-595, ADR-0220): the queue first re-runs each failed run of the failing required checks on main's tip (one round per tip, at most 20 checks, stored as `mainRerun` apart from `mainRed`). While it runs, nothing merges onto that tip (`main_rerun`). Red again: held as above. Green: merges go on and one `bug` ticket per check asks to make it deterministic (an open one gets a comment). Refused re-runs aren't recorded; the next check-run event on the tip tries again.
- **Red again starts its fix** (AI-615, ADR-0225, `main-fixes.ts`): once the round settles `failed`, a claimed try (compare-and-set `fixTries`; a failed try retried after 2 min, at most 3) files one `bug` ticket "Fix main: `<check>` is red" (agent worker, size S, check links, plain check names only) in the queue head's project, moves it to Ready and starts its build; the ticket is stored as `mainRerun.fix`. Caps: one per red commit, none while the repo's last fix ticket is open (a comment instead), 3 per repo per rolling 24 hours. Cap or a refused start (other than no free slot) → Needs-you `main_red_fix` with a Start fix build button. A later merge judged onto a tip whose required checks all passed, while the fix is open and its PR not merged → one "Main recovered" comment.
- **Moves on:** webhooks (checks and PR events on the head, main moving; any event once the head is past its hold cap; while held, a check run completed on main's red tip `mainRed.sha`, since main's own checks name no PR) and `merge_pr` calls. Logs: `merge queue enqueue|sync|wait|merge|drop|busy|lease takeover|hold main_red|main_red past cap|release main_red|main re-run|main re-run passed|main re-run failed`.
