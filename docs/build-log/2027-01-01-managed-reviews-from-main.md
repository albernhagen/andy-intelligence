# 2027-01-01: Managed projects get reviews started from main (AI-1521)

- The review jobs moved to the shared `review-dispatch-run.yml`; `review-dispatch.yml` here and in managed repos only calls it (ADR-0773).
- Managed repos get the file with the next platform files PR. That PR itself adds a workflow, so it isn't reviewed from `main`.
- First live proof in a managed repo: a PR there that edits a comment in a workflow gets `security-review-main` and `adversarial-review-main`.
- A managed repo with these reviews trusts only the control plane's record of them, and its owner's labels count, as here (ADR-0759, ADR-0762). A repo without them keeps its own workflows' reviews.
