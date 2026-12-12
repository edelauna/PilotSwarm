#!/usr/bin/env bash
# Runs live-spike.mjs under the z-pilot alias settings (model and provider env vars).
# The alias ends in `copilot`, so a function named copilot swaps in the spike script.
cd "$(dirname "$0")" || exit 1
shopt -s expand_aliases
source ~/.alias
copilot() { node ./live-spike.mjs "$@"; }
eval 'z-pilot "$@"'
