// Runs only in the MV3 worker. Page storage is never used for conversation data.
(() => {
  'use strict';
  const STORE = 'jobs',
    TTL = 24 * 60 * 60 * 1000,
    CHUNK = 512 * 1024,
    MAX = 128 * 1024 * 1024;
  let opened;
  function database() {
    if (!opened)
      opened = new Promise((resolve, reject) => {
        const req = indexedDB.open('threadpick-audits', 1);
        req.onupgradeneeded = () => {
          const store = req.result.createObjectStore(STORE, { keyPath: 'url' });
          store.createIndex('expiry', 'expiry');
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => {
          opened = null;
          reject(req.error);
        };
      });
    return opened;
  }
  async function transact(op, url, jobId, payload) {
    const db = await database();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      const store = tx.objectStore(STORE);
      let result = null;
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => reject(Error('storage'));
      const expired = store.index('expiry').openKeyCursor(IDBKeyRange.upperBound(Date.now()));
      expired.onsuccess = () => {
        const cursor = expired.result;
        if (cursor) {
          store.delete(cursor.primaryKey);
          cursor.continue();
          return;
        }
        if (op === 'cleanup') return;
        const q = store.get(url);
        q.onsuccess = () => {
          const old = q.result;
          if (op === 'peek') {
            result = old?.jobId || null;
            return;
          }
          if (op === 'put') {
            if (old) {
              result = { error: 'occupied' };
              return;
            }
            store.add({ url, jobId, payload, expiry: Date.now() + TTL });
            result = true;
          } else if (old?.jobId !== jobId) result = { error: 'missing' };
          else if (op === 'get') result = old.payload;
          else if (op === 'remove') {
            store.delete(url);
            result = true;
          }
        };
      };
    });
  }
  // Limit messages to small chunks, then commit the entire snapshot atomically.
  chrome.runtime.onConnect.addListener((port) => {
    const sender = port.sender;
    if (
      port.name !== 'threadpick-audit-v1' ||
      sender?.id !== chrome.runtime.id ||
      !Number.isInteger(sender.tab?.id) ||
      sender.frameId !== 0 ||
      !allowed(sender.url)
    ) {
      port.disconnect();
      return;
    }
    const u = new URL(sender.url),
      url = u.origin + u.pathname.replace(/\/+$/, '');
    const chunks = [];
    let size = 0,
      done = false;
    port.onMessage.addListener(async (msg) => {
      if (done) return;
      try {
        if (msg.url !== url) throw Error();
        if (msg.op === 'part') {
          if (typeof msg.data !== 'string' || msg.data.length > CHUNK || (size += msg.data.length) > MAX)
            throw Error();
          chunks.push(msg.data);
          return;
        }
        done = true;
        if (
          !['peek', 'get', 'remove', 'put'].includes(msg.op) ||
          (msg.op !== 'peek' && !/^[\da-f-]{36}$/.test(msg.jobId)) ||
          (msg.op === 'put' && !size)
        )
          throw Error();
        const result = await transact(msg.op, url, msg.jobId, chunks.join(''));
        if (result?.error) {
          port.postMessage(result);
          return;
        }
        if (msg.op === 'get') {
          for (let i = 0; i < result.length; i += CHUNK)
            port.postMessage({ part: result.slice(i, i + CHUNK) });
          port.postMessage({ end: true });
        } else port.postMessage({ result });
      } catch {
        done = true;
        try {
          port.postMessage({ error: 'storage' });
        } catch {}
      }
    });
  });
  transact('cleanup').catch(() => {});
})();
