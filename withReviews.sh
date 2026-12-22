#!/usr/bin/env bash
# Run one foreground sesh command with a checkout-specific review service.
set -euo pipefail
umask 077
mode=$1
policy=$2
workspace=$3
shift 3

# Keep the original policy's relative credential paths valid.
network=$(mktemp "${policy%/*}/.review-network.XXXXXXXX")
cleanup() {
    if [[ -n ${server_pid:-} ]]; then
        kill "$server_pid" 2>/dev/null || true
        wait "$server_pid" 2>/dev/null || true
    fi
    rm -f -- "$network" "$network.token"
}
trap cleanup EXIT
trap 'exit 143' TERM
trap ':' INT
coproc REVIEW { exec node "${BASH_SOURCE[0]%/*}/reviewServer.js" "$workspace" "$network.token"; }
server_pid=$REVIEW_PID
if ! read -r -t 10 port <&"${REVIEW[0]}"; then
    echo 'sepi: review service failed. Use --no-reviews to skip it.' >&2
    exit 1
fi
jq -e --argjson port "$port" --arg token "$network.token" '
    .services += [{name: "review", port: $port, routes: ["POST /review"], bearerFile: $token}]
' "$policy" > "$network"
sesh "$mode" --network-config "$network" --env SEPI_REVIEW=1 "$@"
