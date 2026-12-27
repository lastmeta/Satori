import { afterEach, describe, expect, test, vi } from 'vitest';
import { settleWal, setAsideWal, setAsideDatabase, fileBytes } from './recover.js';
import { setAsideWalletFile } from '../wallets.js';

// DuckDB-WASM 1.32.0's error on the owner's profile, as its worker sends it
const REPLAY = new Error('Opening the database failed with error: {"exception_type":"INTERNAL","exception_message":"Failure while replaying WAL file \\"opfs://satori-mvp.duckdb.wal\\": Calling DatabaseManager::GetDefaultDatabase with no default database set","stack_trace_pointers":""}');

describe('settleWal: a WAL an older version left, before the database opens', () => {
  const calls = (o) => {
    const log = [];
    return { log, o: {
      walBytes: async () => o.bytes,
      checkpoint: async () => { log.push('checkpoint'); if (o.fail) throw o.fail; },
      setAside: async (kind) => { log.push(kind); return `n.wal.${kind}-t`; },
    } };
  };
  test('no WAL (or an empty one, as every commit is checkpointed now): nothing to do', async () => {
    const { log, o } = calls({ bytes: 0 });
    expect(await settleWal(o)).toBeNull();
    expect(log).toEqual([]);
  });
  test('a WAL DuckDB replays or skips: checkpointed, then set aside as checkpointed; nothing to recover', async () => {
    const { log, o } = calls({ bytes: 8077 });
    expect(await settleWal(o)).toBeNull();
    expect(log).toEqual(['checkpoint', 'checkpointed']);
  });
  test('a WAL DuckDB cannot replay (the owner\'s): set aside as unreplayed → its new name', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { log, o } = calls({ bytes: 6250, fail: REPLAY });
    expect(await settleWal(o)).toBe('n.wal.unreplayed-t');
    expect(log).toEqual(['checkpoint', 'unreplayed']);
  });
  test('any other failure is thrown and the WAL stays where it is (the database file itself, a busy file)', async () => {
    const { log, o } = calls({ bytes: 100, fail: new Error('IO Error: Could not read from file') });
    await expect(settleWal(o)).rejects.toThrow(/Could not read/);
    expect(log).toEqual(['checkpoint']);
  });
});

/** An OPFS directory: files by name and size; move() renames, failing while `locked` > 0. */
function fakeDir(entries, locked = 0) {
  const files = new Map(Object.entries(entries));
  return {
    files,
    async getFileHandle(name) {
      if (!files.has(name)) throw Object.assign(new Error(`${name} not found`), { name: 'NotFoundError' });
      return {
        async getFile() { return { size: files.get(name) }; },
        async move(to) {
          if (locked-- > 0) throw Object.assign(new Error('locked'), { name: 'NoModificationAllowedError' });
          files.set(to, files.get(name));
          files.delete(name);
        },
      };
    },
  };
}

describe('setAsideWal', () => {
  const now = new Date('2026-10-16T14:55:00.123Z');
  const wait = async () => {};
  test('renames <name>.wal to <name>.wal.<kind>-<time>, whole; the database file stays', async () => {
    const dir = fakeDir({ 'satori-mvp.duckdb': 12288, 'satori-mvp.duckdb.wal': 6250 });
    expect(await setAsideWal(dir, 'satori-mvp.duckdb', 'unreplayed', { now, wait }))
      .toBe('satori-mvp.duckdb.wal.unreplayed-2026-10-16T14-55-00-123Z');
    expect(Object.fromEntries(dir.files)).toEqual({ 'satori-mvp.duckdb': 12288, 'satori-mvp.duckdb.wal.unreplayed-2026-10-16T14-55-00-123Z': 6250 });
  });
  test("waits while DuckDB's ended worker still holds the file", async () => {
    const dir = fakeDir({ 'n.wal': 1 }, 3);
    const w = vi.fn(wait);
    expect(await setAsideWal(dir, 'n', 'checkpointed', { now, wait: w })).toBe('n.wal.checkpointed-2026-10-16T14-55-00-123Z');
    expect(w).toHaveBeenCalledTimes(3);
  });
  test('gives up after its tries, the WAL where it was', async () => {
    const dir = fakeDir({ 'n.wal': 1 }, 99);
    await expect(setAsideWal(dir, 'n', 'unreplayed', { now, wait, tries: 5 })).rejects.toThrow(/locked/);
    expect([...dir.files.keys()]).toEqual(['n.wal']);
  });
  // a hidden page's timers come a minute apart after a while, and the daily run opens files in one
  test('gives up by the clock when its waits come late', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const dir = fakeDir({ 'n.wal': 1 }, 99);
      const late = vi.fn(async () => { vi.setSystemTime(Date.now() + 60_000); });
      await expect(setAsideWal(dir, 'n', 'unreplayed', { now, wait: late })).rejects.toThrow(/locked/);
      expect(late).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('setAsideDatabase: a database file that will not open, set aside to start again (never deleted)', () => {
  const now = new Date('2026-10-19T09:30:00.500Z');
  const wait = async () => {};
  test('renames the file to <name>.corrupt-<time>, and a WAL beside it with it (a fresh file must not replay it)', async () => {
    const dir = fakeDir({ 'satori-mvp.duckdb': 9437184, 'satori-mvp.duckdb.wal': 512, 'satori-mvp.duckdb.wal.unreplayed-x': 6250 });
    expect(await setAsideDatabase(dir, 'satori-mvp.duckdb', { now, wait })).toBe('satori-mvp.duckdb.corrupt-2026-10-19T09-30-00-500Z');
    expect(Object.fromEntries(dir.files)).toEqual({ 'satori-mvp.duckdb.corrupt-2026-10-19T09-30-00-500Z': 9437184,
      'satori-mvp.duckdb.wal.corrupt-2026-10-19T09-30-00-500Z': 512, 'satori-mvp.duckdb.wal.unreplayed-x': 6250 });
  });
  test("no WAL: the file alone; waits while DuckDB's ended worker still holds it", async () => {
    const dir = fakeDir({ n: 10 }, 2);
    const w = vi.fn(wait);
    expect(await setAsideDatabase(dir, 'n', { now, wait: w })).toBe('n.corrupt-2026-10-19T09-30-00-500Z');
    expect([...dir.files.keys()]).toEqual(['n.corrupt-2026-10-19T09-30-00-500Z']);
    expect(w).toHaveBeenCalledTimes(2);
  });
});

const MB = 1 << 20;
const bytes = (n, seed = 1) => new Uint8Array(n).map((_, i) => (i * 7 + seed + (i >> 20)) % 251);
const named = (name, message = name) => Object.assign(new Error(message), { name });
const equal = (a, b) => !!a && a.length === b.length && Buffer.from(a).equals(Buffer.from(b));

/**
 * An OPFS directory as Android's web view up to Chromium 124 has it: move() is refused; a writable changes its file
 * only when closed; removeEntry takes a file. `on(op, name, files)` runs before each operation: it may throw, never
 * answer (the page killed there), change the files, (for 'write') give other bytes than the ones written, or (for
 * 'move') answer 'renames' to let that one through. A file is only ever read in slices: reading it whole fails.
 */
function noMoveDir(entries, on = () => {}) {
  const files = new Map(Object.entries(entries));
  const seen = { slice: 0 };
  const fileOf = (b) => {
    const blob = new Blob([b]);
    blob.arrayBuffer = () => Promise.reject(new Error('the whole file read into memory'));
    blob.slice = (from, to) => { seen.slice = Math.max(seen.slice, to - from); return Blob.prototype.slice.call(blob, from, to); };
    return blob;
  };
  const handle = (name) => ({
    async move(to) {
      if ((await on('move', name, files)) !== 'renames') throw named('NotAllowedError', 'The request is not allowed');
      files.set(to, files.get(name));
      files.delete(name);
    },
    async getFile() { await on('read', name, files); return fileOf(files.get(name)); },
    async createWritable() {
      await on('open', name, files);
      let held = new Uint8Array();
      return {
        async write(data) {
          const other = await on('write', name, files);
          if (!(data instanceof Blob)) throw new Error('not handed a File: its bytes held in the page');
          held = other ?? new Uint8Array(await Blob.prototype.arrayBuffer.call(data));
        },
        async close() { await on('close', name, files); files.set(name, held); },
        async abort() {},
      };
    },
  });
  return {
    files,
    seen,
    async getFileHandle(name, { create = false } = {}) {
      await on('get', name, files);
      if (!files.has(name)) {
        if (!create) throw named('NotFoundError');
        files.set(name, new Uint8Array());
      }
      return handle(name);
    },
    async removeEntry(name) {
      await on('remove', name, files);
      if (!files.delete(name)) throw named('NotFoundError');
    },
  };
}

describe('where move() is refused: each file copied, held against the original, and only then removed', () => {
  const now = new Date('2026-12-27T00:00:00.000Z');
  const wait = async () => {};
  const AT = '2026-12-27T00-00-00-000Z';
  const WAL = bytes(2 * MB + 321, 3);
  const DB = bytes(3 * MB + 17, 5);
  const start = () => ({ n: DB, 'n.wal': WAL });
  const unchanged = (dir, from = start()) => {
    expect([...dir.files.keys()].sort()).toEqual(Object.keys(from).sort());
    for (const [name, b] of Object.entries(from)) expect(equal(dir.files.get(name), b), name).toBe(true);
  };
  const ops = (log) => (op, name) => { log.push(`${op} ${name}`); };

  test('a WAL: whole under its set-aside name, the old name gone, the database file untouched; refused is not waited on', async () => {
    const dir = noMoveDir(start());
    const w = vi.fn(wait);
    expect(await setAsideWal(dir, 'n', 'checkpointed', { now, wait: w })).toBe(`n.wal.checkpointed-${AT}`);
    expect([...dir.files.keys()].sort()).toEqual(['n', `n.wal.checkpointed-${AT}`]);
    expect(equal(dir.files.get(`n.wal.checkpointed-${AT}`), WAL)).toBe(true);
    expect(equal(dir.files.get('n'), DB)).toBe(true);
    expect(w).not.toHaveBeenCalled();
  });

  test('a database and its WAL: both copied and checked before either is removed, the WAL removed first', async () => {
    const log = [];
    const dir = noMoveDir(start(), ops(log));
    expect(await setAsideDatabase(dir, 'n', { kind: 'removed', now, wait })).toBe(`n.removed-${AT}`);
    expect([...dir.files.keys()].sort()).toEqual([`n.removed-${AT}`, `n.wal.removed-${AT}`]);
    expect(equal(dir.files.get(`n.removed-${AT}`), DB) && equal(dir.files.get(`n.wal.removed-${AT}`), WAL)).toBe(true);
    const first = log.findIndex((l) => l.startsWith('remove '));
    expect(log.slice(first)).toEqual(['remove n.wal', 'remove n']);
    expect(log.slice(0, first).filter((l) => l.startsWith('close '))).toEqual([`close n.removed-${AT}`, `close n.wal.removed-${AT}`]);
  });

  test('never whole in memory: the File is handed to write() and read back a megabyte at a time', async () => {
    const dir = noMoveDir(start());
    await setAsideDatabase(dir, 'n', { now, wait });
    expect(dir.seen.slice).toBe(MB);
  });

  test('a file still held (move says so) is waited for and not copied', async () => {
    const log = [];
    const dir = noMoveDir({ 'n.wal': WAL }, (op, name) => { log.push(op); if (op === 'move') throw named('NoModificationAllowedError', 'locked'); });
    await expect(setAsideWal(dir, 'n', 'checkpointed', { now, wait, tries: 3 })).rejects.toThrow(/locked/);
    expect(log).toEqual(['get', 'move', 'move', 'move']);
  });

  test('a removal refused while a worker holds the file is tried again, and what was written meanwhile is copied too', async () => {
    const later = bytes(2 * MB + 999, 9);
    let held = 1;
    const dir = noMoveDir(start(), (op, name, files) => {
      if (op === 'remove' && name === 'n.wal' && held-- > 0) {
        files.set('n.wal', later);
        throw named('NoModificationAllowedError', 'locked');
      }
    });
    const w = vi.fn(wait);
    await setAsideWal(dir, 'n', 'checkpointed', { now, wait: w });
    expect(w).toHaveBeenCalledTimes(1);
    expect(equal(dir.files.get(`n.wal.checkpointed-${AT}`), later)).toBe(true);
    expect(dir.files.has('n.wal')).toBe(false);
  });

  test('a copy that does not match is made again', async () => {
    let spoilt = 1;
    const dir = noMoveDir(start(), (op) => (op === 'write' && spoilt-- > 0 ? WAL.slice(0, -1) : undefined));
    await setAsideWal(dir, 'n', 'checkpointed', { now, wait });
    expect(equal(dir.files.get(`n.wal.checkpointed-${AT}`), WAL)).toBe(true);
    expect(dir.files.has('n.wal')).toBe(false);
  });

  test('a copy that never matches fails with its cause: the originals as they were, no copy left', async () => {
    const dir = noMoveDir(start(), (op, name) => (op === 'write' && name.startsWith('n.wal.') ? bytes(WAL.length, 4) : undefined));
    await expect(setAsideDatabase(dir, 'n', { now, wait, tries: 3 })).rejects.toThrow('The copy of n.wal does not match it.');
    unchanged(dir);
  });

  test("no room for the copy: the browser's own words, the originals as they were, no copy left", async () => {
    const dir = noMoveDir(start(), (op, name) => { if (op === 'write' && name.startsWith('n.wal.')) throw named('QuotaExceededError', 'exceed its storage quota'); });
    await expect(setAsideDatabase(dir, 'n', { now, wait, tries: 3 })).rejects.toThrow('exceed its storage quota');
    unchanged(dir);
  });

  test('held for good: gives up after its tries, the originals as they were, no copy left', async () => {
    const dir = noMoveDir(start(), (op, name) => { if (op === 'remove' && name === 'n.wal') throw named('NoModificationAllowedError', 'locked'); });
    const w = vi.fn(wait);
    await expect(setAsideWal(dir, 'n', 'checkpointed', { now, wait: w, tries: 5 })).rejects.toThrow(/locked/);
    expect(w).toHaveBeenCalledTimes(4);
    unchanged(dir);
  });

  test('a database still held after its WAL went: both copies are kept, the database where it was', async () => {
    const dir = noMoveDir(start(), (op, name) => { if (op === 'remove' && name === 'n') throw named('NoModificationAllowedError', 'locked'); });
    await expect(setAsideDatabase(dir, 'n', { now, wait, tries: 3 })).rejects.toThrow(/locked/);
    expect([...dir.files.keys()].sort()).toEqual(['n', `n.corrupt-${AT}`, `n.wal.corrupt-${AT}`]);
    expect(equal(dir.files.get('n'), DB) && equal(dir.files.get(`n.corrupt-${AT}`), DB) && equal(dir.files.get(`n.wal.corrupt-${AT}`), WAL)).toBe(true);
  });

  test('gives up by the clock when its waits come late', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const dir = noMoveDir(start(), (op, name) => { if (op === 'remove' && name === 'n.wal') throw named('NoModificationAllowedError', 'locked'); });
      const late = vi.fn(async () => { vi.setSystemTime(Date.now() + 60_000); });
      await expect(setAsideWal(dir, 'n', 'checkpointed', { now, wait: late })).rejects.toThrow(/locked/);
      expect(late).toHaveBeenCalledTimes(1);
      unchanged(dir);
    } finally {
      vi.useRealTimers();
    }
  });

  test('what a copy takes is no wait: a file held after a long copy is still tried again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      let held = 1;
      const dir = noMoveDir(start(), (op) => {
        if (op === 'write') vi.setSystemTime(Date.now() + 60_000);
        if (op === 'remove' && held-- > 0) throw named('NoModificationAllowedError', 'locked');
      });
      await setAsideWal(dir, 'n', 'checkpointed', { now, wait });
      expect(dir.files.has('n.wal')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  // no web view is known to allow one rename and refuse the next; a file that holds keys does not hang on that
  const firstRenames = (op, name) => (op === 'move' && name === 'n' ? 'renames' : undefined);

  test('one rename allowed, the next refused: the first is whole under its set-aside name, the second set aside by copy', async () => {
    const dir = noMoveDir(start(), firstRenames);
    await setAsideDatabase(dir, 'n', { kind: 'removed', now, wait });
    expect([...dir.files.keys()].sort()).toEqual([`n.removed-${AT}`, `n.wal.removed-${AT}`]);
    expect(equal(dir.files.get(`n.removed-${AT}`), DB) && equal(dir.files.get(`n.wal.removed-${AT}`), WAL)).toBe(true);
  });

  test('and where that copy then fails, the renamed file is still whole under its set-aside name', async () => {
    const dir = noMoveDir(start(), (op, name) => {
      if (op === 'write') throw named('QuotaExceededError', 'exceed its storage quota');
      return firstRenames(op, name);
    });
    await expect(setAsideDatabase(dir, 'n', { kind: 'removed', now, wait, tries: 3 })).rejects.toThrow('exceed its storage quota');
    expect([...dir.files.keys()].sort()).toEqual([`n.removed-${AT}`, 'n.wal']);
    expect(equal(dir.files.get(`n.removed-${AT}`), DB) && equal(dir.files.get('n.wal'), WAL)).toBe(true);
  });

  // every operation of one set-aside, stopped there three ways: the page killed, one error, all errors from there on
  test('stopped anywhere: each file is as it was or whole under its set-aside name, never a part, never a WAL alone', async () => {
    const small = { n: bytes(64, 5), 'n.wal': bytes(32, 3) };
    const run = (on) => {
      const dir = noMoveDir(small, on);
      return { dir, done: setAsideDatabase(dir, 'n', { kind: 'removed', now, wait, tries: 3 }) };
    };
    const log = [];
    await run(ops(log)).done;
    expect(log.length).toBeGreaterThan(20);
    for (let at = 1; at <= log.length; at++) {
      for (const how of ['killed', 'one error', 'errors from there']) {
        let count = 0;
        let stopped;
        const killed = new Promise((r) => { stopped = r; });
        const { dir, done } = run(() => {
          count += 1;
          if (how === 'killed' && count === at) { stopped(); return new Promise(() => {}); }
          if (how === 'one error' ? count === at : how === 'errors from there' && count >= at) throw named('UnknownError');
          return undefined;
        });
        await Promise.race([done.catch(() => {}), killed]);
        const where = `${how} at ${at}, ${log[at - 1]}`;
        for (const [name, b] of Object.entries(small)) {
          const here = dir.files.get(name);
          const aside = [...dir.files].filter(([n]) => n.startsWith(`${name}.removed-`)).map(([, v]) => v);
          if (here) expect(equal(here, b), `${where}: ${name} changed`).toBe(true);
          expect(!!here || aside.some((v) => equal(v, b)), `${where}: ${name} lost`).toBe(true);
          expect(aside.every((v) => !v.length || equal(v, b)), `${where}: a part of ${name}`).toBe(true);
        }
        expect(dir.files.has('n.wal') && !dir.files.has('n'), `${where}: a WAL alone`).toBe(false);
      }
    }
  });
});

describe("setAsideWalletFile: a removed wallet's file", () => {
  afterEach(() => vi.unstubAllGlobals());
  const stub = (dir) => vi.stubGlobal('navigator', { storage: { getDirectory: async () => dir } });

  test('it and its WAL leave the names a new wallet given its number would take, renaming refused', async () => {
    const dir = noMoveDir({ 'satori-2.duckdb': bytes(70, 1), 'satori-2.duckdb.wal': bytes(40, 2) });
    stub(dir);
    expect(await setAsideWalletFile('satori-2.duckdb')).toMatch(/^satori-2\.duckdb\.removed-/);
    expect(dir.files.has('satori-2.duckdb') || dir.files.has('satori-2.duckdb.wal')).toBe(false);
    expect([...dir.files.values()].map((b) => b.length).sort()).toEqual([40, 70]);
  });

  test('never set up: nothing to do; a file that could not be looked for is not "never set up"', async () => {
    stub(noMoveDir({}));
    expect(await setAsideWalletFile('satori-3.duckdb')).toBeNull();
    stub(noMoveDir({ 'satori-2.duckdb': bytes(70) }, () => { throw named('UnknownError', 'the storage did not answer'); }));
    await expect(setAsideWalletFile('satori-2.duckdb')).rejects.toThrow('the storage did not answer');
  });
});

test('fileBytes: the size, 0 when there is no such file', async () => {
  const dir = fakeDir({ 'n.wal': 6250 });
  expect(await fileBytes(dir, 'n.wal')).toBe(6250);
  expect(await fileBytes(dir, 'x.wal')).toBe(0);
});
