# M1.2: Ticket core — runbook (Andy)

What you run by hand for M1.2: Ticket core: one Terraform apply, one local test, and the "Done when" checks.

## 1. Apply the infra

Adds (all in `infra/control-plane`):

| Resource                                                                                 | Why                                                  | Cost                            |
| ---------------------------------------------------------------------------------------- | ---------------------------------------------------- | ------------------------------- |
| Cloud Tasks API + queue `run-watchdog` (5/s, 5 concurrent, 3 attempts)                   | Run deadlines (used from M1.6: Claude Code executor) | Free tier (1M operations/month) |
| Service account `tasks-invoker` (no roles)                                               | Identity on watchdog calls; the API checks its token | Free                            |
| Runtime SA: `cloudtasks.enqueuer` on that queue, `serviceAccountUser` on `tasks-invoker` | Lets the API enqueue tasks as that identity          | Free                            |
| Firestore daily backup schedule, 7-day retention                                         | Firestore is the only copy of tickets                | Cents/month at this size        |

```sh
cd infra/control-plane
terraform plan -out=cp.tfplan   # expect: 6 to add, 0 to change, 0 to destroy
terraform apply cp.tfplan
```

Then check the PR's CI `plan` job: it should show "No changes" once you've applied (or the same 6 adds before).

## 2. Run the Firestore adapter suite (needs Java)

CI runs this suite on the real adapter when it changes (`firestore-suite`, ADR-0048). To run it locally:

```sh
brew install openjdk   # once; firebase-tools needs Java 21+ on PATH (/opt/homebrew/opt/openjdk/bin)
pnpm test:firestore
```

Expect the `WorkTracker contract: firestore (emulator)` tests to pass. The emulator uses the fake project `demo-andy-intelligence`, so nothing touches real GCP.

## 3. Verify "Done when"

After the PR merges and deploys:

1. Sign in to the app. In the browser dev tools → **Network**, open the `/api/me` request and copy the `authorization` header value (an ID token, valid 1 hour; don't paste it anywhere public).
2. Create a project and a ticket:

```sh
URL=https://ai.andybernhagen.com
read -rs AUTH   # paste "Bearer eyJ…", press Enter
curl -s -X POST "$URL/api/projects" -H "authorization: $AUTH" -H 'content-type: application/json' -d '{"name":"andy-intelligence","key":"AI"}'
curl -s -X POST "$URL/api/projects/ai/tickets" -H "authorization: $AUTH" -H 'content-type: application/json' -d '{"type":"task","title":"First ticket"}'
```

3. Firestore console → `projects/ai/tickets/<id>` exists with key `AI-1`, and `…/events` has one `created` event.

API reference: `$URL/openapi.json`.

## Restore from a backup

### Rehearse it (AI-1514)

Run this on your Mac, from an up-to-date checkout, signed in to `gcloud` as the project's owner:

```sh
node scripts/restore-rehearsal.mjs
```

**When:** once per milestone, and before you rely on a backup: after damage to the data, it shows whether the newest backup is good without touching live.

**What it does:** it shows the backup's time and the cost, and on a typed `yes` restores the newest daily backup into a temporary database named `restore-rehearsal-<time>`. Then it compares that database with live, prints the result and deletes it on a second typed `yes`. Leave the terminal open while it restores; it gives up after 2 hours.

**Reading the result:** each project's restored tickets must equal the live tickets created by the backup's time. Tickets created since are listed but don't count as a difference. An older schema version is fine: the app upgrades old documents when it reads them. It compares counts and versions, not every field. After damage to live, `DIFFERENT` can mean live is wrong and the backup is right.

**Cost:** $0.20 per GiB restored and about half a cent per GiB for each day the temporary database exists (Firestore list prices, us-central1). The command prints the amount for the real size before it starts.

**If you stop it halfway or keep the database:** run it again. It offers to delete the leftover first and never makes a second one. It refuses `(default)`, the live database, as a target.

### What a real restore adds

The rehearsal only proves that the backup is readable. A real restore is not automated. Run its commands on your Mac, signed in as for the rehearsal and to `gh`, with `GCP_PROJECT_ID=andy-intelligence-512400` set in that terminal. It also needs:

1. **A decision about lost work.** Everything written since the backup is gone, up to a day of tickets, settings and spend records. If only a few documents are damaged, keep the rehearsal database and copy those back in the Firestore console instead.
2. **No writes while it runs.** Set every project to **Paused**. The restore undoes this pause, because it lives in the database that step 4 replaces. So also block agent tasks outside the database: disable the workflow that starts them, in every project's repo (this one included):

   ```sh
   gh workflow disable agent-run.yml --repo <owner>/<repo>   # once per project repo
   ```

   Leave it disabled until step 8. Then wait for running agent tasks to end, merge nothing, and scale the `control-plane` Cloud Run service to 0:

   ```sh
   gcloud run services update control-plane --region us-central1 --scaling 0 --project="$GCP_PROJECT_ID"
   ```

3. **A copy of the damaged data.** Take the [manual export](#before-a-risky-deploy-manual-export) first, because step 4 is permanent.
4. **Replacing `(default)`.** The app only reads `(default)`, and Firestore won't restore into a database that exists. So you delete it, then restore into the same name.

   First list the backups and choose one. Copy its full name (`projects/…/backups/<id>`). Don't go on without a `READY` backup of `(default)`:

   ```sh
   gcloud firestore backups list --project="$GCP_PROJECT_ID" --sort-by="~snapshotTime" --format="table(name, database, snapshotTime, state)"
   BACKUP="<the full name you copied>"
   ```

   Then turn off delete protection and delete the live database. This can't be undone:

   ```sh
   gcloud firestore databases update --database="(default)" --no-delete-protection --project="$GCP_PROJECT_ID"
   gcloud firestore databases delete --database="(default)" --project="$GCP_PROJECT_ID"
   ```

   Then restore. If Firestore says the name is still in use, wait 5 minutes and run it again:

   ```sh
   gcloud firestore databases restore --source-backup="$BACKUP" --destination-database="(default)" --project="$GCP_PROJECT_ID"
   gcloud firestore operations list --database="(default)" --project="$GCP_PROJECT_ID"   # repeat until the restore shows done: true
   ```

5. **Removing restored MCP access.** The restore brings back `oauthGrants` records deleted since the backup, so revoked MCP access works again. While the service is still at 0, delete every document in that collection:

   ```sh
   gcloud firestore bulk-delete --collection-ids=oauthGrants --database="(default)" --project="$GCP_PROJECT_ID"
   ```

   Keep `--collection-ids`: without it, the command deletes every collection. Check in the Firestore console that `oauthGrants` is empty. Every MCP client then has to sign in again.

6. **Settings a backup doesn't hold.** Document expiry (TTL) on `oauthGrants`, `codeHostEvents` and `codeHostCallDays`, the daily backup schedule and delete protection. Run Terraform apply for `infra/control-plane` ([`terraform-apply.md`](terraform-apply.md)), then check that all three are back.
7. **Pausing again.** Resume from [`billing.md`, "Re-enable"](billing.md#re-enable), then set every project to **Paused** before anything else. While `agent-run.yml` is disabled, agent tasks can't start, so a ticket may show **Needs you** for a failed start. Don't retry it before step 8.
8. **Catching up.** Check that sign-in works and ticket counts look right. Redo any other access you removed since the backup, such as a repo taken off a project. GitHub kept moving after the backup, so compare every project repo's open and merged PRs with their tickets. A PR opened since the backup isn't linked to its ticket any more, so that ticket can be built again. Move each merged PR's ticket to **Done**. Close each open PR you don't want to keep. For each other open PR that its ticket doesn't show, close and reopen it, which links it and moves its ticket to **In review**:

   ```sh
   gh pr close <number> --repo <owner>/<repo>
   gh pr reopen <number> --repo <owner>/<repo>
   ```

   Don't only move the ticket by hand: that adds no link, so Autopilot later moves it to **Done** as a ticket with no PR. Then check that each open PR's ticket shows the PR and **In review**. If the PR is missing, close and reopen it again. If only the stage is wrong (a draft PR, for one), move the ticket by hand. Only then retry the failed starts of tickets with no open or merged PR, enable the workflow and unpause the projects:

   ```sh
   gh workflow enable agent-run.yml --repo <owner>/<repo>   # once per project repo
   ```

## Before a risky deploy: manual export

ARCHITECTURE §10.4: run this before deploying a schema change (a `SCHEMA_VERSION` bump, e.g. AI-24: Ticket model v2). Backups only run on their daily schedule, so export instead. It needs a Cloud Storage bucket in the project (cents at this size); create it once, in the database's region:

```bash
gcloud storage buckets create "gs://$GCP_PROJECT_ID-firestore-exports" --location=<database region> --project="$GCP_PROJECT_ID"
```

```bash
gcloud firestore export "gs://$GCP_PROJECT_ID-firestore-exports/$(date +%F)-pre-deploy" --project="$GCP_PROJECT_ID"
```

Undo: `gcloud firestore import gs://…/<that folder>`; it overwrites documents with the same ID and leaves newer ones.

**When the refine result schema changes too** (`platform/procedures/refine.schema.json`, e.g. AI-24): the executor reads the schema from `main` at dispatch, while the API changes only when its deploy finishes, so a refine task that spans the switch reports in the wrong shape and fails (the ticket is flagged; nothing is lost). Avoid it:

1. Before merging: MCP `set_setting` `autoRefine` off for each project, and wait until no refine task is `queued` or `running` (ticket → Activity, or `status`).
2. Merge, and wait for the deploy to finish.
3. Turn auto-refine back on. Re-run `refine` on any ticket a failed run flagged.
