# 2027-01-01: Reviews from main can be the required checks (AI-1520)

- The live branch rules are the switch (ADR-0784). When they name the App for both `security-review` and `adversarial-review`, every PR is reviewed from `main` under those names. No repo's rules do that yet.
- What changes now: a review stopped by a cap starts by itself, this repo may start 150 reviews a day, and a `dependabot/` branch that isn't Dependabot's is reviewed.
- One review runs per commit, and its findings and the owner's acceptance hold for every PR with that commit. Switching a repo has a runbook: `docs/runbooks/reviews-from-main.md`.
- Not done here: changing any ruleset, and removing the two current review workflows.
