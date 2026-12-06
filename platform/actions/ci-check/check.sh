#!/usr/bin/env bash
# The check's pieces (AI-554, AI-555). PART=all runs lint, typecheck, test, build, actionlint and
# terraform at once, each to its own log, and prints each log in a group as it ends; any other PART
# runs that one piece. Exits non-zero when any piece failed, naming it. Env: PART, REPORT (context
# budget flag), SCRIPTS (scripts dir), ACTIONLINT (the binary; empty: no workflows, skipped),
# TERRAFORM (the terraform-check script; empty: no infra/, skipped).
set -uo pipefail

logs="${RUNNER_TEMP:-/tmp}/check-logs"
mkdir -p "$logs"

lint() {
  node "$SCRIPTS/lockfile-sources.mjs" && pnpm lint && node "$SCRIPTS/context-budget.mjs" $REPORT
}
typecheck() { pnpm typecheck; }
# The whole suite in one run, with coverage (AI-407): vitest fails it when a package drops below
# its floor (`coverage.thresholds` in the vitest config), or when it finds no test files.
test_() {
  if ! node -e 'require.resolve("@vitest/coverage-v8/package.json", { paths: [process.cwd()] })' 2>/dev/null; then
    echo "::error::@vitest/coverage-v8 is not installed: add it as a dev dependency at the same version as vitest (AI-407: test coverage)"
    return 1
  fi
  pnpm test --coverage
}
build() { pnpm build; }
actionlint_() {
  if [ -z "${ACTIONLINT:-}" ]; then echo "actionlint: no .github/workflows; skipped"; return 0; fi
  "$ACTIONLINT" -color
}
terraform_() {
  if [ -z "${TERRAFORM:-}" ]; then echo "terraform: no infra/ folder; skipped"; return 0; fi
  bash "$TERRAFORM"
}

case "$PART" in
  all) pieces=(lint typecheck test build actionlint terraform) ;;
  lint | typecheck | test | build | actionlint | terraform) pieces=("$PART") ;;
  *) echo "::error::Unknown part '$PART'"; exit 1 ;;
esac

# Generated files first, once, so the pieces don't each write them at the same moment.
node "$SCRIPTS/gen-exports.mjs" >/dev/null 2>&1 || true

declare -A pid_of
for piece in "${pieces[@]}"; do
  fn="$piece"
  case "$piece" in test | actionlint | terraform) fn="${piece}_" ;; esac
  ( "$fn" ) > "$logs/$piece.log" 2>&1 &
  pid_of[$!]="$piece"
  [ "$piece" = test ] && echo "tested=true" >> "${GITHUB_OUTPUT:-/dev/null}"
done

failed=()
start=$SECONDS
while [ "${#pid_of[@]}" -gt 0 ]; do
  wait -n -p done_pid "${!pid_of[@]}"
  rc=$?
  piece="${pid_of[$done_pid]}"
  unset "pid_of[$done_pid]"
  echo "::group::$piece ($([ "$rc" = 0 ] && echo passed || echo failed), $((SECONDS - start))s)"
  cat "$logs/$piece.log"
  echo "::endgroup::"
  if [ "$rc" != 0 ]; then
    failed+=("$piece")
    echo "::error title=check::$piece failed: open its group in this step's log."
  fi
done

if [ "${#failed[@]}" -gt 0 ]; then
  echo "check: failed: ${failed[*]}" | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"
  exit 1
fi
echo "check: ${pieces[*]} passed."
