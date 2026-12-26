// Test helper (never imported by the app): DuckDB-WASM's node blocking bundle,
// the same duckdb-eh.wasm as the browser, in memory or on a node file. Each
// call returns a fresh database; the wasm is instantiated once per test file.
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import duckdb from '@duckdb/duckdb-wasm/blocking';
import { openDb } from '../src/db/index.js';

let duck;
let generation = 0; // of the database: each memoryConn() resets the one before

/**
 * `target` (a connection, its statement), dead once a later call has reset its database: what a test left running would
 * else write into the reset wasm and break it for a test after, or for none, by luck ("memory access out of bounds").
 */
const guarded = (target, mine = generation) => new Proxy(target, {
  get(t, key) {
    const v = Reflect.get(t, key);
    if (typeof v !== 'function') return v;
    return (...args) => {
      if (mine !== generation) {
        if (key === 'close') return undefined;
        throw new Error('a later test has reset this database');
      }
      const out = v.apply(t, args);
      return key === 'prepare' ? guarded(out, mine) : out;
    };
  },
});

/** A connection to a fresh, empty database: in memory, or the file at `path` (read-write). */
export async function memoryConn(path) {
  if (duck) {
    duck.reset();
  } else {
    const dist = dirname(createRequire(import.meta.url).resolve('@duckdb/duckdb-wasm/dist/duckdb-eh.wasm'));
    duck = await duckdb.createDuckDB({
      mvp: { mainModule: `${dist}/duckdb-mvp.wasm`, mainWorker: '' },
      eh: { mainModule: `${dist}/duckdb-eh.wasm`, mainWorker: '' },
    }, new duckdb.VoidLogger(), duckdb.NODE_RUNTIME);
    await duck.instantiate();
  }
  duck.open(path ? { path, accessMode: duckdb.DuckDBAccessMode.READ_WRITE } : {});
  generation++;
  return guarded(duck.connect());
}

export const memoryDb = async () => openDb(await memoryConn());
