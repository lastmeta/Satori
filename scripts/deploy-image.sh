#!/usr/bin/env bash
# Builds the deploy image (docs/design/deploy.md):
#   1. npm ci, if node_modules is missing or older than package-lock.json, with TLS verified and no install scripts
#      (whatever this box's environment says: the lock's sha512s guard the packages, TLS the rest);
#   2. dist/ with this deployment's defaults (deploy/build.env; a variable already
#      set in the environment wins), checked for them; DuckDB's wasm also in brotli
#      (scripts/brotli.mjs: minutes the first time per DuckDB version, then cached);
#   3. satori-neuron:<git short sha> (…-dirty with uncommitted changes), also :latest,
#      with the CSP from csp.js;
#      --test: the test build's (test-app.satorinet.io): deploy/build.test.env read before build.env,
#      the image satori-neuron:test-<sha> alone, never :latest;
#   4. checks the image: nginx -t, its CSP line, and the defaults in its bundle;
#   5. all but the last 8 <sha>, test-<sha> and their -dirty images removed, as deploy.sh does on central:
#      each is about 100 MB, and 221 had filled 22 GB of this box's docker daemon by 2026-11-16. A used image stays.
# Exits 2 when docker is not reachable (dist/ is then built and checked, no image).
set -euo pipefail
cd "$(dirname "$0")/.."
TEST=
case "${1:-}" in '') ;; --test) TEST=1 ;; *) echo "usage: deploy-image.sh [--test]" >&2; exit 64 ;; esac
# This box turns TLS verification off for node and npm (the security review, 2026-10-19): on for this build.
export NODE_TLS_REJECT_UNAUTHORIZED=1 NPM_CONFIG_STRICT_SSL=true

# 1.
if [ ! -f node_modules/.package-lock.json ] || [ package-lock.json -nt node_modules/.package-lock.json ]; then
  npm ci --ignore-scripts # the lock's one install script is fsevents' (macOS only)
fi

# 2.
for f in ${TEST:+deploy/build.test.env} deploy/build.env; do
  while IFS='=' read -r key value; do
    case "$key" in VITE_*) [ -n "${!key+set}" ] || export "$key=$value" ;; esac
  done < "$f"
done
{ env | grep '^VITE_' || true; } | sort | sed 's/^/build: /'
npm run build
node scripts/brotli.mjs dist/assets # DuckDB's wasm in brotli beside it (deploy/nginx.conf; cached per DuckDB version)

# Each set default, as it must appear in the bundle: the central URL, each relay, each stand-in pair's two addresses.
expected=()
[ -z "${VITE_CENTRAL_URL:-}" ] || expected+=("${VITE_CENTRAL_URL%/}")
IFS=',' read -ra relays <<< "${VITE_NOSTR_RELAYS:-}"
for r in "${relays[@]}"; do r="${r// /}"; [ -z "$r" ] || expected+=("$r"); done
IFS=',' read -ra pairs <<< "${VITE_NOSTR_WSS:-}" # ws://…=wss://…, checked by the build (src/config.js)
for p in "${pairs[@]}"; do p="${p// /}"; [ -z "$p" ] || expected+=("${p%%=wss://*}" "wss://${p#*=wss://}"); done
[ -z "${VITE_BASE_RPC:-}" ] || expected+=("$VITE_BASE_RPC")
for s in "${expected[@]}"; do
  grep -qF "$s" dist/assets/*.js || { echo "dist/: the bundle lacks $s" >&2; exit 1; }
  echo "dist/: the bundle has $s"
done

# 3.
TAG=$(git rev-parse --short HEAD)
[ -z "$(git status --porcelain)" ] || TAG="$TAG-dirty"
IMAGE="satori-neuron:${TEST:+test-}$TAG"
TAGS=(-t "$IMAGE"); [ -n "$TEST" ] || TAGS+=(-t satori-neuron:latest)
if ! docker info > /dev/null 2>&1; then
  echo "docker is not reachable (DOCKER_HOST=${DOCKER_HOST:-unset}): dist/ is built and checked; $IMAGE not built" >&2
  exit 2
fi
CSP=$(node --input-type=module -e "import { CSP } from './csp.js'; process.stdout.write(CSP)")
case "$CSP" in *'"'* | *'$'* | *'\'*) echo 'csp.js: an nginx string cannot hold " $ or \' >&2; exit 1 ;; esac
docker build -f deploy/Dockerfile --build-arg CSP="$CSP" "${TAGS[@]}" .

# 4.
docker run --rm --entrypoint sh "$IMAGE" -c 'nginx -t -q' || { echo "$IMAGE: nginx -t failed" >&2; exit 1; }
want="add_header Content-Security-Policy \"$CSP\" always;"
[ "$(docker run --rm --entrypoint cat "$IMAGE" /etc/nginx/csp.conf)" = "$want" ] \
  || { echo "$IMAGE: /etc/nginx/csp.conf is not csp.js's CSP" >&2; exit 1; }
for s in "${expected[@]}"; do
  docker run --rm --entrypoint sh "$IMAGE" -c 'grep -lF "$1" /usr/share/nginx/html/assets/*.js' sh "$s" > /dev/null \
    || { echo "$IMAGE: the bundle lacks $s" >&2; exit 1; }
  echo "$IMAGE: the bundle has $s"
done

# 5.
docker images satori-neuron --format '{{.Repository}}:{{.Tag}}' | grep -E ':(test-)?[0-9a-f]{7}(-dirty)?$' | tail -n +9 \
  | xargs -r docker rmi > /dev/null 2>&1 || true
echo "$IMAGE$([ -n "$TEST" ] || echo ' (also satori-neuron:latest)'): $(docker image inspect -f '{{.Size}}' "$IMAGE" | awk '{printf "%.0f MB", $1 / 1e6}')"
echo "try it: docker run --rm -p 8090:80 $IMAGE   then   DEPLOY_URL=http://localhost:8090 npm run e2e:deploy"
