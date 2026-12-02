// ================================================
// js/ui/naj-dl-batch.js — 「批量下载」（V3.0 极简版）
// ================================================
// 用户要求：
//   · 可以**提前批量提交**（例如粘贴一批索书号/ID），先**读取这些书的信息**供核对，
//     核对无误后再排队下载；**下完第一本自动开始第二本**；
//   · 极简流程：粘贴条目 →「读取书目」核对 →「确定下载」→ 按次序自动下完；
//   · 不提供暂停/取消/优先/失败决策；失败的书自动跳过，可在下载中心「重新下载」。
//
// 与单本下载共用同一套完整性规则（executeTask：清单冻结 → 逐册页数校验 → 打包门禁），
// 因此批量下也不会出现「下了第 13 本、漏了第 2 本」。
// ================================================
import {
  RUN, invoke, esc, toast, onEngine, runBook, resolveBookPlan, taskDir, saveTask,
  pickFolder, defaultOutRoot, lastOutDir, rememberOutDir, dlAvailable,
  effectiveTemplates, saveTemplates, pumpResumeQueue,
} from './naj-dl.js';
import { buildSearchUrl, parseSearchPage } from '../core/naj-parse.js';
import {
  DEFAULT_TEMPLATES, TEMPLATE_PRESETS, parseBatchInput, matchReferenceCandidates, referenceOfItem,
  NAME_TOKENS, applyTemplate, truncateForNas,
} from '../core/naj-dl.js';

const el = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const B = {
  open: false,
  batch: null,
  running: false,
};

function notify(p) {
  if (window.__najDlNotify) window.__najDlNotify(p);
}
function beep(kind) {
  window.__najDlBeep?.(kind);
}

// ---------------------------------------------------------------- 输入解析（parseBatchInput 在 core/naj-dl.js，便于单测）

/**
 * 索书号（請求番号）→ 记录。
 *
 * ⚠️ 实测教训（用户反馈「批量导入索书号导不进来」）：
 *   ① 原站「参照コード」检索（ks0=kw_id）对 子046-0012 / 子０４６－００１２ **都返回 0 件**，
 *      所以不能只靠它；
 *   ② 改用 ks0=kw_all（全部字段）能命中——原站对全角/半角不敏感；
 *   ③ 但命中里会混进**只是「件名番号」相同**的无关记录
 *      （查 子046-0012 时混进「絳帖平」，其請求番号是 子０９６－０００１），
 *      因此必须逐条核对「請求番号」本身，相符才算数；
 *   ④ 相符的可能有多条（簿冊 + 各子册），优先取 /file/ 那一级（它带全部子册）。
 */
async function resolveByReference(code) {
  const search = async (scope, rows) => {
    const url = buildSearchUrl({ keyword: code, scope, rows, page: 1 });
    const resp = await invoke('naj_fetch', { url, timeoutSecs: 60 });
    if (!resp || resp.status >= 400) return [];
    const parsed = parseSearchPage(String(resp.body || ''));
    return parsed.items || [];
  };

  let items = await search('kw_id', 20);          // ① 精确检索（多数时候 0 件）
  if (!items.length) items = await search('kw_all', 50);  // ② 全字段检索
  if (!items.length) throw new Error('未检索到该索书号（可改用 ID 或完整链接）');

  const { exact } = matchReferenceCandidates(items, code);   // ③ 核对請求番号
  const toCand = (it) => ({ id: it.id, title: it.title, url: it.url, code: referenceOfItem(it) || it.refCode || '' });

  if (exact.length === 1) return { one: toCand(exact[0]) };
  if (exact.length > 1) return { candidates: exact.slice(0, 10).map(toCand) };
  if (items.length === 1) return { one: toCand(items[0]) };   // 宽松兜底：唯一命中
  return { candidates: items.slice(0, 10).map(toCand) };      // ④ 多条待用户选择
}

// ---------------------------------------------------------------- 面板

function ensurePanel() {
  if (el('dlbOverlay')) return;
  const d = document.createElement('div');
  d.className = 'dl-overlay';
  d.id = 'dlbOverlay';
  d.hidden = true;
  d.innerHTML = `
    <div class="dl-modal dlb-modal" role="dialog" aria-modal="true">
      <div class="dl-head">
        <h3>批量下载</h3>
        <button class="dl-x" type="button" data-dlb-close title="关闭">×</button>
      </div>
      <div class="dl-body">
        <div class="dlb-grid">
          <div class="dlb-left">
            <label class="dl-field"><span>批量输入（每行一条：# 开头为注释）</span>
              <textarea id="dlbInput" class="dlb-textarea" spellcheck="false"
                placeholder="591091&#10;https://www.digital.archives.go.jp/file/1081945&#10;別０３８－０００１-0002"></textarea></label>
            <div class="dlb-list-head">
              <b>书目清单</b>
              <span id="dlbCount" class="dl-dim"></span>
              <span class="dlb-list-act">
                <button class="av-btn" type="button" id="dlbCheckAll">全选</button>
                <button class="av-btn" type="button" id="dlbCheckNone">全不选</button>
              </span>
            </div>
            <div class="dlb-list" id="dlbList">
              <div class="dlc-empty">还没有条目。粘贴一批 ID / 链接 / 索书号后点「读取书目」。</div>
            </div>
          </div>
          <div class="dlb-side">
            <label class="dl-field"><span>输入类型</span>
              <select id="dlbMode">
                <option value="auto">自动识别（ID / 链接 / 索书号）</option>
                <option value="id">只按 ID·链接</option>
                <option value="ref">只按索书号检索</option>
              </select></label>
            <label class="dl-field"><span>下载位置</span>
              <span class="dl-pathrow">
                <input id="dlbOut" type="text" spellcheck="false">
                <button class="av-btn dl-browse" type="button" id="dlbBrowse">浏览…</button>
              </span></label>
            <div class="dlb-tpl">
              <div class="dl-tpl-head"><span>命名方式</span>
                <select id="dlbPreset" class="dl-preset"></select></div>
              <div class="dlb-tpl-row">
                <label class="dl-field"><span>目录名</span>
                  <span class="dlb-tpl-input"><input id="dlbTplFolder" type="text" spellcheck="false"><button class="dlb-tok-btn" type="button" data-dlb-tok="dlbTplFolder" title="插入字段">▾</button></span></label>
                <label class="dl-field"><span>每册文件名</span>
                  <span class="dlb-tpl-input"><input id="dlbTplFile" type="text" spellcheck="false"><button class="dlb-tok-btn" type="button" data-dlb-tok="dlbTplFile" title="插入字段">▾</button></span></label>
                <label class="dl-field"><span>压缩包名</span>
                  <span class="dlb-tpl-input"><input id="dlbTplZip" type="text" spellcheck="false"><button class="dlb-tok-btn" type="button" data-dlb-tok="dlbTplZip" title="插入字段">▾</button></span></label>
              </div>
              <div class="dlb-tok-menu" id="dlbTokMenu" hidden role="menu" aria-label="可用字段"></div>
              <div class="dlb-preview" id="dlbTplPreview"></div>
            </div>
            <label class="dl-check"><input type="checkbox" id="dlbZip" checked> 每本完成后打包为 ZIP</label>
          </div>
        </div>
      </div>
      <div class="dl-foot">
        <button class="av-btn" type="button" data-dlb-close>关闭</button>
        <button class="av-btn" type="button" id="dlbRead">读取书目</button>
        <button class="av-btn av-btn-primary" type="button" id="dlbStart">确定下载</button>
      </div>
    </div>`;
  document.body.appendChild(d);

  d.addEventListener('click', (e) => {
    if (e.target === d || e.target.closest('[data-dlb-close]')) closePanel();
  });
  el('dlbBrowse').addEventListener('click', async () => {
    const p = await pickFolder(el('dlbOut').value);
    if (p) { el('dlbOut').value = p; rememberOutDir(p); }
  });
  el('dlbRead').addEventListener('click', readAll);
  el('dlbStart').addEventListener('click', () => startBatch());
  el('dlbCheckAll').addEventListener('click', () => { toggleAll(true); });
  el('dlbCheckNone').addEventListener('click', () => { toggleAll(false); });
  el('dlbList').addEventListener('change', (e) => {
    const cb = e.target.closest('input[data-dlb-check]');
    if (cb && B.batch) {
      const i = Number(cb.dataset.dlbCheck);
      if (B.batch.items[i]) B.batch.items[i].checked = cb.checked;
      renderList();
      return;
    }
    const sel = e.target.closest('select[data-dlb-cand]');
    if (sel && B.batch) pickCandidate(Number(sel.dataset.dlbCand), Number(sel.value));
  });
  el('dlbPreset').addEventListener('change', () => {
    const p = TEMPLATE_PRESETS.find((x) => x.id === el('dlbPreset').value);
    if (!p) return;
    el('dlbTplFolder').value = p.tpl.folder;
    el('dlbTplFile').value = p.tpl.file;
    el('dlbTplZip').value = p.tpl.zip;
    renderTplPreview();
  });
  // 三套模板各自一个「▾」下拉：点开选字段/分隔符，插入到对应输入框
  d.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-dlb-tok]');
    if (btn) { e.stopPropagation(); toggleTokMenu(btn.dataset.dlbTok, btn); return; }
    const item = e.target.closest('[data-dlb-tok-ins]');
    if (item) {
      e.preventDefault();
      e.stopPropagation();
      insertTok(item.dataset.dlbTokIns);
      return;
    }
    if (!e.target.closest('#dlbTokMenu')) closeTokMenu();
  });
  for (const id of ['dlbTplFolder', 'dlbTplFile', 'dlbTplZip']) {
    el(id).addEventListener('input', renderTplPreview);
    // ⚠️ 不在 focus 时改 tokTarget：否则「刚点过输入框 → 再点 ▾」会被判成"同一个按钮又点了一次"而收起菜单
  }
  document.addEventListener('click', () => closeTokMenu());
  // 预设下拉
  el('dlbPreset').innerHTML = '<option value="__custom">自定义</option>'
    + TEMPLATE_PRESETS.map((p) => `<option value="${esc(p.id)}">${esc(p.label)}</option>`).join('');
}

// ---------------------------------------------------------------- 命名字段下拉

let tokTarget = 'dlbTplFile';

function toggleTokMenu(targetId, btn) {
  const menu = el('dlbTokMenu');
  if (!menu) return;
  if (!menu.hidden && tokTarget === targetId) { closeTokMenu(); return; }
  tokTarget = targetId;
  const sep = ['_', '-', '.', ' '];
  menu.innerHTML =
    '<div class="dlb-tok-sec">字段</div><div class="dlb-tok-grid">'
    + NAME_TOKENS.map((t) => `<button type="button" class="dlb-tok" data-dlb-tok-ins="{${esc(t.key)}}" title="${esc(t.desc)}">{${esc(t.key)}}</button>`).join('')
    + '</div><div class="dlb-tok-sec">分隔与补零</div><div class="dlb-tok-grid">'
    + sep.map((s) => `<button type="button" class="dlb-tok" data-dlb-tok-ins="${esc(s)}" title="插入分隔符">${s === ' ' ? '空格' : esc(s)}</button>`).join('')
    + '<button type="button" class="dlb-tok" data-dlb-tok-ins="{册次:03}" title="册次补零到 3 位">{册次:03}</button>'
    + '<button type="button" class="dlb-tok" data-dlb-tok-ins="{册次:02}" title="册次补零到 2 位">{册次:02}</button>'
    + '</div>';
  menu.hidden = false;
  // V1.3（task-17）：把菜单移入被点的「字段 + ▾」容器，CSS 使其贴在该按钮正下方弹出
  // （不再是整个预览区下方的一个公共浮层）
  if (btn) {
    const wrap = btn.closest('.dlb-tpl-input') || btn.parentElement;
    if (wrap && menu.parentElement !== wrap) wrap.appendChild(menu);
    const input = el(targetId);
    if (input) input.focus({ preventScroll: true });
  }
}

function closeTokMenu() {
  const menu = el('dlbTokMenu');
  if (menu && !menu.hidden) menu.hidden = true;
}

function insertTok(tok) {
  const input = el(tokTarget);
  if (!input) return;
  const pos = input.selectionStart == null ? input.value.length : input.selectionStart;
  const end = input.selectionEnd == null ? pos : input.selectionEnd;
  input.value = input.value.slice(0, pos) + tok + input.value.slice(end);
  input.focus();
  input.selectionStart = input.selectionEnd = pos + tok.length;
  renderTplPreview();
}

/** 三套模板的即时预览（用当前批量的第一条作样例） */
function renderTplPreview() {
  const box = el('dlbTplPreview');
  if (!box) return;
  const it = (B.batch && B.batch.items || []).find((x) => x.title) || {};
  const common = {
    书名: it.title || '（书名）',
    分类: '',
    主册ID: it.id || '（主册ID）',
    日期: new Date().toISOString().slice(0, 10).replace(/-/g, ''),
    总册数: it.volumes || 1,
  };
  const folder = applyTemplate(el('dlbTplFolder').value, common);
  const zip = applyTemplate(el('dlbTplZip').value, common);
  const fctx = { ...common, 册次: 1, 册名: it.title || '（册名）', 册ID: it.id || '（册ID）' };
  let file = truncateForNas(applyTemplate(el('dlbTplFile').value, fctx));
  if (file.toLowerCase().endsWith('.pdf')) file = file.slice(0, -4);
  box.innerHTML = `<div class="dlb-preview-head">预览（以清单第一条为例）</div>` +
    `<div class="dl-preview-tree">` +
    `<div class="dl-ind1">${esc(folder)}/</div>` +
    `<div class="dl-ind2">${esc(file)}.pdf</div>` +
    `<div class="dl-ind1">${esc(folder)}/${esc(zip)}.zip</div>` +
    `</div>`;
}

function fillPresets() {
  const sel = el('dlbPreset');
  if (!sel) return;
  sel.innerHTML = '<option value="__custom">自定义</option>'
    + TEMPLATE_PRESETS.map((p) => `<option value="${esc(p.id)}">${esc(p.label)}</option>`).join('');
}

export async function openBatchPanel() {
  if (!dlAvailable()) { toast('批量下载仅在 Windows 桌面版可用', 'err'); return; }
  ensurePanel();
  fillPresets();
  B.open = true;
  el('dlbOverlay').hidden = false;
  el('dlbOut').value = lastOutDir() || await defaultOutRoot();
  if (!el('dlbTplFile').value) {
    const t = effectiveTemplates();
    el('dlbTplFolder').value = t.folder;
    el('dlbTplFile').value = t.file;
    el('dlbTplZip').value = t.zip;
  }
  if (B.batch) renderList();
  renderTplPreview();
  // V3.0 极简：不再提供「恢复上次队列」（避免重复下载）
}

function closePanel() {
  B.open = false;
  el('dlbOverlay').hidden = true;
}

// ---------------------------------------------------------------- 读取书目信息

function newBatch() {
  return {
    version: 1,
    createdAt: new Date().toISOString(),
    outDir: '',
    options: null,
    items: [],
    cursor: -1,
  };
}

function currentOptions() {
  const templates = {
    folder: el('dlbTplFolder').value || DEFAULT_TEMPLATES.folder,
    file: el('dlbTplFile').value || DEFAULT_TEMPLATES.file,
    zip: el('dlbTplZip').value || DEFAULT_TEMPLATES.zip,
  };
  saveTemplates(templates);   // 三套模板都记住，下次沿用
  return {
    kind: 'imagePdf',
    concurrency: 1,
    delayMs: 1200,
    outDir: (el('dlbOut').value || '').replace(/[\\/]+$/, ''),
    templates,
    makeZip: !!el('dlbZip').checked,
  };
}

async function readAll() {
  const lines = parseBatchInput(el('dlbInput').value);
  if (!lines.length) { toast('请先粘贴要下载的条目（每行一条）', 'err'); return; }
  const opts = currentOptions();
  if (!opts.outDir) { toast('请先选择下载位置', 'err'); return; }
  const mode = el('dlbMode').value;

  B.batch = newBatch();
  B.batch.outDir = opts.outDir;
  B.batch.options = opts;
  B.batch.items = lines.map((l, i) => ({
    no: i + 1, input: l.raw, mode: mode === 'auto' ? l.mode : mode, id: l.id, title: '',
    levels: 0, volumes: 0, status: 'pending', error: '', checked: true,
  }));
  renderList();

  for (const it of B.batch.items) {
    it.status = 'resolving';
    renderList();
    try {
      await applyResolved(it);
    } catch (e) {
      it.status = 'failed';
      it.error = (e && e.message) ? e.message : String(e);
    }
    renderList();
    await sleep(120);
  }
  toast('书目已读取，核对无误后点「确定下载」', 'ok');
}

/** 解析一条（索书号或 ID）→ 书名、册数；索书号命中多条时给出候选供选择 */
async function applyResolved(it) {
  let rec = { id: it.id, title: '', url: '' };
  if (it.mode === 'ref' || !it.id) {
    const r = await resolveByReference(it.input);
    if (r.candidates && r.candidates.length) {
      it.candidates = r.candidates;
      it.candIdx = 0;
      rec = r.candidates[0];
    } else {
      it.candidates = null;
      rec = r.one;
    }
  } else {
    it.candidates = null;
  }
  const plan = await resolveBookPlan({ id: rec.id, title: rec.title, url: rec.url });
  it.id = rec.id;
  it.title = plan.bookTitle || rec.title || rec.id;
  it.volumes = plan.volumes.length;
  it.status = it.candidates ? 'choose' : 'ready';
  it.error = '';
}

/** 用户在候选里换了一条 */
async function pickCandidate(idx, candIdx) {
  const it = B.batch && B.batch.items[idx];
  if (!it || !it.candidates || !it.candidates[candIdx]) return;
  it.candIdx = candIdx;
  const rec = it.candidates[candIdx];
  it.status = 'resolving';
  renderList();
  try {
    const plan = await resolveBookPlan({ id: rec.id, title: rec.title, url: rec.url });
    it.id = rec.id;
    it.title = plan.bookTitle || rec.title || rec.id;
    it.volumes = plan.volumes.length;
    it.status = 'choose';
    it.error = '';
  } catch (e) {
    it.status = 'failed';
    it.error = (e && e.message) ? e.message : String(e);
  }
  renderList();
}

function toggleAll(v) {
  if (!B.batch) return;
  for (const it of B.batch.items) it.checked = v;
  renderList();
}

function renderList() {
  const box = el('dlbList');
  if (!box) return;
  if (!B.batch || !B.batch.items.length) {
    box.innerHTML = '<div class="dlc-empty">还没有条目。粘贴一批 ID / 链接 / 索书号后点「读取书目」。</div>';
    el('dlbCount').textContent = '';
    return;
  }
  const map = {
    pending: ['待读取', 'dl-b-idle'],
    resolving: ['读取中', 'dl-b-run'],
    ready: ['已核对', 'dl-b-idle'],
    choose: ['待选候选', 'dl-b-warn'],
    downloading: ['下载中', 'dl-b-run'],
    done: ['完成', 'dl-b-ok'],
    skipped: ['已略过', 'dl-b-warn'],
    failed: ['失败', 'dl-b-err'],
  };
  box.innerHTML = B.batch.items.map((it, i) => {
    const [tx, cls] = map[it.status] || ['—', 'dl-b-idle'];
    const on = i === B.batch.cursor;
    const titleCell = (it.candidates && it.candidates.length)
      ? `<select class="dlb-cand" data-dlb-cand="${i}" title="该索书号命中多条，请选择正确的一条">
           ${it.candidates.map((c, j) => `<option value="${j}" ${j === (it.candIdx || 0) ? 'selected' : ''}>${esc((c.code ? c.code + ' ' : '') + (c.title || c.id))}</option>`).join('')}
         </select>`
      : `<span class="dlb-title" title="${esc(it.title || it.input)}">${esc(it.title || it.input)}</span>`;
    return `<div class="dlb-item ${on ? 'on' : ''}">
      <label class="dlb-check"><input type="checkbox" data-dlb-check="${i}" ${it.checked ? 'checked' : ''}></label>
      <span class="dlb-no">${String(i + 1).padStart(2, '0')}</span>
      ${titleCell}
      <span class="dlb-vols dl-dim">${it.volumes ? `${it.volumes} 册` : ''}</span>
      <span class="dlb-input dl-dim" title="${esc(it.input)}">${esc(it.input)}</span>
      <span class="dl-badge ${cls}">${esc(tx)}</span>
      ${it.error ? `<span class="dl-err" title="${esc(it.error)}">${esc(it.error.slice(0, 48))}</span>` : ''}
    </div>`;
  }).join('');
  const ready = B.batch.items.filter((i) => i.status === 'ready').length;
  const done = B.batch.items.filter((i) => i.status === 'done').length;
  el('dlbCount').textContent = `共 ${B.batch.items.length} 条 · 已核对 ${ready} · 完成 ${done}`;
}

// ---------------------------------------------------------------- 队列执行

let decisionWaiter = null;

function waitDecision() {
  return new Promise((resolve) => {
    RUN.decided = null;
    decisionWaiter = setInterval(() => {
      if (RUN.decided) {
        clearInterval(decisionWaiter);
        decisionWaiter = null;
        const d = RUN.decided;
        RUN.decided = null;
        resolve(d);
      }
    }, 200);
  });
}

async function saveBatch(batch) {
  try {
    const dir = (batch.outDir || '').replace(/[\\/]+$/, '');
    if (!dir) return;
    await invoke('naj_dl_mkdir', { path: dir });
    const slim = {
      ...batch,
      options: batch.options,
      items: batch.items.map((i) => ({ ...i })),
    };
    await invoke('naj_dl_write_text', { path: `${dir}/_批量队列.json`, text: JSON.stringify(slim, null, 2) });
  } catch (_) { /* 存盘失败不影响下载 */ }
}

async function waitWhilePausedOrCancelled() {
  // V3.0 极简：不提供暂停/取消；等待函数恒为可继续
  return true;
}

async function startBatch() {
  if (!B.batch || !B.batch.items.length) { toast('请先「读取书目」', 'err'); return; }
  if (RUN.running) { toast('已有任务在跑，请在「下载中心」查看', 'warn'); return; }
  const opts = currentOptions();
  if (!opts.outDir) { toast('请先选择下载位置', 'err'); return; }
  B.batch.options = opts;
  B.batch.outDir = opts.outDir;
  const todo = B.batch.items.filter((i) => i.checked && i.status !== 'done' && i.status !== 'skipped');
  if (!todo.length) { toast('没有勾选任何待下载条目', 'err'); return; }

  RUN.mode = 'batch';
  RUN.batch = B.batch;
  RUN.running = true;
  RUN.paused = false;
  RUN.cancelled = false;
  // 收起批量面板：下载过程中的进度与「失败决策」都在下载中心抽屉里，
  // 面板若留在最上层会挡住抽屉底部的暂停/取消按钮（实测踩过）。
  closePanel();
  try { location.hash = '#/downloads'; } catch (_) { }
  notify({ kind: 'warn', title: '已开始下载', text: `共 ${todo.length} 本，按顺序下载`, dir: opts.outDir });

  let doneCount = 0;
  let failedCount = 0;
  let skippedCount = 0;
  let pausedCount = 0;

  for (let i = 0; i < B.batch.items.length; i++) {
    const it = B.batch.items[i];
    if (!it.checked || it.status === 'done' || it.status === 'skipped' || it.status === 'paused') continue;
    if (!(await waitWhilePausedOrCancelled())) break;

    B.batch.cursor = i;
    renderList();
    await saveBatch(B.batch);

    let attempt = 0;
    for (;;) {
      it.status = 'downloading';
      renderList();
      let res;
      try {
        res = await runBook({ id: it.id, title: it.title, url: it.url }, {
          kind: opts.kind,
          concurrency: opts.concurrency,
          delayMs: opts.delayMs,
          outDir: opts.outDir,
          templates: opts.templates,
        });
      } catch (e) {
        res = { ok: false, error: (e && e.message) ? e.message : String(e), audit: { problems: [String(e)] } };
      }
      if (res && res.paused) {
        // V2.0 按本暂停：这一本在当前册下完后停下 → 记 paused，队列直接继续下一本
        // （恢复由「下载中心」负责：引擎空闲时重新入队，续传 + 审计 + 打包规则不变）
        it.status = 'paused';
        it.error = '';
        if (res.rec) it.rec = res.rec;
        pausedCount++;
        renderList();
        await saveBatch(B.batch);
        notify({
          kind: 'warn',
          title: '已暂停这一本',
          text: `${it.title}：已暂停，队列继续下载其它书；可在「下载中心」点「继续」恢复`,
          dir: res.dir || opts.outDir,
        });
        break;
      }
      if (res && res.rec) it.rec = res.rec;
      if (res.ok) {
        it.status = 'done';
        it.stats = res.audit ? res.audit.stats : null;
        doneCount++;
        renderList();
        notify({
          kind: 'ok',
          title: '这一本下载完成',
          text: `${it.title}：${res.audit ? res.audit.stats.done : '?'} 册 / ${res.audit ? res.audit.stats.pages : '?'} 页`,
          dir: res.dir || opts.outDir,
        });
        break;
      }

      // 失败：右下角弹窗 + 提示音，并等用户决定
      it.status = 'failed';
      it.error = res.error || '下载未完成';
      failedCount++;
      renderList();
      notify({
        kind: 'error',
        title: '这一本下载失败',
        text: `${it.title}：${it.error}`,
        dir: res.dir || opts.outDir,
      });
      // V3.0 极简：失败自动跳过，继续下一本；可在下载中心点「重新下载」
      break;
    }
    await saveBatch(B.batch);
    renderList();
    if (RUN.cancelled) break;
    await sleep(Math.max(0, Number(opts.delayMs) || 0));
  }

  RUN.running = false;
  RUN.batch = B.batch;
  B.batch.cursor = -1;
  renderList();
  await saveBatch(B.batch);
  // 全部结束：清掉队列文件，输出目录里只留各书的 PDF/压缩包
  const allOk = B.batch.items.every((i) => i.status === 'done' || i.status === 'skipped');
  if (allOk) {
    try { await invoke('naj_dl_remove', { path: `${(opts.outDir || '').replace(/[\\/]+$/, '')}/_批量队列.json` }); } catch (_) { /* 忽略 */ }
  }
  const summary = `完成 ${doneCount} · 跳过 ${skippedCount} · 失败 ${failedCount}`;
  notify({
    kind: failedCount ? 'error' : (skippedCount ? 'warn' : 'ok'),
    title: '批量下载结束',
    text: `共 ${todo.length} 本：${summary}`,
    dir: opts.outDir,
  });
  // 批量结束后立刻尝试启动「排队恢复」的书（若用户已经在下载中心点了继续）
  try { pumpResumeQueue(); } catch (_) { /* 忽略 */ }
}

// ---------------------------------------------------------------- 初始化

/** 在「国立公文书馆」检索条里插入「批量下载」入口 */
export function initBatchUi() {
  if (!dlAvailable()) return;
  const form = el('najForm');
  if (!form || el('najBatchBtn')) return;
  const btn = document.createElement('button');
  btn.className = 'av-btn';
  btn.id = 'najBatchBtn';
  btn.type = 'button';
  btn.textContent = '批量下载';
  btn.title = '一次提交多本（ID / 链接 / 索书号），先核对书目再排队下载';
  const anchor = el('najReset');
  if (anchor && anchor.parentNode) anchor.parentNode.insertBefore(btn, anchor.nextSibling);
  else form.appendChild(btn);
  btn.addEventListener('click', () => openBatchPanel());

  // 引擎事件：队列条目状态变化时刷新面板与抽屉
  onEngine((kind) => {
    if (!B.open) return;
    if (kind === 'bookStart' || kind === 'bookEnd' || kind === 'progress') renderList();
  });
}

export function batchState() {
  return B.batch;
}

// 供自动化测试构造批量面板（浏览器/非 Tauri 环境无法从入口打开批量下载）
if (typeof window !== 'undefined') {
  window.__najBatchTest = { ensurePanel, renderTplPreview, toggleTokMenu };
}
