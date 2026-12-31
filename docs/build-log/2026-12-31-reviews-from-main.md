# 2026-12-31: Reviews started from main (AI-1433)

- Andy (Dec 30) approved starting AI-1433 and then AI-1434, so PRs that change workflows get agent reviews and the harmless ones stop waiting for him.
- Both reviews now also run from `main`'s `review-dispatch.yml`, started by the control plane, for this repo only. They post `security-review-main` and `adversarial-review-main` and decide nothing.
- Different from the spike (AI-1367): one record and one run for both reviewers; the agent's job can't post a verdict (three jobs); a lost run is ended after 45 minutes, not 30, since the jobs' own limits add up to 35; the results have their own endpoint, because `POST /review/findings` feeds the merge check; managed repos wait for AI-1434.
- Before AI-1434: compare the two reviews on 20 PRs, and count the hand merges it would have saved.
