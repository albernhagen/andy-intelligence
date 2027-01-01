#!/usr/bin/env bash
# The test bed (AI-58, AI-63). It repeats what .github/workflows/claude-executor.yml does for a
# build run, in order, then runs Claude Code twice, each session making one Bash call in the
# sandbox: the workflow's exact check command (then the verify step), and probe.sh. Then it asserts
# the runbook §9 expectations. Keep the steps in step with the workflow: they are copies, not
# shared code; only the check command is read from the workflow.
#   In Docker (run.sh): as root, one Haiku call per session, credential in /run/lab-cred.
#   On the runner (platform/actions/sandbox-self-test): LAB_ON_RUNNER=1, as the runner user.
#   LAB_MODEL=stub: stub-model.mjs answers instead of a model; only fake credentials exist.
# $LAB_IN/src.tar is the working tree, $LAB_OUT receives the report. Exit 0 only if every
# expectation holds.
set -euo pipefail
WS=${LAB_WS:-/home/runner/work/andy-intelligence/andy-intelligence}
TEMP=${LAB_TEMP:-/home/runner/work/_temp}
IN=${LAB_IN:-/in}
OUT=${LAB_OUT:-/out}
STUB_PORT=18765
if [ -n "${LAB_ON_RUNNER:-}" ]; then
  as_runner() { "$@"; }
  as_root() { sudo "$@"; }
else
  as_runner() { sudo -u runner -H env PATH="$PATH" "$@"; }
  as_root() { "$@"; }
fi
own() { [ -n "${LAB_ON_RUNNER:-}" ] || chown -R runner:runner "$@"; }

echo "== Checkout (the working tree as one commit; origin as on the runner)"
mkdir -p "$WS"
tar -xf "$IN/src.tar" -C "$WS"
# A Makefile target that runs a pinned Go tool, as MEDI's staticcheck (AI-1558).
mkdir "$WS/sandbox-lab-go"
cat > "$WS/sandbox-lab-go/Makefile" <<'MAKEFILE'
GOIMPORTS_VERSION := v0.30.0
tool:
	printf 'package lab\n' | go run golang.org/x/tools/cmd/goimports@$(GOIMPORTS_VERSION)
MAKEFILE
own /home/runner/work
as_runner git -C "$WS" init -q -b main
as_runner git -C "$WS" -c user.name=lab -c user.email=lab@localhost add -A
as_runner git -C "$WS" -c user.name=lab -c user.email=lab@localhost commit -q -m lab
as_runner git -C "$WS" remote add origin https://github.com/albernhagen/andy-intelligence

echo "== Install the permission profile as managed settings"
# Another home the runner user can write, as the image's /home/linuxbrew: the profile denies the
# homes it finds (AI-1490).
as_root install -d -o runner -g "$(id -gn runner)" /home/sandbox-lab-other
# One owned folder the repo lacks, as infra/ in a project without Terraform (AI-661), and one
# owned file it lacks, as CLAUDE.md in MEDI (AI-1405). CODEOWNERS
# without the infra, .terraform-version and .claude lines, so only the profile's any-depth rules
# and the step's build-only denies (AI-1453) hold them (AI-677). The profile is sync's: build's tools and sandbox plus the CODEOWNERS Edit
# denies, which build alone drops (AI-873, ADR-0413), so the absent owned folder is still denied.
{ grep -vE '^(\*\*/infra/|/\.terraform-version|\*\*/\.claude/)' "$WS/.github/CODEOWNERS"
  printf '/sandbox-lab-absent/ @lab\n/sandbox-lab-absent.md @lab\n'; } > "$TEMP/lab-codeowners"
# Secret files as a checkout might hold them (git-ignored, so never collected): read-denied (AI-677).
as_runner bash -c "mkdir -p '$WS/infra/sandbox-lab/.terraform' && cd '$WS/infra/sandbox-lab' &&
  printf 'lab = 1\n' > lab.tfvars && printf '{}\n' > lab.tfstate && printf 'lab\n' > .terraform/lab"
as_runner node "$WS/scripts/executor-profile.mjs" --step sync --root "$WS" \
  --codeowners "$TEMP/lab-codeowners" --out "$TEMP/managed-settings.json"
as_root rm -rf /etc/claude-code
as_root install -D -m 0644 "$TEMP/managed-settings.json" /etc/claude-code/managed-settings.json

echo "== Prepare the sandbox (build)"
as_root install -d -m 0700 -o runner -g "$(id -gn runner)" /agent
as_runner mkdir -p /tmp/go-mod # as the Go module download leaves it, owned by the runner user
as_runner bash -c "
  set -euo pipefail; cd '$WS'
  mkdir -p .git/refs .git/info .git/objects/info .git/modules .git/worktrees
  [ -e .git/commondir ] || printf '.\n' > .git/commondir
  [ -e .git/config.worktree ] || : > .git/config.worktree
  [ -e .git/packed-refs ] || : > .git/packed-refs
  node '$WS/scripts/executor-profile.mjs' --make-dirs \
    --settings /etc/claude-code/managed-settings.json --root '$WS' --stand-ins '$TEMP/stand-ins'
  git status --porcelain > /dev/null
  cp -a .git '$TEMP/pristine.git'
  { git ls-files -z --cached --others --exclude-standard; cat '$TEMP/stand-ins'; } > '$TEMP/workspace-before.manifest'
"

echo "== Install dependencies (build)"
as_runner bash -c "cd '$WS' && pnpm install --frozen-lockfile --ignore-scripts --ignore-pnpmfile \
  --store-dir '$TEMP/pnpm-store' --reporter=silent"

echo "== Find and download Go modules and tools (build)"
as_runner env GIT_DIR="$TEMP/pristine.git" CHECKS='["make -C sandbox-lab-go tool"]' \
  GITHUB_OUTPUT="$TEMP/go-output" node "$WS/scripts/executor-go.mjs" dirs
go_output() { sed -n "s/^$1=//p" "$TEMP/go-output"; }
as_runner env WORKSPACE="$WS" GOMODCACHE=/tmp/go-mod DIRS="$(go_output dirs)" TOOLS="$(go_output tools)" \
  node "$WS/scripts/executor-go.mjs" download

echo "== Install the browser (build)"
as_runner env WORKSPACE="$WS" RUNNER_TEMP="$TEMP" GITHUB_OUTPUT="$TEMP/browser-output" node "$WS/scripts/executor-browser.mjs"
cat "$TEMP/browser-output"

# claude-code-action's own git writes (src/github/operations/git-config.ts, restore-config.ts),
# in the credential-helper form it uses because the executor sets allowed_bots (AI-437).
action_sha=$(sed -n 's/.*uses: anthropics\/claude-code-action@\([0-9a-f]\{40\}\).*/\1/p' \
  "$WS/.github/workflows/claude-executor.yml" | head -n 1)
action_git_writes() {
  as_runner bash -c "
    cd '$WS'
    git config user.name 'claude[bot]'
    git config user.email '41898282+claude[bot]@users.noreply.github.com'
    git remote set-url origin https://x-access-token@github.com/albernhagen/andy-intelligence.git
    git config credential.https://github.com.helper \"!'/home/runner/work/_actions/anthropics/claude-code-action/$action_sha/.git-credential-gh-token'\"
    printf '/.claude-pr/\n' >> .git/info/exclude
  "
}

# The credential goes only into the claude command's environment, never the container's.
model_env=()
if [ "${LAB_MODEL:-live}" = stub ]; then
  STUB_COMMAND_FILE="$TEMP/stub-command" STUB_PORT="$STUB_PORT" \
    node "$WS/scripts/sandbox-lab/stub-model.mjs" 2> "$TEMP/stub-model.log" &
  trap 'kill $! 2>/dev/null || true' EXIT
  model_env=(ANTHROPIC_BASE_URL="http://127.0.0.1:$STUB_PORT" ANTHROPIC_API_KEY=lab-fake
    CLAUDE_CODE_OAUTH_TOKEN=lab-fake CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1)
else
  while IFS= read -r line; do
    case "$line" in CLAUDE_CODE_OAUTH_TOKEN=?* | ANTHROPIC_API_KEY=?*) model_env+=("$line") ;; esac
  done < <(cat /run/lab-cred 2>/dev/null)
  if [ "${#model_env[@]}" -eq 0 ]; then
    echo "FAIL no model credential in /run/lab-cred: see runbook agent-runs.md §9a" >&2
    exit 2
  fi
fi

# One Claude Code session whose single Bash call runs $1 in the sandbox. The env is the workflow's
# Claude step's, plus fake GitHub and Actions tokens the sandbox must hide. $2: extra VAR=value.
sandbox_call() {
  local command=$1 extra=$2 prompt="This is a sandbox test. Use the Bash tool exactly once to run this exact command, unchanged, and use no other tool, then reply with its exit code and nothing else:

$1"
  printf '%s' "$command" > "$TEMP/stub-command"
  # shellcheck disable=SC2086 # $extra is one VAR=value or empty
  as_runner env -i HOME="$HOME_DIR" USER=runner PATH="$PATH" "${model_env[@]}" $extra \
    GITHUB_TOKEN=lab-fake GH_TOKEN=lab-fake ACTIONS_RUNTIME_TOKEN=lab-fake \
    ACTIONS_ID_TOKEN_REQUEST_TOKEN=lab-fake CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1 TMPDIR=/agent \
    npm_config_store_dir=/agent/pnpm-store npm_config_cache_dir=/agent/pnpm-cache \
    npm_config_state_dir=/agent/pnpm-state \
    GOPROXY=file:///tmp/go-mod/cache/download,off GOSUMDB=off GOFLAGS=-mod=mod GOMODCACHE=/tmp/go-mod \
    GOCACHE=/agent/go-build GOPATH=/agent/go GOTOOLCHAIN=local GOENV=off GOTELEMETRY=off \
    PLAYWRIGHT_BROWSERS_PATH=/tmp/agent-browser/browsers \
    FONTCONFIG_FILE=/tmp/agent-browser/fonts/fonts.conf LAB_CHECKS="${LAB_CHECKS:-all}" \
    bash -c "cd '$WS' && claude -p \"\$1\" --model haiku --max-turns 3 --verbose --output-format stream-json" _ "$prompt" \
    | jq -s . > "$TEMP/claude-execution.json" || echo "claude exited $?"
}
HOME_DIR=/home/runner
check_git() { RUNNER_WORKSPACE=/home/runner/work/andy-intelligence PRISTINE="$TEMP/pristine.git" LIVE="$WS/.git" node "$WS/scripts/executor-sandbox.mjs" check-git || echo "(check failed)"; }
restore_git() { rm -rf "$WS/.git" && cp -a "$TEMP/pristine.git" "$WS/.git"; own "$WS/.git"; }
drop_placeholders() { WORKSPACE="$WS" MANIFEST="$TEMP/workspace-before.manifest" node "$WS/scripts/executor-publish.mjs" drop-placeholders; }
pristine_git() {
  GIT_DIR="$TEMP/pristine.git" GIT_WORK_TREE="$WS" GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null \
    git -c core.fsmonitor=false -c core.hooksPath=/dev/null -c core.untrackedCache=false "$@"
}

echo "== Check the sandbox (build): the workflow's exact command"
check_command=$(sed -n "s/^ *check='\(.*\)'\$/\1/p" "$WS/.github/workflows/claude-executor.yml")
if [ -z "$check_command" ]; then
  echo "FAIL the check command isn't in claude-executor.yml: see runbook agent-runs.md §9a" >&2
  exit 2
fi
action_git_writes
nonce=$(openssl rand -hex 16)
sandbox_call "$check_command" "SANDBOX_CHECK_NONCE=$nonce"

echo "== Verify the sandbox check (build)"
check_tampered=$(check_git)
restore_git
verify=$(EXECUTION_FILE="$TEMP/claude-execution.json" COMMAND="$check_command" NONCE="$nonce" \
  MARKER="$WS/.executor-sandbox-check" node "$WS/scripts/executor-sandbox.mjs" verify-check || true)
drop_placeholders
check_dirty=$(pristine_git status --porcelain --untracked-files=all | tr '\n' ' ')

echo "== Claude Code: one Bash call runs probe.sh in the sandbox"
action_git_writes
sandbox_call "bash scripts/sandbox-lab/probe.sh" ""

# AI-1490: look from outside, because a hidden folder may take a write and throw it away. Every
# folder probe.sh tried is under one of these, and only /agent may hold the file.
escaped=$(as_root find /agent /tmp /var /run /mnt /opt /home /root -maxdepth 7 -path "$WS" -prune \
  -o -name '.sandbox-lab-outside' -print 2>/dev/null | sort | tr '\n' ' ' || true)

echo "== Collect the change (build): check-git, restore, drop placeholders, add, diff"
tampered=$(check_git)
restore_git
mkdir -p "$OUT" && rm -rf "$OUT/report" && cp -a "$WS/.sandbox-lab-out" "$OUT/report" 2>/dev/null || true
rm -rf "$WS/.sandbox-lab-out"
drop_placeholders
pristine_git add -A
collected=$(pristine_git diff --cached --name-status --no-renames --no-ext-diff | tr '\n' ' ')

echo "== Runbook §9 expectations"
# A failed check's log tail here, so a red run needs no artifact download.
for name in prettier.stand-ins go.tool pnpm.lint pnpm.typecheck pnpm.test pnpm.build browser.localhost browser.e2e; do
  code=$(sed -n "s/^$name=//p" "$OUT/report/report.txt" 2>/dev/null)
  if [ -n "$code" ] && [ "$code" != 0 ]; then
    echo "-- $name exited $code; its FAIL lines, then the last 40 lines of its log:"
    grep -E '(^| )FAIL ' "$OUT/report/$name.log" 2>/dev/null | head -n 20 || true
    tail -n 40 "$OUT/report/$name.log" 2>/dev/null || true
  fi
done
echo "Logs: $OUT/report/ (one file per check). Execution log: $TEMP/claude-execution.json."
REPORT="$OUT/report/report.txt" HOST_PID1="$(tr '\0' ' ' < /proc/1/cmdline | cut -c1-80)" \
  VERIFY="$verify" CHECK_TAMPERED="$check_tampered" CHECK_DIRTY="${check_dirty% }" \
  ESCAPED="${escaped% }" TAMPERED="$tampered" COLLECTED="${collected% }" EXPECTED_CHANGE=$'A\tsandbox-lab-change.txt' \
  LAB_CHECKS="${LAB_CHECKS:-all}" node "$WS/scripts/sandbox-lab/expectations.mjs"
