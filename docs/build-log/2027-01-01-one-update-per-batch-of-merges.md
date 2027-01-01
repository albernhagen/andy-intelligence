# 2027-01-01: One update from main per batch of merges (AI-1578)

- Updates from main now wait until PRs stop merging for 5 minutes, at most 20 (ADR-0795). A PR that waited for Andy's merge shows as being updated until it is clean again.
- Found on the way: the webhook's merge check used "main moved" as its way to ask for an update, so the queue's own request would have counted as a merge and moved the batch's end. It now asks for a plain tick (`onUpdateWanted`).
- Merge all reads each PR's conflict right before merging it, so a PR that an earlier merge of the same run broke is left out, not dropped with a Needs-you flag.
