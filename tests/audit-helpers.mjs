import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { crc32 } from 'node:zlib';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';

const code = (file) => readFileSync('extension/' + file + '.js', 'utf8');
const url = 'https://chatgpt.com/c/synthetic';
// In-process Chrome port shim. Production worker, message framing and IDB transactions run unmodified.
export function worker({ onWrite, failWrite = false } = {}) {
  let accept,
    now = Date.now();
  const ops = [],
    runtime = {
      id: 'fixture',
      onConnect: {
        addListener(fn) {
          accept = fn;
        },
      },
    };
  const ctx = vm.createContext({
    indexedDB: new IDBFactory(),
    IDBKeyRange,
    Date: { now: () => now },
    URL,
    chrome: { runtime, action: { onClicked: { addListener() {} } } },
    importScripts() {
      vm.runInContext(code('checkpoints'), ctx);
    },
  });
  vm.runInContext(code('action'), ctx);
  function connect({ name }) {
    const sides = Array.from({ length: 2 }, () => ({
      name,
      onMessage: {
        addListener(fn) {
          this.cb = fn;
        },
      },
      onDisconnect: {
        addListener(fn) {
          this.cb = fn;
        },
      },
    }));
    let closed = false;
    sides[1].sender = { id: runtime.id, tab: { id: 4 }, frameId: 0, url };
    sides.forEach((port, i) => {
      port.disconnect = () => {
        closed = true;
        queueMicrotask(() => sides[1 - i].onDisconnect.cb?.());
      };
      port.postMessage = (msg) => {
        if (closed) throw Error('closed');
        if (i === 0) {
          ops.push(msg.op);
          if (msg.op === 'put') {
            if (failWrite) throw Error('quota');
            onWrite?.();
          }
        }
        const payload = JSON.parse(JSON.stringify(msg));
        queueMicrotask(() => {
          if (!closed) sides[1 - i].onMessage.cb(payload);
        });
      };
    });
    accept(sides[1]);
    return sides[0];
  }
  function attach(ctx = {}, direct = false) {
    Object.assign(ctx, { chrome: { runtime: { id: runtime.id, connect } }, crypto, TextEncoder });
    vm.runInNewContext(code('page'), ctx);
    vm.runInNewContext(code('audit'), ctx);
    if (direct) vm.runInNewContext(code('start-audit'), ctx);
    return ctx.threadPickAudit;
  }
  return {
    ops,
    attach,
    expire: () => {
      now += 24 * 3600 * 1000 + 1;
    },
  };
}

// Check both ZIP directories and the three independently readable files, including their checksums.
export function unpack(bytes) {
  const end = bytes.length - 22;
  assert.equal(bytes.readUInt32LE(end), 0x06054b50);
  assert.equal(bytes.readUInt16LE(end + 10), 3);
  let pos = bytes.readUInt32LE(end + 16);
  const files = {};
  for (let i = 0; i < 3; i++) {
    assert.equal(bytes.readUInt32LE(pos), 0x02014b50);
    const n = bytes.readUInt16LE(pos + 28);
    const name = bytes.toString('utf8', pos + 46, pos + 46 + n);
    const start = bytes.readUInt32LE(pos + 42);
    assert.equal(bytes.readUInt32LE(start), 0x04034b50);
    assert.equal(bytes.toString('utf8', start + 30, start + 30 + n), name);
    const body = bytes.subarray(start + 30 + n, start + 30 + n + bytes.readUInt32LE(pos + 24));
    assert.equal(crc32(body), bytes.readUInt32LE(pos + 16));
    assert.equal(crc32(body), bytes.readUInt32LE(start + 14));
    files[name] = body.toString('utf8');
    pos += 46 + n;
  }
  assert.equal(pos, end);
  assert.deepEqual(Object.keys(files), ['ThreadPick.html','ThreadPick.md', 'ThreadPick-audit.json']);
  const md = files['ThreadPick.md'],
    json = files['ThreadPick-audit.json'],
    report = JSON.parse(json);
  assert.equal(createHash('sha256').update(md).digest('hex'), report.markdownSha256);
  const html=files['ThreadPick.html'];
  assert.equal(JSON.parse(html.split('id="payload" type="application/json">')[1].split('</script>')[0]).markdown,md);
  assert(html.startsWith('<!doctype html>')&&html.includes('id="payload"'));
  return { md, json, report,html };
}
