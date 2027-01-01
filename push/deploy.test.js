// scripts/deploy-push.sh: the push server runs on the chain the app's build is on, and scripts/deploy.sh deploys no
// app.satorinet.io build while it does not (docs/design/deploy.md "Redeploy", 2).
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAINNET } from '../src/chain/mainnet.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const RPC = /^VITE_BASE_RPC=(.+)$/m.exec(readFileSync(join(ROOT, 'deploy/build.env'), 'utf8'))[1];
const BUILT = [`RPC_URL=${RPC}`, `TOKEN=${MAINNET.token}`, `ENGINE=${MAINNET.engine}`];
// The container of 2026-10-28, still there after the app's build moved to mainnet.
const SEPOLIA = { rpc: 'https://sepolia.base.org', token: '0xe6A4b12Eae75795E4D427706dc67c1392f75D54A', engine: '0x438Ca7a87b4D384b57f27c0829C06Ef1F1f90A60' };

function tmp(files) {
  const dir = mkdtempSync(join(tmpdir(), 'deploy-push-'));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), text);
    chmodSync(join(dir, name), 0o755);
  }
  return dir;
}
const bash = (script, args, env) => {
  const own = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('VITE_')));
  const r = spawnSync('bash', [script, ...args], { cwd: '/', encoding: 'utf8', env: { ...own, ...env } });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
// deploy-push.sh with an ssh that answers `docker inspect`'s environment lines as the live container would.
function push(args, { live, env } = {}) {
  const dir = tmp({ ssh: live ? `#!/bin/sh\ncat <<'X'\n${live.join('\n')}\nX\n` : '#!/bin/sh\necho "Error: No such object: satori-push" >&2\nexit 1\n' });
  try {
    return bash(join(ROOT, 'scripts/deploy-push.sh'), args, { ...env, PATH: `${dir}:${process.env.PATH}` });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const container = (over = {}) => ['PATH=/usr/local/bin:/usr/bin', `ENGINE=${over.engine ?? MAINNET.engine}`, 'DATA=/data',
  `RPC_URL=${over.rpc ?? RPC}`, 'PORT=8080', `TOKEN=${over.token ?? MAINNET.token}`];

describe('the build\'s chain', () => {
  it('is the build\'s RPC and mainnet\'s token and engine', () => {
    expect(push(['--values'])).toEqual({ code: 0, out: `${BUILT.join('\n')}\n`, err: '' });
  });
  it('takes a variable set in the environment first, as the build does', () => {
    expect(push(['--values'], { env: { VITE_BASE_RPC: 'https://base-rpc.publicnode.com' } }).out).toBe(['RPC_URL=https://base-rpc.publicnode.com', ...BUILT.slice(1)].join('\n') + '\n');
  });
  it('is refused off mainnet: the server would read addresses of another chain', () => {
    const r = push(['--values'], { env: { VITE_CHAIN_ID: '84532' } });
    expect(r.code).toBe(1);
    expect(r.out).toBe('');
    expect(r.err).toMatch(/chain 84532/);
  });
  it('is refused with a value a shell would read as more than a word', () => {
    const r = push(['--values'], { env: { VITE_BASE_RPC: 'https://rpc.example.com/;reboot' } });
    expect(r.code).toBe(1);
    expect(r.out).toBe('');
  });
});

describe('--check', () => {
  it('passes a live container on the build\'s three, whatever else its environment holds', () => {
    expect(push(['--check'], { live: container() })).toEqual({ code: 0, out: '', err: '' });
  });
  it.each(Object.keys(SEPOLIA))('refuses a live container whose %s is another chain\'s, and says which', (k) => {
    const name = { rpc: 'RPC_URL', token: 'TOKEN', engine: 'ENGINE' }[k];
    const r = push(['--check'], { live: container({ [k]: SEPOLIA[k] }) });
    expect(r.code).toBe(1);
    expect(r.err).toContain(`${name}=${SEPOLIA[k]}`); // what is live
    expect(r.err).toContain(BUILT.find((l) => l.startsWith(`${name}=`))); // what the build is on
    expect(r.err).toMatch(/deploy-push\.sh/); // and what mends it
  });
  it('refuses when no container answers', () => {
    expect(push(['--check']).code).toBe(1);
    expect(push(['--check'], { live: [] }).code).toBe(1);
  });
  it('refuses a build off mainnet before it asks the box', () => {
    const r = push(['--check'], { live: container(), env: { VITE_CHAIN_ID: '84532' } });
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/chain 84532/);
  });
});

it('an unknown argument deploys nothing', () => {
  const r = push(['--chek'], { live: container() });
  expect(r.code).toBe(64);
  expect(r.err).toMatch(/--check/);
});

// deploy.sh itself, in a folder of its own beside stand-ins that say they were called.
describe('scripts/deploy.sh', () => {
  function deploy(args) {
    const said = (name, code) => `#!/bin/sh\necho "${name} $*" >> "$CALLS"\nexit ${code}\n`;
    const dir = tmp({
      'bin/git': '#!/bin/sh\ncase "$1" in rev-parse) echo abc1234 ;; esac\n',
      'scripts/deploy-push.sh': said('deploy-push.sh', 1),
      'scripts/deploy-image.sh': said('deploy-image.sh', 1),
    });
    try {
      for (const f of ['deploy.sh', 'central.sh']) copyFileSync(join(ROOT, 'scripts', f), join(dir, 'scripts', f));
      const calls = join(dir, 'calls');
      const r = bash(join(dir, 'scripts/deploy.sh'), args, { CALLS: calls, PATH: `${join(dir, 'bin')}:${process.env.PATH}` });
      return { code: r.code, calls: existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : [] };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  it('builds nothing for app.satorinet.io while the push server is on another chain', () => {
    expect(deploy([])).toEqual({ code: 1, calls: ['deploy-push.sh --check'] });
  });
  it('does not ask for the test build, which has no push server', () => {
    expect(deploy(['--test'])).toEqual({ code: 1, calls: ['deploy-image.sh --test'] });
  });
});
