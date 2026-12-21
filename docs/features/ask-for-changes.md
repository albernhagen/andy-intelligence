# Ask for changes

The one chat box, in a bar at the bottom of the Product and Architecture pages (AI-742, epic AI-737; design: [`docs/spikes/AI-765.md`](../spikes/AI-765.md), "Product and Architecture"). Andy types an ask ("add the export feature", "rewrite Users for clinic managers"); the reply streams in and proposes new text for named sections on either page.

| What                      | How                                                                                                                                                                                                                              |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A proposed section        | Stored at once as that section's edit (source `chat`), so the page shows it in place, marked "Drafted by chat, not planned"                                                                                                      |
| **Keep**                  | Marks the proposal kept; the edit stays                                                                                                                                                                                          |
| **Change it**             | Puts "Change <section>: " in the box, so the next ask reworks it                                                                                                                                                                 |
| **Discard**               | Puts back the section's earlier edit with its own source, or removes the edit when there was none. Refused when the section was edited since (discard it on the section), or has no edit any more (sent in a docs PR or removed) |
| **Start the chat over**   | The conversation and its proposals go; stored edits stay                                                                                                                                                                         |
| Caps (per conversation)   | 20 asks, 200,000 characters, $5; then the turn is refused (409) naming the cap. At most 6 sections per reply. A section over 8,000 characters, cut, or a folder (Decisions) can't be changed by chat                             |
| Chat off or a failed turn | The bar says why ("Chat is off: …", "The reply failed: …"); nothing is stored but the turn's spend                                                                                                                               |

**How it works:** each turn is one model call from the API through the chat gateway on the `chat` step, so the model is the one routing picks for the chat group (Autonomy and Models settings). It never writes tickets or the default branch: edits reach the repo when Andy sends them as a docs PR or plans them, except that with a docs PR already open each proposal is committed to that PR's branch at once, as a typed edit is ([`product-and-architecture-sections.md`](product-and-architecture-sections.md)). The copy names no model provider.

**How to use:** open Product or Architecture, type in the bar and press Enter or Send.

**API and MCP:** `GET`, `POST` (server-sent events) and `DELETE /api/projects/:id/ask`; `POST /api/projects/:id/ask/proposals/:proposalId` (`keep` or `discard`). MCP `ask_for_changes` (read, or send with `message`: the same conversation as the web), `ask_for_changes_settle` and `ask_for_changes_reset`. Owner only.

**One chat:** the component (`apps/web/src/components/AskForChanges.tsx`) and service (`apps/api/src/section-chat-service.ts`) are the base for Chat with Andy Intelligence (AI-643); the brief chat went in AI-960 and the plan chat in AI-961.
