# 2026-12-20: CLI guard for a project's baseline config (AI-603)

Follow-up from AI-585. The App's rollout and drift honor a project's baseline config (ADR-0217); the CLI's `apply` and `check` did not. The CLI runs on Andy's `gh` login and can't read the control plane, and ADR-0217 forbids taking a deviation from the repo. So this adds a guard, not a config read.

- `platform/baseline/config-guard.mjs`: the repo's `.andy/baseline.json` `overrides` (the update PR's mirror) is read only as a count, "this project has a config". Which paths or rules deviate is never read.
- `apply`: with a config mirrored, it applies repo, security, Actions and labels, leaves `ruleset`, `tags` and `tag-create` alone, prints why ("use Apply settings in project settings → Platform files") and exits 1. A record that isn't JSON holds them too (fail closed).
- `check`: with a config mirrored, differences in `ruleset`, `tags`, `tag-create` and `files` print as `differs` with a note, not `drift`, and don't fail the check. No record, or a broken one, keeps every difference as drift. Risk: R-AI-603.
- Rejected: reading the config from the control plane (needs a new credential or entry point, out of scope unless Andy picks it); honoring the mirrored ids (ADR-0217 forbids it: a repo file could hide drift of one item).

## Blocked on Andy: the wiring

`platform/baseline/baseline.mjs` is a kept path, so the build agent could not edit it. Until this patch merges, the guard is unused and the CLI behaves as before. Apply it from the repo root (`git apply`), run `pnpm ready`, merge; then bump `BASELINE_CLI` to a new tag so `npx …#vX.Y.Z` runs it. With the wiring, update `docs/features/baseline-drift.md`, the `apply` row of `docs/runbooks/onboard-a-repo.md` and `R-AI-582` to drop "doesn't read the config yet", and add a `threat-model.md` line: a `differs` line is a finding unless the deviations list names it.

```diff
--- a/platform/baseline/baseline.mjs
+++ b/platform/baseline/baseline.mjs
@@ -41,6 +41,7 @@
 import path from "node:path";
 import { fileURLToPath } from "node:url";
 import { applySections, checkSections, configFor, parseConfig, SECTIONS } from "./github.mjs";
+import { applyPlan, checkResults } from "./config-guard.mjs";
 import {
   BASELINE_CLI,
   baselineRecord,
@@ -440,26 +441,35 @@
 }

 async function applyCommand(repo, dryRun) {
-  const names = SECTIONS.map((s) => s.name);
+  // AI-603: a project with a baseline config keeps its ruleset sections (the App applies them).
+  const plan = applyPlan(
+    SECTIONS.map((s) => s.name),
+    readRemote(repo, ".andy/baseline.json"),
+  );
   const config = repoConfig(repo);
+  if (plan.reason) console.log(plan.reason);
   if (dryRun) {
-    const results = await checkSections(ghApi, repo, config, names);
+    const results = await checkSections(ghApi, repo, config, plan.names);
     printSections(results);
     console.log("dry run: nothing changed");
     return 0;
   }
-  const results = await applySections(ghApi, repo, config, names);
+  const results = await applySections(ghApi, repo, config, plan.names);
   printSections(results);
-  return results.some((r) => r.status !== "ok") ? 1 : 0;
+  return plan.held.length > 0 || results.some((r) => r.status !== "ok") ? 1 : 0;
 }

 async function checkCommand(repo, only) {
   const names = only ?? ALL;
   let failed = false;
+  // AI-603: only a signal that the project has a baseline config; no deviation is read from it.
+  const record = readRemote(repo, ".andy/baseline.json");
   const settings = names.filter((n) => n !== "files");
   if (settings.length > 0) {
-    const results = await checkSections(ghApi, repo, repoConfig(repo), settings);
+    const checked = await checkSections(ghApi, repo, repoConfig(repo), settings);
+    const { results, note } = checkResults(checked, record);
     printSections(results);
+    if (note) console.log(note);
     failed = results.some((r) => r.status === "drift");
   }
   if (names.includes("files")) {
@@ -467,7 +477,6 @@
     if (repo === m.source) {
       console.log("files: skipped (this repo is the baseline source)");
     } else {
-      const record = readRemote(repo, ".andy/baseline.json");
       if (record === null) {
         console.log("files: drift\n  .andy/baseline.json: missing (repo not onboarded)");
         failed = true;
@@ -483,11 +492,16 @@
           source: m.source,
           version,
         });
+        const { results, note } = checkResults(
+          [{ section: "files", status: drift.length ? "drift" : "ok" }],
+          record,
+        );
         console.log(
-          `files: ${drift.length ? "drift" : "ok"} (baseline ${ref}, ${version.slice(0, 7)}, deploy kind ${deployKind})`,
+          `files: ${results[0].status} (baseline ${ref}, ${version.slice(0, 7)}, deploy kind ${deployKind})`,
         );
         for (const d of drift) console.log(`  ${d.path}: ${d.issue}`);
-        failed ||= drift.length > 0;
+        if (note) console.log(note);
+        failed ||= results[0].status === "drift";
       }
     }
   }
```
