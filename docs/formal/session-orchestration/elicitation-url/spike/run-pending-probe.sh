#!/usr/bin/env bash
set -e
cd "$(dirname "$0")"
shopt -s expand_aliases
source ~/.alias
# Match the existing live-spike provider selection without printing credentials.
copilot() { /home/dev/.nvm/versions/node/v26.13.1/bin/node ./probe-pending-tool.mjs "${PROBE_OUTPUT:-/tmp/ue-pending-tool-probe}" "${PROBE_SCENARIO:-}"; }
eval 'z-pilot'
