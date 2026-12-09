# andy-intelligence — Store ports

Moved unchanged from [domain-and-ports.md](domain-and-ports.md) §6 (main went over its word budget when three PRs merged at once): the store and ledger ports. Every one has an in-memory fake (ADR-0023); a shared contract suite is required from its second real adapter (AI-360).

| Port | Domain concepts | v1.x adapters | Later |
|---|---|---|---|
| `OAuthGrantStore` | OAuthGrant (code, access token, refresh token; keyed by token hash) | **Firestore** (ADR-0039) | Local store (ADR-0032) |
| `RunnerStore` | Runner, per-run token (hashes only; ADR-0089) | **Firestore** | — |
| `ConfigChangeStore`, `ReviewFindingLog`, `ReleaseNoteStore` | ConfigChange, ReviewVerdict (ADR-0097), ReleaseNote | **Firestore** | — |
| `DigestSummaryStore` | DigestSummary (AI-323, ADR-0137): one per project per day; claim, retry and each status change are atomic; writes started are capped per UTC day across projects | **Firestore** (server-only) | — |
| `NightLaunchStore` | NightLaunch; one active per project, checked atomically | **Firestore** | — |
| `DeploymentStore` | Deployment (AI-161: M6.3): record, finish once, list one environment newest first (≤ 100), latest good, keep a computed release once (AI-183: M6.9) | **Firestore** (`deployments`, server-only) | — |
| `ReleaseRequestStore` | ReleaseRequest (AI-199: M6.12, ADR-0160): create under a once-a-minute cap per project (one transaction), status changes from an expected status, list newest first (≤ 50) | **Firestore** (`releaseRequests`, `releaseRequestLocks`, server-only) | — |
| `ProjectVersions` | A change counter per project, bumped by every tracker and run write; unchanged board and ticket-list polls are served from a per-instance cache (AI-222); changed ones read only changed tickets (ADR-0133); one more counter, `_all`, moves with every project's and after each web write, so an unchanged Needs-you poll reads only it (AI-707) | **Firestore** | — |
| `RoutingConfigStore` | RoutingConfig: providers, tier routes, step tiers; one global, one per project; puts carry `ifUpdatedAt` (AI-230: M9.3) | **Firestore** | — |
| `SpendLedger` | SpendEntry: reserve, then settle or release, in integer micro-dollars; append-only; a reservation over a per-task, project or global UTC day or month cap is refused atomically (AI-234: M10.2); totals per project, global and per provider (AI-280); `SpendNoticeLedger` dedupes cap notices (AI-257) | **Firestore** (AI-247: M10.6); in-memory fake | — |
| `SystemReviewStore` | SystemReviewRun (AI-583, ADR-0218): one per review run (architecture, security, design, product), id from its source; a put from an older `sourceVersion` is dropped, atomically; `update` reads and writes one run atomically (AI-584: finding decisions); list one project newest first (≤ 100) | **Firestore** (`systemReviews`, server-only); in-memory fake | — |
| `SystemReviewSummaryStore` | SystemReviewSummary (AI-593, ADR-0230): one per project and week (id: the week's Monday), a `writing` claim then `done` or `failed`; `update` reads and writes one atomically; list one project newest week first (≤ 30) | **Firestore** (`systemReviewSummaries`, server-only); in-memory fake | — |
| `TicketCostStore` | StoredTicketCost (AI-455, ADR-0183): one per ticket; a put older than the stored record (fewer finished tasks, or as many with more unknown) is dropped, atomically; list one project (≤ 2,000); a build marker per project | **Firestore** (`ticketCosts`, `ticketCostBuilds`, server-only); in-memory fake | — |
| `DashboardDayStore` | StoredRunDay (AI-624, ADR-0227): one per project and UTC day; a put read earlier than the stored record is dropped, atomically; list asked days by id (≤ 182) | **Firestore** (`dashboardDays`, server-only); in-memory fake | — |
| `StageMoveStore` | StoredStageMoves (AI-625, ADR-0228): one per ticket, replaced whole; get and put by ticket id (≤ 2,000 a call) | **Firestore** (`ticketStageMoves`, server-only); in-memory fake | — |
| `PrOutcomeStore` | StoredPrOutcome (AI-626, ADR-0229): one per repo and PR; failed required checks and review checks noted, merge and ticket marked, atomically; lists PRs merged in a range (≤ 2,000) | **Firestore** (`prOutcomes`, server-only); in-memory fake | — |
| `ModelCatalogStore` | ModelCatalog: alias → model id, model prices (provisional until confirmed), last check; one document; puts carry `ifUpdatedAt`; an unreadable store reads as the code's catalog (AI-477, ADR-0190) | **Firestore** | — |
| `SpendCapsStore` | SpendCaps: the global caps, one document; nothing stored means the defaults; puts carry `ifUpdatedAt`; an unreadable store fails paid calls closed (AI-276) | **Firestore** | — |
