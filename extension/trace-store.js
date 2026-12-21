// Extension-origin only. A transaction owns both the projected layer (including
// its verified bytes) and the matching budget. No raw response or signed URL.
import { sha256, validateRoute } from './live.js';

const DB = 'threadpick-lineage';
const VERSION = 1;
const TTL = 24 * 60 * 60 * 1000;
const LEASE = 30000;
export const TRACE_LIMIT = 256 * 1024 * 1024;
const stop = message => new DOMException(message, 'AbortError');
const digest = value => sha256(new TextEncoder().encode(JSON.stringify(value,
  (_, item) => item instanceof Uint8Array ? { length: item.length } : item)));

function open() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore('jobs');
      req.result.createObjectStore('layers');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function transaction(work) {
  const db = await open();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(['jobs', 'layers'], 'readwrite');
      let value;
      tx.oncomplete = () => resolve(value);
      tx.onabort = () => reject(tx.error || stop('断点写入已中止。'));
      function next(request, fn) {
        request.onsuccess = () => {
          try { value = fn(request.result); }
          catch (error) { reject(error); tx.abort(); }
        };
      }
      work(tx.objectStore('jobs'), tx.objectStore('layers'), next);
    });
  } finally { db.close(); }
}

function remove(jobs, layers, key) {
  jobs.delete(key);
  layers.delete(IDBKeyRange.bound([key], [key, []]));
}

// Expired jobs are inaccessible, and swept on every open/list/clear.
export async function traceJobs(clear = false, now = Date.now()) {
  return transaction((jobs, layers, next) => next(jobs.getAll(), entries => {
    const list = [];
    for (const job of entries) {
      const busy = job.lease > now;
      if (job.expires <= now || (clear && !busy)) remove(jobs, layers, job.key);
      else list.push({ count: job.ids.length, remaining: job.remaining, expires: job.expires, busy });
    }
    return list;
  }));
}

async function checkFiles(data) {
  let size = 0;
  for (const ref of data.refs) {
    if (ref.state !== 'saved') {
      if (ref.bytes) throw Error('未核实字节。');
      continue;
    }
    if (!(ref.bytes instanceof Uint8Array) || ref.size !== ref.bytes.length || !ref.size ||
        ref.size > 64 * 1024 * 1024 || await sha256(ref.bytes) !== ref.sha256)
      throw Error('文件摘要不符。');
    size += ref.size;
  }
  return size;
}

export async function startTrace({ leaf, route, account, authorize, verify, guard = () => {},
  now = Date.now, event = () => {} }) {
  const plan = validateRoute(route);
  if (!account || !await authorize()) throw stop('无法确认当前页面或访问权限。');
  const key = await digest([VERSION, account, leaf, plan]);
  const owner = crypto.randomUUID();
  let closed = false, lost = false;
  let remaining = TRACE_LIMIT;
  const check = async () => {
    guard();
    if (closed || lost || !await authorize()) throw stop('授权、页面或断点租约已失效。');
    guard();
  };
  await traceJobs(false, now());
  const initial = await transaction((jobs, layers, next) => next(jobs.get(key), prior => {
    if (prior?.lease > now()) throw stop('该追溯任务已在其他窗口运行。');
    const job = prior || { key, ids: [], expires: now() + TTL, remaining, reason: plan.pageOnly ? 'page_only' : '' };
    job.owner = owner;
    job.lease = now() + LEASE;
    jobs.put(job, key);
    return job;
  }));
  function update(fn) {
    return transaction((jobs, layers, next) => next(jobs.get(key), job => {
      if (closed || job?.owner !== owner || job.expires <= now() || job.lease <= now())
        throw stop('断点租约失效，请重新启动。');
      job.lease = now() + LEASE;
      const value = fn(job, layers, next, jobs);
      if (!job.deleted) jobs.put(job, key);
      return value;
    }));
  }
  const heartbeat = setInterval(() => update(() => {}).catch(() => { lost = true; }), LEASE / 3);
  let reason = initial.reason;
  return {
    get reason() { return reason; },
    get remaining() { return remaining; },
    async refuse(status) {
      if (![401, 403, 404, 429].includes(status)) throw Error('无效状态。');
      reason = 'HTTP ' + status;
      await update(job => { job.reason = reason; });
    },
    async layer(id, point, scan) {
      try {
        await check();
        const saved = await update((job, layers, next) => {
          if (job.ids.includes(id)) next(layers.get([key, id]), value => value);
        });
        let reusable = false;
        if (saved) {
          const { record, checksum } = saved;
          try {
            reusable = record.version === VERSION && record.key === key && record.id === id &&
              record.point === point && record.data.point === point && record.data.current.id === id &&
              record.data.current.rows.length > 0 && (!point || record.data.fork?.metrics.appliedFork === point) &&
              record.anchor && await digest(record) === checksum &&
              await checkFiles(record.data) === record.size && record.size <= remaining &&
              await verify(id, record.anchor, record.data);
          } catch (error) {
            if (error.name === 'AbortError') throw error;
          }
          await check();
          if (reusable) {
            remaining -= record.size;
            await event(id + '.reused');
            return record.data;
          }
          await update((job, layers) => {
            job.ids = job.ids.filter(item => item !== id);
            layers.delete([key, id]);
          });
        }
      } catch (error) {
        throw stop(error.name === 'AbortError' ? error.message : '无法读取本地断点。');
      }
      const data = await scan();
      try {
        await check();
        const size = await checkFiles(data);
        if (size > remaining || size > 160 * 1024 * 1024) throw stop('本层文件超出剩余预算。');
        const record = { version: VERSION, key, id, point, anchor: data.anchor, data, size, remaining: remaining - size };
        const checksum = await digest(record);
        await event(id + '.beforeCommit');
        await check();
        await update((job, layers) => {
          guard();
          job.remaining = record.remaining;
          if (!job.ids.includes(id)) job.ids.push(id);
          layers.put({ record, checksum }, [key, id]);
        });
        remaining -= size;
        await event(id + '.committed');
        return data;
      } catch (error) {
        if (error.name === 'AbortError') throw error;
        throw stop('无法完整写入断点，请检查本地存储空间。');
      }
    },
    async beforePack() {
      await check();
      await update(job => { job.remaining = remaining; });
      await event('zip.beforePack');
    },
    async close(complete = false) {
      clearInterval(heartbeat);
      if (closed) return;
      try {
        await update((job, layers, _, jobs) => {
          if (complete) {
            job.deleted = true;
            remove(jobs, layers, key);
          } else job.lease = 0;
        });
      } finally { closed = true; }
    },
  };
}
