// ================================================
// js/ui/dl-history.js — 下载中心「历史记录」存储层（T3）
// ================================================
// 用户需求（v1.13 侧栏重构迭代 T3）：
//   · 下载中心除了「当前任务」，还要能看到**每次下载的最终结果**
//     （成功 / 失败 / 中断 / 取消 / 跳过），并且重启 App、清空当前任务后仍然保留，
//     便于回看与人工补下；
//   · 打包失败（完整性门禁拒绝打包 / zip 报错）同样必须留档；
//   · 失败记录可一键复制「失败清单」，照着 bookId、volume id、原书 URL 去原站手工下载。
//
// 存储：localStorage 'kanseki_dl_history_v1'，数组，最新在前，上限 300 条。
// 写入时机：naj-dl.js 的记录状态机进入终态时调用 recordTerminalSnapshot(rec)；
//           restoreRunState() 恢复旧记录后调用 migrateRunTasks(RUN.tasks) 补录（幂等）。
// 本模块不 import naj-dl.js（避免循环依赖），只做「下载记录 → 历史快照」的数据转换；
// 任何 localStorage 异常都吞掉 —— 历史记录绝不能影响下载主流程。
// ================================================

export const HISTORY_KEY = 'kanseki_dl_history_v1';
export const HISTORY_LIMIT = 300;
/** 原书地址缺省值（task.book.url 为空时用它；契约 §3.1） */
export const ARCHIVE_HOME = 'https://www.digital.archives.go.jp/';

/** 记录终态：进入这些状态时写历史快照 */
const TERMINAL_STATUS = new Set(['done', 'failed', 'interrupted', 'cancelled', 'skipped']);

const STATUS_TEXT = {
  done: '已完成',
  failed: '失败',
  interrupted: '已中断',
  cancelled: '已取消',
  skipped: '已跳过',
  partial: '部分完成',
};

export function isTerminalStatus(status) {
  return TERMINAL_STATUS.has(String(status || ''));
}

function str(v) {
  return v === null || v === undefined ? '' : String(v);
}

/** 截断超长文本（历史条目要长期存 localStorage，体积必须可控） */
function clip(v, n) {
  const s = str(v);
  return s.length > n ? s.slice(0, n) : s;
}

/** 逐册快照：从任务对象精简（契约 §3.1 volumes:[{no,id,title,url,status,error}]） */
function volumesOf(task) {
  const src = (task && Array.isArray(task.volumes)) ? task.volumes : [];
  return src.map((v) => ({
    no: v && v.no !== undefined ? v.no : null,
    id: clip(v && v.id, 120),
    title: clip(v && v.title, 200),
    url: clip(v && v.url, 500),
    status: str(v && v.status) || 'pending',
    error: clip(v && v.error, 400),
  }));
}

/** recId → hid（同一 recId 多次终态更新只留一条，符合契约「同 recId 更新不重复」） */
function hidOf(rec) {
  if (!rec || rec.id === null || rec.id === undefined || rec.id === '') return '';
  return 'r' + str(rec.id);
}

/**
 * 把一条下载记录（naj-dl.js 的 RUN.tasks 元素）转成历史快照。
 * 字段严格按契约 §3.1：{ hid, recId, kind, title, bookId, bookUrl, status, error,
 * warning, startedAt, endedAt, total, done, dir, volumes, savedAt }
 */
export function buildSnapshot(rec, now) {
  if (!rec) return null;
  const hid = hidOf(rec);
  if (!hid) return null;
  const task = rec.task || null;
  const book = (task && task.book) || {};
  const volumes = volumesOf(task);
  const total = Number(rec.total) || volumes.length || 0;
  const done = rec.done === 0 || rec.done
    ? Number(rec.done) || 0
    : volumes.filter((v) => v.status === 'done').length;
  const savedAt = Number(now) || Date.now();
  return {
    hid,
    recId: rec.id,
    kind: rec.kind === 'batch' ? 'batch' : 'single',
    title: clip(rec.title || book.title || '（未命名）', 300),
    bookId: str(rec._bookId !== null && rec._bookId !== undefined ? rec._bookId : book.id),
    bookUrl: str(book.url) || ARCHIVE_HOME,
    status: str(rec.status),
    error: clip(rec.error, 500),
    warning: clip(rec.warning, 300),
    startedAt: Number(rec.startedAt) || 0,
    endedAt: Number(rec.endedAt) || savedAt,
    total,
    done,
    dir: clip(rec.dir, 500),
    volumes,
    savedAt,
  };
}

export function readHistory() {
  try {
    if (typeof localStorage === 'undefined') return [];
    const raw = localStorage.getItem(HISTORY_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr.filter((it) => it && typeof it === 'object' && it.hid);
  } catch (_) {
    return [];
  }
}

/** 写 localStorage 并广播变更事件（下载中心据此即时刷新；写失败静默返回 false） */
function writeHistory(list, detail) {
  const arr = (Array.isArray(list) ? list : []).slice(0, HISTORY_LIMIT);
  try {
    if (typeof localStorage === 'undefined') return false;
    localStorage.setItem(HISTORY_KEY, JSON.stringify(arr));
  } catch (_) {
    return false;   // 配额满/隐私模式等：不影响下载主流程
  }
  try {
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      window.dispatchEvent(new CustomEvent('kanseki-dl-history', { detail: detail || {} }));
    }
  } catch (_) { /* 通知失败不影响存储 */ }
  return true;
}

/** 同一条记录（同 hid）在不同终态间的更新不重复写：内容没变就不写 */
function sameSnapshot(a, b) {
  try {
    const x = Object.assign({}, a);
    const y = Object.assign({}, b);
    delete x.savedAt;
    delete y.savedAt;
    return JSON.stringify(x) === JSON.stringify(y);
  } catch (_) {
    return false;
  }
}

/**
 * 记录终态快照（由 naj-dl.js 在 done/failed/interrupted/cancelled/skipped 时调用）。
 * 同 hid 已存在则更新并置顶（保留开始/结束时间），不重复。
 * @returns 是否真正写入
 */
export function recordTerminalSnapshot(rec, now) {
  if (!rec || !isTerminalStatus(rec.status)) return false;
  const snap = buildSnapshot(rec, now);
  if (!snap) return false;
  const list = readHistory();
  let idx = -1;
  for (let i = 0; i < list.length; i++) {
    if (list[i] && list[i].hid === snap.hid) { idx = i; break; }
  }
  if (idx >= 0 && sameSnapshot(list[idx], snap)) return false;
  const next = idx >= 0
    ? [snap].concat(list.slice(0, idx), list.slice(idx + 1))
    : [snap].concat(list);
  return writeHistory(next, { type: 'upsert', hid: snap.hid, added: idx < 0 });
}

/**
 * 迁移：把现有 RUN.tasks 里的终态记录补录进历史（幂等，缺哪条补哪条）。
 * 供 restoreRunState() 之后 / 打开下载中心时兜底调用。
 * @returns 新增条数
 */
export function migrateRunTasks(recs, now) {
  const list = readHistory();
  const known = new Set(list.map((it) => it && it.hid));
  const added = [];
  const t = Number(now) || Date.now();
  const src = Array.isArray(recs) ? recs : [];
  for (let i = 0; i < src.length; i++) {
    const rec = src[i];
    if (!rec || !isTerminalStatus(rec.status)) continue;
    const snap = buildSnapshot(rec, t);
    if (!snap || known.has(snap.hid)) continue;
    known.add(snap.hid);
    added.push(snap);
  }
  if (!added.length) return 0;
  const ok = writeHistory(added.concat(list), { type: 'migrate', count: added.length });
  return ok ? added.length : 0;
}

/** 历史列表（最新在前；只读副本） */
export function listHistory() {
  return readHistory();
}

export function getHistory(hid) {
  const id = str(hid);
  if (!id) return null;
  const list = readHistory();
  for (let i = 0; i < list.length; i++) {
    if (list[i] && list[i].hid === id) return list[i];
  }
  return null;
}

/** 删除一条（返回是否删除） */
export function deleteHistory(hid) {
  const id = str(hid);
  const list = readHistory();
  const next = list.filter((it) => it && it.hid !== id);
  if (next.length === list.length) return false;
  return writeHistory(next, { type: 'delete', hid: id });
}

/** 清空历史（返回是否清空） */
export function clearHistory() {
  if (!readHistory().length) return false;
  return writeHistory([], { type: 'clear' });
}

/** 时间格式：2026-10-29 14:05（历史列表与失败清单共用） */
export function formatTime(ts) {
  const n = Number(ts) || 0;
  if (!n) return '—';
  const d = new Date(n);
  if (isNaN(d.getTime())) return '—';
  const p = (x) => String(x).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
    + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

function statusText(s) {
  return STATUS_TEXT[s] || str(s) || '—';
}

function padNo(no) {
  if (no === null || no === undefined || no === '') return '   ';
  return String(no).padStart(3, '0');
}

/**
 * 生成「复制失败清单」文本：含书名、bookId、原书 URL、每册 id/url/状态/错误，
 * 便于用户直接到原站按 volume id 手工下载（契约 §3.2）。
 */
export function buildFailureListText(snapshot) {
  if (!snapshot) return '';
  const h = snapshot;
  const vols = Array.isArray(h.volumes) ? h.volumes : [];
  const lines = [];
  lines.push('《' + (h.title || '（未命名）') + '》下载失败清单');
  lines.push('状态：' + statusText(h.status) + '（完成 ' + (Number(h.done) || 0) + '/' + (Number(h.total) || vols.length) + ' 册）');
  lines.push('记录时间：' + formatTime(h.endedAt || h.savedAt || h.startedAt));
  lines.push('书目 ID：' + (h.bookId || '—'));
  lines.push('原书地址：' + (h.bookUrl || ARCHIVE_HOME));
  if (h.dir) lines.push('下载目录：' + h.dir);
  if (h.error) lines.push('失败原因：' + h.error);
  else if (h.warning) lines.push('备注：' + h.warning);
  lines.push('');
  lines.push('逐册情况：');
  if (!vols.length) {
    lines.push('（没有逐册记录）');
  } else {
    for (let i = 0; i < vols.length; i++) {
      const v = vols[i] || {};
      lines.push(
        padNo(v.no) + '  volume id：' + (v.id || '—')
        + '  状态：' + statusText(v.status)
        + (v.title ? '  标题：' + v.title : '')
        + (v.url ? '  url：' + v.url : '')
        + (v.error ? '  错误：' + v.error : '')
      );
    }
  }
  const need = vols.filter((v) => ['failed', 'skipped', 'partial', 'pending', 'running'].includes(str(v.status)));
  if (need.length) {
    lines.push('');
    lines.push('需人工补下（可直接到原站按 volume id 检索下载）：');
    for (let i = 0; i < need.length; i++) {
      const v = need[i] || {};
      lines.push('- 第 ' + (v.no === null || v.no === undefined ? '?' : v.no) + ' 册'
        + '  volume id：' + (v.id || '—')
        + (v.url ? '  url：' + v.url : ''));
    }
  }
  return lines.join('\n');
}
