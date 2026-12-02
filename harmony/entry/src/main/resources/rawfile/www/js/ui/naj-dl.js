// ================================================
// js/ui/naj-dl.js — 国立公文书馆「整册 PDF 下载」界面与执行引擎（V9.9）
// ================================================
// 本文件有两层：
//   ① 执行引擎（runBook / executeTask / 暂停 / 取消 / 继续）—— 单本面板与批量队列共用；
//   ② 单本下载面板（点结果行「下载」弹出的那个）。
//
// 用户要求（V9.9 全部落实）：
//   · 结果行右侧一个「下载」按钮，下一本书的全部册为 PDF 并打包；
//   · 命名可自定义（三套模板 + 实时预览）；
//   · **绝不能出现「下了第 13 册、漏了第 2 册」**（清单冻结 → 逐册校验 → 打包门禁）；
//   · 自选下载位置（「浏览…」调系统文件夹选择框）；
//   · 支持暂停 / 继续 / 取消 / 保存进度（_任务.json 自动落盘）；
//   · 供「下载中心」（标题栏按钮）与「批量下载」读取实时状态。
// ================================================
import {
  parseVolumeListPage, parseViewerPage, parseManifest, parseViewerTitle,
  viewerUrl, manifestUrl, buildCidBody, chunk, BATCH_LIMIT, NATIVE_KINDS, NAJ_ORIGIN,
  createTask, auditTask, summarizeTask,
  DEFAULT_TEMPLATES, TEMPLATE_PRESETS, NAME_TOKENS, applyTemplate, truncateForNas,
  retryableVolumes, decidePlanSource, planErrorText,
} from '../core/naj-dl.js';
import { parseRecordJson } from '../core/naj-parse.js';
// T3：下载历史记录（终态快照写入 localStorage，供下载中心「历史记录」页签读取）
import { isTerminalStatus, recordTerminalSnapshot, migrateRunTasks } from './dl-history.js';

const isTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

export function invoke(cmd, args) {
  if (!isTauri) return Promise.reject(new Error('非桌面版环境'));
  return window.__TAURI_INTERNALS__.invoke(cmd, args);
}

export function toast(msg, type) {
  try {
    if (window.__kansekiToast) window.__kansekiToast(msg, type);
  } catch (_) { /* 提示层（UI）异常绝不能反过来把引擎带崩 */ }
}

export function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

const el = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ================================================================
// ① 执行引擎
// ================================================================

/** 引擎全局状态（下载中心 / 批量面板都读它） */
export const RUN = {
  running: false,          // 是否有任务在跑
  paused: false,           // 用户点了暂停
  cancelled: false,        // 用户点了取消
  mode: '',                // 'single' | 'batch'
  batch: null,             // 批量队列对象（批量模式）
  current: null,           // { book, task, dir, startedAt }
  currentRec: null,        // 当前正在执行的「下载记录」（RUN.tasks 里的一条）
  lastResult: null,        // 最近一次完成结果
  decided: null,           // 批量失败待决：'retry'|'skip'|'pause'|'cancel'
  reading: false,          // V2.3：正在读取书目信息（批量面板 readAll / 册目录解析期间）
  readingSession: null,    // V2.4：读取会话（读取中/选择加入/读取记录抽屉）
  tasks: [],               // V10.5：下载记录（单本与批量都入列，最新在前）
  listeners: new Set(),
  // R2（task-32）：看门狗用 —— 最近一次「有进展」的时间戳 / 判定阈值（测试可覆盖）
  lastTick: 0,
  watchdogIdleMs: 0,       // 0 = 用默认 8 分钟
  watchdogGraceMs: 0,      // 0 = 用默认 20 秒（running 但 currentRec 为空/已结束的宽限）
  // C2（task-32）：持久化降级状态（写盘失败时置位，供诊断/测试查看）
  stateDegraded: false,
  stateWriteError: '',
};

// ---------------------------------------------------------------- V10.5 下载记录
// 背景：原先只有「批量」会把逐本状态写进下载中心列表；单本下载走 executeTask，
//       既不设 RUN.current 也不记录，导致下载中心显示「当前没有下载任务」、右上角也没有角标。
// 现在单本与批量都登记到 RUN.tasks，下载中心据此列出每一本的进度与结果。

// ---------------------------------------------------------------- R1（task-32）记录上限与裁剪
// 用户 bug：每次下完约 20 本后「失灵」——开始下载找不到记录、列表重复/状态错乱。
// 根因：原来 `TASK_KEEP = 24`，每登记一条就把 RUN.tasks 直接截断到 24 条，**不看状态**：
//   · 还在排队/暂停/失败待恢复的记录（以及批量 item.rec 引用着的记录）被一起砍掉，
//     于是队列 item 指向不存在的 rec、点「开始下载」时 findRecForBook 找不到 → 重复建记录；
//   · 记录越滚越少，下载中心与持久化（上限 200）严重不一致，长跑必坏。
// 现在：未结束的记录（running/queued/paused/interrupted/failed）**永不淘汰**；
//       只有 done/cancelled 可裁剪；上限 200 与持久化一致；同 book id 按「未结束/最新」去重。
const TASK_KEEP = 200;      // 记录上限（与 RUN_STATE_LIMIT 保持一致）
let taskSeq = 0;
const UNFINISHED_STATUS = new Set(['running', 'queued', 'paused', 'interrupted', 'failed']);
const FINISHED_STATUS = new Set(['done', 'cancelled']);
let seqFloor = 0;           // 恢复持久化后保证新 id 不与旧记录冲突

/** 该记录是否仍「没结束」（可续传/待处理）——这类记录永不淘汰 */
export function isUnfinishedRec(rec) {
  return !!rec && UNFINISHED_STATUS.has(rec.status);
}

function recRank(rec) {
  if (!rec) return 0;
  if (isUnfinishedRec(rec)) return (rec.status === 'running' ? 4 : 3);
  return 1;
}

/** 清掉一条被淘汰/删除记录留下的失配引用（批量 item.rec、恢复队列、插入队列、当前记录） */
function detachRecRefs(rec) {
  if (!rec) return;
  try {
    const i = RESUME_QUEUE.indexOf(rec);
    if (i >= 0) RESUME_QUEUE.splice(i, 1);
  } catch (_) { /* 忽略 */ }
  try {
    const j = INSERT_QUEUE.indexOf(rec);
    if (j >= 0) INSERT_QUEUE.splice(j, 1);
  } catch (_) { /* 忽略 */ }
  try {
    const batch = RUN.batch;
    if (batch && Array.isArray(batch.items)) {
      for (const it of batch.items) {
        if (it.rec === rec) it.rec = null;
      }
      if (Array.isArray(batch.priority)) batch.priority = batch.priority.filter((it) => batch.items.includes(it));
      if (batch.preempted && batch.preempted.rec === rec) {
        batch.preempted = null;
        batch.preemptPriorityItem = null;
      }
    }
  } catch (_) { /* 忽略 */ }
  if (RUN.currentRec === rec) { RUN.currentRec = null; RUN.current = null; }
}

/**
 * R1：状态感知裁剪。未结束记录永不淘汰；只裁 done/cancelled；同 book id 只留最该留的一条。
 * 返回被淘汰的记录数组（引用已就地清理）。
 */
export function pruneRunTasks() {
  const dropSet = new Set();
  if (!RUN.tasks.length) return [];
  // ① 同 book 去重：只淘汰「已完成/已取消」的重复记录（未结束的一律保留）
  const bestByBook = new Map();
  for (const rec of RUN.tasks) {
    const bid = bookIdOfRec(rec);
    if (!bid) continue;
    const cur = bestByBook.get(bid);
    if (!cur) { bestByBook.set(bid, rec); continue; }
    const keep = recRank(rec) >= recRank(cur) ? rec : cur;
    const lose = keep === rec ? cur : rec;
    bestByBook.set(bid, keep);
    if (FINISHED_STATUS.has(lose.status)) dropSet.add(lose);
  }
  // ② 只裁 done/cancelled：先给未结束记录留足位置，其余按数组顺序（新→旧）保留
  let unfinished = 0;
  for (const r of RUN.tasks) if (!dropSet.has(r) && isUnfinishedRec(r)) unfinished++;
  let budget = Math.max(0, TASK_KEEP - unfinished);
  for (const r of RUN.tasks) {
    if (dropSet.has(r) || isUnfinishedRec(r)) continue;
    if (budget > 0) budget--;
    else dropSet.add(r);
  }
  if (!dropSet.size) return [];
  const dropped = [];
  const kept = [];
  for (const r of RUN.tasks) (dropSet.has(r) ? dropped : kept).push(r);
  RUN.tasks.length = 0;
  for (const r of kept) RUN.tasks.push(r);
  for (const rec of dropped) detachRecRefs(rec);
  return dropped;
}

/** 供下载中心读取（避免循环 import） */
export function listRunTasks() { return RUN.tasks; }

/**
 * T3：记录进入终态（done / failed / interrupted / cancelled / skipped）时
 * 写一条下载历史快照（localStorage 'kanseki_dl_history_v1'）。
 * 同 recId 更新不重复；任何存储异常都吞掉 —— 历史记录绝不能影响下载主流程。
 */
function noteTerminal(rec) {
  try {
    if (rec && isTerminalStatus(rec.status)) recordTerminalSnapshot(rec);
  } catch (_) { /* 历史记录失败不影响下载 */ }
}

function taskProgress(task) {
  const vols = (task && task.volumes) || [];
  return {
    total: vols.length,
    done: vols.filter((v) => v.status === 'done').length,
    pages: vols.reduce((s, v) => s + (Number(v.pageCount) || 0), 0),
  };
}

/** 登记一条下载记录（返回记录对象，后续用 updTask 更新） */
function regTask(kind, task) {
  const p = taskProgress(task);
  const rec = {
    id: ++taskSeq,
    kind,                                  // 'single' | 'batch'
    title: (task && task.book && task.book.title) || '（未命名）',
    status: 'running',
    startedAt: Date.now(),
    endedAt: 0,
    total: p.total,
    done: p.done,
    pages: p.pages,
    error: '',
    dir: '',
    task,
  };
  try { rec.dir = task ? taskDir(task) : ''; } catch (_) { rec.dir = ''; }
  if (task && task.book && task.book.id != null) rec._bookId = String(task.book.id);
  RUN.tasks.unshift(rec);
  try { pruneRunTasks(); } catch (_) { /* 裁剪失败不影响登记 */ }   // R1：状态感知裁剪（不再直接截断）
  try { scheduleRunStateSave(); } catch (_) { /* 忽略 */ }
  return rec;
}

function updTask(rec, patch) {
  if (!rec) return;
  if (patch) Object.assign(rec, patch);
  const p = taskProgress(rec.task);
  rec.total = p.total; rec.done = p.done; rec.pages = p.pages;
  if (!rec.dir && rec.task) { try { rec.dir = taskDir(rec.task); } catch (_) { /* 忽略 */ } }
  if (rec.status !== 'running') rec.endedAt = rec.endedAt || Date.now();
  noteTerminal(rec);   // T3：终态写下载历史（非终态时内部直接返回）
  try { scheduleRunStateSave(); } catch (_) { /* 忽略 */ }
}

/** 进度刷新：只在执行引擎自己 emit('progress') 时同步记录，避免额外轮询 */
function touchRunningTask() {
  const cur = RUN.currentRec && RUN.currentRec.status === 'running' ? RUN.currentRec : null;
  const rec = cur || RUN.tasks.find((t) => t.status === 'running');
  if (rec) updTask(rec);
}

export function onEngine(cb) {
  RUN.listeners.add(cb);
  return () => RUN.listeners.delete(cb);
}

/** 安全派发：任何订阅者（UI）抛异常 / 异步 reject 都不得影响引擎状态机 */
function emit(kind, payload) {
  RUN.lastTick = Date.now();               // R2：任何引擎事件都算「有进展」，看门狗据此判活
  for (const cb of [...RUN.listeners]) {
    try { cb(kind, payload); } catch (_) { /* 单个订阅者出错不影响引擎 */ }
  }
  try { scheduleRunStateSave(); } catch (_) { /* 持久化失败不影响引擎 */ }
}

// ---------------------------------------------------------------- V2.3 书目读取中（reading）状态
// 用户第 2 条：批量面板读取书目/解析册目录期间，暂停 / 继续 / 取消一律不可用。
// 这里由引擎统一持有 reading 标记：面板开始读取时置 true、结束（成功或失败）时 finally 置 false；
// 所有暂停/继续/取消入口二次判断 reading → 直接 return（按钮 disabled 之外，程序化/键盘也绕不过）。
export const READING_TIP = '正在读取书目信息，暂停 / 继续 / 取消暂不可用，请稍候…';

export function isReading() { return !!RUN.reading; }

export function setReading(on) {
  const next = !!on;
  if (RUN.reading === next) return next;
  RUN.reading = next;
  emit('reading', { reading: next });
  return next;
}

/** 暂停/继续/取消类操作统一入口：读取中直接拒绝（并给提示） */
function blockedByReading() {
  if (!RUN.reading) return false;
  toast(READING_TIP, 'warn');
  return true;
}

// ---------------------------------------------------------------- V2.4 断网识别 / 全部暂停 / 全部取消 / 提示音
export const NET_TIP = '网络已断开，无法继续下载；恢复网络后点「继续下载」可接着下';
export const NET_BADGE = '网络中断';

const NET_RE = /网络|断网|超时|timeout|timed out|ERR_|ECONN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|network|连接|TLS|证书|fetch failed|无法连接|HTTP\s*5\d\d/i;

/** 错误消息是否属于「网络中断」类（请求失败/超时/DNS/连接被拒等） */
export function isNetworkError(err) {
  const msg = typeof err === 'string' ? err : ((err && (err.message || err.error)) || '');
  return NET_RE.test(String(msg));
}

// ---------------------------------------------------------------- V2.7 按 book id 去重 / 取消（task-30 C）
// 用户 bug：点「开始下载」后同一本书出现两条（rec 行 + 批量 item 行），取消一条另一条取消不了。
// 解决：所有启动/取消/暂停/持久化都按 **book id** 归并；同一本书只允许一条有效记录。
export function bookIdOfRec(rec) {
  if (!rec) return '';
  if (rec.task && rec.task.book && rec.task.book.id != null) return String(rec.task.book.id);
  return rec._bookId != null ? String(rec._bookId) : '';
}

/** 找同书的所有记录（可能含历史重复记录） */
export function findRecsForBook(bookId) {
  const id = String(bookId == null ? '' : bookId);
  if (!id) return [];
  return RUN.tasks.filter((r) => bookIdOfRec(r) === id);
}

/** 找同书的一条记录（优先运行中/最新） */
export function findRecForBook(bookId) {
  const list = findRecsForBook(bookId);
  if (!list.length) return null;
  return list.find((r) => r.status === 'running') || list[0];
}

/** 取消一本书：停掉实际任务 + 清掉该书所有关联记录/队列条目（不留幽灵行），返回清除条数 */
export function cancelBookRecords(rec) {
  if (!rec) return 0;
  const bookId = bookIdOfRec(rec);
  const taskRef = rec.task || null;
  const hit = new Set();
  for (const r of [...RUN.tasks]) {
    const same = r === rec || (bookId && bookIdOfRec(r) === bookId) || (taskRef && r.task === taskRef);
    if (!same) continue;
    try { cancelRecord(r); } catch (_) { /* 忽略 */ }
    hit.add(r);
    try { forgetRunTask(r); } catch (_) { /* 忽略 */ }
  }
  if (RUN.batch && Array.isArray(RUN.batch.items)) {
    RUN.batch.items = RUN.batch.items.filter((it) => {
      const same = (it.rec && hit.has(it.rec))
        || (bookId && it.id != null && String(it.id) === bookId)
        || (bookId && it.rec && bookIdOfRec(it.rec) === bookId)
        || (taskRef && it.rec && it.rec.task === taskRef);
      if (same) {
        try { if (it.rec) cancelRecord(it.rec); } catch (_) { /* 忽略 */ }
        return false;
      }
      return true;
    });
    if (Array.isArray(RUN.batch.priority)) RUN.batch.priority = RUN.batch.priority.filter((it) => (RUN.batch.items || []).includes(it));
    if (RUN.batch.preemptPriorityItem && !RUN.batch.items.includes(RUN.batch.preemptPriorityItem)) RUN.batch.preemptPriorityItem = null;
    if (RUN.batch.preempted && RUN.batch.preempted.item && !RUN.batch.items.includes(RUN.batch.preempted.item)) RUN.batch.preempted = null;
  }
  emit('progress', { cancelBook: hit.size });
  return hit.size;
}

/** A1 全部暂停（task-30：按 book 维度）：除当前正在下载的那本书外，其余书全部暂停 */
export function pauseAllExceptCurrent() {
  if (blockedByReading()) return 0;
  const cur = RUN.currentRec;
  const curBookId = bookIdOfRec(cur) || (RUN.current && RUN.current.book ? String(RUN.current.book.id) : '');
  let n = 0;
  const seen = new Set();
  for (const rec of RUN.tasks) {
    if (rec === cur) continue;
    const bid = bookIdOfRec(rec);
    if (bid && curBookId && bid === curBookId) continue;
    if (seen.has(bid || rec.id)) continue;
    if (rec.status === 'running' || rec.status === 'queued' || rec.status === 'paused' || rec.status === 'interrupted') {
      if (pauseRecord(rec)) {
        if (rec.status === 'queued') rec.status = 'paused';   // 排队中的也显示「已暂停」
        n++;
      }
    }
    seen.add(bid || rec.id);
  }
  if (RUN.batch && Array.isArray(RUN.batch.items)) {
    for (const it of RUN.batch.items) {
      if (it.rec === cur) continue;
      if (curBookId && it.id != null && String(it.id) === curBookId) continue;
      if (['pending', 'ready', 'resolving'].includes(it.status)) { it.status = 'paused'; n++; }
    }
  }
  emit('progress', { pauseAll: n });
  return n;
}

/** A1 全部取消（task-30：按 book 维度）：除当前正在下载的那本书外，其余全部清出队列/列表并停止 */
export function cancelAllExceptCurrent() {
  if (blockedByReading()) return 0;
  const cur = RUN.currentRec;
  const curBookId = bookIdOfRec(cur) || (RUN.current && RUN.current.book ? String(RUN.current.book.id) : '');
  let n = 0;
  const doneBooks = new Set();
  for (const rec of [...RUN.tasks]) {
    if (rec === cur) continue;
    const bid = bookIdOfRec(rec);
    if (curBookId && bid === curBookId) continue;
    if (bid && doneBooks.has(bid)) continue;
    n += cancelBookRecords(rec);
    if (bid) doneBooks.add(bid);
  }
  // 没有对应记录的「未开始」队列条目也按 book 维度清掉
  if (RUN.batch && Array.isArray(RUN.batch.items)) {
    RUN.batch.items = RUN.batch.items.filter((it) => {
      if (it.rec === cur) return true;
      if (curBookId && it.id != null && String(it.id) === curBookId) return true;
      n++;
      return false;
    });
    if (Array.isArray(RUN.batch.priority)) RUN.batch.priority = RUN.batch.priority.filter((it) => RUN.batch.items.includes(it));
    RUN.batch.preempted = null;
    RUN.batch.preemptPriorityItem = null;
  }
  emit('progress', { cancelAll: n });
  return n;
}

/** B3 读取完成提示音：Web Audio 生成「叮」两声（不依赖音频文件；无 AudioContext 时静默） */
export function playChime(times) {
  const cnt = Math.max(1, Math.min(3, Number(times) || 2));
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return false;
    const ctx = new Ctx();
    const t0 = ctx.currentTime + 0.02;
    for (let i = 0; i < cnt; i++) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(i === 0 ? 880 : 1174.7, t0 + i * 0.16);
      gain.gain.setValueAtTime(0.0001, t0 + i * 0.16);
      gain.gain.exponentialRampToValueAtTime(0.18, t0 + i * 0.16 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + i * 0.16 + 0.22);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(t0 + i * 0.16);
      osc.stop(t0 + i * 0.16 + 0.24);
    }
    setTimeout(() => { try { ctx.close(); } catch (_) { /* 忽略 */ } }, 900);
    return true;
  } catch (_) {
    return false;
  }
}

/** 读取会话（B1-B6）：由批量模块写入、下载中心读取；持久化由批量模块负责 */
export function setReadingSession(session) {
  RUN.readingSession = session || null;
  emit('reading', { reading: !!RUN.reading, session: RUN.readingSession });
  return RUN.readingSession;
}

// ---------------------------------------------------------------- V2.6 下载记录持久化（task-29 B）
// 用户报「软件大退后再启动，下载记录全没了」：把下载记录/队列/状态/进度落盘到 localStorage
// （桌面版 WebView 的 localStorage 会随用户数据保存；任务对象本身也仍写 `_任务.json` 到书目录）。
// 约定：
//   · 节流保存（状态变化 500ms 合并一次），页面隐藏/退出时强制 flush；
//   · 记录上限 200 条（按 rec.id 去重，保留最新），队列条目上限 300；
//   · 恢复时 running/queued 改为「已中断（上次未完成）」/「已暂停」；
//   · 已下载册状态保留在 task.volumes 中，继续下载只补未完成册（executeTask 会跳过 done）。
export const RUN_STATE_KEY = 'kanseki.najdl.runstate.v1';
const RUN_STATE_LIMIT = 200;
const RUN_STATE_ITEMS_LIMIT = 300;
let rsTimer = null;
let rsLastJson = '';

function stripRecForSave(rec) {
  if (!rec) return null;
  let task = null;
  if (rec.task) {
    task = {
      version: rec.task.version,
      book: rec.task.book,
      options: rec.task.options,
      folderName: rec.task.folderName,
      zipName: rec.task.zipName,
      createdAt: rec.task.createdAt,
      volumes: (rec.task.volumes || []).map((v) => ({
        no: v.no, id: v.id, title: v.title, url: v.url, fileName: v.fileName,
        hierarchy: v.hierarchy, status: v.status, error: v.error || '',
        attempts: v.attempts || 0, pages: v.pages || 0, pageCount: v.pageCount || 0,
        files: v.files || [], channel: v.channel || '', note: v.note || '',
      })),
      audit: rec.task.audit || null,
      zip: rec.task.zip || null,
    };
  }
  return {
    id: rec.id, kind: rec.kind, title: rec.title, status: rec.status,
    startedAt: rec.startedAt || 0, endedAt: rec.endedAt || 0,
    total: rec.total || 0, done: rec.done || 0, pages: rec.pages || 0,
    error: rec.error || '', networkError: rec.networkError || '',
    dir: rec.dir || '', _inserted: !!rec._inserted,
    _bookId: rec._bookId != null ? String(rec._bookId) : '',
    task,
  };
}

function stripItemForSave(it) {
  return {
    no: it.no, input: it.input, mode: it.mode, id: it.id, title: it.title || '',
    levels: it.levels || 0, volumes: it.volumes || 0, status: it.status,
    error: it.error || '', networkError: it.networkError || '',
    checked: it.checked !== false, priority: !!it.priority,
    sessionId: it.sessionId || '', sessionNo: it.sessionNo || 0,
    recId: (it.rec && it.rec.id != null) ? it.rec.id : null,
  };
}

/** 生成待落盘记录：未结束记录优先（保证重启能续传），再按新→旧补已结束记录 */
function buildStateTasks(finishedLimit) {
  const out = [];
  const seen = new Set();
  const seenBooks = new Set();
  const push = (rec) => {
    if (!rec || rec.id == null) return;
    const key = String(rec.id);
    if (seen.has(key)) return;
    const bid = bookIdOfRec(rec);
    if (bid && seenBooks.has(bid)) return;      // task-30 C：持久化按 book 去重，重启不双行
    seen.add(key);
    if (bid) seenBooks.add(bid);
    out.push(stripRecForSave(rec));
  };
  for (const rec of RUN.tasks) if (isUnfinishedRec(rec)) push(rec);
  let n = 0;
  for (const rec of RUN.tasks) {
    if (isUnfinishedRec(rec)) continue;
    if (n >= finishedLimit) break;
    push(rec);
    n++;
  }
  return out;
}

/** 把当前下载记录/队列写入 localStorage（节流入口；返回是否真正写盘）
 *  C2：写盘失败（配额/序列化）时降级只存未结束记录 + 最近 40 条已结束记录，
 *      **绝不因为写失败而改动内存状态**；返回 false 时内存照常工作。 */
export function flushRunState() {
  rsTimer = null;
  try {
    if (typeof localStorage === 'undefined') return false;
    try { pruneRunTasks(); } catch (_) { /* 裁剪失败不影响写盘 */ }
    const batch = RUN.batch ? {
      outDir: RUN.batch.outDir || '',
      options: RUN.batch.options || null,
      createdAt: RUN.batch.createdAt || '',
      items: (RUN.batch.items || []).slice(0, RUN_STATE_ITEMS_LIMIT).map(stripItemForSave),
    } : null;
    const unfinished = RUN.tasks.filter(isUnfinishedRec).length;
    const finishedLimit = Math.max(0, RUN_STATE_LIMIT - unfinished);
    const data = { v: 1, savedAt: Date.now(), tasks: buildStateTasks(finishedLimit), batch };
    const json = JSON.stringify(data);
    if (json === rsLastJson) return true;
    try {
      localStorage.setItem(RUN_STATE_KEY, json);
    } catch (e) {
      RUN.stateWriteError = String((e && e.message) || e);
      RUN.stateDegraded = true;
      const slim = { v: 1, savedAt: Date.now(), degraded: true, tasks: buildStateTasks(40), batch };
      const json2 = JSON.stringify(slim);
      try { localStorage.setItem(RUN_STATE_KEY, json2); } catch (_) { return false; }
      rsLastJson = json2;
      return true;
    }
    RUN.stateWriteError = '';
    RUN.stateDegraded = false;
    rsLastJson = json;
    return true;
  } catch (_) {
    return false;
  }
}

export function scheduleRunStateSave() {
  if (rsTimer) return;
  rsTimer = setTimeout(flushRunState, 500);
}

/** 恢复下载记录/队列；返回是否恢复成功（幂等：已有记录时不覆盖） */
export function restoreRunState(force) {
  try {
    if (typeof localStorage === 'undefined') return false;
    if (!force && RUN.tasks.length) return false;
    const raw = localStorage.getItem(RUN_STATE_KEY);
    if (!raw) return false;
    const d = JSON.parse(raw);
    if (!d || !Array.isArray(d.tasks)) return false;
    const prev = RUN.tasks.slice();
    RUN.tasks.length = 0;
    let maxId = 0;
    const seenBooks = new Set();
    for (const r of d.tasks) {
      if (!r) continue;
      const rec = { ...r };
      rec.task = r.task || null;
      if (rec.id == null) rec.id = ++maxId;
      maxId = Math.max(maxId, Number(rec.id) || 0);
      const bid = bookIdOfRec(rec);
      if (bid && seenBooks.has(bid)) continue;   // task-30 C：重启恢复按 book 去重
      if (bid) seenBooks.add(bid);
      if (rec.status === 'running') { rec.status = 'interrupted'; rec._interrupted = true; rec.endedAt = rec.endedAt || Date.now(); }
      else if (rec.status === 'queued') rec.status = 'paused';
      if (rec.task && rec.task.options && !rec.dir) {
        try { rec.dir = taskDir(rec.task); } catch (_) { /* 单条坏数据不拖垮整次恢复 */ }
      }
      RUN.tasks.push(rec);
    }
    // R1：恢复后按状态裁剪（坏数据/超限的旧记录不会把列表撑坏）
    try { pruneRunTasks(); } catch (_) { /* 忽略 */ }
    try { taskSeq = Math.max(taskSeq, maxId); } catch (_) { /* 忽略 */ }
    // 恢复批量队列，并把条目与记录重新挂上
    if (d.batch && Array.isArray(d.batch.items)) {
      const byId = new Map(RUN.tasks.map((r) => [r.id, r]));
      const items = d.batch.items.map((it) => {
        const item = { ...it };
        item.priority = !!it.priority;
        if (item.status === 'downloading' || item.status === 'interrupted') item.status = 'interrupted';
        item.rec = (it.recId != null && byId.get(it.recId))
          || RUN.tasks.find((r) => bookIdOfRec(r) && it.id != null && bookIdOfRec(r) === String(it.id))
          || null;
        return item;
      });
      RUN.batch = {
        version: 1, createdAt: d.batch.createdAt || '', outDir: d.batch.outDir || '',
        options: d.batch.options || null, items, priority: [], cursor: -1,
      };
    } else {
      RUN.batch = null;
    }
    RUN.running = false;
    RUN.paused = false;
    RUN.cancelled = false;
    RUN.current = null;
    RUN.currentRec = null;
    RUN.lastTick = Date.now();
    rsLastJson = raw;
    // T3：恢复出来的旧终态记录补录进下载历史（幂等：已在历史里的不重复写）
    try { migrateRunTasks(RUN.tasks); } catch (_) { /* 迁移失败不影响恢复 */ }
    if (!prev.length || force) emit('progress', { restored: true });
    return true;
  } catch (_) {
    return false;
  }
}

/** 清空持久化（仅测试/彻底清空列表时使用） */
export function clearRunState() {
  try { localStorage.removeItem(RUN_STATE_KEY); rsLastJson = ''; } catch (_) { /* 忽略 */ }
}

// 页面隐藏或大退前强制写盘（比 500ms 节流更可靠；大退时浏览器/WebView 仍会派发 pagehide）
if (typeof window !== 'undefined') {
  try {
    window.addEventListener('pagehide', () => { try { flushRunState(); } catch (_) { } });
    window.addEventListener('beforeunload', () => { try { flushRunState(); } catch (_) { } });
  } catch (_) { /* 忽略 */ }
}

export function taskDir(task) {
  return `${String(task.options.outDir).replace(/[\\/]+$/, '')}/${task.folderName}`;
}

export async function saveTask(task) {
  const dir = taskDir(task);
  await invoke('naj_dl_mkdir', { path: dir });
  await invoke('naj_dl_write_text', { path: `${dir}/_任务.json`, text: JSON.stringify(task, null, 2) });
}

/** 暂停时在这里等；取消时立刻返回 false */
async function waitWhilePaused() {
  while (RUN.paused && !RUN.cancelled) {
    await sleep(250);
  }
  return !RUN.cancelled;
}

export function pauseRun() {
  if (blockedByReading()) return false;
  RUN.paused = true;
  emit('pause');
  toast('已暂停：当前这一册下完后停下，进度已保存', 'warn');
}

export function resumeRun() {
  if (blockedByReading()) return false;
  RUN.paused = false;
  emit('resume');
  toast('已继续下载', 'ok');
}

export function cancelRun() {
  if (blockedByReading()) return false;
  RUN.cancelled = true;
  RUN.paused = false;
  RUN.decided = 'cancel';
  emit('cancel');
  toast('已取消剩余下载（已完成的册保留，可随时续传）', 'warn');
}

/** 供批量失败决策使用 */
export function decide(what) {
  RUN.decided = what;
  emit('decide', what);
}

// ---------------------------------------------------------------- V2.0 按任务（按这本书）暂停 / 恢复
// 用户第 13 条：下载中心里每一本可单独暂停/继续；暂停一本时其它书继续下载。
// 做法：内存里给任务对象打 `_paused` 标记（不写入 _任务.json，重启视为继续）：
//   · executeTask 在每册开始前检查 → 提前返回 { paused:true }，不进入 finalize（不审计、不打包）；
//   · runBook（批量中的一本）/ startRun（单本）/ runRecord（下载中心恢复）负责把记录标成 paused；
//   · 恢复时若引擎正忙 → 进入 RESUME_QUEUE（记录显示「队列中」），引擎空闲后 pumpResumeQueue 启动，
//     批量队列结束后也能接着跑（下载中心视图轮询调用 pump）。
// 这样批量队列只需在收到 paused 结果后跳过这一本继续下一本，零缺册审计与打包流程保持不变。
const RESUME_QUEUE = [];

// ---------------------------------------------------------------- R2（task-32）引擎状态机收尾 + 看门狗
// 用户 bug：「幽灵正在下载」——界面上一直显示某本在下载，实际早就没在跑，之后每本书点
// 「开始下载」都提示「其他书正在下载」却什么都下不了。
// 根因（两处）：
//   ① 启动/收尾没有 try/finally：`RUN.running = true` 之后一旦在 `await executeTask` 之前
//      （emit 监听、taskDir、regTask、executeTask 开头 mkdir/saveTask 等）抛异常，
//      `RUN.running / RUN.current / RUN.currentRec` 永远停在「运行中」，记录也停在 running；
//   ② 没有看门狗：即使记录已经「结束/丢失」，引擎仍自称在跑，只能大退重启。
// 修法：所有执行路径统一 beginRun/endRun（finally 按记录标识复位）+ 周期看门狗自愈。
export const WATCHDOG_CHECK_MS = 3000;
const WATCHDOG_IDLE_MS = 8 * 60 * 1000;    // 8 分钟无任何进度 → 判定中断
const WATCHDOG_GRACE_MS = 20 * 1000;       // running 但 currentRec 为空/已结束的宽限

function errMsg(e) {
  return String((e && e.message) || e || '未知错误');
}

export function heartbeat() { RUN.lastTick = Date.now(); }

function safeTaskDir(task, fallback) {
  try { return taskDir(task); } catch (_) { return fallback || ''; }
}

/**
 * 启动登记（不负责复位；必须在 try/finally 里配套 endRun）。
 * @param rec 下载记录
 * @param opts.ownsRunning 是否由本次执行持有 RUN.running（单本/恢复=true；批量/插入单本=false）
 * @param opts.resetFlags 是否清 RUN.paused/cancelled（单本=true，批量=false 以免打断批处理停止）
 */
function beginRun(rec, opts = {}) {
  const task = rec.task;
  if (opts.ownsRunning) {
    RUN.running = true;
    RUN.mode = rec.kind === 'batch' ? 'batch' : 'single';
  }
  if (opts.resetFlags !== false) { RUN.paused = false; RUN.cancelled = false; }
  const dir = safeTaskDir(task, rec.dir);
  RUN.current = { book: task.book, task, dir, startedAt: Date.now() };
  RUN.currentRec = rec;
  RUN.lastTick = Date.now();
  task._paused = false;
  task._cancelled = false;
  rec.status = 'running';
  rec.error = '';
  rec.networkError = '';
  rec._networkError = '';
  rec.endedAt = 0;
  if (!rec.startedAt) rec.startedAt = Date.now();
  if (!rec.dir) rec.dir = dir;
  if (!rec._bookId && task.book && task.book.id != null) rec._bookId = String(task.book.id);
}

/** 收尾复位：按 rec 标识判断，绝不清别的任务；ownsRunning 时无条件复位 RUN.running */
function endRun(rec, opts = {}) {
  const task = rec && rec.task;
  if (RUN.currentRec === rec || (task && RUN.current && RUN.current.task === task)) {
    RUN.currentRec = null;
    RUN.current = null;
  }
  if (opts.ownsRunning) {
    RUN.running = false;
    RUN.paused = false;
    RUN.cancelled = false;
  }
  RUN.lastTick = Date.now();
}

/** 统一的执行结果 → 记录状态映射（单本/批量/恢复/插入单本共用，避免各路径状态打架） */
function applyExecResult(rec, task, res) {
  const paused = !!(res && res.paused);
  const taskCancelled = !!(res && res.taskCancelled);
  const networkError = !!(res && res.networkError);
  if (taskCancelled) {
    rec.status = 'cancelled';
    rec.error = '';
    rec.endedAt = Date.now();
    noteTerminal(rec);   // T3：已取消也留档
    return { ok: false, paused: false, taskCancelled: true, networkError: false, error: '' };
  }
  if (paused) {
    rec.status = 'paused';
    rec.error = '';
    rec.endedAt = 0;
    return { ok: false, paused: true, taskCancelled: false, networkError: false, error: '' };
  }
  const ok = !!(res && res.ok);
  let error = '';
  if (!ok) {
    if (networkError) error = (res && res.error) || NET_TIP;
    else {
      const problems = (((res && res.audit) || {}).problems) || [];
      error = problems.slice(0, 3).join('；') || (res && res.error) || '下载未完成';
    }
  }
  rec.status = ok ? 'done' : 'failed';
  rec.error = error;
  rec.warning = '';
  if (ok) {
    try {
      const skip = (((res && res.audit) || {}).skipped) || [];
      if (skip.length) rec.warning = `第 ${skip.join('、')} 册未开放下载，已跳过（其它册已下载）`;
    } catch (_) { /* 忽略 */ }
  }
  rec.endedAt = Date.now();
  noteTerminal(rec);   // T3：done / failed（含打包、门禁失败）都留档
  rec.networkError = networkError ? error : '';
  rec._networkError = networkError ? error : '';
  if (networkError) {
    const title = (task && task.book && (task.book.title || task.book.id)) || '这一本';
    toast(`${NET_BADGE}：${title}（${NET_TIP}）`, 'err');
  }
  return { ok, paused: false, taskCancelled: false, networkError, error };
}

function safeLastResult(p) {
  try { RUN.lastResult = p; } catch (_) { /* 忽略 */ }
}

/**
 * R2 看门狗：可被测试直接调用（传入 now 便于控制时间）。
 * 触发条件：
 *   ① RUN.running 但 RUN.currentRec 为空 / 已结束（超过宽限）→ 幽灵 running；
 *   ② RUN.running 且有当前记录，但超过 idle 阈值没有任何进度更新 → 判定中断；
 * 触发后强制复位 RUN.running/current/currentRec，把记录写成「已中断（上次未完成）」。
 */
export function checkRunWatchdog(now) {
  const t = Number(now) || Date.now();
  if (!RUN.running) return false;
  if (RUN.reading || RUN.paused) { RUN.lastTick = t; return false; }   // 读取/全局暂停期间不算卡死
  const rec = RUN.currentRec;
  const grace = Math.max(0, Number(RUN.watchdogGraceMs) || WATCHDOG_GRACE_MS);
  if (!rec || !rec.task || rec.status !== 'running') {
    if (!RUN._noCurrentSince) RUN._noCurrentSince = t;
    if (t - RUN._noCurrentSince < grace) return false;
    forceResetRun(rec && rec.status !== 'running'
      ? '下载状态异常（当前记录已结束但仍显示正在下载），已自动复位'
      : '下载状态异常（无当前记录却显示正在下载），已自动复位');
    return true;
  }
  RUN._noCurrentSince = 0;
  const idle = Math.max(1000, Number(RUN.watchdogIdleMs) || WATCHDOG_IDLE_MS);
  const last = Math.max(Number(RUN.lastTick) || 0, Number(rec.startedAt) || 0);
  if (t - last > idle) {
    forceResetRun(`超过 ${Math.round(idle / 1000)} 秒没有进度更新，已判定中断（可点「继续下载」续传）`);
    return true;
  }
  return false;
}

/** 强制复位运行态（看门狗/启动异常共用）：把当前记录标成已中断，让后续书能重新开始 */
export function forceResetRun(reason) {
  const rec = RUN.currentRec;
  RUN.running = false;
  RUN.paused = false;
  RUN.current = null;
  RUN.currentRec = null;
  RUN._noCurrentSince = 0;
  RUN.lastTick = Date.now();
  if (rec) {
    if (rec.task) { try { rec.task._paused = true; } catch (_) { /* 忽略 */ } }
    if (rec.status === 'running') {
      rec.status = 'interrupted';
      rec._interrupted = true;
      rec.endedAt = Date.now();
      rec.error = reason || '已中断';
      noteTerminal(rec);   // T3：看门狗判定的中断也留档
    }
  }
  try { toast(reason || '下载已中断', 'warn'); } catch (_) { /* 忽略 */ }
  emit('progress', { watchdog: true, rec, reason: reason || '' });
  setTimeout(() => { try { pumpResumeQueue(); } catch (_) { /* 忽略 */ } }, 0);
  return true;
}

// 看门狗周期（浏览器/WebView 常驻；3 秒一次、成本极低；Node 单测环境不启动）
if (typeof window !== 'undefined' && typeof setInterval === 'function') {
  try {
    setInterval(() => { try { checkRunWatchdog(); } catch (_) { /* 忽略 */ } }, WATCHDOG_CHECK_MS);
  } catch (_) { /* 忽略 */ }
}

export function isTaskPaused(task) { return !!(task && task._paused); }

export function pauseTask(task) {
  if (!task) return false;
  task._paused = true;
  emit('pauseTask', { task });
  return true;
}
export function resumeTask(task) {
  if (!task) return false;
  task._paused = false;
  emit('resumeTask', { task });
  return true;
}

/** 下载中心：暂停某一条记录（正在下载的那本会在当前这一册下完后停下） */
export function pauseRecord(rec) {
  if (blockedByReading()) return false;
  if (!rec || !rec.task) return false;
  pauseTask(rec.task);
  if (rec.status === 'running') {
    rec.status = 'paused';
    emit('progress', { task: rec.task, rec });
  }
  return true;
}

/** 下载中心：恢复一条暂停（或失败/cancelled）的记录；引擎忙则排队，返回 'queued' */
export function resumeRecord(rec) {
  if (blockedByReading()) return 'blocked';
  if (!rec) return 'noop';
  if (!rec.task) {
    // R2：记录缺少任务对象（旧版持久化/被截断过的数据）→ 明确标失败，不能永远卡在「开始下载」
    if (rec.status !== 'running') {
      rec.status = 'failed';
      rec.error = '任务信息缺失（可按「删除」移除这条记录，重新下载）';
      rec.endedAt = Date.now();
      noteTerminal(rec);
      emit('progress', { rec });
    }
    toast('这条记录缺少任务信息，无法继续；可删除后重新下载', 'warn');
    return 'noop';
  }
  rec.task._paused = false;
  rec.task._cancelled = false;   // 取消过的记录点「重试/继续」要清掉取消标记
  // 正在跑的就是这一条：清掉暂停标记即可继续（当前这一册还没停）
  if (RUN.running && RUN.currentRec === rec) {
    rec.status = 'running';
    rec.error = '';
    heartbeat();
    emit('progress', { task: rec.task, rec });
    return 'running';
  }
  if (RUN.running) {
    if (!RESUME_QUEUE.includes(rec)) RESUME_QUEUE.push(rec);
    rec.status = 'queued';
    rec.error = '';
    emit('progress', { task: rec.task, rec });
    return 'queued';
  }
  runRecord(rec);
  return 'started';
}

/**
 * B1（task-32）：为「开始下载」**即时**登记一条「队列中」记录，保证点击后马上有行、有操作
 * （不会出现「已提示开始、操作列还写着开始下载」）。随后 runBook 会复用同 book 的记录并把真实任务挂上。
 * @returns 已有/新建的记录对象；参数不合法时 null
 */
export function reserveQueuedRecord(book, options) {
  const bid = book && book.id != null ? String(book.id) : '';
  if (!bid || !options) return null;
  const existed = findRecForBook(bid);
  if (existed) return existed;
  const task = {
    version: 1,
    book: { id: bid, title: (book && book.title) || '', categoryPath: [], url: (book && book.url) || '' },
    options: { ...options },
    folderName: '', zipName: '', createdAt: new Date().toISOString(),
    volumes: [],
  };
  const rec = regTask('single', task);
  rec._bookId = bid;
  rec.status = 'queued';
  rec.title = (book && book.title) || bid;
  emit('progress', { rec });
  return rec;
}

/** 取消「排队中」的恢复（回到已暂停，不启动） */
export function cancelQueuedResume(rec) {
  if (blockedByReading()) return false;
  const i = RESUME_QUEUE.indexOf(rec);
  if (i >= 0) RESUME_QUEUE.splice(i, 1);
  if (rec && rec.task) rec.task._paused = true;
  if (rec && rec.status === 'queued') rec.status = 'paused';
  return i >= 0;
}

// ---------------------------------------------------------------- V2.2 每本「取消当前」
// 用户第 1 条第 3 点：把这一本从下载队列删除（未开始/下载中/已暂停都要能删），并从列表移出。
// 做法：在 task 上打 `_cancelled`；executeTask 在当前这一册结束后提前返回（不审计、不打包），
//       各执行路径（runBook / runRecord / runInsertedRecord / startRun）把记录标成 cancelled。

export function isTaskCancelled(task) { return !!(task && task._cancelled); }
export function cancelTask(task) { if (!task) return false; task._cancelled = true; return true; }

/** 下载中心：取消这一本（正在下载 → 当前册下完即停；暂停/排队 → 立即移出队列） */
export function cancelRecord(rec) {
  if (blockedByReading()) return false;
  if (!rec) return false;
  const task = rec.task;
  if (task) { task._cancelled = true; task._paused = true; }
  cancelQueuedResume(rec);      // 从「恢复队列」移除
  removeInsertedTask(rec);      // 从「插入单本队列」移除
  if (rec.status !== 'running') {
    rec.status = 'cancelled';
    rec.endedAt = Date.now();
    rec.error = '';
  } else {
    rec._cancelPending = true;  // executeTask 返回后由执行路径落成 cancelled
  }
  if (rec.status === 'cancelled') noteTerminal(rec);   // T3：取消也留档
  emit('progress', { task: rec.task, rec });
  return true;
}

/** 从下载记录里删掉一条（「取消当前」后从列表消失） */
export function forgetRunTask(rec) {
  noteTerminal(rec);   // T3：移出当前列表前先确保终态已入历史
  const i = RUN.tasks.indexOf(rec);
  if (i >= 0) RUN.tasks.splice(i, 1);
  detachRecRefs(rec);
  emit('progress', { rec });
  return i >= 0;
}

// ---------------------------------------------------------------- B1/A（task-32）删除记录 / 取消待挂起
// 取消排队条目时，runBook 可能还在解析书目、尚未把记录挂上去；按 book id 记下待取消，
// runBook 建好任务后立即消费，避免「点了取消还在下」。
const PENDING_BOOK_CANCELS = new Set();

export function markBookCancelPending(bookId) {
  const id = bookId == null ? '' : String(bookId);
  if (id) PENDING_BOOK_CANCELS.add(id);
}

export function takeBookCancelPending(bookId) {
  const id = bookId == null ? '' : String(bookId);
  if (!id || !PENDING_BOOK_CANCELS.has(id)) return false;
  PENDING_BOOK_CANCELS.delete(id);
  return true;
}

export function clearBookCancelPending(bookId) {
  if (bookId != null) PENDING_BOOK_CANCELS.delete(String(bookId));
}

/** A1：可删除的记录状态（已完成/失败/已取消/已中断）；运行/排队/暂停中不可删除 */
const DELETABLE_STATUS = new Set(['done', 'failed', 'cancelled', 'interrupted', 'skipped']);

export function canDeleteRecord(rec) {
  if (!rec || rec._cancelPending) return false;
  if (rec.status === 'running' || rec.status === 'queued' || rec.status === 'paused') return false;
  return DELETABLE_STATUS.has(rec.status);
}

/**
 * A1/A3：删除一条「已结束」记录本身（**已下载文件保留**）。
 * 同步清理该书的批量队列条目关联、恢复队列/插入队列，并立即持久化（重启不复活）。
 * @returns 是否删除
 */
export function deleteRecord(rec) {
  if (!canDeleteRecord(rec)) return false;
  noteTerminal(rec);   // T3：删除当前记录不删历史（先确保终态快照已写入）
  const i = RUN.tasks.indexOf(rec);
  if (i >= 0) RUN.tasks.splice(i, 1);
  detachRecRefs(rec);
  // A3：队列条目里对这条记录的引用一并清掉；若条目本身已结束则删除条目（不留幽灵行）
  if (RUN.batch && Array.isArray(RUN.batch.items)) {
    const drop = new Set();
    for (const it of RUN.batch.items) {
      if (it.rec !== rec) continue;
      it.rec = null;
      if (it.status === 'downloading') it.status = 'paused';
      else if (['done', 'skipped', 'failed', 'cancelled', 'interrupted'].includes(it.status)) drop.add(it);
    }
    if (drop.size) {
      RUN.batch.items = RUN.batch.items.filter((it) => !drop.has(it));
      if (Array.isArray(RUN.batch.priority)) RUN.batch.priority = RUN.batch.priority.filter((it) => RUN.batch.items.includes(it));
      if (RUN.batch.preempted && drop.has(RUN.batch.preempted.item)) { RUN.batch.preempted = null; RUN.batch.preemptPriorityItem = null; }
    }
  }
  try { flushRunState(); } catch (_) { /* 写盘失败不影响删除本身 */ }   // A3：立即落盘，重启不复活
  emit('progress', { deleted: true, rec });
  return true;
}

/** A2：批量删除「已完成」记录（带提示；返回删除条数） */
export function deleteFinishedRecords() {
  const targets = RUN.tasks.filter((r) => r && r.status === 'done' && canDeleteRecord(r));
  if (!targets.length) return 0;
  for (const rec of targets) {
    noteTerminal(rec);   // T3：清空已完成也不删历史
    const i = RUN.tasks.indexOf(rec);
    if (i >= 0) RUN.tasks.splice(i, 1);
    detachRecRefs(rec);
    if (RUN.batch && Array.isArray(RUN.batch.items)) {
      const drop = new Set();
      for (const it of RUN.batch.items) {
        if (it.rec !== rec) continue;
        it.rec = null;
        if (['done', 'skipped'].includes(it.status)) drop.add(it);
      }
      if (drop.size) {
        RUN.batch.items = RUN.batch.items.filter((it) => !drop.has(it));
        if (Array.isArray(RUN.batch.priority)) RUN.batch.priority = RUN.batch.priority.filter((it) => RUN.batch.items.includes(it));
      }
    }
  }
  try { flushRunState(); } catch (_) { /* 忽略 */ }
  emit('progress', { deletedDone: targets.length });
  return targets.length;
}

/** 把被抢占的「插入单本」放回插入队列最前面（优先那本完成后恢复执行） */
export function requeueInserted(rec) {
  if (!rec || !rec.task) return false;
  rec.task._paused = false;
  rec.task._cancelled = false;
  if (!INSERT_QUEUE.includes(rec)) INSERT_QUEUE.unshift(rec);
  rec.status = 'queued';
  emit('progress', { task: rec.task, rec });
  return true;
}

/** 引擎空闲时启动下一条排队恢复的记录（下载中心定时调用；批量结束后也会立即调一次） */
export function pumpResumeQueue() {
  if (RUN.running) return false;
  const rec = RESUME_QUEUE.shift();
  if (!rec) return false;
  runRecord(rec);
  return true;
}

export function resumeQueueLength() { return RESUME_QUEUE.length; }

/** 启动一条已暂停/失败的下载记录（沿用原 task：已完成的册不会再下）
 *  R2：启动→执行→收尾统一 try/finally —— 监听器/执行异常都不会让 RUN.running 永久卡住。 */
async function runRecord(rec) {
  const task = rec && rec.task;
  if (!task) return false;
  if (RUN.running && RUN.currentRec !== rec) {
    // 引擎已被别的任务占用：排队等待（不硬闯，避免两本书同时跑）
    rec.status = 'queued';
    rec.error = '';
    if (!RESUME_QUEUE.includes(rec)) RESUME_QUEUE.push(rec);
    emit('progress', { rec });
    return 'queued';
  }
  let res = null;
  let mapped = null;
  try {
    beginRun(rec, { ownsRunning: true, resetFlags: true });
    emit('bookStart', { book: task.book, task });
    emit('progress', { task, rec });
    try {
      res = await executeTask(task);
    } catch (e) {
      res = { ok: false, error: errMsg(e), networkError: isNetworkError(e) };
    }
    mapped = applyExecResult(rec, task, res);
    if (mapped.ok) safeLastResult({ book: task.book, task, dir: rec.dir || '', ok: true, error: '' });
  } finally {
    endRun(rec, { ownsRunning: true });          // R2：无条件复位（按 rec 标识，不会误清别的任务）
  }
  const dir = rec.dir || '';
  emit('bookEnd', {
    book: task.book, task, dir,
    ok: rec.status === 'done', paused: rec.status === 'paused',
    cancelled: rec.status === 'cancelled', error: rec.error || '', networkError: !!rec.networkError, rec,
  });
  emit('progress', { task, rec });
  // 队列里还有待恢复的就接着跑（放到下一 tick，避免递归过深）
  setTimeout(() => { try { pumpResumeQueue(); } catch (_) { /* 忽略 */ } }, 0);
  return true;
}

// ---------------------------------------------------------------- V2.1 清空记录 / 批量中插入单本
// 用户第 3 条：
//   · 下载中心支持「清空下载列表」——只清已结束的记录，正在下载/排队/暂停的不动；
//   · 批量下载进行中插入单本下载——加入同一队列（下载中心可见），当前这本跑完后执行。
const INSERT_QUEUE = [];
let drainingInserted = false;

/** 清空已结束的下载记录（running/queued/paused 保留），返回清掉条数。
 *  T3：**只清当前任务列表，不删历史记录**（历史由下载中心的「清空历史」单独管理）。 */
export function clearFinishedRunTasks() {
  const keep = new Set(['running', 'queued', 'paused']);
  const before = RUN.tasks.length;
  const kept = RUN.tasks.filter((t) => keep.has(t.status));
  RUN.tasks.length = 0;
  for (const r of kept) RUN.tasks.push(r);
  emit('progress', { cleared: before - kept.length });
  return before - kept.length;
}

/** 下载中心：把一本单本下载任务插入当前队列（批量进行中调用；默认排到队尾，状态先显示「队列中」） */
export function insertSingleTask(task) {
  if (!task) return null;
  const rec = regTask('single', task);
  rec.status = 'queued';
  rec.error = '';
  rec._inserted = true;      // 视图据此把它排在批量队列条目之后（队尾）
  INSERT_QUEUE.push(rec);
  emit('progress', { task, rec });
  return rec;
}

export function insertedQueueLength() { return INSERT_QUEUE.length; }

/** 下载中心：取消一条「插入的单本」（回到已暂停，不执行） */
export function removeInsertedTask(rec) {
  const i = INSERT_QUEUE.indexOf(rec);
  if (i >= 0) INSERT_QUEUE.splice(i, 1);
  if (rec && rec.status === 'queued') rec.status = 'paused';
  emit('progress', { rec });
  return i >= 0;
}

/** 执行一条插入的单本任务（不改 RUN.running：批量循环仍持有引擎）
 *  R2：同 runRecord，统一 try/finally（ownsRunning=false，只清当前指针不清 RUN.running）。 */
async function runInsertedRecord(rec) {
  const task = rec && rec.task;
  if (!task) return;
  try {
    beginRun(rec, { ownsRunning: false, resetFlags: false });
    emit('bookStart', { book: task.book, task });
    emit('progress', { task, rec });
    let res = null;
    try {
      res = await executeTask(task);
    } catch (e) {
      res = { ok: false, error: errMsg(e), networkError: isNetworkError(e) };
    }
    applyExecResult(rec, task, res);
  } finally {
    endRun(rec, { ownsRunning: false });
  }
  emit('bookEnd', {
    book: task.book, task, dir: rec.dir || '',
    ok: rec.status === 'done', paused: rec.status === 'paused',
    cancelled: rec.status === 'cancelled', error: rec.error || '', networkError: !!rec.networkError, rec,
  });
  emit('progress', { task, rec });
}

/** 批量队列跑完后调用：把插入的单本（默认排在队尾）依次跑完（幂等并发保护） */
export async function drainInsertedQueue() {
  if (drainingInserted) return;
  drainingInserted = true;
  try {
    while (INSERT_QUEUE.length && !RUN.cancelled) {
      const rec = INSERT_QUEUE.shift();
      if (!rec || !rec.task) continue;
      await runInsertedRecord(rec);
      // 这一本被「优先下载」抢占（暂停）→ 把剩下的插入单本留给批量循环稍后处理
      if (rec.status === 'paused') break;
    }
  } finally {
    drainingInserted = false;
  }
}

/** 引擎空闲时启动队尾插入的单本（下载中心定时调用；批量结束时由批量循环 drain） */
export async function pumpQueuedSingles() {
  if (RUN.running || !INSERT_QUEUE.length) return false;
  const rec = INSERT_QUEUE.shift();
  if (!rec || !rec.task) return false;
  RUN.running = true;
  RUN.cancelled = false;
  RUN.paused = false;
  RUN.mode = 'single';
  try {
    await runInsertedRecord(rec);
  } catch (_) {
    /* R2：启动异常也要落到记录上，不能卡 running */
    if (rec.status === 'running') { rec.status = 'failed'; rec.error = '启动异常'; rec.endedAt = Date.now(); noteTerminal(rec); }
  } finally {
    if (!RUN.currentRec) { RUN.running = false; RUN.current = null; }
    RUN.lastTick = Date.now();
  }
  emit('progress', { rec });
  setTimeout(() => { try { pumpQueuedSingles(); } catch (_) { /* 忽略 */ } }, 0);
  return true;
}

async function fetchText(url) {
  const resp = await invoke('naj_fetch', { url, timeoutSecs: 60 });
  if (!resp || resp.status >= 400) throw new Error(`原站返回 HTTP ${resp ? resp.status : '?'}`);
  return String(resp.body || '');
}

/**
 * 只有 ID 时补书名。三层兜底（实测该站 .json 端点会偶发改回 HTML，必须重试）：
 *   ① /item|file|fonds/<ID>.json 的 JSON-LD（每层重试 2 次）
 *   ② 查看器页 /img/<ID> 的 <title>「ビューア | 書名」
 * 批量下载里用户常只贴一串 ID 或索书号，没有书名就无法「核对书目」。
 */
async function fetchRecordTitle(id) {
  for (const level of ['item', 'file', 'fonds']) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const resp = await invoke('naj_fetch', { url: `${NAJ_ORIGIN}/${level}/${id}.json`, timeoutSecs: 45 });
        if (resp && resp.status < 400) {
          const body = String(resp.body || '');
          if (body.trimStart().startsWith('{')) {
            const rec = parseRecordJson(body);
            if (rec && rec.title) return rec.title;
          }
        }
      } catch (_) { /* 换一次或换下一层 */ }
      await sleep(300);
    }
  }
  try {
    const html = await fetchText(viewerUrl(id));
    const t = parseViewerTitle(html);
    if (t) return t;
  } catch (_) { /* 实在取不到就用 ID 显示 */ }
  return '';
}

/**
 * 解析「这本书有哪些册」。目录页是唯一能列出子册的入口
 * （JSON-LD 无 dct:hasPart、IIIF 清单只有 1 canvas）。
 *
 * ⚠️ V10.2 修 bug：**断网/请求失败时不得静默回落成"单册"**。
 *    此前只要 /file/ 请求失败就按单册处理，于是一本 50 册的书只下了 1 册
 *    （用户反馈的「断网后重新下载，每本书只会下载其中一册」）。
 *    现在只有「原站明确没有子册（404，或 200 且确实 0 行）」才按单册；
 *    网络失败 / 响应被掐断 / 403 / 5xx 一律抛错——宁可不开始，也不下一半。
 */
export async function resolveBookPlan(record) {
  let res = null;
  let netErr = '';
  try {
    const r = await invoke('naj_fetch', {
      url: `${NAJ_ORIGIN}/file/${encodeURIComponent(record.id)}`, timeoutSecs: 60,
    });
    const parsed = parseVolumeListPage(String((r && r.body) || ''));
    res = {
      ok: true,
      status: r ? r.status : 0,
      truncated: !!(r && r.truncated),
      volumes: parsed.volumes.length,
      parsed,
    };
  } catch (e) {
    netErr = (e && e.message) ? e.message : String(e);
    res = { ok: false, error: netErr };
  }

  const source = decidePlanSource(res);
  if (source === 'error') throw new Error(planErrorText(netErr ? 'network' : 'site'));
  if (source === 'file-page') {
    const plan = res.parsed;
    plan.fromFilePage = true;
    return plan;
  }

  // 只有「原站明确说没有子册」才走单册：书名缺失时用 JSON-LD／查看器页补
  const title = record.title || await fetchRecordTitle(record.id);
  return {
    bookTitle: title || record.id,
    categoryPath: record.categoryPath || [],
    total: 1,
    fromFilePage: false,
    volumes: [{
      no: 1, id: record.id, title: title || record.id,
      url: record.url || `${NAJ_ORIGIN}/item/${record.id}`, hierarchy: [],
    }],
  };
}

/**
 * 读取已冻结的 `_任务.json`（若有）——用于「继续下载」，也用于批量里避免
 * 因重新解析失败而把多册书当成单册。目录名由模板 + 书名算出，故先用空册清单探出目录名。
 */
export async function loadFrozenTask(book, options) {
  try {
    const probe = createTask({
      book: { id: book.id, title: book.title || '', categoryPath: book.categoryPath || [], url: book.url || '' },
      options,
      volumes: [],
    });
    const txt = await invoke('naj_dl_read_text', { path: `${taskDir(probe)}/_任务.json` });
    if (!txt) return null;
    const t = JSON.parse(txt);
    if (!t || !Array.isArray(t.volumes) || !t.book || String(t.book.id) !== String(book.id)) return null;
    return t;
  } catch (_) {
    return null;
  }
}

/** 单册：原生 PDF 主通道（分批 + 逐批页数校验） */
async function runVolumeNative(task, v, dir, stem) {
  const html = await fetchText(viewerUrl(v.id));
  const viewer = parseViewerPage(html);
  if (!viewer.pages.length) {
    throw new Error('查看器页未给出可下载页（该册可能未公开图像，或原站页面结构已变更）');
  }
  v.pages = viewer.maxCount || viewer.pages.length;
  v.pageUrls = null;

  const limit = BATCH_LIMIT[task.options.kind] || 50;
  const batches = chunk(viewer.pages, limit);
  const collected = [];
  for (let b = 0; b < batches.length; b++) {
    if (!(await waitWhilePaused())) throw new Error('已取消');
    const batch = batches[b];
    const from = b * limit + 1;
    const to = b * limit + batch.length;
    const name = batches.length > 1 ? `${stem}_${from}-${to}` : stem;
    const res = await invoke('naj_dl_native_pdf', {
      req: {
        recordId: String(v.id),
        cids: batch.map((p) => p.cid),
        outDir: dir,
        fileStem: name,
        kind: task.options.kind,
        timeoutSecs: 900,
      },
    });
    const files = (res && res.files) || [];
    if (!files.length) throw new Error('原站未返回 PDF');
    // ⚠️ V10.3：结构不完整（缺 %%EOF，多半是传输被掐断）的 PDF 一律作废重来，
    // 否则会出现「页数数得对、文件却打不开／无法合并」的残缺 PDF 混进压缩包。
    const broken = files.find((f) => f.eof_ok === false);
    if (broken) {
      throw new Error(`第 ${from}-${to} 页这一批的 PDF 结构不完整（${broken.name || ''} 缺少文件尾部），已作废，将重试或走兜底`);
    }
    const sum = files.reduce((s, f) => s + (Number(f.pages_dct) || 0), 0);
    if (sum !== batch.length) {
      throw new Error(`第 ${from}-${to} 页这一批校验不符：期望 ${batch.length} 页，PDF 内实得 ${sum} 页`);
    }
    for (const f of files) {
      collected.push({
        path: f.path, name: f.name, bytes: f.bytes, sha256: f.sha256,
        pages: Number(f.pages_dct) || 0, channel: 'native',
      });
    }
    heartbeat();     // R2：每批 PDF 取回都算进展，避免长册被看门狗误判中断
  }

  // >1 个分卷（说明该册超过站方单批 50 页上限）→ 自动合并成一个 PDF（用户要求）
  if (collected.length > 1) {
    const expected = v.pages || collected.reduce((s, f) => s + f.pages, 0);
    try {
      const merged = await invoke('naj_dl_merge_pdfs', {
        req: {
          parts: collected.map((f) => f.path),
          outPath: `${dir}/${stem}.pdf`,
          title: v.title || task.book.title || '',
          author: '',
          sourceNote: `国立公文書館デジタルアーカイブ ${NAJ_ORIGIN}/item/${v.id}`,
          expectPages: expected,
        },
      });
      const ver = await invoke('naj_dl_verify_pdf', { path: merged.path, expectPages: expected });
      if (!ver.ok) throw new Error(`合并后页数校验不符（期望 ${expected}，实得 ${ver.pages_dct}）`);
      // 合并成功且校验通过，才删掉分卷，避免"合了但丢了分卷"
      for (const f of collected) {
        try { await invoke('naj_dl_remove', { path: f.path }); } catch (_) { /* 删不掉就留着 */ }
      }
      collected.length = 0;
      collected.push({
        path: merged.path, name: merged.name, bytes: merged.bytes, sha256: merged.sha256,
        pages: Number(merged.pages_dct) || 0, channel: 'native', merged: true,
      });
      v.note = `已把 ${batches.length} 个分卷合并为一个 PDF`;
    } catch (e) {
      // 合并失败不影响完整性：保留分卷，报告里写明原因，审计仍按各 part 页数求和
      v.note = `分卷未合并（${(e && e.message) ? e.message : e}），已保留 ${collected.length} 个分卷`;
    }
  }
  const totalPages = collected.reduce((s, f) => s + f.pages, 0);
  if (v.pages && totalPages !== Number(v.pages)) {
    throw new Error(`整册页数不符：期望 ${v.pages}，实得 ${totalPages}`);
  }
  v.files = collected;
  v.pageCount = totalPages;
  v.channel = 'native';
  v.status = 'done';
}

/** 单册：IIIF 逐页兜底（页数由 canvas 数确定，可精确校验） */
async function runVolumeIiif(task, v, dir, stem) {
  const mj = await fetchText(manifestUrl(v.id));
  const man = parseManifest(mj);
  if (!man || !man.canvases.length) throw new Error('IIIF 清单为空');
  const urls = man.canvases.map((c) => c.imageUrl).filter(Boolean);
  if (urls.length !== man.canvases.length) throw new Error('IIIF 清单中有 canvas 缺少图像地址');
  v.pages = man.pageCount;
  v.pageUrls = urls;

  const res = await invoke('naj_dl_iiif_volume', {
    req: {
      urls,
      outDir: dir,
      fileStem: stem,
      title: task.book.title || '',
      author: '',
      source_note: `国立公文書館デジタルアーカイブ ${NAJ_ORIGIN}/item/${v.id}`,
      concurrency: 2,
      delayMs: 400,
      timeoutSecs: 900,
    },
  });
  const failed = (res && res.failed) || [];
  if (!res || !res.file || failed.length) {
    throw new Error(`兜底下载失败：${failed.length ? `第 ${failed.slice(0, 12).join('、')} 页未取到` : '未生成文件'}`);
  }
  const f = res.file;
  const pages = Number(f.pages_dct) || 0;
  if (pages !== man.pageCount) {
    throw new Error(`兜底合成页数不符：期望 ${man.pageCount}，实得 ${pages}`);
  }
  v.files = [{ path: f.path, name: f.name, bytes: f.bytes, sha256: f.sha256, pages, channel: 'iiif' }];
  v.pageCount = pages;
  v.channel = 'iiif';
  v.status = 'done';
}

/** 跑一册（主通道失败自动降级兜底，册序号与文件名不变） */
async function runVolume(task, v, dir) {
  v.status = 'running';
  v.error = '';
  v.attempts = (v.attempts || 0) + 1;
  emit('volume', { task, volume: v });
  const stem = String(v.fileName || `第${v.no}册`).replace(/\.pdf$/i, '');

  let nativeErr = '';
  if (task.options.kind !== 'iiif-only') {
    try {
      await runVolumeNative(task, v, dir, stem);
      emit('volume', { task, volume: v });
      return;
    } catch (e) {
      nativeErr = (e && e.message) ? e.message : String(e);
      if (nativeErr === '已取消') { v.status = 'pending'; return; }
      v.files = [];
      v.pageCount = 0;
    }
  }
  try {
    await runVolumeIiif(task, v, dir, stem);
  } catch (e) {
    const msg = (e && e.message) ? e.message : String(e);
    const both404 = /HTTP 404|\b404\b/.test(nativeErr) && /HTTP 404|\b404\b/.test(msg);
    if (both404) {
      // 原站明确 404：该册没有公开图像 / 未开放下载。单册书直接给友好提示；
      // 多册书跳过这一册，其它册照常下载、照常打包（不再因为一册 404 整本失败）
      if ((task.volumes || []).length <= 1) {
        v.status = 'failed';
        v.error = '该资料没有公开的数字化图像（原站 404），无法下载';
      } else {
        v.status = 'skipped';
        v.error = '该册未开放下载（原站 404），已跳过';
      }
      emit('volume', { task, volume: v });
      return;
    }
    v.status = (v.files && v.files.length) ? 'partial' : 'failed';
    v.error = nativeErr ? `原生通道：${nativeErr}；兜底通道：${msg}` : msg;
  }
  emit('volume', { task, volume: v });
}

/** 执行一个任务（逐册队列）；返回 { ok, audit, zip }；
 *  V2.0：若该任务被「按本暂停」（task._paused），当前这一册下完后提前返回 { paused:true }，
 *        不进入 finalize —— 已完成册与 _任务.json 都在，恢复时照常续传、审计、打包。
 *  V2.2：若该任务被「取消当前」（task._cancelled），同样在当前册结束后提前返回 { taskCancelled:true }，
 *        不审计、不打包（这一本会被移出下载队列）。 */
export async function executeTask(task) {
  heartbeat();                                  // R2：开始执行即算「有进展」
  const dir = taskDir(task);
  await invoke('naj_dl_mkdir', { path: dir });
  await saveTask(task);

  if (isTaskCancelled(task)) return { ok: false, cancelled: true, taskCancelled: true, task, dir };
  if (isTaskPaused(task)) return { ok: false, paused: true, task, dir };

  let cursor = 0;
  let paused = false;
  let taskCancelled = false;
  let networkErr = '';
  const conc = Math.max(1, Math.min(2, Number(task.options.concurrency) || 1));
  const worker = async () => {
    for (;;) {
      if (RUN.cancelled) return;
      if (isTaskCancelled(task)) { taskCancelled = true; return; }
      if (isTaskPaused(task)) { paused = true; return; }
      if (!(await waitWhilePaused())) return;
      heartbeat();                              // R2：每册开始前心跳（暂停等待期间不算卡死）
      const i = cursor++;
      if (i >= task.volumes.length) return;
      const v = task.volumes[i];
      if (v.status === 'done') continue;
      await runVolume(task, v, dir);
      await saveTask(task);
      heartbeat();
      touchRunningTask();                       // V10.5：同步「下载记录」里的进度
      emit('progress', { task });
      // V2.4 断网：当前这一册因网络失败 → 立刻停下（不把整本书的剩余册连续标失败）
      if (v.status === 'failed' && isNetworkError(v.error || '')) {
        networkErr = v.error || NET_TIP;
        return;
      }
      await sleep(Math.max(0, Number(task.options.delayMs) || 0));
      heartbeat();
    }
  };
  await Promise.all(Array.from({ length: conc }, worker));

  if (networkErr) {
    task._networkError = networkErr;
    await saveTask(task);
    return { ok: false, networkError: true, error: networkErr, task, dir };
  }
  if (taskCancelled || isTaskCancelled(task)) return { ok: false, cancelled: true, taskCancelled: true, task, dir };
  if (paused || isTaskPaused(task)) return { ok: false, paused: true, task, dir };
  return finalizeTask(task, dir);
}

/** 收尾：审计 → （过门禁才）打包 → 清理
 *  V10.2：不再写 `_报告.csv` / `_manifest.jsonl`（用户要求：打包后目录里只留 PDF）；
 *         任务完成后连 `_任务.json` 一并删除；未完成则保留，供续传。 */
export async function finalizeTask(task, dir, opts = {}) {
  const audit = auditTask(task);
  task.audit = { ok: audit.ok, problems: audit.problems, at: new Date().toISOString() };

  if (!audit.ok) {
    await saveTask(task);            // 未完成：保留任务文件，便于「只重试未完成册」
    return { ok: false, audit, dir, task };
  }

  if (opts.makeZip !== false) {
    const files = task.volumes.flatMap((v) => (v.files || []).map((f) => f.path));
    if (files.length) {
      const root = String(task.zipName || '打包').replace(/\.zip$/i, '');
      const z = await invoke('naj_dl_zip', { req: { files, outPath: `${dir}/${task.zipName}`, root } });
      task.zip = { path: z.path, name: z.name, bytes: z.bytes, sha256: z.sha256 };
    }
  }
  // 全部完成：目录里只留 PDF（与压缩包），任务文件删掉
  try { await invoke('naj_dl_remove', { path: `${dir}/_任务.json` }); } catch (_) { /* 已不存在也无妨 */ }
  return { ok: true, audit, dir, task };
}

/**
 * 跑「一本书」：解析册 → 建任务 → 执行。
 * 批量队列与单本面板都走这里，保证两条路径的完整性规则完全一致。
 * V2.2：可传入 reuse={task,rec} —— 「优先下载」抢占后自动恢复时复用原任务与下载记录，
 *       避免同一本书在下载中心出现两条记录（已完成册也不会重下）。
 * @returns {{ok:boolean, task:object, dir:string, error:string, audit:object}}
 */
export async function runBook(book, options, reuse) {
  let task = null;
  let rec = (reuse && reuse.rec) || null;
  let res = null;
  let mapped = null;
  try {
    if (reuse && reuse.task) {
      task = reuse.task;
      task._paused = false;
      task._cancelled = false;
      rec = rec || regTask('batch', task);
      if (!rec._bookId) rec._bookId = String(task.book && task.book.id != null ? task.book.id : '');
      rec.status = 'running';
      rec.error = '';
      rec.networkError = '';
      rec.endedAt = 0;
    } else {
      // 优先复用已冻结的任务（断点续传）：既省一次解析，也避免解析失败把多册书当单册
      task = await loadFrozenTask(book, options);
      if (task && retryableVolumes(task).length === 0) task = null;   // 已完成的不重复下
      if (!task) {
        const plan = await resolveBookPlan(book);
        task = createTask({
          book: {
            id: book.id,
            title: plan.bookTitle || book.title,
            categoryPath: plan.categoryPath || [],
            url: book.url || '',
          },
          options,
          volumes: plan.volumes,
        });
      }
      // task-30 C：同一本书只允许一条记录 —— 已有排队/暂停/中断/失败/取消记录则复用
      const existed = findRecForBook(task.book.id) || rec;
      if (existed) {
        rec = existed;
        rec.task = task;
        rec._bookId = String(task.book.id);
        rec.status = 'running';
        rec.error = '';
        rec.networkError = '';
        rec.endedAt = 0;
        rec._interrupted = false;
        // V3.0：复用旧记录时用本次的真实书名/目录/册数重置，避免下载中心里
        // 显示上一次的旧标题（例如单本试下后批量里仍显示「单本测试」）
        rec.title = task.book.title || rec.title || '';
        rec.dir = taskDir(task);
        rec.done = 0;
        rec.total = (task.volumes || []).length;
        rec.warning = '';
        rec.error = '';
      } else {
        rec = regTask('batch', task);
        rec._bookId = String(task.book.id);
      }
    }
  } catch (e) {
    // R2：解析/建任务失败 —— 已经登记过的记录（点「开始下载」时即时登记的排队记录）
    // 必须落到「失败」，否则会永远停在队列中/下载中。批量 item 由调用方标记失败。
    const err = errMsg(e);
    if (!rec) { try { rec = findRecForBook(book && book.id) || null; } catch (_) { rec = null; } }
    if (rec) {
      rec.status = 'failed';
      rec.error = err;
      rec.endedAt = Date.now();
      noteTerminal(rec);
      emit('progress', { rec });
    }
    try { toast(`读取书目失败：${(book && (book.title || book.id)) || '这一本'}（${err}）`, 'err'); } catch (_) { /* 忽略 */ }
    return { ok: false, error: err, networkError: isNetworkError(e), task: null, dir: '', rec };
  }
  // task-30 C：同一本书只保留一条记录 —— 清掉历史重复记录（rec 行残留）
  const dupBookId = (task.book && task.book.id != null) ? String(task.book.id) : '';
  if (dupBookId) {
    rec._bookId = dupBookId;
    for (const r of [...RUN.tasks]) {
      if (r === rec) continue;
      if (bookIdOfRec(r) !== dupBookId) continue;
      try { cancelRecord(r); } catch (_) { /* 忽略 */ }
      try { forgetRunTask(r); } catch (_) { /* 忽略 */ }
    }
  }
  try {
    beginRun(rec, { ownsRunning: false, resetFlags: false });
    // B1：队列条目被「取消当前」时可能还没挂上记录 —— 这里补上取消标记
    if (dupBookId && takeBookCancelPending(dupBookId)) { task._cancelled = true; task._paused = true; }
    emit('bookStart', { book, task });
    try {
      res = await executeTask(task);
    } catch (e) {
      res = { ok: false, error: errMsg(e), networkError: isNetworkError(e) };
    }
    mapped = applyExecResult(rec, task, res);
  } finally {
    // R2：无论 executeTask/监听器怎么抛，都必须收回当前指针（不碰 RUN.running：批量循环持有它）
    endRun(rec, { ownsRunning: false });
    if (res && res.dir) rec.dir = res.dir;
  }
  const dir = (res && res.dir) || rec.dir || safeTaskDir(task, '');
  const last = {
    book, task, dir,
    ok: rec.status === 'done',
    error: rec.error || '',
    paused: rec.status === 'paused',
    cancelled: rec.status === 'cancelled',
    networkError: !!(mapped && mapped.networkError),
  };
  safeLastResult(last);
  emit('bookEnd', { ...last, rec });
  return {
    ...(res || {}),
    ok: !!(res && res.ok) && rec.status === 'done',
    task: task || (res && res.task),
    dir,
    error: rec.error || (res && res.error) || '',
    paused: last.paused,
    taskCancelled: last.cancelled,
    networkError: last.networkError,
    rec,
  };
}

// ================================================================
// ② 单本下载面板
// ================================================================

const S = {
  open: false,
  record: null,
  plan: null,
  task: null,
  outRoot: '',
  kind: 'imagePdf',
  makeZip: true,
};

let outRootCache = '';

export async function defaultOutRoot() {
  if (outRootCache) return outRootCache;
  try { outRootCache = await invoke('naj_dl_default_root'); } catch (_) { outRootCache = ''; }
  return outRootCache;
}

/** 记住上次选择的输出目录（自选下载位置） */
export function rememberOutDir(p) {
  if (!p) return;
  outRootCache = p;
  try { localStorage.setItem('kanseki.najdl.outDir', p); } catch (_) { /* 忽略 */ }
}
export function lastOutDir() {
  try { return localStorage.getItem('kanseki.najdl.outDir') || ''; } catch (_) { return ''; }
}

// 命名模板：三套（目录 / 每册 / 压缩包）都要能自定义，且**记住上次用的**
const TPL_KEY = 'kanseki.najdl.templates';
export function loadTemplates() {
  try { return JSON.parse(localStorage.getItem(TPL_KEY) || '{}') || {}; } catch (_) { return {}; }
}
export function saveTemplates(t) {
  try { localStorage.setItem(TPL_KEY, JSON.stringify(t || {})); } catch (_) { /* 忽略 */ }
}
export function effectiveTemplates(override) {
  return { ...DEFAULT_TEMPLATES, ...loadTemplates(), ...(override || {}) };
}

/** 调系统「选择文件夹」对话框（Rust：SHBrowseForFolderW） */
export async function pickFolder(initial) {
  try {
    const p = await invoke('naj_dl_pick_folder', {
      title: '选择下载位置',
      initial: initial || '',
    });
    return p || '';
  } catch (e) {
    toast(`打开文件夹选择框失败：${e.message || e}`, 'err');
    return '';
  }
}

function ensureOverlay() {
  if (el('najDlOverlay')) return;
  const div = document.createElement('div');
  div.className = 'dl-overlay';
  div.id = 'najDlOverlay';
  div.hidden = true;
  div.innerHTML = `
    <div class="dl-modal" role="dialog" aria-modal="true" aria-labelledby="najDlHead">
      <div class="dl-head">
        <h3 id="najDlHead">下载整册 PDF</h3>
        <button class="dl-x" type="button" data-dl-close title="关闭">×</button>
      </div>
      <div class="dl-body">
        <div id="najDlPrepare">
          <div class="dl-est" id="najDlEstimate"><span class="dl-loading">正在解析目录页…</span></div>

          <div class="dl-grid2">
            <label class="dl-field"><span>下载位置（可自选）</span>
              <span class="dl-pathrow">
                <input id="najDlOut" type="text" spellcheck="false" autocomplete="off">
                <button class="av-btn dl-browse" type="button" id="najDlBrowse">浏览…</button>
              </span></label>
            <label class="dl-field"><span>下载方式</span>
              <select id="najDlKind"></select></label>
          </div>

          <div class="dl-tpl">
            <div class="dl-tpl-head">
              <span>命名方式</span>
              <select id="najDlPreset" class="dl-preset"></select>
            </div>
            <div class="dl-grid3">
              <label class="dl-field"><span>目录名</span><input id="najDlTplFolder" type="text" spellcheck="false"></label>
              <label class="dl-field"><span>每册文件名</span><input id="najDlTplFile" type="text" spellcheck="false"></label>
              <label class="dl-field"><span>压缩包名</span><input id="najDlTplZip" type="text" spellcheck="false"></label>
            </div>
            <div class="dl-tokens" id="najDlTokens"></div>
            <div class="dl-preview" id="najDlPreview"></div>
          </div>

          <div class="dl-grid3">
            <label class="dl-field"><span>并发册数</span>
              <select id="najDlConc">
                <option value="1">1（最稳，推荐）</option>
                <option value="2">2</option>
              </select></label>
            <label class="dl-field"><span>每册间隔（毫秒）</span>
              <input id="najDlDelay" type="number" min="0" step="100" value="1200"></label>
            <label class="dl-field dl-field-check"><span>&nbsp;</span>
              <label class="dl-check"><input type="checkbox" id="najDlZip" checked> 完成后打包为 ZIP</label></label>
          </div>

          <p class="dl-note">
            数据来源：<b>国立公文書館デジタルアーカイブ</b>（目録元数据 CC0；数字内容可自由复制改変再发布，请注明出典）。
            主通道为站方原生 PDF（robots 中 <code>/contentDownload/*</code> 为 Disallow，故本功能只由你逐次点选触发，
            默认并发 1 并强制册间间隔）。失败册会自动改用 IIIF 逐页重出，<b>册序号与文件名不变</b>。
            下载中可随时「暂停／取消」，进度写在输出目录的 <code>_任务.json</code> 里，重开可续传。
          </p>
        </div>

        <div id="najDlRun" hidden>
          <div class="dl-sum" id="najDlSum"></div>
          <div class="dl-bar"><div class="dl-bar-in" id="najDlBar"></div></div>
          <div class="dl-list" id="najDlList"></div>
          <div class="dl-problems" id="najDlProblems" hidden></div>
        </div>
      </div>
      <div class="dl-foot">
        <button class="av-btn" type="button" data-dl-close>关闭</button>
        <button class="av-btn" type="button" id="najDlResume" hidden>继续未完成任务</button>
        <button class="av-btn" type="button" id="najDlRetry" hidden>只重试未完成册</button>
        <button class="av-btn" type="button" id="najDlReveal" hidden>打开所在文件夹</button>
        <button class="av-btn av-btn-primary" type="button" id="najDlStart">开始下载</button>
      </div>
    </div>`;
  document.body.appendChild(div);

  div.addEventListener('click', (e) => {
    if (e.target === div || e.target.closest('[data-dl-close]')) closeOverlay();
    const token = e.target.closest('[data-dl-token]');
    if (token) insertToken(token.dataset.dlToken, token.dataset.dlTarget);
  });
  el('najDlStart')?.addEventListener('click', onStart);
  el('najDlResume')?.addEventListener('click', onResume);
  el('najDlRetry')?.addEventListener('click', onRetryFailed);
  el('najDlReveal')?.addEventListener('click', onReveal);
  el('najDlPreset')?.addEventListener('change', onPreset);
  el('najDlBrowse')?.addEventListener('click', async () => {
    const p = await pickFolder(el('najDlOut').value);
    if (p) { el('najDlOut').value = p; rememberOutDir(p); renderPreview(); }
  });
  for (const id of ['najDlTplFolder', 'najDlTplFile', 'najDlTplZip']) {
    el(id)?.addEventListener('input', renderPreview);
  }
  el('najDlOut')?.addEventListener('input', renderPreview);
  el('najDlKind')?.addEventListener('change', () => { S.kind = el('najDlKind').value; renderPreview(); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && S.open) closeOverlay();
  });
}

function buildTokenChips() {
  const box = el('najDlTokens');
  if (!box || box.dataset.built) return;
  box.dataset.built = '1';
  box.innerHTML = '<span class="dl-tokens-hint">点字段插入（作用于最后聚焦的输入框）：</span>'
    + NAME_TOKENS.map((t) => `<button type="button" class="dl-token" data-dl-token="{${esc(t.key)}}" title="${esc(t.desc)}">${esc(t.key)}</button>`).join('');
  box.addEventListener('focusin', (e) => {
    if (e.target.matches('input')) box.dataset.last = e.target.id;
  }, true);
}

function insertToken(tok, targetId) {
  const id = targetId || el('najDlTokens')?.dataset.last || 'najDlTplFile';
  const input = el(id);
  if (!input) return;
  const pos = input.selectionStart == null ? input.value.length : input.selectionStart;
  input.value = input.value.slice(0, pos) + tok + input.value.slice(input.selectionEnd == null ? pos : input.selectionEnd);
  input.focus();
  input.selectionStart = input.selectionEnd = pos + tok.length;
  renderPreview();
}

function fillKindOptions() {
  const sel = el('najDlKind');
  if (!sel) return;
  sel.innerHTML = NATIVE_KINDS.iiifcanvas
    .filter((k) => k.value === 'imagePdf')
    .map((k) => `<option value="${esc(k.value)}">${esc(k.label)}（站方原生，推荐）</option>`).join('')
    + '<option value="__iiif">IIIF 逐页合成（不经 /contentDownload）</option>';
}

export async function openBookDownload(record) {
  if (!isTauri) { toast('下载功能仅在 Windows 桌面版可用（网页版无法直连原站）', 'err'); return; }
  if (!record || !record.id) { toast('该条记录没有可用 ID', 'err'); return; }
  ensureOverlay();
  buildTokenChips();
  fillKindOptions();
  S.record = record;
  S.open = true;
  S.task = null;
  S.plan = null;
  el('najDlOverlay').hidden = false;
  el('najDlPrepare').hidden = false;
  el('najDlRun').hidden = true;
  el('najDlStart').hidden = false;
  el('najDlStart').disabled = true;
  el('najDlStart').textContent = RUN.running ? '加入下载队列（排到队尾）' : '开始下载';
  el('najDlResume').hidden = true;
  el('najDlRetry').hidden = true;
  el('najDlReveal').hidden = true;
  el('najDlProblems').hidden = true;
  el('najDlHead').textContent = `下载整册 PDF — ${record.title || record.id}`;
  el('najDlEstimate').innerHTML = '<span class="dl-loading">正在解析目录页（/file/）…</span>';
  el('najDlTplFolder').value = effectiveTemplates().folder;
  el('najDlTplFile').value = effectiveTemplates().file;
  el('najDlTplZip').value = effectiveTemplates().zip;
  fillPresets();
  el('najDlOut').value = lastOutDir() || await defaultOutRoot();

  try {
    const plan = await resolveBookPlan(record);
    S.plan = plan;
    renderEstimate();
    renderPreview();
    el('najDlStart').disabled = false;
    await checkResume();
  } catch (e) {
    // 解析失败（多半是断网）：明确报错并**禁用开始**，绝不按"单册"糊弄过去
    S.plan = null;
    el('najDlEstimate').innerHTML = `
      <div class="dl-est-main"><b>${esc(record.title || record.id)}</b>
        <span class="dl-est-cat">未能读取书目</span></div>
      <div class="dl-est-sub dl-est-err">${esc((e && e.message) ? e.message : String(e))}</div>`;
    el('najDlStart').disabled = true;
    toast('读取书目失败，未开始下载（请检查网络后重试）', 'err');
  }
}

function fillPresets() {
  const sel = el('najDlPreset');
  if (!sel || sel.dataset.built) return;
  sel.dataset.built = '1';
  sel.innerHTML = '<option value="__custom">自定义</option>'
    + TEMPLATE_PRESETS.map((p) => `<option value="${esc(p.id)}">${esc(p.label)}</option>`).join('');
}

function onPreset() {
  const p = TEMPLATE_PRESETS.find((x) => x.id === el('najDlPreset').value);
  if (!p) return;
  el('najDlTplFolder').value = p.tpl.folder;
  el('najDlTplFile').value = p.tpl.file;
  el('najDlTplZip').value = p.tpl.zip;
  renderPreview();
}

function renderEstimate() {
  const p = S.plan;
  if (!p) return;
  const n = p.volumes.length;
  const estPages = n * 40;
  el('najDlEstimate').innerHTML = `
    <div class="dl-est-main">
      <b>${esc(p.bookTitle || '')}</b>
      <span class="dl-est-badge">${n} 册${p.fromFilePage ? '' : '（未取到目录页，按单册处理）'}</span>
      ${p.categoryPath && p.categoryPath.length ? `<span class="dl-est-cat">${esc(p.categoryPath.join(' ＞ '))}</span>` : ''}
    </div>
    <div class="dl-est-sub">粗略预估：约 ${estPages} 页 · 约 ${(estPages * 0.7).toFixed(0)} MB ·
      约 ${Math.max(1, Math.round(n * 15 / 60))} 分钟（页数以逐册实际为准；主通道每册 1 次请求，&gt;50 页的册自动分批）</div>`;
}

function currentTemplates() {
  return {
    folder: el('najDlTplFolder').value || DEFAULT_TEMPLATES.folder,
    file: el('najDlTplFile').value || DEFAULT_TEMPLATES.file,
    zip: el('najDlTplZip').value || DEFAULT_TEMPLATES.zip,
  };
}

function renderPreview() {
  if (!S.plan) return;
  const common = {
    书名: S.plan.bookTitle || '',
    分类: (S.plan.categoryPath || []).join('-'),
    主册ID: S.record ? S.record.id : '',
    日期: new Date().toISOString().slice(0, 10).replace(/-/g, ''),
    总册数: S.plan.volumes.length,
  };
  const folder = applyTemplate(el('najDlTplFolder').value, common);
  const zip = applyTemplate(el('najDlTplZip').value, common);
  const root = (el('najDlOut').value || '').replace(/[\\/]+$/, '');
  const sample = [];
  const used = new Map();
  for (const v of S.plan.volumes.slice(0, 3)) {
    const ctx = { ...common, 册次: v.no, 册名: v.title, 册ID: v.id };
    let f = truncateForNas(applyTemplate(el('najDlTplFile').value, ctx));
    if (f.toLowerCase().endsWith('.pdf')) f = f.slice(0, -4);
    const k = f.toLowerCase();
    const dup = (used.get(k) || 0) + 1;
    used.set(k, dup);
    if (dup > 1) f = `${f}_${dup}`;
    sample.push(`${f}.pdf`);
  }
  const more = S.plan.volumes.length > 3 ? `…（共 ${S.plan.volumes.length} 个文件）` : '';
  el('najDlPreview').innerHTML = `
    <div class="dl-preview-head">预览</div>
    <div class="dl-preview-tree">
      <div>${esc(root)}/</div>
      <div class="dl-ind1">${esc(folder)}/</div>
      ${sample.map((f) => `<div class="dl-ind2">${esc(f)}</div>`).join('')}${more ? `<div class="dl-ind2 dl-dim">${esc(more)}</div>` : ''}
      <div class="dl-ind1">${esc(folder)}/${esc(zip)}.zip</div>
      <div class="dl-ind1 dl-dim">（下载中会临时写入 _任务.json，完成后自动删除——最终只留 PDF 与压缩包）</div>
    </div>`;
}

async function checkResume() {
  try {
    const probe = buildTaskFromPlan();
    const dir = taskDir(probe);
    const txt = await invoke('naj_dl_read_text', { path: `${dir}/_任务.json` });
    if (!txt) return;
    const old = JSON.parse(txt);
    if (!old || !old.volumes || !old.book || String(old.book.id) !== String(S.record.id)) return;
    const done = old.volumes.filter((v) => v.status === 'done').length;
    if (done >= old.volumes.length) return;
    const btn = el('najDlResume');
    btn.hidden = false;
    btn.textContent = `继续未完成任务（${done}/${old.volumes.length} 册已完成）`;
    btn.dataset.dir = dir;
  } catch (_) { /* 无历史任务即忽略 */ }
}

function onResume() {
  const dir = el('najDlResume').dataset.dir;
  if (!dir) return;
  invoke('naj_dl_read_text', { path: `${dir}/_任务.json` }).then((txt) => {
    if (!txt) { toast('任务文件已不存在', 'err'); return; }
    const task = JSON.parse(txt);
    S.task = task;
    startRun(task, { resume: true });
  }).catch((e) => toast(`读取任务失败：${e.message || e}`, 'err'));
}

function buildTaskFromPlan(overrides = {}) {
  return createTask({
    book: {
      id: S.record.id,
      title: S.plan.bookTitle || S.record.title,
      categoryPath: S.plan.categoryPath || [],
      url: S.record.url || '',
    },
    options: {
      kind: S.kind,
      concurrency: Number(el('najDlConc')?.value || 1),
      delayMs: Number(el('najDlDelay')?.value || 1200),
      outDir: (el('najDlOut').value || '').replace(/[\\/]+$/, ''),
      templates: currentTemplates(),
      ...overrides,
    },
    volumes: S.plan.volumes,
  });
}

async function onStart() {
  // V2.1（用户第 3 条）：批量下载进行中，单本下载请求**插入同一队列**，不打断批量；
  // 下载中心里会以「队列中 → 下载中」的状态出现，当前这本跑完后执行。
  if (RUN.running) {
    S.kind = el('najDlKind').value === '__iiif' ? 'iiif-only' : el('najDlKind').value;
    S.makeZip = !!el('najDlZip').checked;
    saveTemplates(currentTemplates());
    rememberOutDir(el('najDlOut').value.replace(/[\\/]+$/, ''));
    const task = buildTaskFromPlan();
    if (!task.options.outDir) { toast('请先选择下载位置', 'err'); return; }
    insertSingleTask(task);
    toast('已排到队尾：本批下载结束后开始这一本，可在「下载中心」查看', 'ok');
    closeOverlay();
    return;
  }
  S.kind = el('najDlKind').value === '__iiif' ? 'iiif-only' : el('najDlKind').value;
  S.makeZip = !!el('najDlZip').checked;
  saveTemplates(currentTemplates());   // 三套命名模板都记住，下次沿用
  rememberOutDir(el('najDlOut').value.replace(/[\\/]+$/, ''));
  const task = buildTaskFromPlan();
  if (!task.options.outDir) { toast('请先选择下载位置', 'err'); return; }
  S.task = task;
  startRun(task, { resume: false });
}

function startRun(task, { resume }) {
  let rec = null;
  try {
    RUN.mode = 'single';
    S.task = task;
    // V10.5：单本下载也进下载中心 —— 登记记录 + 设置当前任务 + 通知引擎订阅者，
    // 这样抽屉里的「当前任务/下载记录」和右上角角标都能看到本单的进度。
    rec = regTask('single', task);
    beginRun(rec, { ownsRunning: true, resetFlags: true });   // R2：统一启动登记（含 heartbeat）
    emit('bookStart', { book: task.book, task });
  } catch (e) {
    // R2：启动阶段（登记/通知）抛异常 → 立刻复位并把记录标失败，绝不卡「正在下载」
    const msg = errMsg(e);
    if (rec) { rec.status = 'failed'; rec.error = msg; rec.endedAt = Date.now(); noteTerminal(rec); }
    RUN.running = false; RUN.current = null; RUN.currentRec = null;
    try { toast(`任务启动失败：${msg}`, 'err'); } catch (_) { /* 忽略 */ }
    try { emit('progress', { rec }); } catch (_) { /* 忽略 */ }
    return;
  }
  el('najDlPrepare').hidden = true;
  el('najDlRun').hidden = false;
  el('najDlStart').hidden = true;
  el('najDlResume').hidden = true;
  el('najDlProblems').hidden = true;
  renderTask();

  executeTask(task)
    .then((res) => {
      endRun(rec, { ownsRunning: true });   // R2：收尾复位（按记录标识）
      S.task = task;
      // V2.2：这一本被「取消当前」——当前册下完即停，不审计、不打包，记录标取消
      if (res && res.taskCancelled) {
        rec.status = 'cancelled'; rec.error = ''; rec.endedAt = Date.now();
        noteTerminal(rec);
        RUN.lastResult = { book: task.book, task, dir: res.dir, ok: false, cancelled: true, error: '' };
        emit('bookEnd', { ...RUN.lastResult, rec });
        renderTask();
        toast('已取消这一本（已完成的册保留在文件夹里）', 'warn');
        el('najDlStart').hidden = false;
        el('najDlStart').textContent = '重新下载未完成册';
        el('najDlReveal').hidden = false;
        return;
      }
      // V2.0：按本暂停 —— 当前这一册下完后提前返回 paused，不审计、不打包；任务文件保留可续传
      if (res && res.paused) {
        rec.status = 'paused'; rec.error = ''; rec.endedAt = 0;
        RUN.lastResult = { book: task.book, task, dir: res.dir, ok: false, paused: true, error: '' };
        emit('bookEnd', { ...RUN.lastResult, rec });
        renderTask();
        toast('这一本已暂停，可在「下载中心」继续', 'warn');
        el('najDlStart').hidden = false;
        el('najDlStart').textContent = '继续下载未完成册';
        el('najDlReveal').hidden = false;
        return;
      }
      RUN.lastResult = {
        book: task.book, task, dir: res.dir, ok: res.ok,
        error: res.ok ? '' : ((res.audit && res.audit.problems) || []).slice(0, 3).join('；'),
        networkError: !!(res && res.networkError),
      };
      if (res && res.networkError) {
        RUN.lastResult.error = res.error || NET_TIP;
        rec._networkError = RUN.lastResult.error;
        updTask(rec, { status: 'failed', error: RUN.lastResult.error, networkError: RUN.lastResult.error });
        emit('bookEnd', { ...RUN.lastResult, rec });
        renderTask();
        toast(`${NET_BADGE}：${task.book.title}（${NET_TIP}）`, 'err');
        el('najDlStart').hidden = false;
        el('najDlStart').textContent = '继续下载未完成册';
        el('najDlReveal').hidden = false;
        return;
      }
      updTask(rec, { status: res.ok ? 'done' : 'failed', error: RUN.lastResult.error });
      emit('bookEnd', { ...RUN.lastResult, rec });
      renderTask();
      if (!res.ok) {
        renderProblems(res.audit, '未通过完整性门禁，已拒绝打包（避免出现缺册却看似完整的压缩包）。可点「只重试未完成册」补齐后再打包。');
        window.__najDlNotify?.({
          kind: 'error',
          title: '下载未完成',
          text: `${task.book.title}：缺 ${res.audit.missing.length} 册，已拒绝打包`,
          dir: res.dir,
          task,
        });
      } else {
        el('najDlProblems').hidden = true;
        window.__najDlNotify?.({
          kind: 'ok',
          title: '下载完成',
          text: `${task.book.title}：${task.volumes.length} 册 / ${res.audit.stats.pages} 页${task.zip ? '，已打包' : ''}`,
          dir: res.dir,
          task,
        });
      }
      el('najDlStart').hidden = false;
      el('najDlStart').textContent = '重新下载未完成册';
      el('najDlRetry').hidden = retryableVolumes(task).length === 0;
      el('najDlReveal').hidden = false;
    })
    .catch((e) => {
      endRun(rec, { ownsRunning: true });
      const msg = String((e && e.message) || e);
      RUN.lastResult = { book: task.book, task, dir: safeTaskDir(task, ''), ok: false, error: msg };
      updTask(rec, { status: 'failed', error: msg });
      try { emit('bookEnd', { ...RUN.lastResult, rec }); } catch (_) { /* 忽略 */ }
      try { toast(`任务异常终止：${msg}`, 'err'); } catch (_) { /* 忽略 */ }
    });
}

async function onRetryFailed() {
  if (RUN.running || !S.task) return;
  const list = retryableVolumes(S.task);
  if (!list.length) { toast('没有未完成的册', 'ok'); return; }
  for (const v of list) {
    v.status = 'pending'; v.files = []; v.pageCount = 0; v.pageUrls = null; v.error = '';
  }
  let rec = null;
  try {
    RUN.mode = 'single';
    // V10.5：补齐同样登记进下载中心
    rec = regTask('single', S.task);
    beginRun(rec, { ownsRunning: true, resetFlags: true });   // R2：统一启动登记
    emit('bookStart', { book: S.task.book, task: S.task });
  } catch (e) {
    const msg = errMsg(e);
    if (rec) { rec.status = 'failed'; rec.error = msg; rec.endedAt = Date.now(); noteTerminal(rec); }
    RUN.running = false; RUN.current = null; RUN.currentRec = null;
    try { toast(`任务启动失败：${msg}`, 'err'); } catch (_) { /* 忽略 */ }
    return;
  }
  renderTask();
  executeTask(S.task).then((res) => {
    endRun(rec, { ownsRunning: true });   // R2：收尾复位（按记录标识）
    if (res && res.taskCancelled) {
      rec.status = 'cancelled'; rec.error = ''; rec.endedAt = Date.now();
      noteTerminal(rec);
      emit('bookEnd', { book: S.task.book, task: S.task, dir: res.dir, ok: false, cancelled: true, error: '', rec });
      renderTask();
      toast('已取消这一本', 'warn');
      return;
    }
    if (res && res.paused) {
      rec.status = 'paused'; rec.error = ''; rec.endedAt = 0;
      emit('bookEnd', { book: S.task.book, task: S.task, dir: res.dir, ok: false, paused: true, error: '', rec });
      renderTask();
      toast('这一本已暂停，可在「下载中心」继续', 'warn');
      return;
    }
    RUN.lastResult = {
      book: S.task.book, task: S.task, dir: res.dir, ok: res.ok,
      error: res.ok ? '' : ((res.audit && res.audit.problems) || []).slice(0, 3).join('；'),
    };
    updTask(rec, { status: res.ok ? 'done' : 'failed', error: RUN.lastResult.error });
    emit('bookEnd', { ...RUN.lastResult, rec });
    renderTask();
    if (!res.ok) renderProblems(res.audit, '仍有未完成册，已拒绝打包。');
    else window.__najDlNotify?.({ kind: 'ok', title: '补齐完成', text: `${S.task.book.title} 已全部完成`, dir: res.dir, task: S.task });
  }).catch((e) => {
    endRun(rec, { ownsRunning: true });
    const msg = String((e && e.message) || e);
    updTask(rec, { status: 'failed', error: msg });
    try { emit('bookEnd', { book: S.task.book, task: S.task, dir: safeTaskDir(S.task, ''), ok: false, error: msg, rec }); } catch (_) { /* 忽略 */ }
    try { toast(String(msg), 'err'); } catch (_) { /* 忽略 */ }
  });
}

async function onReveal() {
  if (!S.task) return;
  try { await invoke('reveal_path', { path: taskDir(S.task) }); } catch (e) { toast(String(e.message || e), 'err'); }
}

// ---- 面板渲染

function statusBadge(v) {
  const map = {
    pending: ['待处理', 'dl-b-idle'],
    running: ['下载中', 'dl-b-run'],
    partial: ['半成品', 'dl-b-warn'],
    failed: ['失败', 'dl-b-err'],
    done: ['完成', 'dl-b-ok'],
  };
  const [text, cls] = map[v.status] || ['—', 'dl-b-idle'];
  const ch = v.channel === 'native' ? '原生' : (v.channel === 'iiif' ? '兜底' : '');
  return `<span class="dl-badge ${cls}">${esc(text)}</span>${ch ? `<span class="dl-badge dl-b-ch">${esc(ch)}</span>` : ''}`;
}

export function renderTaskInto(listEl, sumEl, barEl, task) {
  if (!task) return;
  if (sumEl) {
    const sum = summarizeTask(task);
    sumEl.innerHTML = `<b>${esc(task.book.title || '')}</b> · ${esc(sum.text)}
      <div class="dl-dim">输出：${esc(taskDir(task))}</div>`
      + (task.zip && task.zip.path ? `<div class="dl-dim">压缩包：${esc(task.zip.path)}</div>` : '');
  }
  if (barEl) {
    const doneCount = task.volumes.filter((v) => v.status === 'done').length;
    barEl.style.width = `${Math.round(doneCount / Math.max(1, task.volumes.length) * 100)}%`;
  }
  if (listEl) {
    listEl.innerHTML = task.volumes.map((v) => `
      <div class="dl-item dl-st-${esc(v.status)}" data-no="${v.no}">
        <span class="dl-no">${String(v.no).padStart(3, '0')}</span>
        <span class="dl-title" title="${esc(v.title)}">${esc(v.title)}</span>
        <span class="dl-pages">${v.pageCount ? `${v.pageCount} 页` : (v.pages ? `期望 ${v.pages} 页` : '')}</span>
        <span class="dl-file" title="${esc((v.files || []).map((f) => f.name).join(' / '))}">${esc((v.files || []).map((f) => f.name).join(' / ') || v.fileName || '')}</span>
        ${statusBadge(v)}
        ${v.error ? `<span class="dl-err" title="${esc(v.error)}">${esc(v.error.slice(0, 60))}</span>` : ''}
      </div>`).join('');
  }
}

function renderTask() {
  renderTaskInto(el('najDlList'), el('najDlSum'), el('najDlBar'), S.task);
}

function renderProblems(audit, head) {
  const box = el('najDlProblems');
  if (!box) return;
  box.hidden = false;
  const list = audit.problems.slice(0, 40).map((p) => `<li>${esc(p)}</li>`).join('');
  const more = audit.problems.length > 40 ? `<li class="dl-dim">…另有 ${audit.problems.length - 40} 条</li>` : '';
  box.innerHTML = `<div class="dl-problems-head">${esc(head).replace(/\*\*/g, '')}</div><ul>${list}${more}</ul>`;
}

function closeOverlay() {
  S.open = false;
  const ov = el('najDlOverlay');
  if (ov) ov.hidden = true;
}

// ---- 对外小工具

export function dlAvailable() { return isTauri; }

/** 只读打开某个任务的逐册明细（下载中心「查看逐册明细」用） */
export function showTaskDetail(task) {
  if (!task) return;
  ensureOverlay();
  buildTokenChips();
  fillKindOptions();
  S.open = true;
  S.task = task;
  S.plan = null;
  S.record = { id: task.book.id, title: task.book.title };
  el('najDlOverlay').hidden = false;
  el('najDlPrepare').hidden = true;
  el('najDlRun').hidden = false;
  el('najDlStart').hidden = true;
  el('najDlResume').hidden = true;
  el('najDlReveal').hidden = false;
  el('najDlHead').textContent = `下载详情 — ${task.book.title || ''}`;
  renderTask();
  const a = auditTask(task);
  if (!a.ok) renderProblems(a, '以下册尚未完成（不会打包；可回下载中心「只重试未完成册」）');
  else el('najDlProblems').hidden = true;
  el('najDlRetry').hidden = retryableVolumes(task).length === 0;
}

window.__najDlShowTask = showTaskDetail;

export function dlButtonHtml(idx, title) {
  if (!isTauri) return '';
  return `<button class="av-btn dl-row-btn" type="button" data-naj-dl="${idx}"
    title="下载「${esc(title || '')}」的全部册为 PDF（可自定义命名并打包）">下载</button>`;
}
