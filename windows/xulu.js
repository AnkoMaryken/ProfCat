/* ============================================================
 * xulu.js — 古籍叙录页面控制器（v1.13.0）
 * ------------------------------------------------------------
 * 职责（契约 §4.4 / §6 / §8）：
 *   · 唯一操作 DOM 的模块：读配置、跑流水线、渲染、编辑、草稿、导出；
 *   · 流水线：检索计划 → 联网检索（并发 ≤3、去重排序）→ 按模板撰写 → 逐项自查；
 *   · 进度 / 取消（AbortController）、结果可编辑 + 2s 防抖自动存草稿；
 *   · 草稿 localStorage key：kanseki_xulu_draft_v1（刷新自动恢复）；
 *   · 历史叙录 localStorage key：kanseki_xulu_history_v1（≤30 条，可载入/删除/清空）；
 *   · 导出 Word（桌面 invoke save_export_bytes；浏览器 XuluDocx.download 兜底）、
 *     导出 Markdown（KansekiAI.saveExport，浏览器兜底下载）、复制全文、清空；
 *   · 未配置 DeepSeek Key：显示提示卡与轻提示（不提供跳转设置按钮），不发起任何请求。
 *
 * 依赖（均为普通 script，顺序见 xulu.html / 契约 §3）：
 *   window.KansekiAI（ai-config.js）、window.XuluPrompts、window.XuluAPI、window.XuluDocx。
 *   对上述模块缺失一律做防御：页面照常渲染，操作时给中文轻提示，不抛未捕获异常。
 *
 * 约束：无框架 / 无新依赖 / 无 alert、confirm、prompt / 无内联 onclick。
 * ============================================================ */
(function () {
  'use strict';

  /* ============================================================
   * 一、常量
   * ============================================================ */

  var STORE_DRAFT = 'kanseki_xulu_draft_v1';   // 草稿（契约 §8）
  var STORE_EFFORT = 'kanseki_xulu_effort';    // 思考强度偏好（high/low/max/off）
  var STORE_HISTORY = 'kanseki_xulu_history_v1'; // 历史叙录（≤30 条，最新在前）
  var HISTORY_MAX = 30;                        // 历史条数上限
  var SAVE_DEBOUNCE = 2000;                    // 编辑后 2s 自动保存
  var MAX_QUERIES = 7;                         // 检索计划 query 上限（§4.2：5–7 条）
  var MAX_SEARCH_CALLS = 8;                    // 单次任务检索上限（§5.2）
  var MAX_FETCH_CALLS = 6;                     // 单次任务抓页上限（§5.2）
  var MAX_FETCH_FILL = 3;                      // content 为空时补抓页条数
  var MAX_SOURCES = 12;                        // 证据上限（§6 第 3 步）
  var SEARCH_CONCURRENCY = 3;                  // 检索并发（§6 第 3 步）
  var CONTENT_LIMIT = 4000;                    // 单条证据正文截断（§6 第 3 步）

  /* 四小节：key 与 XuluPrompts.TEMPLATE.sectionLabels / xulu-docx 对齐 */
  var SECTION_DEFS = [
    { key: 'authorLife', label: '著者生平', ui: 'authorLife' },
    { key: 'origin', label: '成書原委與内容大要', ui: 'origin' },
    { key: 'value', label: '學術價值與得失評判', ui: 'value' },
    { key: 'editions', label: '版本源流與真偽考辨', ui: 'editions' }
  ];

  /* 进度步骤（与契约 §6 的 stage 对齐；fetch 归入「联网检索」一段） */
  var PIPELINE_STEPS = [
    { stage: 'plan', label: '检索计划', hint: '拟定 5–7 条检索线索' },
    { stage: 'search', label: '联网检索', hint: 'DeepSeek 搜索取证并去重排序' },
    { stage: 'draft', label: '依模板撰写', hint: '按模板撰写繁体叙录' },
    { stage: 'check', label: '逐项自查', hint: '核对卷数、年号、人名、藏印' },
    { stage: 'fix', label: '修正错误', hint: '修正明显错误，只保留待核项' }
  ];

  /* ============================================================
   * 二、小工具
   * ============================================================ */

  function str(v) { return v == null ? '' : String(v).trim(); }
  function num(v) { var n = Number(v); return isFinite(n) ? n : 0; }
  function clip(s, n) { s = String(s == null ? '' : s); return s.length > n ? s.slice(0, n) : s; }
  function api() { return window.XuluAPI || null; }
  function prompts() { return window.XuluPrompts || null; }
  function docx() { return window.XuluDocx || null; }
  function ai() { return window.KansekiAI || null; }
  function variants() { return window.XuluVariants || null; }
  function errMsg(e) { return String((e && e.message) || e || '未知错误'); }
  function isTauri() {
    return !!(window.__TAURI_INTERNALS__ && typeof window.__TAURI_INTERNALS__.invoke === 'function');
  }
  function setText(el, text) { if (el) el.textContent = text == null ? '' : String(text); }
  function on(el, type, fn, opts) { if (el && el.addEventListener) el.addEventListener(type, fn, opts); }
  function debounce(fn, wait) {
    var timer = null;
    return function () {
      var args = arguments, self = this;
      clearTimeout(timer);
      timer = setTimeout(function () { fn.apply(self, args); }, wait);
    };
  }
  function pad2(n) { return (n < 10 ? '0' : '') + n; }

  function abortError() {
    var e = new Error('已取消');
    e.name = 'AbortError';
    return e;
  }
  function assertAlive(signal) {
    if (signal && signal.aborted) throw abortError();
  }
  function isAbort(e) {
    if (state.aborter && state.aborter.signal && state.aborter.signal.aborted) return true;
    return !!(e && (e.name === 'AbortError' || e.code === 'ABORT_ERR' ||
      /已取消|请求已取消|aborted/i.test(String(e.message || ''))));
  }

  /* AbortController 兜底（极旧内核无 AbortController 时仍可取消） */
  function createAborter() {
    if (typeof AbortController !== 'undefined') return new AbortController();
    var listeners = [];
    var signal = {
      aborted: false,
      addEventListener: function (type, fn) { if (type === 'abort' && fn) listeners.push(fn); },
      removeEventListener: function (type, fn) {
        var i = listeners.indexOf(fn);
        if (i >= 0) listeners.splice(i, 1);
      }
    };
    return {
      signal: signal,
      abort: function () {
        if (signal.aborted) return;
        signal.aborted = true;
        listeners.slice().forEach(function (fn) { try { fn(); } catch (e) { /* 忽略 */ } });
      }
    };
  }

  /* ISO 时间 → 「10-28 19:04」 */
  function fmtTime(iso) {
    var d = new Date(iso);
    if (!d || isNaN(d.getTime())) return '';
    return pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }
  /* 毫秒 → 「12 秒」/「2 分 18 秒」 */
  function fmtDuration(ms) {
    var n = Math.max(0, Math.round(num(ms) / 1000));
    if (n < 60) return n + ' 秒';
    return Math.floor(n / 60) + ' 分 ' + (n % 60) + ' 秒';
  }
  function fmtNum(n) {
    try { return Number(n || 0).toLocaleString('zh-CN'); } catch (e) { return String(n || 0); }
  }
  function fmtMoney(n) {
    var v = num(n);
    if (v > 0 && v < 0.01) return '<0.01';
    return (Math.round(v * 100) / 100).toFixed(2);
  }
  /* 日期 YYYYMMDD（用于文件名） */
  function ymd(date) {
    var d = date || new Date();
    return String(d.getFullYear()) + pad2(d.getMonth() + 1) + pad2(d.getDate());
  }

  /* ============================================================
   * 三、DOM 引用与状态
   * ============================================================ */

  var ui = {};   // id → 元素（cacheDom 时填充）
  var state = {
    draft: null,        // 当前草稿（结构见契约 §6）
    running: false,
    aborter: null,
    config: null,       // getConfigInfo() 结果
    tab: 'result',
    saveTimer: null,
    inited: false,
    historyOpen: false,     // 历史叙录浮层是否打开
    historyArmed: false,    // 「清空历史」是否已进入二次确认
    historyArmTimer: null,
    historyWarned: false    // 历史写入失败只提示一次
  };

  function cacheDom() {
    var map = {
      form: 'xlForm',
      title: 'xlTitle', author: 'xlAuthor', edition: 'xlEdition', notes: 'xlNotes',
      run: 'xlRun', cancel: 'xlCancel', clear: 'xlClear', status: 'xlStatus',
      configCard: 'xlConfigCard', configMsg: 'xlConfigMsg',
      configHint: 'xlConfigHint', headSub: 'xlHeadSub',
      progress: 'xlProgress', steps: 'xlSteps', bar: 'xlBar', barTrack: 'xlBarTrack',
      stage: 'xlStage', pct: 'xlPct', progDetail: 'xlProgDetail',
      empty: 'xlEmpty', result: 'xlResult',
      docTitle: 'xlDocTitle', wordCount: 'xlWordCount', modelLabel: 'xlModelLabel',
      tabs: 'xlTabs', panelResult: 'xlPanelResult', panelSources: 'xlPanelSources',
      panelIssues: 'xlPanelIssues',
      effort: 'xlEffort',
      profile: 'xlProfile',
      record: 'xlRecord',
      authorLife: 'xlAuthorLife', origin: 'xlOrigin', value: 'xlValue', editions: 'xlEditions',
      citations: 'xlCitations', sources: 'xlSources', issues: 'xlIssues',
      uncertainties: 'xlUncertainties', sourceCount: 'xlSourceCount', issueCount: 'xlIssueCount',
      plan: 'xlPlan', note: 'xlNote',
      usage: 'xlUsage',
      historyBtn: 'xlHistoryBtn', historyNum: 'xlHistoryNum',
      historyPanel: 'xlHistoryPanel', historyMask: 'xlHistoryMask',
      historyClose: 'xlHistoryClose', historyList: 'xlHistoryList',
      historyCount: 'xlHistoryCount', historyClear: 'xlHistoryClear',
      exportDocx: 'xlExportDocx', exportMd: 'xlExportMd', copy: 'xlCopy',
      saveDraft: 'xlSaveDraft', rerun: 'xlRerun', toast: 'xlToast'
    };
    Object.keys(map).forEach(function (key) {
      ui[key] = document.getElementById(map[key]);
    });
  }

  /* ============================================================
   * 四、初始化
   * ============================================================ */

  function init() {
    if (state.inited) return;
    state.inited = true;
    cacheDom();
    if (!ui.form) return;

    renderSteps();
    restoreEffort();
    syncProfileOptions();   // v1.14：填充「选用 AI」（仅 DeepSeek 配置）
    bindEvents();
    updateHistoryBadge();
    var c = refreshConfig();
    restoreDraft();
    updateActionButtons();
    if (!state.draft) {
      if (c.ok) setStatus('就绪：填写书名后开始撰写（正文为繁体）');
      else setStatus('未配置 DeepSeek API：' + (c.reason || '请先到设置填写'), 'warn');
    }
  }

  function bindEvents() {
    on(ui.run, 'click', onRun);
    on(ui.cancel, 'click', onCancel);
    on(ui.clear, 'click', onClear);
    on(ui.saveDraft, 'click', function () { saveDraftNow(false); });
    on(ui.rerun, 'click', onRerun);
    on(ui.copy, 'click', onCopy);
    on(ui.exportDocx, 'click', onExportDocx);
    on(ui.exportMd, 'click', onExportMd);
    on(ui.effort, 'change', onEffortChange);
    on(ui.profile, 'change', onProfileChange);

    /* 历史叙录浮层 */
    on(ui.historyBtn, 'click', openHistory);
    on(ui.historyClose, 'click', closeHistory);
    on(ui.historyMask, 'click', closeHistory);
    on(ui.historyList, 'click', onHistoryListClick);
    on(ui.historyClear, 'click', onHistoryClearClick);

    /* 表单：Enter 提交（没有 submit 按钮，这里显式处理，避免浏览器默认行为） */
    on(ui.form, 'submit', function (e) { e.preventDefault(); onRun(); });
    [ui.title, ui.author, ui.edition].forEach(function (el) {
      on(el, 'keydown', function (e) {
        if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey) { e.preventDefault(); onRun(); }
      });
    });

    /* 页签 */
    if (ui.tabs) {
      on(ui.tabs, 'click', onTabClick);
      on(ui.tabs, 'keydown', onTabKeydown);
    }

    /* 正文编辑：input 事件更新草稿并防抖保存 */
    var editors = [ui.record];
    SECTION_DEFS.forEach(function (def) { editors.push(ui[def.ui]); });
    editors.forEach(function (el) { on(el, 'input', onDocInput); });

    /* 证据 / 引用链接：事件委托；桌面走 KansekiAI.openExternal，浏览器新标签 */
    on(ui.sources, 'click', onLinkClick);
    on(ui.citations, 'click', onLinkClick);

    /* Esc 关闭历史浮层；Ctrl / ⌘ + Enter 开始（正在编辑结果正文时不触发，避免误覆盖） */
    on(document, 'keydown', function (e) {
      if (e.key === 'Escape' && state.historyOpen) { closeHistory(); return; }
      if (!(e.ctrlKey || e.metaKey) || !(e.key === 'Enter' || e.keyCode === 13)) return;
      var t = e.target;
      if (t && t.closest && t.closest('#xlPanelResult')) return;
      e.preventDefault();
      onRun();
    });

    /* 尺寸变化后重算 textarea 高度（自动增高） */
    on(window, 'resize', debounce(autosizeAll, 120));

    /* 设置窗口改完 Key 回来 / 其它窗口改配置：刷新徽章、AI 下拉与按钮状态 */
    on(window, 'focus', function () { syncProfileOptions(); refreshConfig(); });
    on(window, 'kanseki-ai-profiles', function () { syncProfileOptions(); refreshConfig(); });
    on(window, 'storage', function (e) {
      var k = e && e.key;
      if (!k) return;
      if (k === 'kanseki_ai_provider' || k.indexOf('kanseki_deepseek_') === 0 ||
          k === 'kanseki_ai_profiles_v2' || k === 'kanseki_ai_active_v2' || k === 'kanseki_ai_feature_v2') {
        syncProfileOptions();
        refreshConfig();
      }
    });
  }

  /* ---------- 思考强度（仅影响「撰写」阶段） ---------- */
  var EFFORT_VALUES = ['high', 'low', 'max', 'off'];

  function readEffort() {
    if (!ui.effort) return 'high';
    var v = str(ui.effort.value).toLowerCase();
    return EFFORT_VALUES.indexOf(v) >= 0 ? v : 'high';
  }
  function restoreEffort() {
    if (!ui.effort) return;
    var v = 'high';
    try {
      var saved = str(localStorage.getItem(STORE_EFFORT)).toLowerCase();
      if (EFFORT_VALUES.indexOf(saved) >= 0) v = saved;
    } catch (e) { /* 忽略 */ }
    ui.effort.value = v;
  }
  function onEffortChange() {
    try { localStorage.setItem(STORE_EFFORT, readEffort()); } catch (e) { /* 忽略 */ }
  }

  /* ---------- 选用 AI（v1.14 多 API：叙录仅可用 DeepSeek 配置） ----------
     为什么只列 DeepSeek：叙录的联网检索 / 抓取走 DeepSeek 独有工具接口，
     其它服务商没有对应能力；因此下拉过滤 provider==='deepseek'。 */
  var XULU_PROVIDER = 'deepseek';
  var profileSyncing = false;

  function deepseekProfiles() {
    var A = ai();
    if (!A || typeof A.listProfiles !== 'function') return [];
    try {
      var list = A.listProfiles();
      if (!Array.isArray(list)) return [];
      return list.filter(function (p) {
        return p && str(p.provider).toLowerCase() === XULU_PROVIDER;
      });
    } catch (e) { return []; }
  }

  /* 功能当前选用（未显式指定时＝跟随默认 API） */
  function effectiveProfileId() {
    var A = ai();
    if (A && typeof A.getFeatureProfileId === 'function') {
      try { return str(A.getFeatureProfileId('xulu')); } catch (e) { /* 忽略 */ }
    }
    var c = state.config || {};
    return str(c.profileId);
  }

  /* 当前选择不是 DeepSeek（被删 / 旧配置指向其它服务商）时，自动落到第一个 DeepSeek 配置，
     保证下拉显示的配置与 xulu-api 实际请求使用的配置一致。 */
  function ensureDeepseekProfile(list) {
    var A = ai();
    if (!A || !list.length) return '';
    var cur = effectiveProfileId();
    var valid = !!cur && list.some(function (p) { return p.id === cur; });
    if (valid) return cur;
    var fallback = list[0].id;
    if (cur && typeof A.setFeatureProfile === 'function') {
      try { A.setFeatureProfile('xulu', fallback); } catch (e) { /* 忽略 */ }
    }
    return fallback;
  }

  function profileOptionText(p) {
    var s = str(p.name) || str(p.providerName) || str(p.id);
    if (p.model) s += ' · ' + p.model;
    if (!p.hasKey) s += '（未配置 Key）';
    return s;
  }

  function syncProfileOptions() {
    if (!ui.profile || profileSyncing) return;
    profileSyncing = true;
    try {
      var list = deepseekProfiles();
      var cur = ensureDeepseekProfile(list);
      var sig = list.map(function (p) {
        return p.id + ':' + str(p.name) + ':' + str(p.model) + ':' + (p.hasKey ? 1 : 0);
      }).join('|');
      if (ui.profile.__sig !== sig) {
        ui.profile.innerHTML = '';
        if (!list.length) {
          var empty = document.createElement('option');
          empty.value = '';
          empty.textContent = '（无可用 DeepSeek 配置）';
          ui.profile.appendChild(empty);
        } else {
          list.forEach(function (p) {
            var o = document.createElement('option');
            o.value = p.id;
            o.textContent = profileOptionText(p);
            ui.profile.appendChild(o);
          });
        }
        ui.profile.__sig = sig;
      }
      if (!list.length) {
        ui.profile.disabled = true;
        ui.profile.value = '';
      } else {
        ui.profile.disabled = false;
        var ok = list.some(function (p) { return p.id === cur; });
        ui.profile.value = ok ? cur : list[0].id;
      }
    } finally {
      profileSyncing = false;
    }
  }

  function onProfileChange() {
    if (!ui.profile) return;
    var A = ai();
    var id = str(ui.profile.value);
    if (!A || !id) return;
    try {
      if (typeof A.setFeatureProfile === 'function') A.setFeatureProfile('xulu', id);
    } catch (e) {
      toast('切换 AI 失败：' + errMsg(e), 'error');
      syncProfileOptions();
      return;
    }
    var c = refreshConfig();
    syncProfileOptions();
    if (c && c.ok) toast('已选用「' + (c.profileName || c.providerName || 'DeepSeek') + '」', 'ok');
    else if (c && c.reason) toast(c.reason, 'warn');
  }

  /* ---------- 规范繁体字：按「可通改异体字表」自动替换 ---------- */
  function variantReplace(text, stat) {
    var V = variants();
    if (!V || typeof V.replaceText !== 'function') return str(text);
    try {
      var r = V.replaceText(text);
      if (stat) stat.count += num(r.count);
      return str(r.text);
    } catch (e) { return str(text); }
  }
  function applyVariantsToNormalized(n) {
    var stat = { count: 0 };
    if (!n) return stat;
    n.record = variantReplace(n.record, stat);
    if (n.sections && typeof n.sections === 'object') {
      Object.keys(n.sections).forEach(function (k) {
        n.sections[k] = variantReplace(n.sections[k], stat);
      });
    }
    if (n.note) n.note = variantReplace(n.note, stat);
    if (Array.isArray(n.uncertainties)) {
      n.uncertainties.forEach(function (u) {
        if (u && u.note) u.note = variantReplace(u.note, stat);
      });
    }
    return stat;
  }
  /* 导出/复制前再规范一次（用户手工编辑可能带入异体字） */
  function exportDraft(d) {
    if (!d || typeof d !== 'object') return d;
    var copy = {};
    Object.keys(d).forEach(function (k) { copy[k] = d[k]; });
    copy.record = variantReplace(d.record);
    copy.sections = {};
    var sections = d.sections || {};
    Object.keys(sections).forEach(function (k) { copy.sections[k] = variantReplace(sections[k]); });
    copy.note = variantReplace(d.note);
    copy.uncertainties = (d.uncertainties || []).map(function (u) {
      var c = {};
      Object.keys(u || {}).forEach(function (k) { c[k] = u[k]; });
      if (c.note != null) c.note = variantReplace(c.note);
      return c;
    });
    return copy;
  }

  /* ============================================================
   * 五、配置状态（§4.1 / §5 / §8）
   * ============================================================ */

  function readConfig() {
    var A = api();
    if (A && typeof A.getConfigInfo === 'function') {
      try {
        var c = A.getConfigInfo();
        if (c && typeof c === 'object') {
          return {
            ok: !!c.ok,
            pending: !!c.pending,
            reason: str(c.reason),
            provider: str(c.provider),
            providerName: str(c.providerName),
            profileId: str(c.profileId),
            profileName: str(c.profileName),
            model: str(c.model),
            hasKey: !!c.hasKey,
            desktop: !!c.desktop
          };
        }
      } catch (e) { /* 落到兜底 */ }
    }
    /* 兜底：xulu-api.js 尚未加载时直接读 KansekiAI（早期联调 / 模块缺失），
       v1.14 起优先读本功能选用的 API（getFeatureConfig('xulu')）。 */
    var K = ai();
    if (K) {
      try {
        var cfg = null;
        if (typeof K.getFeatureConfig === 'function') cfg = K.getFeatureConfig('xulu');
        else if (typeof K.getConfig === 'function') cfg = K.getConfig();
        cfg = cfg || {};
        var deepseek = str(cfg.provider).toLowerCase() === XULU_PROVIDER;
        var hasKey = !!cfg.key;
        var reason = '';
        if (!hasKey) reason = '尚未配置 DeepSeek API Key，请先到「设置 → API 管理」填写';
        else if (!deepseek) reason = '古籍叙录需使用 DeepSeek API（搜索 / 抓取为 DeepSeek 独有），请到设置切换';
        return {
          ok: deepseek && hasKey,
          pending: hasKey && !deepseek,
          reason: reason,
          provider: str(cfg.provider),
          providerName: str(cfg.providerName),
          profileId: str(cfg.profileId),
          profileName: str(cfg.profileName),
          model: str(cfg.model),
          hasKey: hasKey,
          desktop: !!cfg.desktop
        };
      } catch (e) { /* 忽略 */ }
    }
    return {
      ok: false, pending: false,
      reason: 'AI 配置模块（ai-config.js）未加载，请刷新页面后重试',
      provider: '', providerName: '', profileId: '', profileName: '',
      model: '', hasKey: false, desktop: false
    };
  }

  /* 刷新配置徽章 / 开始按钮视觉 / 配置卡；返回最新配置 */
  function refreshConfig() {
    var prev = state.config;
    var c = readConfig();
    state.config = c;

    var badge = ui.configHint;
    if (badge) {
      badge.classList.remove('is-ok', 'is-warn', 'is-bad');
      if (c.ok) {
        badge.classList.add('is-ok');
        /* v1.14：显示「已就绪 · 配置名称 · 模型」（名称来自 multi-API profile） */
        var name = c.profileName || c.providerName || 'DeepSeek';
        badge.textContent = '已就绪 · ' + name + (c.model ? ' · ' + c.model : '');
        badge.title = '所选 AI：' + name + ' · 模型 ' + (c.model || '—') + (c.desktop ? '（桌面版）' : '（网页版）');
      } else if (c.pending) {
        badge.classList.add('is-warn');
        badge.textContent = '需切换为 DeepSeek';
        badge.title = c.reason || '';
      } else {
        badge.classList.add('is-bad');
        badge.textContent = 'DeepSeek 未配置';
        badge.title = c.reason || '';
      }
    }

    if (c.ok) hideConfigCard();
    else showConfigCard(c.reason);

    if (ui.run) {
      ui.run.classList.toggle('is-off', !c.ok);
      ui.run.title = c.ok ? 'Ctrl / ⌘ + Enter 开始撰写' : (c.reason || '请先配置 DeepSeek API');
    }
    /* 刚在设置里配置好 Key 回到本页：把「无法开始」的状态行恢复为就绪 */
    if (prev && !prev.ok && c.ok && !state.running && !state.draft) {
      setStatus('就绪：填写书名后开始撰写（正文为繁体）');
    }
    return c;
  }

  function showConfigCard(reason) {
    if (!ui.configCard) return;
    ui.configCard.hidden = false;
    if (reason && ui.configMsg) ui.configMsg.textContent = reason;
  }
  function hideConfigCard() {
    if (ui.configCard) ui.configCard.hidden = true;
  }

  /* ============================================================
   * 六、表单读取 / 状态行 / 按钮状态
   * ============================================================ */

  function readInput() {
    return {
      title: str(ui.title && ui.title.value),
      author: str(ui.author && ui.author.value),
      edition: str(ui.edition && ui.edition.value),
      notes: str(ui.notes && ui.notes.value)
    };
  }
  function setInputValues(input) {
    input = input || {};
    if (ui.title) ui.title.value = input.title || '';
    if (ui.author) ui.author.value = input.author || '';
    if (ui.edition) ui.edition.value = input.edition || '';
    if (ui.notes) ui.notes.value = input.notes || '';
  }
  function fillInputFromDraft(d) {
    var input = (d && d.input) || {};
    setInputValues({
      title: input.title || '',
      author: input.author || '',
      edition: input.edition || '',
      notes: input.notes || ''
    });
  }

  function setStatus(msg, type) {
    if (!ui.status) return;
    ui.status.textContent = msg || '';
    ui.status.classList.remove('is-ok', 'is-warn', 'is-err');
    if (type) ui.status.classList.add('is-' + type);
  }

  function setBusy(busy) {
    state.running = !!busy;
    [ui.title, ui.author, ui.edition, ui.notes].forEach(function (el) { if (el) el.disabled = !!busy; });
    if (ui.run) ui.run.disabled = !!busy;
    if (ui.cancel) {
      ui.cancel.hidden = !busy;
      ui.cancel.disabled = false;
    }
    if (ui.clear) ui.clear.disabled = !!busy;
    if (busy && ui.title) ui.title.classList.remove('is-invalid');
    updateActionButtons();
  }

  function updateActionButtons() {
    var hasDraft = !!state.draft;
    var busy = state.running;
    [ui.exportDocx, ui.exportMd, ui.copy, ui.saveDraft, ui.rerun].forEach(function (b) {
      if (b) b.disabled = busy || !hasDraft;
    });
    if (ui.run) ui.run.setAttribute('aria-disabled', String(busy));
  }

  /* ============================================================
   * 七、进度（§6 进度事件 / §8 进度元素）
   * ============================================================ */

  function renderSteps() {
    if (!ui.steps) return;
    ui.steps.textContent = '';
    PIPELINE_STEPS.forEach(function (step) {
      var li = document.createElement('li');
      li.className = 'xl-step';
      li.dataset.stage = step.stage;
      li.title = step.hint || '';
      var dot = document.createElement('span');
      dot.className = 'xl-step-dot';
      var label = document.createElement('span');
      label.className = 'xl-step-label';
      label.textContent = step.label;
      li.appendChild(dot);
      li.appendChild(label);
      ui.steps.appendChild(li);
    });
  }

  function updateSteps(stage) {
    if (!ui.steps) return;
    var order = PIPELINE_STEPS.map(function (s) { return s.stage; });
    var idx = order.indexOf(stage === 'fetch' ? 'search' : stage);
    var allDone = (stage === 'done');
    Array.prototype.forEach.call(ui.steps.children, function (li, i) {
      li.classList.remove('is-active', 'is-done');
      if (allDone || i < idx) li.classList.add('is-done');
      else if (i === idx) li.classList.add('is-active');
    });
  }

  /* progress(stage, label, pct, detail)：契约 §6 的进度事件就是这四项 */
  function progress(stage, label, pct, detail) {
    var p = Math.max(0, Math.min(100, num(pct)));
    if (ui.stage) ui.stage.textContent = label || '';
    if (ui.bar) ui.bar.style.width = p + '%';
    if (ui.pct) ui.pct.textContent = Math.round(p) + '%';
    if (ui.barTrack) ui.barTrack.setAttribute('aria-valuenow', String(Math.round(p)));
    if (ui.progDetail) ui.progDetail.textContent = detail || '';
    updateSteps(stage);
  }

  function showProgress() {
    if (!ui.progress) return;
    ui.progress.hidden = false;
    progress('plan', '正在生成检索计划…', 4, '分析书名与线索，拟定检索方向');
  }
  function hideProgress() {
    if (!ui.progress) return;
    ui.progress.hidden = true;
    if (ui.bar) ui.bar.style.width = '0%';
    if (ui.pct) ui.pct.textContent = '0%';
    if (ui.barTrack) ui.barTrack.setAttribute('aria-valuenow', '0');
    if (ui.progDetail) ui.progDetail.textContent = '';
    updateSteps('');
  }

  /* ============================================================
   * 八、开始 / 取消 / 清空 / 重新撰写
   * ============================================================ */

  function onRun() {
    if (state.running) { toast('正在撰写中，请等待或点「取消」', 'warn'); return; }

    var input = readInput();
    if (!input.title) {
      toast('请先填写书名', 'warn');
      if (ui.title) {
        ui.title.classList.add('is-invalid');
        ui.title.focus();
        setTimeout(function () { if (ui.title) ui.title.classList.remove('is-invalid'); }, 2400);
      }
      return;
    }

    /* 预检：配置 / 模块是否就绪（不发起任何请求，§6 第 1 步） */
    var c = refreshConfig();
    if (!c.ok) {
      showConfigCard(c.reason);
      setStatus('无法开始：' + (c.reason || '请在设置中配置 DeepSeek API'), 'warn');
      toast('请在设置中配置 DeepSeek API', 'warn');
      return;
    }
    if (!api() || typeof api().chat !== 'function' || typeof api().search !== 'function') {
      toast('API 模块（xulu-api.js）未加载或版本不符，请刷新页面后重试', 'error');
      return;
    }
    if (!prompts()) {
      toast('提示词模块（xulu-prompts.js）未加载，请刷新页面后重试', 'error');
      return;
    }
    runPipeline(input);
  }

  function onCancel() {
    if (!state.running || !state.aborter) return;
    try { state.aborter.abort(); } catch (e) { /* 忽略 */ }
    if (ui.cancel) ui.cancel.disabled = true;
    setStatus('正在取消…');
  }

  function onClear() {
    if (state.running) { toast('请先点「取消」结束当前任务，再清空', 'warn'); return; }
    if (state.saveTimer) { clearTimeout(state.saveTimer); state.saveTimer = null; }
    state.draft = null;
    try { localStorage.removeItem(STORE_DRAFT); } catch (e) { /* 忽略 */ }
    setInputValues({});
    hideProgress();
    showEmpty();
    renderUsage(null);
    setText(ui.docTitle, '');
    setText(ui.sourceCount, '0');
    setText(ui.issueCount, '0');
    setStatus('已清空，可重新开始');
    toast('已清空', 'ok');
    refreshConfig();
    updateActionButtons();
    if (ui.title) ui.title.focus();
  }

  function onRerun() {
    if (state.running) return;
    var input = readInput();
    if (!input.title && state.draft && state.draft.input) input = state.draft.input;
    if (!input.title) { toast('请先填写书名', 'warn'); return; }
    setInputValues(input);
    onRun();
  }

  /* ============================================================
   * 九、流水线（§6：计划 → 检索 → 撰写 → 自查 → done）
   * ============================================================ */

  function runPipeline(input) {
    if (state.running) return;

    state.running = true;
    state.aborter = createAborter();
    var signal = state.aborter.signal;

    var startedAt = new Date();
    var t0 = Date.now();
    var usage = { prompt: 0, completion: 0, total: 0, searchCalls: 0, fetchCalls: 0 };
    var model = '';
    var plan = { queries: [], scope: '' };
    var sources = [];
    var promptInput = {
      title: input.title, author: input.author, edition: input.edition,
      notes: input.notes, lang: 't'
    };
    var normalized = null;
    var issues = [];
    var unresolved = [];
    var stageLabel = '准备';
    var variantCount = 0;   // 本次按「可通改异体字表」规范化字数
    var fixCount = 0;       // 自查后自动修正的明显错误条数

    setBusy(true);
    showProgress();
    setStatus('正在撰写《' + input.title + '》叙录…');

    Promise.resolve()
      /* ① 检索计划 */
      .then(function () {
        assertAlive(signal);
        stageLabel = '检索计划';
        // 检索计划只需结构化 JSON，不需要思维链：关闭思考，避免思维链吃光输出预算
        return runChat('plan', promptInput, null, {
          json: true, thinking: { type: 'disabled' }, maxTokens: 6000, temperature: 0.3, timeoutSecs: 180
        }, signal);
      })
      .then(function (res) {
        model = res.model || model;
        addUsage(usage, res);
        plan = normalizePlan(parseJsonSafe(res.content), promptInput);
        progress('plan', '检索计划已生成', 12,
          '共 ' + plan.queries.length + ' 条线索' + (plan.scope ? ' · ' + plan.scope : ''));
        assertAlive(signal);
        stageLabel = '联网检索';
        progress('search', '联网检索中…', 14, '并发 3 路检索，去重后按权威度排序');
        return runSearch(plan, signal, function (done, total, q) {
          progress('search', '联网检索中…（' + done + '/' + total + '）',
            14 + Math.round(40 * done / Math.max(1, total)),
            q ? '检索：' + q : '');
        });
      })
      /* ② 证据整理 + 可选抓页补全 */
      .then(function (search) {
        usage.searchCalls = search.calls;
        sources = buildSources(search.buckets);
        if (!sources.length) {
          toast('未检索到可用资料，将仅依据输入信息撰写（未知处会标待核）', 'warn');
        }
        if (search.failed) {
          progress('search', '检索完成（部分失败）', 54,
            '成功 ' + Math.max(0, search.calls - search.failed) + ' / ' + search.calls + ' 次检索');
        } else {
          progress('search', '检索完成', 54, '取得 ' + sources.length + ' 条证据');
        }
        assertAlive(signal);
        return fillMissingContent(sources, signal, usage, function (done, total, title) {
          progress('search', '补抓原文…（' + done + '/' + total + '）',
            54 + Math.round(6 * done / Math.max(1, total)),
            title ? '抓取：' + title : '');
        });
      })
      /* ③ 按模板撰写 */
      .then(function () {
        assertAlive(signal);
        stageLabel = '撰写';
        progress('draft', '正在按模板撰写叙录…', 62,
          '依据 ' + sources.length + ' 条证据撰写，含思维链约需 1–3 分钟');
        // 撰写阶段保留思考模式（质量优先），具体强度由页面「思考强度」控制；
        // 思考模式默认 64K 输出预算，显式给 64K，避免正文 JSON 被思维链挤掉。
        var effort = readEffort();
        var draftOpts = {
          json: true, maxTokens: 64000, temperature: 0.2, timeoutSecs: 900
        };
        if (effort === 'off') draftOpts.thinking = { type: 'disabled' };
        else {
          draftOpts.thinking = { type: 'enabled' };
          draftOpts.reasoningEffort = effort;
        }
        return runChat('draft', promptInput, sources, draftOpts, signal);
      })
      .then(function (res) {
        model = res.model || model;
        addUsage(usage, res);
        var raw = parseJsonSafe(res.content);
        if (!raw) throw new Error('撰写结果解析失败：模型未返回合法 JSON，请重试');
        normalized = normalizeDraftSafe(raw);
        if (!normalized.record && !normalized.sections.authorLife &&
            !normalized.sections.origin && !normalized.sections.value) {
          throw new Error('撰写结果为空：模型没有返回叙录正文，请重试');
        }
        /* 按「可通改异体字表」把不规范繁体字直接改为正规繁体字 */
        variantCount += applyVariantsToNormalized(normalized).count;
        assertAlive(signal);
        stageLabel = '自查';
        progress('check', '正在逐项自查…', 86, '核对卷数、年号、人名、藏印与证据是否一致');
        // 自查只需输出问题清单 JSON，关闭思考，保证 8K 预算足够
        return runChat('check', normalized, sources, {
          json: true, thinking: { type: 'disabled' }, maxTokens: 8000, temperature: 0, timeoutSecs: 300
        }, signal);
      })
      /* ④ 自查结果：发现明显错误则先自动修正 */
      .then(function (res) {
        model = res.model || model;
        addUsage(usage, res);
        var ck = parseJsonSafe(res.content) || {};
        issues = normalizeIssues(ck.issues);
        unresolved = (Array.isArray(ck.unresolved) ? ck.unresolved : []).map(str).filter(Boolean);
        assertAlive(signal);
        if (!issues.length) return null;

        stageLabel = '修正';
        progress('fix', '正在修正明显错误…', 92, '共 ' + issues.length + ' 条问题，逐项对照证据修正');
        var P = prompts();
        var A = api();
        if (!P || typeof P.buildFixMessages !== 'function' || !A || typeof A.chat !== 'function') {
          toast('修正模块不可用，保留原稿，请人工核对待核项', 'warn');
          return null;
        }
        var fixOpts = {
          json: true, thinking: { type: 'disabled' }, maxTokens: 32000,
          temperature: 0.2, timeoutSecs: 600, signal: signal
        };
        return Promise.resolve(A.chat(P.buildFixMessages(normalized, issues, sources), fixOpts))
          .then(function (fr) {
            addUsage(usage, fr);
            var rawFix = parseJsonSafe(fr.content);
            if (!rawFix) { toast('自动修正未返回结果，保留原稿，请人工核对待核项', 'warn'); return null; }
            var fx = normalizeDraftSafe(rawFix);
            if (!fx.record && !fx.sections.authorLife && !fx.sections.origin && !fx.sections.value) {
              toast('自动修正结果为空，保留原稿，请人工核对待核项', 'warn');
              return null;
            }
            normalized = fx;
            fixCount = Array.isArray(rawFix.fixed) ? rawFix.fixed.length : issues.length;
            variantCount += applyVariantsToNormalized(normalized).count;
            issues = [];   // 修正后只保留待核项给用户看
            return true;
          }, function (e) {
            if (isAbort(e)) throw e;
            toast('自动修正未完成：' + errMsg(e) + '（保留原稿，请人工核对待核项）', 'warn');
            return null;
          });
      })
      /* ⑤ 合并草稿 */
      .then(function () {
        assertAlive(signal);
        var cost = estimateCost(usage);
        var finishedAt = new Date();
        var draft = buildDraftObject(input, plan, sources, normalized, issues, unresolved, {
          model: model,
          usage: usage,
          costCny: cost.cny,
          costNote: cost.note,
          startedAt: startedAt,
          finishedAt: finishedAt,
          durationMs: Date.now() - t0
        });
        draft.meta.variantFixes = variantCount;
        draft.meta.fixedCount = fixCount;
        state.draft = draft;
        fillInputFromDraft(draft);
        renderDraft(draft);
        saveDraftNow(true);
        addHistoryEntry(draft);   // 历史叙录（失败不影响主流程）
        progress('done', '撰写完成', 100,
          '已生成叙录并保存草稿' + (fixCount ? ' · 自动修正 ' + fixCount + ' 处' : ''));
        setStatus('撰写完成 · ' + fmtTime(finishedAt) + ' · 正文可直接编辑' +
          (fixCount ? ' · 已自动修正 ' + fixCount + ' 处' : ''), 'ok');
        toast(fixCount ? ('叙录已生成，自动修正 ' + fixCount + ' 处，可编辑后导出') : '叙录已生成，可编辑后导出', 'ok');
        setTimeout(function () {
          if (!state.running) hideProgress();
        }, 1600);
      })
      .catch(function (e) {
        handlePipelineError(e, stageLabel);
      })
      .then(function () {
        state.running = false;
        state.aborter = null;
        setBusy(false);
        updateActionButtons();
      });
  }

  function handlePipelineError(e, stage) {
    hideProgress();
    if (isAbort(e)) {
      setStatus('已取消本次撰写', 'warn');
      toast('已取消', 'warn');
      return;
    }
    var msg = errMsg(e);
    var hint = '';
    if (e && (e.code === 'reasoning_only' || e.code === 'length')) {
      hint = '（已自动按「关闭思考 + 提高输出预算」重试一次；如仍失败，请稍后重试或换用其它模型）';
    }
    setStatus('撰写失败（' + (stage || '处理') + '）：' + msg + hint, 'err');
    toast(msg + (hint ? '；已自动重试一次，仍失败请重试' : ''), 'error');
  }

  /* ---------- 9.1 模块调用封装 ---------- */

  function buildMessages(kind, a, b) {
    var P = prompts();
    if (!P) throw new Error('提示词模块（xulu-prompts.js）未加载，请刷新页面后重试');
    var fn = null;
    if (kind === 'plan') fn = P.buildPlanMessages;
    else if (kind === 'draft') fn = P.buildDraftMessages;
    else fn = P.buildCheckMessages;
    if (typeof fn !== 'function') {
      throw new Error('提示词模块缺少「' + kind + '」构建函数，请检查 xulu-prompts.js');
    }
    var messages = (kind === 'plan') ? fn(a) : fn(a, b);
    if (!Array.isArray(messages) || !messages.length) throw new Error('提示词构建失败：未生成消息');
    return messages;
  }

  function runChat(kind, a, b, opts, signal) {
    var A = api();
    if (!A || typeof A.chat !== 'function') {
      return Promise.reject(new Error('API 模块（xulu-api.js）未加载，请刷新页面后重试'));
    }
    var messages = buildMessages(kind, a, b);
    var o = {};
    if (opts) Object.keys(opts).forEach(function (k) { o[k] = opts[k]; });
    if (signal) o.signal = signal;

    function call(useOpts) {
      return Promise.resolve(A.chat(messages, useOpts)).then(function (r) {
        if (!r) throw new Error('DeepSeek 未返回内容');
        if (r.ok === false) throw new Error(str(r.error) || 'DeepSeek 调用失败');
        return r;
      });
    }

    return call(o).catch(function (err) {
      // 思考模式把 max_tokens 预算吃光（content 空、只有 reasoning_content）或输出被截断时，
      // 自动重试一次：关闭思考 + 提高预算，避免用户直接看到失败。
      var code = err && err.code;
      if ((code === 'reasoning_only' || code === 'length') && !o.__retried) {
        var retry = {};
        Object.keys(o).forEach(function (k) { retry[k] = o[k]; });
        retry.thinking = { type: 'disabled' };
        delete retry.reasoningEffort;
        var base = num(o.maxTokens) || 12000;
        retry.maxTokens = Math.max(12000, Math.min(128000, base * 2));
        retry.__retried = true;
        retry.__stage = kind;
        return call(retry);
      }
      throw err;
    });
  }

  function addUsage(usage, res) {
    var u = (res && res.usage) || {};
    usage.prompt += num(u.prompt);
    usage.completion += num(u.completion);
    usage.total += num(u.total) || (num(u.prompt) + num(u.completion));
  }

  function estimateCost(usage) {
    var A = api();
    if (A && typeof A.estimateCost === 'function') {
      try {
        var c = A.estimateCost({
          promptTokens: usage.prompt,
          completionTokens: usage.completion,
          searchCalls: usage.searchCalls,
          fetchCalls: usage.fetchCalls
        });
        if (c && typeof c.cny === 'number') {
          return { cny: c.cny, note: str(c.note) || '估算' };
        }
      } catch (e) { /* 落到兜底 */ }
    }
    /* 兜底：检索/抓取 $0.75/1000 次；对话粗估 2 元/百万输入、8 元/百万输出 */
    var cny = usage.searchCalls / 1000 * 0.75 * 7.2 +
      usage.fetchCalls / 1000 * 0.75 * 7.2 +
      usage.prompt / 1e6 * 2 + usage.completion / 1e6 * 8;
    return { cny: Math.round(cny * 10000) / 10000, note: '估算，仅供参考' };
  }

  /* ---------- 9.2 JSON 解析 / 规整 ---------- */

  function parseJsonSafe(text) {
    var P = prompts();
    if (P && typeof P.parseJson === 'function') {
      try {
        var v = P.parseJson(text);
        if (v && typeof v === 'object') return v;
      } catch (e) { /* 落到本地兜底 */ }
    }
    /* 兜底：去 BOM、去 Markdown 代码围栏、取首尾大括号 */
    var s = str(text).replace(/^\uFEFF/, '');
    if (!s) return null;
    var fence = /^```[a-zA-Z0-9_-]*\s*([\s\S]*?)\s*```$/.exec(s);
    if (fence) s = fence[1].trim();
    var a = s.indexOf('{');
    var b = s.lastIndexOf('}');
    if (a < 0 || b <= a) return null;
    try {
      var obj = JSON.parse(s.slice(a, b + 1));
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
      return obj;
    } catch (e) { return null; }
  }

  function normalizePlan(raw, input) {
    raw = (raw && typeof raw === 'object') ? raw : {};
    var list = Array.isArray(raw.queries) ? raw.queries : [];
    var seen = Object.create(null);
    var queries = [];
    list.forEach(function (item) {
      var q = '';
      var purpose = '';
      if (typeof item === 'string') {
        q = item;
      } else if (item && typeof item === 'object') {
        q = str(item.q || item.query || item.text);
        purpose = str(item.purpose || item.why);
      }
      q = q.replace(/\s+/g, ' ').trim();
      if (q.length > 80) q = q.slice(0, 80);
      if (!q || seen[q]) return;
      seen[q] = true;
      queries.push({ q: q, purpose: purpose });
    });
    if (queries.length > MAX_QUERIES) queries = queries.slice(0, MAX_QUERIES);
    if (!queries.length) {
      /* 兜底计划：模型没给可用 JSON 时仍能继续检索（不阻断流程） */
      var base = input.title + (input.author ? ' ' + input.author : '');
      queries = [
        { q: clip(base + ' 版本 刊刻', 80), purpose: '版本线索' },
        { q: clip(input.title + ' 提要 四庫全書總目', 80), purpose: '内容提要' },
        { q: clip(input.title + ' 著錄 藏印 遞藏', 80), purpose: '遞藏與著錄' }
      ];
      if (input.edition) {
        queries.push({ q: clip(input.title + ' ' + input.edition, 80), purpose: '館藏線索' });
      }
    }
    return { queries: queries, scope: str(raw.scope) };
  }

  function normalizeDraftSafe(raw) {
    var base = null;
    var P = prompts();
    if (P && typeof P.normalizeDraft === 'function') {
      try { base = P.normalizeDraft(raw); } catch (e) { base = null; }
    }
    return localNormalizeDraft(base || raw);
  }

  /* 本地规整（在 XuluPrompts.normalizeDraft 之上再兜一层，保证字段齐全） */
  function localNormalizeDraft(raw) {
    raw = (raw && typeof raw === 'object') ? raw : {};
    var sec = (raw.sections && typeof raw.sections === 'object') ? raw.sections : {};
    var sections = {};
    SECTION_DEFS.forEach(function (def) { sections[def.key] = str(sec[def.key]); });
    var citations = [];
    (Array.isArray(raw.citations) ? raw.citations : []).forEach(function (c, i) {
      if (typeof c === 'string') {
        if (str(c)) citations.push({ n: i + 1, title: '', url: str(c) });
        return;
      }
      c = c || {};
      var title = str(c.title);
      var url = str(c.url);
      if (!title && !url) return;
      citations.push({ n: num(c.n) || (i + 1), title: title, url: url });
    });
    var uncertainties = [];
    (Array.isArray(raw.uncertainties) ? raw.uncertainties : []).forEach(function (u) {
      if (typeof u === 'string') {
        if (str(u)) uncertainties.push({ field: '', note: str(u) });
        return;
      }
      u = u || {};
      var field = str(u.field);
      var note = str(u.note || u.message || u.text);
      if (!field && !note) return;
      uncertainties.push({ field: field, note: note });
    });
    return {
      title: str(raw.title),
      record: str(raw.record),
      sections: sections,
      citations: citations,
      uncertainties: uncertainties,
      note: str(raw.note)
    };
  }

  function normalizeIssues(list) {
    if (!Array.isArray(list)) return [];
    var out = [];
    list.forEach(function (it) {
      if (typeof it === 'string') {
        var only = str(it);
        if (only) out.push({ field: '', severity: 'warn', message: only, evidence: '' });
        return;
      }
      it = it || {};
      var message = str(it.message);
      if (!message) return;
      var sev = str(it.severity).toLowerCase();
      out.push({
        field: str(it.field),
        severity: (sev === 'error' || sev === 'warn') ? sev : 'warn',
        message: message,
        evidence: str(it.evidence)
      });
    });
    return out;
  }

  /* ---------- 9.3 检索（并发 ≤3；单条失败不阻断） ---------- */

  function runSearch(plan, signal, onProgress) {
    var queries = (plan && Array.isArray(plan.queries)) ? plan.queries.slice(0, MAX_SEARCH_CALLS) : [];
    return new Promise(function (resolve, reject) {
      var buckets = [];
      var next = 0, active = 0, done = 0, calls = 0, failed = 0, settled = false;

      function cleanup() {
        if (signal && typeof signal.removeEventListener === 'function') {
          signal.removeEventListener('abort', onAbort);
        }
      }
      function finish(err) {
        if (settled) return;
        settled = true;
        cleanup();
        if (err) reject(err);
        else resolve({ buckets: buckets, calls: calls, failed: failed });
      }
      function onAbort() { finish(abortError()); }

      if (!queries.length) { finish(); return; }
      if (signal) {
        if (signal.aborted) { finish(abortError()); return; }
        if (typeof signal.addEventListener === 'function') signal.addEventListener('abort', onAbort);
      }

      function launch() {
        while (!settled && active < SEARCH_CONCURRENCY && next < queries.length) {
          (function (item) {
            active++;
            calls++;
            Promise.resolve(api().search(item.q, {
              count: 6, needContent: true, signal: signal, timeoutSecs: 90
            })).then(function (r) {
              if (settled) return;
              var list = (r && Array.isArray(r.results)) ? r.results : (Array.isArray(r) ? r : []);
              if (list.length) buckets.push({ query: item, results: list });
            }, function (e) {
              if (settled) return;
              if (isAbort(e)) { finish(abortError()); return; }
              failed++;
            }).then(function () {
              if (settled) return;
              active--;
              done++;
              if (onProgress) onProgress(done, queries.length, item.q);
              if (next >= queries.length && active === 0) finish();
              else launch();
            });
          })(queries[next++]);
        }
        if (!settled && next >= queries.length && active === 0) finish();
      }
      launch();
    });
  }

  function normalizeUrl(u) {
    var s = str(u);
    if (!s) return '';
    if (/^\/\//.test(s)) s = 'https:' + s;
    if (!/^https?:\/\//i.test(s)) return '';
    return s;
  }

  /* 证据去重 / 打分 / 排序 / 截断（§6 第 3 步：score = authority*2 + rerankScore） */
  function buildSources(buckets) {
    var map = Object.create(null);
    var order = [];
    (buckets || []).forEach(function (bucket) {
      (bucket.results || []).forEach(function (r) {
        if (!r || typeof r !== 'object') return;
        var url = normalizeUrl(r.url);
        var title = str(r.title);
        if (!url && !title) return;
        var key = url || ('t:' + title);
        var score = num(r.authority) * 2 + num(r.rerankScore);
        var item = {
          title: title,
          url: url,
          siteName: str(r.siteName),
          date: str(r.date),
          authority: num(r.authority),
          rerankScore: num(r.rerankScore),
          summary: clip(str(r.summary), 600),
          content: clip(str(r.content), CONTENT_LIMIT),
          score: score,
          fromQuery: bucket.query ? bucket.query.q : ''
        };
        if (!map[key]) {
          map[key] = item;
          order.push(key);
        } else if (item.score > map[key].score) {
          /* 同一 URL 取分高者；新条目缺正文/摘要时沿用旧的 */
          if (!item.content && map[key].content) item.content = map[key].content;
          if (!item.summary && map[key].summary) item.summary = map[key].summary;
          map[key] = item;
        }
      });
    });
    var list = order.map(function (k) { return map[k]; });
    list.sort(function (a, b) { return b.score - a.score; });
    return list.slice(0, MAX_SOURCES).map(function (s, i) {
      s.n = i + 1;
      return s;
    });
  }

  /* search 结果 content 为空时，对权威度靠前的 ≤3 条用 fetchPage 补正文（§6 第 3 步） */
  function fillMissingContent(sources, signal, usage, onProgress) {
    var A = api();
    if (!A || typeof A.fetchPage !== 'function') return Promise.resolve();
    var targets = sources.filter(function (s) { return !s.content && s.url; }).slice(0, MAX_FETCH_FILL);
    if (!targets.length) return Promise.resolve();
    var done = 0;
    return targets.reduce(function (chain, src) {
      return chain.then(function () {
        assertAlive(signal);
        if (usage.fetchCalls >= MAX_FETCH_CALLS) return null;
        usage.fetchCalls++;
        return Promise.resolve(A.fetchPage(src.url, { signal: signal, timeoutSecs: 90 }))
          .then(function (r) {
            if (r && r.content) {
              src.content = clip(str(r.content), CONTENT_LIMIT);
              if (!src.title && r.title) src.title = str(r.title);
            }
          }, function (e) {
            if (isAbort(e)) throw abortError();
            /* 单条抓页失败不阻断：保留摘要即可 */
          })
          .then(function () {
            done++;
            if (onProgress) onProgress(done, targets.length, src.title || src.url);
          });
      });
    }, Promise.resolve());
  }

  /* ---------- 9.4 组装草稿（契约 §6 数据结构） ---------- */

  function buildDraftObject(input, plan, sources, normalized, issues, unresolved, meta) {
    var uncertainties = normalized.uncertainties.slice();
    (unresolved || []).forEach(function (u) {
      uncertainties.push({ field: '自查未决', note: str(u) });
    });
    var total = num(meta.usage.total) || (num(meta.usage.prompt) + num(meta.usage.completion));
    return {
      input: {
        title: input.title,
        author: input.author,
        edition: input.edition,
        notes: input.notes
      },
      meta: {
        model: str(meta.model),
        provider: (state.config && state.config.provider) || 'deepseek',
        startedAt: meta.startedAt.toISOString(),
        finishedAt: meta.finishedAt.toISOString(),
        durationMs: num(meta.durationMs),
        usage: {
          prompt: num(meta.usage.prompt),
          completion: num(meta.usage.completion),
          total: total,
          searchCalls: num(meta.usage.searchCalls),
          fetchCalls: num(meta.usage.fetchCalls)
        },
        costCny: num(meta.costCny),
        costNote: str(meta.costNote) || '估算'
      },
      plan: {
        queries: (plan.queries || []).map(function (q) { return { q: q.q, purpose: q.purpose || '' }; }),
        scope: str(plan.scope)
      },
      sources: (sources || []).map(function (s) {
        return {
          n: s.n, title: s.title, url: s.url, siteName: s.siteName, date: s.date,
          authority: s.authority, rerankScore: s.rerankScore,
          summary: s.summary, content: s.content
        };
      }),
      title: normalized.title || ('《' + input.title + '》叙録'),
      record: normalized.record,
      sections: normalized.sections,
      citations: normalized.citations,
      uncertainties: uncertainties,
      issues: issues || [],
      note: normalized.note,
      status: 'done',
      savedAt: meta.finishedAt.toISOString()
    };
  }

  /* ============================================================
   * 十、渲染
   * ============================================================ */

  function showEmpty() {
    if (ui.empty) ui.empty.hidden = false;
    if (ui.result) ui.result.hidden = true;
    updateActionButtons();
  }
  function showResult() {
    if (ui.empty) ui.empty.hidden = true;
    if (ui.result) ui.result.hidden = false;
  }

  function renderDraft(d) {
    if (!d) { showEmpty(); return; }
    showResult();
    setText(ui.docTitle, d.title || ('《' + ((d.input && d.input.title) || '') + '》叙録'));
    setText(ui.modelLabel, buildModelLabel(d));

    if (ui.record) ui.record.value = d.record || '';
    SECTION_DEFS.forEach(function (def) {
      var el = ui[def.ui];
      if (el) el.value = (d.sections && d.sections[def.key]) || '';
    });

    renderNote(d.note);
    renderCitations(d.citations || []);
    renderPlan(d.plan);
    renderSources(d.sources || []);
    renderIssues(d.issues || [], d.uncertainties || []);
    renderUsage(d);
    updateWordCount();
    switchTab('result', false);
    requestAnimationFrame(autosizeAll);
  }

  function buildModelLabel(d) {
    var meta = (d && d.meta) || {};
    var parts = [];
    if (meta.model) parts.push(meta.model);
    if (meta.durationMs) parts.push(fmtDuration(meta.durationMs));
    if (meta.finishedAt) parts.push('完成于 ' + fmtTime(meta.finishedAt));
    return parts.join(' · ') || '—';
  }

  function renderNote(note) {
    if (!ui.note) return;
    var text = str(note);
    if (!text) {
      ui.note.hidden = true;
      ui.note.textContent = '';
      return;
    }
    ui.note.hidden = false;
    ui.note.textContent = '';
    var b = document.createElement('b');
    b.textContent = '按語：';
    ui.note.appendChild(b);
    ui.note.appendChild(document.createTextNode(text));
  }

  function linkEl(text, url, cls) {
    var a = document.createElement('a');
    a.className = cls || '';
    a.textContent = text;
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.setAttribute('data-url', url);
    return a;
  }

  function blankItem(text) {
    var li = document.createElement('li');
    li.className = 'xl-blank';
    li.textContent = text;
    return li;
  }

  function renderCitations(list) {
    if (!ui.citations) return;
    ui.citations.textContent = '';
    if (!list || !list.length) {
      ui.citations.appendChild(blankItem('暂无引用来源（模型未返回 citations）'));
      return;
    }
    list.forEach(function (c) {
      var li = document.createElement('li');
      var n = document.createElement('span');
      n.className = 'xl-cite-n';
      n.textContent = '[' + (num(c.n) || '') + ']';
      li.appendChild(n);
      var body = document.createElement('span');
      body.className = 'xl-cite-body';
      if (c.title) {
        if (c.url) body.appendChild(linkEl(c.title, normalizeUrl(c.url), 'xl-cite-title'));
        else {
          var t = document.createElement('span');
          t.className = 'xl-cite-title';
          t.textContent = c.title;
          body.appendChild(t);
        }
      }
      if (c.url) {
        var u = document.createElement('span');
        u.className = 'xl-cite-url';
        u.textContent = c.url;
        u.title = c.url;
        body.appendChild(u);
      }
      li.appendChild(body);
      ui.citations.appendChild(li);
    });
  }

  function renderPlan(plan) {
    if (!ui.plan) return;
    ui.plan.textContent = '';
    var queries = (plan && Array.isArray(plan.queries)) ? plan.queries : [];
    if (!queries.length) {
      var blank = document.createElement('p');
      blank.className = 'xl-blank';
      blank.textContent = '本次未生成检索计划（模型未返回可用 JSON）';
      ui.plan.appendChild(blank);
      return;
    }
    var chips = document.createElement('div');
    chips.className = 'xl-plan-chips';
    queries.forEach(function (q) {
      var chip = document.createElement('span');
      chip.className = 'xl-plan-chip';
      chip.textContent = q.q;
      if (q.purpose) chip.title = q.purpose;
      chips.appendChild(chip);
    });
    ui.plan.appendChild(chips);
    if (plan.scope) {
      var scope = document.createElement('p');
      scope.className = 'xl-plan-scope';
      scope.textContent = '检索范围：' + plan.scope;
      ui.plan.appendChild(scope);
    }
  }

  /* 权威度 0–4（-1 未知），画成小进度条 */
  function authorityMeter(authority) {
    var a = num(authority);
    if (a < 0) return null;
    var wrap = document.createElement('span');
    wrap.className = 'xl-auth';
    wrap.title = '权威度 ' + a + ' / 4（DeepSeek 官方评估）';
    var track = document.createElement('span');
    track.className = 'xl-auth-track';
    var fill = document.createElement('i');
    fill.className = 'xl-auth-fill';
    fill.style.width = Math.max(0, Math.min(100, Math.round(a / 4 * 100))) + '%';
    track.appendChild(fill);
    var label = document.createElement('span');
    label.textContent = '权威度 ' + a;
    wrap.appendChild(track);
    wrap.appendChild(label);
    return wrap;
  }

  function sourceItem(s, index) {
    var li = document.createElement('li');
    li.className = 'xl-src';

    var head = document.createElement('div');
    head.className = 'xl-src-head';
    var n = document.createElement('span');
    n.className = 'xl-src-n';
    n.textContent = String(num(s.n) || (index + 1));
    head.appendChild(n);

    var url = normalizeUrl(s.url);
    var titleEl;
    if (url) titleEl = linkEl(s.title || url, url, 'xl-src-title');
    else {
      titleEl = document.createElement('span');
      titleEl.className = 'xl-src-title';
      titleEl.textContent = s.title || '（无标题）';
    }
    head.appendChild(titleEl);
    if (s.siteName) {
      var site = document.createElement('span');
      site.className = 'xl-src-site';
      site.textContent = s.siteName;
      site.title = s.siteName;
      head.appendChild(site);
    }
    li.appendChild(head);

    var meta = document.createElement('div');
    meta.className = 'xl-src-meta';
    if (s.date) {
      var date = document.createElement('span');
      date.textContent = s.date;
      meta.appendChild(date);
    }
    var meter = authorityMeter(s.authority);
    if (meter) meta.appendChild(meter);
    if (num(s.rerankScore)) {
      var rel = document.createElement('span');
      rel.textContent = '相关度 ' + num(s.rerankScore);
      meta.appendChild(rel);
    }
    if (meta.children.length) li.appendChild(meta);

    if (s.summary) {
      var sum = document.createElement('p');
      sum.className = 'xl-src-sum';
      sum.textContent = s.summary;
      li.appendChild(sum);
    }
    return li;
  }

  function renderSources(list) {
    var count = list ? list.length : 0;
    setText(ui.sourceCount, String(count));
    if (!ui.sources) return;
    ui.sources.textContent = '';
    if (!count) {
      ui.sources.appendChild(blankItem('暂无证据：检索未返回可用资料'));
      return;
    }
    list.forEach(function (s, i) { ui.sources.appendChild(sourceItem(s, i)); });
  }

  function fieldLabel(field) {
    var f = str(field);
    if (!f) return '';
    if (f === 'record') return '客觀著録項';
    if (f === 'title') return '标题';
    if (f === 'citations') return '引用來源';
    if (f === 'uncertainties') return '待核項';
    var m = /sections\.([A-Za-z]+)/.exec(f);
    if (m) {
      for (var i = 0; i < SECTION_DEFS.length; i++) {
        if (SECTION_DEFS[i].key === m[1]) return SECTION_DEFS[i].label;
      }
    }
    return f;
  }

  function issueItem(it) {
    var li = document.createElement('li');
    li.className = 'xl-issue ' + (it.severity === 'error' ? 'is-error' : 'is-warn');

    var sev = document.createElement('span');
    sev.className = 'xl-issue-sev';
    sev.textContent = it.severity === 'error' ? '错误' : '提醒';
    li.appendChild(sev);

    var body = document.createElement('div');
    body.className = 'xl-issue-body';
    var label = fieldLabel(it.field);
    if (label) {
      var f = document.createElement('span');
      f.className = 'xl-issue-field';
      f.textContent = label + '：';
      body.appendChild(f);
    }
    var msg = document.createElement('span');
    msg.className = 'xl-issue-msg';
    msg.textContent = it.message;
    body.appendChild(msg);
    if (it.evidence) {
      var ev = document.createElement('p');
      ev.className = 'xl-issue-evidence';
      ev.textContent = it.evidence;
      body.appendChild(ev);
    }
    li.appendChild(body);
    return li;
  }

  function uncertaintyItem(u) {
    var li = document.createElement('li');
    li.className = 'xl-uncert';
    if (u.field) {
      var f = document.createElement('span');
      f.className = 'xl-uncert-field';
      f.textContent = fieldLabel(u.field) || u.field;
      f.title = u.field;
      li.appendChild(f);
    }
    var note = document.createElement('span');
    note.className = 'xl-uncert-note';
    note.textContent = u.note || '';
    li.appendChild(note);
    return li;
  }

  /* 修正后只向用户展示「待核项」；自查问题清单不再渲染（保留数据仅作诊断） */
  function renderIssues(issues, uncertainties) {
    void issues;
    uncertainties = uncertainties || [];
    setText(ui.issueCount, String(uncertainties.length));
    if (ui.uncertainties) {
      ui.uncertainties.textContent = '';
      if (!uncertainties.length) ui.uncertainties.appendChild(blankItem('暂无待核项'));
      else uncertainties.forEach(function (u) { ui.uncertainties.appendChild(uncertaintyItem(u)); });
    }
  }

  function usageCell(label, value) {
    var cell = document.createElement('div');
    cell.className = 'xl-usage-cell';
    var span = document.createElement('span');
    span.textContent = label;
    var b = document.createElement('b');
    b.textContent = value == null ? '—' : String(value);
    b.title = b.textContent;
    cell.appendChild(span);
    cell.appendChild(b);
    return cell;
  }

  function renderUsage(d) {
    if (!ui.usage) return;
    ui.usage.textContent = '';
    var meta = (d && d.meta) || null;
    if (!meta) {
      var p = document.createElement('p');
      p.className = 'xl-blank';
      p.textContent = '—';
      ui.usage.appendChild(p);
      return;
    }
    var usage = meta.usage || {};
    var grid = document.createElement('div');
    grid.className = 'xl-usage-grid';
    grid.appendChild(usageCell('模型', meta.model || '—'));
    grid.appendChild(usageCell('检索', num(usage.searchCalls) + ' 次'));
    grid.appendChild(usageCell('抓页', num(usage.fetchCalls) + ' 次'));
    grid.appendChild(usageCell('Token', fmtNum(num(usage.total))));
    grid.appendChild(usageCell('估算费用', '¥ ' + fmtMoney(meta.costCny)));
    grid.appendChild(usageCell('耗时', meta.durationMs ? fmtDuration(meta.durationMs) : '—'));
    ui.usage.appendChild(grid);

    var foot = document.createElement('p');
    foot.className = 'xl-usage-foot';
    foot.textContent = '输入 ' + fmtNum(num(usage.prompt)) + ' · 输出 ' + fmtNum(num(usage.completion));
    ui.usage.appendChild(foot);
  }

  /* ============================================================
   * 十一、正文编辑 + 自动存草稿
   * ============================================================ */

  /* 自动增高：先归零高度与 min-height 再量 scrollHeight，
     否则 textarea 的 rows 默认高度会把 scrollHeight 撑到最小行数，
     造成「一行内容一大片空白」的观感（实测踩坑）。 */
  function autosize(el) {
    if (!el || el.tagName !== 'TEXTAREA') return;
    var prevMin = el.style.minHeight;
    el.style.minHeight = '0px';
    el.style.height = '0px';
    var h = el.scrollHeight + 2;   // +2：box-sizing:border-box 下的上下边框
    el.style.height = h + 'px';
    if (prevMin) el.style.minHeight = prevMin;
    else el.style.removeProperty('min-height');
  }
  function autosizeAll() {
    autosize(ui.record);
    SECTION_DEFS.forEach(function (def) { autosize(ui[def.ui]); });
  }

  function updateWordCount() {
    if (!ui.wordCount) return;
    var text = (ui.record && ui.record.value) || '';
    SECTION_DEFS.forEach(function (def) {
      var el = ui[def.ui];
      if (el) text += el.value || '';
    });
    var count = text.replace(/\s+/g, '').length;
    setText(ui.wordCount, fmtNum(count) + ' 字');
  }

  function onDocInput(e) {
    if (!state.draft) return;
    var target = e && e.target;
    if (target === ui.record) state.draft.record = ui.record.value;
    SECTION_DEFS.forEach(function (def) {
      var el = ui[def.ui];
      if (el && target === el) state.draft.sections[def.key] = el.value;
    });
    autosize(target);
    updateWordCount();
    scheduleSave();
  }

  function scheduleSave() {
    if (state.saveTimer) clearTimeout(state.saveTimer);
    setStatus('正在保存草稿…');
    state.saveTimer = setTimeout(function () {
      state.saveTimer = null;
      saveDraftNow(true);
    }, SAVE_DEBOUNCE);
  }

  function saveDraftNow(silent) {
    if (!state.draft) return false;
    if (state.saveTimer) { clearTimeout(state.saveTimer); state.saveTimer = null; }
    state.draft.savedAt = new Date().toISOString();
    try {
      localStorage.setItem(STORE_DRAFT, JSON.stringify(state.draft));
    } catch (e) {
      toast('草稿保存失败：' + errMsg(e), 'error');
      return false;
    }
    setStatus('草稿已自动保存 · ' + fmtTime(state.draft.savedAt));
    if (!silent) toast('草稿已保存', 'ok');
    return true;
  }

  /* ---------- 草稿恢复 / 校验 ---------- */

  function isUsableDraft(d) {
    if (!d || typeof d !== 'object') return false;
    if (str(d.record)) return true;
    var sec = d.sections || {};
    for (var i = 0; i < SECTION_DEFS.length; i++) {
      if (str(sec[SECTION_DEFS[i].key])) return true;
    }
    return !!(Array.isArray(d.sources) && d.sources.length);
  }

  function sanitizeSource(s) {
    if (!s || typeof s !== 'object') return null;
    return {
      n: num(s.n),
      title: str(s.title),
      url: normalizeUrl(s.url),
      siteName: str(s.siteName),
      date: str(s.date),
      authority: num(s.authority),
      rerankScore: num(s.rerankScore),
      summary: str(s.summary),
      content: str(s.content)
    };
  }

  function sanitizeDraft(d) {
    d = (d && typeof d === 'object') ? d : {};
    var input = d.input || {};
    var meta = d.meta || {};
    var normalized = localNormalizeDraft(d);
    var planRaw = (d.plan && typeof d.plan === 'object') ? d.plan : {};
    var queries = (Array.isArray(planRaw.queries) ? planRaw.queries : []).map(function (q) {
      return { q: str(q && q.q), purpose: str(q && q.purpose) };
    }).filter(function (q) { return q.q; });
    var sources = (Array.isArray(d.sources) ? d.sources : [])
      .map(sanitizeSource).filter(Boolean);
    var total = num(meta.usage && meta.usage.total) ||
      (num(meta.usage && meta.usage.prompt) + num(meta.usage && meta.usage.completion));
    return {
      input: {
        title: str(input.title),
        author: str(input.author),
        edition: str(input.edition),
        notes: str(input.notes)
      },
      meta: {
        model: str(meta.model),
        provider: str(meta.provider) || 'deepseek',
        startedAt: str(meta.startedAt),
        finishedAt: str(meta.finishedAt),
        durationMs: num(meta.durationMs),
        usage: {
          prompt: num(meta.usage && meta.usage.prompt),
          completion: num(meta.usage && meta.usage.completion),
          total: total,
          searchCalls: num(meta.usage && meta.usage.searchCalls),
          fetchCalls: num(meta.usage && meta.usage.fetchCalls)
        },
        costCny: num(meta.costCny),
        costNote: str(meta.costNote) || '估算'
      },
      plan: { queries: queries, scope: str(planRaw.scope) },
      sources: sources,
      title: normalized.title || ('《' + str(input.title) + '》叙録'),
      record: normalized.record,
      sections: normalized.sections,
      citations: normalized.citations,
      uncertainties: normalized.uncertainties,
      issues: normalizeIssues(d.issues),
      note: normalized.note,
      status: d.status === 'done' ? 'done' : 'draft',
      savedAt: str(d.savedAt)
    };
  }

  function restoreDraft() {
    var raw = '';
    try { raw = localStorage.getItem(STORE_DRAFT) || ''; } catch (e) { raw = ''; }
    if (!raw) { showEmpty(); renderUsage(null); return; }
    var data = null;
    try { data = JSON.parse(raw); } catch (e) { data = null; }
    if (!isUsableDraft(data)) {
      showEmpty();
      renderUsage(null);
      return;
    }
    var d = sanitizeDraft(data);
    applyVariantsToNormalized(d);   // 旧草稿也按规范繁体字表过一遍
    state.draft = d;
    fillInputFromDraft(d);
    renderDraft(d);
    setStatus('已恢复上次草稿 · ' + (d.savedAt ? fmtTime(d.savedAt) : '') + '（编辑后自动保存）');
  }

  /* ============================================================
   * 十二、历史叙录（§2.3）
   * ------------------------------------------------------------
   * localStorage 'kanseki_xulu_history_v1'：数组、最新在前、最多 30 条。
   * 条目 { id, title, input, savedAt, wordCount, status, draft }；
   * draft 为压缩后的草稿（证据只留元信息、去掉自查问题，控制体积），
   * 载入后仍可继续编辑、导出 Word / Markdown、写入当前草稿。
   * 历史保存失败（配额等）不影响撰写主流程。
   * ============================================================ */

  function readHistory() {
    try {
      var raw = localStorage.getItem(STORE_HISTORY);
      if (!raw) return [];
      var arr = JSON.parse(raw);
      if (!Array.isArray(arr)) return [];
      return arr.filter(function (e) { return e && typeof e === 'object'; });
    } catch (e) { return []; }
  }

  function writeHistory(list) {
    try {
      localStorage.setItem(STORE_HISTORY, JSON.stringify(list));
      return true;
    } catch (e) { return false; }
  }

  function draftWordCount(d) {
    if (!d) return 0;
    var text = str(d.record);
    SECTION_DEFS.forEach(function (def) {
      text += str(d.sections && d.sections[def.key]);
    });
    return text.replace(/\s+/g, '').length;
  }

  /* 历史里的草稿做压缩：证据只留元信息（标题/链接/摘要等），去掉正文与自查问题 */
  function compactDraftForHistory(d) {
    var copy = {};
    Object.keys(d || {}).forEach(function (k) { copy[k] = d[k]; });
    copy.sources = (Array.isArray(d.sources) ? d.sources : []).map(function (s) {
      return {
        n: num(s.n), title: str(s.title), url: str(s.url),
        siteName: str(s.siteName), date: str(s.date),
        authority: num(s.authority), rerankScore: num(s.rerankScore),
        summary: str(s.summary), content: ''
      };
    });
    copy.issues = [];
    return copy;
  }

  /* 撰写流水线成功后调用；任何异常都不影响主流程 */
  function addHistoryEntry(draft) {
    try {
      if (!draft || typeof draft !== 'object') return null;
      var input = draft.input || {};
      var entry = {
        id: 'hx_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
        title: str(draft.title) || ('《' + str(input.title) + '》叙録'),
        input: {
          title: str(input.title), author: str(input.author),
          edition: str(input.edition), notes: str(input.notes)
        },
        savedAt: str(draft.savedAt) || new Date().toISOString(),
        wordCount: draftWordCount(draft),
        status: draft.status === 'done' ? 'done' : 'draft',
        draft: compactDraftForHistory(draft)
      };
      var list = readHistory();
      list.unshift(entry);
      list = list.slice(0, HISTORY_MAX);
      var saved = writeHistory(list);
      while (!saved && list.length > 1) {   // 配额不足：逐条丢弃旧记录再试
        list.pop();
        saved = writeHistory(list);
      }
      if (!saved) {
        if (!state.historyWarned) {
          state.historyWarned = true;
          toast('历史保存失败：本机存储空间不足', 'warn');
        }
        return null;
      }
      updateHistoryBadge();
      if (state.historyOpen) renderHistoryList();   // 浮层开着时同步刷新列表
      return entry;
    } catch (e) { return null; }
  }

  function historyStatusText(e) {
    return e.status === 'done' ? '已完成' : '草稿';
  }

  function historyItemEl(e) {
    var item = document.createElement('div');
    item.className = 'xl-hist-item';
    item.setAttribute('data-id', str(e.id));

    var main = document.createElement('div');
    main.className = 'xl-hist-main';

    var title = document.createElement('span');
    title.className = 'xl-hist-title';
    title.setAttribute('data-no-lang', '');
    title.textContent = str(e.title) || '（未命名叙录）';
    title.title = title.textContent;
    main.appendChild(title);

    var meta = document.createElement('div');
    meta.className = 'xl-hist-meta';
    var time = document.createElement('span');
    time.textContent = fmtTime(e.savedAt) || '—';
    meta.appendChild(time);
    var wc = document.createElement('span');
    wc.textContent = fmtNum(num(e.wordCount)) + ' 字';
    meta.appendChild(wc);
    var st = document.createElement('span');
    st.className = 'xl-hist-status' + (e.status === 'done' ? '' : ' is-draft');
    st.textContent = historyStatusText(e);
    meta.appendChild(st);
    main.appendChild(meta);
    item.appendChild(main);

    var acts = document.createElement('div');
    acts.className = 'xl-hist-acts';
    var openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'xl-btn xl-btn-soft';
    openBtn.setAttribute('data-act', 'open');
    openBtn.textContent = '打开';
    acts.appendChild(openBtn);
    var delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'xl-btn xl-btn-quiet';
    delBtn.setAttribute('data-act', 'del');
    delBtn.textContent = '删除';
    acts.appendChild(delBtn);
    item.appendChild(acts);
    return item;
  }

  function renderHistoryList() {
    if (!ui.historyList) return;
    var list = readHistory();
    ui.historyList.textContent = '';
    setText(ui.historyCount, list.length ? ('共 ' + list.length + ' 条') : '');
    if (ui.historyClear) {
      ui.historyClear.disabled = !list.length;
      resetHistoryClearArm();
    }
    if (!list.length) {
      var empty = document.createElement('div');
      empty.className = 'xl-hist-empty';
      empty.textContent = '暂无历史叙录';
      ui.historyList.appendChild(empty);
      return;
    }
    list.forEach(function (e) { ui.historyList.appendChild(historyItemEl(e)); });
  }

  function updateHistoryBadge() {
    var n = readHistory().length;
    if (ui.historyNum) {
      ui.historyNum.hidden = n === 0;
      ui.historyNum.textContent = String(n);
    }
    if (ui.historyBtn) {
      ui.historyBtn.title = n ? ('共 ' + n + ' 条历史叙录') : '暂无历史叙录';
      ui.historyBtn.setAttribute('aria-label', '历史叙录' + (n ? '（' + n + ' 条）' : ''));
    }
  }

  function openHistory() {
    if (!ui.historyPanel) return;
    renderHistoryList();
    if (ui.historyMask) ui.historyMask.hidden = false;
    ui.historyPanel.hidden = false;
    document.body.classList.add('xl-history-open');
    state.historyOpen = true;
    if (ui.historyClose) ui.historyClose.focus();
  }

  function closeHistory() {
    if (!ui.historyPanel || !state.historyOpen) return;
    ui.historyPanel.hidden = true;
    if (ui.historyMask) ui.historyMask.hidden = true;
    document.body.classList.remove('xl-history-open');
    state.historyOpen = false;
    resetHistoryClearArm();
    if (ui.historyBtn) ui.historyBtn.focus();
  }

  /* 载入历史草稿：设为当前 draft、回填表单、自动存当前草稿，之后可继续编辑/导出 */
  function loadHistoryEntry(id) {
    var entry = null;
    readHistory().some(function (e) {
      if (str(e.id) === str(id)) { entry = e; return true; }
      return false;
    });
    if (!entry || !entry.draft) { toast('该历史记录已损坏，无法打开', 'error'); return; }
    var d = sanitizeDraft(entry.draft);
    applyVariantsToNormalized(d);
    state.draft = d;
    fillInputFromDraft(d);
    renderDraft(d);
    saveDraftNow(true);
    updateActionButtons();
    closeHistory();
    setStatus('已载入历史叙录 · ' + (fmtTime(entry.savedAt) || '') + '（编辑后自动保存）', 'ok');
    toast('已载入历史叙录', 'ok');
  }

  function deleteHistoryEntry(id) {
    var list = readHistory().filter(function (e) { return str(e.id) !== str(id); });
    if (!writeHistory(list)) { toast('删除失败：本机存储写入异常', 'error'); return; }
    renderHistoryList();
    updateHistoryBadge();
    toast('已删除该条历史', 'ok');
  }

  function resetHistoryClearArm() {
    state.historyArmed = false;
    if (state.historyArmTimer) { clearTimeout(state.historyArmTimer); state.historyArmTimer = null; }
    if (ui.historyClear) {
      ui.historyClear.textContent = '清空历史';
      ui.historyClear.classList.remove('is-armed');
    }
  }

  /* 清空历史：内联二次确认（4 秒内再点一次生效），不使用 confirm */
  function onHistoryClearClick() {
    if (!readHistory().length) return;
    if (!state.historyArmed) {
      state.historyArmed = true;
      if (state.historyArmTimer) clearTimeout(state.historyArmTimer);
      state.historyArmTimer = setTimeout(resetHistoryClearArm, 4000);
      if (ui.historyClear) {
        ui.historyClear.textContent = '确认清空？';
        ui.historyClear.classList.add('is-armed');
      }
      return;
    }
    resetHistoryClearArm();
    try { localStorage.removeItem(STORE_HISTORY); } catch (e) { /* 忽略 */ }
    renderHistoryList();
    updateHistoryBadge();
    toast('历史已清空', 'ok');
  }

  function onHistoryListClick(e) {
    var btn = (e.target && e.target.closest) ? e.target.closest('[data-act]') : null;
    if (!btn || !ui.historyList || !ui.historyList.contains(btn)) return;
    var item = btn.closest('.xl-hist-item');
    if (!item) return;
    var id = item.getAttribute('data-id');
    var act = btn.getAttribute('data-act');
    if (act === 'open') loadHistoryEntry(id);
    else if (act === 'del') deleteHistoryEntry(id);
  }

  /* ============================================================
   * 十三、页签 / 链接 / 轻提示
   * ============================================================ */

  function switchTab(tab, focus) {
    if (['result', 'sources', 'issues'].indexOf(tab) < 0) tab = 'result';
    state.tab = tab;
    var panels = { result: ui.panelResult, sources: ui.panelSources, issues: ui.panelIssues };
    Object.keys(panels).forEach(function (key) {
      var panel = panels[key];
      if (!panel) return;
      var active = (key === tab);
      panel.hidden = !active;
      panel.classList.remove('is-in');
      if (active) {
        requestAnimationFrame(function () { panel.classList.add('is-in'); });
      }
    });
    if (ui.tabs) {
      Array.prototype.forEach.call(ui.tabs.querySelectorAll('[data-tab]'), function (btn) {
        var active = btn.getAttribute('data-tab') === tab;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-selected', String(active));
        btn.tabIndex = active ? 0 : -1;
        if (active && focus) btn.focus();
      });
    }
  }

  function onTabClick(e) {
    var btn = (e.target && e.target.closest) ? e.target.closest('[data-tab]') : null;
    if (!btn || !ui.tabs || !ui.tabs.contains(btn)) return;
    switchTab(btn.getAttribute('data-tab'), false);
  }

  function onTabKeydown(e) {
    var keys = ['ArrowLeft', 'ArrowRight', 'Home', 'End'];
    if (keys.indexOf(e.key) < 0) return;
    e.preventDefault();
    var tabs = Array.prototype.slice.call(ui.tabs.querySelectorAll('[data-tab]'));
    var idx = -1;
    for (var i = 0; i < tabs.length; i++) {
      if (tabs[i].getAttribute('data-tab') === state.tab) { idx = i; break; }
    }
    if (idx < 0) idx = 0;
    if (e.key === 'ArrowLeft') idx = (idx - 1 + tabs.length) % tabs.length;
    else if (e.key === 'ArrowRight') idx = (idx + 1) % tabs.length;
    else if (e.key === 'Home') idx = 0;
    else idx = tabs.length - 1;
    var tab = tabs[idx] && tabs[idx].getAttribute('data-tab');
    if (tab) switchTab(tab, true);
  }

  function onLinkClick(e) {
    var a = (e.target && e.target.closest) ? e.target.closest('a[data-url]') : null;
    if (!a) return;
    e.preventDefault();
    openUrl(a.getAttribute('data-url'));
  }

  function openUrl(url) {
    var u = normalizeUrl(url);
    if (!u) { toast('链接无效', 'warn'); return; }
    var K = ai();
    if (K && typeof K.openExternal === 'function') {
      try {
        var r = K.openExternal(u);
        if (r && typeof r.catch === 'function') {
          r.catch(function () {
            try { window.open(u, '_blank', 'noopener'); } catch (e2) { /* 忽略 */ }
          });
        }
        return;
      } catch (e) { /* 落到 window.open */ }
    }
    try { window.open(u, '_blank', 'noopener'); } catch (e) { toast('无法打开链接', 'error'); }
  }

  function toast(msg, type) {
    if (!ui.toast) return;
    var el = document.createElement('div');
    el.className = 'xl-toast' + (type ? ' is-' + type : '');
    el.setAttribute('role', type === 'error' ? 'alert' : 'status');
    el.textContent = msg == null ? '' : String(msg);
    ui.toast.appendChild(el);
    requestAnimationFrame(function () { el.classList.add('is-in'); });
    setTimeout(function () {
      el.classList.remove('is-in');
      setTimeout(function () {
        if (el.parentNode) el.parentNode.removeChild(el);
      }, 240);
    }, type === 'error' ? 4200 : 3000);
  }

  /* ============================================================
   * 十四、导出 / 复制
   * ============================================================ */

  /* 文件名基名：优先用 XuluDocx.suggestFilename（与 Word 一致），否则本地拼 */
  function baseName(d) {
    var D = docx();
    if (D && typeof D.suggestFilename === 'function') {
      try {
        var n = str(D.suggestFilename(d));
        if (n) return n.replace(/\.docx$/i, '');
      } catch (e) { /* 落本地拼名 */ }
    }
    var t = str(d && d.input && d.input.title);
    if (!t) t = str(d && d.title).replace(/[《》]/g, '').replace(/叙録$/, '');
    t = t.replace(/[\\/:*?"<>|\r\n\t]/g, '').replace(/\s+/g, '');
    return (t || '叙録') + '_叙録_' + ymd();
  }

  function browserDownload(name, content, mime) {
    try {
      var blob = new Blob([content], { type: mime || 'text/plain;charset=utf-8' });
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
      return true;
    } catch (e) { return false; }
  }

  function notifyExport(name, path, kind, size) {
    var K = ai();
    if (!K || typeof K.notifyExport !== 'function') return false;
    try {
      return !!K.notifyExport({
        name: name, path: path || '', kind: kind, size: size || 0, desktop: isTauri()
      });
    } catch (e) { return false; }
  }

  /* ---------- 13.1 导出 Word（§4.3 / §6 / §8） ---------- */
  function onExportDocx() {
    if (!state.draft) { toast('请先完成一次撰写', 'warn'); return; }
    var D = docx();
    if (!D || typeof D.download !== 'function') {
      toast('Word 模块（xulu-docx.js）未加载，请刷新页面后重试', 'error');
      return;
    }
    var d = exportDraft(state.draft);
    var name = '';
    try { name = str(D.suggestFilename(d)); } catch (e) { name = ''; }
    if (!name) name = baseName(d) + '.docx';

    /* 浏览器（无 Tauri）：直接用 XuluDocx.download 兜底 */
    if (!isTauri()) {
      try {
        D.download(d);
        toast('已开始下载 Word 文件', 'ok');
      } catch (e) {
        toast('导出 Word 失败：' + errMsg(e), 'error');
      }
      return;
    }

    /* 桌面：生成 base64 → invoke('save_export_bytes', { req: { name, data_b64 } }) → 路径 */
    if (typeof D.buildDocxBase64 !== 'function') {
      toast('Word 模块缺少 buildDocxBase64()，请检查 xulu-docx.js', 'error');
      return;
    }
    var b64 = '';
    try { b64 = D.buildDocxBase64(d); } catch (e) {
      toast('生成 Word 失败：' + errMsg(e), 'error');
      return;
    }
    if (!b64) { toast('生成 Word 失败：内容为空', 'error'); return; }

    var invoke = window.__TAURI_INTERNALS__.invoke;
    Promise.resolve(invoke('save_export_bytes', { req: { name: name, data_b64: b64 } }))
      .then(function (p) {
        notifyExport(name, p, 'Word', b64.length);
        toast(p ? ('已导出：' + p) : ('已导出 Word：' + name), 'ok');
      }, function (e) {
        /* 旧版外壳没有该命令时退回浏览器下载，避免用户无从导出 */
        try {
          D.download(d);
          toast('保存接口不可用（' + errMsg(e) + '），已改为浏览器下载', 'warn');
        } catch (e2) {
          toast('导出 Word 失败：' + errMsg(e), 'error');
        }
      });
  }

  /* ---------- 13.2 Markdown ---------- */
  function buildMarkdown(d) {
    if (!d) return '';
    d = exportDraft(d);
    var L = [];
    L.push('# ' + (d.title || '叙録'));
    L.push('');
    L.push('## 一、客觀著録項');
    L.push('');
    L.push(d.record || '');
    L.push('');
    L.push('## 二、内容考辨項');
    SECTION_DEFS.forEach(function (def) {
      var text = (d.sections && d.sections[def.key]) || '';
      if (!text) return;
      L.push('');
      L.push('**' + def.label + '：**' + text);
    });
    var cites = d.citations || [];
    if (cites.length) {
      L.push('');
      L.push('## 附：引用來源');
      L.push('');
      cites.forEach(function (c) {
        L.push('[' + (num(c.n) || '') + '] ' + (c.title || '') + (c.url ? '。' + c.url : ''));
      });
    }
    var unc = d.uncertainties || [];
    if (unc.length) {
      L.push('');
      L.push('## 附：待核項');
      L.push('');
      unc.forEach(function (u, i) {
        L.push((i + 1) + '. ' + (u.field ? (fieldLabel(u.field) || u.field) + '：' : '') + (u.note || ''));
      });
    }
    if (d.note) {
      L.push('');
      L.push('> 按語：' + d.note);
    }
    return L.join('\n');
  }

  function onExportMd() {
    if (!state.draft) { toast('请先完成一次撰写', 'warn'); return; }
    var md = buildMarkdown(state.draft);
    if (!md) { toast('暂无可导出的内容', 'warn'); return; }
    var name = baseName(state.draft) + '.md';

    var K = ai();
    if (K && typeof K.saveExport === 'function') {
      Promise.resolve(K.saveExport(name, md)).then(function (r) {
        if (!r || r.ok === false) {
          if (browserDownload(name, md)) toast('已改为浏览器下载', 'ok');
          else toast('导出失败：' + ((r && r.error) || '未知错误'), 'error');
          return;
        }
        notifyExport(name, r.path, 'Markdown', md.length);
        toast(r.path ? ('已导出：' + r.path) : ('已开始下载 Markdown：' + name), 'ok');
      }, function (e) {
        if (browserDownload(name, md)) toast('已改为浏览器下载', 'ok');
        else toast('导出失败：' + errMsg(e), 'error');
      });
      return;
    }
    if (browserDownload(name, md)) toast('已开始下载 Markdown：' + name, 'ok');
    else toast('当前环境不支持导出', 'error');
  }

  /* ---------- 13.3 复制全文 ---------- */

  function buildPlainText(d) {
    if (!d) return '';
    d = exportDraft(d);
    var L = [];
    L.push(d.title || '叙録');
    L.push('');
    L.push('一、客觀著録項');
    L.push(d.record || '');
    L.push('');
    L.push('二、内容考辨項');
    SECTION_DEFS.forEach(function (def) {
      var text = (d.sections && d.sections[def.key]) || '';
      if (!text) return;
      L.push('');
      L.push(def.label + '：' + text);
    });
    var cites = d.citations || [];
    if (cites.length) {
      L.push('');
      L.push('附：引用來源');
      cites.forEach(function (c) {
        L.push('[' + (num(c.n) || '') + '] ' + (c.title || '') + (c.url ? '。' + c.url : ''));
      });
    }
    var unc = d.uncertainties || [];
    if (unc.length) {
      L.push('');
      L.push('附：待核項');
      unc.forEach(function (u, i) {
        L.push((i + 1) + '. ' + (u.field ? (fieldLabel(u.field) || u.field) + '：' : '') + (u.note || ''));
      });
    }
    return L.join('\n');
  }

  function legacyCopy(text) {
    try {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', 'readonly');
      ta.style.position = 'fixed';
      ta.style.top = '0';
      ta.style.left = '-9999px';
      document.body.appendChild(ta);
      ta.select();
      var ok = false;
      try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
      document.body.removeChild(ta);
      return !!ok;
    } catch (e) { return false; }
  }

  function copyText(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      return navigator.clipboard.writeText(text).then(function () { return true; }, function () {
        return legacyCopy(text);
      });
    }
    return Promise.resolve(legacyCopy(text));
  }

  function onCopy() {
    if (!state.draft) { toast('请先完成一次撰写', 'warn'); return; }
    var text = buildPlainText(state.draft);
    if (!text) { toast('暂无可复制的内容', 'warn'); return; }
    copyText(text).then(function (ok) {
      if (ok) toast('已复制全文', 'ok');
      else toast('复制失败：请手动选择正文复制', 'error');
    });
  }

  /* ============================================================
   * 十五、启动（DOMContentLoaded 自启动；同时暴露 window.XuluApp 便于调试）
   * ============================================================ */

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  window.XuluApp = {
    init: init,
    refreshConfig: refreshConfig,
    refreshProfiles: syncProfileOptions,
    history: {
      list: readHistory,
      add: addHistoryEntry,
      open: openHistory,
      close: closeHistory,
      load: loadHistoryEntry
    },
    profiles: deepseekProfiles,
    profileId: effectiveProfileId,
    getDraft: function () { return state.draft; },
    getState: function () { return state; },
    constants: {
      STORE_DRAFT: STORE_DRAFT,
      SAVE_DEBOUNCE: SAVE_DEBOUNCE,
      MAX_QUERIES: MAX_QUERIES,
      MAX_SEARCH_CALLS: MAX_SEARCH_CALLS,
      MAX_FETCH_CALLS: MAX_FETCH_CALLS,
      MAX_SOURCES: MAX_SOURCES,
      SEARCH_CONCURRENCY: SEARCH_CONCURRENCY,
      STORE_HISTORY: STORE_HISTORY,
      HISTORY_MAX: HISTORY_MAX
    }
  };
})();
