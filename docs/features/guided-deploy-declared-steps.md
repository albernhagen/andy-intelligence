# Guided deploy: a project's own steps

AI-1339. A managed repo can add its own first-deploy steps to the [guided deploy](guided-deploy.md): secrets for Secret Manager, a Cloudflare zone ID lookup, and hand steps for Andy (Firebase, DNS, inviting users). They run in order with the shared steps, with the same check, pause and resume behaviour.

## Product

- **The file:** `.andy/deploy-steps.json`, committed in the managed repo: `{ "steps": [ … ] }`. Each step has a `kind`, an `id` (lowercase letters, digits, dashes; not a shared step's ID), a `title` and an optional `phase`: `before-terraform` (after the cloud-run setup, before `terraform.tfvars` is written) or `end` (the default, after the repo variables). A `cloudflare-zone` step always runs `before-terraform`, because Terraform reads the ID; a `secret` step in the same file for its token must come before it, in that phase.
- **`secret`** (`secret`: the Secret Manager name; `project`: `prod`, the default, or `dev`): done when the secret has exactly one enabled version. Otherwise the deploy turns on the Secret Manager API, creates the secret if missing, asks for the value at a hidden prompt and sends it to `gcloud secrets versions add --data-file=-` on stdin. It then checks for exactly one enabled version and stops the step with the count if not. The prompt reads one line: add a key file or other multi-line value in the console instead. A secret that already has more than one enabled version gets nothing added: disable the extras first. The value never goes to a file, an argument, an environment variable, a log or the shell history.
- **`cloudflare-zone`** (`domain`, `tokenSecret`: the Secret Manager secret holding a Cloudflare API token, usually from an earlier `secret` step; `input`: a `*_zone_id` Terraform input; `project`): done when `infra/terraform.tfvars` sets `input` to a 32-hex-character ID. Otherwise it names the secret and asks Andy to confirm sending it to Cloudflare (anything but yes stops the step), reads the token from Secret Manager (a value not shaped like a Cloudflare token is never sent), asks Cloudflare for the zones named `domain`, and writes the one ID it finds. No zone, more than one, a failed call or an ID of the wrong shape pauses the step with the reason; it never guesses.
- **`person`** (`action`, `link`: an `https://` URL): shows the action and link and waits for Enter; once Andy confirms, the step is recorded in the gitignored `.andy/deploy-done.json`, so a later run skips it. Delete that file to be asked again.
- **A bad file stops everything:** JSON that doesn't parse, an unknown kind or field, a value of the wrong shape or a reused ID stops `deploy` before any check or step, naming each problem.

Example:

```json
{
  "steps": [
    {
      "kind": "secret",
      "id": "cloudflare-token",
      "title": "a Cloudflare API token with Zone:Read",
      "secret": "cloudflare-api-token",
      "phase": "before-terraform"
    },
    {
      "kind": "cloudflare-zone",
      "id": "cloudflare-zone",
      "title": "Look up the Cloudflare zone",
      "domain": "example.com",
      "tokenSecret": "cloudflare-api-token",
      "input": "cloudflare_zone_id",
      "phase": "before-terraform"
    },
    {
      "kind": "person",
      "id": "invite-users",
      "title": "Invite the first users",
      "action": "Invite the first users in the Firebase console",
      "link": "https://console.firebase.google.com"
    }
  ]
}
```

**How it works:** the file is data, not code. Each kind is built in the CLI; the file only fills in validated names. The project comes from Andy's saved choices, never from the file, and the only files written are the gitignored `infra/terraform.tfvars` and done file.

**How to use:** add `.andy/deploy-steps.json` to the managed repo in a PR, then run `deploy` ([guided deploy](guided-deploy.md)).

## Architecture

- **Code:** `platform/baseline/deploy-declared.mjs` (`loadDeclaredSteps`, `lookUpZone`; one builder per kind). `deploySteps(declared)` in `deploy.mjs` places them among the shared steps; `deployCommand` loads the file right after finding the repo root. `deployIo` gains `input` (stdin) on `exec`, `askHidden` and `fetchJson`; a `person` step's `confirm(ctx)` runs when Andy presses Enter, before its check.
- **Tests:** `deploy-declared.test.mjs`, with a fake gcloud and a fake Cloudflare answer.
- **Security:** [R-AI-1339](../security/risks/R-AI-1339.md), area [`infrastructure.md`](../security/infrastructure.md).
