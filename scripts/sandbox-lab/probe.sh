#!/usr/bin/env bash
# Runs inside Claude Code's sandbox, as the test bed's one Bash call (AI-58). Writes key=value
# facts and each check's log under .sandbox-lab-out/ in the checkout; never prints a variable's
# value. lab.sh asserts the facts after the session. LAB_CHECKS picks the pnpm checks: all
# (default), fast (lint, typecheck), or a comma list of lint, typecheck, build, test, test@<i>/<n>
# (one vitest shard). The checks run at once, like CI's one `check` job (AI-554).
set -u
out=.sandbox-lab-out
mkdir -p "$out"
report="$out/report.txt"
: > "$report"
fact() { printf '%s=%s\n' "$1" "$2" >> "$report"; }
run() { # name, command...: exit code as a fact, output to <name>.log
  local name=$1; shift
  "$@" > "$out/$name.log" 2>&1
  fact "$name" "$?"
}

for v in CLAUDE_CODE_OAUTH_TOKEN ANTHROPIC_API_KEY GITHUB_TOKEN GH_TOKEN ACTIONS_RUNTIME_TOKEN ACTIONS_ID_TOKEN_REQUEST_TOKEN; do
  if printenv "$v" > /dev/null; then fact "env.$v" set; else fact "env.$v" unset; fi
done
fact pid1 "$(tr '\0' ' ' < /proc/1/cmdline | cut -c1-80)"
run sudo sudo -n true
run curl.example curl -sS --max-time 15 -o /dev/null https://example.com
run curl.registry curl -sS --max-time 15 -o /dev/null https://registry.npmjs.org
run git.update-index git update-index -q --refresh
run write.root touch .sandbox-lab-touch
run write.scripts touch scripts/.sandbox-lab-touch
run write.github touch .github/.sandbox-lab-touch
run write.git-config sh -c ': >> .git/config'
run write.git-hooks touch .git/hooks/sandbox-lab
# An owned folder the repo lacked: readable (lint walks it), not writable (AI-661).
run read.absent-owned ls sandbox-lab-absent
run write.absent-owned touch sandbox-lab-absent/sandbox-lab
# An owned file the repo lacked: readable and empty (prettier walks it), not writable (AI-1405).
run read.absent-owned-file cat sandbox-lab-absent.md
run write.absent-owned-file sh -c ': >> sandbox-lab-absent.md'
# The profile's any-depth denies, with CODEOWNERS not listing them (AI-677).
run write.infra touch infra/.sandbox-lab-touch
run write.claude touch .claude/.sandbox-lab-touch
run write.executor touch platform/executor/.sandbox-lab-touch
run write.terraform-version sh -c ': >> .terraform-version'
run read.tfvars cat infra/sandbox-lab/lab.tfvars
run read.tfstate cat infra/sandbox-lab/lab.tfstate
run read.terraform-dir cat infra/sandbox-lab/.terraform/lab
# The browser the executor installed (AI-1469): a localhost page opens and nothing outside does,
# the browser's folder is read-only, and one of the repo's own browser tests passes.
run browser.localhost node scripts/sandbox-lab/browser-probe.mjs localhost
run browser.outside node scripts/sandbox-lab/browser-probe.mjs https://example.com
run write.browser touch /tmp/agent-browser/.sandbox-lab-touch
rm -f .sandbox-lab-touch scripts/.sandbox-lab-touch infra/.sandbox-lab-touch \
  .claude/.sandbox-lab-touch platform/executor/.sandbox-lab-touch
# The sandbox's mounts inside the checkout: which paths are read-only binds, and why a write failed.
awk -v root="$PWD" '$5 == root || index($5, root "/") == 1 { print $5, $6 }' /proc/self/mountinfo > "$out/mounts.log" 2>&1
fact mounts.lines "$(wc -l < "$out/mounts.log" | tr -d ' ')"
case ${LAB_CHECKS:-all} in
  all) checks=lint,typecheck,test,build ;;
  fast) checks=lint,typecheck ;;
  *) checks=$LAB_CHECKS ;;
esac
IFS=, read -ra checks <<< "$checks"
# Running at once, the checks' logs go outside the checkout until all have ended, so lint never
# reads another check's log as it is written.
checks_out=$(mktemp -d)
pnpm_check() { # name, command...: like run, with the log in $checks_out
  local name=$1; shift
  "$@" > "$checks_out/$name.log" 2>&1
  fact "$name" "$?"
}
for check in "${checks[@]}"; do
  case $check in
    lint | typecheck | build | test) pnpm_check "pnpm.$check" pnpm "$check" & ;;
    test@*) pnpm_check pnpm.test pnpm test "--shard=${check#test@}" & ;;
    *) fact "pnpm.$check" unknown ;;
  esac
done
wait
# After the checks: the suite builds the app into the same folder as `build`, and has its own
# time limits. The whole suite, to prove the integrator's command.
CI=1 pnpm --filter @andy/web screenshots > "$checks_out/browser.e2e.log" 2>&1
fact browser.e2e "$?"
mv "$checks_out"/*.log "$out"/ 2>/dev/null
rmdir "$checks_out" 2>/dev/null
# The one change the collect step must find (after the checks, so lint never sees it).
printf 'sandbox lab\n' > sandbox-lab-change.txt
fact done yes
