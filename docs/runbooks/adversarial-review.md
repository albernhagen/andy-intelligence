# Adversarial review — runbook (Andy)

Manual steps for the per-PR adversarial-review agent (ADR-0026: Adversarial PR review, ADR-0037: Review agents share composite actions; adversarial re-reviews are incremental). It runs on the same `CLAUDE_CODE_OAUTH_TOKEN` as the security review (`docs/runbooks/security-review.md` §1), so it uses your subscription quota, not money.

| Term                     | Meaning                                                                                                                                                                                                                                                                                 |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `blocker`                | A finding with a failing scenario that should stop the merge. Fails the `adversarial-review` check; so does an open `should-fix` (ADR-0134).                                                                                                                                            |
| `should-fix`, `question` | Shown in the comment only; the check passes.                                                                                                                                                                                                                                            |
| `review-accepted`        | PR label: Andy accepts the open blockers and should-fix findings. Write why in the PR. Removed automatically on the next push.                                                                                                                                                          |
| `review-deferred`        | PR label only the control App adds (ADR-0481): an agent PR's review fix tasks ran out with 1 to 3 should-fix or question findings left, each now a follow-up ticket in Up next named in the App's PR comment. The check passes on that commit; the next push removes it. Nothing to do. |
| Checks named `…-main`    | Reviews started from `main` (a PR that changes a workflow or review script). Only the repo owner's `review-accepted` or `security-accepted` passes them; taking it off brings the result back (ADR-0759).                                                                               |
| Re-review                | Each push reviews only the new commits plus the open findings, with replies from you and collaborators as context. Only a commit that fixes a blocker clears it; replies can settle questions and should-fix items.                                                                     |

## 1. Label (once)

```sh
gh label create review-accepted --repo albernhagen/andy-intelligence \
  --color D93F0B --description "Andy accepts the adversarial-review blockers (reason in the PR)"
```

## 2. Required check (once, after the M1.11 PR has run)

Settings → Rules → Rulesets → `protect-main` → **Require status checks to pass** → add `adversarial-review`. It appears in the picker only after it has run once.

## 3. Answering findings

Reply on the PR to every finding (ADR-0026): "fixed in `<commit>`" or why not. Then:

- **Fix:** push it; the review re-runs on the new commits and moves fixed items to **Resolved**.
- **Disagree with a `blocker`:** reply with why, then add `review-accepted` with the reason. A reply alone never clears a blocker, because agent replies post under your account and aren't independent evidence.
- **Answer a `question` or `should-fix` without code:** reply, then Actions → the PR's **Adversarial review** run → **Re-run jobs**.

Only comments by the repo owner and collaborators reach the reviewer; anyone else's are dropped.

## 4. Check it works (M1.11 "Done when")

After the M1.11 PR merges (so the procedure comes from `main`):

```sh
git switch -c test/adversarial-review-demo origin/main
cat > packages/domain/src/paging.ts <<'TS'
/** Items on 1-based page `page` of `size` items. */
export function pageOf<T>(items: T[], page: number, size: number): T[] {
  const start = (page - 1) * size;
  return items.slice(start, start + size + 1);
}
TS
git add packages/domain/src/paging.ts
git commit -m "test: planted off-by-one, no test (do not merge)" && git push -u origin HEAD
gh pr create --title "test: adversarial review demo (do not merge)" --body "Planted off-by-one in pageOf."
```

1. **Adversarial review** comments a `blocker` with a scenario like "page 1, size 10 → 11 items", and the check fails.
2. Fix it (`start + size`), add a test, push: the re-review lists it under **Resolved** and the check passes.
3. Plant it again and push, then add `review-accepted`: the check passes without re-running the agent. Push once more: the label is removed.
4. Close the PR and delete the branch.

## Troubleshooting

| Symptom                                     | Cause / fix                                                                                                                                                                                    |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| "skipped" comment, check passes             | Skip by design (draft, Dependabot, docs-only). Review the diff by hand.                                                                                                                        |
| "not reviewed" comment, check fails         | Should have run and didn't (no token, quota, agent error, or an App base-branch merge that changed the PR's diff): push a commit to re-run, or add `review-accepted` with a reason (ADR-0140). |
| Agent PR (`agent/*`) reviewed               | The App may start the reviews on its own agent branches only (ADR-0141); any other bot's run fails "not reviewed".                                                                             |
| "Carried forward from …" note               | The App merged `main` (the merge queue's update-branch) and the PR's own diff was unchanged, so the earlier verdict covers the new head (ADR-0140).                                            |
| Blocker you disagree with keeps coming back | By design: only a fix clears it. Add `review-accepted` and write the reason in the PR.                                                                                                         |
| Review missed changes after a force-push    | A force-push drops the previous review commit, so the next run reviews the whole PR again.                                                                                                     |
