---
title: Per-project live signals a signed-in browser may read from Firestore
status: proposed (accepted when merged)
date: 2026-12-20
amends: 0091 (a browser may read one Firestore collection directly), 0015 (Firestore rules no longer deny every client read)
---

# 0363 — Per-project live signals a signed-in browser may read from Firestore

AI-841, part of AI-840. On AI-711 Andy chose a browser Firestore listener over polling for live updates. ADR-0091 rejected listeners because they needed per-user read rules that would not extend to project members (M8). This ADR adds the smallest thing a listener needs: one signal document per project, readable by the users who may read that project, and nothing else.

## Decision Outcome

- **The signal.** `liveSignals/{projectId}` holds only `{ version, readers }`: a counter and a sorted list of Firebase uids. No ticket, project, email or name.
- **When it moves.** Every bump of a project's change counter (ADR-0126) also publishes the signal (`withLiveSignals` in `packages/domain/src/project-versions.ts`): one read (the readers) and one blind-increment write, in the same request, after the counter moved. The all-projects counter has no signal. A failed publish is logged; the bump stands and polling still sees the change.
- **No coalescing.** Andy's answer on AI-841: write on every bump. Cloud Run stops the CPU after each response, so a delayed, coalesced write might never run. The signal therefore moves at most as often as the counter, and the ticket's "at most once per second" is not enforced.
- **Its version** is its own counter. It moves exactly when the project's counter moves, but starts at 1 on the first publish, so it may not equal `projectVersions`. A listener only needs to see it change.
- **Readers.** There is no per-project access list yet: every allow-listed user reads every project (`ownerOnlyAccess`, AI-252). Andy's answer on AI-841: record allow-listed uids at sign-in. Each allow-listed user's first `/api` request to an instance records `{ uid: email }` in the server-only `liveSignalReaders/all`, in a transaction, dropping any recorded email that has left `ALLOWED_EMAILS`. A change restamps the readers on every signal (at most 500, ADR-0028), and every publish stamps them again, so a race between two instances heals on the project's next change. When M8.5 adds per-project members, the readers come from each project's access list instead, through the same port.
- **Rules.** `packages/store/firestore.rules` keeps deny-all and adds one read rule: `match /liveSignals/{projectId} { allow read: if request.auth != null && request.auth.uid in resource.data.readers; }`. No client write anywhere. The rules test runs on the emulator (`firestore-rules.firestore.test.ts`). Terraform's `google_firebaserules_ruleset` in `infra/control-plane` must load this file; that change and its apply are Andy's (`infra/` is a kept path), in `docs/runbooks/live-signals.md`.

### Consequences

- Good: a browser can learn that a project changed without polling the API; the leak, if a rule or reader list is wrong, is a counter and some uids.
- Bad: one more read and write per project change; the browser now talks to Firestore directly, a new trust boundary (`docs/security/live-signals.md`, R-AI-841). Removing a user from the allow-list keeps their uid on the signals until the first sign-in after the deploy.
