# Pre-push review

Before a change's first push, its author reviews its own diff the way the PR's adversarial and security reviews will, and fixes every blocker and should-fix first (AI-724). A workflow check (AI-907) catches unsafe CI workflows. Its simplicity check (AI-825) flags one-caller abstractions, settings nothing sets, logic an existing helper already does, and changes a smaller one could replace. The PR's reviews still judge.

**How it works:** it is a procedure the agent follows, not a CI check. Sessions run it in [`ship-pr.md`](../../platform/procedures/ship-pr.md) step 6 with a fresh reader (a subagent that sees the diff, not the author's reasoning); build tasks on the executor run it in [`build.md`](../../platform/procedures/build.md) step 5 and report `selfReview`, which the build PR's How verified shows. Managed repos get the guide as `docs/pre-push-review.md` and an AGENTS.md line (catch-up `agent-rules-pre-push-review`).

**How to use:** follow [`pre-push-review.md`](../../platform/procedures/pre-push-review.md). To measure it, count PRs whose first adversarial review failed (Dec 7 to 10: 41 of 72, 57%; failed at least once: 47 of 72, 65%), for a window under 1,000 runs:

```sh
for p in $(seq 1 10); do gh api "repos/OWNER/REPO/actions/workflows/adversarial-review.yml/runs?created=FROM..TO&per_page=100&page=$p" --jq '.workflow_runs[]'; done | jq -s '[.[] | select(.conclusion == "success" or .conclusion == "failure") | {pr: (.pull_requests[0].number // .head_branch | tostring), at: .created_at, failed: (.conclusion == "failure")}] | group_by(.pr) | map(sort_by(.at)) | {prs: length, firstRunFailed: map(select(.[0].failed)) | length, everFailed: map(select(any(.[]; .failed))) | length}'
```
