// ================================================
// js/ui/naj-review.js — 日本国立公文书馆「编目编审台」（V2.1）
// ================================================
// 两个入口：
//   ① 导入编目表格快捷编审：解析 xlsx/csv → 自动匹配馆藏 → 核对 → 编审
//   ② 批量导入书目信息编审：书名 / 索书号 / URL 三通道 → 匹配 → 编审
//
// 依赖：
//   core/xlsx-io.js       保留样式的 xlsx 读写（纯 JS，fflate）
//   core/naj-parse.js     原站检索 / JSON-LD 解析
//   core/naj-dl.js        IIIF 清单、册页解析
//   core/naj-reader-data  IIIF 取图、缩放
//   core/ai-client.js     设置页配置的 AI 通道
//
// 网络：桌面版 / HarmonyOS 经 Rust / ArkTS 桥 naj_fetch、naj_reader_image；
//       浏览器调试版无法直连原站，会明确提示。

import {
  readXlsx, patchXlsx, readCsv, writeCsv,
} from '../core/xlsx-io.js';
import {
  NAJ_ORIGIN, buildSearchUrl, buildRecordUrl, parseSearchPage, parseRecordJson,
  recordToPairs, itemToPairs, isNajUrl, splitNajPath,
} from '../core/naj-parse.js';
import { parseVolumeListPage, manifestUrl, parseManifest } from '../core/naj-dl.js';
import {
  imageRequestUrl, thumbnailUrl, pageNo, clampIndex, fitScale, zoomPercent,
} from '../core/naj-reader-data.js';
import {
  listAiProfiles, aiProfileLabel, aiChat, getAiProfile,
} from '../core/ai-client.js';
import {
  saveTask as saveReviewTask, saveSource as saveReviewSource,
  listTasks as listReviewTasks, getTaskWithSource as getReviewTask,
  deleteTask as deleteReviewTask, trimTasks as trimReviewTasks,
} from '../core/naj-review-store.js';
import {
  normalizeText, detectHeaderRow, detectCatalogColumns, firstDataRow, buildEntries,
  parseBatchText, rankResults, matchLevel, progressText, esc, itemSummary, parseNajRef,
  shortName,
} from '../core/naj-review-core.js';

const isTauri = typeof window !== 'undefined' && !!window.__TAURI_INTERNALS__
  && typeof window.__TAURI_INTERNALS__.invoke === 'function';
const IS_HARMONY = typeof document !== 'undefined' && document.documentElement.classList.contains('harmony');
const LS_RECENT = 'kanseki_naj_review_recent_v1';

// ---------------------------------------------------------------- 基础工具

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

function invoke(cmd, args) {
  if (!isTauri) throw new Error('当前环境没有原生桥接，无法访问原站数据');
  return window.__TAURI_INTERNALS__.invoke(cmd, args);
}

function toast(msg, type) {
  if (window.__kansekiToast) window.__kansekiToast(msg, type || '');
  else console.log('[编审台] ' + msg);
}

function errMsg(e) {
  return (e && (e.message || e.toString())) || '未知错误';
}

function extOf(name) {
  const m = String(name || '').match(/\.([a-z0-9]+)$/i);
  return m ? m[1].toLowerCase() : '';
}

function fmtDate(ts) {
  const d = new Date(ts || Date.now());
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

function fmtSize(n) {
  const x = Number(n) || 0;
  if (x < 1024) return x + ' B';
  if (x < 1024 * 1024) return (x / 1024).toFixed(1) + ' KB';
  return (x / 1024 / 1024).toFixed(1) + ' MB';
}

function safeBaseName(name) {
  return String(name || '编目表').replace(/\.[^.]+$/, '').replace(/[\\/:*?"<>|]+/g, '_');
}

function debounce(fn, ms) {
  let t = 0;
  return function () {
    const args = arguments;
    clearTimeout(t);
    t = setTimeout(() => fn.apply(null, args), ms);
  };
}

function boolAttr(v) { return v ? ' checked' : ''; }

function iconSvg(name) {
  const paths = {
    upload: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m17 8-5-5-5 5"/><path d="M12 3v12"/>',
    search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
    book: '<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/>',
  };
  return '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + (paths[name] || '') + '</svg>';
}

// ---------------------------------------------------------------- 状态

const S = {
  bound: false,
  initialized: false,
  screen: 'home',              // home | import | batch | match | review
  mode: '',                    // import | batch
  source: null,                // { kind, fileName, buffer, sheets, sheetIndex, rows, headerRow, mapping, headers }
  batchTemplate: null,         // 批量导入时可选的自定义编审表模板
  entries: [],
  current: -1,
  matching: false,
  onlyUnmatched: false,
  recent: [],
  tasks: [],
  taskId: '',
  taskCreatedAt: 0,
  taskStep: 'match',
  category: '',
  saveTimer: 0,
  saving: false,
  savedAt: 0,
  sourceDirty: false,
  table: { fixed: 2, widths: [] },
  matchingRun: 0,
  thumbCache: new Map(),
  manifestCache: new Map(),
  recordCache: new Map(),
  metaCache: new Map(),
  viewer: {
    seq: 0,
    pages: [],
    index: 0,
    volumeId: '',
    volumes: [],
    volIndex: -1,
    manifest: null,
    quality: 'normal',
    zoom: 1,
    fitMode: 'page',
    baseScale: 1,
    panX: 0,
    panY: 0,
    naturalW: 0,
    naturalH: 0,
    currentUrl: '',
    imgCache: new Map(),
    imgInflight: new Map(),
    loading: false,
    error: '',
    drag: null,
  },
  metaOpen: true,
  measure: {
    open: false,
    mode: '',                  // calibrate | rect | line
    knownCm: 1,
    pxPerCm: 0,
    draw: null,
    start: null,
    result: null,
    pointerId: 0,
  },
  ai: {
    open: false,
    busy: false,
    history: {},
    contextEntry: -1,
    pos: null,
    drag: null,
  },
  searchTarget: -1,
  searchItems: [],
};

// ---------------------------------------------------------------- 网络与图片

async function najFetchText(url, timeoutSecs, maxAttempts) {
  if (!isTauri) {
    throw new Error('浏览器调试版无法直连国立公文书馆（原站不返回 CORS 头）。请使用 Windows 桌面版或 HarmonyOS 平板版。');
  }
  const resp = await invoke('naj_fetch', {
    url,
    timeoutSecs: timeoutSecs || 25,
    maxAttempts: maxAttempts || 2,
  });
  if (!resp) throw new Error('原站没有返回内容');
  if (resp.status && resp.status >= 400) throw new Error('原站返回 HTTP ' + resp.status);
  const body = resp.body || (typeof resp === 'string' ? resp : '');
  if (!body) throw new Error('原站返回空响应');
  return { text: String(body), truncated: !!resp.truncated, status: resp.status || 200, url: resp.url || url };
}

async function fetchJson(url) {
  const { text } = await najFetchText(url, 25, 2);
  let data = null;
  try { data = JSON.parse(text); } catch (_) { throw new Error('原站返回的不是有效 JSON'); }
  return data;
}

async function najImageData(url) {
  if (!url) throw new Error('图像地址为空');
  if (!isTauri) {
    // 浏览器调试：直接给 URL；原站图像通常允许 <img> 跨域显示（只读）
    return { dataUrl: url, direct: true };
  }
  const r = await invoke('naj_reader_image', { url });
  if (!r || !r.data_url) throw new Error((r && r.error) || '取图失败');
  return { dataUrl: r.data_url, direct: false, bytes: r.bytes || 0 };
}

function fetchManifest(volumeId, force) {
  const key = String(volumeId || '');
  if (!key) return Promise.reject(new Error('册 ID 为空'));
  if (!force && S.manifestCache.has(key)) return S.manifestCache.get(key);
  const p = (async () => {
    const { text } = await najFetchText(manifestUrl(key), 25, 2);
    const trimmed = text.trimStart();
    if (trimmed.charAt(0) !== '{') throw new Error('图像清单不是 JSON（原件可能未公开图像）');
    const man = parseManifest(trimmed);
    if (!man || !man.pageCount) throw new Error('图像清单中没有可显示的页');
    return man;
  })();
  S.manifestCache.set(key, p);
  p.catch(() => S.manifestCache.delete(key));
  return p;
}

async function fetchRecord(level, id) {
  const key = level + '/' + id;
  if (S.recordCache.has(key)) return S.recordCache.get(key);
  const p = (async () => {
    const data = await fetchJson(buildRecordUrl(level, id));
    const rec = parseRecordJson(data);
    if (!rec) throw new Error('馆藏详情为空');
    return rec;
  })();
  S.recordCache.set(key, p);
  p.catch(() => S.recordCache.delete(key));
  return p;
}

function recordToItem(rec, fallbackTitle) {
  if (!rec) return null;
  return {
    level: rec.level,
    id: rec.id,
    title: rec.title || fallbackTitle || '',
    url: rec.pageUrl || (NAJ_ORIGIN + '/' + rec.level + '/' + rec.id),
    kind: rec.levelName || '',
    fields: (rec.pairs || []).map((x) => ({ label: x.label, value: x.value })),
    hierarchy: [],
    hasImage: !!rec.iiifManifest || ['file', 'item'].indexOf(rec.level) >= 0,
    record: rec,
  };
}

// ---------------------------------------------------------------- 屏幕切换

function emitReviewState() {
  try {
    window.dispatchEvent(new CustomEvent('naj-review-state', { detail: reviewShellState() }));
  } catch (_) { /* 忽略 */ }
}

/** 顶部灵动岛用：编审工作台是否打开/最小化 */
export function reviewShellState() {
  const open = S.screen === 'review' && !!S.taskId;
  const view = document.getElementById('view-najreview');
  const active = !!(view && view.classList.contains('active'));
  return {
    open,
    active: open && active,
    minimized: open && !active,
    title: open ? currentTaskTitle() : '',
  };
}

/** 从灵动岛「主页面」/幽灵回到主界面，保留编审任务 */
export function minimizeReview() {
  if (S.screen !== 'review') return;
  queueSave(80);
  document.getElementById('app')?.classList.remove('nrv-immersive');
  if (location.hash !== '#/wb') location.hash = '#/wb';
  emitReviewState();
  setTimeout(emitReviewState, 80);
}

/** 从灵动岛「编审台」恢复编审工作台 */
export function resumeReview() {
  if (S.screen !== 'review') return false;
  document.getElementById('app')?.classList.add('nrv-immersive');
  if (location.hash !== '#/najreview') location.hash = '#/najreview';
  emitReviewState();
  setTimeout(() => {
    syncBooksBounds();
    layoutViewer();
    emitReviewState();
  }, 80);
  return true;
}

function showScreen(name) {
  S.screen = name;
  ['Home', 'Import', 'Batch', 'Match', 'Review'].forEach((x) => {
    const el = $('#nrv' + x);
    if (!el) return;
    el.hidden = x.toLowerCase() !== name;
  });
  const root = $('#view-najreview');
  if (root) root.classList.toggle('is-reviewing', name === 'review');
  const app = document.getElementById('app');
  if (app) app.classList.toggle('nrv-immersive', name === 'review');
  if (name === 'home') renderRecent();
  if (name === 'review') setTimeout(layoutViewer, 30);
  emitReviewState();
}

async function waitForPendingSave() {
  let n = 0;
  while (S.saving && n++ < 100) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function backHome() {
  if (S.matching) S.matching = false;
  S.matchingRun++;
  await waitForPendingSave();
  await saveNow(true);
  S.taskId = '';
  S.taskCreatedAt = 0;
  S.taskStep = 'match';
  S.category = '';
  S.savedAt = 0;
  S.table = { fixed: 2, widths: [] };
  S.entries = [];
  S.source = null;
  S.current = -1;
  showScreen('home');
  refreshRecentTasks();
}

// ---------------------------------------------------------------- 持久化 / 最近任务

function newTaskId() {
  return 'nrv_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
}

function formatClock(ts) {
  const d = new Date(ts || Date.now());
  const p = (n) => String(n).padStart(2, '0');
  return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

function currentTaskTitle() {
  const src = S.source || {};
  if (src.fileName) return src.fileName;
  return '批量书目 ' + fmtDate(S.taskCreatedAt || Date.now());
}

function sourceInfoOf() {
  const src = S.source || {};
  return {
    kind: src.kind || '',
    fileName: src.fileName || '',
    size: src.size || 0,
    sheetIndex: src.sheetIndex == null ? 0 : src.sheetIndex,
    headerRow: src.headerRow == null ? 0 : src.headerRow,
    mapping: src.mapping ? { ...src.mapping } : {},
    headers: Array.isArray(src.headers) ? src.headers.slice() : [],
  };
}

function sourcePayloadOf() {
  const src = S.source || {};
  return {
    kind: src.kind || '',
    buffer: src.buffer || null,
    text: src.text || '',
    rows: Array.isArray(src.rows) ? src.rows : null,
  };
}

function taskSnapshot() {
  return {
    id: S.taskId,
    title: currentTaskTitle(),
    category: S.category || '',
    mode: S.mode || 'import',
    step: S.taskStep || (S.screen === 'review' ? 'review' : 'match'),
    createdAt: S.taskCreatedAt || Date.now(),
    entries: S.entries,
    current: S.current,
    sourceInfo: sourceInfoOf(),
    table: { fixed: S.table.fixed || 0, widths: Array.isArray(S.table.widths) ? S.table.widths.slice() : [] },
    viewer: { index: S.viewer.index || 0 },
  };
}

function setSaveStateText(text, kind) {
  ['#nrvSaveState', '#nrvMatchSaveState'].forEach((sel) => {
    const el = $(sel);
    if (!el) return;
    el.textContent = text;
    el.className = 'nrv-save-state' + (kind ? ' ' + kind : '');
  });
}

function updateSaveState() {
  if (S.saving) { setSaveStateText('保存中…', 'saving'); return; }
  if (S.savedAt) { setSaveStateText('已保存 ' + formatClock(S.savedAt), 'saved'); return; }
  if (S.taskId) { setSaveStateText('待保存', 'dirty'); return; }
  setSaveStateText('未保存', '');
}

function ensureTaskId() {
  if (!S.taskId) {
    S.taskId = newTaskId();
    S.taskCreatedAt = Date.now();
    S.sourceDirty = true;
  }
  return S.taskId;
}

function updateCategoryTags() {
  ['#nrvTaskCategoryTag', '#nrvMatchCategory'].forEach((sel) => {
    const el = $(sel);
    if (el) el.textContent = S.category || '未分类';
  });
}

function editTaskCategory() {
  const v = window.prompt('设置本次编审任务的分类（可自定义）', S.category || '');
  if (v == null) return;
  S.category = String(v).trim().slice(0, 60);
  updateCategoryTags();
  const ci = $('#nrvCategoryInput'); if (ci) ci.value = S.category;
  const bc = $('#nrvBatchCategory'); if (bc) bc.value = S.category;
  queueSave(200);
  toast('任务分类已更新：' + (S.category || '未分类'), 'ok');
}

function beginNewTask() {
  S.taskId = newTaskId();
  S.taskCreatedAt = Date.now();
  S.taskStep = 'match';
  S.savedAt = 0;
  S.sourceDirty = true;
  const headers = (S.source && S.source.headers) || (S.entries[0] && S.entries[0].headers) || [];
  S.table = loadTablePrefs(headers);
  updateCategoryTags();
  updateSaveState();
}

async function saveNow(silent) {
  if (!S.taskId || !S.source || !S.entries.length) return false;
  if (S.saving) { queueSave(400); return false; }
  S.saving = true;
  updateSaveState();
  try {
    if (S.sourceDirty) {
      await saveReviewSource(S.taskId, sourcePayloadOf());
      S.sourceDirty = false;
    }
    await saveReviewTask(taskSnapshot());
    S.savedAt = Date.now();
    updateSaveState();
    if (!silent) toast('编审进度已保存', 'ok');
    return true;
  } catch (e) {
    console.warn('[naj-review] save task failed', e);
    setSaveStateText('保存失败', 'error');
    if (!silent) toast('保存失败：' + errMsg(e), 'err');
    return false;
  } finally {
    S.saving = false;
    if (S.savedAt) updateSaveState();
  }
}

function queueSave(delay) {
  if (!S.taskId || !S.source || !S.entries.length) return;
  clearTimeout(S.saveTimer);
  setSaveStateText('待保存', 'dirty');
  S.saveTimer = setTimeout(() => { saveNow(true); }, delay == null ? 700 : delay);
}

async function refreshRecentTasks() {
  try {
    S.tasks = await listReviewTasks();
  } catch (e) {
    console.warn('[naj-review] list tasks failed', e);
    S.tasks = [];
  }
  renderRecent();
}

function renderRecent() {
  const box = $('#nrvRecent');
  const list = $('#nrvRecentList');
  if (!box || !list) return;
  const rows = (S.tasks || []).slice(0, 8);
  if (!rows.length) { box.hidden = true; return; }
  box.hidden = false;
  list.innerHTML = rows.map((t) => {
    const total = (t.entries || []).length;
    const reviewed = (t.entries || []).filter((e) => e.reviewed).length;
    const stepLabel = t.step === 'review' ? '编审中' : '匹配核对';
    const date = t.updatedAt ? fmtDate(t.updatedAt) : '';
    return '<div class="nrv-recent-item" role="button" tabindex="0" data-nrv-recent-id="' + esc(t.id) + '" title="点击继续编审">'
      + '<span class="nrv-tag accent">' + esc(t.category || '未分类') + '</span>'
      + '<b style="font-weight:600;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' + esc(t.title || '未命名') + '</b>'
      + '<span class="nrv-hint">' + esc(stepLabel) + ' · 已审 ' + reviewed + ' / ' + total + ' · ' + esc(date) + '</span>'
      + '<button class="nrv-recent-del" type="button" data-nrv-recent-del="' + esc(t.id) + '" title="删除这条记录" aria-label="删除这条记录">×</button>'
      + '</div>';
  }).join('');
}

async function openRecentTask(id) {
  if (!id) return;
  if (S.matching) { S.matching = false; S.matchingRun++; }
  if (S.taskId && S.source && S.entries.length) { await waitForPendingSave(); await saveNow(true); }
  try {
    const task = await getReviewTask(id);
    if (!task) { toast('任务已不存在', 'err'); refreshRecentTasks(); return; }
    await restoreTask(task);
  } catch (e) {
    toast('恢复任务失败：' + errMsg(e), 'err');
    console.error('[naj-review] restore task', e);
  }
}

async function deleteRecentTask(id) {
  const task = (S.tasks || []).find((t) => t.id === id);
  const name = (task && (task.category || task.title)) || '这条编审任务';
  if (!window.confirm('确定删除「' + name + '」吗？\n删除后不可恢复。')) return;
  try {
    await deleteReviewTask(id);
    if (S.taskId === id) { S.taskId = ''; S.taskCreatedAt = 0; S.savedAt = 0; }
    toast('已删除该编审任务记录');
    await refreshRecentTasks();
  } catch (e) {
    toast('删除失败：' + errMsg(e), 'err');
  }
}

async function restoreTask(task) {
  const src = task.source || {};
  const info = task.sourceInfo || {};
  if (!src || !src.kind) throw new Error('任务文件内容已缺失');
  S.taskId = task.id;
  S.taskCreatedAt = task.createdAt || task.updatedAt || Date.now();
  S.taskStep = task.step === 'review' ? 'review' : 'match';
  S.category = task.category || '';
  S.mode = task.mode || 'import';
  S.entries = Array.isArray(task.entries) ? task.entries : [];
  S.current = Number(task.current) >= 0 ? Number(task.current) : 0;
  S.savedAt = task.updatedAt || 0;
  S.sourceDirty = false;
  S.source = {
    kind: src.kind,
    fileName: info.fileName || task.title || '',
    size: info.size || 0,
    buffer: src.buffer || null,
    text: src.text || '',
    rows: src.rows || null,
    sheetIndex: info.sheetIndex || 0,
    headerRow: info.headerRow || 0,
    mapping: info.mapping || {},
    headers: info.headers || [],
    model: null,
  };
  if (src.kind === 'xlsx') {
    if (!src.buffer) throw new Error('Excel 原文件缺失，无法继续编审');
    S.source.model = readXlsx(src.buffer);
    S.source.rows = sheetRowsOf(S.source.model, S.source.sheetIndex);
  } else if (src.kind === 'csv') {
    S.source.model = readCsv(src.text || '');
    S.source.rows = sheetRowsOf(S.source.model, 0);
  }
  const headers = S.source.headers.length ? S.source.headers : ((S.entries[0] && S.entries[0].headers) || []);
  S.table = normalizeTablePrefs(task.table, headers);
  updateCategoryTags();
  const ci = $('#nrvCategoryInput'); if (ci) ci.value = S.category || '';
  const bc = $('#nrvBatchCategory'); if (bc) bc.value = S.category || '';
  updateSaveState();
  if (task.step === 'review') {
    showScreen('review');
    renderBooks();
    activateEntry(S.current, { pageIndex: (task.viewer && task.viewer.index) || 0 });
  } else {
    showScreen('match');
    renderMatchAll();
  }
  toast('已恢复「' + (task.category || task.title || '编审任务') + '」', 'ok');
}

// ---------------------------------------------------------------- 文件读取

function setFileInfo(name, meta) {
  const info = $('#nrvFileInfo');
  const nm = $('#nrvFileName');
  const mt = $('#nrvFileMeta');
  const tag = $('#nrvImportTag');
  if (!info) return;
  info.hidden = false;
  if (nm) nm.textContent = name || '—';
  if (mt) mt.textContent = meta || '—';
  if (tag) tag.textContent = name ? '已选择' : '未选择文件';
}

function resetImportConfig() {
  const cfg = $('#nrvImportConfig');
  if (cfg) cfg.hidden = true;
  const info = $('#nrvFileInfo');
  if (info) info.hidden = true;
  const tag = $('#nrvImportTag');
  if (tag) tag.textContent = '未选择文件';
}

async function readTableFile(file) {
  const ext = extOf(file.name);
  if (ext === 'xls') {
    throw new Error('暂不直接读取旧版 .xls，请在 Excel 中另存为 .xlsx 后再导入。');
  }
  if (ext === 'xlsx') {
    const buffer = await file.arrayBuffer();
    const model = readXlsx(buffer);
    if (!model || !model.sheets || !model.sheets.length) throw new Error('表格中没有工作表');
    return { kind: 'xlsx', fileName: file.name, size: file.size, buffer, model };
  }
  if (ext === 'csv' || ext === 'tsv' || ext === 'txt') {
    const text = await file.text();
    const model = readCsv(text);
    return { kind: 'csv', fileName: file.name, size: file.size, text, model };
  }
  throw new Error('不支持的文件类型：.' + ext);
}

function sheetRowsOf(model, index) {
  const sh = model && model.sheets && model.sheets[index];
  return (sh && sh.rows) || [];
}

function buildColumnOptions(select, headers, selected, includeNone) {
  if (!select) return;
  const opts = [];
  if (includeNone) opts.push('<option value="-1">（无）</option>');
  headers.forEach((h, i) => {
    const label = normalizeText(String(h || '')).replace(/\s+/g, ' ').slice(0, 36) || ('第 ' + (i + 1) + ' 列');
    opts.push('<option value="' + i + '"' + (i === selected ? ' selected' : '') + '>' + (i + 1) + '. ' + esc(label) + '</option>');
  });
  select.innerHTML = opts.join('');
}

function guessSheetIndex(model) {
  let best = 0;
  let bestCount = -1;
  (model.sheets || []).forEach((sh, i) => {
    const rows = sh.rows || [];
    const h = detectHeaderRow(rows);
    const count = h && h.row >= 0 ? Object.keys(h.colMap || {}).length : 0;
    if (count > bestCount) { bestCount = count; best = i; }
  });
  return best;
}

function renderImportConfig() {
  if (!S.source || !S.source.model) return;
  const model = S.source.model;
  const cfg = $('#nrvImportConfig');
  if (cfg) cfg.hidden = false;

  const sheetSel = $('#nrvSheetSelect');
  sheetSel.innerHTML = (model.sheets || []).map((sh, i) => (
    '<option value="' + i + '"' + (i === S.source.sheetIndex ? ' selected' : '') + '>'
    + esc(sh.name || ('工作表 ' + (i + 1))) + '</option>'
  )).join('');

  const rows = sheetRowsOf(model, S.source.sheetIndex);
  const headerSel = $('#nrvHeaderSelect');
  const max = Math.min(rows.length, 40);
  const opts = [];
  for (let r = 0; r < max; r++) {
    const preview = (rows[r] || []).map((x) => normalizeText(x)).filter(Boolean).slice(0, 4).join(' / ');
    opts.push('<option value="' + r + '">第 ' + (r + 1) + ' 行' + (preview ? '：' + esc(preview.slice(0, 46)) : '') + '</option>');
  }
  headerSel.innerHTML = opts.join('');
  if (S.source.headerRow == null) {
    const h = detectHeaderRow(rows);
    S.source.headerRow = h && h.row >= 0 ? h.row : 0;
  }
  headerSel.value = String(S.source.headerRow);

  refreshMappingSelects();
}

function refreshMappingSelects() {
  if (!S.source || !S.source.model) return;
  const rows = sheetRowsOf(S.source.model, S.source.sheetIndex);
  const headerRow = Number(S.source.headerRow) || 0;
  const headers = rows[headerRow] || [];
  if (!S.source.mapping) S.source.mapping = detectCatalogColumns(rows, headerRow);
  const map = S.source.mapping;
  buildColumnOptions($('#nrvColTitle'), headers, map.title == null ? -1 : map.title, true);
  buildColumnOptions($('#nrvColCall'), headers, map.callNumber == null ? -1 : map.callNumber, true);
  buildColumnOptions($('#nrvColUrl'), headers, map.url == null ? -1 : map.url, true);

  const built = buildEntries(rows, headerRow, map, S.source.sheetIndex);
  const cnt = $('#nrvRowCount');
  if (cnt) cnt.textContent = built.entries.length + ' 条';
  const hint = $('#nrvImportHint');
  if (hint) {
    const missing = [];
    if (map.title == null) missing.push('书名');
    if (map.callNumber == null) missing.push('索书号');
    if (map.url == null) missing.push('馆藏 URL');
    hint.textContent = '将按原表条目顺序生成待审书目；可只靠书名、索书号、馆藏 URL 中的任意一项进行匹配。'
      + (missing.length ? ' 未识别：' + missing.join('、') + '（可在左侧手动指定列）' : '');
  }
}

async function onPickImportFile(file) {
  if (!file) return;
  try {
    const data = await readTableFile(file);
    S.mode = 'import';
    S.source = {
      kind: data.kind,
      fileName: data.fileName,
      size: data.size,
      buffer: data.buffer || null,
      text: data.text || '',
      model: data.model,
      sheetIndex: data.kind === 'xlsx' ? guessSheetIndex(data.model) : 0,
      headerRow: null,
      mapping: null,
      rows: [],
    };
    setFileInfo(file.name, fmtSize(file.size) + ' · ' + (data.kind === 'xlsx' ? 'Excel 工作簿' : 'CSV 文本'));
    renderImportConfig();
  } catch (e) {
    toast('读取表格失败：' + errMsg(e), 'err');
    console.error('[naj-review] read table', e);
  }
}

function buildFromImport() {
  if (!S.source || !S.source.model) { toast('请先选择表格文件', 'err'); return; }
  const rows = sheetRowsOf(S.source.model, S.source.sheetIndex);
  const headerRow = Number(S.source.headerRow) || 0;
  const mapping = Object.assign({}, S.source.mapping || {}, {
    title: Number($('#nrvColTitle').value),
    callNumber: Number($('#nrvColCall').value),
    url: Number($('#nrvColUrl').value),
  });
  if (mapping.title < 0) delete mapping.title;
  if (mapping.callNumber < 0) delete mapping.callNumber;
  if (mapping.url < 0) delete mapping.url;
  if (!Object.keys(mapping).length) { toast('至少指定書名、索書號、館藏 URL 中的一列', 'err'); return; }
  const built = buildEntries(rows, headerRow, mapping, S.source.sheetIndex);
  if (!built.entries.length) {
    toast('表头下没有找到书目内容（可能只有序号或还是空白模板）；请先填写書名/索書號/館藏URL 再导入。', 'err');
    return;
  }
  S.source.rows = rows;
  S.source.headerRow = headerRow;
  S.source.mapping = mapping;
  S.source.headers = built.headers;
  S.source.kind = S.source.kind || 'xlsx';
  S.source.fileName = S.source.fileName || '编目表';
  S.entries = built.entries.map((e) => ({
    ...e,
    originalCells: e.cells.slice(),
    confirmed: false,
    reviewed: false,
    status: 'pending',
    match: null,
  }));
  S.category = String($('#nrvCategoryInput')?.value || '').trim();
  beginNewTask();
  enterMatch();
}

function renderBatchTemplate() {
  const tpl = S.batchTemplate;
  const name = $('#nrvBatchTemplateName');
  const clear = $('#nrvBatchTemplateClear');
  const wrap = $('#nrvBatchTemplateHeaderWrap');
  const sel = $('#nrvBatchTemplateHeader');
  if (!tpl) {
    if (name) name.textContent = '未选择模板';
    if (clear) clear.hidden = true;
    if (wrap) wrap.hidden = true;
    if (sel) sel.innerHTML = '';
    return;
  }
  if (name) name.textContent = tpl.fileName + ' · ' + tpl.headers.length + ' 列';
  if (clear) clear.hidden = false;
  if (wrap) wrap.hidden = false;
  if (sel) {
    const rows = tpl.rows || [];
    const max = Math.min(rows.length, 40);
    const opts = [];
    for (let r = 0; r < max; r++) {
      const preview = (rows[r] || []).map((x) => normalizeText(x)).filter(Boolean).slice(0, 4).join(' / ');
      opts.push('<option value="' + r + '"' + (r === tpl.headerRow ? ' selected' : '') + '>第 ' + (r + 1) + ' 行' + (preview ? '：' + esc(preview.slice(0, 38)) : '') + '</option>');
    }
    sel.innerHTML = opts.join('');
  }
}

async function loadBatchTemplate(file) {
  if (!file) return;
  if (extOf(file.name) !== 'xlsx') throw new Error('编审表模板目前仅支持 .xlsx，请先把表格另存为 .xlsx。');
  const data = await readTableFile(file);
  const model = data.model;
  const sheetIndex = guessSheetIndex(model);
  const rows = sheetRowsOf(model, sheetIndex);
  const h = detectHeaderRow(rows);
  const headerRow = h && h.row >= 0 ? h.row : 0;
  const headers = (rows[headerRow] || []).map((x) => String(x == null ? '' : x));
  S.batchTemplate = {
    fileName: file.name,
    size: file.size,
    buffer: data.buffer,
    model,
    sheetIndex,
    headerRow,
    rows,
    headers,
    mapping: detectCatalogColumns(rows, headerRow),
  };
  renderBatchTemplate();
  toast('已添加编审表模板；可继续选择标题行', 'ok');
}

function clearBatchTemplate() {
  S.batchTemplate = null;
  renderBatchTemplate();
  const input = $('#nrvBatchTemplateInput');
  if (input) input.value = '';
  toast('已清除编审表模板');
}

function loadBatchFromText(text) {
  const lines = parseBatchText(text);
  if (!lines.length) { toast('没有解析到书目，请按「书名、索书号、URL」每行一条填写', 'err'); return; }
  const tpl = S.batchTemplate;
  const headers = tpl ? tpl.headers : ['書名', '索書號', '館藏URL'];
  const mapping = tpl ? tpl.mapping : { title: 0, callNumber: 1, url: 2 };
  const startRow = tpl ? (Number(tpl.headerRow) || 0) + 1 : 0;
  S.mode = 'batch';
  S.source = tpl ? {
    kind: 'xlsx',
    fileName: (tpl.fileName || '编审表模板').replace(/\.xlsx$/i, '') + '_批量编审',
    size: tpl.size || 0,
    buffer: tpl.buffer,
    model: tpl.model,
    sheetIndex: tpl.sheetIndex || 0,
    headerRow: tpl.headerRow || 0,
    mapping,
    rows: tpl.rows,
    headers,
    templateName: tpl.fileName,
  } : {
    kind: 'batch',
    fileName: '批量书目_' + fmtDate().replace(/-/g, ''),
    size: 0,
    buffer: null,
    model: null,
    sheetIndex: 0,
    headerRow: 0,
    mapping,
    rows: [],
    headers,
  };
  S.entries = lines.map((x, i) => {
    let cells;
    let originalCells;
    if (tpl) {
      const rowIndex = startRow + i;
      const sourceRow = arrayAt(tpl.rows, rowIndex);
      cells = headers.map((_, c) => String(sourceRow[c] == null ? '' : sourceRow[c]));
      originalCells = cells.slice();
      if (mapping.title != null && x.title) cells[mapping.title] = x.title;
      if (mapping.callNumber != null && x.callNumber) cells[mapping.callNumber] = x.callNumber;
      if (mapping.url != null && x.url) cells[mapping.url] = x.url;
    } else {
      cells = [x.title || '', x.callNumber || '', x.url || ''];
      originalCells = cells.slice();
    }
    return {
      id: 'b' + i,
      sheetIndex: tpl ? (tpl.sheetIndex || 0) : 0,
      rowIndex: tpl ? startRow + i : i,
      headers,
      cells,
      originalCells,
      values: { title: x.title || '', callNumber: x.callNumber || '', url: x.url || '' },
      confirmed: false,
      reviewed: false,
      status: 'pending',
      match: null,
    };
  });
  S.category = String($('#nrvBatchCategory')?.value || '').trim();
  beginNewTask();
  enterMatch();
}

function arrayAt(rows, i) {
  return (rows && rows[i]) || [];
}

// ---------------------------------------------------------------- 匹配核对

function enterMatch() {
  S.current = -1;
  S.taskStep = 'match';
  ensureTaskId();
  showScreen('match');
  renderMatchAll();
  queueSave(80);
  autoMatchAll();
}

function matchStatus(entry) {
  if (!entry.match) return entry.status === 'skipped' ? 'skipped' : 'low';
  if (entry.match.manual) return 'manual';
  return matchLevel(entry.match.score);
}

function matchTag(entry) {
  const st = matchStatus(entry);
  if (st === 'manual') return '<span class="nrv-tag ok">已手动替换</span>';
  if (st === 'high') return '<span class="nrv-tag ok">自动匹配 ' + (entry.match ? entry.match.score : 0) + '%</span>';
  if (st === 'medium') return '<span class="nrv-tag warn">待核对 ' + (entry.match ? entry.match.score : 0) + '%</span>';
  if (st === 'skipped') return '<span class="nrv-tag">已跳过</span>';
  return '<span class="nrv-tag warn">未匹配</span>';
}

function entryTitle(entry) {
  if (!entry) return '（空）';
  const t = entry.values && entry.values.title;
  if (t) return t;
  const c = entry.cells && entry.cells.find((x) => normalizeText(x));
  return c || '条目 ' + (entry.rowIndex + 1);
}

function renderMatchAll() {
  const list = $('#nrvMatchList');
  if (!list) return;
  const rows = S.entries.map((e, i) => ({ e, i })).filter((x) => {
    if (!S.onlyUnmatched) return true;
    const st = matchStatus(x.e);
    return st === 'low' || st === 'medium' || !x.e.match;
  });
  if (!rows.length) {
    list.innerHTML = '<div class="nrv-empty"><b>没有待核对的条目</b>可取消「只看未匹配」查看全部。</div>';
    updateMatchProgress();
    return;
  }
  list.innerHTML = rows.map(({ e, i }) => {
    const m = e.match || {};
    const item = m.item || {};
    const sum = itemSummary(item);
    return '<div class="nrv-mrow is-' + matchStatus(e) + '" data-nrv-row="' + i + '">'
      + '<div><span class="nrv-mrow-index">' + (i + 1) + '</span>'
      + '<h4>' + esc(entryTitle(e)) + '</h4>'
      + '<p>' + (e.values.callNumber ? '索書號：' + esc(e.values.callNumber) : '') + '</p>'
      + (e.values.url ? '<p class="call">' + esc(shortName(e.values.url, 54)) + '</p>' : '')
      + '</div>'
      + '<div class="nrv-arrow">→</div>'
      + '<div class="nrv-mrow-match">'
      + '<div class="nrv-thumb" data-nrv-thumb="' + i + '">图像</div>'
      + '<div class="tx"><h5>' + esc(item.title || (e.status === 'skipped' ? '（已跳过）' : '等待匹配…')) + '</h5>'
      + '<div class="meta">' + (sum.length ? sum.map(esc).join('<br>') : (item.url ? esc(item.url) : '尚未找到对应馆藏')) + '</div>'
      + '<div style="margin-top:5px;">' + matchTag(e) + '</div></div>'
      + '</div>'
      + '<div class="nrv-mrow-act">'
      + '<button class="nrv-btn sm" type="button" data-nrv-search="' + i + '">' + (e.match ? '重新检索' : '手动检索') + '</button>'
      + '<button class="nrv-btn sm' + (e.confirmed ? ' primary' : '') + '" type="button" data-nrv-confirm="' + i + '"' + (e.match ? '' : ' disabled') + '>' + (e.confirmed ? '已确认' : '确认') + '</button>'
      + '<button class="nrv-btn sm ghost" type="button" data-nrv-skip="' + i + '">' + (e.status === 'skipped' ? '取消跳过' : '跳过') + '</button>'
      + '</div>'
      + '</div>';
  }).join('');
  updateMatchProgress();
  observeThumbs();
}

function updateMatchProgress() {
  const total = S.entries.length;
  const done = S.entries.filter((e) => !!e.match).length;
  const confirmed = S.entries.filter((e) => e.confirmed).length;
  const failed = S.entries.filter((e) => e.status === 'error').length;
  const pct = total ? Math.round((done / total) * 100) : 0;
  const bar = $('#nrvMatchProgress');
  if (bar) bar.style.width = pct + '%';
  const pt = $('#nrvMatchProgressText');
  if (pt) pt.textContent = progressText(done, total, failed) + ' · 已确认 ' + confirmed;
  const c = $('#nrvMatchCount');
  if (c) c.textContent = confirmed + ' / ' + total;
  const sub = $('#nrvMatchSub');
  if (sub) sub.textContent = total
    ? '共 ' + total + ' 条；已匹配 ' + done + ' 条，已确认 ' + confirmed + ' 条。全部确认后进入编审。'
    : '没有待审条目。';
}

function observeThumbs() {
  const els = $$('#nrvMatchList .nrv-thumb[data-nrv-thumb]');
  if (!els.length) return;
  if (!('IntersectionObserver' in window)) { els.forEach(loadThumbEl); return; }
  const io = new IntersectionObserver((list) => {
    for (const it of list) {
      if (it.isIntersecting) {
        io.unobserve(it.target);
        loadThumbEl(it.target);
      }
    }
  }, { rootMargin: '140px' });
  els.forEach((el) => io.observe(el));
}

async function loadThumbEl(el) {
  if (!el || el.dataset.loaded) return;
  const idx = Number(el.getAttribute('data-nrv-thumb'));
  const e = S.entries[idx];
  if (!e || !e.match || !e.match.item) return;
  el.dataset.loaded = '1';
  try {
    const url = await thumbForItem(e.match.item);
    if (!url) { el.textContent = '无预览'; return; }
    el.innerHTML = '<img alt="" src="' + url + '">';
  } catch (_) {
    el.textContent = '无预览';
  }
}

async function thumbForItem(item) {
  if (!item || !item.id) return '';
  const key = item.level + '/' + item.id;
  if (S.thumbCache.has(key)) return S.thumbCache.get(key);
  const p = (async () => {
    let man = null;
    try { man = await fetchManifest(item.id); } catch (_) { man = null; }
    if (!man && item.level === 'file') {
      try {
        const { text } = await najFetchText(NAJ_ORIGIN + '/file/' + encodeURIComponent(item.id), 20, 1);
        const vols = parseVolumeListPage(text);
        const first = vols && vols.volumes && vols.volumes[0];
        if (first) man = await fetchManifest(first.id);
      } catch (_) { /* 忽略 */ }
    }
    if (!man || !man.canvases || !man.canvases[0]) return '';
    const u = thumbnailUrl(man.canvases[0], 220);
    if (!u) return '';
    const data = await najImageData(u);
    return data.dataUrl;
  })();
  S.thumbCache.set(key, p);
  p.catch(() => S.thumbCache.delete(key));
  return p;
}

async function matchEntry(entry) {
  if (!entry) return;
  entry.status = 'matching';
  try {
    const directUrl = normalizeText(entry.values.url || '');
    if (directUrl && /digital\.archives\.go\.jp/i.test(directUrl)) {
      const ref = parseNajRef(directUrl);
      if (ref) {
        try {
          const rec = await fetchRecord(ref.level, ref.id);
          const item = recordToItem(rec, entry.values.title);
          entry.match = { item, score: 100, reasons: ['按馆藏 URL 载入'], rec };
          entry.status = 'matched';
          return;
        } catch (_) {
          // 原站详情偶发 403/404 时，继续用书名/索书号检索兜底
        }
      }
    }
    const title = normalizeText(entry.values.title || '');
    const call = normalizeText(entry.values.callNumber || '');
    let items = [];
    try {
      if (title) items = await searchNaj(title, 'kw_title');
    } catch (e) {
      // 原站对超长/含特殊符号的关键词可能返回 400：退化为「全部」检索一次
      if (title) items = await searchNaj(title.replace(/[\r\n\t]/g, ' ').slice(0, 80), 'kw_all');
    }
    if (!items.length && call) items = await searchNaj(call, 'kw_id');
    if (!items.length && call) items = await searchNaj(call, 'kw_all');
    if (!items.length && title) {
      const cleaned = title.replace(/[〔〕\[\]【】]/g, '').replace(/\s+/g, ' ').trim();
      if (cleaned && cleaned !== title) items = await searchNaj(cleaned, 'kw_title');
    }
    if (!items.length) { entry.status = 'none'; entry.match = null; return; }
    const ranked = rankResults(entry, items, 8);
    const best = ranked[0];
    entry.match = { item: best.item, score: best.score, reasons: best.reasons || [] };
    entry.status = 'matched';
  } catch (e) {
    console.warn('[naj-review] match failed', entryTitle(entry), e);
    entry.status = 'error';
    entry.match = null;
    entry.error = errMsg(e);
  }
}

async function searchNaj(keyword, scope) {
  // 原站只接受 rows=20/50/100/200；rows=10 会直接返回 HTTP 400（实测）。
  const url = buildSearchUrl({ keyword, scope: scope || 'kw_title', rows: 20, page: 1 });
  const { text } = await najFetchText(url, 35, 2);
  const parsed = parseSearchPage(text);
  return (parsed.items || []).filter((it) => it && it.title);
}

async function autoMatchAll() {
  if (S.matching) return;
  S.taskStep = 'match';
  S.matching = true;
  const run = ++S.matchingRun;
  const queue = S.entries.slice();
  let cursor = 0;
  let done = 0;
  const total = queue.length;
  const bar = $('#nrvMatchProgress');
  if (bar) bar.style.width = '0%';
  const updateOne = (entry) => {
    const idx = S.entries.indexOf(entry);
    const row = document.querySelector('#nrvMatchList .nrv-mrow[data-nrv-row="' + idx + '"]');
    if (row) {
      // 简化：整页重绘代价可控（最多数百条）；只重绘当前行之外由观察器懒加载
      renderMatchAll();
    }
    updateMatchProgress();
  };
  async function worker() {
    while (cursor < total) {
      const entry = queue[cursor++];
      if (!S.matching || run !== S.matchingRun) return;
      if (entry.confirmed || (entry.match && entry.match.manual)) { done++; continue; }
      await matchEntry(entry);
      done++;
      updateOne(entry);
      await new Promise((r) => setTimeout(r, 120));
    }
  }
  try {
    await Promise.all([worker(), worker()]);
  } finally {
    S.matching = false;
    if (run === S.matchingRun) {
      renderMatchAll();
      updateMatchProgress();
      queueSave(120);
      if (S.screen === 'match') toast('匹配完成：' + progressText(S.entries.filter((e) => e.match).length, S.entries.length), 'ok');
    }
  }
}

function confirmAll() {
  if (!S.entries.length) return;
  const missing = S.entries.filter((e) => !e.match && e.status !== 'skipped');
  if (missing.length) {
    toast('还有 ' + missing.length + ' 条未匹配，请先手动检索或跳过。', 'err');
    S.onlyUnmatched = true;
    const cb = $('#nrvOnlyUnmatched');
    if (cb) cb.checked = true;
    renderMatchAll();
    return;
  }
  S.entries.forEach((e) => { if (e.match) e.confirmed = true; });
  updateMatchProgress();
  queueSave(80);
  startReview();
}

function startReview() {
  S.current = -1;
  S.taskStep = 'review';
  queueSave(80);
  S.ai.pos = null;
  S.ai.history = {};
  if (S.ai.open) toggleAi(false);
  const books = $('#nrvBooks');
  if (books) { books.classList.add('is-collapsed'); books.classList.remove('is-hover'); }
  showScreen('review');
  const first = S.entries.findIndex((e) => !e.reviewed);
  activateEntry(first >= 0 ? first : 0);
}

// ---------------------------------------------------------------- 入口绑定（初始化）

function bind() {
  if (S.bound) return;
  S.bound = true;

  $$('#nrvRoot [data-nrv-mode]').forEach((b) => {
    b.addEventListener('click', () => {
      const mode = b.getAttribute('data-nrv-mode');
      if (mode === 'import') {
        S.mode = 'import';
        S.source = null;
        resetImportConfig();
        showScreen('import');
      } else {
        S.mode = 'batch';
        showScreen('batch');
        const ta = $('#nrvBatchText');
        if (ta) setTimeout(() => ta.focus(), 60);
      }
    });
  });

  $$('#nrvRoot [data-nrv-home]').forEach((b) => b.addEventListener('click', backHome));
  $('#nrvImportDrop')?.addEventListener('click', () => $('#nrvFileInput')?.click());
  $('#nrvImportDrop')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('#nrvFileInput')?.click(); }
  });
  $('#nrvFileInput')?.addEventListener('change', (e) => {
    const f = e.target.files && e.target.files[0];
    if (f) onPickImportFile(f);
    e.target.value = '';
  });
  $('#nrvFileReplace')?.addEventListener('click', () => $('#nrvFileInput')?.click());

  // 拖拽
  const drop = $('#nrvImportDrop');
  if (drop) {
    ['dragenter', 'dragover'].forEach((ev) => drop.addEventListener(ev, (e) => {
      e.preventDefault(); drop.classList.add('is-over');
    }));
    ['dragleave', 'drop'].forEach((ev) => drop.addEventListener(ev, (e) => {
      e.preventDefault(); drop.classList.remove('is-over');
    }));
    drop.addEventListener('drop', (e) => {
      const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (f) onPickImportFile(f);
    });
  }

  $('#nrvSheetSelect')?.addEventListener('change', (e) => {
    S.source.sheetIndex = Number(e.target.value) || 0;
    S.source.headerRow = null;
    S.source.mapping = null;
    renderImportConfig();
  });
  $('#nrvHeaderSelect')?.addEventListener('change', (e) => {
    S.source.headerRow = Number(e.target.value) || 0;
    S.source.mapping = null;
    refreshMappingSelects();
  });
  ['#nrvColTitle', '#nrvColCall', '#nrvColUrl'].forEach((sel) => {
    $(sel)?.addEventListener('change', () => {
      const map = {};
      const t = Number($('#nrvColTitle').value);
      const c = Number($('#nrvColCall').value);
      const u = Number($('#nrvColUrl').value);
      if (t >= 0) map.title = t;
      if (c >= 0) map.callNumber = c;
      if (u >= 0) map.url = u;
      S.source.mapping = map;
      const built = buildEntries(sheetRowsOf(S.source.model, S.source.sheetIndex), Number(S.source.headerRow) || 0, map, S.source.sheetIndex);
      const cnt = $('#nrvRowCount');
      if (cnt) cnt.textContent = built.entries.length + ' 条';
    });
  });
  $('#nrvBuildEntries')?.addEventListener('click', buildFromImport);
  $('#nrvRecentList')?.addEventListener('click', (e) => {
    const del = e.target.closest('[data-nrv-recent-del]');
    if (del) { e.stopPropagation(); deleteRecentTask(del.getAttribute('data-nrv-recent-del')); return; }
    const item = e.target.closest('[data-nrv-recent-id]');
    if (item) openRecentTask(item.getAttribute('data-nrv-recent-id'));
  });
  $('#nrvRecentList')?.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const item = e.target.closest('[data-nrv-recent-id]');
    if (item) { e.preventDefault(); openRecentTask(item.getAttribute('data-nrv-recent-id')); }
  });

  // 批量
  $('#nrvBatchText')?.addEventListener('input', debounce(() => {
    const lines = parseBatchText($('#nrvBatchText').value);
    const c = $('#nrvBatchCount');
    if (c) c.textContent = lines.length + ' 条';
  }, 120));
  $('#nrvBatchBuild')?.addEventListener('click', () => loadBatchFromText($('#nrvBatchText')?.value || ''));
  $('#nrvBatchTemplateBtn')?.addEventListener('click', () => $('#nrvBatchTemplateInput')?.click());
  $('#nrvBatchTemplateInput')?.addEventListener('change', async (e) => {
    const f = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!f) return;
    try { await loadBatchTemplate(f); } catch (err) { toast('读取编审表模板失败：' + errMsg(err), 'err'); }
  });
  $('#nrvBatchTemplateClear')?.addEventListener('click', clearBatchTemplate);
  $('#nrvBatchTemplateHeader')?.addEventListener('change', (e) => {
    const tpl = S.batchTemplate;
    if (!tpl) return;
    const row = Number(e.target.value) || 0;
    tpl.headerRow = row;
    tpl.headers = (tpl.rows[row] || []).map((x) => String(x == null ? '' : x));
    tpl.mapping = detectCatalogColumns(tpl.rows, row);
    const name = $('#nrvBatchTemplateName');
    if (name) name.textContent = tpl.fileName + ' · ' + tpl.headers.length + ' 列';
    toast('标题行：第 ' + (row + 1) + ' 行');
  });
  $('#nrvBatchFileBtn')?.addEventListener('click', () => $('#nrvBatchFileInput')?.click());
  $('#nrvBatchFileInput')?.addEventListener('change', async (e) => {
    const f = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!f) return;
    try {
      const data = await readTableFile(f);
      if (data.kind === 'xlsx') {
        const sheetIndex = guessSheetIndex(data.model);
        const rows = sheetRowsOf(data.model, sheetIndex);
        const h = detectHeaderRow(rows);
        const headerRow = h && h.row >= 0 ? h.row : 0;
        const mapping = detectCatalogColumns(rows, headerRow);
        const built = buildEntries(rows, headerRow, mapping, sheetIndex);
        if (!built.entries.length) throw new Error('没有找到书目数据行');
        S.mode = 'batch';
        S.source = {
          kind: 'batch', fileName: f.name, size: f.size, buffer: null, model: null,
          sheetIndex: 0, headerRow: 0, mapping: { title: 0, callNumber: 1, url: 2 }, rows: [], headers: ['書名', '索書號', '館藏URL'],
        };
        S.entries = built.entries.map((x) => {
          const cells = [
            x.values.title || '',
            x.values.callNumber || '',
            x.values.url || '',
          ];
          return {
            id: x.id, sheetIndex: 0, rowIndex: x.rowIndex, headers: S.source.headers,
            cells, originalCells: cells.slice(),
            values: { title: cells[0], callNumber: cells[1], url: cells[2] },
            confirmed: false, reviewed: false, status: 'pending', match: null,
          };
        });
        S.category = String($('#nrvBatchCategory')?.value || '').trim();
        beginNewTask();
        enterMatch();
      } else {
        const text = data.text || '';
        $('#nrvBatchText').value = text;
        loadBatchFromText(text);
      }
    } catch (err) {
      toast('导入失败：' + errMsg(err), 'err');
    }
  });

  // 匹配
  $('#nrvMatchBack')?.addEventListener('click', () => showScreen(S.mode === 'batch' ? 'batch' : 'import'));
  $('#nrvRematch')?.addEventListener('click', () => {
    if (S.matching) return;
    S.entries.forEach((e) => {
      if (!e.match || !e.match.manual) { e.match = null; e.confirmed = false; e.status = 'pending'; }
    });
    renderMatchAll();
    autoMatchAll();
  });
  $('#nrvConfirmAll')?.addEventListener('click', confirmAll);
  $('#nrvOnlyUnmatched')?.addEventListener('change', (e) => {
    S.onlyUnmatched = !!e.target.checked;
    renderMatchAll();
  });
  $('#nrvMatchList')?.addEventListener('click', (e) => {
    const searchBtn = e.target.closest('[data-nrv-search]');
    if (searchBtn) { openSearch(Number(searchBtn.getAttribute('data-nrv-search'))); return; }
    const confirmBtn = e.target.closest('[data-nrv-confirm]');
    if (confirmBtn) {
      const i = Number(confirmBtn.getAttribute('data-nrv-confirm'));
      const entry = S.entries[i];
      if (entry && entry.match) { entry.confirmed = !entry.confirmed; renderMatchAll(); }
      return;
    }
    const skipBtn = e.target.closest('[data-nrv-skip]');
    if (skipBtn) {
      const i = Number(skipBtn.getAttribute('data-nrv-skip'));
      const entry = S.entries[i];
      if (!entry) return;
      if (entry.status === 'skipped') { entry.status = 'pending'; }
      else { entry.status = 'skipped'; entry.match = null; entry.confirmed = false; }
      renderMatchAll();
    }
  });

  bindReview();
  bindSearch();
  bindAi();
}

/**
 * 初始化编审台。由 app.js 在进入 #/najreview 时调用；
 * 重复调用安全（只绑定一次）。
 */
export function initNajReview() {
  if (S.initialized) {
    if (S.screen === 'review') {
      document.getElementById('app')?.classList.add('nrv-immersive');
      setTimeout(() => { syncBooksBounds(); layoutViewer(); emitReviewState(); }, 80);
    }
    refreshRecentTasks();
    emitReviewState();
    return;
  }
  S.initialized = true;
  bind();
  refreshRecentTasks();
  window.addEventListener('hashchange', () => {
    if (location.hash.indexOf('najreview') < 0) {
      document.getElementById('app')?.classList.remove('nrv-immersive');
      if (S.taskId && S.source && S.entries.length) saveNow(true);
    }
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && S.taskId && S.source && S.entries.length) saveNow(true);
  });
  window.addEventListener('beforeunload', () => {
    if (S.taskId && S.source && S.entries.length) saveNow(true);
  });
}

// ---------------------------------------------------------------- 编审工作台：书目栏 / 顶栏

function updateReviewHead() {
  const e = S.entries[S.current];
  const total = S.entries.length;
  const reviewed = S.entries.filter((x) => x.reviewed).length;
  const t = $('#nrvRvTitle');
  const sub = $('#nrvRvSub');
  const pos = $('#nrvRvPos');
  const rev = $('#nrvRvReviewed');
  if (t) t.textContent = e ? entryTitle(e) : '—';
  if (sub) {
    const bits = [];
    if (e && e.values.callNumber) bits.push('索書號 ' + e.values.callNumber);
    if (e && e.match && e.match.item && e.match.item.title) bits.push(e.match.item.title);
    if (e && e.values.url) bits.push(shortName(e.values.url, 72));
    sub.textContent = bits.join(' · ') || '国立公文书馆馆藏';
  }
  if (pos) pos.textContent = (S.current >= 0 ? S.current + 1 : 0) + ' / ' + total;
  if (rev) rev.textContent = '已审 ' + reviewed;
  const bc = $('#nrvBooksCount');
  if (bc) bc.textContent = total + ' 条';
  const bp = $('#nrvBooksProgress');
  if (bp) bp.style.width = (total ? Math.round((reviewed / total) * 100) : 0) + '%';
}

function renderBooks() {
  const box = $('#nrvBooksList');
  if (!box) return;
  box.innerHTML = S.entries.map((e, i) => (
    '<button class="nrv-book-item' + (i === S.current ? ' on' : '') + (e.reviewed ? ' reviewed' : '') + '" type="button" data-nrv-book="' + i + '">'
    + '<span class="nrv-book-check" data-nrv-book-check="' + i + '" title="标记已审">✓</span>'
    + '<span class="nrv-book-tx"><b>' + esc(entryTitle(e)) + '</b>'
    + '<span class="nrv-book-sub' + (e.reviewed ? ' reviewed' : '') + '">' + (e.reviewed ? '已审 · ' : '待审 · ')
    + esc(e.values.callNumber || (e.match && e.match.item && e.match.item.title) || '—') + '</span></span>'
    + '<span class="nrv-book-no">' + (i + 1) + '</span>'
    + '</button>'
  )).join('');
  const rail = $('#nrvBooksRail');
  if (rail) {
    rail.innerHTML = S.entries.map((e, i) => (
      '<button type="button" class="nrv-rail-no' + (i === S.current ? ' on' : '') + (e.reviewed ? ' done' : '') + '" data-nrv-rail="' + i + '" title="' + esc(entryTitle(e)) + '">' + (i + 1) + '</button>'
    )).join('');
  }
  updateReviewHead();
  syncBooksBounds();
  const active = box.querySelector('.nrv-book-item.on');
  if (active && active.scrollIntoView) {
    try { active.scrollIntoView({ block: 'nearest' }); } catch (_) { /* 忽略 */ }
  }
}

function activateEntry(index, opts) {
  if (index < 0 || index >= S.entries.length) return;
  S.current = index;
  const e = S.entries[index];
  renderBooks();
  updateReviewHead();
  renderTable();
  loadMetadata(e);
  loadViewer(e, opts && opts.pageIndex);
  const ai = S.ai.history[index];
  if (!ai) S.ai.history[index] = [];
  renderAiHistory();
  queueSave(350);
}

function markReviewed(index) {
  const i = index == null ? S.current : index;
  const e = S.entries[i];
  if (!e) return;
  e.reviewed = !e.reviewed;
  renderBooks();
  updateReviewHead();
  if (e.reviewed) toast('已标记为已审', 'ok');
  queueSave(200);
}

function bindReview() {
  const books = $('#nrvBooks');
  if (books) {
    // 默认收起，鼠标移入即展开、移出即收起；不再提供展开/收起按钮。
    books.addEventListener('mouseenter', () => {
      if (books.classList.contains('is-collapsed')) books.classList.add('is-hover');
    });
    books.addEventListener('mouseleave', () => {
      if (books.classList.contains('is-collapsed')) books.classList.remove('is-hover');
    });
  }
  $('#nrvBooksList')?.addEventListener('click', (e) => {
    const check = e.target.closest('[data-nrv-book-check]');
    if (check) {
      e.preventDefault();
      e.stopPropagation();
      markReviewed(Number(check.getAttribute('data-nrv-book-check')));
      return;
    }
    const b = e.target.closest('[data-nrv-book]');
    if (b) activateEntry(Number(b.getAttribute('data-nrv-book')));
  });

  $('#nrvRvBack')?.addEventListener('click', () => {
    S.viewer.seq++;
    queueSave(60);
    showScreen('match');
    renderMatchAll();
  });
  $('#nrvCloseReview')?.addEventListener('click', () => {
    S.viewer.seq++;
    // 完成编审/保存后退出：直接回编审系统主界面，并保留最近任务
    backHome();
  });
  $('#nrvTableMark')?.addEventListener('click', () => markReviewed());
  $('#nrvMetaBtn')?.addEventListener('click', () => toggleMeta());
  $('#nrvMetaClose')?.addEventListener('click', () => toggleMeta(false));
  $('#nrvExportBtn')?.addEventListener('click', exportReview);
  $('#nrvTaskCategoryTag')?.addEventListener('click', editTaskCategory);
  $('#nrvMatchCategory')?.addEventListener('click', editTaskCategory);
  $('#nrvSaveNow')?.addEventListener('click', () => saveNow(false));
  $('#nrvMatchSaveNow')?.addEventListener('click', () => saveNow(false));
  $('#nrvTableAiCat')?.addEventListener('click', aiFillCategory);

  $('#nrvPrev')?.addEventListener('click', () => stepPage(-1));
  $('#nrvNext')?.addEventListener('click', () => stepPage(1));
  $('#nrvPageInput')?.addEventListener('change', (e) => {
    const n = Math.max(1, Math.min(S.viewer.pages.length || 1, Number(e.target.value) || 1));
    showPage(n - 1);
  });
  $('#nrvZoomIn')?.addEventListener('click', () => { S.viewer.zoom = Math.min(8, S.viewer.zoom * 1.22); applyTransform(); });
  $('#nrvZoomOut')?.addEventListener('click', () => { S.viewer.zoom = Math.max(0.1, S.viewer.zoom / 1.22); applyTransform(); });
  $('#nrvZoomLabel')?.addEventListener('click', () => { S.viewer.zoom = 1; S.viewer.panX = 0; S.viewer.panY = 0; applyTransform(); });
  $('#nrvFitWidth')?.addEventListener('click', () => { S.viewer.fitMode = 'width'; S.viewer.zoom = 1; S.viewer.panX = 0; S.viewer.panY = 0; layoutViewer(true); });
  $('#nrvFitPage')?.addEventListener('click', () => { S.viewer.fitMode = 'page'; S.viewer.zoom = 1; S.viewer.panX = 0; S.viewer.panY = 0; layoutViewer(true); });
  $('#nrvHi')?.addEventListener('click', () => {
    S.viewer.quality = S.viewer.quality === 'high' ? 'normal' : 'high';
    const b = $('#nrvHi');
    if (b) { b.classList.toggle('on', S.viewer.quality === 'high'); b.textContent = S.viewer.quality === 'high' ? '标准' : '高清'; }
    showPage(S.viewer.index, true);
  });
  $('#nrvVol')?.addEventListener('change', (e) => {
    const idx = Number(e.target.value);
    const v = S.viewer.volumes[idx];
    if (!v) return;
    S.viewer.volIndex = idx;
    S.viewer.zoom = 1; S.viewer.panX = 0; S.viewer.panY = 0;
    openVolume(v.id, ++S.viewer.seq).catch((err) => {
      setStageState('无法读取该册图像：' + errMsg(err), false);
    });
  });

  bindStage();
  bindMeasure();
  bindTableResize();
}

// ---------------------------------------------------------------- 编审工作台：表格

function categoryColumn() {
  if (!S.source) return -1;
  if (S.source.mapping && S.source.mapping.category != null) return S.source.mapping.category;
  const hs = (S.entries[S.current] && S.entries[S.current].headers) || [];
  for (let i = 0; i < hs.length; i++) {
    if (/類目|类目|分類|分类/.test(String(hs[i] || ''))) return i;
  }
  return -1;
}

function isHeaderCat(text) {
  return /類目|类目|分類|分类/.test(String(text || ''));
}

function colLetter(i) {
  let n = Number(i) + 1;
  let s = '';
  while (n > 0) {
    const m = (n - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

function tablePrefsKey(headers) {
  const s = (headers || []).join('\u0001');
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return 'kanseki_naj_review_table_v1_' + (h >>> 0).toString(36);
}

function defaultColumnWidth(header) {
  const label = normalizeText(String(header || '')).replace(/\n+/g, ' ');
  if (/序號|序号/.test(label)) return 78;
  if (/類目|类目|分類|分类/.test(label)) return 150;
  if (/書名|书名|題名|题名/.test(label)) return 210;
  if (/版本/.test(label)) return 260;
  if (/版式/.test(label)) return 300;
  if (/附|注|備|备/.test(label)) return 240;
  return Math.max(130, Math.min(300, 100 + Math.min(28, label.length) * 5));
}

function normalizeTablePrefs(pref, headers) {
  const hs = headers || [];
  const n = hs.length;
  if (!n) return { fixed: 0, widths: [] };
  let widths = [];
  if (pref && Array.isArray(pref.widths) && pref.widths.length === n) {
    widths = pref.widths.map((w) => Math.max(70, Math.min(620, Number(w) || 0)) || defaultColumnWidth(''));
  }
  if (!widths.length) widths = hs.map(defaultColumnWidth);
  const fixed = Math.max(0, Math.min(8, n, pref && pref.fixed != null ? Number(pref.fixed) : 2));
  return { fixed, widths };
}

function loadTablePrefs(headers) {
  try {
    const raw = localStorage.getItem(tablePrefsKey(headers));
    if (raw) return normalizeTablePrefs(JSON.parse(raw), headers);
  } catch (_) { /* 忽略 */ }
  return normalizeTablePrefs(null, headers);
}

function saveTablePrefs() {
  const e = S.entries[S.current];
  const headers = (e && e.headers) || [];
  if (!headers.length) return;
  try { localStorage.setItem(tablePrefsKey(headers), JSON.stringify(S.table)); } catch (_) { /* 忽略 */ }
  queueSave(400);
}

function syncFixedOffsets() {
  const head = $('#nrvTableHead');
  const body = $('#nrvTableBody');
  if (!head || !body) return;
  const ths = Array.from(head.querySelectorAll('th[data-col]'));
  const fixed = Math.min(S.table.fixed, ths.length);
  let left = 0;
  for (let i = 0; i < fixed; i++) {
    const th = ths[i];
    if (!th) break;
    // 以实际渲染宽度计算，避免列宽被拉伸/压缩后固定列 left 偏移错位
    const w = th.getBoundingClientRect().width;
    th.style.left = left + 'px';
    const td = body.querySelector('td[data-col="' + i + '"]');
    if (td) td.style.left = left + 'px';
    left += w;
  }
}

function applyTableMetrics() {
  const e = S.entries[S.current];
  if (!e) return;
  const widths = S.table.widths;
  const table = document.querySelector('#nrvTableScroll .nrv-edit-table');
  const cols = document.querySelectorAll('#nrvTableCols col');
  if (!table) return;
  let sum = 0;
  for (let i = 0; i < widths.length; i++) {
    sum += widths[i];
    if (cols[i]) cols[i].style.width = widths[i] + 'px';
  }
  const scroller = $('#nrvTableScroll');
  const minW = scroller ? scroller.clientWidth : 0;
  table.style.width = Math.max(sum, minW) + 'px';
  // 等浏览器完成列宽布局后，再按实际像素同步固定列偏移
  requestAnimationFrame(() => syncFixedOffsets());
  syncFixedOffsets();
}

function renderTable() {
  const e = S.entries[S.current];
  const head = $('#nrvTableHead');
  const body = $('#nrvTableBody');
  if (!head || !body) return;
  if (!e) {
    head.innerHTML = '';
    body.innerHTML = '';
    return;
  }
  const catCol = categoryColumn();
  const headers = (e.headers && e.headers.length) ? e.headers : (e.cells || []).map((_, i) => '字段 ' + (i + 1));
  S.table = normalizeTablePrefs(S.table, headers);
  const widths = S.table.widths;
  const fixed = Math.min(S.table.fixed, headers.length);
  const colgroup = $('#nrvTableCols');
  if (colgroup) colgroup.innerHTML = widths.map((w) => '<col style="width:' + w + 'px">').join('');
  const lefts = [];
  let left = 0;
  for (let i = 0; i < headers.length; i++) {
    lefts[i] = left;
    if (i < fixed) left += widths[i];
  }
  head.innerHTML = '<tr>' + headers.map((h, i) => {
    const label = normalizeText(String(h || '')).replace(/\n+/g, ' ');
    const fx = i < fixed ? ' nrv-fixed-col' : '';
    return '<th class="' + fx.trim() + '" data-col="' + i + '"' + (i < fixed ? ' style="left:' + lefts[i] + 'px"' : '') + ' title="' + esc(String(h || '')) + '">'
      + '<span class="col-letter">' + colLetter(i) + '</span><span class="col-no">' + (i + 1) + '</span><span class="col-name">' + esc(label || ('字段 ' + (i + 1))) + '</span>'
      + '<span class="col-resizer" data-col-resize="' + i + '" title="拖动调整列宽"></span></th>';
  }).join('') + '</tr>';
  body.innerHTML = '<tr>' + (e.cells || []).map((v, i) => {
    const changed = String(v || '') !== String((e.originalCells || [])[i] || '');
    const fx = i < fixed ? ' nrv-fixed-col' : '';
    return '<td class="' + (changed ? 'changed ' : '') + (i === catCol ? 'cat-cell ' : '') + fx.trim() + '" data-col="' + i + '"' + (i < fixed ? ' style="left:' + lefts[i] + 'px"' : '') + '>'
      + '<textarea spellcheck="false" data-nrv-cell="' + i + '" aria-label="第 ' + (i + 1) + ' 列">' + esc(v || '') + '</textarea>'
      + '</td>';
  }).join('') + '</tr>';
  const fixedSel = $('#nrvFixedCols');
  if (fixedSel) {
    const max = Math.min(headers.length, 8);
    fixedSel.innerHTML = Array.from({ length: max + 1 }, (_, i) => '<option value="' + i + '"' + (i === fixed ? ' selected' : '') + '>' + i + '</option>').join('');
  }
  applyTableMetrics();
  const dirty = $('#nrvTableDirty');
  if (dirty) {
    const any = (e.cells || []).some((v, i) => String(v || '') !== String((e.originalCells || [])[i] || ''));
    dirty.textContent = any ? '已修改' : '未修改';
    dirty.className = 'nrv-tag' + (any ? ' warn' : '');
  }
  const status = $('#nrvTableStatus');
  if (status) status.textContent = '修改单元格后导出，原表样式不变。';
  updateReviewHead();
}

function syncFieldValue(entry, col) {
  if (!S.source || !S.source.mapping) return;
  for (const [key, c] of Object.entries(S.source.mapping)) {
    if (Number(c) === Number(col)) {
      entry.values[key] = entry.cells[col] || '';
      return;
    }
  }
}

function onTableCellInput(ta) {
  const e = S.entries[S.current];
  if (!e || !ta) return;
  const col = Number(ta.getAttribute('data-nrv-cell'));
  e.cells[col] = ta.value;
  syncFieldValue(e, col);
  const td = ta.closest('td');
  const changed = String(ta.value) !== String((e.originalCells || [])[col] || '');
  if (td) td.classList.toggle('changed', changed);
  const dirty = $('#nrvTableDirty');
  if (dirty) {
    const any = e.cells.some((v, i) => String(v || '') !== String((e.originalCells || [])[i] || ''));
    dirty.textContent = any ? '已修改' : '未修改';
    dirty.className = 'nrv-tag' + (any ? ' warn' : '');
  }
  const status = $('#nrvTableStatus');
  if (status) status.textContent = '正在编辑第 ' + (col + 1) + ' 列；导出时只替换该单元格文字。';
  queueSave(700);
}

function bindTableResize() {
  const table = $('#nrvTable');
  const resizer = $('#nrvTableResizer');
  if (!table || !resizer) return;
  let drag = null;
  resizer.addEventListener('pointerdown', (e) => {
    if (table.classList.contains('is-collapsed')) return;
    e.preventDefault();
    drag = { y: e.clientY, h: table.getBoundingClientRect().height };
    resizer.setPointerCapture(e.pointerId);
  });
  resizer.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const max = Math.max(120, (table.parentElement ? table.parentElement.clientHeight : 600) * 0.62);
    const h = Math.max(100, Math.min(max, drag.h + (drag.y - e.clientY)));
    table.style.height = h + 'px';
    syncBooksBounds();
  });
  const end = () => { drag = null; setTimeout(layoutViewer, 30); };
  resizer.addEventListener('pointerup', end);
  resizer.addEventListener('pointercancel', end);
  $('#nrvTableToggle')?.addEventListener('click', () => {
    table.classList.toggle('is-collapsed');
    const btn = $('#nrvTableToggle');
    if (btn) btn.textContent = table.classList.contains('is-collapsed') ? '⌃' : '⌄';
    setTimeout(() => { syncBooksBounds(); layoutViewer(); }, 230);
  });
  $('#nrvTableBody')?.addEventListener('input', (e) => {
    if (e.target && e.target.matches('[data-nrv-cell]')) onTableCellInput(e.target);
  });

  // 固定列数
  $('#nrvFixedCols')?.addEventListener('change', (e) => {
    const n = Number(e.target.value) || 0;
    S.table.fixed = n;
    renderTable();
    saveTablePrefs();
    toast(n ? '已固定前 ' + n + ' 列' : '已取消固定列');
  });

  // 拖动列宽
  let colDrag = null;
  $('#nrvTableHead')?.addEventListener('pointerdown', (e) => {
    const handle = e.target.closest('[data-col-resize]');
    if (!handle) return;
    e.preventDefault();
    e.stopPropagation();
    const i = Number(handle.getAttribute('data-col-resize'));
    if (!(i >= 0 && i < S.table.widths.length)) return;
    colDrag = { i, x: e.clientX, w: S.table.widths[i] };
    handle.setPointerCapture(e.pointerId);
    document.body.classList.add('nrv-col-dragging');
  });
  const onColMove = (e) => {
    if (!colDrag) return;
    e.preventDefault();
    const w = Math.max(70, Math.min(620, colDrag.w + (e.clientX - colDrag.x)));
    S.table.widths[colDrag.i] = Math.round(w);
    applyTableMetrics();
  };
  const onColUp = () => {
    if (!colDrag) return;
    colDrag = null;
    document.body.classList.remove('nrv-col-dragging');
    saveTablePrefs();
  };
  document.addEventListener('pointermove', onColMove, true);
  document.addEventListener('pointerup', onColUp, true);
  document.addEventListener('pointercancel', onColUp, true);
  window.addEventListener('resize', debounce(() => {
    if (S.screen === 'review') applyTableMetrics();
  }, 120));
}

// ---------------------------------------------------------------- 编审工作台：图像

function setStageState(text, loading) {
  const el = $('#nrvStageState');
  const tx = $('#nrvStageText');
  if (!el) return;
  if (!text) { el.hidden = true; return; }
  el.hidden = false;
  if (tx) tx.textContent = text;
  const spin = el.querySelector('.spin');
  if (spin) spin.style.display = loading === false ? 'none' : '';
}

function resetViewerState() {
  S.viewer.pages = [];
  S.viewer.index = 0;
  S.viewer.manifest = null;
  S.viewer.volumeId = '';
  S.viewer.currentUrl = '';
  S.viewer.naturalW = 0;
  S.viewer.naturalH = 0;
  S.viewer.zoom = 1;
  S.viewer.panX = 0;
  S.viewer.panY = 0;
  S.viewer.baseScale = 1;
  const img = $('#nrvImg');
  if (img) img.removeAttribute('src');
  const paper = $('#nrvPaper');
  if (paper) { paper.style.width = '1px'; paper.style.height = '1px'; paper.style.transform = 'translate(-50%,-50%)'; }
  const total = $('#nrvPageTotal');
  if (total) total.textContent = '0';
  const input = $('#nrvPageInput');
  if (input) input.value = '';
  clearSvg();
}

function clearSvg() {
  const svg = $('#nrvSvg');
  if (!svg) return;
  svg.innerHTML = '';
}

function updatePageUi() {
  const total = S.viewer.pages.length;
  const cur = total ? S.viewer.index + 1 : 0;
  const inp = $('#nrvPageInput');
  if (inp && document.activeElement !== inp) inp.value = total ? String(cur) : '';
  const tot = $('#nrvPageTotal');
  if (tot) tot.textContent = String(total);
  const prev = $('#nrvPrev');
  const next = $('#nrvNext');
  if (prev) prev.disabled = !total || S.viewer.index <= 0;
  if (next) next.disabled = !total || S.viewer.index >= total - 1;
}

async function loadViewer(entry, restorePage) {
  const seq = ++S.viewer.seq;
  resetViewerState();
  setStageState('正在定位馆藏图像…', true);
  updatePageUi();
  if (!entry || !entry.match || !entry.match.item) {
    setStageState('这条书目还没有匹配馆藏图像', false);
    return;
  }
  const item = entry.match.item;
  try {
    if (item.level === 'fonds') throw new Error('该条目是资料群，没有逐页图像；请重新检索到簿册或件名。');
    let volumeId = item.id;
    let volumes = [];
    let volIndex = -1;
    if (item.level === 'file') {
      try {
        const { text } = await najFetchText(NAJ_ORIGIN + '/file/' + encodeURIComponent(item.id), 25, 2);
        const parsed = parseVolumeListPage(text);
        if (parsed && parsed.volumes && parsed.volumes.length) {
          volumes = parsed.volumes.map((v) => ({ id: v.id, title: v.title || ('第 ' + v.no + ' 册'), no: v.no }));
          volIndex = 0;
          volumeId = volumes[0].id;
        }
      } catch (_) { /* 单册簿册没有册目录页，直接用 file ID 取清单 */ }
    }
    if (seq !== S.viewer.seq) return;
    S.viewer.volumes = volumes;
    S.viewer.volIndex = volIndex;
    renderVolumeSelect();
    await openVolume(volumeId, seq, restorePage);
  } catch (e) {
    if (seq !== S.viewer.seq) return;
    S.viewer.error = errMsg(e);
    setStageState('无法读取图像：' + errMsg(e), false);
    toast('无法读取该馆藏图像：' + errMsg(e), 'err');
  }
}

function renderVolumeSelect() {
  const sel = $('#nrvVol');
  if (!sel) return;
  if (!S.viewer.volumes.length) { sel.style.display = 'none'; return; }
  sel.style.display = '';
  sel.innerHTML = S.viewer.volumes.map((v, i) => (
    '<option value="' + i + '"' + (i === S.viewer.volIndex ? ' selected' : '') + '>' + esc(v.no ? v.no + '. ' + v.title : v.title) + '</option>'
  )).join('');
}

async function openVolume(volumeId, seq, restorePage) {
  S.viewer.volumeId = String(volumeId);
  setStageState('正在读取图像清单…', true);
  const man = await fetchManifest(volumeId);
  if (seq !== S.viewer.seq) return;
  S.viewer.manifest = man;
  S.viewer.pages = man.canvases || [];
  S.viewer.index = 0;
  if (!S.viewer.pages.length) throw new Error('这本册没有可显示页');
  updatePageUi();
  const target = restorePage != null ? clampIndex(Number(restorePage) || 0, S.viewer.pages.length) : 0;
  await showPage(target, true);
}

function reviewImage(url) {
  if (S.viewer.imgCache.has(url)) {
    const v = S.viewer.imgCache.get(url);
    S.viewer.imgCache.delete(url);
    S.viewer.imgCache.set(url, v);
    return Promise.resolve(v);
  }
  if (S.viewer.imgInflight.has(url)) return S.viewer.imgInflight.get(url);
  const p = najImageData(url).then((data) => {
    S.viewer.imgCache.set(url, data);
    while (S.viewer.imgCache.size > 24) {
      const first = S.viewer.imgCache.keys().next().value;
      S.viewer.imgCache.delete(first);
    }
    return data;
  }).finally(() => { S.viewer.imgInflight.delete(url); });
  S.viewer.imgInflight.set(url, p);
  return p;
}

function scheduleReviewPreload() {
  if (!S.viewer.pages.length) return;
  const width = S.viewer.quality === 'high' ? 3000 : 1600;
  const idxs = [];
  for (let d = 1; d <= 8; d++) {
    const i = S.viewer.index + d;
    if (i < S.viewer.pages.length) idxs.push(i);
  }
  if (!idxs.length) return;
  setTimeout(() => {
    if (S.screen !== 'review') return;
    idxs.forEach((i, n) => {
      setTimeout(() => {
        if (S.screen !== 'review') return;
        const c = S.viewer.pages[i];
        if (!c) return;
        const u = imageRequestUrl(c, width);
        if (!u || S.viewer.imgCache.has(u) || S.viewer.imgInflight.has(u)) return;
        reviewImage(u).catch(() => { /* 预载失败不影响当前页 */ });
      }, n * 90);
    });
  }, 220);
}

async function showPage(index, force) {
  const total = S.viewer.pages.length;
  if (!total) return;
  const i = clampIndex(index, total);
  S.viewer.index = i;
  updatePageUi();
  const c = S.viewer.pages[i];
  if (!c) return;
  const width = S.viewer.quality === 'high' ? 3000 : 1600;
  const url = imageRequestUrl(c, width);
  if (!url) { setStageState('该页没有图像地址', false); return; }
  if (!force && S.viewer.currentUrl === url) return;
  S.viewer.currentUrl = url;
  const seq = S.viewer.seq;
  const img = $('#nrvImg');
  setStageState('正在加载第 ' + pageNo(i) + ' 页…', true);
  try {
    const data = await reviewImage(url);
    if (seq !== S.viewer.seq || S.viewer.index !== i) return;
    const w = Number(c.width) || 1600;
    const h = Number(c.height) || 2200;
    S.viewer.naturalW = w;
    S.viewer.naturalH = h;
    setPaperSize(w, h);
    if (img) {
      img.onload = () => {
        if (seq !== S.viewer.seq) return;
        if (!S.viewer.naturalW && img.naturalWidth) {
          S.viewer.naturalW = img.naturalWidth;
          S.viewer.naturalH = img.naturalHeight;
          setPaperSize(img.naturalWidth, img.naturalHeight);
        }
        setStageState('', false);
        layoutViewer(true);
        scheduleReviewPreload();
        queueSave(1200);
      };
      img.onerror = () => {
        if (seq !== S.viewer.seq) return;
        setStageState('图像加载失败，请重试或切换高清', false);
      };
      img.src = data.dataUrl;
    }
  } catch (e) {
    if (seq !== S.viewer.seq) return;
    // 直连兜底
    if (img) {
      img.onload = () => { setStageState('', false); layoutViewer(true); scheduleReviewPreload(); };
      img.onerror = () => setStageState('图像加载失败：' + errMsg(e), false);
      img.src = url;
      S.viewer.currentUrl = url;
      S.viewer.naturalW = Number(c.width) || 1600;
      S.viewer.naturalH = Number(c.height) || 2200;
      setPaperSize(S.viewer.naturalW, S.viewer.naturalH);
      layoutViewer(true);
    } else {
      setStageState('图像加载失败：' + errMsg(e), false);
    }
  }
}

function setPaperSize(w, h) {
  const paper = $('#nrvPaper');
  if (!paper) return;
  paper.style.width = w + 'px';
  paper.style.height = h + 'px';
  const svg = $('#nrvSvg');
  if (svg) svg.setAttribute('viewBox', '0 0 ' + w + ' ' + h);
}

function stageRect() {
  const stage = $('#nrvStage');
  return stage ? stage.getBoundingClientRect() : { width: 800, height: 600 };
}

function syncBooksBounds() {
  if (S.screen !== 'review') return;
  const books = $('#nrvBooks');
  const table = $('#nrvTable');
  if (!books || !table) return;
  const h = table.getBoundingClientRect().height || 0;
  books.style.setProperty('--nrv-books-bottom', (h + 10) + 'px');
}

function layoutViewer(force) {
  if (S.screen !== 'review') return;
  syncBooksBounds();
  const r = stageRect();
  const w = S.viewer.naturalW;
  const h = S.viewer.naturalH;
  if (!w || !h || !r.width || !r.height) return;
  const pad = 28;
  const availW = Math.max(80, r.width - pad * 2);
  const availH = Math.max(80, r.height - pad * 2);
  const base = S.viewer.fitMode === 'page'
    ? Math.min(availW / w, availH / h)
    : availW / w;
  S.viewer.baseScale = Math.max(0.01, base);
  if (force) applyTransform();
  else applyTransform();
}

function applyTransform() {
  const paper = $('#nrvPaper');
  if (!paper) return;
  const scale = S.viewer.baseScale * S.viewer.zoom;
  paper.style.transform = 'translate(-50%, -50%) translate(' + S.viewer.panX + 'px, ' + S.viewer.panY + 'px) scale(' + scale + ')';
  const label = $('#nrvZoomLabel');
  if (label) label.textContent = zoomPercent(S.viewer.zoom) + '%';
  renderSvg();
}

function stepPage(delta) {
  if (!S.viewer.pages.length) return;
  const next = clampIndex(S.viewer.index + delta, S.viewer.pages.length);
  if (next === S.viewer.index) return;
  showPage(next, false);
}

function bindStage() {
  const stage = $('#nrvStage');
  if (!stage) return;
  stage.addEventListener('pointerdown', (e) => {
    if (S.measure.mode) return;
    if (e.target.closest('.nrv-stage-tools,.nrv-meta,.nrv-measure,.nrv-books,.nrv-ai-panel,.nrv-ai-ball,.nrv-table')) return;
    if (e.button != null && e.button !== 0) return;
    S.viewer.drag = { x: e.clientX, y: e.clientY, panX: S.viewer.panX, panY: S.viewer.panY };
    stage.classList.add('dragging');
    try { stage.setPointerCapture(e.pointerId); } catch (_) { /* 忽略 */ }
    e.preventDefault();
  });
  stage.addEventListener('pointermove', (e) => {
    const d = S.viewer.drag;
    if (!d) return;
    S.viewer.panX = d.panX + (e.clientX - d.x);
    S.viewer.panY = d.panY + (e.clientY - d.y);
    applyTransform();
  });
  const end = () => {
    if (!S.viewer.drag) return;
    S.viewer.drag = null;
    stage.classList.remove('dragging');
  };
  stage.addEventListener('pointerup', end);
  stage.addEventListener('pointercancel', end);
  stage.addEventListener('wheel', (e) => {
    if (!S.viewer.pages.length) return;
    e.preventDefault();
    const k = e.deltaY < 0 ? 1.12 : 1 / 1.12;
    S.viewer.zoom = Math.max(0.1, Math.min(8, S.viewer.zoom * k));
    applyTransform();
  }, { passive: false });
  document.addEventListener('keydown', (e) => {
    if (S.screen !== 'review') return;
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
    if (e.key === 'ArrowLeft') { e.preventDefault(); stepPage(-1); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); stepPage(1); }
    else if (e.key === '+' || e.key === '=') { e.preventDefault(); S.viewer.zoom = Math.min(8, S.viewer.zoom * 1.2); applyTransform(); }
    else if (e.key === '-') { e.preventDefault(); S.viewer.zoom = Math.max(0.1, S.viewer.zoom / 1.2); applyTransform(); }
    else if (e.key === 'Escape') {
      if (S.ai.open) { toggleAi(false); return; }
      if (S.measure.open) { toggleMeasure(false); return; }
    }
  });
  window.addEventListener('resize', debounce(() => layoutViewer(true), 100));
}

// ---------------------------------------------------------------- 元数据

async function loadMetadata(entry) {
  const body = $('#nrvMetaBody');
  if (!body) return;
  if (!entry || !entry.match || !entry.match.item) {
    body.innerHTML = '<div class="nrv-meta-empty">尚未匹配馆藏，暂无官方元数据。</div>';
    return;
  }
  const key = entry.match.item.level + '/' + entry.match.item.id;
  if (S.metaCache.has(key)) {
    renderMetadata(S.metaCache.get(key));
    return;
  }
  body.innerHTML = '<div class="nrv-meta-empty">正在读取馆藏元数据…</div>';
  try {
    let rec = entry.match.rec || (entry.match.item && entry.match.item.record) || null;
    if (!rec && entry.match.item && entry.match.item.level && entry.match.item.id) {
      rec = await fetchRecord(entry.match.item.level, entry.match.item.id);
    }
    let pairs = rec && rec.pairs ? rec.pairs : [];
    if (!pairs.length) pairs = itemToPairs(entry.match.item);
    S.metaCache.set(key, pairs);
    renderMetadata(pairs);
  } catch (e) {
    const pairs = itemToPairs(entry.match.item);
    if (pairs.length) renderMetadata(pairs);
    else body.innerHTML = '<div class="nrv-meta-empty">无法读取元数据：' + esc(errMsg(e)) + '</div>';
  }
}

function renderMetadata(pairs) {
  const body = $('#nrvMetaBody');
  if (!body) return;
  if (!pairs || !pairs.length) {
    body.innerHTML = '<div class="nrv-meta-empty">这条馆藏没有可展示的元数据。</div>';
    return;
  }
  body.innerHTML = '<dl style="margin:0;">' + pairs.map((p) => (
    '<div class="nrv-meta-row"><dt>' + esc(p.label || '') + '</dt><dd>' + esc(p.value == null ? '' : p.value) + '</dd></div>'
  )).join('') + '</dl>';
  body.scrollTop = 0;
}

function toggleMeta(force) {
  S.metaOpen = force == null ? !S.metaOpen : !!force;
  const meta = $('#nrvMeta');
  if (meta) meta.hidden = !S.metaOpen;
  const btn = $('#nrvMetaBtn');
  if (btn) btn.classList.toggle('on', S.metaOpen);
}

// ---------------------------------------------------------------- 测量

function bindMeasure() {
  $('#nrvMeasureBtn')?.addEventListener('click', () => toggleMeasure());
  $('#nrvMeasureClose')?.addEventListener('click', () => toggleMeasure(false));
  $('#nrvCalibrate')?.addEventListener('click', () => startMeasureMode('calibrate'));
  $('#nrvMeasRect')?.addEventListener('click', () => startMeasureMode('rect'));
  $('#nrvMeasLine')?.addEventListener('click', () => startMeasureMode('line'));
  $('#nrvMeasClear')?.addEventListener('click', () => {
    S.measure.pxPerCm = 0;
    S.measure.draw = null;
    S.measure.result = null;
    S.measure.mode = '';
    renderSvg();
    renderMeasureOut('已清除比例尺与测量结果。');
  });
  const paper = $('#nrvPaper');
  if (paper) {
    paper.addEventListener('pointerdown', onMeasureDown);
    paper.addEventListener('pointermove', onMeasureMove);
    paper.addEventListener('pointerup', onMeasureUp);
    paper.addEventListener('pointercancel', onMeasureUp);
  }
}

function toggleMeasure(force) {
  S.measure.open = force == null ? !S.measure.open : !!force;
  const m = $('#nrvMeasure');
  if (m) m.hidden = !S.measure.open;
  const b = $('#nrvMeasureBtn');
  if (b) b.classList.toggle('on', S.measure.open);
}

function localPoint(e) {
  const paper = $('#nrvPaper');
  if (!paper) return { x: 0, y: 0 };
  const r = paper.getBoundingClientRect();
  const scale = r.width / Math.max(1, S.viewer.naturalW);
  return { x: (e.clientX - r.left) / scale, y: (e.clientY - r.top) / scale };
}

function startMeasureMode(mode) {
  if (!S.viewer.naturalW) { toast('图像还未加载', 'err'); return; }
  S.measure.mode = mode;
  S.measure.start = null;
  S.measure.draw = null;
  renderSvg();
  const names = { calibrate: '沿比例尺画线', rect: '拖动框选版框', line: '拖动测量长度' };
  renderMeasureOut('请在图像上' + (names[mode] || '') + '。');
  toast('测量模式：' + (names[mode] || mode));
}

function renderMeasureOut(html) {
  const out = $('#nrvMeasureOut');
  if (out) out.innerHTML = html;
}

function onMeasureDown(e) {
  if (!S.measure.mode) return;
  e.preventDefault();
  e.stopPropagation();
  S.measure.start = localPoint(e);
  S.measure.draw = { type: S.measure.mode === 'rect' ? 'rect' : 'line', p1: S.measure.start, p2: S.measure.start };
  try { e.target.setPointerCapture(e.pointerId); } catch (_) { /* 忽略 */ }
  renderSvg();
}

function onMeasureMove(e) {
  if (!S.measure.mode || !S.measure.start) return;
  e.preventDefault();
  e.stopPropagation();
  const p = localPoint(e);
  S.measure.draw = { type: S.measure.mode === 'rect' ? 'rect' : 'line', p1: S.measure.start, p2: p };
  renderSvg();
}

function onMeasureUp(e) {
  if (!S.measure.mode || !S.measure.start) return;
  e.preventDefault();
  e.stopPropagation();
  const p = localPoint(e);
  const a = S.measure.start;
  S.measure.start = null;
  const dist = Math.hypot(p.x - a.x, p.y - a.y);
  if (dist < 3) { S.measure.draw = null; renderSvg(); return; }
  if (S.measure.mode === 'calibrate') {
    const known = Math.max(0.1, Number($('#nrvScaleCm')?.value) || 1);
    S.measure.pxPerCm = dist / known;
    S.measure.mode = '';
    S.measure.draw = { type: 'line', p1: a, p2: p, label: known + ' cm' };
    renderSvg();
    renderMeasureOut('校准完成：1 cm ≈ <b>' + S.measure.pxPerCm.toFixed(1) + '</b> px。可继续用矩形/直线测量。');
    toast('比例尺已校准', 'ok');
    return;
  }
  if (S.measure.mode === 'line') {
    const cm = S.measure.pxPerCm > 0 ? dist / S.measure.pxPerCm : 0;
    S.measure.mode = '';
    S.measure.draw = { type: 'line', p1: a, p2: p, label: cm ? formatCm(cm) + ' cm' : '' };
    renderSvg();
    renderMeasureOut(cm ? '长度：<b>' + formatCm(cm) + '</b> cm' : '尚未校准比例尺，请先点「设置比例尺」。');
    return;
  }
  if (S.measure.mode === 'rect') {
    const wPx = Math.abs(p.x - a.x);
    const hPx = Math.abs(p.y - a.y);
    const w = S.measure.pxPerCm > 0 ? wPx / S.measure.pxPerCm : 0;
    const h = S.measure.pxPerCm > 0 ? hPx / S.measure.pxPerCm : 0;
    S.measure.mode = '';
    S.measure.draw = { type: 'rect', p1: a, p2: p };
    renderSvg();
    renderMeasureOut(w
      ? '框高：<b>' + formatCm(h) + '</b> cm　框宽：<b>' + formatCm(w) + '</b> cm'
      : '尚未校准比例尺，请先点「设置比例尺」。');
  }
}

function formatCm(v) {
  const n = Number(v);
  return Number.isFinite(n) ? (Math.round(n * 10) / 10).toFixed(1) : '—';
}

function renderSvg() {
  const svg = $('#nrvSvg');
  if (!svg) return;
  const w = S.viewer.naturalW;
  const h = S.viewer.naturalH;
  if (!w || !h) { svg.innerHTML = ''; return; }
  svg.setAttribute('viewBox', '0 0 ' + w + ' ' + h);
  const d = S.measure.draw;
  if (!d) { svg.innerHTML = ''; return; }
  const sw = Math.max(1.8, w / 700);
  const fs = Math.max(16, w / 72);
  let out = '';
  if (d.type === 'rect') {
    const x = Math.min(d.p1.x, d.p2.x);
    const y = Math.min(d.p1.y, d.p2.y);
    const rw = Math.abs(d.p2.x - d.p1.x);
    const rh = Math.abs(d.p2.y - d.p1.y);
    out += '<rect x="' + x + '" y="' + y + '" width="' + rw + '" height="' + rh + '" fill="rgba(200,241,105,.18)" stroke="#a3d900" stroke-width="' + sw + '"/>';
    if (S.measure.pxPerCm > 0) {
      const cmW = rw / S.measure.pxPerCm;
      const cmH = rh / S.measure.pxPerCm;
      out += '<text x="' + (x + rw / 2) + '" y="' + Math.max(fs, y - fs * 0.4) + '" text-anchor="middle" font-size="' + fs + '" fill="#111" stroke="#fff" stroke-width="' + (sw * 2) + '" paint-order="stroke">宽 ' + formatCm(cmW) + ' cm</text>';
      out += '<text x="' + (x + rw / 2) + '" y="' + (y + rh + fs) + '" text-anchor="middle" font-size="' + fs + '" fill="#111" stroke="#fff" stroke-width="' + (sw * 2) + '" paint-order="stroke">高 ' + formatCm(cmH) + ' cm</text>';
    }
  } else {
    out += '<line x1="' + d.p1.x + '" y1="' + d.p1.y + '" x2="' + d.p2.x + '" y2="' + d.p2.y + '" stroke="#a3d900" stroke-width="' + (sw * 1.3) + '" stroke-linecap="round"/>';
    const tick = Math.max(9, w / 260);
    for (const p of [d.p1, d.p2]) {
      out += '<line x1="' + (p.x - tick / 2) + '" y1="' + p.y + '" x2="' + (p.x + tick / 2) + '" y2="' + p.y + '" stroke="#a3d900" stroke-width="' + sw + '"/>';
    }
    if (d.label) {
      const mx = (d.p1.x + d.p2.x) / 2;
      const my = (d.p1.y + d.p2.y) / 2;
      out += '<text x="' + mx + '" y="' + (my - fs * 0.5) + '" text-anchor="middle" font-size="' + fs + '" fill="#111" stroke="#fff" stroke-width="' + (sw * 2) + '" paint-order="stroke">' + esc(d.label) + '</text>';
    }
  }
  svg.innerHTML = out;
}

// ---------------------------------------------------------------- 导出

function bytesToBase64(bytes) {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function downloadBlob(name, blob) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

async function saveBytes(name, bytes) {
  if (isTauri) {
    const path = await invoke('save_export_bytes', {
      req: { name, data_b64: bytesToBase64(bytes) },
    });
    return String(path || '');
  }
  downloadBlob(name, new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
  return '';
}

async function saveText(name, content) {
  if (isTauri) {
    const path = await invoke('save_export', { name, content });
    return String(path || '');
  }
  downloadBlob(name, new Blob(['\ufeff' + content], { type: 'text/csv;charset=utf-8' }));
  return '';
}

function collectXlsxUpdates() {
  const updates = [];
  for (const e of S.entries) {
    const cells = e.cells || [];
    const originals = e.originalCells || [];
    for (let c = 0; c < cells.length; c++) {
      if (String(cells[c] == null ? '' : cells[c]) !== String(originals[c] == null ? '' : originals[c])) {
        updates.push({
          sheetIndex: e.sheetIndex || 0,
          row: e.rowIndex,
          col: c,
          value: String(cells[c] == null ? '' : cells[c]),
        });
      }
    }
  }
  return updates;
}

function batchRowsForExport() {
  const entries = S.entries;
  const headers = ['書名', '索書號', '館藏URL', '匹配館藏', '審校狀態'];
  const rows = [headers];
  for (const e of entries) {
    rows.push([
      e.values.title || '',
      e.values.callNumber || '',
      e.values.url || '',
      (e.match && e.match.item && e.match.item.url) || '',
      e.reviewed ? '已审' : '待审',
    ]);
  }
  return rows;
}

async function exportReview() {
  await waitForPendingSave();
  await saveNow(true);
  const btn = $('#nrvExportBtn');
  if (btn) btn.disabled = true;
  try {
    const stamp = fmtDate().replace(/-/g, '');
    if (S.source && S.source.kind === 'xlsx' && S.source.buffer) {
      const updates = collectXlsxUpdates();
      const bytes = patchXlsx(S.source.buffer, updates);
      const name = safeBaseName(S.source.fileName) + '_编审_' + stamp + '.xlsx';
      const path = await saveBytes(name, bytes);
      toast('编审表已导出' + (path ? '：' + path : ''), 'ok');
      if (window.__kansekiShowNotice) window.__kansekiShowNotice({ kind: '编审表', name, path });
    } else if (S.source && (S.source.kind === 'csv' || S.mode === 'import')) {
      // CSV 原表：按原行列写回，保留原表结构
      const rows = [];
      const all = S.source.rows || [];
      for (let r = 0; r < all.length; r++) rows.push((all[r] || []).slice());
      for (const e of S.entries) {
        if (!rows[e.rowIndex]) continue;
        for (let c = 0; c < e.cells.length; c++) rows[e.rowIndex][c] = e.cells[c];
      }
      const name = safeBaseName(S.source.fileName) + '_编审_' + stamp + '.csv';
      const path = await saveText(name, writeCsv(rows));
      toast('编审表已导出' + (path ? '：' + path : ''), 'ok');
      if (window.__kansekiShowNotice) window.__kansekiShowNotice({ kind: '编审表', name, path });
    } else {
      const rows = batchRowsForExport();
      const name = '批量书目编审_' + stamp + '.csv';
      const path = await saveText(name, writeCsv(rows));
      toast('书目结果已导出' + (path ? '：' + path : ''), 'ok');
      if (window.__kansekiShowNotice) window.__kansekiShowNotice({ kind: '书目表', name, path });
    }
  } catch (e) {
    console.error('[naj-review] export', e);
    toast('导出失败：' + errMsg(e), 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}

// ---------------------------------------------------------------- 手动检索 / 替换

function bindSearch() {
  $('#nrvSearchClose')?.addEventListener('click', closeSearch);
  $('#nrvSearchModal')?.addEventListener('click', (e) => {
    if (e.target === $('#nrvSearchModal')) closeSearch();
  });
  $('#nrvSearchGo')?.addEventListener('click', runManualSearch);
  $('#nrvSearchKw')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); runManualSearch(); }
  });
  $('#nrvSearchUrlGo')?.addEventListener('click', loadUrlManually);
  $('#nrvSearchUrl')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); loadUrlManually(); }
  });
  $('#nrvSearchResults')?.addEventListener('click', (e) => {
    const b = e.target.closest('[data-nrv-pick]');
    if (!b) return;
    const idx = Number(b.getAttribute('data-nrv-pick'));
    const it = S.searchItems[idx];
    if (it) chooseSearchItem(it);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && S.searchTarget >= 0) closeSearch();
  });
}

function openSearch(index) {
  const e = S.entries[index];
  if (!e) return;
  S.searchTarget = index;
  const modal = $('#nrvSearchModal');
  if (modal) modal.hidden = false;
  const forEl = $('#nrvSearchFor');
  if (forEl) forEl.textContent = entryTitle(e);
  const kw = $('#nrvSearchKw');
  const base = e.values.title || e.values.callNumber || '';
  if (kw) kw.value = base;
  const url = $('#nrvSearchUrl');
  if (url) url.value = e.values.url || '';
  const results = $('#nrvSearchResults');
  if (results) results.innerHTML = '<div class="nrv-empty"><b>正在检索…</b>请稍候</div>';
  if (base) runManualSearch();
  else if (results) results.innerHTML = '<div class="nrv-empty"><b>等待检索</b>输入关键词后回车，结果会列在这里；也可直接粘贴馆藏 URL。</div>';
  setTimeout(() => { if (kw) kw.focus(); }, 80);
}

function closeSearch() {
  S.searchTarget = -1;
  const modal = $('#nrvSearchModal');
  if (modal) modal.hidden = true;
}

async function runManualSearch() {
  const kw = normalizeText($('#nrvSearchKw')?.value || '');
  const scope = $('#nrvSearchScope')?.value || 'kw_title';
  const box = $('#nrvSearchResults');
  if (!kw) { if (box) box.innerHTML = '<div class="nrv-empty"><b>请输入关键词</b>例如书名、索书号或参照代码。</div>'; return; }
  if (box) box.innerHTML = '<div class="nrv-empty"><b>正在检索…</b>国立公文书馆原站响应可能较慢，请稍候。</div>';
  try {
    const items = await searchNaj(kw, scope);
    S.searchItems = items;
    renderSearchResults(items);
  } catch (e) {
    if (box) box.innerHTML = '<div class="nrv-empty"><b>检索失败</b>' + esc(errMsg(e)) + '</div>';
  }
}

function renderSearchResults(items) {
  const box = $('#nrvSearchResults');
  if (!box) return;
  if (!items.length) {
    box.innerHTML = '<div class="nrv-empty"><b>没有找到结果</b>可换关键词、换检索范围，或直接粘贴馆藏 URL。</div>';
    return;
  }
  box.innerHTML = items.map((it, i) => (
    '<button class="nrv-result" type="button" data-nrv-pick="' + i + '">'
    + '<div class="nrv-result-tx"><b>' + esc(it.title || '（无题名）') + '</b>'
    + '<span>' + esc((it.kind || '') + ' · ' + (itemSummary(it)[0] || it.url || '')) + '</span></div>'
    + '<span class="nrv-tag">' + esc(it.level === 'file' ? '簿册' : it.level === 'item' ? '件名' : (it.kind || '馆藏')) + '</span>'
    + '</button>'
  )).join('');
}

async function loadUrlManually() {
  const raw = normalizeText($('#nrvSearchUrl')?.value || '');
  if (!raw) { toast('请先粘贴馆藏 URL', 'err'); return; }
  const ref = parseNajRef(raw);
  if (!ref) { toast('不是可识别的国立公文书馆 URL（应包含 /fonds/、/file/ 或 /item/）', 'err'); return; }
  const box = $('#nrvSearchResults');
  if (box) box.innerHTML = '<div class="nrv-empty"><b>正在读取馆藏…</b>' + esc(raw) + '</div>';
  try {
    const rec = await fetchRecord(ref.level, ref.id);
    const item = recordToItem(rec, '');
    chooseSearchItem(item);
  } catch (e) {
    if (box) box.innerHTML = '<div class="nrv-empty"><b>载入失败</b>' + esc(errMsg(e)) + '</div>';
  }
}

function chooseSearchItem(item) {
  const i = S.searchTarget;
  const e = S.entries[i];
  if (!e || !item) return;
  e.match = { item, score: 100, reasons: ['手动选择'], manual: true, rec: item.record || null };
  e.status = 'matched';
  e.confirmed = true;
  e.error = '';
  closeSearch();
  queueSave(120);
  if (S.screen === 'review' && i === S.current) {
    loadViewer(e);
    loadMetadata(e);
  } else {
    renderMatchAll();
  }
  toast('已替换为：' + (item.title || item.url || '所选馆藏'), 'ok');
}

// ---------------------------------------------------------------- AI 悬浮问答 / 类目

const CATEGORY_LIST = [
  '經部：叢編、易類、書類、詩類、周禮類、儀禮類、禮記類、大戴禮記類、三禮總義類、通禮、雜禮書、樂類、春秋左傳類、春秋公羊傳類、春秋穀梁類、春秋總義類、孝經類、四書類、群經總義類、小學類、讖緯類',
  '史部：叢編、紀傳類、編年類、紀事本末類、雜史類、載記類、史表類、史抄類、史評類、傳記類、政書類、職官類、詔令奏議類、時令類、地理類、金石類、目録類',
  '子部：叢編、儒家類、道家類、墨家類、名家類、縱橫家類、兵家類、法家類、農家農學類、醫家類、雜家類、小説家類、天文曆算類、術數類、藝術類、工藝類、譜録類、宗教類',
  '集部：楚辭類、别集類、總集類、詩文評類、詞類、曲類、小説類',
  '類叢部：類書類、叢書類',
  '附新學類',
].join('\n');

function bindAi() {
  $('#nrvAiBall')?.addEventListener('click', () => toggleAi());
  bindAiDrag();
  $('#nrvAiClose')?.addEventListener('click', () => toggleAi(false));
  $('#nrvAiSend')?.addEventListener('click', askAi);
  $('#nrvAiClear')?.addEventListener('click', () => {
    const i = S.current;
    if (i >= 0) S.ai.history[i] = [];
    renderAiHistory();
    toast('已清空当前书目的 AI 对话');
  });
  $('#nrvAiInput')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); askAi(); }
  });
  refreshAiBadge();
}

function refreshAiBadge() {
  const profiles = listAiProfiles();
  const badge = $('#nrvAiModel');
  if (!badge) return;
  if (!profiles.length) {
    badge.textContent = '未配置 AI';
    badge.className = 'nrv-tag warn';
    return;
  }
  const active = getAiProfile(null);
  badge.textContent = active ? aiProfileLabel(active) : 'AI 就绪';
  badge.className = 'nrv-tag ok';
}

function aiBodyRect() {
  const body = $('#nrvRvBody');
  if (!body) return { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight, width: window.innerWidth, height: window.innerHeight };
  const r = body.getBoundingClientRect();
  const table = $('#nrvTable');
  const tableTop = table ? table.getBoundingClientRect().top : r.bottom;
  // 自动展开默认避开底部编目表，避免遮住编辑区
  const bottom = Math.min(r.bottom, tableTop - 6);
  return { left: r.left, top: r.top, right: r.right, bottom, width: r.width, height: Math.max(0, bottom - r.top) };
}

function clampAiPosition(x, y) {
  const panel = $('#nrvAiPanel');
  const body = aiBodyRect();
  const pw = panel ? (panel.offsetWidth || 360) : 360;
  const ph = panel ? (panel.offsetHeight || 380) : 380;
  const minX = body.left + 8;
  const maxX = body.right - pw - 8;
  const minY = body.top + 8;
  const maxY = body.bottom - Math.min(ph, body.height - 16) - 8;
  return { x: Math.max(minX, Math.min(maxX, x)), y: Math.max(minY, Math.min(maxY, y)) };
}

/**
 * 自动选择展开方向：
 *   1) 默认紧贴元数据框下沿；
 *   2) 下方空间不足时翻到元数据框上方；
 *   3) 元数据隐藏时，放在右上空白区。
 * 拖动过则保留用户位置，只做边界约束。
 */
function positionAiPanel(auto) {
  const panel = $('#nrvAiPanel');
  if (!panel || panel.hidden) return;
  const body = aiBodyRect();
  const pw = panel.offsetWidth || 360;
  const ph = panel.offsetHeight || 380;
  let x;
  let y;
  if (!auto && S.ai.pos) {
    x = S.ai.pos.x;
    y = S.ai.pos.y;
  } else {
    const meta = $('#nrvMeta');
    const metaRect = meta && !meta.hidden ? meta.getBoundingClientRect() : null;
    if (metaRect && metaRect.width) {
      x = metaRect.right - pw;
      y = metaRect.bottom + 8;
      const below = body.bottom - y - 10;
      if (below < Math.min(230, ph)) {
        // 下方不够：翻到元数据上方；上方也不够则贴左下/右上
        const aboveY = metaRect.top - ph - 8;
        y = aboveY >= body.top + 8 ? aboveY : body.top + 58;
        if (y === body.top + 58) x = body.right - pw - 16;
      }
    } else {
      x = body.right - pw - 16;
      y = body.top + 58;
    }
  }
  const pos = clampAiPosition(x, y);
  S.ai.pos = pos;
  panel.style.left = (pos.x - body.left) + 'px';
  panel.style.top = (pos.y - body.top) + 'px';
  panel.style.maxHeight = Math.max(180, Math.min(520, body.bottom - pos.y - 10)) + 'px';
}

function bindAiDrag() {
  const panel = $('#nrvAiPanel');
  const head = panel && panel.querySelector('.nrv-ai-head');
  if (!panel || !head) return;
  head.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button')) return;
    if (e.button != null && e.button !== 0) return;
    e.preventDefault();
    const body = aiBodyRect();
    const panelRect = panel.getBoundingClientRect();
    S.ai.drag = { sx: e.clientX, sy: e.clientY, x: panelRect.left - body.left, y: panelRect.top - body.top };
    try { head.setPointerCapture(e.pointerId); } catch (_) { /* 忽略 */ }
  });
  head.addEventListener('pointermove', (e) => {
    const d = S.ai.drag;
    if (!d) return;
    e.preventDefault();
    const pos = clampAiPosition(aiBodyRect().left + d.x + (e.clientX - d.sx), aiBodyRect().top + d.y + (e.clientY - d.sy));
    S.ai.pos = pos;
    const body = aiBodyRect();
    panel.style.left = (pos.x - body.left) + 'px';
    panel.style.top = (pos.y - body.top) + 'px';
    panel.style.maxHeight = Math.max(180, Math.min(520, body.bottom - pos.y - 10)) + 'px';
  });
  const end = () => { S.ai.drag = null; };
  head.addEventListener('pointerup', end);
  head.addEventListener('pointercancel', end);
  window.addEventListener('resize', debounce(() => { if (S.ai.open) positionAiPanel(false); }, 120));
}

function toggleAi(force) {
  S.ai.open = force == null ? !S.ai.open : !!force;
  const p = $('#nrvAiPanel');
  if (p) p.hidden = !S.ai.open;
  const b = $('#nrvAiBall');
  if (b) b.setAttribute('aria-expanded', String(S.ai.open));
  if (S.ai.open) {
    refreshAiBadge();
    renderAiHistory();
    // 首次打开自动贴元数据框；拖动过则保留位置
    positionAiPanel(!S.ai.pos);
    setTimeout(() => $('#nrvAiInput')?.focus(), 50);
  }
}

function aiHistory() {
  const i = S.current;
  if (i < 0) return [];
  if (!S.ai.history[i]) S.ai.history[i] = [];
  return S.ai.history[i];
}

function renderAiHistory() {
  const box = $('#nrvAiMsgs');
  if (!box) return;
  const hist = aiHistory();
  const intro = '<div class="nrv-ai-msg ai">可以直接问我这本书的类目、版本、著者或编目格式。我会结合当前馆藏元数据与编目表内容回答。</div>';
  if (!hist.length) { box.innerHTML = intro; return; }
  box.innerHTML = intro + hist.map((m) => (
    '<div class="nrv-ai-msg ' + (m.role === 'user' ? 'me' : 'ai') + '">' + esc(m.content || '') + '</div>'
  )).join('');
  box.scrollTop = box.scrollHeight;
}

function currentMetaPairs() {
  const e = S.entries[S.current];
  if (!e || !e.match || !e.match.item) return [];
  const key = e.match.item.level + '/' + e.match.item.id;
  return S.metaCache.get(key) || itemToPairs(e.match.item);
}

function aiContextText() {
  const e = S.entries[S.current];
  if (!e) return '当前没有选中书目。';
  const meta = currentMetaPairs().map((p) => p.label + '：' + p.value).join('\n');
  const headers = e.headers || [];
  const table = headers.map((h, i) => normalizeText(String(h || '')) + '：' + String(e.cells[i] || '')).join('\n');
  return '当前书目（国立公文书馆编审）：\n'
    + '检索词：' + (e.values.title || '') + ' / ' + (e.values.callNumber || '') + '\n'
    + '馆藏 URL：' + (e.values.url || (e.match && e.match.item ? e.match.item.url : '') || '') + '\n'
    + '匹配馆藏题名：' + ((e.match && e.match.item && e.match.item.title) || '') + '\n'
    + '官方元数据：\n' + (meta || '（暂未读取）') + '\n'
    + '编目表当前内容：\n' + (table || '（无）');
}

async function askAi() {
  if (S.ai.busy) return;
  const input = $('#nrvAiInput');
  const q = String(input?.value || '').trim();
  if (!q) return;
  if (!S.entries[S.current]) { toast('请先进入编审界面并选中书目', 'err'); return; }
  const profile = getAiProfile(null);
  if (!profile) {
    toast('尚未配置 AI API，请到「设置 → API 管理」添加 Key', 'err');
    return;
  }
  input.value = '';
  const hist = aiHistory();
  hist.push({ role: 'user', content: q });
  const box = $('#nrvAiMsgs');
  if (box) {
    box.insertAdjacentHTML('beforeend', '<div class="nrv-ai-msg me">' + esc(q) + '</div>');
    box.insertAdjacentHTML('beforeend', '<div class="nrv-ai-msg ai" id="nrvAiThinking">思考中…</div>');
    box.scrollTop = box.scrollHeight;
  }
  S.ai.busy = true;
  const send = $('#nrvAiSend');
  if (send) send.disabled = true;
  try {
    const messages = [{
      role: 'system',
      content: '你是中国古籍编目与日本国立公文书馆馆藏编审专家。请用简洁、可执行的中文回答；'
        + '涉及类目时优先依据《中国古籍总目》与《全球漢籍合璧工程境外漢籍編目工作細則（2025）》的類目表；'
        + '如果证据不足，明确说“需目验/待核”。不要编造馆藏信息。\n\n' + aiContextText(),
    }].concat(hist.slice(-10));
    const r = await aiChat(messages, { maxTokens: 1400, temperature: 0.2 });
    const answer = String(r.content || '').trim();
    hist.push({ role: 'assistant', content: answer });
    document.getElementById('nrvAiThinking')?.remove();
    renderAiHistory();
  } catch (e) {
    document.getElementById('nrvAiThinking')?.remove();
    hist.push({ role: 'assistant', content: '（请求失败）' + errMsg(e) });
    renderAiHistory();
    toast('AI 请求失败：' + errMsg(e), 'err');
  } finally {
    S.ai.busy = false;
    if (send) send.disabled = false;
  }
}

async function aiFillCategory() {
  const e = S.entries[S.current];
  if (!e) { toast('请先进入编审界面并选中书目', 'err'); return; }
  const col = categoryColumn();
  if (col < 0) { toast('当前表格没有「類目 / 类目」列，无法自动填入', 'err'); return; }
  const profile = getAiProfile(null);
  if (!profile) { toast('尚未配置 AI API，请到「设置 → API 管理」添加 Key', 'err'); return; }
  const btn = $('#nrvTableAiCat');
  if (btn) btn.disabled = true;
  const old = e.cells[col] || '';
  toast('AI 正在判断类目…');
  try {
    const prompt = [
      '你是中国古籍编目专家。请依据《中国古籍总目》和《全球漢籍合璧工程境外漢籍編目工作細則（2025）》的類目表，判断下面这部书的类目。',
      '可用類目：',
      CATEGORY_LIST,
      '要求：只输出一个类目字符串，格式如「史部·傳記類」「類叢部·叢書類」「經部·小學類」；不要解释，不要加引号。',
      '若证据不足，输出「待核」。',
      '',
      aiContextText(),
    ].join('\n');
    const r = await aiChat([{ role: 'user', content: prompt }], { maxTokens: 800, temperature: 0 });
    let cat = String(r.content || '').trim().split(/\r?\n/)[0].trim();
    cat = cat.replace(/^[「『"']+|[」』"']+$/g, '').replace(/^類目[：:]\s*/, '').trim();
    if (!cat || cat === '待核') throw new Error('AI 未能确定类目，建议目验后手动填写');
    e.cells[col] = cat;
    syncFieldValue(e, col);
    const ta = document.querySelector('#nrvTableBody textarea[data-nrv-cell="' + col + '"]');
    if (ta) {
      ta.value = cat;
      const td = ta.closest('td');
      if (td) td.classList.add('changed');
    }
    const dirty = $('#nrvTableDirty');
    if (dirty) { dirty.textContent = '已修改'; dirty.className = 'nrv-tag warn'; }
    toast('AI 类目已填入：' + cat + (old ? '（原：' + old + '）' : ''), 'ok');
  } catch (err) {
    toast('AI 判断类目失败：' + errMsg(err), 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}

// ---------------------------------------------------------------- 测试与外部入口

export const __najReviewInternals = {
  state: S,
  buildFromImport,
  loadBatchFromText,
  enterMatch,
  startReview,
  activateEntry,
  exportReview,
  chooseSearchItem,
  parseText: parseBatchText,
};
