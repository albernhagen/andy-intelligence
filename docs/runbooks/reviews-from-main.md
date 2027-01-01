# Make the reviews started from `main` the required ones

AI-1520 (ADR-0784). A repo is switched when its live branch rules name the control plane's App as the source of both `security-review` and `adversarial-review`. Nothing is switched today. Switching is yours to do: it changes branch rules.

The rules come from one file, `platform/baseline/github/ruleset-main.json`, and these two checks can't be kept local. So change that file, never the rules by hand: the next apply would put GitHub Actions back as the source, and with the old workflows off, every PR would wait for two checks nobody posts. The file is shared: each managed project switches when its next platform files PR merges.

## Before

- The files that decide a pass are on the paths only you merge (AI-1564: add the review files to them; ADR-0784 lists the files).
- A failed review from `main` starts a fix task (AI-1531: let the fix loop act on those reviews). Without it you handle each one by hand.
- AI-1581 (close the security gaps in reviews from `main`) is done: it covers every medium and low finding of PR #1399's security review, such as a draft's pass that GitHub still accepts just after "Ready for review", and code the reviewers can't see.
- Every repo that follows the file is public and has `.github/workflows/review-dispatch.yml` on `main`. In any other, both checks fail on every PR.
- The App posted a check in that repo in the last week (`task-evals` or a `-main` review): GitHub accepts an app as a source only then.

## Switch

1. In one PR, set `integration_id` of `security-review` and `adversarial-review` in `ruleset-main.json` to the App's id (`release_tag_app_id` in `source-only.json`), and pin a newer baseline CLI tag, as `scripts/cli-pin.test.mjs` asks. Merge it.
2. Apply the ruleset to this repo: [`onboard-a-repo.md`](onboard-a-repo.md) §1a. Managed projects get it with their platform files PR.
3. Check the live source of both, in each repo. Both lines must show the App's id:

   ```sh
   gh api repos/<owner>/<repo>/rules/branches/main --jq '.[] | select(.type == "required_status_checks") | .parameters.required_status_checks[] | select(.context | test("^(security|adversarial)-review$")) | "\(.context) \(.integration_id)"'
   ```

4. Only then disable the old workflows in that repo, so no push is reviewed twice:

   ```sh
   for w in security-review.yml adversarial-review.yml adversarial-review-rerun.yml; do gh workflow disable "$w" --repo <owner>/<repo>; done
   ```

   Don't set them to Off in Settings → Platform files: that drops their checks from the rules.

Open PRs get their reviews within 30 minutes, 10 per sweep.

## Switch back

Reverse order, so a PR always has someone posting its checks:

1. Enable the workflows: the loop above with `enable`.
2. Put `15368` (GitHub Actions) back for both checks in `ruleset-main.json`, pin a newer CLI tag again, merge, apply, and check as in step 3.
3. Push to each open PR: the old workflows review only new commits. A PR the App already reviewed can still wait for your merge.

## When every PR waits

- **Both checks are missing:** the rules name the App but the reviews don't start, or the rules went back to GitHub Actions while the workflows are off. Run the command in step 3, then fix the side that is wrong.
- **Both checks fail with "can't be started":** the repo is private, or `review-dispatch.yml` isn't on `main`.
- **Logs:** Cloud Logging, `jsonPayload.component="review-dispatch"`.
