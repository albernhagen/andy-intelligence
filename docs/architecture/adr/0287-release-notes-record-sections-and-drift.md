---
title: Release notes record the Product and Architecture sections a merge changed, and drift
status: proposed
date: 2026-12-13
amends: 0121
---

# 0287 — Release notes record changed sections and drift

AI-784. Amends ADR-0121 (release notes from a block in each PR description), whose stored note links only the feature, ADR and runbook files a merge touched.

## Context

What changed (AI-784) shows Andy, since his last visit, the product and tech changes that merged, each linked to its section on the Product or Architecture page. It must be built from stored data with no model call per merge. The note already lists some touched files; it does not say which section files changed or whether a feature's code changed with no section updated.

## Decision Outcome

- `ReleaseNoteLink.kind` gains `product` (`docs/product/`), `architecture` (`docs/architecture/` outside decisions) and `infra` (`infra/**/*.tf`). The 10-link cap stays.
- `ReleaseNote` gains `drift`: the merge changed code but no Product or Architecture section file. It defaults to false, so notes stored before AI-784 read unchanged and are never drift.
- What changed is computed on read from these notes (`whatChangedOf`), so no store, document or model call is added.

## Consequences

- No new trust boundary: the links are paths from the code host's changed-file list, as before; the text fields stay untrusted PR content shown as plain text.
- Older notes carry only feature and ADR links, so What changed misses their architecture and infra changes.
