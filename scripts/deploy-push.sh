#!/usr/bin/env bash
# The daily push's server (push/, docs/design/push.md#the-server) on central, on the chain the app's build is on:
# RPC_URL is this deployment's VITE_BASE_RPC (deploy/build.env; one set in the environment wins, as in
# deploy-image.sh), TOKEN and ENGINE are src/chain/mainnet.js's. Typed by hand they stayed Base Sepolia's when the
# build moved to mainnet: until 2027-01-01 the server found no prediction of anyone and pushed every subscriber daily.
#
#   ./scripts/deploy-push.sh           when push/ changed, from a clean checkout: satori-push:<git short sha> (also
#                                      :latest) built on central and the satori-push container replaced, its data
#                                      (/root/satori-push/data: the VAPID key, the subscriptions) left as it is;
#                                      checks /push/key answers and prints the undo (the previous image)
#   ./scripts/deploy-push.sh --check   exits 1, saying both, when the live container is not on the build's three
#                                      (deploy.sh asks before it builds for app.satorinet.io)
#   ./scripts/deploy-push.sh --values  the build's three, as the container's environment lines
set -euo pipefail
cd "$(dirname "$0")/.."
. scripts/central.sh

# The build's chain as the server's three settings; off mainnet, whose addresses are the only ones it is given, none.
values() {
  local key value out
  while IFS='=' read -r key value; do
    case "$key" in VITE_CHAIN_ID | VITE_BASE_RPC) [ -n "${!key+set}" ] || export "$key=$value" ;; esac
  done < deploy/build.env
  out=$(node --input-type=module -e "
    import { MAINNET as M } from './src/chain/mainnet.js';
    const { VITE_CHAIN_ID: id, VITE_BASE_RPC: rpc } = process.env;
    if (Number(id) !== M.chainId) {
      console.error('deploy-push.sh: the build is on chain ' + id + ', and the push server is given the addresses of Base mainnet alone (src/chain/mainnet.js)');
      process.exit(1);
    }
    console.log(['RPC_URL=' + (rpc || M.rpcUrl), 'TOKEN=' + M.token, 'ENGINE=' + M.engine].join('\n'));
  ") || return 1
  # Each goes into a command line on central: nothing a shell reads as more than a word.
  case "$out" in *[!A-Za-z0-9_=:/.$'\n'-]*) echo "deploy-push.sh: a value no command line takes: $out" >&2; return 1 ;; esac
  echo "$out"
}
# Refuses unless the container that runs now has the same three.
check() {
  local want=$1 now
  now=$(S "docker inspect satori-push --format '{{range .Config.Env}}{{println .}}{{end}}'" | grep -E '^(RPC_URL|TOKEN|ENGINE)=' | sort) || true
  [ "$now" = "$(sort <<<"$want")" ] && return
  { echo "deploy-push.sh: the live push server is not on the build's chain. Live:"; echo "${now:-no satori-push container answered}" | sed 's/^/  /'
    echo "the build:"; sed 's/^/  /' <<<"$want"; echo "./scripts/deploy-push.sh puts it there."; } >&2
  return 1
}

WANT=$(values)
case "${1:-}" in
  '') ;;
  --values) echo "$WANT"; exit ;;
  --check) check "$WANT"; exit ;;
  *) sed -n '7,13p' "$0" >&2; exit 64 ;;
esac

# The image is named by the commit, so only committed work is deployed.
[ -z "$(git status --porcelain)" ] || { git status --short >&2; echo "deploy-push.sh: commit first" >&2; exit 1; }
SHA=$(git rev-parse --short HEAD)
DIR=/root/satori-push
CTX=$(mktemp)
tar -czf "$CTX" -C push push.mjs server.mjs Dockerfile
scp -q "${SSH_OPTS[@]}" -P "$PORT" "$CTX" "$HOST:$DIR/push.tgz"
rm -f "$CTX"
OLD=$(S "docker inspect -f '{{.Config.Image}}' satori-push 2>/dev/null || true")
RUN="docker run -d --name satori-push --network central-lite_default --restart unless-stopped -v $DIR/data:/data $(sed 's/^/-e /' <<<"$WANT" | paste -sd' ')"
UNDO="ssh -i $KEY -p $PORT $HOST 'docker rm -f satori-push; $RUN ${OLD:-satori-push:<previous sha>}'"
# data is the image's node user's (uid 1000); the old container goes only once the new image is built.
S "cd $DIR && rm -rf ctx && mkdir -p ctx data && chown 1000:1000 data && tar -xzf push.tgz -C ctx && docker build -q -t satori-push:$SHA -t satori-push:latest ctx >/dev/null && { docker rm -f satori-push >/dev/null 2>&1; $RUN satori-push:$SHA >/dev/null; }"

key=
for _ in $(seq 15); do
  key=$(curl -fsS "https://app.satorinet.io/push/key" 2>/dev/null) && break
  sleep 1
done
[ -n "$key" ] || { echo "app.satorinet.io/push/key does not answer; undo: $UNDO" >&2; exit 1; }
check "$WANT" || { echo "undo: $UNDO" >&2; exit 1; }
echo "satori-push:$SHA runs (was ${OLD:-none}) on:"; sed 's/^/  /' <<<"$WANT"
echo "undo: $UNDO"
