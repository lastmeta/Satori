// The site's storage from the page's main thread, for the specs: the files DuckDB keeps in OPFS, read even while it
// holds them; IndexedDB's entries.

/** [name, bytes] of each file at OPFS's root, by name. */
export const opfsFiles = (page) => page.evaluate(async () => {
  const out = [];
  for await (const [name, h] of (await navigator.storage.getDirectory()).entries()) {
    if (h.kind === 'file') out.push([name, (await h.getFile()).size]);
  }
  return out.sort(([a], [b]) => (a < b ? -1 : 1));
});

/** Copy one OPFS file to another name (the copy alone, without its WAL). */
export const opfsCopy = (page, from, to) => page.evaluate(async ([from, to]) => {
  const dir = await navigator.storage.getDirectory();
  const data = await (await (await dir.getFileHandle(from)).getFile()).arrayBuffer();
  const w = await (await dir.getFileHandle(to, { create: true })).createWritable();
  await w.write(data);
  await w.close();
}, [from, to]);

/** The SHA-256 of one OPFS file's bytes, in hex. */
export const opfsDigest = (page, name) => page.evaluate(async (name) => {
  const file = await (await (await navigator.storage.getDirectory()).getFileHandle(name)).getFile();
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', await file.arrayBuffer()))].map((b) => b.toString(16).padStart(2, '0')).join('');
}, name);

/**
 * move() refused as Android's web view up to Chromium 124 refuses it (docs/design/storage.md#recovery), on every page of
 * `context` from its next load.
 */
export const refuseMove = (context) => context.addInitScript(() => {
  FileSystemFileHandle.prototype.move = async () => {
    throw new DOMException('The request is not allowed by the user agent or the platform in the current context.', 'NotAllowedError');
  };
});

/** This browser's own key (src/keys/atrest.js: IndexedDB `satori`, store `app`, `device-key`) deleted, as if the browser lost it. */
export const dropDeviceKey = (page) => page.evaluate(() => new Promise((resolve, reject) => {
  const r = indexedDB.open('satori', 1);
  r.onerror = () => reject(r.error);
  r.onsuccess = () => {
    const tx = r.result.transaction('app', 'readwrite');
    tx.objectStore('app').delete('device-key');
    tx.oncomplete = () => { r.result.close(); resolve(); };
    tx.onerror = () => reject(tx.error);
  };
}));
