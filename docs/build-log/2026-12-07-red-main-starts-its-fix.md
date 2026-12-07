# 2026-12-07: A red main starts its own fix (AI-615)

**Why:** the Dec 7 velocity pass found main red 21.9 of 47.6 hours (Dec 5 to 7), mostly while Andy was away. The queue re-ran failed checks once (AI-595) and held merges, but nothing started a fix.

**What:** a re-run that fails again files "Fix main: `<check>` is red" in the repo's project and starts its build (ADR-0225). Caps: one open per repo, 3 per repo per day; past it Needs-you with a Start fix build button. Its PR merges by the red-main fix rule (ADR-0219).
