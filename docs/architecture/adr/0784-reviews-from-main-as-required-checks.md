---
title: A repo's branch rules decide whether reviews started from main are its required checks
status: proposed (accepted when Andy merges its PR)
date: 2027-01-01
amends: 0715 (its checks were never required, and only some PRs got them), 0759 (labels counted only on PRs that change a review file), 0773 (60 starts a day in every project)
---

# 0784 — Branch rules decide whether reviews from main are the required checks

AI-1520. The control plane can review a PR with code from `main`, which the PR can't change (ADR-0715). Until now only PRs that change a workflow or a review script got that, under the names `security-review-main` and `adversarial-review-main`. Making those checks required would have broken three things. A review with no answer was `neutral`, which [GitHub counts as a pass](https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/collaborating-on-repositories-with-code-quality-features/troubleshooting-required-status-checks). Drafts and Dependabot PRs got no check, so they would wait forever. A review stopped by a cap waited for a push.

## Decision

1. **The live branch rules are the switch.** When they name the control plane's GitHub App as the source of both `security-review` and `adversarial-review` on the default branch, the App reviews every PR into it and posts under those two names. In any other case (GitHub Actions, no source, the App for one of the two, rules that can't be read) today's behaviour stays. There is no setting.
2. **A required check is never `neutral`.** No answer, a lost run, a start that fails and a cap all fail the check and say why. The check's schema refuses `neutral` under the two names.
3. **PRs no review looks at pass, with the reason:** drafts, docs-only changes and Dependabot's own PRs. "Dependabot's own" means its author and every commit are verified as Dependabot's, and GitHub or Dependabot committed each one (a signature proves the committer, not the author). The branch name alone no longer skips a review, in any repo.
4. **A draft's pass never counts for a merge.** The merge check reads it as pending, so a PR marked ready waits for its review even if the webhook was lost.
5. **Forks fail** until the repo's owner adds `security-accepted` and `review-accepted`. In these repos the owner's labels work on every PR, for one commit.
6. **The 30-minute sweep catches up open PRs** (`review-open-pulls.ts`) from the App's own checks: a commit with none, a draft's pass on a ready PR, or a review a cap stopped, at most 10 PRs per repo and sweep, plus every ready PR that still shows a draft's pass. A finished check is never reviewed again, also when the stored record is gone; a missing check beside it then fails and asks for a push. Three reasons (`draft`, `capped`, `retrying`) are kept on the check itself for that.
7. **Caps:** 150 starts per UTC day in this repo, 60 in each managed project. The store keeps 200 records, so a full day is always counted.
8. **Checks belong to a commit, not a PR.** A verdict, a running review or an accepted label counts for every PR with that commit, and a second PR reuses the verdict instead of getting a new review, also when both are updated at once: the ledger's transaction allows one review per commit. The review's text is kept by commit too, so it stays when the reviewed PR moves on. A check that passes by an accepted label says so (`accepted`), and the merge check then leaves every PR with that commit to Andy. A draft posts no pass while another open PR with its commit is ready, and a fork posts no failure over a reviewed commit or a ready PR of this repo.
9. **Each check counts only from its own source.** The merge check, the fix-task check, the last-check check and the merge card no longer take one source for all. A review check the rules don't name must come from the CI checks' source.

## Options considered

- **A project setting for the switch.** Rejected: it could disagree with the branch rules, and then nothing could merge, or the wrong review would decide.
- **Post under both names everywhere.** Rejected: a check named `security-review` from the App beside the one from Actions reads as two answers.
- **Keep cap-stopped reviews in the store as their own records.** Rejected: they would use up the 200 records that count the day's starts.

## Consequences

- No repo's rules name the App today, so the only changes now are: a cap-stopped review starts by itself, this repo's daily cap is 150, and a fake `dependabot/` branch is reviewed.
- Before switching a repo: add the files that decide a pass (`review-required.ts`, `review-open-pulls.ts`, `review-standing.ts`, `review-overrides.ts`, `review-dispatch*.ts`, `review-caps.ts`) to the paths only Andy merges. Until then an agent PR could widen an exemption and merge by itself.
- Switching a repo includes disabling its own two review workflows. Left on, each push is reviewed twice (twice the model quota), and an old failed or skipped run from Actions still counts where checks are read by name only (unowned PRs' fix tasks, packages PRs).
- To switch: change the source of both checks in `platform/baseline/github/ruleset-main.json`, apply it, and only then disable the workflows ([runbook](../../runbooks/reviews-from-main.md)). A rule changed by hand is put back by the next apply, and these checks can't be kept local, so the file switches every repo that follows it. GitHub [offers an app as a source only when it posted a check there recently](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets). Open PRs get their reviews within 30 minutes, 10 per sweep.
- A repo that is private, or has no `review-dispatch.yml` on `main`, can't start these reviews. Naming the App there fails every PR, and the check says so.
- Switching back: an open PR the App already reviewed stays judged by the stored review, so a new commit on it can wait for Andy.
- GitHub itself accepts a draft's pass from "Ready for review" (or from opening a ready PR on a draft's commit) until the running check is posted: normally seconds, and up to 30 minutes when that webhook is lost or its handling fails. Anyone who can mark a PR ready and merge it can use that, agent repo tokens included: [R-AI-1520](../../security/risks/R-AI-1520.md).
- The sweep reads one list per repo and two checks per open PR, every 30 minutes, only where the App is named or a PR was reviewed from `main`.
