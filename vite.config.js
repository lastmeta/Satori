import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build, createLogger, defineConfig, loadEnv } from 'vite';
import { CSP, DEV_CSP } from './csp.js';
import { defaultsFrom, DEV_DEFAULTS, BUILD_DEFAULTS, versionOf } from './src/config.js';

// The neuron's version, stamped: browser-<package version>+<git short sha> (src/config.js versionOf).
const sha = (() => {
  try { return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch { return ''; }
})();
const VERSION = versionOf(JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version, sha);

// Sends the CSP header on every dev/preview response, 304s included
// (Vite's `server.headers` option skips 304 revalidations): the dev server's
// (ws: for the ws://localhost test relay), and a build's on `vite preview`.
const csp = (policy) => (_req, res, next) => {
  res.setHeader('Content-Security-Policy', policy);
  next();
};
const cspHeader = {
  name: 'csp-header',
  configureServer: (server) => void server.middlewares.use(csp(DEV_CSP)),
  configurePreviewServer: (server) => void server.middlewares.use(csp(CSP)),
};

// Dev only: DuckDB's worker is sent as the file it is (773 KB). Through Vite's
// transform it was 3.9 MB with its source map inlined, and a warning per source.
const DUCKDB_DIST = fileURLToPath(new URL('./node_modules/@duckdb/duckdb-wasm/dist/', import.meta.url));
const WORKER = /^\/node_modules\/@duckdb\/duckdb-wasm\/dist\/(duckdb-browser-(?:eh|mvp)\.worker\.js)$/; // not ?url imports
const rawDuckdbWorker = {
  name: 'raw-duckdb-worker',
  configureServer: (server) => void server.middlewares.use((req, res, next) => {
    const m = WORKER.exec(req.url ?? '');
    if (!m) return next();
    res.setHeader('Content-Type', 'text/javascript');
    res.setHeader('Cache-Control', 'no-cache');
    createReadStream(DUCKDB_DIST + m[1]).on('error', next).pipe(res);
  }),
};

// Builds only: dist/sw.js, the service worker (src/pwa/sw.js; docs/design/pwa.md), with the files it
// precaches: the page, /theme.js (the page's pre-paint theme, public/) and every hashed asset but DuckDB's
// mvp bundle (for browsers without wasm exceptions, fetched only there) and the code loaded only on demand (the phone
// wallets' libraries, src/keys/relay.js: they need the network anyway). Its cache is named after the
// files, the page and theme.js, so a build that changes any is a new worker, which waits for the page's
// "Update ready, reload".
const serviceWorker = {
  name: 'service-worker',
  apply: 'build',
  enforce: 'post', // after the page (index.html) is in the bundle
  async generateBundle(_, bundle) {
    const eager = new Set(); // the JS chunks the page loads: its entries and what they import statically
    const walk = (f) => { if (!eager.has(f) && bundle[f]?.type === 'chunk') { eager.add(f); bundle[f].imports.forEach(walk); } };
    Object.values(bundle).filter((c) => c.type === 'chunk' && c.isEntry).forEach((c) => walk(c.fileName));
    const kept = (f) => f.startsWith('assets/') && !f.includes('-mvp') && (bundle[f].type !== 'chunk' || eager.has(f));
    const files = ['/', '/theme.js', ...Object.keys(bundle).filter(kept).sort().map((f) => `/${f}`)];
    const theme = readFileSync(new URL('./public/theme.js', import.meta.url), 'utf8');
    const name = `satori-${createHash('sha256').update(files.join() + bundle['index.html'].source + theme).digest('hex').slice(0, 12)}`;
    // bundled on its own (the daily push's wake brings the chain, the engine and the keys: src/pwa/wake.js), one classic script
    const out = await build({ configFile: false, logLevel: 'warn', build: { write: false, minify: true, emptyOutDir: false,
      lib: { entry: fileURLToPath(new URL('./src/pwa/sw.js', import.meta.url)), formats: ['iife'], name: 'satoriSw', fileName: () => 'sw.js' } } });
    const code = [out].flat()[0].output[0].code;
    this.emitFile({ type: 'asset', fileName: 'sw.js', source: `${code}\nsatoriSw.start(self, ${JSON.stringify(files)}, '${name}');\n` });
  },
};

// DuckDB's worker ships sourcemaps that point outside its package: the dev server warned once a file, hundreds of
// lines a test run that only filled the logs agents read. That one warning is dropped; every other one shows.
const logger = createLogger();
const duckdbMap = (msg) => /Sourcemap for "[^"]*@duckdb\/[^"]*" points to a source file outside its package/.test(msg);
const { warn, warnOnce } = logger;
logger.warn = (msg, options) => { if (!duckdbMap(msg)) warn(msg, options); };
logger.warnOnce = (msg, options) => { if (!duckdbMap(msg)) warnOnce(msg, options); };

const config = {
  customLogger: logger,
  plugins: [cspHeader, rawDuckdbWorker, serviceWorker],
  // DuckDB's eh wasm, decoded: its download's progress is shown in bytes on the wire (src/db/opfs.js, transferProgress)
  define: { __DUCKDB_EH_BYTES__: statSync(`${DUCKDB_DIST}duckdb-eh.wasm`).size, __NEURON_VERSION__: JSON.stringify(VERSION) },
  // /rpc: the dev server's default Base RPC, a local anvil fork of Base Sepolia (node scripts/fork.mjs start),
  // on the page's own origin, which the CSP allows ('self'); a build has no proxy and no such default.
  server: {
    host: '0.0.0.0', port: 5180, strictPort: true,
    proxy: { '/rpc': { target: 'http://127.0.0.1:8545', changeOrigin: true, rewrite: () => '/' } },
  },
  preview: { host: '0.0.0.0', port: 5181, strictPort: true },
  // DuckDB's worker and wasm are loaded by URL (?url), never pre-bundled; its
  // apache-arrow is, else the dev page loads it as ~125 separate modules.
  optimizeDeps: { exclude: ['@duckdb/duckdb-wasm'], include: ['@duckdb/duckdb-wasm > apache-arrow'] },
  test: { include: ['src/**/*.test.js', 'push/*.test.js'], maxWorkers: 2 },
};

export default defineConfig(({ command, mode }) => {
  // The VITE_* defaults (src/config.js, docs/design/deploy.md): a bad one stops here, not in the bundle.
  defaultsFrom(loadEnv(mode, process.cwd(), 'VITE_'), command === 'serve' ? DEV_DEFAULTS : BUILD_DEFAULTS);
  return config;
});
