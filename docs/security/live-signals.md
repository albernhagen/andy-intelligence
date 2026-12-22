# Threat model: Live signals

Per-project change signals a signed-in browser reads straight from Firestore (AI-841, ADR-0363). The first client read Firestore allows; before it, the rules denied every client read and write. The web listens to them (AI-842). Risks: [R-AI-841](risks/R-AI-841.md), [R-AI-842](risks/R-AI-842.md), [R29](risks/R29.md).

## Entry points

| Entry point                                                | Who can reach it                              | Authn/authz                                                                                           | Notes                                                                        |
| ---------------------------------------------------------- | --------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Firestore client read of `liveSignals/{projectId}` (rules) | Internet, with the public Firebase web config | Firebase Auth ID token; the rule allows a read only when `request.auth.uid` is in the doc's `readers` | Read only; holds `{ version, readers }`, never ticket, project or email data |
| Every other Firestore client read or write                 | Internet                                      | Denied by the rules (`allow read, write: if false`)                                                   | The API uses IAM, which bypasses the rules                                   |

## Controls

- **Rules file:** `packages/store/firestore.rules`, tested on the emulator (`firestore-rules.firestore.test.ts`: a reader reads; a stranger, a signed-out caller, a write and any other collection are refused). Not live yet (system review 2026-12-21, [R29](risks/R29.md)): `infra/control-plane/main.tf` still deploys the inline deny-all ruleset, so every client read is refused until Andy applies the change in `docs/runbooks/live-signals.md`.
- **Content:** only `FirestoreLiveSignals` writes a signal, and only a blind-incremented `version` and the reader uid list. The emails behind the uids stay in `liveSignalReaders`, server-only.
- **Readers:** allow-listed users who passed `/api` sign-in (verified email on `ALLOWED_EMAILS`), recorded on their first request to an instance. Each recording drops emails no longer allow-listed. Today every allow-listed user reads every project (`ownerOnlyAccess`), so the readers are the same on every signal; per-project members (M8.5) replace this through the same port.
- **Caps (ADR-0028):** one read and one write per project change; a readers change restamps at most 500 signals in one batch.
- **The web listener (AI-842, `apps/web/src/lib/live-signals.ts`):** one listener per visible tab, none while hidden; one document in a project, the signals listing the user as a reader in All projects. It only reads a version; a moved version makes the browser refetch through the API, which checks access as before. A failed or denied listener falls back to polling the API and is not retried until the tab is shown again or the scope changes; so does one with no server snapshot within 5 s (a blocked or hanging connection). The CSP `connect-src` (`apps/api/src/security-headers.ts`) adds only `https://firestore.googleapis.com` for it. The All-projects query (`readers array-contains uid`) is tested against the rules on the emulator.

## Residual risk

- A user removed from `ALLOWED_EMAILS` stays a reader until the first sign-in after the deploy; they can see a counter move, nothing else.
- A signed-in reader can list the signals whose `readers` contain their uid (the rule covers `list`), which today is every project's id. Project ids are short keys, already shown to every allow-listed user.
