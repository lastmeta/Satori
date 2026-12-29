# Deploy: app.satorinet.io (the Satori app)

The app is a static site, so a deployment is one container of files. The
image `satori-neuron` is nginx serving `dist/`. It runs on Satori Central
(the host of `network.satorinet.io`), behind the nginx-proxy that is already
there. The proxy owns ports 80 and 443 and terminates TLS. The container
serves plain http on port 80, to the proxy only. The app lives at
`app.satorinet.io` (moved from `neuron.satorinet.io` on 2026-10-23, when the
term "neuron" began to be phased out for the Satori app). `neuron.satorinet.io`
and `satori.satorinet.io` only redirect there (301, path and query kept),
because each origin is a separate browser storage: one name means one neuron
per browser. A neuron made at `neuron.satorinet.io` is not
seen at `app.satorinet.io`; it is restored from its words. The container is
still `satori-neuron`.

```
browser ─ https://neuron.satorinet.io (or satori.) ─ 301 ─▶ https://app.satorinet.io
browser ─ https://app.satorinet.io ─▶ nginx-proxy on central (:443, TLS) ─ http :80 ─▶ satori-neuron (nginx, dist/)

then, from the page in the browser:  central (VITE_CENTRAL_URL) · wss:// relays · the Base RPC
```

The container only serves files. The neuron runs in each visitor's browser,
which calls central, the relays and the Base RPC itself, so none of that
traffic passes through this container.

## The files

| File | Does |
|---|---|
| `deploy/Dockerfile` | `nginx:1.30.5-alpine3.24`, pinned by the digest of its index (stable; the amd64 image was built 2026-09-23). Writes `/etc/nginx/csp.conf` from the `CSP` build argument (`add_header Content-Security-Policy "…" always;`) and empties the default site. Copies `deploy/nginx.conf` over `conf.d/default.conf` and `dist/` into the html root. Writes a `.gz` beside each html, js, css, wasm, txt and webmanifest file. Runs `nginx -t`. |
| `deploy/nginx.conf` | The server ([below](#what-it-sends)). |
| `deploy/build.env` | This deployment's [build variables](#build-variables). |
| `scripts/deploy-image.sh` | Turns TLS verification back on for its own run (`NODE_TLS_REJECT_UNAUTHORIZED=1`, `NPM_CONFIG_STRICT_SSL=true`: this box's shell turns both off, the security review, 2026-10-19). Runs `npm ci --ignore-scripts` (the lock's one install script is fsevents', macOS only) if `node_modules` is missing or older than the lock file. Builds `dist/` with `deploy/build.env` (a variable already set in the environment wins) and checks the bundle for those values. Writes DuckDB's wasm in brotli beside it (`scripts/brotli.mjs`, [compression](#compression)). Builds `satori-neuron:<git short sha>` (`-dirty` with uncommitted changes) and tags it `:latest`, passing the CSP from `csp.js`; `--test` reads `deploy/build.test.env` before `deploy/build.env` and tags `satori-neuron:test-<sha>` alone. Then checks the image: `nginx -t`, its CSP line equal to `csp.js`'s, and the values in its bundle, and removes all but the last 8 of its images (`<sha>`, `test-<sha>`, each also `-dirty`; one a container uses stays). Exits 2 if docker is not reachable; `dist/` is then built and checked, but there is no image. |
| `.dockerignore` | The build context is the repo; only `dist/` and `deploy/nginx.conf` go in. |
| `e2e/deploy.spec.js` | `npm run e2e:deploy`: the image (or a deployment) at `DEPLOY_URL` ([verify](#verify)). |

`csp.js` is the only source of the CSP. The script reads it with node and
passes it as a build argument, and the image writes the header line from it.
Neither file holds a copy. The script refuses a CSP that contains `"`, `$` or
`\`, because nginx would read those inside its string.

## What it sends

Every response, 404s included, carries:

- `Content-Security-Policy` (`csp.js`'s `CSP`, a build's: `connect-src
  'self' https: wss:` with no `ws:`, and `form-action 'none'`; scripts only
  the app's own; inline styles, `blob:` images, Reown's font and
  WalletConnect's Verify frame for the phone wallets' screens
  ([wallets.md](wallets.md#a-connected-wallet)); the dev
  server sends `DEV_CSP`, the same with `ws:` for its `ws://localhost` test
  relay). It sits at the server level; the one location with an
  `add_header` of its own (the wasm's, for brotli, [below](#compression))
  includes it again, because an `add_header` in a location drops the
  server's headers there;
- `X-Content-Type-Options: nosniff`;
- `Strict-Transport-Security: max-age=63072000; includeSubDomains` (two
  years, 2026-10-19, the security review): once a browser has seen it over
  https it never asks for `http://app.satorinet.io` again, so a hostile
  network can't answer a typed http address with a look-alike page asking for
  the words. No `preload` (that waits until every satorinet.io name is
  https-only). Browsers ignore it over plain http, which the container
  speaks: the front proxy on central terminates TLS and passes it through,
  as it passes the CSP (nginx's `proxy_pass` keeps upstream headers). The
  `neuron.` and `satori.satorinet.io` 301s are the proxy's own answer and
  carry none, and `includeSubDomains` here covers only names under
  `app.satorinet.io`.

| Path | Cache-Control | Content-Type |
|---|---|---|
| `/assets/*` (hashed) | `public, max-age=31536000, immutable` | by extension; `.wasm` is `application/wasm`, `.js` is `application/javascript; charset=utf-8` |
| `/`, `/index.html` | `no-cache` | `text/html; charset=utf-8` |
| `/sw.js` | `no-cache` | `application/javascript; charset=utf-8` |
| `/manifest.webmanifest` | `no-cache` | `application/manifest+json` (set here; nginx's `mime.types` lacks it) |
| `/llms.txt` | `no-cache` | `text/plain; charset=utf-8` |
| the icons | `no-cache` | `image/png` |
| any other path that is not a file | `no-cache` | the page, `index.html` (SPA) |
| a missing `/assets/` file | none | a 404, not the page |

`no-cache` means revalidate each time: nginx answers 304 on a matching ETag.
Only 2xx and 3xx responses get a Cache-Control, so a 404 is never cached for a
year.

### Compression

The `.gz` copies go to any client that accepts gzip (`gzip_static`), with
`Vary: Accept-Encoding`. Two settings keep this working behind a proxy:
`gzip_proxied any` and `gzip_http_version 1.0`. The second matters because
nginx's `proxy_pass` speaks HTTP/1.0 unless the proxy sets
`proxy_http_version 1.1`.

**DuckDB's wasm in brotli** (2026-10-19): 34.2 MB raw, 7.64 MB gzipped,
**5.07 MB in brotli** (quality 11, a 16 MB window: −34 %), the largest part
of a first visit ([storage.md](storage.md#the-first-visit)). The pinned
nginx has no brotli module (its image ships acme, geoip, image-filter, njs
and xslt; `brotli_static` needs ngx_brotli), so:

- `scripts/brotli.mjs` (run by `deploy-image.sh` after the build) writes
  `dist/assets/duckdb-eh-*.wasm.br` with node's zlib. Quality 11 takes
  about 6 minutes on this box, so each is kept by the wasm's sha256 in
  `node_modules/.cache/satori-brotli` and made once per DuckDB version.
- `deploy/nginx.conf`: a `map` on `Accept-Encoding` picks the `.br` copy
  (`try_files $uri$satori_br $uri`), a second `map` on the file actually
  served sets `Content-Encoding: br` only for a `.br` (DuckDB's mvp wasm has
  no copy and falls back to its `.gz`), the type stays `application/wasm`,
  and `Vary: Accept-Encoding` is said once (`gzip_vary off` there). Its
  location repeats the server's headers (the CSP, nosniff, Cache-Control),
  since an `add_header` in a location drops them.
- Checked by `e2e/deploy.spec.js`: br, gzip and alias each give the same
  wasm with the CSP and the cache rule; br under 70 % of gzip; the mvp
  wasm's gzip.

The proxy in front passes `Accept-Encoding` through (nginx's `proxy_pass`
does by default) and does not recompress an encoded response.

This covers what [pwa.md](pwa.md#csp-and-hosting) asks of a host, except https,
which the proxy provides.

## Build variables

Every build (and the dev server, when it starts) stamps the neuron's version,
`browser-<package version>+<git short sha>` (`vite.config.js`), which
register sends as `neuron-version` and Settings › This device and
`status().version` show; `e2e/deploy.spec.js` checks it.

These set the defaults that a user can change under **Settings**, and two
settings that are not a user's (`VITE_NOSTR_WSS`, `VITE_CHAIN_ID`). Vite bakes them into the
bundle when the app is built (`src/config.js`), so changing one means a new
build.

| Variable | Sets | A build's default | The dev server's default | This deployment (`deploy/build.env`) |
|---|---|---|---|---|
| `VITE_CENTRAL_URL` | central, https only (Settings › Central URL) | `https://network.satorinet.io` | `https://central2.satorinet.io` | `https://network.satorinet.io` |
| `VITE_NOSTR_RELAYS` | the user's relays, a comma list of `ws://` or `wss://` URLs (Settings › Nostr relays) | none | `ws://localhost:7778` | `wss://nostr.satorinet.io` |
| `VITE_NOSTR_WSS` | relays' wss stand-ins, a comma list of `ws://…=wss://…` pairs: a `ws://` relay the page can't open (a build, an https page) is reached at its `wss://` address, as that same relay ([nostr.md](nostr.md#relays-and-the-read-only-flag)); set, it replaces the default map; not in Settings | `ws://satorian.satorinet.io:7777=wss://relay.satorinet.io` | the same (unused on its plain-http page, which opens `ws://`) | unset (the default) |
| `VITE_NOSTR_CENTRAL_WRITE` | `true` or `false`: whether central's relays are written to (Settings › Publish to central's relays) | `true` | `false` | unset (`true`) |
| `VITE_BASE_RPC` | the Base RPC used when none is saved: `https://…` (then publicnode as the fallback), or a same-origin path (alone); central's `rpcUrl` and `explorerUrl` never override it (Settings › Base RPC) | none: central's `rpcUrl`, then publicnode | `/rpc` (the local fork) | `https://mainnet.base.org` (then publicnode) |
| `VITE_CHAIN_ID` | the chain and its bundled addresses: `8453` is Base mainnet (`src/chain/mainnet.js`), any other value Base Sepolia (`src/chain/config.js`); not in Settings | Base Sepolia | Base Sepolia (the local fork) | `8453` |
| `VITE_WALLETCONNECT_PROJECT_ID` | the WalletConnect project id for Connect's "Other wallet" ([wallets.md](wallets.md#a-connected-wallet)) | Satori's (the dapp's) | Satori's | Satori's |

- An empty variable counts as unset.
- A bad value stops `vite build`, because `vite.config.js` runs the same
  check as the app. A bad value is an http central, a relay that is not
  ws/wss, a `VITE_NOSTR_WSS` pair that is not `ws://…=wss://…` (the left
  a `ws://` address, the right a `wss://` one, each left once), a
  `VITE_NOSTR_CENTRAL_WRITE` other than true or false, or an RPC that is
  neither https nor a path.
- The dev server reads these variables too, so set them only for a build.
  `scripts/deploy-image.sh` sets them for its own run only.
- A build has only its own defaults in the bundle: the dev server's
  (central2, `localhost:7778`, `/rpc`) are dropped from it. That is why the
  script's check that the bundle holds each value the deployment sets
  (`scripts/deploy-image.sh`, step 2) is a real check.
- These are defaults. A value the user has saved in Settings wins. A user who
  has saved nothing gets a new build's default on the next load.
  `VITE_NOSTR_WSS` has no Settings: the build's map is the one used.

This deployment is Base mainnet and the Satori Service since 2026-10-31
([below](#the-move-to-the-production-central)); the test build,
test-app.satorinet.io (`deploy/build.test.env`), is Base Sepolia and the dev
central. Its Base RPC is pinned (2026-10-19), so the central it uses can't
choose the RPC that quotes the wallet's fees. The relay
list the app asks central for holds only `ws://satorian.satorinet.io:7777`,
which an https page can't open
([nostr.md](nostr.md#relays-and-the-read-only-flag)): the app reaches it through its wss
stand-in, `wss://relay.satorinet.io` (a TLS front on central's nginx-proxy,
2026-10-20; the default map, so `deploy/build.env` doesn't set
`VITE_NOSTR_WSS`), as central's relay, written to as a build writes to
central's relays. Its user relay is Satori's public relay over TLS,
`wss://nostr.satorinet.io`.

## Two names, two origins

Both names serve the same image, but each is a separate origin to the browser.
Each has its own storage (OPFS: the keys and the database), its own service
worker and its own installed app. A neuron set up on one name does not exist
on the other. To move it, use Backup on one and Import on the
other (each key's 24 words, and the Nostr key: [keys.md](keys.md#backup)). Central
answers CORS for both origins: checked 2026-10-16 with a GET of
`/api/v1/peer/relays` from each origin on central2 and prod, and a preflight
of `POST /api/v1/peer/register` on central2.

## Verify

Locally, with docker:

```sh
./scripts/deploy-image.sh                  # satori-neuron:<sha> and :latest, checked
docker run --rm -p 8090:80 satori-neuron:latest
npm run e2e:deploy                         # DEPLOY_URL=http://localhost:8090 by default
curl -sI http://localhost:8090/sw.js       # CSP, nosniff, no-cache
```

`e2e/deploy.spec.js` makes two checks:

1. The headers above on each kind of path (the CSP, nosniff, HSTS, the cache
   rule and the type), the SPA fallback, the 404 for a missing asset, and the
   compressed wasm.
2. Chrome with a fresh profile, every host but the app's unresolvable. Central
   is the stub, listing `ws://satorian.satorinet.io:7777` as central does,
   and the build's relays and satorian's wss stand-in are routed to nothing.
   The page loads under the CSP with no violation and DuckDB opens. The
   service worker takes over, and the manifest is valid and installable. A
   new neuron gets this deployment's central and relays: it registers with
   the stub and opens the relay, and central's satorian at its stand-in
   (`wss://relay.satorinet.io`, `for` satorian, written to; `ws://` never
   tried), and its Base RPC is the pinned one, then publicnode. A poll stores
   and forecasts a stream, and a reload comes from the worker. A `VITE_*`
   variable set in the environment counts as `deploy-image.sh` counts it.

On this box (2026-10-19) docker is a separate daemon (`DOCKER_HOST=tcp://docker-daemon:2376`), so a
container's ports publish on that host, and Chrome needs `localhost` for a secure context (OPFS, the
service worker): run the image there and forward a local port to it, e.g. `docker run -d --rm -p 8091:80
satori-neuron:latest`, a TCP forward from `127.0.0.1:8092` to `docker-daemon:8091`, then
`DEPLOY_URL=http://localhost:8092 npm run e2e:deploy`. Passed so on 2026-10-19 (the CSP without `ws:`,
HSTS, the pinned RPC, the version, `/llms-changelog.txt`). The second check also passed on 2026-10-20
against `vite preview` (`DEPLOY_URL=http://localhost:5181`, `-g "browser profile"`) of a `deploy-image.sh`
build: the stand-in (preview sends the CSP but not the image's other headers, so the first check is the
image's).

After a deploy, run the same spec against the live site:
`DEPLOY_URL=https://app.satorinet.io npm run e2e:deploy`. The neuron it
creates still talks only to the stub.

Verified 2026-10-16, without docker (this box has no daemon). The image's
own nginx 1.30.5 binary, taken from the pinned image, ran through its musl
loader with the image's `nginx.conf` and `mime.types`. `deploy/nginx.conf`
served as `default.conf`, changed only in `listen` (8090) and `root`.
`csp.conf` was written by the Dockerfile's `printf`, and `dist/` was gzipped
by the image's busybox. `npm run e2e:deploy` passed against it on
http://localhost:8090.

Screenshot below: the deploy build on that nginx, in a fresh profile, with
its defaults in place. Central2 and the relay are answered inside the test.

![The deploy build on the image's nginx: central2 and Satori's relay by default](../screenshots/deploy.png)

## Redeploy

Commit, then from a clean checkout run `./scripts/deploy.sh`. Its header lists
what it does: `dist/` built and checked by `deploy-image.sh`, the image built
on central (the build only copies files, so no npm runs next to the production
database), the `satori-neuron` container replaced, all but the last 8 images
removed, and a check that app.satorinet.io serves this build. Its last line is the undo: the
previous image run again. `--test` deploys the test build to test-app.satorinet.io: the
test stack's `satori-test-app` (`/root/satori-test`, compose project `satori-test`), its
previous image kept as `satori-neuron:test-prev`. Central's access: `../central/CLAUDE.md`.

The container publishes no port and sits on `central-lite_default`, the
network nginx-proxy reaches; nginx-proxy resolves `satori-neuron` per request,
so it needs no reload.

Then:

1. Check: `curl -sI https://app.satorinet.io/sw.js` (expect the CSP,
   nosniff, `strict-transport-security: max-age=63072000; includeSubDomains`
   and `no-cache`), then
   `DEPLOY_URL=https://app.satorinet.io npm run e2e:deploy`. Then a smoke
   test in a fresh browser profile with new random keys: setup reaches
   Predicting, and the Satori Service (the dev central after `--test`)
   accepts every prediction sent.

2. The daily push's server ([push.md](push.md#the-server)), only when `push/`
   changed. Its data (the VAPID key: losing it ends every subscription) is in
   `/root/satori-push/data`, owned by uid 1000 (the image's `node`). Here `S` is
   `ssh -i ~/.ssh/id_ed25519 -p 2222 root@157.180.104.175` and `SHA` is
   `$(git rev-parse --short HEAD)`:

   ```sh
   tar -czf /tmp/push.tgz -C push push.mjs server.mjs Dockerfile
   scp -i ~/.ssh/id_ed25519 -P 2222 /tmp/push.tgz root@157.180.104.175:/root/satori-push/
   $S "cd /root/satori-push && mkdir -p ctx data && chown 1000:1000 data && tar -xzf push.tgz -C ctx && docker build -q -t satori-push:$SHA -t satori-push:latest ctx && docker rm -f satori-push; docker run -d --name satori-push --network central-lite_default --restart unless-stopped -v /root/satori-push/data:/data -e RPC_URL=<VITE_BASE_RPC> -e TOKEN=<token> -e ENGINE=<engine> satori-push:$SHA"
   curl -s https://app.satorinet.io/push/key
   ```

   TOKEN and ENGINE: `src/chain/config.js` DEFAULTS.

3. nginx-proxy (one-time, done 2026-10-16). Its one `nginx.conf`
   (`/root/nginx/nginx.conf`, a single-file bind mount) has three server
   blocks:
   - port 80 for `neuron.` and `satori.`: the ACME webroot, everything else to https;
   - 443 `app.satorinet.io`: `/api/` redirects to `index.satorinet.io` (old
     links of the dapp, which used to be here), everything else
     `proxy_pass http://$satori_neuron:80`;
   - 443 `neuron.satorinet.io` and `satori.satorinet.io`:
     `return 301 https://app.satorinet.io$request_uri`.

   The copies on central are `/root/nginx/satori-neuron.80.conf` and
   `satori-neuron.443.conf`. They were inserted before the `http` block's
   closing brace, after a backup (`nginx.conf.bak-satori-neuron*`), and loaded
   only after `nginx -t` passed. Don't add a CSP or nosniff there; the
   container sends both. The first setup (2026-10-16) had `neuron.` proxy and
   one certificate for both names:
   `certbot certonly --webroot -w /var/www/certbot -d neuron.satorinet.io -d satori.satorinet.io --cert-name neuron.satorinet.io --key-type ecdsa`.
   `app.` has its own certificate (`/etc/letsencrypt/live/app.satorinet.io`);
   the two redirecting names still use the `neuron.` one.
   It renews with certbot's timer, and the deploy hook reloads nginx-proxy.
   DNS: A records to `157.180.104.175` in Cloudflare, proxy off, for `app`,
   `neuron`, `satori` and `coined`. The 2026-10-23 move changed nginx only
   (backups: `nginx.conf.bak-20261023-app`, `-neuron-redirect`).

Live since 2026-10-16. The check passed then, and a real smoke test also
passed: a fresh profile registered with central2, which accepted 83 of 83
predictions, and the relay was open. Central2 has no history route yet, so
it shows "Not on this central".

## The move to the production central

The build moved to the production central, with Base mainnet, on 2026-10-31
(`41bfdf2`). A browser that never saved a central followed the new default
but kept central2's stream list, specs and pending predictions: only a change
in Settings resets those (`setCentral` → `db.resetCentral()`), so a queue
under 22 h old sent central2's stream uuids to prod
([central.md](central.md#settings)). Not built: storing which central the data
belongs to and resetting at start when it differs; a build that changes its
default again meets the same.
