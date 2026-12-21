# Threat model: Live signals

Per-project change signals a signed-in browser reads straight from Firestore (AI-841, ADR-0363). The first client read Firestore allows; before it, the rules denied every client read and write. Risks: [R-AI-841](risks/R-AI-841.md), [R29](risks/R29.md).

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

## Residual risk

- A user removed from `ALLOWED_EMAILS` stays a reader until the first sign-in after the deploy; they can see a counter move, nothing else.
- A signed-in reader can list the signals whose `readers` contain their uid (the rule covers `list`), which today is every project's id. Project ids are short keys, already shown to every allow-listed user.
