#!/usr/bin/env bash
# Installs the checksum-verified actionlint release binary to $RUNNER_TEMP/actionlint (no
# third-party action). Shared by this action and ci-check's `check` (AI-555).
set -euo pipefail
VERSION=1.7.12
# sha256 of actionlint_${VERSION}_linux_amd64.tar.gz from the release's checksums.txt
SHA256=8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8
curl -sSfLo "$RUNNER_TEMP/actionlint.tar.gz" \
  "https://github.com/rhysd/actionlint/releases/download/v${VERSION}/actionlint_${VERSION}_linux_amd64.tar.gz"
echo "${SHA256}  $RUNNER_TEMP/actionlint.tar.gz" | sha256sum -c -
tar -xzf "$RUNNER_TEMP/actionlint.tar.gz" -C "$RUNNER_TEMP" actionlint
