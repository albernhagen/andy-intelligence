# 2026-12-31: Infra PRs are planned only after Andy approves (AI-1451)

- First of three pieces of AI-1438 (let builds change Terraform, on a PR only Andy merges); decision in ADR-0720. The last piece, which lets builds edit `infra/`, must not merge before this one is deployed and `pnpm plan-env` has run.
- Approval is GitHub's own Review deployments button in the environment `plan-approval`. The secrets check reads it per run, so a new commit needs a new click.
- Stricter than the ticket: the approver must be the repository's owner, not just any person.
- The merge check ignores the plan's two checks on an infra PR no ticket names, also when a plan ran and failed. A ticket's PR was never held by them. A plan waiting for Andy also no longer hides a required check that never reported.
