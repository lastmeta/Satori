# Central's box as the deploy scripts reach it (sourced): S runs a command there; scp takes SSH_OPTS, PORT and HOST.
HOST=root@157.180.104.175
PORT=2222
KEY="${SATORI_SSH_KEY:-$HOME/.ssh/id_ed25519}"
SSH_OPTS=(-i "$KEY" -o BatchMode=yes -o StrictHostKeyChecking=accept-new)
S() { ssh "${SSH_OPTS[@]}" -p "$PORT" "$HOST" "$@"; }
