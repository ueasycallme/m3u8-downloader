// IndexedDB 保存下载任务进度（用于断点续传）
const DB = 'm3u8-downloader';
const STORE = 'jobs';

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx(mode, fn) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const req = fn(t.objectStore(STORE));
    t.oncomplete = () => {
      db.close();
      resolve(req?.result);
    };
    t.onerror = () => {
      db.close();
      reject(t.error);
    };
  });
}

export const jobs = {
  get: (id) => tx('readonly', (s) => s.get(id)),
  put: (job) => tx('readwrite', (s) => s.put({ ...job, updated: Date.now() })),
  delete: (id) => tx('readwrite', (s) => s.delete(id)),
  all: () => tx('readonly', (s) => s.getAll()),
};
