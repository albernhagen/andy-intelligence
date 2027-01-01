# 2027-01-01: A quick runner was refused its instructions (AI-1585)

- MEDI-703's build stopped with `Setup failed`: the context job got `403: this run was not started for the caller`. The control plane records the workflow run's ID only after GitHub's dispatch answers, so the job can ask first. Its failure report, sent later by the same run, was accepted.
- The context job in `claude-executor.yml` now asks again after 2, 4, 8, 16 and 30 s, for that refusal only. The control plane's caller check is unchanged.
