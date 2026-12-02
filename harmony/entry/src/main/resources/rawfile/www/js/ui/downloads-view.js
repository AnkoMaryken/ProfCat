// ================================================
// js/ui/downloads-view.js — 下载中心（V3.1 / T3）
// 用户要求（V3.0 极简版）：删掉暂停/取消/优先/读取记录等复杂功能，只保留最直接的模式：
//   批量面板：读取书目 → 确定下载 → 按次序自动下载
//   本页只做「看进度 + 打开文件夹 + 失败重试 + 清空已完成」
//
// T3（v1.13 侧栏重构迭代）新增「历史记录」页签：
//   · 顶部两个页签：当前任务（默认）/ 历史记录；
//   · 历史记录来自 localStorage 'kanseki_dl_history_v1'（由 naj-dl.js 在记录进入终态时写入），
//     重启 App、清空当前任务后仍保留；
//   · 列表显示：时间 / 书名 / 状态徽标 / 进度 / 失败原因（截断）/ 操作；
//     操作 = 打开文件夹、打开原书页、复制失败清单、重新下载（对应 RUN 记录还在时）、删除本条；
//   · 点击一行可展开逐册详情（册号、volume id、状态、错误），详情里也可复制失败清单；
//   · 底部「清空历史」（两步内联确认，不用 confirm）。
// 样式沿用 dlv3-* 风格并补充暗色适配。
// ================================================
import {
  listRunTasks, onEngine, resumeRecord, taskDir, invoke, esc, toast,
  dlAvailable, clearFinishedRunTasks,
} from './naj-dl.js';
import {
  listHistory, getHistory, deleteHistory, clearHistory, migrateRunTasks,
  buildFailureListText, formatTime, HISTORY_LIMIT,
} from './dl-history.js';

const el = (id) => document.getElementById(id);
let inited = false;
let timer = null;
let lastSig = '';
let renderTimer = 0;
let activeTab = 'current';     // 'current' | 'history'
let clearArmed = false;        // 「清空历史」两步确认
let clearArmTimer = 0;
const expanded = new Set();    // 展开逐册详情的历史记录 hid

const STATUS = {
  running: ['下载中', 'run'],
  queued: ['排队中', 'queued'],
  paused: ['已暂停', 'paused'],
  interrupted: ['已中断', 'failed'],
  done: ['已完成', 'done'],
  failed: ['失败', 'failed'],
  cancelled: ['已取消', 'cancel'],
  skipped: ['已跳过', 'cancel'],
};

const HISTORY_STATUS_TEXT = {
  done: '已完成', failed: '失败', interrupted: '已中断',
  cancelled: '已取消', skipped: '已跳过', pending: '未下载',
  running: '下载中', partial: '部分完成',
};

const STYLE = `
.dlv3-wrap{max-width:1180px;margin:0 auto;padding:20px 24px 40px;box-sizing:border-box}
.dlv3-head{display:flex;align-items:center;gap:12px;margin-bottom:14px;flex-wrap:wrap}
.dlv3-head h1{font-size:20px;font-weight:700;color:var(--t1,#171A1F);margin:0}
.dlv3-grow{flex:1}
.dlv3-tabs{display:flex;gap:3px;background:var(--bg-fill,#F2F3F5);border-radius:999px;padding:3px}
.dlv3-tab{border:0;background:transparent;color:var(--t2,#5F6672);border-radius:999px;
  padding:6px 14px;font-size:12.5px;cursor:pointer;font-family:inherit;display:flex;align-items:center;gap:6px;white-space:nowrap}
.dlv3-tab:hover{color:var(--t1,#171A1F)}
.dlv3-tab.active{background:#fff;color:var(--t1,#171A1F);font-weight:600;box-shadow:0 2px 6px rgba(23,26,31,.08)}
.dlv3-tab .dlv3-count{display:inline-block;min-width:18px;padding:0 5px;border-radius:999px;
  background:rgba(23,26,31,.08);color:var(--t2,#5F6672);font-size:11px;line-height:18px;text-align:center}
.dlv3-btn{border:1px solid var(--line,#ECEEF1);background:#fff;color:var(--t2,#5F6672);border-radius:999px;
  padding:8px 16px;font-size:12.5px;cursor:pointer;font-family:inherit;white-space:nowrap}
.dlv3-btn:hover{border-color:var(--t1,#171A1F);color:var(--t1,#171A1F)}
.dlv3-btn.primary{background:#171A1F;border-color:#171A1F;color:#fff;font-weight:600}
.dlv3-btn.primary:hover{opacity:.88}
.dlv3-btn.danger{color:#B3392B;border-color:#FDECEA;background:#fff}
.dlv3-btn.danger:hover{border-color:#B3392B}
.dlv3-btn[disabled]{opacity:.45;cursor:not-allowed}
.dlv3-card{width:100%;max-width:100%;box-sizing:border-box;background:#fff;border-radius:18px;box-shadow:0 8px 28px rgba(23,26,31,.06);overflow:hidden}
.dlv3-tbl{width:100%;min-width:860px;table-layout:fixed;border-collapse:collapse;font-size:12.5px;color:var(--t1,#171A1F)}
.dlv3-tbl th{text-align:left;font-weight:600;color:var(--t3,#8F959E);font-size:11.5px;padding:12px 14px;
  border-bottom:1px solid var(--line,#ECEEF1);background:#FAFBFC;white-space:nowrap}
.dlv3-tbl td{padding:12px 14px;border-bottom:1px solid #F4F5F7;vertical-align:top}
.dlv3-tbl tr:last-child td{border-bottom:0}
.dlv3-title{font-weight:600;max-width:420px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dlv3-badge{display:inline-block;padding:2px 9px;border-radius:999px;font-size:11.5px;white-space:nowrap}
.dlv3-badge.run{background:#EAF7D8;color:#3F6D17}
.dlv3-badge.queued{background:#F1F2F4;color:#5F6672}
.dlv3-badge.paused{background:#FFF4E5;color:#8A5A12}
.dlv3-badge.done{background:#E8F3FF;color:#1F5FA8}
.dlv3-badge.failed{background:#FDECEA;color:#B3392B}
.dlv3-badge.cancel{background:#F1F2F4;color:#8F959E}
.dlv3-bar{height:5px;background:#F1F2F4;border-radius:999px;overflow:hidden;margin-top:6px;width:120px}
.dlv3-bar i{display:block;height:100%;background:#C8F169;border-radius:999px;transition:width .25s}
.dlv3-dim{color:var(--t3,#8F959E);font-size:11.5px;line-height:1.7}
.dlv3-err{color:#B3392B;font-size:11.5px;line-height:1.6;word-break:break-all}
.dlv3-warn{color:#8A5A12;font-size:11.5px;line-height:1.6;word-break:break-all}
.dlv3-tag{display:inline-block;margin-right:6px;padding:1px 6px;border-radius:4px;
  background:#FDECEA;color:#B3392B;font-size:11px;white-space:nowrap}
.dlv3-empty{padding:44px 20px;text-align:center;color:var(--t3,#8F959E);font-size:12.5px}
.dlv3-ops{display:flex;gap:8px;flex-wrap:wrap}
.dlv3-op{border:0;background:transparent;color:#3F6D17;font-size:12px;cursor:pointer;padding:2px 0;font-family:inherit;white-space:nowrap}
.dlv3-op:hover{text-decoration:underline}
.dlv3-op.gray{color:var(--t2,#5F6672)}
.dlv3-op.red{color:#B3392B}
.dlv3-time{white-space:nowrap;color:var(--t2,#5F6672);font-variant-numeric:tabular-nums}
.dlv3-hrow{cursor:pointer}
.dlv3-hrow:hover td{background:#FAFBFC}
.dlv3-hrow.is-open td{background:#FAFBFC}
.dlv3-detail-row td{padding:0 14px 14px;background:#FAFBFC;border-bottom:1px solid #F4F5F7}
.dlv3-detail{border-top:1px dashed var(--line,#ECEEF1);padding-top:12px}
.dlv3-detail-head{display:flex;align-items:center;gap:12px;font-size:12px;font-weight:600;color:var(--t1,#171A1F);margin-bottom:8px}
.dlv3-detail-head .dlv3-op{margin-left:auto;font-weight:400}
.dlv3-subtbl{width:100%;border-collapse:collapse;font-size:12px;background:#fff;border-radius:10px;overflow:hidden}
.dlv3-subtbl th{text-align:left;font-weight:600;color:var(--t3,#8F959E);font-size:11px;padding:7px 10px;background:#F7F8F9;white-space:nowrap}
.dlv3-subtbl td{padding:7px 10px;border-top:1px solid #F4F5F7;vertical-align:top}
.dlv3-subtbl tr.is-bad td{background:#FFF8F7}
.dlv3-detail-meta{margin-top:10px;font-size:11.5px;color:var(--t3,#8F959E);line-height:1.9;word-break:break-all}
.dlv3-mono{font-family:ui-monospace,Consolas,Menlo,monospace;font-size:11.5px;color:var(--t2,#5F6672)}
.dlv3-link{color:#1F5FA8;text-decoration:none;word-break:break-all}
.dlv3-link:hover{text-decoration:underline}
.dlv3-foot{display:flex;align-items:center;gap:12px;margin-top:14px;flex-wrap:wrap}
.dlv3-foot .dlv3-grow{flex:1}
[data-theme="dark"] .dlv3-card{background:#1C1F24}
[data-theme="dark"] .dlv3-tbl th{background:#20242A}
[data-theme="dark"] .dlv3-tbl td{border-bottom-color:#2A2E35}
[data-theme="dark"] .dlv3-btn{background:#1C1F24;border-color:#2A2E35;color:#B7BDC7}
[data-theme="dark"] .dlv3-btn.primary{background:#C8F169;border-color:#C8F169;color:#171A1F}
[data-theme="dark"] .dlv3-btn.danger{color:#FF9E92;border-color:#4A2B27;background:#1C1F24}
[data-theme="dark"] .dlv3-tabs{background:#22262C}
[data-theme="dark"] .dlv3-tab{color:#B7BDC7}
[data-theme="dark"] .dlv3-tab.active{background:#2A2E36;color:#F2F3F5;box-shadow:none}
[data-theme="dark"] .dlv3-tab .dlv3-count{background:rgba(255,255,255,.12);color:#B7BDC7}
[data-theme="dark"] .dlv3-hrow:hover td,[data-theme="dark"] .dlv3-hrow.is-open td{background:#20242A}
[data-theme="dark"] .dlv3-detail-row td{background:#20242A;border-bottom-color:#2A2E35}
[data-theme="dark"] .dlv3-detail{border-top-color:#2A2E35}
[data-theme="dark"] .dlv3-subtbl{background:#1C1F24}
[data-theme="dark"] .dlv3-subtbl th{background:#262A31}
[data-theme="dark"] .dlv3-subtbl td{border-top-color:#2A2E35}
[data-theme="dark"] .dlv3-subtbl tr.is-bad td{background:#2B2322}
[data-theme="dark"] .dlv3-err,[data-theme="dark"] .dlv3-tag{color:#FF9E92}
[data-theme="dark"] .dlv3-tag{background:#3A2523}
[data-theme="dark"] .dlv3-warn{color:#E0B062}
[data-theme="dark"] .dlv3-link{color:#7FB7F0}
`;

function injectStyle() {
  if (document.getElementById('dlv3-style')) return;
  const s = document.createElement('style');
  s.id = 'dlv3-style';
  s.textContent = STYLE;
  (document.head || document.documentElement).appendChild(s);
}

/* ---------------- 小工具 ---------------- */

function clip(s, n) {
  const t = String(s == null ? '' : s);
  return t.length > n ? t.slice(0, n) + '…' : t;
}

function statusInfo(rec) {
  let st = rec.status || 'queued';
  if (st === 'failed' && rec.networkError) st = 'interrupted';
  return STATUS[st] || [st, 'queued'];
}

function dirOf(rec) {
  try { return rec.dir || (rec.task ? taskDir(rec.task) : ''); } catch (e) { return ''; }
}

function findLiveRec(recId) {
  const id = String(recId);
  return (listRunTasks() || []).find((r) => r && String(r.id) === id) || null;
}

function historyVolumes(h) {
  return (h && Array.isArray(h.volumes)) ? h.volumes : [];
}

function failureVolumes(h) {
  return historyVolumes(h).filter((v) => v && ['failed', 'skipped', 'partial', 'pending', 'running'].includes(String(v.status)));
}

function hasFailure(h) {
  if (!h) return false;
  if (h.status === 'failed' || h.status === 'interrupted') return true;
  return failureVolumes(h).length > 0;
}

function openUrl(url) {
  const u = String(url || '').trim();
  if (!u) { toast('没有可打开的原书地址', 'warn'); return; }
  if (dlAvailable()) {
    invoke('open_external', { url: u }).catch(() => {
      try { window.open(u, '_blank'); } catch (_) { /* 忽略 */ }
    });
  } else {
    try { window.open(u, '_blank'); } catch (_) { /* 忽略 */ }
  }
}

function revealDir(dir) {
  const d = String(dir || '');
  if (!d) { toast('这条记录没有保存下载目录', 'warn'); return; }
  if (dlAvailable()) invoke('reveal_path', { path: d }).catch(() => toast('无法打开文件夹：' + d, 'err'));
  else toast('网页版不能打开本地文件夹', 'warn');
}

async function copyText(text) {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (_) { /* 落到 execCommand 兜底 */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', 'readonly');
    ta.style.position = 'fixed'; ta.style.left = '-9999px'; ta.style.top = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return !!ok;
  } catch (_) {
    return false;
  }
}

async function copyFailureList(hid) {
  const h = getHistory(hid);
  if (!h) { toast('这条历史记录已不存在', 'warn'); return; }
  const ok = await copyText(buildFailureListText(h));
  toast(ok ? '失败清单已复制到剪贴板' : '复制失败，请检查剪贴板权限', ok ? 'ok' : 'err');
}

function redownload(hid) {
  const h = getHistory(hid);
  if (!h) { toast('这条历史记录已不存在', 'warn'); return; }
  const rec = findLiveRec(h.recId);
  if (!rec || !rec.task) {
    toast('对应的下载任务已不在当前列表，请到原书页重新下载', 'warn');
    return;
  }
  try {
    const r = resumeRecord(rec);
    if (r === 'blocked') toast('请等当前任务结束', 'warn');
    else if (r === 'noop') toast('这条记录缺少任务信息，无法重新下载', 'warn');
    else toast('已重新加入下载：' + (rec.title || h.title || ''), 'ok');
  } catch (e) {
    toast('重试失败：' + ((e && e.message) || e), 'err');
  }
  scheduleRender();
}

function removeHistory(hid) {
  const ok = deleteHistory(hid);
  expanded.delete(hid);
  if (ok) toast('已删除该条历史记录', 'ok');
  else toast('删除失败，请稍后重试', 'err');
  render();
}

/* ---------------- 当前任务 ---------------- */

function rowHtml(rec) {
  const [label, cls] = statusInfo(rec);
  const total = Number(rec.total) || (rec.task && rec.task.volumes ? rec.task.volumes.length : 0) || 0;
  const done = Number(rec.done) || 0;
  const pct = total ? Math.min(100, Math.round(done * 100 / total)) : 0;
  const title = rec.title || (rec.task && rec.task.book && rec.task.book.title) || '（未命名）';
  const progress = total ? done + '/' + total + ' 册' : (done ? done + ' 册' : '—');
  let note = '';
  const skippedNos = (rec.task && Array.isArray(rec.task.volumes))
    ? rec.task.volumes.filter((v) => v && v.status === 'skipped').map((v) => v.no)
    : [];
  if (rec.error) note = '<div class="dlv3-err">' + esc(String(rec.error).slice(0, 160)) + '</div>';
  else if (rec.warning) note = '<div class="dlv3-warn">' + esc(rec.warning) + '</div>';
  else if (skippedNos.length) note = '<div class="dlv3-warn">第 ' + skippedNos.join('、') + ' 册未开放下载，已跳过（其它册已下载）</div>';
  else if (cls === 'run') note = '<div class="dlv3-dim">正在下载…</div>';
  else if (cls === 'queued') note = '<div class="dlv3-dim">等待前面的书下完</div>';
  else note = '<div class="dlv3-dim">—</div>';

  const ops = [];
  const dir = dirOf(rec);
  if (dir) ops.push('<button type="button" class="dlv3-op gray" data-act="reveal" data-dir="' + esc(dir) + '">打开文件夹</button>');
  if (['failed', 'interrupted', 'paused', 'cancelled', 'queued'].includes(rec.status) && rec.task) {
    ops.push('<button type="button" class="dlv3-op" data-act="retry" data-id="' + esc(rec.id) + '">重新下载</button>');
  }
  return '<tr>'
    + '<td><span class="dlv3-badge ' + cls + '">' + label + '</span></td>'
    + '<td><div class="dlv3-title" title="' + esc(title) + '">' + esc(title) + '</div>' + note + '</td>'
    + '<td><div>' + progress + '</div><div class="dlv3-bar"><i style="width:' + pct + '%"></i></div></td>'
    + '<td><div class="dlv3-ops">' + (ops.join('') || '<span class="dlv3-dim">—</span>') + '</div></td>'
    + '</tr>';
}

/* ---------------- 历史记录 ---------------- */

function historyRowHtml(h) {
  const [label, cls] = STATUS[h.status] || [h.status || '—', 'queued'];
  const total = Number(h.total) || historyVolumes(h).length || 0;
  const done = Number(h.done) || 0;
  const pct = total ? Math.min(100, Math.round(done * 100 / total)) : 0;
  const progress = total ? done + '/' + total + ' 册' : '—';
  const time = formatTime(h.endedAt || h.savedAt || h.startedAt);
  const open = expanded.has(h.hid);

  const reason = h.error || h.warning || '';
  const packFail = h.status === 'failed' && /打包|门禁|zip|压缩/i.test(String(h.error || ''));
  const reasonHtml = reason
    ? '<div class="' + (h.error ? 'dlv3-err' : 'dlv3-warn') + '" title="' + esc(reason) + '">'
      + (packFail ? '<span class="dlv3-tag">打包失败</span>' : '')
      + esc(clip(reason, 96)) + '</div>'
    : '<span class="dlv3-dim">—</span>';

  const ops = [];
  if (h.dir) ops.push('<button type="button" class="dlv3-op gray" data-act="reveal" data-dir="' + esc(h.dir) + '">打开文件夹</button>');
  ops.push('<button type="button" class="dlv3-op gray" data-act="open-book" data-url="' + esc(h.bookUrl) + '">打开原书页</button>');
  if (hasFailure(h)) ops.push('<button type="button" class="dlv3-op" data-act="copy-fail" data-hid="' + esc(h.hid) + '">复制失败清单</button>');
  const live = findLiveRec(h.recId);
  if (live && live.task) ops.push('<button type="button" class="dlv3-op" data-act="redownload" data-hid="' + esc(h.hid) + '">重新下载</button>');
  ops.push('<button type="button" class="dlv3-op red" data-act="del-history" data-hid="' + esc(h.hid) + '">删除</button>');

  const row = '<tr class="dlv3-hrow' + (open ? ' is-open' : '') + '" data-hid="' + esc(h.hid) + '">'
    + '<td class="dlv3-time">' + esc(time) + '</td>'
    + '<td><div class="dlv3-title" title="' + esc(h.title) + '">' + esc(h.title) + '</div>'
    + '<div class="dlv3-dim">' + esc(h.bookId || '—') + (h.kind === 'batch' ? ' · 批量' : ' · 单本') + '</div></td>'
    + '<td><span class="dlv3-badge ' + cls + '">' + esc(label) + '</span></td>'
    + '<td><div>' + progress + '</div><div class="dlv3-bar"><i style="width:' + pct + '%"></i></div></td>'
    + '<td>' + reasonHtml + '</td>'
    + '<td><div class="dlv3-ops">' + ops.join('') + '</div></td>'
    + '</tr>';
  return open ? row + historyDetailHtml(h) : row;
}

function historyDetailHtml(h) {
  const vols = historyVolumes(h);
  const doneCount = vols.filter((v) => v && v.status === 'done').length;
  const rows = vols.map((v) => {
    const st = HISTORY_STATUS_TEXT[v.status] || v.status || '—';
    const bad = v.status && v.status !== 'done' && v.status !== 'pending';
    return '<tr class="' + (bad ? 'is-bad' : '') + '">'
      + '<td>' + esc(v.no == null ? '—' : v.no) + '</td>'
      + '<td class="dlv3-mono">' + esc(v.id || '—') + '</td>'
      + '<td>' + esc(st) + '</td>'
      + '<td>' + (v.error ? '<span class="dlv3-err">' + esc(clip(v.error, 140)) + '</span>' : '<span class="dlv3-dim">—</span>') + '</td>'
      + '</tr>';
  }).join('');
  const table = vols.length
    ? '<table class="dlv3-subtbl"><thead><tr><th style="width:70px">册号</th>'
      + '<th style="width:190px">volume id</th><th style="width:90px">状态</th><th>错误</th></tr></thead><tbody>'
      + rows + '</tbody></table>'
    : '<div class="dlv3-dim">没有逐册记录</div>';
  return '<tr class="dlv3-detail-row" data-detail="' + esc(h.hid) + '"><td colspan="6">'
    + '<div class="dlv3-detail">'
    + '<div class="dlv3-detail-head">逐册详情（完成 ' + doneCount + '/' + vols.length + ' 册）'
    + '<button type="button" class="dlv3-op" data-act="copy-fail" data-hid="' + esc(h.hid) + '">复制失败清单</button></div>'
    + table
    + '<div class="dlv3-detail-meta">'
    + (h.dir ? '下载目录：<span class="dlv3-mono">' + esc(h.dir) + '</span><br>' : '')
    + '原书地址：<a class="dlv3-link" href="' + esc(h.bookUrl) + '" data-act="open-book" data-url="' + esc(h.bookUrl) + '">' + esc(h.bookUrl) + '</a>'
    + '</div></div></td></tr>';
}

/* ---------------- 整页渲染 ---------------- */

function headHtml(historyCount) {
  const tasks = listRunTasks() || [];
  const pending = tasks.filter((t) => ['running', 'queued', 'paused', 'interrupted', 'failed', 'cancelled'].includes(t.status)).length;
  const isCur = activeTab === 'current';
  return '<div class="dlv3-head">'
    + '<h1>下载中心</h1>'
    + '<div class="dlv3-tabs" role="tablist">'
    + '<button type="button" class="dlv3-tab' + (isCur ? ' active' : '') + '" data-tab="current" role="tab" aria-selected="' + isCur + '">当前任务</button>'
    + '<button type="button" class="dlv3-tab' + (!isCur ? ' active' : '') + '" data-tab="history" role="tab" aria-selected="' + !isCur + '">历史记录'
    + '<span class="dlv3-count" id="dlv3HistoryCount">' + historyCount + '</span></button>'
    + '</div>'
    + '<span class="dlv3-grow"></span>'
    + (isCur
      ? '<button type="button" class="dlv3-btn primary" id="dlv3ResumeAll"' + (pending ? '' : ' disabled') + '>继续未完成</button>'
        + '<button type="button" class="dlv3-btn" id="dlv3ClearDone">清空已完成</button>'
      : '')
    + '</div>';
}

function currentBodyHtml() {
  const tasks = (listRunTasks() || []).slice();
  const rows = tasks.length
    ? tasks.map(rowHtml).join('')
    : '<tr><td colspan="4"><div class="dlv3-empty">还没有下载任务。到「日本国立公文书馆」检索后点「下载」，或在批量下载里读取书目后确定下载。</div></td></tr>';
  return '<div class="dlv3-card"><table class="dlv3-tbl">'
    + '<thead><tr><th style="width:90px">状态</th><th>书名</th><th style="width:140px">进度</th><th style="width:180px">操作</th></tr></thead>'
    + '<tbody>' + rows + '</tbody></table></div>';
}

function historyBodyHtml(list) {
  const rows = list.length
    ? list.map(historyRowHtml).join('')
    : '<tr><td colspan="6"><div class="dlv3-empty">暂无下载历史。下载完成、失败或中断后会自动记录在这里（清理当前任务不会删除历史）。</div></td></tr>';
  return '<div class="dlv3-card"><table class="dlv3-tbl">'
    + '<thead><tr><th style="width:132px">时间</th><th>书名</th><th style="width:84px">状态</th>'
    + '<th style="width:120px">进度</th><th style="width:210px">失败原因</th><th style="width:250px">操作</th></tr></thead>'
    + '<tbody>' + rows + '</tbody></table></div>'
    + '<div class="dlv3-foot">'
    + '<div class="dlv3-dim">共 ' + list.length + ' 条 · 最多保留 ' + HISTORY_LIMIT + ' 条 · 历史保存在本机</div>'
    + '<span class="dlv3-grow"></span>'
    + '<button type="button" class="dlv3-btn danger" id="dlv3ClearHistory"' + (list.length ? '' : ' disabled') + '>'
    + (clearArmed ? '确认清空？' : '清空历史') + '</button>'
    + '</div>';
}

function render() {
  const root = el('view-downloads');
  if (!root) return;
  injectStyle();
  const historyCount = listHistory().length;
  const list = activeTab === 'history' ? listHistory() : [];
  const body = activeTab === 'history' ? historyBodyHtml(list) : currentBodyHtml();
  root.innerHTML = '<div class="dlv3-wrap">' + headHtml(historyCount) + body + '</div>';
  bind(root);
  lastSig = sigOf();
}

/* ---------------- 交互 ---------------- */

function setTab(tab) {
  if (tab !== 'current' && tab !== 'history') return;
  if (activeTab === tab) return;
  activeTab = tab;
  clearArmed = false;
  if (tab === 'history') {
    // 兜底迁移：把当前列表里尚未入历史的终态记录补录（幂等）
    try { migrateRunTasks(listRunTasks()); } catch (_) { /* 忽略 */ }
  }
  render();
}

function toggleExpand(hid) {
  if (!hid) return;
  if (expanded.has(hid)) expanded.delete(hid);
  else expanded.add(hid);
  render();
}

function armClear() {
  clearArmed = true;
  render();
  clearTimeout(clearArmTimer);
  clearArmTimer = setTimeout(() => {
    clearArmed = false;
    try { if (activeTab === 'history') render(); } catch (_) { /* 忽略 */ }
  }, 5000);
}

function doClearHistory() {
  const n = listHistory().length;
  if (!n) { toast('历史记录已为空', 'warn'); return; }
  if (!clearArmed) { armClear(); toast('再次点击「确认清空？」删除全部历史（不可恢复）', 'warn'); return; }
  clearArmed = false;
  clearTimeout(clearArmTimer);
  const ok = clearHistory();
  expanded.clear();
  toast(ok ? ('已清空 ' + n + ' 条历史记录') : '清空失败，请稍后重试', ok ? 'ok' : 'err');
  render();
}

function bind(root) {
  if (root.dataset.dlv3Bound === '1') return;
  root.dataset.dlv3Bound = '1';
  root.addEventListener('click', (ev) => {
    // 页签
    const tabBtn = ev.target.closest('.dlv3-tab');
    if (tabBtn) { setTab(tabBtn.dataset.tab); return; }

    // 操作（按钮 / 详情里的原书链接）
    const actEl = ev.target.closest('[data-act]');
    if (actEl) {
      if (actEl.tagName === 'A') ev.preventDefault();
      const act = actEl.dataset.act;
      if (act === 'reveal') { revealDir(actEl.dataset.dir); return; }
      if (act === 'open-book') { openUrl(actEl.dataset.url); return; }
      if (act === 'copy-fail') { copyFailureList(actEl.dataset.hid); return; }
      if (act === 'redownload') { redownload(actEl.dataset.hid); return; }
      if (act === 'del-history') { removeHistory(actEl.dataset.hid); return; }
      if (act === 'retry') {
        const rec = (listRunTasks() || []).find((r) => String(r.id) === String(actEl.dataset.id));
        if (!rec) return;
        try {
          const r = resumeRecord(rec);
          if (r === 'blocked') toast('请等当前任务结束', 'warn');
          else toast('已重新加入下载：' + (rec.title || ''), 'ok');
        } catch (e) { toast('重试失败：' + ((e && e.message) || e), 'err'); }
        scheduleRender();
        return;
      }
      return;
    }

    // 表头按钮
    if (ev.target.closest('#dlv3ResumeAll')) {
      const list = (listRunTasks() || []).filter((r) => ['failed', 'interrupted', 'paused', 'cancelled', 'queued'].includes(r.status) && r.task);
      if (!list.length) { toast('没有需要继续的任务', 'warn'); return; }
      let n = 0;
      for (const rec of list) {
        try { resumeRecord(rec); n++; } catch (e) { /* 忽略 */ }
      }
      toast(n ? ('已继续 ' + n + ' 本，按顺序下载') : '无法继续这些任务', n ? 'ok' : 'warn');
      scheduleRender();
      return;
    }
    if (ev.target.closest('#dlv3ClearDone')) {
      const tasks = listRunTasks() || [];
      const n = tasks.filter((r) => r.status === 'done').length;
      if (!n) { toast('没有已完成记录', 'warn'); return; }
      try { clearFinishedRunTasks(); } catch (e) { /* 忽略 */ }
      toast('已清空 ' + n + ' 条已完成记录（文件与历史保留）', 'ok');
      render();
      return;
    }
    if (ev.target.closest('#dlv3ClearHistory')) { doClearHistory(); return; }

    // 点击历史行（非按钮区域）展开/收起逐册详情
    const row = ev.target.closest('tr.dlv3-hrow');
    if (row) { toggleExpand(row.dataset.hid); return; }
  });
}

function scheduleRender() {
  if (renderTimer) return;
  renderTimer = setTimeout(() => { renderTimer = 0; try { render(); } catch (e) { /* 忽略 */ } }, 150);
}

function sigOf() {
  const base = (listRunTasks() || []).map((r) => r.id + ':' + r.status + ':' + (r.done || 0) + '/' + (r.total || 0)).join('|');
  return activeTab === 'history' ? base + '#h' + listHistory().length : base + '#c';
}

export function refreshDownloadsView() { render(); }

export function initDownloadsView() {
  if (!inited) {
    inited = true;
    try { onEngine(() => scheduleRender()); } catch (_) { /* 忽略 */ }
    try { window.addEventListener('kanseki-dl-history', () => scheduleRender()); } catch (_) { /* 忽略 */ }
    try { migrateRunTasks(listRunTasks()); } catch (_) { /* 旧记录补录（幂等） */ }
    timer = setInterval(() => {
      const view = el('view-downloads');
      if (!view || !view.classList.contains('active')) return;
      const sig = sigOf();
      if (sig !== lastSig) { lastSig = sig; render(); }
    }, 1200);
  }
  lastSig = sigOf();
  render();
}
