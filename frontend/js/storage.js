const DB_NAME = 'printora_local_pdfs';
const STORE_NAME = 'files';
const DB_VERSION = 1;

export function getCurrentOwnerKey() {
  try {
    const cached = JSON.parse(sessionStorage.getItem('sp_session_v1') || 'null');
    const sess = cached?.data;
    if (sess?.authenticated && sess.user?.id) return `user:${sess.user.id}`;
    if (sess?.sessionId) return `guest:${sess.sessionId}`;
  } catch {}
  return 'anon';
}

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function saveLocalPdf(id, file, ownerKey = getCurrentOwnerKey()) {
  const db = await openDb();
  const buffer = await file.arrayBuffer();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put({
      id,
      ownerKey,
      name: file.name,
      size: file.size,
      buffer,
      savedAt: Date.now()
    });
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function getLocalPdf(id, ownerKey = getCurrentOwnerKey()) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const req = tx.objectStore(STORE_NAME).get(id);
    req.onsuccess = () => {
      const rec = req.result;
      if (!rec || rec.ownerKey !== ownerKey) {
        resolve(null);
        return;
      }
      resolve(rec);
    };
    req.onerror = () => reject(req.error);
  });
}

export async function removeLocalPdf(id, ownerKey = getCurrentOwnerKey()) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    const getReq = store.get(id);
    getReq.onsuccess = () => {
      if (getReq.result && getReq.result.ownerKey === ownerKey) {
        store.delete(id);
      }
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function clearAllLocalPdfs() {
  if (typeof indexedDB === 'undefined') return;
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}
