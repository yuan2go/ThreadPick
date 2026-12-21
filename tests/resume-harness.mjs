// Run the production controller with fresh bindings on every restart. Keep only
// IndexedDB across runs. Chrome navigation, network and scroll captures are synthetic.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { liveArchive, validateRoute, sha256 } from '../extension/live.js';
import { startTrace, TRACE_LIMIT } from '../extension/trace-store.js';
import { canUse, readEntitlements } from '../extension/entitlements.js';
import { readExport } from '../extension/reader.js';

const raw = readFileSync(new URL('../extension/trace.js', import.meta.url), 'utf8');
const code = raw.replace(/^import .*$/gm, '').replace('import.meta.url', JSON.stringify(import.meta.url));
const AsyncFunction = (async () => {}).constructor;
const ids = ['leaf', 'middle', 'root'];

export function storedLayers(factory, change) {
  return new Promise((resolve, reject) => {
    const open = factory.open('threadpick-lineage');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction('layers', 'readwrite');
      const store = tx.objectStore('layers');
      const req = store.getAll();
      if (change) req.onsuccess = () => {
        for (const value of req.result) {
          const { key, id } = value.record;
          change(value.record);
          store.put(value, [key, id]);
        }
      };
      tx.oncomplete = () => { db.close(); resolve(req.result); };
      tx.onabort = () => reject(tx.error);
    };
  });
}

function unpack(zip) {
  const files = new Map();
  for (let i = 0; zip.readUInt32LE(i) === 0x04034b50;) {
    const n = zip.readUInt16LE(i + 26), p = i + 30 + n + zip.readUInt16LE(i + 28);
    const end = p + zip.readUInt32LE(i + 18);
    files.set(zip.toString('utf8', i + 30, i + 30 + n), zip.subarray(p, end));
    i = end;
  }
  return files;
}

export async function make({ mode } = {}) {
  const persistent = new IDBFactory();
  const original = new Map(['indexedDB','IDBKeyRange','document','location','fetch'].map(k => [k, globalThis[k]]));
  async function run(factory, fault, changed) {
    Object.assign(globalThis, { indexedDB: factory, IDBKeyRange });
    if (changed === 'schema') await storedLayers(factory, record => { record.version++; });
    const stale = ['account','permission','expired','route','schema'].includes(changed);
    const account = changed === 'account' ? 'second' : 'first';
    const requests = [], scanned = [], reused = [], ui = {}, tabs = new Map([[1,'leaf']]);
    const plan = { ids, pageOnly: mode === 'pageOnly', focus: changed === 'route' ? [8] : [] };
    const bytes = new Uint8Array(210000).fill(83), hash = await sha256(bytes);
    const url = id => new URL('https://chatgpt.com/c/' + id);
    const onPage = id => {
      globalThis.location = url(id);
      globalThis.document = {
        getElementById: () => null,
        querySelector: () => ({ textContent: account }),
        querySelectorAll: () => [{ dataset: { messageId: id + '-a' },
          textContent: id + (changed === 'anchor' && id === 'middle' ? '-changed' : ''),
          getClientRects: () => [{}] }],
      };
    };
    const rows = id => [
      { role: 'user', mid: id + '-u', text: stale ? 'new version' : 'original version' },
      { role: 'assistant', mid: id + '-a', text: 'answer ' + id + '\n$$x=' + (ids.indexOf(id)+1) + '$$' },
    ];
    const fixture = id => {
      let parent = null;
      const mapping = {};
      for (const r of rows(id)) {
        mapping[r.mid] = { parent, message: { id: r.mid, author: { role: r.role }, content: { parts: [r.text] } } };
        parent = r.mid;
      }
      const up = ids[ids.indexOf(id)+1];
      return { id, mapping, current_node: parent, parent_conversation_id: up,
        branch_point_message_id: up && up + '-a' };
    };
    globalThis.fetch = async (path, options) => {
      requests.push(path);
      assert.equal(options.redirect, 'error');
      assert.equal(options.headers, undefined);
      if (typeof mode === 'number') return new Response(null, { status: mode });
      return Response.json(fixture(path.split('/').at(-1)));
    };
    let done, result, stopped = false, remainingBytes, nextTab = 2;
    const finished = new Promise(resolve => { done = resolve; });
    function interrupt(phase) {
      if (phase !== fault) return;
      stopped = true;
      throw new DOMException('fixture interrupted', 'AbortError');
    }
    const chrome = {
      permissions: { contains: async () => changed !== 'permission' },
      tabs: {
        getCurrent: async () => ({ id: 99 }), update: async () => {},
        get: async i => ({ status: 'complete', url: url(tabs.get(i)).href }),
        create: async ({ url }) => { const id = nextTab++; tabs.set(id, url.split('/').at(-1)); return { id }; },
        remove: async i => tabs.delete(i),
      },
      scripting: { executeScript: async ({ target, func, args, files }) => {
        const id = tabs.get(target.tabId);
        onPage(id);
        if (files) {
          scanned.push(id);
          globalThis.threadPickTraceData.payloads = [bytes];
          globalThis.threadPickCapture.finish({ id, rows: rows(id), markers: [], title: 'Synthetic',
            assets: { refs: [{ name: 'file.bin', rows: [2], mid: id + '-a', state: 'saved',
              size: bytes.length, sha256: hash, slot: 0 }], math: [] } });
          return [];
        }
        if (args?.[1] === 192 * 1024 && fault === id + '.partialBytes') {
          stopped = true;
          await ui['#cancel'].onclick();
          throw new DOMException('closed', 'AbortError');
        }
        // Chrome serialises the function into a different global scope.
        const injected = Function('return (' + func.toString() + ')')();
        return [{ result: await injected(...args), documentId: 'doc-' + id }];
      } },
    };
    const bindings = {
      liveArchive, validateRoute, TRACE_LIMIT, canUse, readEntitlements, chrome,
      startTrace: async options => {
        const session = await startTrace({ ...options, now: () => Date.now() + (changed === 'expired' ? 90000000 : 0),
          event(phase) {
            options.event(phase);
            if (phase.endsWith('.reused')) reused.push(phase.split('.')[0]);
            remainingBytes = session.remaining;
            interrupt(phase);
          },
        });
        return session;
      },
      document: { querySelector: k => ui[k] ??= {}, createElement: () => ({ click() {} }) },
      window: { addEventListener() {} }, location: { hash: '#1/leaf' },
      localStorage: { getItem: () => null }, fetch: async () => Response.json(plan),
      URL: class extends URL { static createObjectURL(blob) { result = blob; return 'blob:local'; } },
      setTimeout: (fn, ms) => ms === 500 ? setTimeout(fn, 0) : setTimeout(fn, ms).unref(),
    };
    ui['#again'] = { set hidden(v) { if (!v) done(); } };
    await new AsyncFunction(...Object.keys(bindings), code)(...Object.values(bindings));
    if (changed !== 'permission') await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('controller timeout')), 8000);
      finished.then(() => { clearTimeout(timer); resolve(); });
    });
    assert.equal(stopped, !!fault, ui['#info']?.textContent);
    const records = await storedLayers(factory);
    const out = { scanned, reused, requestCount: requests.length,
      conversationRequests: requests.filter(p => p.startsWith('/backend-api/conversation/')).length,
      authRequests: requests.filter(p => p.includes('/auth/')).length,
      partialObjects: records.filter(({ record }) => !record.data.current.rows.length ||
        record.data.refs.some(f => f.size !== f.bytes?.length)).length,
      leakedOldRows: 0 };
    if (fault || changed === 'permission') {
      assert.equal(result, undefined);
      assert.equal(reused.length, 0);
      return out;
    }
    assert.ok(result, ui['#info']?.textContent);
    out.zip = Buffer.from(await result.arrayBuffer());
    const files = unpack(out.zip);
    const report = JSON.parse(files.get('lineage.json')), manifest = JSON.parse(files.get('files.json'));
    const merged = readExport(files.get('ThreadPick.md').toString(), 'leaf').rows;
    out.semantic = { rows: merged, joins: report.joins, formulas: report.coverage.formulaPositions,
      refs: manifest.references, files: manifest.files, remainingBytes };
    out.leakedOldRows = merged.filter(r => r.text === 'original version').length;
    assert.equal(out.zip.includes('fixture-only'), false);
    return out;
  }
  return {
    cleanRun: () => run(new IDBFactory()),
    interrupt: fault => run(persistent, fault),
    reopen: ({ changed }) => run(persistent, null, changed),
    persistent,
    dispose() {
      for (const [key, value] of original) {
        if (value === undefined) delete globalThis[key];
        else globalThis[key] = value;
      }
    },
  };
}
