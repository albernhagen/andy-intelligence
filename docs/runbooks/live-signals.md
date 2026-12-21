# Runbook: deploy the Firestore rules for live signals

AI-841 (ADR-0363) adds one client read rule: a signed-in user may read `liveSignals/{projectId}` when their uid is in its readers. The rules live in `packages/store/firestore.rules`; Terraform in `infra/control-plane` deploys them. `infra/` is a kept path, so Andy makes this change and applies it.

## 1. Point the ruleset at the rules file

In `infra/control-plane/main.tf`, replace the inline deny-all ruleset with the file (rename it, since it no longer denies everything):

```hcl
# Client access: deny-all except reading a project's live signal (ADR-0363). The API uses IAM,
# which bypasses these rules.
resource "google_firebaserules_ruleset" "firestore" {
  source {
    files {
      name    = "firestore.rules"
      content = file("${path.module}/../../packages/store/firestore.rules")
    }
  }
  depends_on = [google_firestore_database.default]
}

resource "google_firebaserules_release" "firestore" {
  name         = "cloud.firestore"
  ruleset_name = "projects/${var.project_id}/rulesets/${google_firebaserules_ruleset.firestore.name}"
}
```

## 2. Apply

```sh
cd infra/control-plane
terraform plan -out=cp.tfplan   # expect: 1 to add (ruleset), 1 to change (release), 1 to destroy (old ruleset)
terraform apply cp.tfplan
```

Apply after the code deploys or before: the API writes the signals either way, and no browser reads them until the listener ticket (AI-840) ships. Afterwards the CI `plan` job shows "No changes".

## 3. Check

Firebase console, Firestore, Rules: the released rules match `packages/store/firestore.rules`. After Andy's next sign-in and any ticket change, `liveSignals/<project>` exists with `version` and `readers` only.
