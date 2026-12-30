---
title: A project's alert identity defaults to its prod GCP project's push account
status: proposed (AI-1375; accepted when its PR merges)
date: 2026-12-30
---

# 0675 — A project's alert identity defaults to its prod GCP project's push account

AI-1375, amends ADR-0657. ADR-0657 made the alert identity (the service account whose Pub/Sub pushes may open alert tickets) a project setting Andy sets by hand: a service account email, or null for none. AI-1348's Terraform gives every prod GCP project the same push account, `ai-alerts-push@<prod GCP project>.iam.gserviceaccount.com`, so the hand step adds nothing.

## Decision

- **A derived value, not a stored default.** The stored `alertIdentity` now has three states: a service account email (the owner's own), `"off"` (the owner turned alert tickets off), or null (never set). Null means the default, `ai-alerts-push@<gcpProdProjectId>.iam.gserviceaccount.com`, worked out on every read by one domain function, `alertIdentityInUse`. With no prod GCP project ID, or one that can't form a service account email, null means none.
- **Off stays off.** `"off"` is only ever written by the owner (web Settings or MCP `set_setting`), and nothing changes it but the owner. Null goes back to the default.
- **The trust check is unchanged in shape:** the alert route accepts a push only when its verified token email equals exactly one enabled project's alert identity in use. Two projects with the same prod GCP project ID both derive the same email, so neither matches.
- **Stored nulls read as never set.** Projects saved before this read null as the default. A project the owner turned off with null before this change now uses its default; the owner turns it off again with `"off"`.

## Why derived

A stored default needs a write when `gcpProdProjectId` changes, and a way to tell "written by the system" from "set by the owner" so a changed prod project still updates it. A derived value has neither problem and needs no backfill. The config change log still records every owner write, null and `"off"` included.

## Trust

The default trusts `gcpProdProjectId`, stored project data that no API route writes (set outside the app, like the rest of a project's GCP wiring). Whoever can mint tokens for that prod GCP project's `ai-alerts-push` account could already do so under ADR-0657 once Andy set the same email by hand.
