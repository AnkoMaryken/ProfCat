// ================================================
// js/ui/naj-reader.js — 国立公文书馆「图像在线阅读」界面
// ================================================
// 桌面版专用。数据链：
//   检索条目/详情记录
//     → /file/<主册ID>（整部书时取全部册）或直接用 /item 的册 ID
//     → /api/iiif/<册ID>/manifest.json（IIIF Presentation 2）
//     → 当前页 IIIF Image API 1600px JPEG（经 Rust naj_reader_image 落盘缓存；
//       未到达前先显示 10KB cover 预览，高清按钮可切 3000px）
//     → 舞台 <img> 缩放/拖动/翻页/缩略图/全屏
//
// 设计取舍：
//   · 不 iframe 原站查看器（原站 X-Frame-Options: SAMEORIGIN，会被拒绝；
//     且无法与软件内的翻页/缩放/阅读进度整合）；
//   · 不一次加载整册图像（大册可能上千页），只加载当前页 + 前后各 1 页；
//   · 页面图像走 Rust：原站 Cache-Control 为 no-store，直连每次翻回都要重下；
//   · 取图失败时退回直连 <img>，保证「至少能看」。
// ================================================
import {
  NAJ_ORIGIN, manifestUrl, viewerUrl, parseManifest,
} from '../core/naj-dl.js';
import {
  ALL_FIELDS, FIELD_DEFS, REQUIRED_FIELDS, createEmptyRecord,
} from '../core/catalog-record-schema.js';
import { saveCatalogRecordFromReader } from './records.js';
import { openBookDownload } from './naj-dl.js';
import { searchKansekiForReader } from './kanseki-db.js';
import {
  listIssues, listAllIssues, saveIssue, deleteIssue, buildIssuesHtml, buildIssueWordHtml, buildIssuePlainText,
} from '../core/naj-issues.js';
import { scanVariants, applyVariantFixes, normalizeVariants } from '../core/variant-check.js';
import { formatAutoField } from '../core/naj-catalog-format.js';
import {
  listAiProfiles, activeAiProfileId, setReaderAiProfileId, getAiProfile,
  aiProfileLabel, aiChat, visionMessages,
} from '../core/ai-client.js';
import {
  READER_WIDTH, READER_HIGH_WIDTH,
  imageRequestUrl, thumbnailUrl, pageNo, clampIndex, preloadIndexes,
  fitScale, zoomPercent, clampZoom, parseReaderVolumes, readerRecordOf,
  isFilePageUrl, progressKey, restoreIndex,
} from '../core/naj-reader-data.js';

const isTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

function invoke(cmd, args) {
  if (!isTauri) throw new Error('非 Tauri 环境');
  return window.__TAURI_INTERNALS__.invoke(cmd, args);
}

function toast(msg, type) {
  if (window.__kansekiToast) window.__kansekiToast(msg, type);
  else console.log('[阅读器] ' + msg);
}

function openExternal(url) {
  if (!url) return;
  if (typeof window.__kansekiOpenExternal === 'function') { window.__kansekiOpenExternal(url); return; }
  if (isTauri) {
    invoke('open_external', { url }).catch(() => {
      try { window.open(url, '_blank'); } catch (_) { /* 忽略 */ }
    });
    return;
  }
  try { window.open(url, '_blank'); } catch (_) { /* 忽略 */ }
}

async function najFetch(url, timeoutSecs, maxAttempts) {
  if (!isTauri) throw new Error('网页版无法读取该站数据');
  return invoke('naj_fetch', {
    url,
    timeoutSecs: timeoutSecs || 20,
    maxAttempts: maxAttempts || 2,
  });
}

async function fetchText(url, timeoutSecs) {
  const resp = await najFetch(url, timeoutSecs, 2);
  if (!resp || resp.status >= 400) {
    throw new Error('原站返回 HTTP ' + ((resp && resp.status) || '?'));
  }
  if (!resp.body) throw new Error('原站返回空响应');
  return { text: String(resp.body), truncated: !!resp.truncated };
}

// ---------------------------------------------------------------- 状态
const S = {
  open: false,
  minimized: false,
  panelBeforeMinimize: false,
  record: null,
  bookMeta: null,
  bookTitle: '',
  volumes: [],
  volIndex: -1,
  volumeId: '',
  volumeTitle: '',
  man: null,
  pages: [],
  index: 0,
  quality: 'normal',
  fitMode: 'page',
  zoom: 1,
  thumbsOpen: false,
  fullscreen: false,
  loadSeq: 0,
  imgSeq: 0,
  inflight: new Map(),
  imgCache: new Map(),
  loadTimer: null,
  loadStartedAt: 0,
  retryFn: null,
  bound: false,
  lastFocus: null,
  resizeTimer: null,
  lastImageError: '',
  lastImageMeta: null,
  sessionKey: '',
  pendingRestore: null,
  // V1.15：右侧编目面板（同一本书跨册保留草稿）
  catalog: {
    open: false,
    key: '',
    data: null,
    recordId: null,
    seq: null,
    savedAt: 0,
    saving: false,
    draftTimer: null,
    built: false,
  },
  // V1.15：比例尺校准与版框测量（坐标一律用原图 canvas 像素，换高清不失效）
  measure: {
    active: false,
    mode: '',
    p1: null,
    p2: null,
    drag: null,
    result: null,
    pxPerCm: 0,
    knownCm: 1,
    calibPage: 0,
    pageIndex: -1,
  },
  // V1.16：存疑问题（独立 IndexedDB，避免截图撑爆 localStorage）
  ai: {
    busy: false,
    categoryBusy: false,
    profileId: '',
    mode: 'both',
    result: null,
    region: null,
    cropMode: false,
    cropStart: null,
    cropEnd: null,
  },
  issues: {
    open: false,
    tab: 'catalog',
    summaryFilter: 'all',
    summaryRows: [],
    summaryEditing: '',
    summaryDraftImage: '',
    bookKey: '',
    items: [],
    selected: new Set(),
    summarySelected: new Set(),
    editing: null,
    editingId: null,
    draftImage: '',
    loading: false,
  },
};

const MAX_IMG_CACHE = 16;
const MANIFEST_INFLIGHT = new Map();
const VOLUMES_INFLIGHT = new Map();

// ---------------------------------------------------------------- DOM
let ROOT = null;
let E = {};

function $(id) { return document.getElementById(id); }

function ensureDom() {
  if (ROOT) return true;
  ROOT = $('najReader');
  if (!ROOT) return false;
  E = {
    title: $('nrTitle'), sub: $('nrSub'), original: ROOT.querySelector('[data-nr-original]'),
    volWrap: $('nrVolWrap'), vol: $('nrVol'),
    pageInput: $('nrPageInput'), pageTotal: $('nrPageTotal'),
    zoomLabel: $('nrZoomLabel'), hi: $('nrHi'), thumbsBtn: $('nrThumbsBtn'),
    body: $('nrBody'), thumbs: $('nrThumbs'), thumbsInner: $('nrThumbsInner'),
    stage: $('nrStage'), canvas: $('nrCanvas'), img: $('nrImg'),
    state: $('nrState'), stateText: $('nrStateText'), retry: ROOT.querySelector('[data-nr-retry]'),
    footLeft: $('nrFootLeft'),
    resumeBtn: $('najReaderResume'), resumeTitle: $('najReaderResumeTitle'),
    cat: $('nrCat'), catBtn: $('nrCatBtn'), catSub: $('nrCatSub'),
    catFields: $('nrCatFields'), catStatus: $('nrCatStatus'), catSave: $('nrCatSave'),
    catOpenRecords: $('nrCatOpenRecords'),
    measureBtn: $('nrMeasureBtn'), measureTip: $('nrMeasureTip'), measureSvg: $('nrMeasureSvg'),
    scaleState: $('nrScaleState'), scaleCm: $('nrScaleCm'), measureResult: $('nrMeasureResult'),
    calibrateBtn: $('nrCalibrateBtn'), measureRectBtn: $('nrMeasureRectBtn'), measureLineBtn: $('nrMeasureLineBtn'),
    issuesBtn: $('nrIssuesBtn'), issuesBadge: $('nrIssuesBadge'), issueCount: $('nrIssueCount'),
    catalogPane: $('nrCatalogPane'), issuesPane: $('nrIssuesPane'),
    issuePage: $('nrIssuePage'), issueText: $('nrIssueText'), issueImageBox: $('nrIssueImageBox'),
    issueImg: $('nrIssueImg'), issueSave: $('nrIssueSave'), issueCancel: $('nrIssueCancel'), issueAsker: $('nrIssueAsker'),
    issueList: $('nrIssueList'), issueStatus: $('nrIssueStatus'), issueExport: $('nrIssueExport'),
    issueSelectAll: $('nrIssueSelectAll'), issueSelCount: $('nrIssueSelCount'),
    downloadImage: $('nrDownloadImage'), downloadBook: $('nrDownloadBook'),
    aiBtn: $('nrAiBtn'), aiPane: $('nrAiPane'), aiProfile: $('nrAiProfile'),
    aiRead: $('nrAiRead'), aiCopy: $('nrAiCopy'), aiFill: $('nrAiFill'),
    aiStatus: $('nrAiStatus'), aiText: $('nrAiText'), aiLayout: $('nrAiLayout'), aiNotes: $('nrAiNotes'),
    aiMode: $('nrAiMode'), aiCropBtn: $('nrAiCropBtn'), aiCropClear: $('nrAiCropClear'),
    aiRegionInfo: $('nrAiRegionInfo'), aiCrop: $('nrAiCrop'), aiCropSel: $('nrAiCropSel'),
  };
  if (!E.stage || !E.img) { ROOT = null; return false; }
  bindDom(ROOT);
  if (E.resumeBtn) E.resumeBtn.addEventListener('click', () => { try { resumeReader(); } catch (_) { /* 忽略 */ } });
  return true;
}

function setState(kind, text, opts = {}) {
  if (!E.state) return;
  if (!kind || kind === 'hidden') {
    E.state.hidden = true;
    E.state.classList.remove('is-inline');
    stopLoadTimer();
    return;
  }
  E.state.hidden = false;
  E.state.dataset.kind = kind;
  // 翻页取图用轻提示（保留上一页可见），清单/册加载与错误用整屏提示
  E.state.classList.toggle('is-inline', kind === 'loading' && opts.inline === true);
  E.stateText.textContent = text || '';
  E.retry.hidden = kind !== 'error';
  E.retry.textContent = '重试';
  if (kind === 'loading') startLoadTimer(); else stopLoadTimer();
}

function startLoadTimer() {
  stopLoadTimer();
  S.loadStartedAt = Date.now();
  const base = E.stateText.dataset.base || E.stateText.textContent || '正在加载…';
  const tick = () => {
    if (!S.open || !E.state || E.state.hidden || E.state.dataset.kind !== 'loading') return;
    const sec = Math.round((Date.now() - S.loadStartedAt) / 1000);
    if (sec >= 2) E.stateText.textContent = base + '（已等待 ' + sec + ' 秒）';
  };
  S.loadTimer = setInterval(tick, 1000);
}

function setLoadingText(text) {
  if (!E.stateText) return;
  const s = text || '正在加载…';
  E.stateText.dataset.base = s;
  E.stateText.textContent = s;
}

function stopLoadTimer() {
  if (S.loadTimer) { clearInterval(S.loadTimer); S.loadTimer = null; }
}

function fail(msg, retryFn) {
  S.retryFn = retryFn || null;
  setState('error', msg || '加载失败');
  E.retry.hidden = !retryFn;
}

function clearStage() {
  if (!E.img) return;
  E.img.removeAttribute('src');
  E.img.style.width = '';
  E.img.style.height = '';
  E.img.alt = '';
  E.img.classList.remove('is-preview');
}

// 多开书目：每个 session 保存一本书的阅读位置与编目草稿等，切换时重建当前 DOM 状态。
const BOOK_SESSIONS = [];

function sessionKeyOf(rec) {
  if (!rec) return '';
  return (rec.isBook ? 'book:' : 'volume:') + String(rec.id || '');
}

function currentSessionKey() {
  return S.sessionKey || (S.record ? sessionKeyOf(S.record) : '');
}

function findSession(key) {
  return BOOK_SESSIONS.find((x) => x.key === key) || null;
}

function captureActiveSession() {
  if (!S.record) return null;
  const key = currentSessionKey();
  if (!key) return null;
  const old = findSession(key);
  if (S.catalog.data) saveCatalogDraft();
  const s = {
    key,
    record: S.record,
    title: S.bookTitle || S.record.title || '',
    volumeId: S.volumeId,
    volumeTitle: S.volumeTitle,
    volIndex: S.volIndex,
    index: S.index,
    quality: S.quality,
    fitMode: S.fitMode,
    zoom: S.zoom,
    thumbsOpen: !!S.thumbsOpen,
    panelOpen: !!S.catalog.open,
    panelTab: S.issues.tab || 'catalog',
    catalogKey: S.catalog.key,
    catalogData: S.catalog.data ? { ...S.catalog.data } : null,
    catalogRecordId: S.catalog.recordId,
    catalogSeq: S.catalog.seq,
    catalogSavedAt: S.catalog.savedAt,
    updatedAt: Date.now(),
  };
  if (old) Object.assign(old, s);
  else BOOK_SESSIONS.push(s);
  return s;
}

function syncActiveSessionMeta() {
  const key = currentSessionKey();
  const s = findSession(key);
  if (!s) return;
  s.title = S.bookTitle || (S.record && S.record.title) || s.title;
  s.volumeTitle = S.volumeTitle || s.volumeTitle;
  s.index = S.index;
  s.quality = S.quality;
  s.fitMode = S.fitMode;
  s.zoom = S.zoom;
  s.panelOpen = !!S.catalog.open;
  s.panelTab = S.issues.tab || 'catalog';
  s.thumbsOpen = !!S.thumbsOpen;
}

// ---------------------------------------------------------------- 打开/关闭
export function readerAvailable() { return isTauri; }

/** 标题栏「灵动岛」用：阅读器是否打开、是否已收起 */
export function readerShellState() {
  syncActiveSessionMeta();
  const activeKey = currentSessionKey();
  return {
    open: !!S.open,
    minimized: !!S.minimized,
    activeKey,
    books: BOOK_SESSIONS.map((x) => ({
      key: x.key,
      title: x.title || x.record.title || '未命名古籍',
      volumeTitle: x.volumeTitle || '',
      page: Number(x.index) >= 0 ? Number(x.index) + 1 : 1,
      active: x.key === activeKey,
    })),
  };
}

function emitReaderShellState() {
  try {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('naj-reader-state', { detail: readerShellState() }));
    }
  } catch (_) { /* 忽略 */ }
}

export function readerButtonHtml(idx, title) {
  if (!isTauri) return '';
  return '<button class="av-btn naj-read-btn" type="button" data-naj-read="' + idx + '"'
    + ' title="在软件内在线阅读「' + escapeAttr(title || '') + '」的图像">阅读</button>';
}

export async function openReader(record) {
  if (!isTauri) { toast('图像在线阅读仅在 Windows 桌面版可用', 'warn'); return; }
  if (!ensureDom()) { toast('阅读器界面未加载，请重启软件后再试', 'err'); return; }
  const rec = normalizeRecord(record);
  if (!rec) { toast('该条记录没有可用 ID，无法打开阅读器', 'err'); return; }
  const key = sessionKeyOf(rec);
  const existing = findSession(key);
  if (existing && (S.open || S.minimized)) { await activateReaderBook(key); return; }
  if (S.open || S.minimized) captureActiveSession();
  else BOOK_SESSIONS.length = 0;
  let session = existing;
  if (!session) {
    session = {
      key, record: rec, title: rec.title || '', volumeId: '', volumeTitle: '', volIndex: -1,
      index: 0, quality: 'normal', fitMode: 'page', zoom: 1, thumbsOpen: false,
      panelOpen: false, panelTab: 'catalog', catalogKey: '', catalogData: null,
      catalogRecordId: null, catalogSeq: null, catalogSavedAt: 0,
    };
    BOOK_SESSIONS.push(session);
  }
  await beginOpen(rec, session);
}

/** 切换到已打开的书；阅读器收起时也会打开并回到原页 */
export async function activateReaderBook(key) {
  const target = findSession(String(key));
  if (!target) return;
  if (key === currentSessionKey() && (S.open || S.minimized)) {
    if (S.minimized) resumeReader();
    emitReaderShellState();
    return;
  }
  if (S.open || S.minimized) captureActiveSession();
  await beginOpen(target.record, target);
}

/** 当前书从灵动岛“回到检索”前调用：保留会话，只收起阅读器 */
export function saveActiveReaderSession() {
  if (S.open || S.minimized) captureActiveSession();
  emitReaderShellState();
}

async function beginOpen(rec, session) {
  S.lastFocus = document.activeElement;
  S.open = true;
  S.minimized = false;
  S.panelBeforeMinimize = false;
  S.sessionKey = session.key;
  S.pendingRestore = session;
  hideResume();
  S.record = rec;
  S.bookTitle = session.title || '';
  S.volumes = [];
  S.volIndex = -1;
  S.volumeId = '';
  S.volumeTitle = '';
  S.man = null;
  S.pages = [];
  S.index = 0;
  S.quality = session.quality || 'normal';
  S.fitMode = session.fitMode || 'page';
  S.zoom = Number(session.zoom) > 0 ? session.zoom : 1;
  S.thumbsOpen = false;
  S.fullscreen = false;
  S.loadSeq++;
  S.imgSeq++;
  S.inflight.clear();
  S.imgCache.clear();
  S.lastImageError = '';
  S.lastImageMeta = null;
  // 编目草稿与测量状态：每次打开新书重置；具体草稿在 boot 里按书/册 key 读取
  S.bookMeta = null;
  S.catalog.open = false;
  S.catalog.key = '';
  S.catalog.data = null;
  S.catalog.recordId = null;
  S.catalog.seq = null;
  S.catalog.savedAt = 0;
  S.catalog.saving = false;
  S.catalog.built = false;
  if (S.catalog.draftTimer) { clearTimeout(S.catalog.draftTimer); S.catalog.draftTimer = null; }
  S.measure.active = false;
  S.measure.mode = '';
  S.measure.p1 = null;
  S.measure.p2 = null;
  S.measure.drag = null;
  S.measure.result = null;
  S.measure.pxPerCm = 0;
  S.measure.calibPage = 0;
  S.measure.pageIndex = -1;
  S.ai.busy = false;
  S.ai.categoryBusy = false;
  S.ai.result = null;
  S.ai.region = null;
  S.ai.cropMode = false;
  S.ai.cropStart = null;
  S.ai.cropEnd = null;
  S.ai.profileId = activeAiProfileId();
  S.issues.open = false;
  S.issues.tab = 'catalog';
  S.issues.bookKey = '';
  S.issues.items = [];
  S.issues.selected = new Set();
  S.issues.summarySelected = new Set();
  S.issues.editing = null;
  S.issues.editingId = null;
  S.issues.draftImage = '';
  updateIssueBadges();
  if (E.cat) E.cat.hidden = true;
  if (E.catalogPane) E.catalogPane.hidden = false;
  if (E.issuesPane) E.issuesPane.hidden = true;
  if (E.issueText) E.issueText.value = '';
  if (E.issueImageBox) E.issueImageBox.hidden = true;
  if (E.issueCancel) E.issueCancel.hidden = true;
  if (E.catBtn) E.catBtn.classList.remove('on');
  if (E.issuesBtn) E.issuesBtn.classList.remove('on');
  if (E.measureBtn) E.measureBtn.classList.remove('on');
  if (E.measureTip) E.measureTip.hidden = true;
  if (E.measureSvg) { setMeasureSvgHidden(true); E.measureSvg.innerHTML = ''; }
  if (E.catFields) E.catFields.innerHTML = '';
  if (E.catOpenRecords) E.catOpenRecords.hidden = true;
  clearStage();
  setState('hidden');
  if (E.volWrap) E.volWrap.hidden = true;
  if (E.vol) E.vol.innerHTML = '';
  if (E.thumbs) E.thumbs.hidden = true;
  if (E.thumbsBtn) {
    E.thumbsBtn.setAttribute('aria-pressed', 'false');
    E.thumbsBtn.classList.remove('on');
  }
  if (E.thumbsInner) E.thumbsInner.innerHTML = '';
  if (E.hi) { E.hi.classList.remove('on'); E.hi.textContent = '高清'; }
  if (E.original) E.original.disabled = false;
  E.img.alt = '';
  E.img.onload = null;
  E.img.onerror = null;
  setPageUi(0, 0);
  setTitle(rec.title || '图像阅读', '');
  E.footLeft.textContent = '国立公文書館デジタルアーカイブ';
  ROOT.hidden = false;
  document.body.classList.add('nr-open');
  setLoadingText('正在解析书目与图像清单…');
  setState('loading', '正在解析书目与图像清单…');
  emitReaderShellState();
  // 下一帧再取数，先让遮罩显示出来（该站响应可能 1–6 秒）
  setTimeout(() => { boot(rec); }, 30);
}

function normalizeRecord(record) {
  const r = readerRecordOf(record);
  if (!r) return null;
  return {
    id: r.id,
    title: r.title || '',
    url: r.url || '',
    isBook: r.isBook || isFilePageUrl(r.url),
    categoryPath: Array.isArray(r.categoryPath) ? r.categoryPath : [],
    fields: Array.isArray(r.fields) ? r.fields : [],
  };
}

export function closeReader() {
  if (!S.open && !S.minimized) return;
  // 多开时先关闭当前标签；还有别的书就切到相邻一本，只有最后一本才退出阅读器。
  captureActiveSession();
  const activeKey = currentSessionKey();
  const activeIdx = BOOK_SESSIONS.findIndex((x) => x.key === activeKey);
  if (BOOK_SESSIONS.length > 1 && activeIdx >= 0) {
    BOOK_SESSIONS.splice(activeIdx, 1);
    const next = BOOK_SESSIONS[Math.min(activeIdx, BOOK_SESSIONS.length - 1)] || BOOK_SESSIONS[0];
    if (next && next.record) {
      void beginOpen(next.record, next);
      return;
    }
  }
  BOOK_SESSIONS.length = 0;
  S.open = false;
  S.minimized = false;
  S.panelBeforeMinimize = false;
  S.sessionKey = '';
  S.pendingRestore = null;
  hideResume();
  S.loadSeq++;
  S.imgSeq++;
  S.retryFn = null;
  stopLoadTimer();
  if (S.catalog.draftTimer) { clearTimeout(S.catalog.draftTimer); S.catalog.draftTimer = null; }
  if (S.catalog.data) saveCatalogDraft();
  if (E.measureTip) E.measureTip.hidden = true;
  setMeasureSvgHidden(true);
  if (ROOT) ROOT.hidden = true;
  document.body.classList.remove('nr-open');
  if (S.fullscreen) {
    S.fullscreen = false;
    if (ROOT) ROOT.classList.remove('nr-fs');
    setWindowFullscreen(false).catch(() => { /* 忽略 */ });
  }
  try { if (S.lastFocus && S.lastFocus.focus) S.lastFocus.focus(); } catch (_) { /* 忽略 */ }
  emitReaderShellState();
}

/** 收起阅读器但完整保留页面/册/编目草稿/面板状态；主界面右下角出现「继续阅读」 */
export function minimizeReader() {
  if (!S.open) return;
  S.panelBeforeMinimize = !!S.catalog.open;
  if (S.catalog.draftTimer) { clearTimeout(S.catalog.draftTimer); S.catalog.draftTimer = null; }
  if (S.catalog.data) saveCatalogDraft();
  if (S.measure.active) clearMeasurement(false);
  S.open = false;
  S.minimized = true;
  if (E.measureTip) E.measureTip.hidden = true;
  setMeasureSvgHidden(true);
  if (ROOT) ROOT.hidden = true;
  document.body.classList.remove('nr-open');
  if (S.fullscreen) {
    S.fullscreen = false;
    if (ROOT) ROOT.classList.remove('nr-fs');
    setWindowFullscreen(false).catch(() => { /* 忽略 */ });
  }
  showResume();
  emitReaderShellState();
}

/** 从主界面回到原书原册原页，编目面板/草稿原样恢复 */
export function resumeReader() {
  if (!S.minimized || !ROOT) return;
  S.minimized = false;
  S.open = true;
  hideResume();
  ROOT.hidden = false;
  document.body.classList.add('nr-open');
  setTitle(displayTitle(), '国立公文書館デジタルアーカイブ');
  if (S.panelBeforeMinimize) S.catalog.open = true;
  if (S.catalog.open) {
    S.issues.open = true;
    if (!S.catalog.data) loadCatalogDraft();
    if (E.cat) E.cat.hidden = false;
    setPanelTab(S.issues.tab === 'issues' ? 'issues' : 'catalog');
  }
  if (S.issues && S.issues.open) loadIssues();
  if (!S.pages.length && S.volumeId) {
    loadVolume(S.volumeId, S.volumeTitle, S.volIndex);
  } else {
    updateSubTitle();
    requestAnimationFrame(() => {
      if (E.img && E.img.naturalWidth) {
        applyFit(S.fitMode);
        syncMeasureGeometry();
      } else if (S.pages.length) {
        showPage(S.index, { force: true });
      }
    });
  }
  emitReaderShellState();
}

function showResume() {
  if (!E.resumeBtn) return;
  const title = displayTitle();
  if (E.resumeTitle) {
    E.resumeTitle.textContent = title + (S.pages.length ? (' · 第 ' + pageNo(S.index) + ' 页') : '');
  }
  E.resumeBtn.hidden = false;
  E.resumeBtn.title = '继续阅读：' + title;
}

function hideResume() {
  if (E.resumeBtn) E.resumeBtn.hidden = true;
}

// ---------------------------------------------------------------- 启动 / 册
async function boot(rec) {
  const seq = ++S.loadSeq;
  const restore = S.pendingRestore || null;
  // 编目草稿按「整部书」保存：同一本书切换任意册都不会丢；
  // 单册记录按册保存（无法得知上级书时至少保证本册不丢）。
  S.catalog.key = rec.isBook ? ('book:' + rec.id) : ('volume:' + rec.id);
  S.issues.bookKey = S.catalog.key;
  S.issues.items = [];
  S.issues.editing = null;
  S.issues.editingId = null;
  S.issues.draftImage = '';
  updateIssueBadges();
  loadIssues().catch(() => { /* 存疑问题读取失败不影响阅读 */ });
  loadCatalogDraft();
  if (restore && restore.catalogData) {
    S.catalog.data = { ...restore.catalogData };
    S.catalog.recordId = restore.catalogRecordId || null;
    S.catalog.seq = restore.catalogSeq == null ? null : restore.catalogSeq;
    S.catalog.savedAt = restore.catalogSavedAt || 0;
    if (E.catOpenRecords) E.catOpenRecords.hidden = !S.catalog.recordId;
  }
  try {
    if (rec.isBook) {
      setLoadingText('正在读取整部书的册清单…');
      setState('loading', '正在读取整部书的册清单…');
      // /file/ 页给全部册；本书自己的 IIIF 清单通常只有 1 个总封面 canvas，
      // 但 metadata 有编/撰者等，可用于自动填充编目表单（额外 1 次请求，之后有缓存）。
      const [parsed, bookMeta] = await Promise.all([
        loadVolumes(rec.id),
        fetchManifest(rec.id).catch(() => null),
      ]);
      if (seq !== S.loadSeq || !S.open) return;
      S.bookMeta = bookMeta || null;
      S.bookTitle = parsed.bookTitle || rec.title || '';
      if (parsed.volumes.length) {
        S.volumes = parsed.volumes;
        buildVolumeSelect();
        let idx = 0;
        if (restore && restore.volumeId) {
          const found = parsed.volumes.findIndex((v) => String(v.id) === String(restore.volumeId));
          if (found >= 0) idx = found;
        }
        const v = parsed.volumes[idx];
        const targetPage = restore && String(restore.volumeId) === String(v.id) ? restore.index : null;
        await loadVolume(v.id, v.title, idx, targetPage);
      } else {
        // 回归（2026-11）：有些「簿冊」的 /file/ 页没有子册行（例如 論語百篇詩 1077384），
        // 但本记录自身的 IIIF 清单有完整页（实测 56 页）。此时不能报「没有可阅读的册」，
        // 直接把本书 ID 当作单册打开。
        S.volumes = [];
        if (E.volWrap) E.volWrap.hidden = true;
        if (E.vol) E.vol.innerHTML = '';
        await loadVolume(rec.id, rec.title, -1, restore && restore.volumeId ? restore.index : null);
      }
    } else {
      S.bookMeta = null;
      await loadVolume(rec.id, rec.title, -1, restore && restore.volumeId ? restore.index : null);
    }
    if (restore && S.open) {
      if (restore.panelOpen) openPanel(restore.panelTab || 'catalog');
      if (restore.thumbsOpen && !S.thumbsOpen) toggleThumbs(true);
    }
    if (S.pendingRestore === restore) S.pendingRestore = null;
  } catch (e) {
    if (seq !== S.loadSeq || !S.open) return;
    fail('无法打开这本图像：' + errMsg(e), () => boot(rec));
  }
}

// ---------------------------------------------------------------- 清单/册缓存
// 原站 IIIF 清单常见 0.5–3 秒、/file/ 册目录 1–3 秒；这些数据在阅读期间不会变，
// 重复打开同一本书时直接走 localStorage，避免每次「打开很慢」。
const LS_MANIFEST = 'kanseki.naj.reader.manifest.v1.';
const LS_VOLUMES = 'kanseki.naj.reader.volumes.v1.';
const MANIFEST_TTL = 30 * 24 * 3600 * 1000;
const VOLUMES_TTL = 7 * 24 * 3600 * 1000;

function cacheGet(key, ttl) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const o = JSON.parse(raw);
    if (!o || !o.savedAt || Date.now() - o.savedAt > ttl || !o.value) return null;
    return o.value;
  } catch (_) { return null; }
}

function pruneReaderTextCache() {
  try {
    const del = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && (k.startsWith(LS_MANIFEST) || k.startsWith(LS_VOLUMES))) del.push(k);
    }
    for (const k of del) localStorage.removeItem(k);
  } catch (_) { /* 忽略 */ }
}

function cacheSet(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify({ savedAt: Date.now(), value }));
    return true;
  } catch (_) {
    // 配额满：清掉清单/册缓存后重试一次（不动阅读进度）
    pruneReaderTextCache();
    try {
      localStorage.setItem(key, JSON.stringify({ savedAt: Date.now(), value }));
      return true;
    } catch (_) { return false; }
  }
}

function readManifestCache(volumeId) {
  const body = cacheGet(LS_MANIFEST + volumeId, MANIFEST_TTL);
  if (!body) return null;
  const man = parseManifest(body);
  if (man && man.pageCount > 0) return man;
  try { localStorage.removeItem(LS_MANIFEST + volumeId); } catch (_) { /* 忽略 */ }
  return null;
}

function writeManifestCache(volumeId, body) {
  if (body) cacheSet(LS_MANIFEST + volumeId, body);
}

function loadVolumes(bookId) {
  const key = String(bookId);
  const cached = cacheGet(LS_VOLUMES + key, VOLUMES_TTL);
  if (cached && Array.isArray(cached.volumes)) return Promise.resolve(cached);
  if (VOLUMES_INFLIGHT.has(key)) return VOLUMES_INFLIGHT.get(key);
  const p = (async () => {
    const { text } = await fetchText(NAJ_ORIGIN + '/file/' + encodeURIComponent(key), 20);
    const parsed = parseReaderVolumes(text);
    // 只缓存真正解析到册的结果；0 册时每次重试（可能是单册簿冊或原站改版）
    if (parsed.total > 0) cacheSet(LS_VOLUMES + key, parsed);
    return parsed;
  })().finally(() => { VOLUMES_INFLIGHT.delete(key); });
  VOLUMES_INFLIGHT.set(key, p);
  return p;
}

function buildVolumeSelect() {
  if (!E.vol) return;
  E.vol.innerHTML = '';
  for (let i = 0; i < S.volumes.length; i++) {
    const v = S.volumes[i];
    const opt = document.createElement('option');
    opt.value = String(i);
    opt.textContent = (v.no ? v.no + '. ' : '') + (v.title || ('第' + (i + 1) + '册'));
    E.vol.appendChild(opt);
  }
  E.volWrap.hidden = S.volumes.length <= 1;
  E.vol.disabled = S.volumes.length <= 1;
}

async function loadVolume(volumeId, title, volIndex, restorePage) {
  if (!S.open) return;
  const seq = ++S.loadSeq;
  S.volumeId = String(volumeId);
  S.volumeTitle = title || '';
  S.volIndex = volIndex;
  S.man = null;
  S.pages = [];
  S.index = 0;
  setPageUi(0, 0);
  if (E.vol && volIndex >= 0) E.vol.value = String(volIndex);
  setTitle(displayTitle(), '正在读取图像清单…');
  setLoadingText('正在读取图像清单…');
  setState('loading', '正在读取图像清单…');
  clearStage();
  if (E.thumbsInner) E.thumbsInner.innerHTML = '';
  try {
    const man = await fetchManifest(volumeId);
    if (seq !== S.loadSeq || !S.open) return;
    S.man = man;
    S.pages = man.canvases || [];
    S.volumeTitle = man.label || S.volumeTitle || ('册 ' + volumeId);
    setTitle(displayTitle(), '国立公文書館デジタルアーカイブ');
    if (E.original) E.original.disabled = false;
    // 编目预填 + 该册的比例尺；切换册时草稿内容不变
    prefillCatalogFromManifest(man);
    loadMeasureScaleForVolume(volumeId);
    updateCatalogSub();
    if (S.catalog.open) renderCatalogValues();
    clearMeasurement(false);
    const rawPos = readProgress(volumeId);
    const saved = restorePage != null
      ? Math.max(0, Math.min(S.pages.length - 1, Number(restorePage) || 0))
      : restoreIndex(rawPos, S.pages.length);
    buildThumbs();
    setPageUi(saved, S.pages.length);
    await showPage(saved, { force: true });
    updateLicense();
  } catch (e) {
    if (seq !== S.loadSeq || !S.open) return;
    setTitle(displayTitle(), '无法读取图像清单');
    fail('无法读取这本的图像清单：' + errMsg(e) + '\n该记录可能未公开图像，或原站暂时无法访问。', () => loadVolume(volumeId, title, volIndex));
  }
}

function fetchManifest(volumeId) {
  const key = String(volumeId);
  const cached = readManifestCache(key);
  if (cached) return Promise.resolve(cached);
  if (MANIFEST_INFLIGHT.has(key)) return MANIFEST_INFLIGHT.get(key);
  const p = (async () => {
    const url = manifestUrl(key);
    // 原站自身很慢且会偶发重置：naj_fetch 内最多 2 次尝试、每次 20 秒；
    // 这里不再叠加前端重试，失败立即给「重试」按钮，避免一次打开等 1 分钟以上。
    try {
      const { text } = await fetchText(url, 20);
      if (!text.trimStart().startsWith('{')) {
        throw new Error('原站返回的不是 IIIF 清单（可能是 HTML 页面或响应被截断）');
      }
      const man = parseManifest(text);
      if (!man || man.pageCount <= 0) {
        throw new Error('IIIF 清单里没有可显示的页（该记录可能不是逐页图像）');
      }
      writeManifestCache(key, text);
      return man;
    } catch (e) {
      throw new Error(errMsg(e) || '图像清单为空');
    }
  })().finally(() => { MANIFEST_INFLIGHT.delete(key); });
  MANIFEST_INFLIGHT.set(key, p);
  return p;
}

function displayTitle() {
  const b = String(S.bookTitle || '').trim();
  const v = String(S.volumeTitle || '').trim();
  if (b && v && b !== v) return b + ' · ' + v;
  return v || b || '图像阅读';
}

function setTitle(title, sub) {
  if (E.title) E.title.textContent = title || '图像阅读';
  if (E.sub) E.sub.textContent = sub || '国立公文書館デジタルアーカイブ';
}

function updateLicense() {
  const man = S.man || {};
  const parts = ['国立公文書館デジタルアーカイブ'];
  if (man.attribution) parts.push(man.attribution);
  if (man.license) parts.push('利用条件：' + man.license);
  E.footLeft.textContent = parts.join(' · ');
}

// ---------------------------------------------------------------- 翻页
function setPageUi(index, total) {
  S.index = total ? clampIndex(index, total) : 0;
  if (E.pageInput) {
    E.pageInput.value = total ? String(S.index + 1) : '';
    E.pageInput.disabled = !total;
    E.pageInput.max = total ? String(total) : '';
  }
  if (E.pageTotal) E.pageTotal.textContent = String(total || 0);
  const prevBtns = ROOT ? ROOT.querySelectorAll('[data-nr-prev]') : [];
  const nextBtns = ROOT ? ROOT.querySelectorAll('[data-nr-next]') : [];
  prevBtns.forEach((b) => { b.disabled = !total || S.index <= 0; });
  nextBtns.forEach((b) => { b.disabled = !total || S.index >= total - 1; });
  updateIssuePageLabel();
}

async function showPage(index, opts = {}) {
  if (!S.open || !S.pages.length) return;
  const target = clampIndex(index, S.pages.length);
  if (!opts.force && target === S.index && E.img && E.img.src && E.img.naturalWidth) return;
  if (target !== S.index) clearAiRegion();
  if (S.measure.pageIndex !== target) {
    S.measure.pageIndex = target;
    clearMeasurement(false);   // 翻页清除本次测量结果，但保留该册比例尺
  }
  S.index = target;
  setPageUi(target, S.pages.length);
  saveProgress(S.volumeId, target);
  emitReaderShellState();
  markActiveThumb();
  const canvas = S.pages[target];
  if (!canvas) return;
  const width = S.quality === 'high' ? READER_HIGH_WIDTH : READER_WIDTH;
  const url = imageRequestUrl(canvas, width);
  if (!url) { fail('该页没有可用图像地址', null); return; }
  const seq = ++S.imgSeq;
  setLoadingText('正在加载第 ' + pageNo(target) + ' 页…');
  setState('loading', '正在加载第 ' + pageNo(target) + ' 页…', { inline: true });
  // 首次打开没有上一页可看：先用 10KB 的 cover 缩略图占位，让画面立刻出现，
  // 完整 1600px 图到达后再无闪烁替换（翻页时则保留上一页，不闪白/闪黑）。
  if (!E.img.naturalWidth) {
    const thumb = thumbnailUrl(canvas, 360);
    if (thumb) {
      E.img.classList.add('is-preview');
      E.img.onload = () => {
        if (!S.open || !E.img.classList.contains('is-preview')) return;
        E.img.onload = null;
        applyFit(S.fitMode);
      };
      E.img.src = thumb;
    }
  }
  try {
    const data = await ensureImage(url);
    if (seq !== S.imgSeq || !S.open) return;
    await setImgSrc(data, target);
    if (seq !== S.imgSeq || !S.open) return;
    E.img.classList.remove('is-preview');
    setState('hidden');
    applyFit(S.fitMode);
    requestAnimationFrame(() => syncMeasureGeometry());
    updateSubTitle();
    schedulePreload();
  } catch (e) {
    if (seq !== S.imgSeq || !S.open) return;
    fail('第 ' + pageNo(target) + ' 页图像加载失败：' + errMsg(e), () => showPage(target, { force: true }));
  }
}

async function setImgSrc(src, target) {
  const img = E.img;
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (ok, err) => {
      if (done) return;
      done = true;
      img.onload = null;
      img.onerror = null;
      if (ok) {
        img.alt = (displayTitle() + ' 第 ' + pageNo(target) + ' 页');
        img.classList.remove('is-preview');
        resolve();
      } else reject(err || new Error('图像无法显示'));
    };
    img.onload = () => finish(true);
    img.onerror = () => finish(false, new Error('图像无法显示（可能被原站拒绝或格式不支持）'));
    img.src = src;
    if (img.complete && img.naturalWidth > 0) finish(true);
  });
}

function updateSubTitle() {
  if (!E.sub) return;
  setTitle(displayTitle(), '第 ' + pageNo(S.index) + ' / ' + S.pages.length + ' 页 · 国立公文書館デジタルアーカイブ');
}

async function ensureImage(url) {
  if (S.imgCache.has(url)) {
    const v = S.imgCache.get(url);
    S.imgCache.delete(url); S.imgCache.set(url, v);
    return v;
  }
  if (S.inflight.has(url)) return S.inflight.get(url);
  const p = fetchImageData(url).then((data) => {
    rememberImage(url, data);
    return data;
  }).finally(() => { S.inflight.delete(url); });
  S.inflight.set(url, p);
  return p;
}

async function fetchImageData(url) {
  if (!/^https:\/\/www\.digital\.archives\.go\.jp\//.test(String(url || ''))) {
    throw new Error('图像地址不在国立公文書館域名内，已拒绝加载');
  }
  if (!isTauri) return url;
  try {
    const r = await invoke('naj_reader_image', { url });
    if (r && r.data_url) {
      S.lastImageError = '';
      S.lastImageMeta = { cached: !!r.cached, bytes: r.bytes, mime: r.mime };
      return r.data_url;
    }
  } catch (e) {
    S.lastImageError = errMsg(e);
  }
  return url;
}

function rememberImage(url, data) {
  if (!url || !data) return;
  S.imgCache.set(url, data);
  while (S.imgCache.size > MAX_IMG_CACHE) {
    const first = S.imgCache.keys().next().value;
    S.imgCache.delete(first);
  }
}

function schedulePreload() {
  const width = S.quality === 'high' ? READER_HIGH_WIDTH : READER_WIDTH;
  // 打开某本书后自动预载后续图像（默认向后 8 页、向前 1 页），
  // 这样连续翻页时大多数页已经在缓存里；预载失败静默，不影响当前页。
  const idxs = [];
  for (let d = 1; d <= 8; d++) {
    const i = S.index + d;
    if (i < S.pages.length) idxs.push(i);
  }
  if (S.index - 1 >= 0) idxs.push(S.index - 1);
  if (!idxs.length) return;
  setTimeout(() => {
    if (!S.open) return;
    idxs.forEach((i, n) => {
      setTimeout(() => {
        if (!S.open) return;
        const c = S.pages[i];
        if (!c) return;
        const u = imageRequestUrl(c, width);
        if (!u || S.imgCache.has(u) || S.inflight.has(u)) return;
        ensureImage(u).catch(() => { /* 预加载失败不影响当前页 */ });
      }, n * 90);
    });
  }, 220);
}

// ---------------------------------------------------------------- 缩放 / 拖动
function applyFit(mode) {
  if (!E.img || !E.img.naturalWidth) return;
  S.fitMode = mode;
  if (mode === 'custom') { applyZoom(); return; }
  const z = fitScale({
    mode,
    viewW: E.stage.clientWidth,
    viewH: E.stage.clientHeight,
    imgW: E.img.naturalWidth,
    imgH: E.img.naturalHeight,
    pad: 24,
  });
  setZoom(z, { fit: mode, keepCenter: false });
}

function applyZoom() {
  if (!E.img || !E.img.naturalWidth) return;
  E.img.style.width = Math.max(1, Math.round(E.img.naturalWidth * S.zoom)) + 'px';
  E.img.style.height = 'auto';
  if (E.zoomLabel) E.zoomLabel.textContent = zoomPercent(S.zoom) + '%';
  E.canvas.classList.toggle('is-zoomed', E.img.naturalWidth * S.zoom > E.stage.clientWidth - 40);
}

function setZoom(z, opts = {}) {
  if (!E.img || !E.img.naturalWidth) return;
  const stage = E.stage;
  const oldRect = E.img.getBoundingClientRect();
  const oldW = oldRect.width || 1;
  const oldH = oldRect.height || 1;
  const cx = (stage.scrollLeft + stage.clientWidth / 2) / oldW;
  const cy = (stage.scrollTop + stage.clientHeight / 2) / oldH;
  const nz = clampZoom(z);
  S.zoom = nz;
  if (opts.fit) S.fitMode = opts.fit;
  else S.fitMode = 'custom';
  applyZoom();
  if (opts.keepCenter === false) {
    stage.scrollLeft = 0;
    stage.scrollTop = 0;
  } else if (E.canvas.classList.contains('is-zoomed')) {
    const nw = E.img.getBoundingClientRect().width;
    const nh = E.img.getBoundingClientRect().height;
    stage.scrollLeft = Math.max(0, cx * nw - stage.clientWidth / 2);
    stage.scrollTop = Math.max(0, cy * nh - stage.clientHeight / 2);
  }
  requestAnimationFrame(() => syncMeasureGeometry());
}

function zoomBy(factor) {
  if (!E.img || !E.img.naturalWidth) return;
  setZoom(S.zoom * factor);
}

function toggleQuality() {
  S.quality = S.quality === 'high' ? 'normal' : 'high';
  if (E.hi) {
    E.hi.classList.toggle('on', S.quality === 'high');
    E.hi.textContent = S.quality === 'high' ? '标准' : '高清';
  }
  if (S.pages.length) showPage(S.index, { force: true });
}

function bindPan() {
  const stage = E.stage;
  let dragging = false;
  let sx = 0, sy = 0, sl = 0, st = 0;
  const touchPoints = new Map();
  let pinching = false;
  let pinchStartDist = 0;
  let pinchStartZoom = 1;
  stage.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'touch') {
      touchPoints.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (touchPoints.size === 2) {
        const pts = Array.from(touchPoints.values());
        pinchStartDist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
        pinchStartZoom = S.zoom;
        pinching = true;
        dragging = false;
        stage.classList.add('is-pinching');
      }
    }
    if (e.button !== 0) return;
    if (S.measure.active) return;   // 测量模式由 bindMeasure 接管，避免拖动画面
    if (e.target.closest('button, input, select')) return;
    dragging = true;
    sx = e.clientX; sy = e.clientY; sl = stage.scrollLeft; st = stage.scrollTop;
    stage.classList.add('is-panning');
    try { stage.setPointerCapture(e.pointerId); } catch (_) { /* 忽略 */ }
  });
  stage.addEventListener('pointermove', (e) => {
    if (e.pointerType === 'touch' && touchPoints.has(e.pointerId)) {
      touchPoints.set(e.pointerId, { x: e.clientX, y: e.clientY });
    }
    if (pinching && touchPoints.size >= 2) {
      const pts = Array.from(touchPoints.values());
      const d = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      if (pinchStartDist > 0) setZoom(pinchStartZoom * d / pinchStartDist, { keepCenter: true });
      if (e.cancelable) e.preventDefault();
      return;
    }
    if (!dragging) return;
    stage.scrollLeft = sl - (e.clientX - sx);
    stage.scrollTop = st - (e.clientY - sy);
  });
  const end = (e) => {
    if (e.pointerType === 'touch') touchPoints.delete(e.pointerId);
    if (touchPoints.size < 2) {
      pinching = false;
      stage.classList.remove('is-pinching');
    }
    if (!dragging) return;
    dragging = false;
    stage.classList.remove('is-panning');
    try { stage.releasePointerCapture(e.pointerId); } catch (_) { /* 忽略 */ }
  };
  stage.addEventListener('pointerup', end);
  stage.addEventListener('pointercancel', end);
  stage.addEventListener('dragstart', (e) => e.preventDefault());
  stage.addEventListener('dblclick', (e) => {
    if (e.target.closest('button')) return;
    if (S.fitMode === 'width') setZoom(1); else applyFit('width');
  });
  let wheelAcc = 0;
  let wheelLock = false;
  let wheelTimer = 0;
  stage.addEventListener('wheel', (e) => {
    // Ctrl/Command + 滚轮：缩放
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      zoomBy(e.deltaY < 0 ? 1.12 : 1 / 1.12);
      return;
    }
    if (S.measure.active) return;
    // 放大后可先用滚轮查看页面顶部/底部；到边后继续滚才翻页
    const zoomed = E.canvas && E.canvas.classList.contains('is-zoomed');
    if (zoomed) {
      const atTop = stage.scrollTop <= 0;
      const atBottom = stage.scrollTop + stage.clientHeight >= stage.scrollHeight - 2;
      if (!((e.deltaY < 0 && atTop) || (e.deltaY > 0 && atBottom))) return;
    }
    e.preventDefault();
    if (wheelLock) return;
    wheelAcc += e.deltaY;
    if (Math.abs(wheelAcc) < 36) return;
    const dir = wheelAcc > 0 ? 1 : -1;
    wheelAcc = 0;
    if ((dir > 0 && S.index >= S.pages.length - 1) || (dir < 0 && S.index <= 0)) return;
    wheelLock = true;
    showPage(S.index + dir);
    clearTimeout(wheelTimer);
    wheelTimer = setTimeout(() => { wheelLock = false; }, 220);
  }, { passive: false });
}

// ---------------------------------------------------------------- 缩略图
function buildThumbs() {
  if (!E.thumbsInner) return;
  E.thumbsInner.innerHTML = '';
  const frag = document.createDocumentFragment();
  for (let i = 0; i < S.pages.length; i++) {
    const c = S.pages[i];
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'nr-thumb';
    b.dataset.idx = String(i);
    b.title = '第 ' + pageNo(i) + ' 页';
    const img = document.createElement('img');
    img.loading = 'lazy';
    img.decoding = 'async';
    img.alt = '';
    const u = thumbnailUrl(c, 150);
    if (u) img.src = u;
    img.onerror = () => { img.style.display = 'none'; };
    const n = document.createElement('span');
    n.className = 'nr-thumb-no';
    n.textContent = String(pageNo(i));
    b.appendChild(img);
    b.appendChild(n);
    frag.appendChild(b);
  }
  E.thumbsInner.appendChild(frag);
  markActiveThumb();
}

function markActiveThumb() {
  if (!E.thumbsInner) return;
  const prev = E.thumbsInner.querySelector('.nr-thumb.on');
  if (prev) prev.classList.remove('on');
  const cur = E.thumbsInner.querySelector('.nr-thumb[data-idx="' + S.index + '"]');
  if (cur) cur.classList.add('on');
}

function toggleThumbs(force) {
  const next = typeof force === 'boolean' ? force : !S.thumbsOpen;
  S.thumbsOpen = next;
  if (E.thumbs) E.thumbs.hidden = !next;
  if (E.thumbsBtn) {
    E.thumbsBtn.setAttribute('aria-pressed', String(next));
    E.thumbsBtn.classList.toggle('on', next);
  }
  if (next) {
    markActiveThumb();
    setTimeout(() => {
      try { E.thumbsInner.querySelector('.nr-thumb.on')?.scrollIntoView({ block: 'nearest' }); } catch (_) { /* 忽略 */ }
    }, 0);
  }
  setTimeout(() => {
    if (S.pages.length && E.img.naturalWidth) applyFit(S.fitMode);
    syncMeasureGeometry();
  }, 30);
}

// ---------------------------------------------------------------- 全屏
async function setWindowFullscreen(value) {
  if (!isTauri) {
    if (value && document.documentElement.requestFullscreen) await document.documentElement.requestFullscreen();
    else if (!value && document.exitFullscreen) await document.exitFullscreen();
    return;
  }
  const label = (window.__TAURI_INTERNALS__.metadata?.currentWindow?.label)
    || (window.__TAURI_INTERNALS__.metadata?.currentWebview?.label) || 'main';
  await invoke('plugin:window|set_fullscreen', { label, value: !!value });
}

async function toggleFullscreen() {
  const want = !S.fullscreen;
  try {
    await setWindowFullscreen(want);
    S.fullscreen = want;
    if (ROOT) ROOT.classList.toggle('nr-fs', want);
    setTimeout(() => { if (S.pages.length && E.img.naturalWidth) applyFit(S.fitMode); }, 120);
  } catch (e) {
    toast('全屏切换失败：' + errMsg(e), 'err');
  }
}

// ---------------------------------------------------------------- 进度
function saveProgress(volumeId, index) {
  try { localStorage.setItem(progressKey(volumeId), String(index)); } catch (_) { /* 忽略 */ }
}
function readProgress(volumeId) {
  try { return localStorage.getItem(progressKey(volumeId)); } catch (_) { return null; }
}

// ---------------------------------------------------------------- 事件
function bindDom(el) {
  if (S.bound) return;
  S.bound = true;
  if (E.issueSelectAll) {
    E.issueSelectAll.addEventListener('change', () => {
      const on = !!E.issueSelectAll.checked;
      S.issues.selected = new Set(on ? (S.issues.items || []).map((x) => x.id) : []);
      renderIssues();
    });
  }
  el.addEventListener('click', (e) => {
    const t = e.target;
    if (t.closest('[data-nr-minimize]')) { minimizeReader(); return; }
    if (t.closest('[data-nr-close]')) { closeReader(); return; }
    if (t.closest('[data-nr-original]')) {
      const id = S.volumeId || (S.record && S.record.id);
      if (id) openExternal(viewerUrl(id));
      return;
    }
    if (t.closest('[data-nr-prev]')) { showPage(S.index - 1); return; }
    if (t.closest('[data-nr-next]')) { showPage(S.index + 1); return; }
    if (t.closest('[data-nr-zoom-in]')) { zoomBy(1.25); return; }
    if (t.closest('[data-nr-zoom-out]')) { zoomBy(1 / 1.25); return; }
    if (t.closest('[data-nr-zoom-reset]')) { applyFit('width'); return; }
    if (t.closest('[data-nr-fit-width]')) { applyFit('width'); return; }
    if (t.closest('[data-nr-fit-page]')) { applyFit('page'); return; }
    if (t.closest('[data-nr-hi]')) { toggleQuality(); return; }
    if (t.closest('[data-nr-download-image]')) { downloadCurrentImage(); return; }
    if (t.closest('[data-nr-download-book]')) { downloadCurrentBook(); return; }
    if (t.closest('[data-nr-thumbs]')) { toggleThumbs(); return; }
    if (t.closest('[data-nr-cat-toggle]')) { toggleCatalog(); return; }
    if (t.closest('[data-nr-issues-toggle]')) { toggleIssues(); return; }
    if (t.closest('[data-nr-ai-toggle]')) { toggleAi(); return; }
    if (t.closest('[data-nr-ai-refresh]')) { refreshAiProfiles(); return; }
    if (t.closest('[data-nr-ai-crop]')) { startAiCrop(); return; }
    if (t.closest('[data-nr-ai-crop-clear]')) { clearAiRegion(); setAiStatus('已清除框选，恢复整页识别。'); return; }
    if (t.closest('[data-nr-ai-read]')) { runAiRead(); return; }
    if (t.closest('[data-nr-ai-copy]') || t.closest('[data-nr-ai-copy2]')) { copyAiText(); return; }
    if (t.closest('[data-nr-ai-fill]') || t.closest('[data-nr-ai-fill2]')) { fillAiLayout(); return; }
    if (t.closest('[data-nr-ai-category]')) { aiJudgeCategory(); return; }
    if (t.closest('[data-nr-kanseki-lookup]')) { openKansekiLookup(); return; }
    if (t.closest('[data-nr-panel-tab]')) { setPanelTab(t.closest('[data-nr-panel-tab]').dataset.nrPanelTab); return; }
    if (t.closest('[data-nr-cat-close]')) { closePanel(); return; }
    if (t.closest('[data-nr-issue-save]')) { saveIssueFromComposer(); return; }
    if (t.closest('[data-nr-issue-cancel]')) { clearIssueComposer(); return; }
    if (t.closest('[data-nr-issue-paste]')) { pasteIssueImage(); return; }
    if (t.closest('[data-nr-issue-remove-img]')) { S.issues.draftImage = ''; showIssueImagePreview(); return; }
    if (t.closest('[data-nr-issue-export]')) { exportIssues(); return; }
    if (t.closest('[data-nr-issue-export-selected]')) { exportSelectedIssues(); return; }
    if (t.closest('[data-nr-issue-delete-selected]')) { deleteSelectedIssues(); return; }
    if (t.closest('[data-nr-issue-summary]')) { openIssueSummary(); return; }
    const issueAct = t.closest('[data-issue-act]');
    if (issueAct) {
      const issue = (S.issues.items || []).find((x) => x.id === issueAct.dataset.issueId);
      if (issue) {
        if (issueAct.dataset.issueAct === 'jump') jumpToIssue(issue);
        else if (issueAct.dataset.issueAct === 'word') copyIssueToWord(issue);
        else if (issueAct.dataset.issueAct === 'edit') openIssueEditor(issue);
        else if (issueAct.dataset.issueAct === 'delete') deleteIssueById(issue.id);
      }
      return;
    }
    if (t.closest('[data-nr-save]')) { saveCatalog(); return; }
    if (t.closest('[data-nr-copy-symbol]')) { copySymbol(t.closest('[data-nr-copy-symbol]').getAttribute('data-nr-copy-symbol')); return; }
    if (t.closest('[data-nr-copy-settings]')) { openCopyPicker(); return; }
    if (t.closest('[data-nr-copy-fields]')) { copyCatalog(); return; }
    if (t.closest('[data-nr-open-records]')) { openCatalogView(); return; }
    if (t.closest('[data-nr-measure-toggle]')) { toggleMeasure(); return; }
    if (t.closest('[data-nr-calibrate]')) { startCalibration(); return; }
    if (t.closest('[data-nr-meas-rect]')) { startRectMeasurement(); return; }
    if (t.closest('[data-nr-meas-line]')) { startLineMeasurement(); return; }
    if (t.closest('[data-nr-meas-clear]')) { clearScale(); return; }
    if (t.closest('[data-nr-fill-format]')) { fillMeasurementToFormat(); return; }
    if (t.closest('[data-nr-copy-meas]')) { copyMeasurement(); return; }
    if (t.closest('[data-nr-fullscreen]')) { toggleFullscreen(); return; }
    if (t.closest('[data-nr-retry]')) { const f = S.retryFn; if (f) f(); return; }
    const th = t.closest('.nr-thumb');
    if (th && th.dataset.idx != null) {
      e.preventDefault();
      showPage(Number(th.dataset.idx));
    }
  });
  el.addEventListener('input', (e) => {
    const f = e.target && e.target.dataset ? e.target.dataset.catField : '';
    if (f) onCatalogInput(f, e.target.value);
  });
  el.addEventListener('paste', onIssuePaste, true);
  if (E.issueText) E.issueText.addEventListener('paste', onIssuePaste, true);
  if (E.canvas) E.canvas.addEventListener('pointerdown', onAiCropDown, true);
  if (E.aiCrop) {
    E.aiCrop.addEventListener('pointerdown', onAiCropDown);
    E.aiCrop.addEventListener('pointermove', onAiCropMove);
    E.aiCrop.addEventListener('pointerup', onAiCropUp);
    E.aiCrop.addEventListener('pointercancel', onAiCropUp);
  }
  el.addEventListener('change', (e) => {
    if (e.target === E.aiMode) {
      S.ai.mode = E.aiMode.value || 'both';
      setAiStatus('识别方式：' + (E.aiMode.options[E.aiMode.selectedIndex] || {}).text);
      return;
    }
    if (e.target === E.aiProfile) {
      S.ai.profileId = E.aiProfile.value;
      setReaderAiProfileId(S.ai.profileId);
      setAiStatus('当前：' + aiProfileLabel(getAiProfile(S.ai.profileId)));
      return;
    }
    if (e.target === E.vol) {
      const i = Number(E.vol.value);
      const v = S.volumes[i];
      if (v) loadVolume(v.id, v.title, i);
    }
  });
  E.pageInput?.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    const n = Number(E.pageInput.value);
    if (Number.isFinite(n)) showPage(n - 1); else setPageUi(S.index, S.pages.length);
    E.pageInput.blur();
  });
  E.pageInput?.addEventListener('blur', () => { setPageUi(S.index, S.pages.length); });
  window.addEventListener('resize', () => {
    if (!S.open || !E.img || !E.img.naturalWidth) return;
    clearTimeout(S.resizeTimer);
    S.resizeTimer = setTimeout(() => {
      if (S.fitMode !== 'custom') applyFit(S.fitMode);
      else syncMeasureGeometry();
    }, 160);
  });
  bindPan();
  bindMeasure();
  document.addEventListener('keydown', onKeydown, true);
}

function onKeydown(e) {
  if (!S.open) return;
  const tag = (e.target && e.target.tagName) || '';
  const inInput = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
  if (e.key === 'Escape') {
    e.preventDefault(); e.stopPropagation();
    if (S.measure.active) { cancelMeasurement(true); return; }
    closeReader();
    return;
  }
  if (inInput) return;
  const k = e.key;
  if (k === 'ArrowLeft' || k === 'PageUp') { e.preventDefault(); e.stopPropagation(); showPage(S.index - 1); }
  else if (k === 'ArrowRight' || k === 'PageDown' || k === ' ') { e.preventDefault(); e.stopPropagation(); showPage(S.index + 1); }
  else if (k === 'Home') { e.preventDefault(); e.stopPropagation(); showPage(0); }
  else if (k === 'End') { e.preventDefault(); e.stopPropagation(); showPage(S.pages.length - 1); }
  else if (k === '+' || k === '=') { e.preventDefault(); e.stopPropagation(); zoomBy(1.25); }
  else if (k === '-') { e.preventDefault(); e.stopPropagation(); zoomBy(1 / 1.25); }
  else if (k === '0') { e.preventDefault(); e.stopPropagation(); applyFit('width'); }
  else if (k === '1') { e.preventDefault(); e.stopPropagation(); setZoom(1); }
  else if (k === 'f' || k === 'F') { e.preventDefault(); e.stopPropagation(); toggleFullscreen(); }
  else if (k === 't' || k === 'T') { e.preventDefault(); e.stopPropagation(); toggleThumbs(); }
}

// ---------------------------------------------------------------- 编目面板（V1.15）
const CAT_DRAFT_PREFIX = 'kanseki.naj.reader.catalog.v1.';
const SCALE_PREFIX = 'kanseki.naj.reader.scale.v1.';

function emptyCatalogData() {
  const d = createEmptyRecord();
  const out = {};
  for (const f of ALL_FIELDS) out[f] = d[f] == null ? '' : String(d[f]);
  return out;
}

function loadCatalogDraft() {
  const key = S.catalog.key;
  let saved = null;
  if (key) {
    try {
      const raw = localStorage.getItem(CAT_DRAFT_PREFIX + key);
      if (raw) saved = JSON.parse(raw);
    } catch (_) { /* 忽略坏草稿 */ }
  }
  const base = emptyCatalogData();
  if (saved && saved.data) {
    for (const f of ALL_FIELDS) {
      if (saved.data[f] != null) base[f] = String(saved.data[f]);
    }
  }
  S.catalog.data = base;
  S.catalog.recordId = saved && saved.recordId ? String(saved.recordId) : null;
  S.catalog.seq = saved && saved.seq != null ? saved.seq : null;
  S.catalog.savedAt = saved && saved.savedAt ? Number(saved.savedAt) : 0;
  if (E.catOpenRecords) E.catOpenRecords.hidden = !S.catalog.recordId;
  if (E.catStatus) {
    E.catStatus.className = 'nr-cat-status';
    E.catStatus.textContent = '';
  }
}

function saveCatalogDraft() {
  if (!S.catalog.key || !S.catalog.data) return;
  try {
    localStorage.setItem(CAT_DRAFT_PREFIX + S.catalog.key, JSON.stringify({
      data: S.catalog.data,
      recordId: S.catalog.recordId,
      seq: S.catalog.seq,
      savedAt: Date.now(),
    }));
  } catch (_) { /* 配额满/隐私模式：不影响内存中的表单 */ }
}

function scheduleCatalogDraft() {
  if (S.catalog.draftTimer) clearTimeout(S.catalog.draftTimer);
  S.catalog.draftTimer = setTimeout(() => { S.catalog.draftTimer = null; saveCatalogDraft(); }, 300);
}

function onCatalogInput(field, value) {
  if (!S.catalog.data || !FIELD_DEFS[field]) return;
  S.catalog.data[field] = value;
  scheduleCatalogDraft();
  if (E.catStatus && !S.catalog.saving) {
    E.catStatus.className = 'nr-cat-status';
    E.catStatus.textContent = '';
  }
}

function buildCatalogForm() {
  if (S.catalog.built || !E.catFields) return;
  S.catalog.built = true;
  const frag = document.createDocumentFragment();
  for (const f of ALL_FIELDS) {
    const def = FIELD_DEFS[f];
    const wrap = document.createElement('div');
    wrap.className = 'nr-cat-field';
    wrap.dataset.field = f;
    const label = document.createElement('label');
    label.setAttribute('for', 'nrcat-' + f);
    label.textContent = def.label || f;
    if (f === 'category') {
      const ai = document.createElement('button');
      ai.type = 'button';
      ai.className = 'nr-btn nr-ai-cat-btn';
      ai.dataset.nrAiCategory = '1';
      ai.textContent = 'AI 判断';
      ai.title = '结合中国古籍总目/全球汉籍合璧工程类目表判断类目';
      label.appendChild(ai);
    }
    // V1.17：全部改为选填；不再显示必填星号
    const input = document.createElement('textarea');
    input.id = 'nrcat-' + f;
    input.dataset.catField = f;
    input.placeholder = '';
    input.rows = 2;
    wrap.appendChild(label);
    wrap.appendChild(input);
    frag.appendChild(wrap);
  }
  E.catFields.appendChild(frag);
}

function renderCatalogValues() {
  if (!S.catalog.data || !E.catFields) return;
  for (const f of ALL_FIELDS) {
    const input = E.catFields.querySelector('[data-cat-field="' + f + '"]');
    if (!input) continue;
    const v = S.catalog.data[f] == null ? '' : String(S.catalog.data[f]);
    if (document.activeElement !== input) input.value = v;
  }
}

function setCatalogFieldValue(field, value) {
  if (!S.catalog.data) S.catalog.data = emptyCatalogData();
  S.catalog.data[field] = value;
  if (E.catFields) {
    const input = E.catFields.querySelector('[data-cat-field="' + field + '"]');
    if (input) input.value = value;
  }
  scheduleCatalogDraft();
}

function updateCatalogSub() {
  if (!E.catSub) return;
  const name = S.bookTitle || S.volumeTitle || (S.record && S.record.title) || '当前书';
  E.catSub.textContent = name;
}

function setPanelTab(tab) {
  S.issues.tab = (tab === 'issues' || tab === 'ai') ? tab : 'catalog';
  if (E.catalogPane) E.catalogPane.hidden = S.issues.tab !== 'catalog';
  if (E.issuesPane) E.issuesPane.hidden = S.issues.tab !== 'issues';
  if (E.aiPane) E.aiPane.hidden = S.issues.tab !== 'ai';
  if (ROOT) {
    ROOT.querySelectorAll('[data-nr-panel-tab]').forEach((b) => {
      const on = b.dataset.nrPanelTab === S.issues.tab;
      b.classList.toggle('on', on);
      b.setAttribute('aria-selected', String(on));
    });
  }
  if (E.catBtn) {
    const on = S.catalog.open && S.issues.tab === 'catalog';
    E.catBtn.classList.toggle('on', on);
    E.catBtn.setAttribute('aria-pressed', String(on));
  }
  if (E.issuesBtn) {
    const on = S.catalog.open && S.issues.tab === 'issues';
    E.issuesBtn.classList.toggle('on', on);
    E.issuesBtn.setAttribute('aria-pressed', String(on));
  }
  if (E.aiBtn) {
    const on = S.catalog.open && S.issues.tab === 'ai';
    E.aiBtn.classList.toggle('on', on);
    E.aiBtn.setAttribute('aria-pressed', String(on));
  }
  if (S.issues.tab === 'issues') {
    updateIssuePageLabel();
    loadIssues().catch(() => { /* 忽略 */ });
  } else if (S.issues.tab === 'ai') {
    refreshAiProfiles();
  } else {
    buildCatalogForm();
    renderCatalogValues();
    updateCatalogSub();
  }
}

function openPanel(tab) {
  if (!S.catalog.data) loadCatalogDraft();
  S.catalog.open = true;
  S.issues.open = true;
  if (E.cat) E.cat.hidden = false;
  setPanelTab(tab);
  if (S.issues.tab === 'catalog') {
    buildCatalogForm();
    renderCatalogValues();
    updateCatalogSub();
  }
  setTimeout(() => {
    if (S.pages.length && E.img.naturalWidth) applyFit(S.fitMode);
    syncMeasureGeometry();
  }, 40);
}

function closePanel() {
  S.catalog.open = false;
  S.issues.open = false;
  if (E.cat) E.cat.hidden = true;
  if (E.catBtn) { E.catBtn.classList.remove('on'); E.catBtn.setAttribute('aria-pressed', 'false'); }
  if (E.issuesBtn) { E.issuesBtn.classList.remove('on'); E.issuesBtn.setAttribute('aria-pressed', 'false'); }
  if (E.aiBtn) { E.aiBtn.classList.remove('on'); E.aiBtn.setAttribute('aria-pressed', 'false'); }
  saveCatalogDraft();
  if (S.measure.active) clearMeasurement(false);
  setTimeout(() => {
    if (S.pages.length && E.img.naturalWidth) applyFit(S.fitMode);
    syncMeasureGeometry();
  }, 40);
}

function toggleCatalog(force) {
  const wantOpen = typeof force === 'boolean' ? force : null;
  if (wantOpen === false) { closePanel(); return; }
  if (wantOpen !== true) {
    if (S.catalog.open && S.issues.tab === 'catalog') { closePanel(); return; }
    openPanel('catalog');
    return;
  }
  openPanel('catalog');
}

function toggleIssues() {
  if (S.catalog.open && S.issues.tab === 'issues') { closePanel(); return; }
  openPanel('issues');
}

function toggleAi() {
  if (S.catalog.open && S.issues.tab === 'ai') { closePanel(); return; }
  openPanel('ai');
}

// ---------------------------------------------------------------- AI 阅读 / 版式 / 文字（V1.18）
function setAiStatus(text, cls) {
  if (!E.aiStatus) return;
  E.aiStatus.className = 'nr-cat-status' + (cls ? ' ' + cls : '');
  E.aiStatus.textContent = text || '';
}

function refreshAiProfiles() {
  if (!E.aiProfile) return;
  const profiles = listAiProfiles();
  E.aiProfile.textContent = '';
  if (!profiles.length) {
    const o = document.createElement('option');
    o.value = '';
    o.textContent = '未配置 AI';
    E.aiProfile.appendChild(o);
    E.aiProfile.disabled = true;
    setAiStatus('请先在「设置 → API 管理」添加 API Key，并选用支持图像输入的模型（如 GPT-4o、Qwen-VL）。');
    return;
  }
  E.aiProfile.disabled = false;
  for (const p of profiles) {
    const o = document.createElement('option');
    o.value = p.id;
    o.textContent = aiProfileLabel(p);
    E.aiProfile.appendChild(o);
  }
  const selected = S.ai.profileId || activeAiProfileId();
  S.ai.profileId = profiles.some((p) => p.id === selected) ? selected : profiles[0].id;
  E.aiProfile.value = S.ai.profileId;
  if (!E.aiStatus || !E.aiStatus.textContent) setAiStatus('当前：' + aiProfileLabel(getAiProfile(S.ai.profileId)) + '。点击「阅读当前页」开始。');
}

function parseAiJson(raw) {
  let s = String(raw || '').trim();
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) s = fence[1].trim();
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  if (a >= 0 && b > a) {
    try { return JSON.parse(s.slice(a, b + 1)); } catch (_) { /* 落到原文 */ }
  }
  return null;
}

function aiLayoutText(parsed) {
  if (!parsed) return '';
  const v = parsed.layout || parsed['版式'] || parsed.layout_text;
  if (typeof v === 'string' && v.trim()) return v.trim();
  if (v && typeof v === 'object') return Object.entries(v).map(([k, x]) => k + '：' + x).join('；');
  const f = parsed.layout_fields;
  if (f && typeof f === 'object') return Object.entries(f).map(([k, x]) => k + '：' + x).join('；');
  return '';
}

async function runAiRead() {
  if (S.ai.busy) return;
  if (!S.pages.length) { setAiStatus('当前没有可阅读的页面。', 'err'); return; }
  const profile = getAiProfile(S.ai.profileId);
  if (!profile) { setAiStatus('请先在「设置 → API 管理」配置 AI。', 'err'); return; }
  S.ai.busy = true;
  if (E.aiRead) E.aiRead.disabled = true;
  const copyBtn = document.getElementById('nrAiCopy') || E.aiCopy;
  const fillBtn = document.getElementById('nrAiFill') || E.aiFill;
  if (copyBtn) copyBtn.setAttribute('hidden', '');
  if (fillBtn) fillBtn.setAttribute('hidden', '');
  setAiStatus('AI 正在阅读第 ' + pageNo(S.index) + ' 页…');
  try {
    const mode = S.ai.mode || 'both';
    const region = S.ai.region;
    const dataUrl = region ? dataUrlFromRegion(region) : await dataUrlFromCurrentPage(Math.min(READER_WIDTH || 1600, 1600));
    if (!dataUrl) throw new Error('无法取得当前页图像');
    const prompt = aiPromptForMode(mode) + (region ? '\n注意：这张图是从整页中框选出来的局部，请只依据该局部作答。' : '');
    const r = await aiChat(visionMessages(dataUrl, prompt), {
      profileId: profile.id, maxTokens: 4000, temperature: 0.1, timeoutSecs: 300,
    });
    const parsed = parseAiJson(r.content);
    const text = (mode === 'layout') ? '' : (parsed ? String(parsed.text || parsed['識文'] || parsed['文字'] || '').trim() : String(r.content || '').trim());
    const layout = (mode === 'text') ? '' : aiLayoutText(parsed);
    if (E.aiText) E.aiText.value = text;
    if (E.aiLayout) E.aiLayout.value = layout;
    S.ai.result = { text, layout, parsed, raw: r.content, model: r.model || profile.model, region: region ? { ...region } : null, mode };
    if (copyBtn) { if (text) copyBtn.removeAttribute('hidden'); else copyBtn.setAttribute('hidden', ''); }
    if (fillBtn) { if (layout) fillBtn.removeAttribute('hidden'); else fillBtn.setAttribute('hidden', ''); }
    if (E.aiNotes) {
      const notes = parsed && Array.isArray(parsed.notes) ? parsed.notes : [];
      E.aiNotes.textContent = notes.length ? '需复核：' + notes.join('；') : '';
    }
    setAiStatus('已识别' + (region ? '（框选区域）' : '') + ' · ' + (r.model || profile.model) + (parsed && parsed.confidence != null ? ' · 置信度 ' + parsed.confidence : ''));
  } catch (e) {
    setAiStatus('AI 阅读失败：' + errMsg(e) + '。若提示不支持图像，请在设置中换用支持视觉的模型（如 GPT-4o、Qwen-VL）。', 'err');
  } finally {
    S.ai.busy = false;
    if (E.aiRead) E.aiRead.disabled = false;
  }
}

async function copyAiText() {
  const text = (E.aiText && E.aiText.value) || '';
  if (!text.trim()) { setAiStatus('没有可复制的识别文字。', 'warn'); return; }
  const ok = await writeClipboard(text);
  setAiStatus(ok ? '已复制识别文字' : '复制失败：剪贴板不可用', ok ? 'ok' : 'err');
}

function fillAiLayout() {
  const layout = (E.aiLayout && E.aiLayout.value) || '';
  if (!layout.trim()) { setAiStatus('没有可填入的版式判断。', 'warn'); return; }
  if (!S.catalog.data) loadCatalogDraft();
  setCatalogFieldValue('format', layout.trim());
  setAiStatus('已将版式判断填入「版式」字段', 'ok');
  toast('已填入版式', 'ok');
}

const CATEGORY_PROMPT_LIST = [
  '經部：叢編、易類、書類、詩類、周禮類、儀禮類、禮記類、大戴禮記類、三禮總義類、通禮、雜禮書、樂類、春秋左傳類、春秋公羊傳類、春秋穀梁類、春秋總義類、孝經類、四書類、群經總義類、小學類、讖緯類',
  '史部：叢編、紀傳類、編年類、紀事本末類、雜史類、載記類、史表類、史抄類、史評類、傳記類、政書類、職官類、詔令奏議類、時令類、地理類、金石類、目録類',
  '子部：叢編、儒家類、道家類、墨家類、名家類、縱橫家類、兵家類、法家類、農家農學類、醫家類、雜家類、小説家類、天文曆算類、術數類、藝術類、工藝類、譜録類、宗教類',
  '集部：楚辭類、别集類、總集類、詩文評類、詞類、曲類、小説類',
  '類叢部：類書類、叢書類',
  '附新學類',
].join('\n');

async function aiJudgeCategory() {
  if (S.ai.categoryBusy) return;
  if (!S.catalog.data) loadCatalogDraft();
  const profile = getAiProfile(S.ai.profileId);
  if (!profile) {
    if (E.catStatus) { E.catStatus.className = 'nr-cat-status err'; E.catStatus.textContent = '请先在「设置 → API 管理」配置 AI'; }
    toast('请先配置 AI API', 'err');
    return;
  }
  S.ai.categoryBusy = true;
  if (E.catStatus) { E.catStatus.className = 'nr-cat-status'; E.catStatus.textContent = 'AI 正在判断类目…'; }
  try {
    const d = S.catalog.data;
    const prompt = [
      '你是中国古籍编目专家。请依据《中国古籍总目》和《全球漢籍合璧工程境外漢籍編目工作細則（2025）》的類目表，判断下面这部书的类目。',
      '可用類目：',
      CATEGORY_PROMPT_LIST,
      '要求：只输出一个类目字符串，格式如「史部·傳記類」「類叢部·叢書類」「經部·小學類」；不要解释，不要加引号。',
      '若证据不足，输出「待核」。',
      '',
      '書名：' + (d.title || ''),
      '著者：' + (d.author || ''),
      '版本：' + (d.version || ''),
      '現有類目：' + (d.category || ''),
      '附註/版式：' + (d.format || ''),
    ].join('\n');
    const r = await aiChat([{ role: 'user', content: prompt }], { profileId: profile.id, maxTokens: 800, temperature: 0 });
    let cat = String(r.content || '').trim().split(/\r?\n/)[0].trim();
    cat = cat.replace(/^[「『"']+|[」』"']+$/g, '').replace(/^類目[：:]\s*/, '').trim();
    if (!cat || cat === '待核') throw new Error('AI 未能确定类目（' + (cat || '空结果') + '）');
    cat = normalizeVariants(cat);
    setCatalogFieldValue('category', cat);
    if (E.catStatus) { E.catStatus.className = 'nr-cat-status ok'; E.catStatus.textContent = '已由 AI 判断并填入：' + cat; }
    toast('类目已填入：' + cat, 'ok');
  } catch (e) {
    if (E.catStatus) { E.catStatus.className = 'nr-cat-status err'; E.catStatus.textContent = 'AI 判断类目失败：' + errMsg(e); }
    toast('AI 判断类目失败', 'err');
  } finally {
    S.ai.categoryBusy = false;
  }
}

function clearAiRegion() {
  document.removeEventListener('pointermove', onAiCropMove, true);
  document.removeEventListener('pointerup', onAiCropUp, true);
  S.ai.region = null;
  S.ai.cropMode = false;
  S.ai.cropStart = null;
  S.ai.cropEnd = null;
  if (E.aiCrop) { E.aiCrop.hidden = true; E.aiCrop.style.pointerEvents = 'none'; }
  if (E.aiCropSel) E.aiCropSel.hidden = true;
  if (E.aiRegionInfo) { E.aiRegionInfo.hidden = true; E.aiRegionInfo.textContent = ''; }
  if (E.aiCropClear) E.aiCropClear.hidden = true;
  if (E.aiCropBtn) E.aiCropBtn.classList.remove('on');
}

function syncAiCropGeometry() {
  if (!E.aiCrop || !E.img || !E.img.naturalWidth || !S.pages.length) return;
  const ir = E.img.getBoundingClientRect();
  const cr = E.canvas.getBoundingClientRect();
  if (!ir.width || !ir.height) return;
  E.aiCrop.style.left = (ir.left - cr.left) + 'px';
  E.aiCrop.style.top = (ir.top - cr.top) + 'px';
  E.aiCrop.style.width = ir.width + 'px';
  E.aiCrop.style.height = ir.height + 'px';
  renderAiCropSelection();
}

function renderAiCropSelection() {
  const sel = E.aiCropSel;
  const r = S.ai.region;
  if (!sel || !r || !E.img || !E.img.naturalWidth) { if (sel) sel.hidden = true; return; }
  const sw = E.img.naturalWidth;
  const sh = E.img.naturalHeight;
  const ir = E.img.getBoundingClientRect();
  sel.hidden = false;
  sel.style.left = (r.x / sw * ir.width) + 'px';
  sel.style.top = (r.y / sh * ir.height) + 'px';
  sel.style.width = (r.w / sw * ir.width) + 'px';
  sel.style.height = (r.h / sh * ir.height) + 'px';
}

function cropPoint(e) {
  const img = E.img;
  if (!img || !img.naturalWidth) return null;
  const r = img.getBoundingClientRect();
  const sw = img.naturalWidth;
  const sh = img.naturalHeight;
  if (!r.width || !r.height) return null;
  const x = Math.min(Math.max(0, e.clientX - r.left), r.width) / r.width * sw;
  const y = Math.min(Math.max(0, e.clientY - r.top), r.height) / r.height * sh;
  return { x, y };
}

function startAiCrop() {
  if (!S.pages.length) { setAiStatus('当前没有可框选的页面。', 'warn'); return; }
  clearAiRegion();
  S.ai.cropMode = true;
  if (E.aiCrop) { E.aiCrop.hidden = false; E.aiCrop.style.pointerEvents = 'auto'; }
  if (E.aiCropBtn) E.aiCropBtn.classList.add('on');
  syncAiCropGeometry();
  // 兜底：即使覆盖层位置/层级异常，也在画布和 document 上接收拖拽
  document.addEventListener('pointermove', onAiCropMove, true);
  document.addEventListener('pointerup', onAiCropUp, true);
  setAiStatus('在图上拖动框选要识别的区域，松手后点「阅读当前页」。');
}

function onAiCropDown(e) {
  if (!S.ai.cropMode) return;
  e.preventDefault();
  const p = cropPoint(e);
  if (!p) return;
  S.ai.cropStart = p;
  S.ai.cropEnd = p;
  S.ai.region = null;
  if (E.aiCropSel) E.aiCropSel.hidden = false;
  try { E.aiCrop.setPointerCapture(e.pointerId); } catch (_) { /* 忽略 */ }
  renderAiCropSelection();
}

function onAiCropMove(e) {
  if (!S.ai.cropMode || !S.ai.cropStart) return;
  const p = cropPoint(e);
  if (!p) return;
  S.ai.cropEnd = p;
  const a = S.ai.cropStart, b = p;
  S.ai.region = { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(b.x - a.x), h: Math.abs(b.y - a.y) };
  renderAiCropSelection();
}

function onAiCropUp(e) {
  if (!S.ai.cropMode) return;
  S.ai.cropMode = false;
  document.removeEventListener('pointermove', onAiCropMove, true);
  document.removeEventListener('pointerup', onAiCropUp, true);
  if (E.aiCrop) E.aiCrop.style.pointerEvents = 'none';
  if (E.aiCropBtn) E.aiCropBtn.classList.remove('on');
  const r = S.ai.region;
  if (!r || r.w < 20 || r.h < 20) { clearAiRegion(); setAiStatus('框选区域太小，请重新框选。', 'warn'); return; }
  S.ai.region = { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.w), h: Math.round(r.h) };
  if (E.aiRegionInfo) {
    E.aiRegionInfo.hidden = false;
    E.aiRegionInfo.textContent = '已框选 ' + S.ai.region.w + ' × ' + S.ai.region.h + ' 像素区域；点「阅读当前页」只识别此区域。';
  }
  if (E.aiCropClear) E.aiCropClear.hidden = false;
  setAiStatus('已框选区域，点「阅读当前页」开始识别。');
}

function dataUrlFromRegion(region) {
  const src = E.img;
  if (!src || !src.naturalWidth || !region) return '';
  const sw = src.naturalWidth;
  const sh = src.naturalHeight;
  const x = Math.max(0, Math.min(region.x, sw - 1));
  const y = Math.max(0, Math.min(region.y, sh - 1));
  const w = Math.max(1, Math.min(region.w, sw - x));
  const h = Math.max(1, Math.min(region.h, sh - y));
  const scale = Math.min(1, 1600 / Math.max(w, h));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(w * scale));
  canvas.height = Math.max(1, Math.round(h * scale));
  const ctx = canvas.getContext('2d');
  ctx.drawImage(src, x, y, w, h, 0, 0, canvas.width, canvas.height);
  try { return canvas.toDataURL('image/jpeg', 0.92); } catch (_) { return ''; }
}

function aiPromptForMode(mode) {
  const base = ['你是中国古籍编目助手。请阅读这张古籍书页图像。'];
  if (mode === 'text') {
    base.push('只逐行转录可见文字，尽量保留原字形；无法辨认的字用「□」，不要臆造，不要输出版式判断。');
    base.push('只输出一个 JSON 对象：{"text":"逐行文字","confidence":0.0,"notes":["需人工复核的点"]}');
  } else if (mode === 'layout') {
    base.push('只判断版式：行款（半页几行、每行几字；小字双行同/不等）、书口（白口/黑口）、鱼尾（单/双/花/白鱼尾）、边栏（四周双边/四周单边/左右双边）、有无界格；无法可靠判断写「待核」，不要猜。');
    base.push('只输出一个 JSON 对象：{"layout":"可直接写入编目版式项的规范句","confidence":0.0,"notes":["需人工复核的点"]}');
  } else {
    base.push('请同时完成：1. 逐行转录可见文字，无法辨认用「□」；2. 按《全球漢籍合璧工程境外漢籍編目工作細則（2025）》判断版式（行款、书口、鱼尾、边栏、界格；无法判断写「待核」）。');
    base.push('只输出一个 JSON 对象：{"text":"逐行文字","layout":"可直接写入编目版式项的规范句","confidence":0.0,"notes":["需人工复核的点"]}');
  }
  base.push('繁体字著录；不要输出 Markdown、不要解释。');
  return base.join('\n');
}

function kansekiReaderQuery() {
  let raw = String((S.catalog.data && S.catalog.data.author) || '').trim();
  if (!raw) raw = fieldValue((S.record && S.record.fields) || [], ['著者', '作成', '注釈者', 'Creator']);
  const author = raw.replace(/〔[^〕]*〕/g, '').replace(/\s+(撰|編|编|注|註|校|輯|辑|修|等).*$/, '').trim();
  let title = S.bookTitle || S.volumeTitle || (S.record && S.record.title) || '';
  // 单册标题常带册号（如「爾雅３」），检索时去掉末尾册号以免查不到
  title = String(title).replace(/[\s　]*[０-９0-9]+$/, '').trim();
  return { ti: title, au: author };
}

function openKansekiLookup() {
  if (!isTauri) { toast('日藏汉籍数据库检索仅桌面版可用', 'warn'); return; }
  const old = document.getElementById('nrKdbDrop');
  if (old) { old.remove(); return; }
  const btn = document.querySelector('[data-nr-kanseki-lookup]');
  if (!btn) return;
  const q = kansekiReaderQuery();
  if (!q.ti && !q.au) { toast('当前书目缺少可检索的书名或著者', 'warn'); return; }
  const drop = document.createElement('div');
  drop.id = 'nrKdbDrop';
  drop.className = 'nr-kdb-drop';
  drop.innerHTML = '<div class="nr-kdb-card" role="dialog" aria-label="日藏汉籍数据库核对">'
    + '<div class="nr-kdb-head"><h3>日藏汉籍数据库 · 核对</h3>'
    + '<button class="nr-iconbtn" type="button" data-kdb-close aria-label="关闭">×</button></div>'
    + '<div class="nr-kdb-query">正在检索：' + escapeAttr(q.ti || q.au) + '…</div>'
    + '<div class="nr-kdb-body"><div class="nr-kdb-loading">正在连接日藏汉籍数据库（该站较慢，请稍候）…</div></div>'
    + '<div class="nr-kdb-foot"><button class="nr-btn" type="button" data-kdb-close>关闭</button></div>'
    + '</div>';
  ROOT.appendChild(drop);
  const rr = ROOT.getBoundingClientRect();
  const br = btn.getBoundingClientRect();
  const width = Math.min(560, Math.max(320, rr.width - 36));
  drop.style.width = width + 'px';
  drop.style.left = Math.max(12, Math.min(br.right - rr.left - width, rr.width - width - 12)) + 'px';
  drop.style.top = (br.bottom - rr.top + 6) + 'px';
  const close = () => {
    try { drop.remove(); } catch (_) { /* 忽略 */ }
    document.removeEventListener('keydown', onKey, true);
  };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  // 只按关闭按钮 / Esc 收起，避免下拉菜单在点内部按钮时被外部点击监听误关
  document.addEventListener('keydown', onKey, true);
  drop.addEventListener('click', (e) => {
    if (e.target.closest('[data-kdb-close]')) { close(); return; }
    const link = e.target.closest('[data-kdb-url]');
    if (link) openExternal(link.getAttribute('data-kdb-url'));
  });
  searchKansekiForReader({ ti: q.ti, au: q.au, timeoutSecs: 120 }).then((data) => {
    const body = drop.querySelector('.nr-kdb-body');
    if (!body) return;
    const queryText = data.query && data.query.ti ? ('書名：' + data.query.ti) : ('著者：' + (data.query && data.query.au || ''));
    const list = (data.entries || []).map((e) => {
      const meta = [e.authorBib, e.institution, e.series].filter(Boolean).join(' · ');
      return '<button class="nr-kdb-item" type="button" data-kdb-url="' + escapeAttr(e.url) + '">'
        + '<b>' + escapeAttr(e.title || '（无题名）') + '</b>'
        + (meta ? '<span>' + escapeAttr(meta) + '</span>' : '')
        + '</button>';
    }).join('');
    const detail = data.detail
      ? '<div class="nr-kdb-detail"><h4>首条记录详情</h4>'
        + (data.detail.institution ? '<div class="nr-kdb-inst">' + escapeAttr(data.detail.institution) + '</div>' : '')
        + (data.detail.pairs || []).map((p) => '<div class="nr-kdb-kv"><b>' + escapeAttr(p.label) + '</b><span>' + escapeAttr(p.value) + '</span></div>').join('')
        + '</div>'
      : '';
    body.innerHTML = '<div class="nr-kdb-sum">' + escapeAttr(queryText) + '　命中 ' + Number(data.total || 0) + ' 条'
      + (data.truncated ? '（响应被截断，结果可能不全）' : '') + '</div>'
      + (list ? '<div class="nr-kdb-list">' + list + '</div>' : '<div class="nr-kdb-empty">没有命中记录。可尝试用更短的书名或著者名再查。</div>')
      + detail
      + '<div class="nr-kdb-actions"><button class="nr-btn" type="button" data-kdb-url="' + escapeAttr(data.url) + '">在浏览器打开检索结果</button></div>';
  }).catch((e) => {
    const body = drop.querySelector('.nr-kdb-body');
    if (body) body.innerHTML = '<div class="nr-kdb-empty err">检索失败：' + escapeAttr(errMsg(e)) + '</div>';
  });
}

function metaText(v) {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.map(metaText).filter(Boolean).join(' ');
  if (typeof v === 'object') {
    const x = v.none || v.en || v.ja || v['@value'];
    return metaText(x);
  }
  return '';
}

function manifestMeta(man, needles) {
  const list = (man && man.metadata) || [];
  for (const m of list) {
    const label = metaText(m && m.label);
    if (!label) continue;
    if (needles.some((n) => label.indexOf(n) >= 0)) {
      const v = metaText(m.value).trim();
      if (v) return v;
    }
  }
  return '';
}

function fieldValue(fields, names) {
  for (const f of (fields || [])) {
    const label = String((f && f.label) || '');
    if (!label) continue;
    if (names.some((n) => label.indexOf(n) >= 0)) {
      const v = String((f && f.value) != null ? f.value : '').trim();
      if (v) return v;
    }
  }
  return '';
}

function prefillCatalogFromManifest(man) {
  const d = S.catalog.data;
  if (!d) return;
  const metas = [man, S.bookMeta].filter(Boolean);
  const fields = (S.record && S.record.fields) || [];

  if (!d.title) {
    const raw = S.bookTitle || (man && man.label) || (S.bookMeta && S.bookMeta.label)
      || (S.volumeTitle || '') || (S.record && S.record.title) || '';
    const v = formatAutoField('title', raw);
    if (v) d.title = v;
  }
  if (!d.shelf) {
    const raw = fieldValue(fields, ['請求番号', '請求番號', 'Identifier', 'Reference Code'])
      || (metas.map((m) => manifestMeta(m, ['請求番号', '請求番號', 'Identifier', 'Reference Code'])).find(Boolean) || '');
    const v = formatAutoField('shelf', raw);
    if (v) d.shelf = v;
  }
  if (!d.author) {
    const raw = metas.map((m) => manifestMeta(m, ['作成', 'Creator', '著者', '注釈者'])).find(Boolean) || '';
    const v = formatAutoField('author', raw);
    if (v) d.author = v;
  }
  if (!d.version) {
    const raw = fieldValue(fields, ['書誌事項', '出版事項', '版本']);
    const v = formatAutoField('version', raw);
    if (v) d.version = v;
  }
  if (!d.copies) {
    const raw = fieldValue(fields, ['数量', '冊数', '函册']);
    const v = formatAutoField('copies', raw);
    if (v) d.copies = v;
  }
  if (!d.category && S.record && Array.isArray(S.record.categoryPath) && S.record.categoryPath.length) {
    const v = formatAutoField('category', S.record.categoryPath);
    if (v) d.category = v;
  }
  scheduleCatalogDraft();
}

function catalogFieldLabels() {
  const labels = {};
  for (const [k, def] of Object.entries(FIELD_DEFS)) labels[k] = def.label || k;
  return labels;
}

/** 保存前检查异体字；有命中时先让用户选择「修正并保存 / 保留原文保存」 */
function saveCatalog() {
  if (!S.catalog.data || S.catalog.saving) return;
  if (document.querySelector('.nr-variant-overlay')) return;
  const report = scanVariants(S.catalog.data, catalogFieldLabels());
  if (report.count > 0) {
    showVariantDialog(report, {
      onFix: () => {
        S.catalog.data = applyVariantFixes(S.catalog.data);
        renderCatalogValues();
        saveCatalogDraft();
        saveCatalogNow();
      },
      onKeep: () => saveCatalogNow(),
    });
    return;
  }
  saveCatalogNow();
}

async function saveCatalogNow() {
  if (!S.catalog.data || S.catalog.saving) return;
  if (!E.catSave) return;
  S.catalog.saving = true;
  E.catSave.disabled = true;
  if (E.catStatus) {
    E.catStatus.className = 'nr-cat-status';
    E.catStatus.textContent = '';
  }
  const res = await saveCatalogRecordFromReader({ ...S.catalog.data }, S.catalog.recordId);
  S.catalog.saving = false;
  if (E.catSave) E.catSave.disabled = false;
  if (!res || !res.ok) {
    if (E.catStatus) {
      E.catStatus.className = 'nr-cat-status err';
      E.catStatus.textContent = '保存失败：' + ((res && res.error) || '未知错误');
    }
    toast('保存到编目结果失败', 'err');
    return;
  }
  S.catalog.recordId = res.id;
  S.catalog.seq = res.seq;
  S.catalog.savedAt = Date.now();
  if (typeof window !== 'undefined') {
    window.__najReaderLastSave = { id: res.id, seq: res.seq, title: S.catalog.data.title || '' };
  }
  saveCatalogDraft();
  if (E.catOpenRecords) E.catOpenRecords.hidden = false;
  // 不弹「已保存」提示；只更新面板内状态，避免打断边看边改
  if (E.catStatus) {
    E.catStatus.className = 'nr-cat-status ok';
    E.catStatus.textContent = '已保存';
  }
}

function showVariantDialog(report, opts = {}) {
  const ov = document.createElement('div');
  ov.className = 'nr-variant-overlay';
  ov.setAttribute('role', 'dialog');
  ov.setAttribute('aria-modal', 'true');
  const card = document.createElement('div');
  card.className = 'nr-variant-card';
  const h = document.createElement('h3');
  h.textContent = '检测到不规范异体字';
  const p = document.createElement('p');
  p.className = 'nr-variant-sub';
  p.textContent = '按「可以通改的异体字表」发现 ' + report.count + ' 处；请选择处理方式。';
  card.appendChild(h);
  card.appendChild(p);
  const list = document.createElement('div');
  list.className = 'nr-variant-list';
  for (const f of report.findings.slice(0, 80)) {
    const row = document.createElement('div');
    row.className = 'nr-variant-row';
    const pair = document.createElement('b');
    pair.textContent = f.char + ' → ' + f.suggestions.join(' / ');
    const meta = document.createElement('span');
    meta.textContent = f.label + '：' + f.context;
    row.appendChild(pair);
    row.appendChild(meta);
    list.appendChild(row);
  }
  if (report.findings.length > 80) {
    const more = document.createElement('div');
    more.className = 'nr-variant-more';
    more.textContent = '……另有 ' + (report.findings.length - 80) + ' 处未列出';
    list.appendChild(more);
  }
  card.appendChild(list);
  const actions = document.createElement('div');
  actions.className = 'nr-variant-actions';
  const mkBtn = (label, primary) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'nr-btn' + (primary ? ' nr-cat-save' : '');
    b.textContent = label;
    actions.appendChild(b);
    return b;
  };
  const fix = mkBtn(opts.fixLabel || '全部修正并保存', true);
  const keep = mkBtn(opts.keepLabel || '保留原文保存', false);
  const cancel = mkBtn('取消', false);
  card.appendChild(actions);
  ov.appendChild(card);
  ROOT.appendChild(ov);
  const close = () => { try { ov.remove(); } catch (_) { /* 忽略 */ } };
  cancel.addEventListener('click', () => { close(); if (opts.onCancel) opts.onCancel(); });
  keep.addEventListener('click', () => { close(); if (opts.onKeep) opts.onKeep(); });
  fix.addEventListener('click', () => { close(); if (opts.onFix) opts.onFix(); });
  fix.focus();
}

function openCatalogView() {
  saveCatalogDraft();
  closeReader();
  try { location.hash = '#/records'; } catch (_) { /* 忽略 */ }
}

function cleanClipboardCell(v) {
  return String(v == null ? '' : v).replace(/\r?\n/g, '；').replace(/\t/g, ' ');
}

async function writeClipboard(text) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (_) { /* 落到 execCommand */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    ta.style.top = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch (_) { return false; }
}

async function copySymbol(sym) {
  if (!sym) return;
  const ok = await writeClipboard(sym);
  if (ok) {
    if (E.catStatus) {
      E.catStatus.className = 'nr-cat-status ok';
      E.catStatus.textContent = '已复制「' + sym + '」';
    }
    toast('已复制「' + sym + '」', 'ok');
  } else {
    toast('复制失败：剪贴板不可用', 'err');
  }
}

const COPY_FIELDS_KEY = 'kanseki.naj.reader.copyfields.v1';

function copyFieldSelection() {
  let arr = [];
  try {
    const raw = localStorage.getItem(COPY_FIELDS_KEY);
    if (raw) arr = JSON.parse(raw);
  } catch (_) { /* 忽略 */ }
  const keys = Array.isArray(arr) ? arr.filter((k) => ALL_FIELDS.includes(k)) : [];
  return keys.length ? keys : ALL_FIELDS.slice();
}

function copyCatalog() {
  if (!S.catalog.data) return;
  // 主按钮按上次记住的字段直接复制，不再每次都弹选择框
  copyCatalogSelected(copyFieldSelection());
}

function openCopyPicker() {
  if (!S.catalog.data) return;
  if (document.getElementById('nrCopyPicker')) return;
  const selected = new Set(copyFieldSelection());
  const ov = document.createElement('div');
  ov.id = 'nrCopyPicker';
  ov.className = 'nr-copy-picker-overlay';
  const boxes = ALL_FIELDS.map((k) => '<label class="nr-copy-check"><input type="checkbox" data-copy-key="' + k + '"' + (selected.has(k) ? ' checked' : '') + '> ' + escapeAttr((FIELD_DEFS[k] && FIELD_DEFS[k].label) || k) + '</label>').join('');
  ov.innerHTML = '<div class="nr-copy-picker" role="dialog" aria-modal="true" aria-label="选择复制内容">'
    + '<div class="nr-copy-head"><h3>选择复制内容</h3><span>只复制勾选字段，选择会记住</span></div>'
    + '<div class="nr-copy-tools"><button type="button" data-copy-all>全选</button><button type="button" data-copy-none>全不选</button></div>'
    + '<div class="nr-copy-grid">' + boxes + '</div>'
    + '<div class="nr-copy-actions"><button type="button" class="nr-btn" data-copy-cancel>取消</button><button type="button" class="nr-btn nr-cat-save" data-copy-confirm>复制所选</button></div>'
    + '</div>';
  ROOT.appendChild(ov);
  const close = () => { try { ov.remove(); } catch (_) { /* 忽略 */ } };
  ov.addEventListener('click', (e) => {
    if (e.target === ov || e.target.closest('[data-copy-cancel]')) { close(); return; }
    if (e.target.closest('[data-copy-all]')) { ov.querySelectorAll('[data-copy-key]').forEach((x) => { x.checked = true; }); return; }
    if (e.target.closest('[data-copy-none]')) { ov.querySelectorAll('[data-copy-key]').forEach((x) => { x.checked = false; }); return; }
    if (e.target.closest('[data-copy-confirm]')) {
      const keys = Array.from(ov.querySelectorAll('[data-copy-key]:checked')).map((x) => x.getAttribute('data-copy-key'));
      if (!keys.length) { toast('请至少选择一个字段', 'warn'); return; }
      try { localStorage.setItem(COPY_FIELDS_KEY, JSON.stringify(keys)); } catch (_) { /* 忽略 */ }
      close();
      copyCatalogSelected(keys);
    }
  });
}

function copyCatalogSelected(keys) {
  if (!S.catalog.data) return;
  const picked = {};
  for (const k of keys) picked[k] = S.catalog.data[k];
  const report = scanVariants(picked, catalogFieldLabels());
  if (report.count > 0) {
    showVariantDialog(report, {
      fixLabel: '全部修正并复制',
      keepLabel: '保留原文复制',
      onFix: () => {
        S.catalog.data = applyVariantFixes(S.catalog.data);
        renderCatalogValues();
        saveCatalogDraft();
        copyCatalogNow(S.catalog.data, keys);
      },
      onKeep: () => copyCatalogNow(S.catalog.data, keys),
    });
    return;
  }
  copyCatalogNow(S.catalog.data, keys);
}

async function copyCatalogNow(data, keys) {
  const cols = Array.isArray(keys) && keys.length ? keys : ALL_FIELDS;
  const vals = cols.map((k) => cleanClipboardCell(data[k]));
  const text = vals.join('\t');
  const ok = await writeClipboard(text);
  if (ok) {
    if (E.catStatus) {
      E.catStatus.className = 'nr-cat-status ok';
      E.catStatus.textContent = '已复制 ' + cols.length + ' 个字段（按所选顺序，可粘贴到编目表）';
    }
    toast('已复制 ' + cols.length + ' 个字段', 'ok');
  } else {
    toast('复制失败：剪贴板不可用', 'err');
  }
}

// ---------------------------------------------------------------- 存疑问题（V1.16）
function issueImageOk(v) {
  return /^data:image\/(png|jpe?g|webp|gif);base64,/i.test(String(v || ''));
}

function updateIssueBadges() {
  const n = (S.issues.items || []).length;
  for (const el of [E.issuesBadge, E.issueCount]) {
    if (!el) continue;
    el.textContent = String(n);
    el.hidden = n <= 0;
  }
}

function updateIssuePageLabel() {
  if (!E.issuePage) return;
  if (!S.pages.length) {
    E.issuePage.textContent = '';
    return;
  }
  const vol = S.volumeTitle ? (' · ' + S.volumeTitle) : '';
  E.issuePage.textContent = '第 ' + pageNo(S.index) + ' 页' + vol;
  ensureIssueAsker();
}

async function loadIssues() {
  if (!S.issues.bookKey) {
    S.issues.items = [];
    renderIssues();
    updateIssueBadges();
    return;
  }
  S.issues.loading = true;
  try {
    const rows = await listIssues(S.issues.bookKey);
    S.issues.items = rows;
  } catch (e) {
    S.issues.items = [];
    if (E.issueStatus) {
      E.issueStatus.className = 'nr-cat-status err';
      E.issueStatus.textContent = '读取存疑问题失败：' + errMsg(e);
    }
  } finally {
    S.issues.loading = false;
    renderIssues();
    updateIssueBadges();
  }
}

function issueRowsByIds(rows, ids) {
  const set = ids instanceof Set ? ids : new Set(ids || []);
  return (rows || []).filter((x) => set.has(x.id));
}

function selectedIssueItems() {
  return issueRowsByIds(S.issues.items || [], S.issues.selected || new Set());
}

function updateIssueSelectionBar() {
  const rows = S.issues.items || [];
  const selected = S.issues.selected || new Set();
  for (const id of Array.from(selected)) {
    if (!rows.some((x) => x.id === id)) selected.delete(id);
  }
  const n = rows.filter((x) => selected.has(x.id)).length;
  if (E.issueSelCount) E.issueSelCount.textContent = '已选 ' + n + ' 条';
  const bar = document.getElementById('nrIssueSelectBar');
  if (bar) bar.hidden = rows.length === 0;
  if (E.issueSelectAll) {
    E.issueSelectAll.checked = rows.length > 0 && n === rows.length;
    E.issueSelectAll.indeterminate = n > 0 && n < rows.length;
  }
}

async function deleteSelectedIssues() {
  const ids = Array.from(S.issues.selected || []);
  if (!ids.length) { toast('请先勾选要删除的问题', 'warn'); return; }
  if (!window.confirm('确定删除所选 ' + ids.length + ' 条存疑问题？')) return;
  try {
    for (const id of ids) await deleteIssue(id);
    S.issues.selected = new Set();
    await loadIssues();
    toast('已删除所选 ' + ids.length + ' 条', 'ok');
  } catch (e) { toast('批量删除失败：' + errMsg(e), 'err'); }
}

async function exportSelectedIssues() {
  const rows = selectedIssueItems();
  if (!rows.length) { toast('请先勾选要导出的问题', 'warn'); return; }
  await exportIssueRows(rows, currentBookTitle());
}

function renderIssues() {
  if (!E.issueList) return;
  E.issueList.innerHTML = '';
  const rows = S.issues.items || [];
  const selected = S.issues.selected || (S.issues.selected = new Set());
  for (const id of Array.from(selected)) {
    if (!rows.some((x) => x.id === id)) selected.delete(id);
  }
  if (!rows.length) {
    const empty = document.createElement('div');
    empty.className = 'nr-issue-empty';
    empty.textContent = '暂无存疑问题';
    E.issueList.appendChild(empty);
    updateIssueSelectionBar();
    return;
  }
  for (const it of rows) {
    const card = document.createElement('div');
    card.className = 'nr-issue-item';
    card.dataset.issueId = it.id;
    const head = document.createElement('div');
    head.className = 'nr-issue-item-head';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.className = 'nr-issue-checkbox';
    cb.checked = selected.has(it.id);
    cb.title = '选择这条问题';
    cb.addEventListener('change', () => {
      if (cb.checked) selected.add(it.id); else selected.delete(it.id);
      updateIssueSelectionBar();
    });
    head.appendChild(cb);
    const p = document.createElement('span');
    p.className = 'nr-issue-page-no';
    p.textContent = '第 ' + (Number(it.pageNumber) || (Number(it.pageIndex) + 1) || 1) + ' 页';
    head.appendChild(p);
    if (it.volumeTitle) {
      const v = document.createElement('span');
      v.className = 'nr-issue-vol';
      v.textContent = it.volumeTitle;
      head.appendChild(v);
    }
    const asker = document.createElement('span');
    asker.className = 'nr-issue-asker';
    asker.textContent = it.asker || currentAsker();
    head.appendChild(asker);
    const tm = document.createElement('span');
    tm.className = 'nr-issue-time';
    tm.textContent = it.updatedAt ? new Date(it.updatedAt).toLocaleString('zh-CN') : '';
    head.appendChild(tm);
    card.appendChild(head);
    const body = document.createElement('div');
    body.className = 'nr-issue-body';
    body.textContent = it.text || '';
    card.appendChild(body);
    if (issueImageOk(it.image)) {
      const img = document.createElement('img');
      img.src = it.image;
      img.alt = '存疑截图';
      card.appendChild(img);
    }
    const actions = document.createElement('div');
    actions.className = 'nr-issue-item-actions';
    const mk = (label, act) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'nr-btn';
      b.textContent = label;
      b.dataset.issueAct = act;
      b.dataset.issueId = it.id;
      actions.appendChild(b);
    };
    mk('复制到 Word', 'word');
    mk('跳转', 'jump');
    mk('编辑', 'edit');
    mk('删除', 'delete');
    card.appendChild(actions);
    E.issueList.appendChild(card);
  }
  updateIssueSelectionBar();
}

function summarySelectedRows() {
  return issueRowsByIds(S.issues.summaryRows || [], S.issues.summarySelected || new Set());
}

function updateSummarySelectionBar(ov) {
  if (!ov) ov = document.getElementById('nrIssueSummary');
  if (!ov) return;
  const rows = S.issues.summaryRows || [];
  const selected = S.issues.summarySelected || (S.issues.summarySelected = new Set());
  for (const id of Array.from(selected)) {
    if (!rows.some((x) => x.id === id)) selected.delete(id);
  }
  const visible = summaryFilterRows();
  const n = rows.filter((x) => selected.has(x.id)).length;
  const count = ov.querySelector('[data-sum-selcount]');
  if (count) count.textContent = '已选 ' + n + ' 条';
  const all = ov.querySelector('[data-sum-select-all]');
  if (all) {
    const visSel = visible.filter((x) => selected.has(x.id)).length;
    all.checked = visible.length > 0 && visSel === visible.length;
    all.indeterminate = visSel > 0 && visSel < visible.length;
  }
}

async function deleteSummarySelected() {
  const rows = summarySelectedRows();
  if (!rows.length) { toast('请先勾选要删除的问题', 'warn'); return; }
  if (!window.confirm('确定删除所选 ' + rows.length + ' 条存疑问题？')) return;
  try {
    for (const row of rows) await deleteIssue(row.id);
    S.issues.summarySelected = new Set();
    await refreshIssueSummary();
    toast('已删除所选 ' + rows.length + ' 条', 'ok');
  } catch (e) { toast('批量删除失败：' + errMsg(e), 'err'); }
}

async function setSummarySelectedStatus(status) {
  const rows = summarySelectedRows();
  if (!rows.length) { toast('请先勾选问题', 'warn'); return; }
  try {
    for (const row of rows) await saveIssue({ ...row, status });
    await refreshIssueSummary();
    toast('已把所选 ' + rows.length + ' 条标为' + (status === 'resolved' ? '已解决' : '未解决'), 'ok');
  } catch (e) { toast('批量更新失败：' + errMsg(e), 'err'); }
}

async function exportSummarySelected() {
  const rows = summarySelectedRows();
  if (!rows.length) { toast('请先勾选要导出的问题', 'warn'); return; }
  await exportIssueRows(rows, '存疑问题汇总');
}

async function openIssueSummary() {
  try {
    S.issues.summaryRows = await listAllIssues();
  } catch (e) { toast('读取存疑汇总失败：' + errMsg(e), 'err'); return; }
  S.issues.summaryFilter = S.issues.summaryFilter || 'all';
  S.issues.summaryEditing = '';
  renderIssueSummary();
}

async function refreshIssueSummary() {
  try { S.issues.summaryRows = await listAllIssues(); } catch (_) { /* 保留旧列表 */ }
  renderIssueSummary();
  loadIssues().catch(() => { /* 当前册列表刷新失败不影响汇总 */ });
}

function summaryFilterRows() {
  const rows = S.issues.summaryRows || [];
  const f = S.issues.summaryFilter || 'all';
  if (f === 'open') return rows.filter((x) => (x.status || 'open') !== 'resolved');
  if (f === 'resolved') return rows.filter((x) => (x.status || 'open') === 'resolved');
  return rows;
}

function renderIssueSummary() {
  let ov = document.getElementById('nrIssueSummary');
  if (!ov) {
    ov = document.createElement('div');
    ov.id = 'nrIssueSummary';
    ov.className = 'nr-issue-sum-overlay';
    ov.innerHTML = '<div class="nr-issue-sum-card" role="dialog" aria-modal="true" aria-label="存疑问题汇总">'
      + '<div class="nr-issue-sum-head"><h3>存疑问题汇总</h3><span class="nr-issue-sum-count"></span>'
      + '<button class="nr-iconbtn" type="button" data-sum-close aria-label="关闭">×</button></div>'
      + '<div class="nr-issue-sum-tabs">'
      + '<button type="button" data-sum-filter="all">全部</button>'
      + '<button type="button" data-sum-filter="open">未解决</button>'
      + '<button type="button" data-sum-filter="resolved">已解决</button>'
      + '</div>'
      + '<div class="nr-issue-sum-selectbar">'
      + '<label class="nr-issue-check"><input type="checkbox" data-sum-select-all> 全选</label>'
      + '<span class="nr-issue-selcount" data-sum-selcount>已选 0 条</span>'
      + '<button type="button" data-sum-export-selected>导出所选</button>'
      + '<button type="button" data-sum-resolve>加入已解决</button>'
      + '<button type="button" data-sum-reopen>加入未解决</button>'
      + '<button type="button" class="nr-danger" data-sum-delete-selected>删除所选</button>'
      + '</div><div class="nr-issue-sum-body"></div><input class="nr-sum-file" type="file" accept="image/*" hidden></div>';
    ROOT.appendChild(ov);
    const sumFile = ov.querySelector('.nr-sum-file');
    if (sumFile) {
      sumFile.addEventListener('change', async () => {
        const f = sumFile.files && sumFile.files[0];
        if (f) await setSummaryImageFromFile(f);
        sumFile.value = '';
      });
    }
    ov.addEventListener('change', (e) => {
      if (e.target.matches('[data-sum-select-all]')) {
        const selected = S.issues.summarySelected || (S.issues.summarySelected = new Set());
        const visible = summaryFilterRows();
        if (e.target.checked) visible.forEach((x) => selected.add(x.id));
        else visible.forEach((x) => selected.delete(x.id));
        renderIssueSummary();
        return;
      }
      const cb = e.target.closest('[data-sum-select]');
      if (cb) {
        const id = cb.getAttribute('data-sum-select');
        const selected = S.issues.summarySelected || (S.issues.summarySelected = new Set());
        if (cb.checked) selected.add(id); else selected.delete(id);
        updateSummarySelectionBar(ov);
      }
    });
    ov.addEventListener('click', async (e) => {
      if (e.target === ov || e.target.closest('[data-sum-close]')) { ov.remove(); return; }
      if (e.target.closest('[data-sum-export-selected]')) { exportSummarySelected(); return; }
      if (e.target.closest('[data-sum-delete-selected]')) { deleteSummarySelected(); return; }
      if (e.target.closest('[data-sum-resolve]')) { setSummarySelectedStatus('resolved'); return; }
      if (e.target.closest('[data-sum-reopen]')) { setSummarySelectedStatus('open'); return; }
      const fb = e.target.closest('[data-sum-filter]');
      if (fb) { S.issues.summaryFilter = fb.getAttribute('data-sum-filter'); S.issues.summaryEditing = ''; renderIssueSummary(); return; }
      const edit = e.target.closest('[data-sum-edit]');
      if (edit) {
        S.issues.summaryEditing = edit.getAttribute('data-sum-edit');
        const row = (S.issues.summaryRows || []).find((x) => x.id === S.issues.summaryEditing);
        S.issues.summaryDraftImage = row && issueImageOk(row.image) ? row.image : '';
        renderIssueSummary();
        return;
      }
      const pick = e.target.closest('[data-sum-image-pick]');
      if (pick) { const f = ov.querySelector('.nr-sum-file'); if (f) f.click(); return; }
      if (e.target.closest('[data-sum-image-remove]')) { S.issues.summaryDraftImage = ''; renderIssueSummary(); return; }
      const copy = e.target.closest('[data-sum-copy]');
      if (copy) {
        const row = (S.issues.summaryRows || []).find((x) => x.id === copy.getAttribute('data-sum-copy'));
        if (row) copyIssueToWord(row);
        return;
      }
      const cancel = e.target.closest('[data-sum-edit-cancel]');
      if (cancel) { S.issues.summaryEditing = ''; S.issues.summaryDraftImage = ''; renderIssueSummary(); return; }
      const toggle = e.target.closest('[data-sum-toggle]');
      if (toggle) {
        const row = (S.issues.summaryRows || []).find((x) => x.id === toggle.getAttribute('data-sum-toggle'));
        if (row) {
          try { await saveIssue({ ...row, status: (row.status === 'resolved' ? 'open' : 'resolved') }); await refreshIssueSummary(); }
          catch (err) { toast('更新状态失败：' + errMsg(err), 'err'); }
        }
        return;
      }
      const del = e.target.closest('[data-sum-delete]');
      if (del) {
        const id = del.getAttribute('data-sum-delete');
        if (!window.confirm('确定删除这条存疑问题？')) return;
        try { await deleteIssue(id); await refreshIssueSummary(); }
        catch (err) { toast('删除失败：' + errMsg(err), 'err'); }
        return;
      }
      const save = e.target.closest('[data-sum-save]');
      if (save) {
        const id = save.getAttribute('data-sum-save');
        const row = (S.issues.summaryRows || []).find((x) => x.id === id);
        const host = save.closest('.nr-issue-sum-edit');
        if (!row || !host) return;
        const askerEl = host.querySelector('[data-sum-asker]');
        const textEl = host.querySelector('[data-sum-text]');
        const asker = String((askerEl && askerEl.value) || '').trim() || row.asker || currentAsker();
        const text = String((textEl && textEl.value) || '').trim();
        if (!text && !issueImageOk(S.issues.summaryDraftImage)) { toast('请填写问题或保留截图', 'warn'); return; }
        try {
          await saveIssue({ ...row, asker, text, image: S.issues.summaryDraftImage || '', status: row.status || 'open' });
          S.issues.summaryEditing = '';
          S.issues.summaryDraftImage = '';
          await refreshIssueSummary();
        } catch (err) { toast('保存失败：' + errMsg(err), 'err'); }
      }
    });
  }
  const card = ov.querySelector('.nr-issue-sum-card');
  const rows = summaryFilterRows();
  const all = S.issues.summaryRows || [];
  const countEl = ov.querySelector('.nr-issue-sum-count');
  if (countEl) countEl.textContent = '共 ' + all.length + ' 条 · 当前 ' + rows.length + ' 条';
  ov.querySelectorAll('[data-sum-filter]').forEach((b) => {
    b.classList.toggle('on', b.getAttribute('data-sum-filter') === (S.issues.summaryFilter || 'all'));
  });
  const body = ov.querySelector('.nr-issue-sum-body');
  if (!body) return;
  if (!rows.length) {
    body.innerHTML = '<div class="nr-issue-sum-empty">暂无存疑问题。</div>';
    updateSummarySelectionBar(ov);
    return;
  }
  body.innerHTML = rows.map((it) => {
    const resolved = (it.status || 'open') === 'resolved';
    const editing = S.issues.summaryEditing === it.id;
    const book = it.bookTitle || it.bookKey || '未记录书目';
    const page = '第 ' + (Number(it.pageNumber) || (Number(it.pageIndex) + 1) || 1) + ' 页';
    const vol = it.volumeTitle ? (' · ' + escapeAttr(it.volumeTitle)) : '';
    const image = issueImageOk(it.image) ? '<img src="' + it.image + '" alt="存疑截图">' : '';
    const text = escapeAttr(it.text || '').replace(/\r?\n/g, '<br>');
    const meta = '<div class="nr-issue-sum-meta"><span>' + escapeAttr(book) + '</span><span>' + escapeAttr(page + vol) + '</span><span>' + escapeAttr(it.asker || currentAsker()) + '</span><span>' + escapeAttr(it.createdAt ? new Date(it.createdAt).toLocaleString('zh-CN') : '') + '</span></div>';
    const editImg = issueImageOk(S.issues.summaryDraftImage) ? S.issues.summaryDraftImage : '';
    const imageEdit = '<div class="nr-sum-image-edit">'
      + (editImg ? '<img src="' + editImg + '" alt="存疑截图">' : '<span class="nr-issue-sum-dim">暂无截图</span>')
      + '<div class="nr-sum-image-btns"><button type="button" data-sum-image-pick>' + (editImg ? '更换图片' : '添加图片') + '</button>'
      + (editImg ? '<button type="button" data-sum-image-remove>删除图片</button>' : '')
      + '</div></div>';
    const content = editing
      ? '<div class="nr-issue-sum-edit"><label>提问者 <input data-sum-asker type="text" value="' + escapeAttr(it.asker || currentAsker()) + '"></label>'
        + imageEdit
        + '<textarea data-sum-text rows="3">' + escapeAttr(it.text || '') + '</textarea>'
        + '<div class="nr-issue-sum-edit-actions"><button type="button" data-sum-save="' + escapeAttr(it.id) + '">保存</button><button type="button" data-sum-edit-cancel>取消</button></div></div>'
      : '<div class="nr-issue-sum-text">' + (text || '<span class="nr-issue-sum-dim">（仅截图）</span>') + '</div>' + image;
    const checked = (S.issues.summarySelected || new Set()).has(it.id);
    return '<div class="nr-issue-sum-item' + (resolved ? ' is-resolved' : '') + '">'
      + '<div class="nr-issue-sum-top"><input type="checkbox" class="nr-issue-checkbox" data-sum-select="' + escapeAttr(it.id) + '"' + (checked ? ' checked' : '') + ' title="选择这条问题"><span class="nr-issue-sum-status">' + (resolved ? '已解决' : '未解决') + '</span>'
      + '<div class="nr-issue-sum-actions">'
      + '<button type="button" data-sum-toggle="' + escapeAttr(it.id) + '">' + (resolved ? '标为未解决' : '标为已解决') + '</button>'
      + '<button type="button" data-sum-copy="' + escapeAttr(it.id) + '">复制</button>'
      + '<button type="button" data-sum-edit="' + escapeAttr(it.id) + '">编辑</button>'
      + '<button type="button" data-sum-delete="' + escapeAttr(it.id) + '">删除</button>'
      + '</div></div>'
      + meta + content + '</div>';
  }).join('');
  updateSummarySelectionBar(ov);
}

async function setSummaryImageFromFile(file) {
  if (!file) return;
  const oldDraft = S.issues.draftImage;
  try {
    await ingestIssueImage(file);
    if (issueImageOk(S.issues.draftImage)) {
      S.issues.summaryDraftImage = S.issues.draftImage;
      renderIssueSummary();
    }
  } finally {
    S.issues.draftImage = oldDraft;
    showIssueImagePreview();
  }
}

function issueAskerValue() {
  const v = String((E.issueAsker && E.issueAsker.value) || '').trim();
  return v || currentAsker();
}

function ensureIssueAsker() {
  if (!E.issueAsker) return;
  if (!String(E.issueAsker.value || '').trim()) E.issueAsker.value = currentAsker();
}

function currentAsker() {
  try {
    const profile = JSON.parse(localStorage.getItem('kanseki_profile') || 'null');
    if (profile && (profile.name || profile.nickname)) return String(profile.name || profile.nickname);
  } catch (_) { /* 忽略 */ }
  try {
    const user = JSON.parse(localStorage.getItem('kanseki_user') || 'null');
    if (user && (user.name || user.email)) return String(user.name || user.email);
  } catch (_) { /* 忽略 */ }
  return '未登录用户';
}

function currentIssueSourceUrl() {
  const raw = String((S.record && S.record.url) || '').trim();
  if (/^https?:\/\//i.test(raw)) return raw;
  if (S.volumeId) return 'https://www.digital.archives.go.jp/item/' + encodeURIComponent(String(S.volumeId));
  return '';
}

function currentBookTitle() {
  return S.bookTitle || S.volumeTitle || (S.record && S.record.title) || (S.catalog.data && S.catalog.data.title) || '国立公文书馆图书';
}

function clearIssueComposer() {
  S.issues.editing = null;
  S.issues.editingId = null;
  S.issues.draftImage = '';
  if (E.issueText) E.issueText.value = '';
  if (E.issueAsker) E.issueAsker.value = currentAsker();
  if (E.issueImg) E.issueImg.removeAttribute('src');
  if (E.issueImageBox) E.issueImageBox.hidden = true;
  if (E.issueCancel) E.issueCancel.hidden = true;
  if (E.issueSave) E.issueSave.textContent = '记录该问题';
  updateIssuePageLabel();
}

function openIssueEditor(issue) {
  if (!issue) return;
  openPanel('issues');
  S.issues.editing = issue;
  S.issues.editingId = issue.id;
  S.issues.draftImage = issueImageOk(issue.image) ? issue.image : '';
  if (E.issueText) E.issueText.value = issue.text || '';
  if (E.issueAsker) E.issueAsker.value = issue.asker || currentAsker();
  if (E.issueCancel) E.issueCancel.hidden = false;
  if (E.issueSave) E.issueSave.textContent = '保存修改';
  if (S.issues.draftImage && E.issueImg) {
    E.issueImg.src = S.issues.draftImage;
    if (E.issueImageBox) E.issueImageBox.hidden = false;
  } else if (E.issueImageBox) {
    E.issueImageBox.hidden = true;
  }
  if (E.issueText) E.issueText.focus();
}

async function saveIssueFromComposer() {
  const text = (E.issueText && E.issueText.value || '').trim();
  const image = S.issues.draftImage || '';
  if (!text && !image) {
    toast('请填写问题或粘贴截图', 'warn');
    return;
  }
  const base = S.issues.editing || null;
  const row = {
    id: base ? base.id : undefined,
    createdAt: base ? base.createdAt : undefined,
    bookKey: S.issues.bookKey,
    volumeId: base && base.volumeId ? base.volumeId : S.volumeId,
    volumeTitle: base && base.volumeTitle ? base.volumeTitle : S.volumeTitle,
    pageIndex: base && base.pageIndex != null ? base.pageIndex : S.index,
    pageNumber: base && base.pageNumber != null ? base.pageNumber : pageNo(S.index),
    asker: issueAskerValue(),
    bookTitle: (base && base.bookTitle) || currentBookTitle(),
    sourceUrl: (base && base.sourceUrl) || currentIssueSourceUrl(),
    status: (base && base.status) || 'open',
    text,
    image,
  };
  try {
    await saveIssue(row);
    clearIssueComposer();
    await loadIssues();
    if (E.issueStatus) {
      E.issueStatus.className = 'nr-cat-status ok';
      E.issueStatus.textContent = '已保存存疑问题';
    }
    toast('已记录存疑问题', 'ok');
  } catch (e) {
    toast('保存存疑问题失败：' + errMsg(e), 'err');
  }
}

async function deleteIssueById(id) {
  const it = (S.issues.items || []).find((x) => x.id === id);
  if (!it) return;
  if (!window.confirm('确定删除这条存疑问题？')) return;
  try {
    await deleteIssue(id);
    if (S.issues.editingId === id) clearIssueComposer();
    await loadIssues();
    toast('已删除存疑问题', 'ok');
  } catch (e) {
    toast('删除失败：' + errMsg(e), 'err');
  }
}

async function jumpToIssue(issue) {
  if (!issue) return;
  try {
    if (issue.volumeId && issue.volumeId !== S.volumeId) {
      const idx = S.volumes.findIndex((v) => String(v.id) === String(issue.volumeId));
      await loadVolume(issue.volumeId, issue.volumeTitle || '', idx);
      if (idx >= 0 && E.vol) E.vol.value = String(idx);
    }
    await showPage(Number(issue.pageIndex) || 0, { force: true });
    if (E.issueStatus) {
      E.issueStatus.className = 'nr-cat-status ok';
      E.issueStatus.textContent = '已跳到第 ' + ((Number(issue.pageIndex) || 0) + 1) + ' 页';
    }
  } catch (e) {
    toast('跳转失败：' + errMsg(e), 'err');
  }
}

function showIssueImagePreview() {
  if (!E.issueImageBox || !E.issueImg) return;
  if (S.issues.draftImage && issueImageOk(S.issues.draftImage)) {
    E.issueImg.src = S.issues.draftImage;
    E.issueImageBox.hidden = false;
  } else {
    E.issueImg.removeAttribute('src');
    E.issueImageBox.hidden = true;
  }
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(reader.error || new Error('读取图片失败'));
    reader.readAsDataURL(file);
  });
}

async function ingestIssueImage(file) {
  if (!file) return;
  let dataUrl = '';
  try {
    if (typeof createImageBitmap === 'function') {
      const bmp = await createImageBitmap(file);
      const max = 1600;
      const scale = Math.min(1, max / Math.max(bmp.width, bmp.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(bmp.width * scale));
      canvas.height = Math.max(1, Math.round(bmp.height * scale));
      const ctx = canvas.getContext('2d');
      ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
      dataUrl = canvas.toDataURL('image/jpeg', 0.86);
      try { bmp.close && bmp.close(); } catch (_) { /* 忽略 */ }
    }
  } catch (_) {
    dataUrl = '';
  }
  // WebView/极小图片下 createImageBitmap 可能失败：退回原始 data URL
  if (!issueImageOk(dataUrl)) {
    try { dataUrl = await readFileAsDataUrl(file); } catch (_) { dataUrl = ''; }
  }
  if (!issueImageOk(dataUrl)) {
    toast('粘贴图片失败：不是有效图片', 'err');
    return;
  }
  S.issues.draftImage = dataUrl;
  showIssueImagePreview();
}

function onIssuePaste(e) {
  if (e.defaultPrevented) return;
  if (!S.catalog.open || S.issues.tab !== 'issues') return;
  const cd = e.clipboardData;
  const items = (cd && cd.items) || [];
  for (const it of items) {
    if (it.type && it.type.indexOf('image/') === 0) {
      const file = it.getAsFile();
      if (file) {
        e.preventDefault();
        ingestIssueImage(file);
        return;
      }
    }
  }
  // 某些 WebView 的合成 paste 事件只在 files 里给 File
  if (cd && cd.files && cd.files.length) {
    for (const file of cd.files) {
      if (file.type && file.type.indexOf('image/') === 0) {
        e.preventDefault();
        ingestIssueImage(file);
        return;
      }
    }
  }
}

async function pasteIssueImage() {
  try {
    if (navigator.clipboard && navigator.clipboard.read) {
      const items = await navigator.clipboard.read();
      for (const it of items) {
        const type = (it.types || []).find((t) => t.indexOf('image/') === 0);
        if (!type) continue;
        const blob = await it.getType(type);
        const file = new File([blob], 'clipboard.png', { type });
        await ingestIssueImage(file);
        return;
      }
    }
    if (E.issueText) E.issueText.focus();
    if (E.issueStatus) {
      E.issueStatus.className = 'nr-cat-status';
      E.issueStatus.textContent = '请按 Ctrl+V 粘贴截图';
    }
  } catch (_) {
    if (E.issueText) E.issueText.focus();
    if (E.issueStatus) {
      E.issueStatus.className = 'nr-cat-status';
      E.issueStatus.textContent = '请按 Ctrl+V 粘贴截图';
    }
  }
}

async function writeRichHtmlToClipboard(html, text) {
  if (navigator.clipboard && window.ClipboardItem) {
    try {
      const parts = {
        'text/html': new Blob([html], { type: 'text/html' }),
        'text/plain': new Blob([text], { type: 'text/plain' }),
      };
      await navigator.clipboard.write([new ClipboardItem(parts)]);
      return true;
    } catch (_) { /* 落到 execCommand */ }
  }
  try {
    const box = document.createElement('div');
    box.contentEditable = 'true';
    box.style.position = 'fixed';
    box.style.left = '-9999px';
    box.style.top = '0';
    box.innerHTML = html;
    document.body.appendChild(box);
    const range = document.createRange();
    range.selectNodeContents(box);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    const ok = document.execCommand('copy');
    sel.removeAllRanges();
    box.remove();
    return ok;
  } catch (_) { return false; }
}

async function copyIssueToWord(it) {
  if (!it) return;
  const opts = { bookTitle: it.bookTitle || currentBookTitle(), defaultAsker: it.asker || currentAsker() };
  const html = buildIssueWordHtml(it, opts);
  const text = buildIssuePlainText(it, opts);
  const ok = await writeRichHtmlToClipboard(html, text);
  if (ok) {
    if (E.issueStatus) {
      E.issueStatus.className = 'nr-cat-status ok';
      E.issueStatus.textContent = '已复制本问题（文字 + 附图），可到 Word 中粘贴';
    }
    toast('已复制到剪贴板，可粘贴到 Word', 'ok');
  } else {
    if (E.issueStatus) {
      E.issueStatus.className = 'nr-cat-status err';
      E.issueStatus.textContent = '复制失败，请检查剪贴板权限';
    }
    toast('复制失败：剪贴板不可用', 'err');
  }
}

async function appLogoDataUrl() {
  try {
    const resp = await fetch('assets/favicon.png', { cache: 'force-cache' });
    if (!resp.ok) return '';
    const blob = await resp.blob();
    return await new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => resolve('');
      reader.readAsDataURL(blob);
    });
  } catch (_) { return ''; }
}

async function exportIssueRows(rows, title) {
  if (!rows || !rows.length) { toast('当前没有可导出的存疑问题', 'warn'); return; }
  const safeTitle = title || '存疑问题汇总';
  const logo = await appLogoDataUrl();
  const html = buildIssuesHtml(safeTitle, rows, {
    logo,
    appName: 'Prof.Cat 古典文献学版本',
    appSub: '内阁文库检阅系统 · 存疑问题',
    defaultAsker: currentAsker(),
  });
  const safe = String(safeTitle).replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 50) || '图书';
  const name = '公文书馆存疑_' + safe + '_' + new Date().toISOString().slice(0, 10) + '.html';
  if (isTauri) {
    try {
      const path = await invoke('save_export', { name, content: html });
      if (typeof window.__kansekiShowNotice === 'function') {
        window.__kansekiShowNotice({ kind: '存疑', name, path });
      }
      toast('已导出存疑问题 HTML', 'ok');
      return;
    } catch (e) {
      toast('导出失败：' + errMsg(e), 'err');
      return;
    }
  }
  try {
    const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  } catch (e) {
    toast('导出失败：' + errMsg(e), 'err');
  }
}

async function exportIssues() {
  await exportIssueRows(S.issues.items || [], currentBookTitle());
}

// ---------------------------------------------------------------- 比例尺与测量（V1.15）
function loadMeasureScaleForVolume(volumeId) {
  S.measure.pxPerCm = 0;
  S.measure.calibPage = 0;
  const key = SCALE_PREFIX + String(volumeId || '');
  try {
    const raw = localStorage.getItem(key);
    if (raw) {
      const o = JSON.parse(raw);
      const px = Number(o && o.pxPerCm);
      if (Number.isFinite(px) && px > 0) {
        S.measure.pxPerCm = px;
        S.measure.calibPage = Number(o.page) || 0;
        S.measure.knownCm = Number(o.knownCm) || 1;
        if (E.scaleCm) E.scaleCm.value = String(S.measure.knownCm);
      }
    }
  } catch (_) { /* 忽略坏比例尺 */ }
  updateScaleUI();
  updateMeasureButtons();
  renderMeasureResult();
}

function saveMeasureScale() {
  if (!S.volumeId || !(S.measure.pxPerCm > 0)) return;
  try {
    localStorage.setItem(SCALE_PREFIX + S.volumeId, JSON.stringify({
      pxPerCm: S.measure.pxPerCm,
      page: S.measure.calibPage,
      knownCm: S.measure.knownCm,
      savedAt: Date.now(),
    }));
  } catch (_) { /* 忽略 */ }
}

function updateScaleUI() {
  if (!E.scaleState) return;
  if (S.measure.pxPerCm > 0) {
    E.scaleState.textContent = '已校准：1 cm ≈ ' + S.measure.pxPerCm.toFixed(1) + ' px'
      + (S.measure.calibPage ? '（第 ' + S.measure.calibPage + ' 页）' : '');
  } else {
    E.scaleState.textContent = '未设置比例尺';
  }
}

function updateMeasureButtons() {
  const m = S.measure;
  if (E.measureBtn) {
    E.measureBtn.classList.toggle('on', !!m.active);
    E.measureBtn.setAttribute('aria-pressed', String(!!m.active));
  }
  if (E.calibrateBtn) E.calibrateBtn.classList.toggle('on', m.active && m.mode === 'calibrate');
  if (E.measureRectBtn) E.measureRectBtn.classList.toggle('on', m.active && m.mode === 'rect');
  if (E.measureLineBtn) E.measureLineBtn.classList.toggle('on', m.active && m.mode === 'line');
}

function setMeasureTip(text, show) {
  if (!E.measureTip) return;
  E.measureTip.hidden = !show;
  if (text) E.measureTip.textContent = text;
}

function stopMeasureMode() {
  S.measure.active = false;
  S.measure.mode = '';
  S.measure.p1 = null;
  S.measure.p2 = null;
  S.measure.drag = null;
  if (E.stage) E.stage.classList.remove('is-measuring');
  setMeasureTip('', false);
  updateMeasureButtons();
}

function clearScale() {
  stopMeasureMode();
  S.measure.pxPerCm = 0;
  S.measure.calibPage = 0;
  S.measure.knownCm = 1;
  S.measure.result = null;
  S.measure.draw = null;
  if (E.scaleCm) E.scaleCm.value = '1';
  try { if (S.volumeId) localStorage.removeItem(SCALE_PREFIX + S.volumeId); } catch (_) { /* 忽略 */ }
  updateScaleUI();
  renderMeasureSvg();
  renderMeasureResult();
  toast('已清除比例尺', 'ok');
}

function clearMeasurement(showToast) {
  stopMeasureMode();
  S.measure.result = null;
  S.measure.draw = null;
  renderMeasureSvg();
  renderMeasureResult();
  if (showToast) toast('已清除测量结果（比例尺保留）', 'ok');
}

function cancelMeasurement(showToast) {
  clearMeasurement(showToast);
}

function ensureCatalogPane() {
  if (!S.catalog.open || S.issues.tab !== 'catalog') openPanel('catalog');
}

function startCalibration() {
  if (!S.pages.length || !E.img.naturalWidth) { toast('图像尚未加载完成', 'warn'); return; }
  ensureCatalogPane();
  stopMeasureMode();
  S.measure.result = null;
  S.measure.draw = null;
  S.measure.active = true;
  S.measure.mode = 'calibrate';
  S.measure.p1 = null;
  S.measure.p2 = null;
  S.measure.knownCm = Math.max(0.1, Number(E.scaleCm && E.scaleCm.value) || 1);
  if (E.stage) E.stage.classList.add('is-measuring');
  setMeasureTip('设置比例尺：在图上点取比例尺两端（已知 ' + S.measure.knownCm + ' cm）', true);
  updateMeasureButtons();
  renderMeasureSvg();
  renderMeasureResult();
}

function startRectMeasurement() {
  if (!(S.measure.pxPerCm > 0)) {
    toast('请先设置比例尺（点「设置比例尺」）', 'warn');
    startCalibration();
    return;
  }
  if (!S.pages.length || !E.img.naturalWidth) return;
  ensureCatalogPane();
  stopMeasureMode();
  S.measure.result = null;
  S.measure.draw = null;
  S.measure.active = true;
  S.measure.mode = 'rect';
  S.measure.p1 = null;
  S.measure.p2 = null;
  if (E.stage) E.stage.classList.add('is-measuring');
  setMeasureTip('在版框上按住并拖动，量取框高与框宽', true);
  updateMeasureButtons();
  renderMeasureSvg();
  renderMeasureResult();
}

function startLineMeasurement() {
  if (!(S.measure.pxPerCm > 0)) {
    toast('请先设置比例尺（点「设置比例尺」）', 'warn');
    startCalibration();
    return;
  }
  if (!S.pages.length || !E.img.naturalWidth) return;
  ensureCatalogPane();
  stopMeasureMode();
  S.measure.result = null;
  S.measure.draw = null;
  S.measure.active = true;
  S.measure.mode = 'line';
  S.measure.p1 = null;
  S.measure.p2 = null;
  if (E.stage) E.stage.classList.add('is-measuring');
  setMeasureTip('依次点击要测量长度的两个端点', true);
  updateMeasureButtons();
  renderMeasureSvg();
  renderMeasureResult();
}

function toggleMeasure() {
  if (S.measure.active) { cancelMeasurement(true); return; }
  ensureCatalogPane();
  if (!(S.measure.pxPerCm > 0)) startCalibration();
  else startRectMeasurement();
}

function imagePoint(e) {
  if (!E.img || !E.img.naturalWidth || !S.pages.length) return null;
  const c = S.pages[S.index] || {};
  const r = E.img.getBoundingClientRect();
  if (!r.width || !r.height) return null;
  if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) return null;
  const sw = Number(c.width) || E.img.naturalWidth;
  const sh = Number(c.height) || E.img.naturalHeight;
  return {
    x: (e.clientX - r.left) / r.width * sw,
    y: (e.clientY - r.top) / r.height * sh,
  };
}

function dist(a, b) {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

function finishMeasure(p1, p2) {
  if (!p1 || !p2) return;
  const px = dist(p1, p2);
  if (px < 1) return;
  if (S.measure.mode === 'calibrate') {
    const known = Math.max(0.1, Number(E.scaleCm && E.scaleCm.value) || S.measure.knownCm || 1);
    S.measure.knownCm = known;
    S.measure.pxPerCm = px / known;
    S.measure.calibPage = pageNo(S.index);
    S.measure.result = { type: 'calibrate', cm: known, px, page: S.measure.calibPage };
    S.measure.draw = { type: 'line', p1, p2, label: known + ' cm' };
    saveMeasureScale();
    updateScaleUI();
    stopMeasureMode();
    renderMeasureSvg();
    renderMeasureResult();
    toast('比例尺校准完成', 'ok');
  } else if (S.measure.mode === 'line') {
    const cm = px / S.measure.pxPerCm;
    S.measure.result = { type: 'line', cm };
    S.measure.draw = { type: 'line', p1, p2, label: formatCm(cm) + ' cm' };
    stopMeasureMode();
    renderMeasureSvg();
    renderMeasureResult();
  }
}

function finishRect(start, end) {
  if (!start || !end) return;
  const wPx = Math.abs(end.x - start.x);
  const hPx = Math.abs(end.y - start.y);
  if (wPx < 2 || hPx < 2) { S.measure.draw = null; renderMeasureSvg(); return; }
  const wCm = wPx / S.measure.pxPerCm;
  const hCm = hPx / S.measure.pxPerCm;
  S.measure.result = { type: 'rect', wCm, hCm, wPx, hPx };
  S.measure.draw = { type: 'rect', p1: start, p2: end };
  stopMeasureMode();
  renderMeasureSvg();
  renderMeasureResult();
}

function formatCm(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  return (Math.round(n * 10) / 10).toFixed(1);
}

function setMeasureSvgHidden(on) {
  if (!E.measureSvg) return;
  if (on) E.measureSvg.setAttribute('hidden', '');
  else E.measureSvg.removeAttribute('hidden');
}

function syncMeasureGeometry() {
  if (!E.measureSvg || !E.img || !E.img.naturalWidth || !S.pages.length) {
    setMeasureSvgHidden(true);
    return;
  }
  const c = S.pages[S.index] || {};
  const sw = Number(c.width) || E.img.naturalWidth;
  const sh = Number(c.height) || E.img.naturalHeight;
  const ir = E.img.getBoundingClientRect();
  const cr = E.canvas.getBoundingClientRect();
  if (!ir.width || !ir.height) { setMeasureSvgHidden(true); return; }
  E.measureSvg.style.left = (ir.left - cr.left) + 'px';
  E.measureSvg.style.top = (ir.top - cr.top) + 'px';
  E.measureSvg.style.width = ir.width + 'px';
  E.measureSvg.style.height = ir.height + 'px';
  E.measureSvg.setAttribute('viewBox', '0 0 ' + sw + ' ' + sh);
  E.measureSvg.setAttribute('preserveAspectRatio', 'none');
  if (S.measure.draw) {
    setMeasureSvgHidden(false);
  }
  syncAiCropGeometry();
}

function renderMeasureSvg() {
  if (!E.measureSvg) return;
  const d = S.measure.draw;
  if (!d || !E.img || !E.img.naturalWidth) {
    setMeasureSvgHidden(true);
    E.measureSvg.innerHTML = '';
    return;
  }
  syncMeasureGeometry();
  const c = S.pages[S.index] || {};
  const sw = Number(c.width) || E.img.naturalWidth;
  const stroke = Math.max(1.6, sw / 700);        // 细线，减少对测量点的遮挡
  const tick = Math.max(10, sw / 260);             // 端点用小横线，而不是大圆点
  const fs = Math.max(16, sw / 72);
  let out = '';
  if (d.type === 'rect') {
    const x = Math.min(d.p1.x, d.p2.x);
    const y = Math.min(d.p1.y, d.p2.y);
    const w = Math.abs(d.p2.x - d.p1.x);
    const h = Math.abs(d.p2.y - d.p1.y);
    out += '<rect x="' + x + '" y="' + y + '" width="' + w + '" height="' + h + '" fill="rgba(225,29,72,.08)" stroke="#e11d48" stroke-width="' + stroke + '"/>';
    const r = S.measure.result;
    if (r && r.type === 'rect') {
      out += '<text x="' + (x + w / 2) + '" y="' + Math.max(fs, y - fs * 0.45) + '" text-anchor="middle" font-size="' + fs + '" fill="#e11d48" stroke="#fff" stroke-width="' + (stroke * 1.8) + '" paint-order="stroke">宽 ' + formatCm(r.wCm) + ' cm</text>';
      out += '<text x="' + Math.max(fs * 0.5, x - fs * 0.35) + '" y="' + (y + h / 2) + '" text-anchor="end" font-size="' + fs + '" fill="#e11d48" stroke="#fff" stroke-width="' + (stroke * 1.8) + '" paint-order="stroke">高 ' + formatCm(r.hCm) + ' cm</text>';
    }
  } else {
    out += '<line x1="' + d.p1.x + '" y1="' + d.p1.y + '" x2="' + d.p2.x + '" y2="' + d.p2.y + '" stroke="#e11d48" stroke-width="' + stroke + '"/>';
    const tickW = Math.max(1.2, stroke * 0.65);
    out += '<line x1="' + (d.p1.x - tick / 2) + '" y1="' + d.p1.y + '" x2="' + (d.p1.x + tick / 2) + '" y2="' + d.p1.y + '" stroke="#e11d48" stroke-width="' + tickW + '" stroke-linecap="round"/>';
    out += '<line x1="' + (d.p2.x - tick / 2) + '" y1="' + d.p2.y + '" x2="' + (d.p2.x + tick / 2) + '" y2="' + d.p2.y + '" stroke="#e11d48" stroke-width="' + tickW + '" stroke-linecap="round"/>';
    if (d.label) {
      const mx = (d.p1.x + d.p2.x) / 2;
      const my = (d.p1.y + d.p2.y) / 2;
      out += '<text x="' + mx + '" y="' + (my - fs * 0.5) + '" text-anchor="middle" font-size="' + fs + '" fill="#e11d48" stroke="#fff" stroke-width="' + (stroke * 1.8) + '" paint-order="stroke">' + d.label + '</text>';
    }
  }
  E.measureSvg.innerHTML = out;
  setMeasureSvgHidden(false);
}

function renderMeasureResult() {
  if (!E.measureResult) return;
  const r = S.measure.result;
  if (r && r.type === 'rect') {
    E.measureResult.innerHTML = '框高：<b>' + formatCm(r.hCm) + '</b> cm'
      + '　框宽：<b>' + formatCm(r.wCm) + '</b> cm'
      + '<div class="nr-meas-actions">'
      + '<button class="nr-btn" type="button" data-nr-fill-format>填入版式</button>'
      + '<button class="nr-btn" type="button" data-nr-copy-meas>复制测量</button>'
      + '</div>';
    return;
  }
  if (r && r.type === 'line') {
    E.measureResult.innerHTML = '长度：<b>' + formatCm(r.cm) + '</b> cm'
      + '<div class="nr-meas-actions"><button class="nr-btn" type="button" data-nr-copy-meas>复制测量</button></div>';
    return;
  }
  if (r && r.type === 'calibrate') {
    E.measureResult.innerHTML = '校准完成：1 cm ≈ <b>' + S.measure.pxPerCm.toFixed(1) + '</b> px（第 ' + r.page + ' 页）。现在可测量矩形/直线。';
    return;
  }
  if (S.measure.pxPerCm > 0) {
    E.measureResult.innerHTML = '比例尺已校准：1 cm ≈ <b>' + S.measure.pxPerCm.toFixed(1) + '</b> px。可测量矩形/直线。';
  } else {
    E.measureResult.textContent = '';
  }
}

/** 阅读器内直接打开既有「下载整册 PDF」面板（与公文书馆下载完全同一套流程） */
function downloadCurrentBook() {
  const rec = S.record;
  if (!rec || !rec.id) { toast('没有可下载的书目记录', 'warn'); return; }
  try {
    openBookDownload({
      id: rec.id,
      title: rec.title || S.bookTitle || S.volumeTitle || '',
      url: rec.url || '',
      categoryPath: Array.isArray(rec.categoryPath) ? rec.categoryPath : [],
    });
  } catch (e) {
    toast('打开发下载面板失败：' + errMsg(e), 'err');
  }
}

function safeFileName(s) {
  return String(s == null ? '' : s).replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 60) || '图像';
}

async function dataUrlFromCurrentPage(width) {
  const canvas = S.pages[S.index];
  if (!canvas) return '';
  const url = imageRequestUrl(canvas, width || READER_HIGH_WIDTH);
  if (!url) return '';
  if (isTauri) {
    try {
      const r = await invoke('naj_reader_image', { url });
      if (r && r.data_url) return r.data_url;
    } catch (_) { /* 落到当前显示图 */ }
  }
  const cur = E.img && E.img.src ? E.img.src : '';
  if (cur.indexOf('data:image/') === 0) return cur;
  try {
    const resp = await fetch(url);
    const blob = await resp.blob();
    return await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(reader.error || new Error('读取图像失败'));
      reader.readAsDataURL(blob);
    });
  } catch (_) { return ''; }
}

async function downloadCurrentImage() {
  if (!S.pages.length) { toast('尚未打开可下载的图像', 'warn'); return; }
  const btn = E.downloadImage;
  if (btn) btn.disabled = true;
  if (E.catStatus) { E.catStatus.className = 'nr-cat-status'; E.catStatus.textContent = '正在准备图像…'; }
  try {
    const dataUrl = await dataUrlFromCurrentPage();
    if (!dataUrl) throw new Error('无法取得当前页图像');
    const title = safeFileName(S.bookTitle || S.volumeTitle || (S.record && S.record.title) || '公文书馆图像');
    const name = '公文书馆图像_' + title + '_第' + pageNo(S.index) + '页.jpg';
    if (isTauri) {
      const path = await invoke('save_export_bytes', { req: { name, data_b64: dataUrl } });
      if (typeof window.__kansekiShowNotice === 'function') {
        window.__kansekiShowNotice({ kind: '图像', name, path });
      }
      toast('已下载当前页图像', 'ok');
    } else {
      const a = document.createElement('a');
      a.href = dataUrl;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
    }
    if (E.catStatus) {
      E.catStatus.className = 'nr-cat-status ok';
      E.catStatus.textContent = '已下载当前页图像';
    }
  } catch (e) {
    toast('下载图像失败：' + errMsg(e), 'err');
    if (E.catStatus) {
      E.catStatus.className = 'nr-cat-status err';
      E.catStatus.textContent = '下载图像失败：' + errMsg(e);
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

function copyMeasurement() {
  const r = S.measure.result;
  let text = '';
  if (r && r.type === 'rect') text = '框高 ' + formatCm(r.hCm) + ' cm，宽 ' + formatCm(r.wCm) + ' cm';
  else if (r && r.type === 'line') text = '长度 ' + formatCm(r.cm) + ' cm';
  else if (r && r.type === 'calibrate') text = '比例尺 1 cm = ' + S.measure.pxPerCm.toFixed(1) + ' px';
  if (!text) return;
  writeClipboard(text).then((ok) => {
    toast(ok ? '已复制测量结果' : '复制失败', ok ? 'ok' : 'err');
  });
}

function fillMeasurementToFormat() {
  const r = S.measure.result;
  if (!r || r.type !== 'rect') return;
  ensureCatalogPane();
  const phrase = '版框高' + formatCm(r.hCm) + 'cm，宽' + formatCm(r.wCm) + 'cm';
  const current = String((S.catalog.data && S.catalog.data.format) || '').trim();
  let next = current;
  const re = /版?框高[^；;]*[，,]\s*(?:宽|寛)[^；;]*/;
  if (re.test(current)) next = current.replace(re, phrase);
  else next = current ? current.replace(/[；;]\s*$/, '') + '；' + phrase : phrase;
  setCatalogFieldValue('format', next);
  if (E.catStatus) {
    E.catStatus.className = 'nr-cat-status ok';
    E.catStatus.textContent = '已把测量结果填入「版式」字段（可继续补充行款/书口等）。';
  }
  toast('已填入版式字段', 'ok');
}

function bindMeasure() {
  const stage = E.stage;
  if (!stage) return;
  stage.addEventListener('pointerdown', (e) => {
    if (!S.measure.active) return;
    if (e.target.closest('button, input, select')) return;
    const p = imagePoint(e);
    if (!p) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.stopImmediatePropagation) e.stopImmediatePropagation();
    if (S.measure.mode === 'rect') {
      S.measure.drag = { start: p, current: p };
      S.measure.draw = { type: 'rect', p1: p, p2: p };
      try { stage.setPointerCapture(e.pointerId); } catch (_) { /* 忽略 */ }
      renderMeasureSvg();
      setMeasureTip('拖动到版框另一角后松开', true);
    } else if (S.measure.mode === 'calibrate' || S.measure.mode === 'line') {
      if (!S.measure.p1) {
        S.measure.p1 = p;
        setMeasureTip('再点另一端', true);
        S.measure.draw = { type: 'line', p1: p, p2: p, label: '' };
        renderMeasureSvg();
      } else {
        S.measure.p2 = p;
        finishMeasure(S.measure.p1, p);
      }
    }
  }, true);
  stage.addEventListener('pointermove', (e) => {
    if (!S.measure.active || S.measure.mode !== 'rect' || !S.measure.drag) return;
    const p = imagePoint(e);
    if (!p) return;
    S.measure.drag.current = p;
    S.measure.draw = { type: 'rect', p1: S.measure.drag.start, p2: p };
    const w = Math.abs(p.x - S.measure.drag.start.x) / S.measure.pxPerCm;
    const h = Math.abs(p.y - S.measure.drag.start.y) / S.measure.pxPerCm;
    setMeasureTip('框宽 ' + formatCm(w) + ' cm × 框高 ' + formatCm(h) + ' cm', true);
    renderMeasureSvg();
  }, true);
  const end = (e) => {
    if (!S.measure.active || S.measure.mode !== 'rect' || !S.measure.drag) return;
    const d = S.measure.drag;
    S.measure.drag = null;
    try { stage.releasePointerCapture(e.pointerId); } catch (_) { /* 忽略 */ }
    finishRect(d.start, d.current);
  };
  stage.addEventListener('pointerup', end, true);
  stage.addEventListener('pointercancel', end, true);
}


// ---------------------------------------------------------------- 工具
function errMsg(e) { return String((e && e.message) || e || '未知错误'); }
function escapeAttr(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

/**
 * 预取入口：搜索结果 hover / 详情打开时提前取清单（或整部书的首册清单），
 * 真正点「阅读」时通常已完成，打开时间从数秒降到几十毫秒。
 * 失败静默（用户真正打开时仍会重试并给出错误）。
 */
export function prefetchReader(record) {
  if (!isTauri) return;
  const rec = normalizeRecord(record);
  if (!rec) return;
  if (rec.isBook) {
    loadVolumes(rec.id).then((parsed) => {
      const v = parsed && parsed.volumes && parsed.volumes[0];
      if (v) fetchManifest(v.id).catch(() => { /* 预取失败忽略 */ });
    }).catch(() => { /* 预取失败忽略 */ });
  } else {
    fetchManifest(rec.id).catch(() => { /* 预取失败忽略 */ });
  }
}

export function initNajReader() {
  if (!isTauri) return;
  ensureDom();
  // 测试/诊断可观测点（与 naj-db 的 window.__naj* 同类；不参与业务判断）
  window.__najReaderOpen = openReader;
  window.__najReaderClose = closeReader;
  window.__najReaderPrefetch = prefetchReader;
  window.__najReaderSessions = () => BOOK_SESSIONS.map((s) => ({ key: s.key, title: s.title, index: s.index }));
  window.__najReaderActivate = activateReaderBook;
  window.__najReaderState = () => ({
    open: S.open,
    volumeId: S.volumeId,
    volumeTitle: S.volumeTitle,
    pageCount: S.pages.length,
    index: S.index,
    zoom: S.zoom,
    quality: S.quality,
    volumes: S.volumes.length,
    minimized: S.minimized,
    catalogOpen: S.catalog.open,
    panelTab: S.issues.tab,
    lastImageError: S.lastImageError,
    lastImageMeta: S.lastImageMeta,
  });
}