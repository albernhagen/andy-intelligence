---
title: Ask for changes stores each proposed section as an edit at once, with the conversation on the project
status: accepted
date: 2026-12-19
amends: 0286 (a section edit can come from a chat), 0171 (a new caller of the chat gateway, on the `chat` step)
---

# 0318 — Ask for changes

## Context

AI-742 adds the one chat box on the Product and Architecture pages. A reply proposes new text for named sections; Andy keeps, changes or discards each. The ticket asks that each proposal be stored as a pending change, and that MCP continue the same conversation as the web.

## Decision

- The conversation is stored on the project (`sectionChat`, the brief chat's shape) with the turn's proposals (`sectionChatProposals`, at most 40). Caps per conversation: 20 asks, 200,000 characters, $5; at most 6 sections a turn.
- Each proposal is stored at once as the section's edit through `SectionEditService.edit` with source `chat`, so the page and MCP show it without a separate Keep step. The proposal records the edit it replaced; Discard puts that back (or removes the edit), and is refused when the section changed since.
- The turn runs on the `chat` step through the chat gateway, so routing picks the model and the spend caps apply. No fetching. Section text goes to the model escaped, as untrusted data; a folder, a cut section or one over 8,000 characters is shown as not editable.
- It never writes the repo or tickets itself; an open docs PR receives the edit as a typed edit would.

## Consequences

- A proposal replaces Andy's typed edit on that section until he discards it; the earlier text is kept on the proposal for that.
- One service and one component serve the later Chat with Andy Intelligence; the brief and plan chats can go (AI-779).
