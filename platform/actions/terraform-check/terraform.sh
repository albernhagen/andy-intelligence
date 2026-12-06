#!/usr/bin/env bash
# terraform fmt -check, then init (no backend), validate and, where there is a tests/ folder,
# terraform test in every folder with .tf files under infra/ and template/infra/. Needs terraform
# on PATH. Shared by this action and ci-check's `check` (AI-555). Providers download once into a
# shared plugin cache instead of once per folder.
set -euo pipefail
roots=infra
[ -d template/infra ] && roots="$roots template/infra"
export TF_PLUGIN_CACHE_DIR="${TF_PLUGIN_CACHE_DIR:-${RUNNER_TEMP:-/tmp}/terraform-plugins}"
mkdir -p "$TF_PLUGIN_CACHE_DIR"
for root in $roots; do terraform fmt -check -recursive "$root"; done
for dir in $(find $roots -name '*.tf' -not -path '*/.terraform/*' -exec dirname {} \; | sort -u); do
  echo "terraform: $dir"
  terraform -chdir="$dir" init -backend=false -input=false
  terraform -chdir="$dir" validate
  if compgen -G "$dir/tests/*.tftest.hcl" > /dev/null; then
    terraform -chdir="$dir" test
  fi
done
