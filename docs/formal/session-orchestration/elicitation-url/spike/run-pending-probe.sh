#!/usr/bin/env bash
set -e
cd "$(dirname "$0")"
copilot() { "${SPIKE_NODE:-node}" ./probe-pending-tool.mjs "${PROBE_OUTPUT:-/tmp/ue-pending-tool-probe}" "${PROBE_SCENARIO:-}"; }
# Explicit provider settings or normal CLI authentication need no personal alias.
if [[ -f ~/.alias && -z ${COPILOT_PROVIDER_BASE_URL:-} ]]; then
  shopt -s expand_aliases
  source ~/.alias
  eval 'z-pilot'
else
  copilot
fi
