# 2026-12-29 — Platform cost target: $20 a month (AI-1351)

Andy saw "$6 a day" on AI-1343 (grade API-key tasks) and set a target: the whole platform about $20 a month, hosting plus every model call the platform makes, development agents on the subscription left out.

**Measured (Dec 1-29):** models $6.42 on the spend ledger (AI $3.39, MEDI $3.02); Google Cloud $4.70 net (forecast $5.06; Nov $11.60): image storage $2.44 (24.9 GiB), Firestore reads $1.12, Cloud Run egress $0.60, backups $0.24, Secret Manager $0.13, Cloud Run CPU $4.12 covered by the free tier. MEDI's own GCP project $0.01. Resend free plan, $0. The "$6 a day" was AI-1343's worst case, not spend.

**Done by hand (Andy approved):** global model caps $10/month, $1/day, $1/task, then $2/day and $0.50/task once the per-task reservation showed $1/$1 refuses every call after the day's first spend; AI-1343 cancelled.

**AI-1351 (ADR-0654):** budget $25 → $10 and always publishing its status; push subscription → `/jobs/budget-notification` → `settings/hostingCost`; Insights → Spend and MCP `get_spend` show "This month: $X of $20"; control-plane images: newest 10, rest after 7 days.
