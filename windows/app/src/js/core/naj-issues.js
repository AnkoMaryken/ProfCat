// ================================================
// core/naj-issues.js — 国立公文书馆阅读器「存疑问题」存储与导出
// ================================================
// 为什么单独建 IndexedDB：
//   · 存疑问题带截图，data URL 很容易超过 localStorage 的 5MB；
//   · 又不应该混入编目记录（catalog_records），避免同步/导出被截图污染。
// 因此使用独立数据库 kanseki-naj-issues（不与主库版本迁移耦合）。
// 纯函数 buildIssuesHtml 可在 node:test 下直接测。
// ================================================
const DB_NAME = 'kanseki-naj-issues';
const DB_VERSION = 1;
const STORE = 'issues';

let dbPromise = null;

function openDb() {
  if (typeof indexedDB === 'undefined') return Promise.reject(new Error('当前环境不支持 IndexedDB'));
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        const st = db.createObjectStore(STORE, { keyPath: 'id' });
        st.createIndex('bookKey', 'bookKey', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('打开存疑问题数据库失败'));
  });
  return dbPromise;
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('存疑问题数据库事务失败'));
    tx.onabort = () => reject(tx.error || new Error('存疑问题数据库事务被中止'));
  });
}

export function newIssueId() {
  try {
    if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
  } catch (_) { /* 忽略 */ }
  return 'issue-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}

export async function listIssues(bookKey) {
  const db = await openDb();
  const key = String(bookKey || '');
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readonly');
    const store = tx.objectStore(STORE);
    const req = store.index('bookKey').getAll(key);
    req.onsuccess = () => {
      const rows = Array.isArray(req.result) ? req.result.slice() : [];
      rows.sort((a, b) => {
        const va = String(a.volumeId || ''), vb = String(b.volumeId || '');
        if (va !== vb) return va.localeCompare(vb);
        const pa = Number(a.pageIndex) || 0, pb = Number(b.pageIndex) || 0;
        if (pa !== pb) return pa - pb;
        return (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0);
      });
      resolve(rows);
    };
    req.onerror = () => reject(req.error || new Error('读取存疑问题失败'));
  });
}

/** 汇总：读取所有书籍的存疑问题（最新在前） */
export async function listAllIssues() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readonly');
    const req = tx.objectStore(STORE).getAll();
    req.onsuccess = () => {
      const rows = Array.isArray(req.result) ? req.result.slice() : [];
      rows.sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0));
      resolve(rows);
    };
    req.onerror = () => reject(req.error || new Error('读取存疑汇总失败'));
  });
}

export async function saveIssue(issue) {
  const db = await openDb();
  const now = Date.now();
  const row = {
    ...(issue || {}),
    id: (issue && issue.id) || newIssueId(),
    createdAt: (issue && issue.createdAt) || now,
    updatedAt: now,
  };
  await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(row);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('保存存疑问题失败'));
    tx.onabort = () => reject(tx.error || new Error('保存存疑问题被中止'));
  });
  return row;
}

export async function deleteIssue(id) {
  const db = await openDb();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).delete(String(id));
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('删除存疑问题失败'));
  });
}

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

function safeImage(v) {
  const s = String(v || '');
  return /^data:image\/(png|jpe?g|webp|gif);base64,/i.test(s) ? s : '';
}

const NAJ_ORIGIN = 'https://www.digital.archives.go.jp';

/** 原站链接：优先用保存时的 sourceUrl，旧数据按 bookKey/volumeId 反推。 */
function issueSourceUrl(it) {
  const raw = String((it && it.sourceUrl) || '').trim();
  if (/^https?:\/\//i.test(raw)) return raw;
  const key = String((it && it.bookKey) || '');
  const m = key.match(/^(book|volume):([^:]+)$/);
  if (m) {
    const kind = m[1] === 'book' ? 'file' : 'item';
    return NAJ_ORIGIN + '/' + kind + '/' + encodeURIComponent(m[2]);
  }
  if (it && it.volumeId) return NAJ_ORIGIN + '/item/' + encodeURIComponent(String(it.volumeId));
  return '';
}

function issueMeta(it, title, opts) {
  const page = '第 ' + (Number(it.pageNumber) || (Number(it.pageIndex) + 1) || 1) + ' 页';
  const vol = it.volumeTitle ? (' · ' + it.volumeTitle) : '';
  return {
    asker: String(it.asker || (opts && opts.defaultAsker) || '未登录用户'),
    time: String(it.createdAt ? new Date(it.createdAt).toLocaleString('zh-CN') : ''),
    book: String(it.bookTitle || title || ''),
    url: issueSourceUrl(it),
    page: page + vol,
    text: String(it.text || '').trim(),
    image: safeImage(it.image),
  };
}

/** 单条问题的 Word/富文本 HTML（文字 + 内嵌截图），供剪贴板和导出共用 */
export function buildIssueWordHtml(issue, opts = {}) {
  const it = issue || {};
  const title = String(it.bookTitle || opts.bookTitle || '国立公文书馆图书');
  const m = issueMeta(it, title, opts);
  return '<div style="font-family:\'Microsoft YaHei\',sans-serif;font-size:12pt;line-height:1.7;color:#222">'
    + '<p style="margin:0 0 6pt"><b>提问者：</b>' + esc(m.asker) + '</p>'
    + '<p style="margin:0 0 6pt"><b>设问时间：</b>' + esc(m.time) + '</p>'
    + '<p style="margin:0 0 6pt"><b>书目：</b>' + esc(m.book) + '</p>'
    + (m.url ? '<p style="margin:0 0 6pt"><b>原站链接：</b><a href="' + esc(m.url) + '" target="_blank" rel="noopener">' + esc(m.url) + '</a></p>' : '')
    + '<p style="margin:0 0 6pt"><b>所在页数：</b>' + esc(m.page) + '</p>'
    + '<p style="margin:0 0 6pt"><b>问题：</b>' + esc(m.text).replace(/\r?\n/g, '<br>') + '</p>'
    + (m.image ? '<p style="margin:0 0 6pt"><b>附图：</b></p><p><img src="' + m.image + '" style="max-width:600px;height:auto;border:1px solid #ddd"></p>' : '')
    + '</div>';
}

export function buildIssuePlainText(issue, opts = {}) {
  const it = issue || {};
  const title = String(it.bookTitle || opts.bookTitle || '国立公文书馆图书');
  const m = issueMeta(it, title, opts);
  return '提问者：' + m.asker + '\n'
    + '设问时间：' + m.time + '\n'
    + '书目：' + m.book + '\n'
    + (m.url ? ('原站链接：' + m.url + '\n') : '')
    + '所在页数：' + m.page + '\n'
    + '问题：' + m.text + '\n'
    + (m.image ? '附图：见粘贴内容\n' : '');
}

/** 生成可离线查看的自包含 HTML（截图以 data URL 内嵌） */
export function buildIssuesHtml(bookTitle, issues, opts = {}) {
  const rows = Array.isArray(issues) ? issues : [];
  const title = String(bookTitle || '国立公文书馆图书');
  const appName = String(opts.appName || 'Prof.Cat 古典文献学版本');
  const appSub = String(opts.appSub || '内阁文库检阅系统 · 存疑问题');
  const logo = /^data:image\/(png|jpe?g|webp|gif);base64,/i.test(String(opts.logo || '')) ? opts.logo : '';
  const brand = '<header class="brand">'
    + (logo ? '<img src="' + logo + '" alt="软件 Logo">' : '<span class="mark">P</span>')
    + '<div><b>' + esc(appName) + '</b><span>' + esc(appSub) + '</span></div>'
    + '</header>';
  const body = rows.map((it, i) => {
    const m = issueMeta(it, title, opts);
    const content = '<div class="issue-content">'
      + '<div class="meta"><span>提问者：' + esc(m.asker) + '</span><span>设问时间：' + esc(m.time) + '</span></div>'
      + '<div class="book"><b>书目：</b>' + esc(m.book) + '</div>'
      + (m.url ? '<div class="link"><b>原站链接：</b><a href="' + esc(m.url) + '" target="_blank" rel="noopener">' + esc(m.url) + '</a></div>' : '')
      + '<div class="page"><b>所在页数：</b>' + esc(m.page) + '</div>'
      + (m.text ? '<div class="text"><b>问题：</b>' + esc(m.text).replace(/\r?\n/g, '<br>') + '</div>' : '')
      + (m.image ? '<div class="imgwrap"><b>附图：</b><br><img class="shot" src="' + m.image + '" alt="存疑截图"></div>' : '')
      + '</div>';
    return '<section class="issue">'
      + '<div class="issue-head"><h2>#' + (i + 1) + '　' + esc(m.page) + '</h2>'
      + '<button class="copy" type="button" onclick="copyIssue(this)">复制本问题</button></div>'
      + content + '</section>';
  }).join('\n');
  const script = '<script>'
    + 'async function copyIssue(btn){'
    + 'var sec=btn.closest(".issue");var c=sec.querySelector(".issue-content");'
    + 'var html="<div>"+c.innerHTML+"</div>";var text=c.innerText||c.textContent||"";'
    + 'try{if(navigator.clipboard&&window.ClipboardItem){await navigator.clipboard.write([new ClipboardItem({"text/html":new Blob([html],{type:"text/html"}),"text/plain":new Blob([text],{type:"text/plain"})})]);'
    + 'btn.textContent="已复制";setTimeout(function(){btn.textContent="复制本问题";},1800);return;}}catch(e){}'
    + 'var r=document.createRange();r.selectNodeContents(c);var s=getSelection();s.removeAllRanges();s.addRange(r);'
    + 'btn.textContent="请按 Ctrl+C";setTimeout(function(){btn.textContent="复制本问题";},1800);'
    + '}'
    + '</script>';
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">'
    + '<title>存疑问题 · ' + esc(title) + '</title>'
    + '<style>body{font-family:"Microsoft YaHei",system-ui,sans-serif;max-width:980px;margin:28px auto;padding:0 18px;color:#222;line-height:1.7}'
    + '.brand{display:flex;align-items:center;gap:12px;margin-bottom:18px}.brand img{width:44px;height:44px;object-fit:contain;border-radius:10px}'
    + '.brand .mark{display:inline-flex;width:44px;height:44px;align-items:center;justify-content:center;border-radius:10px;background:#171A1F;color:#fff;font-weight:700}'
    + '.brand div{display:flex;flex-direction:column}.brand b{font-size:15px}.brand span{font-size:11.5px;color:#888;margin-top:2px}'
    + 'h1{font-size:22px;border-bottom:1px solid #ddd;padding-bottom:10px}'
    + '.issue{border:1px solid #e5e5e5;border-radius:10px;padding:14px 16px;margin:18px 0;page-break-inside:avoid}'
    + '.issue-head{display:flex;align-items:center;gap:12px}.issue-head h2{font-size:15px;margin:0;flex:1}'
    + '.copy{border:1px solid #ddd;background:#fff;border-radius:7px;padding:5px 10px;font-size:12px;cursor:pointer}'
    + '.copy:hover{border-color:#999}'
    + '.meta{display:flex;gap:18px;flex-wrap:wrap;font-size:12px;color:#888;margin:8px 0}'
    + '.book,.link,.page,.text{margin:4px 0}.text{white-space:normal}.link a{color:#2563eb;word-break:break-all}.imgwrap{margin-top:8px}.shot{max-width:100%;border:1px solid #ddd;border-radius:4px;margin-top:4px}'
    + '@media print{.copy{display:none}.issue{break-inside:avoid}}</style></head><body>'
    + brand
    + '<h1>存疑问题 · ' + esc(title) + '</h1>'
    + '<p style="font-size:12px;color:#888">国立公文書館デジタルアーカイブ　共 ' + rows.length + ' 条</p>'
    + body + script + '</body></html>';
}
