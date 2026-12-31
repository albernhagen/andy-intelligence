# Runbook: connect GitHub and register projects

**Applies run in GitHub** once `pnpm apply-env` has run ([terraform-apply.md](terraform-apply.md), ADR-0658): put a changed value in your local `terraform.tfvars`, run `pnpm apply-env` again to copy it, and let it run the workflow, instead of the local `terraform apply` below for `infra/control-plane`.

How Andy connects the control plane to GitHub from the UI, installs the App on repos and registers project #1 (ADR-0041: GitHub App credentials and webhook intake, amended by ADR-0043: GitHub App setup from the UI). Done once per control plane; §6 covers rotation.

You never handle the App's private key or webhook secret: GitHub hands them to the API, which writes them to Secret Manager.

The App's URLs come from `PUBLIC_URL` (`https://ai.andybernhagen.com`, ADR-0044). If you connected before the custom domain, change the App's Homepage, Setup and Webhook URLs by hand (runbook `custom-domain.md` §6).

| App                                                      | Permissions                                                                                                                                                       | Webhook events                                                   | Credentials                                                                                            |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Control plane (default name `andy-intelligence-control`) | read: metadata, Dependabot alerts (§9) · write: contents, pull requests, checks (§13), actions (agent tasks, [`agent-runs.md`](agent-runs.md) §1), workflows (§7) | `pull_request`, `check_run`, `workflow_run` → `/webhooks/github` | Secret Manager (`github-app-private-key`, `github-webhook-secret`); IDs in Firestore `config/codeHost` |

## 1. Apply Terraform (`infra/control-plane`)

**Skip if already applied** (a plan shows `No changes`). Creates two secret containers, the runtime's read and add-version access to them, and the TTL policy for `codeHostEvents`; without them Connect fails with a Secret Manager permission error.

```sh
cd infra/control-plane
terraform plan -out=cp.tfplan
terraform apply cp.tfplan
```

- From scratch: 7 to add.
- If you already applied the M1.5 version (5 adds): **2 to add, 0 to change, 0 to destroy** (`google_secret_manager_secret_iam_member.runtime_adds_github_versions["github-app-private-key"]`, `…["github-webhook-secret"]`).

Merge and deploy the code before step 2.

## 2. Connect GitHub (UI)

1. Open the control plane → **GitHub** (top nav) → keep or change the App name → **Connect GitHub**. The name must be unique on GitHub and can't match an existing user or organization (`andy-intelligence` is taken, so the default is `andy-intelligence-control`).
2. On GitHub: **Create GitHub App for albernhagen**.
3. GitHub sends you back to `/settings/github/callback`; the page connects and shows "Connected as …". Use the same browser tab throughout: the check that the callback is yours lives in that tab.

If the name is taken or reserved, GitHub says so on its page: go back, change the name and click Connect again (a fresh state each time).

## 3. Install the App on repos

On Settings → GitHub: **Install on repos** → **Only select repositories** → `andy-intelligence` (and any project repo later) → Install. GitHub returns you to the settings page; reload to see the repo under "Installed on".

## 4. Register project #1

UI → picker → Add project (`/projects/new`): pick `albernhagen/andy-intelligence` in GitHub repo (Name and Key fill in; check `andy-intelligence` / `AI`) → Create project.

- `422 … not found, GitHub isn't connected, or the GitHub App isn't installed` → step 2 or 3.
- `409 … already belongs to project` → registered already.

## 5. M1.5 / M1.19 "Done when"

1. Open any PR on `andy-intelligence`. Within a minute, Firestore → `codeHostEvents` has documents for `pull_request` and `check_run` / `workflow_run` with `projectId: "ai"`. Logs: `gcloud logging read 'jsonPayload.component="github-webhook"' --limit 20 --project andy-intelligence-512400`.
2. **Replay is a no-op:** GitHub → Settings → Developer settings → GitHub Apps → the App → Advanced → Recent deliveries → a `pull_request` delivery → **Redeliver** → `200 {"result":"duplicate"}`; the document is unchanged.
3. **Repo token for the system review:** `gh workflow run system-security-review.yml --repo albernhagen/andy-intelligence -f token_check=true`. Only the `token-check` job runs (no agent, no Claude quota, no PR): it gets a token from the control plane, lists the repos it reaches (must be `andy-intelligence` only), and revokes it. Pass = notice "Repo token issued … used and revoked". The real `publish` path (PR from `<app-slug>[bot]` whose checks start without an approval banner) runs on the next review with a threat-model change. Logs: `jsonPayload.component="github-token"`.
4. Firestore adapter suites (Java 21+, see `mcp-connector.md` §1b): `pnpm test:firestore`.
5. Optional, `CodeHost` contract against real GitHub (puts the key on disk briefly; mints one real token):

```sh
gcloud secrets versions access latest --secret github-app-private-key --project andy-intelligence-512400 > /tmp/app.pem
GITHUB_APP_ID=<App ID> GITHUB_APP_SLUG=<slug> GITHUB_APP_PRIVATE_KEY_FILE=/tmp/app.pem \
  GITHUB_CONTRACT_REPO=albernhagen/andy-intelligence pnpm vitest run --project github
rm /tmp/app.pem
```

App ID and slug: Firestore `config/codeHost`, or Settings → GitHub.

## 6. Rotate

New versions take effect within 5 minutes (the API's cache); no redeploy.

| What                      | How                                                                                                                                                                                                                                                                                                                 |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Private key               | App settings → **Generate a private key** → `gcloud secrets versions add github-app-private-key --data-file=<downloaded .pem> --project andy-intelligence-512400` → delete the file → after 5 minutes delete the old key in App settings → `gcloud secrets versions disable <old> --secret github-app-private-key`. |
| Webhook secret            | `openssl rand -hex 32 \| tr -d '\n' \| pbcopy`, then `pbpaste \| gcloud secrets versions add github-webhook-secret --data-file=-` → paste into App settings → Webhook secret → clear the clipboard (`pbcopy < /dev/null`). Deliveries in the next 5 minutes may fail; redeliver them.                               |
| Start over with a new App | Delete the App on GitHub, delete Firestore `config/codeHost`, wait 5 minutes, then step 2.                                                                                                                                                                                                                          |

## 7. Grant the `workflows` permission (ADR-0116)

Andy, 2026-11-26. Lets GitHub accept the App's merges of PRs that edit `.github/workflows/**` (Dependabot Actions bumps), and lets baseline update PRs write managed workflows (ADR-0202). Code still keeps those PRs for you until AI-164: Dependency agent: verify GitHub Actions pin SHAs ships.

1. GitHub → your avatar → **Settings** → **Developer settings** → **GitHub Apps** → `andy-intelligence-control` → **Edit**.
2. **Permissions & events** → **Repository permissions** → **Workflows** → **Access: Read and write** → **Save changes**.
3. Accept it on each installation: GitHub → **Settings** → **Applications** → **Installed GitHub Apps** → `andy-intelligence-control` → **Configure** → the banner about updated permissions → **Review request** → **Accept new permissions**. Until accepted, that installation's tokens don't have it. One installation covers every repo it lists.
4. Check: the same Configure page lists "Read and write access to … workflows".

Reconnecting GitHub from the UI (§2) asks for `workflows` too (`APP_PERMISSIONS`, AI-520). If an installation hasn't accepted it, its baseline update PRs fail with a 403 in the logs (`component="baseline-drift"`): accept the new permission on that installation. To revoke, set Workflows back to **No access**.

## 8. Grant the settings permissions (ADR-0173)

Andy, 2026-12-01. Lets the App apply the baseline GitHub settings to every managed repo when a CLI release is tagged (AI-429), set up a new repo when its baseline PR merges: settings plus the `agent` environment, main only (AI-564, ADR-0216), and the four environments Terraform waits in, with you as the approver (AI-1483, ADR-0734), and re-apply a managed repo's settings when its baseline update PR merges (AI-577). You never run `apply` or `token` per repo. Code writes only the baseline's settings paths (`assertSettingWrite`) and never touches andy-intelligence's own settings.

1. GitHub → your avatar → **Settings** → **Developer settings** → **GitHub Apps** → `andy-intelligence-control` → **Edit** → **Permissions & events** → **Repository permissions**:
   - **Administration** → **Read and write**
   - **Issues** → **Read and write** (labels)
   - **Code scanning alerts** → **Read and write** (default setup)
2. **Save changes**, then accept on the installation as in §7 step 3.
3. Check: after a new repo's baseline PR merges, its setup steps read done (or Needs-you shows "New repo setup not finished" with the reason). The next release's Cloud Logging line `jsonPayload.message="settings rollout done"` lists each repo as `applied`. Until accepted, each project gets one Needs-you ticket "Platform GitHub settings not applied" (403); its note names the Administration permission and links the installations page. A 403 or 429 that names GitHub's API limit is not this: the App retries on its own after GitHub's reset (AI-966, see `docs/features/project-baseline.md`), and the ticket appears only if 5 tries all hit the limit.

To revoke, set the three back to **No access**; repos then need `apply` with your login again.

## 9. Grant "Dependabot alerts: read" (AI-498)

Lets Needs-you list open high and critical Dependabot alerts on every project repo. Read-only; nothing is written. Until granted, Needs-you shows each repo under "Security alerts" as "Can't read … security alerts". Apps made by Connect GitHub after AI-498 ask for it already.

1. GitHub → your avatar → **Settings** → **Developer settings** → **GitHub Apps** → `andy-intelligence-control` → **Edit** → **Permissions & events** → **Repository permissions** → **Dependabot alerts** → **Read-only** → **Save changes**.
2. Accept it on the installation as in §7 step 3.
3. Check: Needs-you's "Can't read" rows go within 15 minutes (each repo's read is cached that long).

Also needs Dependabot alerts on in each repo (Settings → Code security; runbook `security-review.md`). To revoke, set it back to **No access**.

## 10. Grant Secrets and Environments write (ADR-0212)

Lets the control plane write the Claude token (`CLAUDE_CODE_OAUTH_TOKEN`) to each managed repo and its `agent` environment, so Add project has no `token` step (AI-565). Code writes only that one secret name, and only to repos that belong to a project (not andy-intelligence itself). It can't read a secret's value back; GitHub never returns one.

1. GitHub → your avatar → **Settings** → **Developer settings** → **GitHub Apps** → `andy-intelligence-control` → **Edit** → **Permissions & events** → **Repository permissions**:
   - **Secrets** → **Read and write**
   - **Environments** → **Read and write**
2. **Save changes**, then accept on the installation as in §7 step 3.
3. Check: a project's Setup page shows "Repo secret CLAUDE_CODE_OAUTH_TOKEN set" as read, not "can't read".

To revoke, set both back to **No access**; repos then need `token` with your login again.

## 11. Store the Claude token (ADR-0212)

Once, then on every token rotation. The control plane writes it to every project repo within 30 minutes (job `agent-token-sync`), and rewrites them all when you add a new version. Never paste the token into chat or the web app.

1. Apply `infra/control-plane` if this PR's resources aren't there yet (§1; expected counts in the PR).
2. On your Mac, from the Keychain item `onboard` keeps (no token on screen):

   ```bash
   security find-generic-password -s andy-baseline -a CLAUDE_CODE_OAUTH_TOKEN -w | tr -d '\n' | gcloud secrets versions add claude-code-oauth-token --data-file=- --project andy-intelligence-512400
   ```

   No Keychain item: run `claude setup-token`, copy the token, then `pbpaste | tr -d '\n' | gcloud secrets versions add claude-code-oauth-token --data-file=- --project andy-intelligence-512400` and clear the clipboard (`pbcopy < /dev/null`).

3. Check after 30 minutes: Cloud Logging `jsonPayload.component="agent-token-sync"` shows `agent token sync done` with each repo `written`; a project's Setup page shows both token steps done.
4. Rotating: add a new version the same way, wait for the next sync, then disable the old one (`gcloud secrets versions disable <old> --secret claude-code-oauth-token --project andy-intelligence-512400`).

A refusal (403) shows on the project's Setup page with a link to §10.

## 12. Image scan findings need Actions read (AI-618)

Needs-you reads main's container image scan findings from its `image-scan-packages` artifact (ADR-0226). The App's Actions **read and write** grant (agent runs, [`agent-runs.md`](agent-runs.md) §1) covers it: nothing to do on an App that runs agent tasks. Only if Needs-you shows "Can't read … image scan findings: the GitHub App lacks \"Actions: read\"":

1. GitHub → your avatar → **Settings** → **Developer settings** → **GitHub Apps** → `andy-intelligence-control` → **Edit** → **Permissions & events** → **Repository permissions** → **Actions** → **Read and write** → **Save changes**.
2. Accept it on the installation (as §7 step 3).
3. Check: the row goes within a minute.

## 13. Grant Checks write for the `task-evals` check (AI-885)

The control plane posts a `task-evals` check on each ready platform PR (ADR-0401, [`task-evals.md`](../features/task-evals.md)). It needs **Checks: Read and write**; with read only, each post fails with a `403` in the logs (`component="task-evals"`, message "task-evals check not posted") and the eval run carries on.

1. GitHub → your avatar → **Settings** → **Developer settings** → **GitHub Apps** → `andy-intelligence-control` → **Edit** → **Permissions & events** → **Repository permissions** → **Checks** → **Read and write** → **Save changes**.
2. Accept it on the installation (as §7 step 3).
3. Check: push to a ready platform PR; its checks list shows `task-evals`.
4. Then, if wanted, require `task-evals` on `main` (branch rules): every ready PR gets it, as "not an agent tool change" when it changes no harness file. A draft PR has none until it is marked ready. Pin the required check's source to `andy-intelligence-control` (the rule's "expected source" app, not "any source"), so a workflow job named `task-evals` can't satisfy it.

## 14. Secrets check: Deployments write and the protection rule event (AI-1113)

The control plane decides whether a workflow job may read a gated environment's secrets (ADR-0596): it approves only runs whose PR changes no protected path. Nothing names a gated environment until AI-1114, so granting this changes no run yet.

1. Open [the App's permissions](https://github.com/settings/apps/andy-intelligence-control/permissions) (GitHub → avatar → **Settings** → **Developer settings** → **GitHub Apps** → `andy-intelligence-control` → **Edit** → **Permissions & events**).
2. **Repository permissions** → **Deployments** → **Read and write**.
3. **Subscribe to events** → tick **Deployment protection rule**. **Save changes**.
4. Accept the new permission on the installation (as §7 step 3).
5. Check: repo → **Settings** → **Environments** → any environment → **Deployment protection rules** lists `andy-intelligence-control` as an app you can enable.
6. AI-1273: managed repos get the App enabled on `agent` and `review` (and `preview-check` where it exists, AI-1311) at their next platform files merge, and an empty `preview` environment with the App as its rule (AI-1299). Nothing to do by hand there; a rule you add to `preview` stays. On a plan without custom rules the setup logs `secrets check rule unsupported` and finishes the rest. This repo is set up by hand (the App never writes its own settings): **Settings** → **Environments** → `agent` → **Deployment protection rules** → tick `andy-intelligence-control` → **Save protection rules**; then the same on `review` and, if it exists, `preview-check` (or `pnpm claude-token`, `agent-environment.md`). Check: the next PR's `security-review` job shows "Andy Intelligence secrets check" on its run page.

To revoke, untick the App on each environment first, then set Deployments back to **No access** and untick the event. A job in an environment that still lists the App waits until GitHub times it out (30 days). If the control plane misses a delivery, the sweep (AI-1276) answers the run within 30 minutes of it waiting 10, while the token sync job runs; to answer at once, redeliver it from the App's **Advanced** → **Recent Deliveries**.

## 15. Read what a stored ETag cache would save (AI-1513)

Run once, at least a day after the counts deploy. It reads one busy day of logs and changes nothing. Set `DAY` to that day (UTC).

```bash
DAY=2027-01-05
gcloud logging read "jsonPayload.component=\"github-calls\" AND jsonPayload.message=\"github calls\" AND timestamp>=\"${DAY}T00:00:00Z\" AND timestamp<=\"${DAY}T23:59:59Z\"" \
  --project andy-intelligence-512400 --limit 200000 --format json |
  jq 'map(.jsonPayload) | {quotaCalls: (map(select(.caller | endswith("(app key)") | not) | .calls - .notModified - .refused) | add), coldReads: (map(.coldReads // 0) | add), oldTokenReads: (map(.oldTokenReads // 0) | add), oldTokenNotModified: (map(.oldTokenNotModified // 0) | add)}'
```

- `oldTokenNotModified` is 0 and `oldTokenReads` is in the hundreds: GitHub doesn't honour an ETag got with another token. A restart always gets a new token, so a stored cache saves **0 calls**. Don't build it.
- Otherwise the most it saves is `coldReads × oldTokenNotModified ÷ oldTokenReads` calls a day. It is an upper bound: `coldReads` includes reads no server ever made (a new PR, a new commit's checks). Under 10% of `quotaCalls` (calls that used the hourly limit: no 304s, calls refused here or calls with the App's own key): don't build it.
- `oldTokenReads` near 0: no server lived past one token (an hour), so that day says nothing. Try a busier one.

## Troubleshooting

| Symptom                                                               | Fix                                                                                                                                                   |
| --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Callback page: "This link didn't come from your Connect GitHub click" | Started in another tab or the page was reloaded after connecting. Go to Settings → GitHub; if not connected, start again. Codes expire after an hour. |
| Callback: "GitHub rejected the code"                                  | Code expired or used. Delete the half-made App on GitHub (Developer settings → GitHub Apps) and start again.                                          |
| `403` / `500` from Secret Manager when connecting                     | Step 1 not applied (`runtime_adds_github_versions`).                                                                                                  |
| Deliveries show `503 GitHub is not connected`                         | Step 2 not done, or within 10 s of connecting. Redeliver.                                                                                             |
| Deliveries show `401 invalid signature`                               | Webhook secret mismatch (§6 webhook secret row).                                                                                                      |
| Deliveries show `202 ignored, reason repo`                            | Repo not registered (§4), or registered < 60 s ago.                                                                                                   |
| Deliveries show `429`                                                 | Signed-delivery cap hit (300/minute per instance; unsigned requests don't count). Redeliver later. GitHub doesn't retry on its own.                   |
| System review `publish`: "Control plane refused a repo token"         | `403 forbidden`: workflow or branch isn't in `TOKEN_POLICY` (`apps/api/src/github/token.ts`). `403 … not installed`: §3. `503`: §2.                   |
