// A WAL an older version of the app left, and a database file that will not open (docs/design/storage.md#recovery).
// On OPFS, DuckDB-WASM 1.32.0 never truncates the WAL at a checkpoint, and a
// WAL the database has moved past can be replayed again; it cannot replay one
// that holds migration 3 at all, an ALTER TABLE … ADD COLUMN on a table with a
// nextval default (DuckDB 1.4.3, duckdb#18259). Since this version every
// commit is checkpointed and the WAL stays empty, so a non-empty WAL is an
// older version's: before the database opens, it is set aside, out of DuckDB's
// way, under a new name, never deleted.

export const WAL_REPLAY_FAILED = /Failure while replaying WAL/;

/**
 * Settle a WAL left by an older version, before the database opens:
 * checkpoint() opens the database on it once (DuckDB replays it, or skips it
 * as already checkpointed) and checkpoints, then it is set aside as
 * 'checkpointed' (what it held is in the database file). When DuckDB fails to
 * replay it, it is set aside as 'unreplayed' and its changes are not in the
 * database. Any other failure is thrown, the WAL left where it is.
 * @param {{walBytes: () => Promise<number>, checkpoint: () => Promise<void>, setAside: (kind: string) => Promise<string>}} o
 * @returns {Promise<string | null>} the unreplayed WAL's new name, or null
 */
export async function settleWal({ walBytes, checkpoint, setAside }) {
  if (!(await walBytes())) return null;
  try {
    await checkpoint();
  } catch (err) {
    if (!WAL_REPLAY_FAILED.test(String(err?.message ?? err))) throw err;
    console.warn('[satori] DuckDB could not replay the WAL: it is set aside', err);
    return setAside('unreplayed');
  }
  await setAside('checkpointed');
  return null;
}

const HELD_MAX_MS = 15_000; // and no longer than this by the clock: a hidden page's timers come late (the daily run's)
const PIECE = 1 << 20; // a copy is read back this much at a time: a file of tens of MB is never whole in memory

// move() refused: Android's web view up to Chromium 124 refuses it in OPFS too (docs/design/storage.md#recovery)
const refused = (err) => err?.name === 'NotAllowedError';

/** `attempt`, tried again 100 ms apart, `tries` times, while it fails (an ended worker still holds a file); never a refusal. */
async function whenFree(attempt, { tries = 50, wait = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  let end; // from the first failure: what a copy itself takes is no wait
  for (let i = 1; ; i++) {
    try {
      return await attempt();
    } catch (err) {
      end ??= Date.now() + HELD_MAX_MS;
      if (refused(err) || i >= tries || Date.now() >= end) throw err;
      await wait(100);
    }
  }
}

/** The two files hold the same bytes. */
async function sameBytes(a, b) {
  const [x, y] = [await a.getFile(), await b.getFile()];
  if (x.size !== y.size) return false;
  for (let at = 0; at < x.size; at += PIECE) {
    const p = new Uint8Array(await x.slice(at, at + PIECE).arrayBuffer());
    const q = new Uint8Array(await y.slice(at, at + PIECE).arrayBuffer());
    if (p.some((v, i) => v !== q[i])) return false;
  }
  return true;
}

/** `file` written into `handle`, whose name holds all of it once closed and none of it before. */
async function writeWhole(handle, file) {
  const writable = await handle.createWritable();
  try {
    await writable.write(file);
    await writable.close();
  } catch (err) {
    await writable.abort().catch(() => {});
    throw err;
  }
}

/**
 * Where move() is refused: each file of `files` ([from, to]) copied to its new name and held against the original, and
 * only when all are the same are the originals removed, the last first (a database's WAL before the database, so no
 * WAL is left alone under the old name). A failure before the first removal takes the copies back. Each new try holds
 * the copies against their originals again, so what was written meanwhile is copied too; a file a worker still holds
 * is not removed (removeEntry refuses it).
 */
async function copyAside(dir, files, opts) {
  const left = [...files]; // the originals still there
  try {
    await whenFree(async () => {
      for (const [from, to] of left) {
        const original = await dir.getFileHandle(from);
        const copy = await dir.getFileHandle(to, { create: true });
        if (await sameBytes(original, copy)) continue;
        await writeWhole(copy, await original.getFile());
        if (!(await sameBytes(original, copy))) throw new Error(`The copy of ${from} does not match it.`);
      }
      while (left.length) {
        await dir.removeEntry(left.at(-1)[0]);
        left.pop();
      }
    }, opts);
  } catch (err) {
    if (left.length === files.length) for (const [, to] of files) await dir.removeEntry(to).catch(() => {});
    throw err;
  }
}

/** Each of `files` ([from, to]) in `dir` set aside under its new name: renamed, or copied where renaming is refused. */
async function setAsideFiles(dir, files, opts) {
  let renamed = 0; // not handed to the copy: a name a rename made is the file itself, never a copy to take back
  try {
    for (const [from, to] of files) {
      const handle = await dir.getFileHandle(from);
      await whenFree(() => handle.move(to), opts);
      renamed += 1;
    }
  } catch (err) {
    if (!refused(err)) throw err;
    await copyAside(dir, files.slice(renamed), opts);
  }
}
const stamp = (now) => now.toISOString().replace(/[:.]/g, '-');

/** Whether the OPFS directory `dir` has the file `name`. Any other failure is thrown: a file not read is not an absent one. */
export async function fileThere(dir, name) {
  try {
    await dir.getFileHandle(name);
    return true;
  } catch (err) {
    if (err?.name === 'NotFoundError') return false;
    throw err;
  }
}

/**
 * A database file DuckDB will not open (damaged: "Corrupt database file"), set aside so the app can start again
 * (docs/design/storage.md#recovery): as `<name>.corrupt-<time>`, never deleted, with its WAL, if any, as
 * `<name>.wal.corrupt-<time>` (a fresh file must not replay another's WAL). The person asked for it ("Set aside and
 * start again"). → the database file's new name
 */
export async function setAsideDatabase(dir, name, { kind = 'corrupt', now = new Date(), tries, wait } = {}) {
  const at = stamp(now);
  const to = `${name}.${kind}-${at}`;
  const wal = await fileThere(dir, `${name}.wal`);
  await setAsideFiles(dir, [[name, to], ...(wal ? [[`${name}.wal`, `${name}.wal.${kind}-${at}`]] : [])], { tries, wait });
  return to;
}

/**
 * Set `<name>.wal` in the OPFS directory `dir` aside as `<name>.wal.<kind>-<time>`. DuckDB's worker is ended first;
 * until it has let go of the file it can't be moved or removed, so it is tried again every 100 ms, `tries` times.
 * @returns {Promise<string>} the new name
 */
export async function setAsideWal(dir, name, kind, { now = new Date(), tries, wait } = {}) {
  const to = `${name}.wal.${kind}-${stamp(now)}`;
  await setAsideFiles(dir, [[`${name}.wal`, to]], { tries, wait });
  return to;
}

/** A file's size in the OPFS directory `dir`; 0 when there is none. */
export async function fileBytes(dir, name) {
  try {
    return (await (await dir.getFileHandle(name)).getFile()).size;
  } catch (err) {
    if (err?.name === 'NotFoundError') return 0;
    throw err;
  }
}
