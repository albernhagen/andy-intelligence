# 2026-12-10: Review a change before its first push (AI-724)

**Measured (Dec 7 15:00 to Dec 10 04:00 UTC):** of 72 PRs with a finished adversarial review, the first run failed on 41 (57%) and at least one run failed on 47 (65%). The process review counted 56 of 81 merged PRs failing at least once and 3.6 pushes per PR; every push re-runs each PR workflow.

**Change:** sessions (`ship-pr.md` step 6) and build tasks (`build.md` step 5) review their own diff by the adversarial and security review procedures before the first push, fix blockers and should-fixes, and count them in How verified (build results: `selfReview`). Managed repos get `docs/pre-push-review.md` and an AGENTS.md line by catch-up `agent-rules-pre-push-review`; their build tasks get it at once.

**Next:** re-run the query in `docs/features/pre-push-review.md` a week after merge and compare with 57% and 65%.
