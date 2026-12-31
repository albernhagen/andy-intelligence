# Web search in refine and spikes

Refine and spike tasks can look up an outside fact on the web: a library's current API, a price, a vendor's limit. No Claude session is needed first (AI-1472, [ADR-0743](../architecture/adr/0743-refine-and-spike-tasks-search-the-web.md)).

**How it works:** a task sees search results, never a page it picked.

- **Search only, at most 5 calls per task.** The provider may run a few searches for one call. Results are titles and links. When they don't settle the fact, refine asks as before.
- **Task page:** **Web searches** lists every call, read from the task's log: its query, whether it was refused, and how many searches it ran.
- **Ticket page:** **Found on the web** lists each fact refine found with its source link. The build gets them as untrusted data. **Remove** drops them, with Undo.
- **Spikes** put their links in the findings doc.
- **Offline:** build, fix, sync, improve and every other task.

**How to use:** nothing to turn on. Move a ticket to Up next, or start a spike. Over MCP, `get_run` returns `webSearches` and `webSearchCap`, `status` returns `webFindings`, and `edit_ticket` with `webFindings: null` removes them.

**Cost:** about a cent a search on the API key, $0.40 a task at worst; subscription tasks use quota.
