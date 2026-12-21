# Probe: pull request artifacts from Actions (AI-970)

Andy runs this once, before relying on the screenshot report's artifact (ADR-0391). The build sandbox can't reach GitHub, so these were not checked when the code was written. Record each result in AI-970's PR description and fix the script (`artifactPayload`, `MAX_ARTIFACT_BYTES` in `scripts/screenshot-report.mjs`) if one differs.

## Steps

1. On a throwaway branch, add a `workflow_dispatch` workflow with `permissions: { pull-requests: write }` and one job that runs `gh api` with `GH_TOKEN: ${{ github.token }}` against an open test PR `N` at head `SHA`. Delete the branch afterwards; never merge it.
2. **Job token and field names.** `PUT repos/{o}/{r}/pulls/N/artifacts/probe` with body `{"type":"embedded_html","title":"Probe","body":"<p>hi</p>","commit_oid":"SHA"}`. Expect 200 or 201. If refused, note the status and message: a 403 means the job token can't write artifacts; a 422 names the right fields.
3. **Inline images.** Publish an HTML body holding one `<img src="data:image/png;base64,...">` of a real screenshot. Open the PR's Artifacts tab: the image shows, or it doesn't.
4. **Body size limit.** Publish bodies of 5, 10, 20 and 40 MB (one large `data:` image each). Note the largest that succeeds and the error above it.
5. **Scripts.** Publish `<p id=x>static</p><script>document.getElementById('x').textContent='ran'</script>`. The tab shows "static" (scripts blocked) or "ran".
6. **Delete.** `DELETE repos/{o}/{r}/pulls/N/artifacts/probe`, then again: note the second status (the script treats 404 as "already gone").

## Results to record

| Probe                       | Result |
| --------------------------- | ------ |
| Job token can publish       |        |
| Field names accepted        |        |
| `data:` images render       |        |
| Largest body accepted       |        |
| Scripts in an HTML artifact |        |
| Second delete status        |        |

If `data:` images don't render, the report can't show images this way: switch to attachment upload (ADR-0391's rejected option) in a new ticket.
