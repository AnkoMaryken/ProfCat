// ================================================
// core/naj-review-store.js — 公文书馆编审系统：任务持久化（IndexedDB）
// ================================================
// 保存每次导入的原始表格、匹配结果、编目修改、当前条目、表格列宽/固定列。
// 使用 IndexedDB 而不是 localStorage：真实编目表可能数 MB，localStorage 5MB 上限不够。
// 数据只在本机，不上传。

const DB_NAME = 'kanseki_naj_review_v1';
const DB_VERSION = 1;
const STORE = 'tasks';
const SOURCE_STORE = 'sources';

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') { reject(new Error('当前环境不支持本地任务保存')); return; }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        const os = db.createObjectStore(STORE, { keyPath: 'id' });
        os.createIndex('updatedAt', 'updatedAt', { unique: false });
        if (!db.objectStoreNames.contains(SOURCE_STORE)) db.createObjectStore(SOURCE_STORE, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('打开本地任务库失败'));
    req.onblocked = () => reject(new Error('本地任务库被其它窗口占用'));
  });
  return dbPromise;
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('本地任务写入失败'));
    tx.onabort = () => reject(tx.error || new Error('本地任务写入已取消'));
  });
}

/** 保存/更新任务元数据（不含大文件 buffer，避免每次编辑重写数 MB） */
export async function saveTask(task) {
  if (!task || !task.id) throw new Error('任务缺少 id');
  const db = await openDb();
  const copy = { ...task, updatedAt: Date.now() };
  const tx = db.transaction(STORE, 'readwrite');
  tx.objectStore(STORE).put(copy);
  await txDone(tx);
  return copy.id;
}

/** 单独保存原始文件/文本；仅在新建任务或换文件时写一次 */
export async function saveSource(id, source) {
  if (!id || !source) throw new Error('缺少任务文件内容');
  const db = await openDb();
  const tx = db.transaction(SOURCE_STORE, 'readwrite');
  tx.objectStore(SOURCE_STORE).put({ id: String(id), source, updatedAt: Date.now() });
  await txDone(tx);
}

/** 读取任务的原始文件/文本 */
export async function getSource(id) {
  if (!id) return null;
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(SOURCE_STORE, 'readonly');
    const req = tx.objectStore(SOURCE_STORE).get(String(id));
    req.onsuccess = () => resolve(req.result ? req.result.source : null);
    req.onerror = () => reject(req.error || new Error('读取任务文件失败'));
  });
}

/** 读取任务及其原始文件 */
export async function getTaskWithSource(id) {
  const task = await getTask(id);
  if (!task) return null;
  const source = await getSource(id);
  return { ...task, source };
}

/** 读取全部任务（最近更新在前） */
export async function listTasks() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readonly');
    const req = tx.objectStore(STORE).getAll();
    req.onsuccess = () => {
      const rows = Array.isArray(req.result) ? req.result : [];
      rows.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      resolve(rows);
    };
    req.onerror = () => reject(req.error || new Error('读取本地任务失败'));
  });
}

/** 读取一条任务 */
export async function getTask(id) {
  if (!id) return null;
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readonly');
    const req = tx.objectStore(STORE).get(String(id));
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error || new Error('读取任务失败'));
  });
}

/** 删除一条任务 */
export async function deleteTask(id) {
  if (!id) return;
  const db = await openDb();
  const tx = db.transaction([STORE, SOURCE_STORE], 'readwrite');
  tx.objectStore(STORE).delete(String(id));
  tx.objectStore(SOURCE_STORE).delete(String(id));
  await txDone(tx);
}

/** 清理超过 keep 条的旧任务，返回删除数 */
export async function trimTasks(keep = 20) {
  const rows = await listTasks();
  const extra = rows.slice(Math.max(1, Number(keep) || 20));
  for (const t of extra) await deleteTask(t.id);
  return extra.length;
}
