import { describe, it, expect } from 'vitest';
import { createPublicKey, verify } from 'node:crypto';
import { toFunctionSelector } from 'viem';
import { checkSubscription, due, localTime, subscribed, newVapid, publicOf, vapidHeader, predictedCounts, sendPush,
  checkDone, quieted, GET_CURRENT_ROUND, PREDICTED_STREAMS_COUNT } from './push.mjs';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PLAYER = '0x91dF4af6C0756efb195CcB1181738Bbdc414AD63';
const FCM = 'https://fcm.googleapis.com/fcm/send/abc:def';

describe('VAPID', () => {
  it('signs an ES256 JWT for the endpoint origin that its public key verifies', () => {
    const v = newVapid();
    expect(publicOf(v.privateJwk)).toBe(v.publicKey);
    expect(Buffer.from(v.publicKey, 'base64url')).toHaveLength(65);
    const h = vapidHeader({ endpoint: FCM, ...v, subject: 'https://app.satorinet.io', now: 1000 });
    const [, t, k] = h.match(/^vapid t=([^,]+), k=(.+)$/);
    expect(k).toBe(v.publicKey);
    const [head, body, sig] = t.split('.');
    expect(JSON.parse(Buffer.from(body, 'base64url'))).toEqual({ aud: 'https://fcm.googleapis.com', exp: 1000 + 43200, sub: 'https://app.satorinet.io' });
    const key = createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: v.privateJwk.x, y: v.privateJwk.y }, format: 'jwk' });
    expect(verify('sha256', Buffer.from(`${head}.${body}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url'))).toBe(true);
  });
});

describe('subscriptions', () => {
  it('takes the browsers\' push services only, a player address and a known time zone', () => {
    expect(checkSubscription({ subscription: { endpoint: FCM }, player: PLAYER, tz: 'Europe/Berlin' })).toEqual({ endpoint: FCM, player: PLAYER, tz: 'Europe/Berlin', minute: null });
    expect(checkSubscription({ subscription: { endpoint: 'https://web.push.apple.com/x' }, player: PLAYER }).tz).toBe('UTC');
    expect(() => checkSubscription({ subscription: { endpoint: 'https://evil.example/x' }, player: PLAYER })).toThrow('not a push service');
    expect(() => checkSubscription({ subscription: { endpoint: 'http://fcm.googleapis.com/x' }, player: PLAYER })).toThrow('not a push service');
    expect(() => checkSubscription({ subscription: { endpoint: FCM }, player: '0x12' })).toThrow('no player');
    expect(() => checkSubscription({ subscription: { endpoint: FCM }, player: PLAYER, tz: 'Mars/Base' })).toThrow('time zone');
  });

  it('is due once a local day, from its own minute on', () => {
    const at = Date.UTC(2026, 9, 27, 8, 30); // 08:30 UTC = 09:30 in Berlin (CET from the 25th), 04:30 in New York
    expect(localTime('Europe/Berlin', at)).toEqual({ day: '2026-10-27', minute: 9 * 60 + 30 });
    expect(due({ tz: 'Europe/Berlin', minute: 9 * 60 + 30, done: null }, at)).toBe('2026-10-27');
    expect(due({ tz: 'Europe/Berlin', minute: 9 * 60 + 31, done: null }, at)).toBe(null);
    expect(due({ tz: 'Europe/Berlin', minute: 0, done: '2026-10-27' }, at)).toBe(null);
    expect(due({ tz: 'America/New_York', minute: 21 * 60 + 15, done: '2026-10-26' }, at)).toBe(null);
    expect(due({ tz: 'America/New_York', minute: 4 * 60, done: '2026-10-26' }, at)).toBe('2026-10-27');
  });

  it('takes the minute it reminds at, the time of day it was turned on', () => {
    const s = { subscription: { endpoint: FCM }, player: PLAYER };
    expect(checkSubscription({ ...s, minute: 581 }).minute).toBe(581);
    expect(checkSubscription(s).minute).toBe(null);
    expect(() => checkSubscription({ ...s, minute: 1440 })).toThrow('minute');
    expect(() => checkSubscription({ ...s, minute: 9.5 })).toThrow('minute');
  });
});

describe('kept', () => {
  const at = Date.UTC(2026, 9, 27, 18, 45); // 18:45 UTC
  const s = { endpoint: FCM, player: PLAYER, tz: 'UTC' };

  it('turned on now: this minute, from tomorrow', () => {
    expect(subscribed(undefined, { ...s, minute: 1125 }, at)).toMatchObject({ minute: 1125, done: '2026-10-27' });
  });

  it('a new player keeps the minute, and today still comes if its time has not', () => {
    expect(subscribed({ ...s, minute: 1200, done: '2026-10-26' }, { ...s, player: '0x' + '2'.repeat(40), minute: null }, at))
      .toMatchObject({ minute: 1200, done: null, player: '0x' + '2'.repeat(40) });
    expect(subscribed({ ...s, minute: 600, done: '2026-10-27' }, { ...s, minute: null }, at)).toMatchObject({ minute: 600, done: '2026-10-27' });
  });

  it('a subscription the browser replaced keeps its minute; one never told any takes now', () => {
    expect(subscribed(undefined, { ...s, minute: 1200 }, at)).toMatchObject({ minute: 1200, done: null });
    expect(subscribed(undefined, { ...s, minute: null }, at)).toMatchObject({ minute: 1125, done: '2026-10-27' });
  });
});

describe('the chain read', () => {
  it('uses the contracts\' selectors', () => {
    expect(GET_CURRENT_ROUND).toBe(toFunctionSelector('getCurrentRound()'));
    expect(PREDICTED_STREAMS_COUNT).toBe(toFunctionSelector('predictedStreamsCount(address,uint256)'));
  });

  it('reads the round, then every player\'s count this round in one batch', async () => {
    const asked = [];
    const fetch = async (_, { body }) => {
      const b = JSON.parse(body);
      asked.push(b);
      const json = Array.isArray(b) ? b.map((c) => ({ id: c.id, result: c.params[0].data.includes('91df4af6') ? '0x2' : '0x0' })) : { id: 0, result: '0x5113' };
      return { ok: true, json: async () => json };
    };
    const m = await predictedCounts({ rpc: 'x', token: '0xT', engine: '0xE', players: [PLAYER, PLAYER.toLowerCase(), '0x' + '1'.repeat(40)], fetch });
    expect(m.get(PLAYER.toLowerCase())).toBe(2);
    expect(m.get('0x' + '1'.repeat(40))).toBe(0);
    expect(asked[1]).toHaveLength(2); // the same player once
    expect(asked[1][0].params[0].data).toBe(`${PREDICTED_STREAMS_COUNT}${'0'.repeat(24)}91df4af6c0756efb195ccb1181738bbdc414ad63${'5113'.padStart(64, '0')}`);
  });
});

describe('sending', () => {
  it('posts an empty push with VAPID; 404 and 410 mean the subscription is gone', async () => {
    const v = newVapid();
    let seen;
    const at = (status) => async (url, o) => { seen = { url, o }; return { status, ok: status < 300 }; };
    expect(await sendPush({ endpoint: FCM, vapid: v, subject: 's', fetch: at(201) })).toBe('ok');
    expect(seen.o.headers.authorization).toMatch(/^vapid t=/);
    expect(seen.o.headers.ttl).toBe('43200');
    expect(await sendPush({ endpoint: FCM, vapid: v, subject: 's', fetch: at(410) })).toBe('gone');
    expect(await sendPush({ endpoint: FCM, vapid: v, subject: 's', fetch: at(500) })).toBe('failed');
  });
});

describe('a one-off reminder (the Game\'s Remind me)', () => {
  it('takes a push service endpoint and a time within 2 days, in unix seconds', async () => {
    const { checkOnce } = await import('./push.mjs');
    const now = 1_800_000_000_000;
    expect(checkOnce({ subscription: { endpoint: FCM }, at: 1_800_003_600 }, now)).toEqual({ endpoint: FCM, at: 1_800_003_600_000 });
    expect(() => checkOnce({ subscription: { endpoint: 'https://evil.example/x' }, at: 1_800_003_600 }, now)).toThrow('not a push service');
    expect(() => checkOnce({ subscription: { endpoint: FCM }, at: 1_800_000_000 + 3 * 86400 }, now)).toThrow('within 2 days');
    expect(() => checkOnce({ subscription: { endpoint: FCM }, at: '1' }, now)).toThrow('unix seconds');
  });
});

// The app's word that a day is done, where the chain cannot say (automatic, nothing staked with the app).
describe('done today, as the app says', () => {
  const at = (h, m = 0, d = 27) => Date.UTC(2026, 9, d, h, m); // Berlin is UTC+1 from the 25th
  const sub = { endpoint: FCM, player: PLAYER, tz: 'Europe/Berlin', minute: 9 * 60, done: '2026-10-26' };
  const secs = (ms) => ms / 1000;

  it('takes an endpoint and the send\'s time in unix seconds, or null to take the word back', () => {
    expect(checkDone({ endpoint: FCM, at: 1_793_000_000 })).toEqual({ endpoint: FCM, at: 1_793_000_000 });
    expect(checkDone({ endpoint: FCM, at: null })).toEqual({ endpoint: FCM, at: null });
    for (const bad of [{ endpoint: FCM }, { endpoint: FCM, at: 'now' }, { endpoint: FCM, at: 1.5 }, { endpoint: FCM, at: -1 }]) {
      expect(() => checkDone(bad), JSON.stringify(bad)).toThrow('at:');
    }
    expect(() => checkDone({ at: 5 })).toThrow('no endpoint');
  });

  it('nothing is due on the local day the send was made, and the next day it is again', () => {
    const q = quieted(sub, secs(at(6)), at(6)); // sent 07:00 Berlin, before the minute
    expect(due(sub, at(8, 30))).toBe('2026-10-27');
    expect(due(q, at(8, 30))).toBe(null);
    expect(due(q, at(22))).toBe(null);
    expect(due(q, at(8, 30, 28))).toBe('2026-10-28');
  });

  it("the day is the send's, in the subscription's time zone, however late the word comes", () => {
    // 23:30 UTC on the 26th is 00:30 on the 27th in Berlin
    expect(quieted(sub, secs(at(23, 30, 26)), at(6)).quiet).toBe('2026-10-27');
    // 22:30 UTC on the 26th is 23:30 that day in Berlin: told after midnight, it says nothing of the 27th
    const late = quieted(sub, secs(at(22, 30, 26)), at(6));
    expect(due(late, at(8, 30))).toBe('2026-10-27');
    // a device clock ahead: never a day that has not come
    expect(quieted(sub, secs(at(12, 0, 29)), at(6)).quiet).toBe('2026-10-27');
  });

  it('taken back before the minute, the day is due again; after it, the day is over, as a minute passed is', () => {
    const q = quieted(sub, secs(at(6)), at(6));
    expect(due(quieted(q, null, at(7)), at(8, 30))).toBe('2026-10-27');
    const after = quieted(q, null, at(12)); // staked at 13:00 Berlin, past 09:00: no push the moment the word goes
    expect(due(after, at(12, 1))).toBe(null);
    expect(due(after, at(8, 30, 28))).toBe('2026-10-28');
    // yesterday's word taken back leaves today alone
    const old = quieted(sub, secs(at(6, 0, 26)), at(6, 0, 26));
    expect(due(quieted(old, null, at(12)), at(12))).toBe('2026-10-27');
    expect(quieted(sub, null, at(12))).toEqual(sub);
  });

  it('stays through a subscribe again (another player, a minute told again)', () => {
    const q = quieted(sub, secs(at(6)), at(6));
    const again = subscribed(q, { endpoint: FCM, player: PLAYER, tz: 'Europe/Berlin', minute: null }, at(7));
    expect(again.quiet).toBe('2026-10-27');
    expect(due(again, at(8, 30))).toBe(null);
    expect(subscribed(undefined, { endpoint: FCM, player: PLAYER, tz: 'Europe/Berlin', minute: null }, at(7))).not.toHaveProperty('quiet');
  });

  it('over HTTP: /push/done marks the subscription, which a restart keeps; an endpoint unknown is nothing', async () => {
    const data = mkdtempSync(join(tmpdir(), 'push-'));
    const port = await new Promise((r) => { const s = createServer().listen(0, () => { const { port: p } = s.address(); s.close(() => r(p)); }); });
    const env = { ...process.env, PORT: String(port), DATA: data, RPC_URL: 'http://127.0.0.1:1', TOKEN: '0x1', ENGINE: '0x2' };
    let server;
    const start = () => new Promise((resolve, reject) => {
      server = spawn(process.execPath, [fileURLToPath(new URL('./server.mjs', import.meta.url))], { env });
      server.stdout.on('data', (d) => String(d).includes('[push] on') && resolve());
      server.on('exit', (code) => reject(new Error(`server ${code}`)));
    });
    const stop = () => new Promise((r) => { server.on('exit', r); server.kill(); });
    const post = async (path, body) => (await fetch(`http://127.0.0.1:${port}/push/${path}`, { method: 'POST', body: JSON.stringify(body) })).status;
    const kept = () => JSON.parse(readFileSync(join(data, 'subscriptions.json'), 'utf8'));
    try {
      await start();
      expect(await post('subscribe', { subscription: { endpoint: FCM }, player: PLAYER, tz: 'UTC' })).toBe(200);
      const now = Math.floor(Date.now() / 1000);
      expect(await post('done', { endpoint: FCM, at: now })).toBe(200);
      expect(await post('done', { endpoint: 'https://fcm.googleapis.com/fcm/send/other', at: now })).toBe(200);
      expect(await post('done', { endpoint: FCM })).toBe(400);
      const today = localTime('UTC', now * 1000).day;
      expect(kept().map((s) => [s.endpoint, s.quiet])).toEqual([[FCM, today]]);
      await stop();
      await start();
      expect(await post('subscribe', { subscription: { endpoint: FCM }, player: PLAYER, tz: 'UTC' })).toBe(200);
      expect(kept()[0].quiet).toBe(today);
    } finally {
      server.kill();
      rmSync(data, { recursive: true, force: true });
    }
  }, 20_000);
});
