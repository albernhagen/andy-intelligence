# Urgent tickets

Andy marks a ticket Urgent so the next free agent task slot in its project goes to that ticket's refine, build or fix before any ticket that isn't urgent (AI-1151). The board lists it first and marks it (AI-1150). Blockers, file overlaps, caps and quota still apply, running tasks are never stopped, and other projects are not affected.

**How it works:** the ticket carries an `urgent` flag (off by default and on older tickets; only the owner changes it). Each dispatcher puts urgent tickets first and keeps its own order inside each group: refine's Up next, the build dispatcher's Ready, Andy's queued starts, waiting fix tasks. An urgent refine is tried before the build dispatcher. The board shows the same order in Up next and Ready without changing any stored rank, and refuses a drag across the urgent line. Each change is an edit in the ticket's history, with who made it: "marked the ticket urgent" or "cleared the urgent mark".

**How to use:** the **Urgent** switch on the ticket page (not on Done or Cancelled tickets) or in the New ticket dialog; the flag on a board card (open cards outside Ideas; on hover or focus, always on a phone). Board cards and In flight's Waiting to start list show an Urgent marker. MCP: `edit_ticket` with `urgent: true` or `false`; `status`, `board` and `list_ready` return it.
