#!/usr/bin/env bash
# Reports a deployment to the control plane (AI-180: M6.4, AI-190: M6.11). Called by action.yml with its inputs
# in the environment. Never fails the job: every error is a warning and a job-summary line, exit 0.
set -u
# Every input may be unset or empty; nothing below may trip `set -u` and fail the deploy.
PHASE="${PHASE:-}" IMAGE_DIGEST="${IMAGE_DIGEST:-}" DEPLOYMENT_ID="${DEPLOYMENT_ID:-}"
STATUS="${STATUS:-}" SERVICE="${SERVICE:-}" REGION="${REGION:-}"
ENVIRONMENT="${ENVIRONMENT:-}" KIND="${KIND:-}" URL="${URL:-}" REQUEST="${REQUEST:-}"
REVISION="${REVISION:-}" PR="${PR:-}" HEAD_SHA="${HEAD_SHA:-}"
CONTROL_PLANE_URL="${CONTROL_PLANE_URL:-}" GITHUB_STEP_SUMMARY="${GITHUB_STEP_SUMMARY:-/dev/null}"
GITHUB_OUTPUT="${GITHUB_OUTPUT:-/dev/null}" RUNNER_TEMP="${RUNNER_TEMP:-/tmp}"
# Keep the token out of logs: no `set -x` in this step.
not_recorded() {
  echo "::warning title=report-deployment::Deployment not recorded ($PHASE): $1"
  echo "⚠️ Deployment not recorded in the control plane ($PHASE): $1. The deploy itself is unaffected." >> "$GITHUB_STEP_SUMMARY"
  exit 0
}
[ -n "${ACTIONS_ID_TOKEN_REQUEST_URL:-}" ] || not_recorded "no OIDC token (the job needs id-token: write)"

case "$PHASE" in
  start)
    [[ "$IMAGE_DIGEST" =~ ^sha256:[0-9a-f]{64}$ ]] || not_recorded "no image digest"
    # Optional fields: empty means not sent, so a deploy.yml from before M6.11 sends what it did.
    [[ -z "$ENVIRONMENT" || "$ENVIRONMENT" =~ ^(dev|prod)$ ]] || not_recorded "environment must be dev or prod"
    [[ -z "$KIND" || "$KIND" =~ ^(deploy|promote|rollback)$ ]] || not_recorded "kind must be deploy, promote or rollback"
    [[ -z "$URL" || "$URL" =~ ^https://[^@[:space:]]+$ ]] || not_recorded "url must be https"
    [[ -z "$REQUEST" || "$REQUEST" =~ ^[A-Za-z0-9_-]{1,80}$ ]] || not_recorded "request is not a request id"
    # A rollback's revision (AI-1277): the control plane matches the rollback by it.
    [[ -z "$REVISION" || "$REVISION" =~ ^[a-z][a-z0-9-]{0,99}$ ]] || not_recorded "revision is not a revision name"
    body=$(jq -cn --arg d "$IMAGE_DIGEST" --arg e "$ENVIRONMENT" --arg k "$KIND" --arg u "$URL" \
      --arg r "$REQUEST" --arg v "$REVISION" '{imageDigest: $d}
        + (if $e == "" then {} else {environment: $e} end)
        + (if $k == "" then {} else {kind: $k} end)
        + (if $u == "" then {} else {url: $u} end)
        + (if $r == "" then {} else {request: $r} end)
        + (if $v == "" then {} else {revision: $v} end)')
    path="/deployments"
    ;;
  finish)
    [[ "$DEPLOYMENT_ID" =~ ^[A-Za-z0-9-]{1,80}$ ]] || not_recorded "the start report returned no deployment id"
    [[ "$STATUS" =~ ^(succeeded|failed)$ ]] || not_recorded "status must be succeeded or failed"
    # A revision the caller names (the one it moved traffic to) is sent with either status: traffic
    # may have moved before a later check failed. Without one, only a succeeded deploy is serving
    # its candidate; after a failure the latest ready revision may be the previous good one, so a
    # failed report names no revision. A malformed name is dropped; the status still lands.
    revision=""
    if [ -n "$REVISION" ]; then
      [[ "$REVISION" =~ ^[a-z][a-z0-9-]{0,99}$ ]] && revision="$REVISION"
    elif [ "$STATUS" = succeeded ] && [ -n "$SERVICE" ] && [ -n "$REGION" ]; then
      revision=$(gcloud run services describe "$SERVICE" --region "$REGION" \
        --format='value(status.latestReadyRevisionName)' 2>/dev/null) || revision=""
    fi
    body=$(jq -cn --arg s "$STATUS" --arg r "$revision" \
      '{status: $s} + (if $r == "" then {} else {revision: $r} end)')
    path="/deployments/$DEPLOYMENT_ID/finish"
    ;;
  # AI-879 (ADR-0458): preview.yml on a PR says its preview is up; the control plane may start a
  # preview check of that head. Not a deployment record: nothing to finish.
  preview)
    [[ "$PR" =~ ^[1-9][0-9]{0,9}$ ]] || not_recorded "pr must be a PR number"
    [[ "$HEAD_SHA" =~ ^[0-9a-f]{40}$ ]] || not_recorded "head-sha must be a commit"
    [[ "$URL" =~ ^https://[^@[:space:]]+$ ]] || not_recorded "url must be https"
    body=$(jq -cn --argjson p "$PR" --arg h "$HEAD_SHA" --arg u "$URL" \
      '{pr: $p, headSha: $h, url: $u}')
    path="/deployments/preview"
    ;;
  *) not_recorded "phase must be start, finish or preview" ;;
esac

token=$(curl -sS --fail --max-time 10 -H "Authorization: bearer ${ACTIONS_ID_TOKEN_REQUEST_TOKEN:-}" \
  "$ACTIONS_ID_TOKEN_REQUEST_URL&audience=$CONTROL_PLANE_URL" | jq -r .value) || token=""
[ -n "$token" ] && [ "$token" != null ] || not_recorded "could not get an OIDC token"
echo "::add-mask::$token"

response="$RUNNER_TEMP/deployment-report.json"
# A start is not idempotent (a retried start after a lost answer would record twice), so only a
# finish is retried; a finish that already landed answers 409, which counts as recorded.
retry=0
[ "$PHASE" = finish ] && retry=2
code=$(curl -sS --max-time 15 --retry "$retry" -o "$response" -w '%{http_code}' -X POST \
  -H "Authorization: Bearer $token" -H "Content-Type: application/json" \
  --data "$body" "$CONTROL_PLANE_URL$path") || code=000
case "$code" in
  2??) ;;
  409) [ "$PHASE" = finish ] || not_recorded "the control plane answered HTTP 409" ;;
  # The control plane understood the start and refused it (wrong kind, or no succeeded deployment
  # of that digest). A caller may stop on this output; the step itself still exits 0.
  422)
    [ "$PHASE" = start ] && echo "refused=true" >> "$GITHUB_OUTPUT"
    not_recorded "the control plane refused it (HTTP 422)" ;;
  *) not_recorded "the control plane answered HTTP $code" ;;
esac

if [ "$PHASE" = preview ]; then
  outcome=$(jq -r '.outcome // ""' "$response" 2>/dev/null) || outcome=""
  echo "Preview reported to the control plane${outcome:+ ($outcome)}." >> "$GITHUB_STEP_SUMMARY"
elif [ "$PHASE" = start ]; then
  id=$(jq -r '.deploymentId // ""' "$response")
  [[ "$id" =~ ^[A-Za-z0-9-]{1,80}$ ]] || not_recorded "no deployment id in the answer"
  echo "deployment_id=$id" >> "$GITHUB_OUTPUT"
  echo "Deployment $id recorded as started." >> "$GITHUB_STEP_SUMMARY"
else
  echo "Deployment $DEPLOYMENT_ID recorded as $STATUS${revision:+ (revision $revision)}." >> "$GITHUB_STEP_SUMMARY"
fi
