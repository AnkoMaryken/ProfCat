// ================================================
// core/naj-review-core.js — 公文书馆编审台：纯逻辑层
// ================================================
// 本模块不碰 DOM/网络/文件，负责：
//   · 表格表头识别（编目表常见的两行页头、示例行）
//   · 书目文本（书名 / 索书号 / 馆藏 URL）归一化与相似度打分
//   · 搜索结果重排（标题、請求番号、著者、版本）
//   · 批量导入文本解析（Tab / 逗号 / 中文全角逗号）
//   · 批次进度与显示辅助
// 便于 node:test 直接验证，也避免 UI 文件继续膨胀。

import { clean } from './naj-parse.js';

// ---------------------------------------------------------------- 通用文本

/** 全角 → 半角（NFKC 会顺带处理数字/英文字母），并统一空白 */
export function normalizeText(s) {
  return String(s == null ? '' : s)
    .normalize('NFKC')
    .replace(/[\u3000\u00a0]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 用于比对的「骨架」：去空白、标点、括号，大小写不敏感 */
export function skeleton(s) {
  return normalizeText(s)
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .replace(/[〔〕\[\]【】（）()《》〈〉·・,，。.、;；:：!！?？'"“”‘’]/g, '');
}

/** 去掉编目表里的「新增：」「注：」等提示前缀 */
export function stripCatalogNotes(s) {
  return String(s == null ? '' : s)
    .replace(/^\s*(?:新增|注|例|示例)[:：]\s*/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Levenshtein 距离（短文本专用；超过 2000 字直接返回长度差） */
export function levenshtein(a, b) {
  const x = String(a == null ? '' : a);
  const y = String(b == null ? '' : b);
  if (x === y) return 0;
  if (!x.length) return y.length;
  if (!y.length) return x.length;
  if (x.length > 2000 || y.length > 2000) return Math.abs(x.length - y.length);
  const prev = new Array(y.length + 1);
  const cur = new Array(y.length + 1);
  for (let j = 0; j <= y.length; j++) prev[j] = j;
  for (let i = 1; i <= x.length; i++) {
    cur[0] = i;
    const xi = x.charCodeAt(i - 1);
    for (let j = 1; j <= y.length; j++) {
      const cost = xi === y.charCodeAt(j - 1) ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= y.length; j++) prev[j] = cur[j];
  }
  return prev[y.length];
}

/** 归一化相似度 0..1 */
export function similarity(a, b) {
  const x = skeleton(a);
  const y = skeleton(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  if (x.includes(y) || y.includes(x)) {
    const short = Math.min(x.length, y.length);
    const long = Math.max(x.length, y.length);
    return 0.72 + 0.28 * (short / long);
  }
  const d = levenshtein(x, y);
  return Math.max(0, 1 - d / Math.max(x.length, y.length));
}

/** 从编目表头文字猜字段名 */
export const FIELD_KEYS = {
  serial: ['序號', '序号', '編號', '编号', 'no.', 'no', '#'],
  title: ['書名', '书名', '題名', '题名', 'title', '書名項', '书名项'],
  callNumber: ['索書號', '索书号', '索書號碼', '請求番号', '请求番号', 'callnumber', 'call no', 'callno', '書號', '书号', '分類號', '分类号'],
  url: ['館藏url', '馆藏url', '館藏鏈接', '馆藏链接', 'url', '链接', '連結', 'uri', '館藏'],
  category: ['類目', '类目', '分類', '分类', 'category', '部類', '部类'],
  author: ['撰者', '著者', '作者', '編者', '编者', 'author', 'creator'],
  edition: ['版本', '刊本', '版本項', '版本项', 'edition'],
  format: ['版式', '行款', 'format', 'layout'],
  volume: ['卷數', '卷数', '函册', '册数', 'volume', 'volumes'],
  notes: ['附註', '附注', '備註', '备注', 'note', 'notes', '說明', '说明'],
  publisher: ['出版', '出版者', '刊行者', 'publisher'],
  year: ['刊年', '出版年', 'year', '年代'],
  holding: ['館藏', '馆藏', '收藏', '藏書', '藏书', 'holding'],
};

function headerKeyScore(text, keys) {
  const s = skeleton(text);
  if (!s) return 0;
  let best = 0;
  for (const k of keys) {
    const kk = skeleton(k);
    if (!kk) continue;
    if (s === kk) best = Math.max(best, 10);
    else if (s.includes(kk)) best = Math.max(best, 6);
    else if (kk.length >= 2 && s.includes(kk.slice(0, 2))) best = Math.max(best, 2);
  }
  return best;
}

/**
 * 表头行识别：返回 { row, score, colMap }。
 * 编目表常常第一行是总标题、第二行才是列名，因此只扫前 40 行。
 */
export function detectHeaderRow(rows, maxScan = 40) {
  let best = { row: -1, score: -1, colMap: {} };
  const n = Math.min(rows.length, maxScan);
  for (let r = 0; r < n; r++) {
    const row = rows[r] || [];
    const colMap = {};
    let score = 0;
    let hits = 0;
    for (let c = 0; c < row.length; c++) {
      const text = normalizeText(row[c]);
      if (!text) continue;
      let bestKey = '';
      let bestScore = 0;
      for (const [key, keys] of Object.entries(FIELD_KEYS)) {
        const sc = headerKeyScore(text, keys);
        if (sc > bestScore) { bestScore = sc; bestKey = key; }
      }
      if (bestKey && bestScore >= 6) {
        if (!(bestKey in colMap)) colMap[bestKey] = c;
        score += bestScore;
        hits++;
      }
    }
    // 命中字段越多越像表头；同样命中数取更靠上的行
    const total = hits * 1000 + score;
    if (total > best.score) best = { row: r, score: total, colMap };
  }
  return best;
}

/** 识别表头并返回列号（0 基） */
export function detectCatalogColumns(rows, headerRow) {
  const row = (rows && rows[headerRow]) || [];
  const mapping = {};
  for (let c = 0; c < row.length; c++) {
    const text = normalizeText(row[c]);
    if (!text) continue;
    let bestKey = '';
    let bestScore = 0;
    for (const [key, keys] of Object.entries(FIELD_KEYS)) {
      const sc = headerKeyScore(text, keys);
      if (sc > bestScore) { bestScore = sc; bestKey = key; }
    }
    if (bestKey && bestScore >= 6 && !(bestKey in mapping)) mapping[bestKey] = c;
  }
  // 没有 URL 列时，再扫所有数据，找含 digital.archives.go.jp 的列
  if (mapping.url == null && rows.length > headerRow + 1) {
    for (let c = 0; c < (rows[headerRow] || []).length; c++) {
      for (let r = headerRow + 1; r < Math.min(rows.length, headerRow + 15); r++) {
        if (/digital\.archives\.go\.jp\/(?:fonds|file|item)\//i.test(String((rows[r] || [])[c] || ''))) {
          mapping.url = c;
          break;
        }
      }
      if (mapping.url != null) break;
    }
  }
  return mapping;
}

/** 首个数据行：跳过「示例 / 例 / 示例行」 */
export function firstDataRow(rows, headerRow) {
  let r = headerRow + 1;
  while (r < rows.length) {
    const first = skeleton((rows[r] || [])[0]);
    if (first === '示例' || first === '示例行' || first === '例' || first === '例子') { r++; continue; }
    const hasAny = (rows[r] || []).some((v) => normalizeText(v));
    if (!hasAny) { r++; continue; }
    break;
  }
  return r;
}

/** 由表格行生成记录（保留原始行号、原始单元格） */
export function buildEntries(rows, headerRow, mapping, sheetIndex = 0) {
  const headers = (rows[headerRow] || []).map((h) => normalizeText(h));
  const start = firstDataRow(rows, headerRow);
  const entries = [];
  for (let r = start; r < rows.length; r++) {
    const row = rows[r] || [];
    const values = {};
    for (const [key, col] of Object.entries(mapping)) values[key] = String(row[col] == null ? '' : row[col]);
    // 只按「书名 / 索书号 / 馆藏 URL」判断有效数据行；
    // 空白模板常见 100 行只有序号，不能当成 100 条待审书目。
    const hasKey = ['title', 'callNumber', 'url'].some((k) => values[k] && values[k].trim());
    if (!hasKey) continue;
    entries.push({
      id: 'r' + r,
      sheetIndex,
      rowIndex: r,
      headers,
      cells: row.map((v) => (v == null ? '' : String(v))),
      values: { ...values },
    });
  }
  return { headers, startRow: start, entries };
}

// ---------------------------------------------------------------- 匹配打分

function fieldValue(item, label) {
  const f = (item && item.fields || []).find((x) => skeleton(x.label) === skeleton(label));
  return f ? String(f.value || '') : '';
}

/** 从检索条目里取所有可用于比对的字段文本 */
export function itemTexts(item) {
  if (!item) return { title: '', callNumber: '', author: '', edition: '', all: '' };
  const title = normalizeText(item.title || '');
  const callNumber = [fieldValue(item, '請求番号'), fieldValue(item, '請求番號'), fieldValue(item, '参照コード')].filter(Boolean).join(' ');
  const author = [fieldValue(item, '作成者'), fieldValue(item, '著者'), fieldValue(item, '編者'), fieldValue(item, '関連事項')].filter(Boolean).join(' ');
  const edition = [fieldValue(item, '作成年'), fieldValue(item, '年度'), fieldValue(item, '関連事項')].filter(Boolean).join(' ');
  const all = [title, callNumber, author, edition, (item.hierarchy || []).map((h) => h.title).join(' ')]
    .filter(Boolean).join(' ');
  return { title, callNumber, author, edition, all };
}

/**
 * 单条检索结果与编目条目的匹配分（0..100）
 * 权重：标题 72 / 索书号·請求番号 18 / 著者 6 / 层级 4
 */
export function scoreItem(entry, item) {
  const v = (entry && entry.values) || {};
  const it = itemTexts(item);
  let score = 0;
  const reasons = [];

  const title = normalizeText(v.title || '');
  if (title && it.title) {
    const sim = similarity(title, it.title);
    score += 72 * sim;
    if (sim >= 0.98) reasons.push('书名一致');
    else if (sim >= 0.72) reasons.push('书名相近');
  }

  const call = skeleton(v.callNumber || '');
  if (call && it.callNumber) {
    const sim = similarity(call, it.callNumber);
    score += 18 * sim;
    if (sim >= 0.8) reasons.push('索书号吻合');
  }

  const author = skeleton(v.author || '');
  if (author && it.author) {
    const sim = similarity(author, it.author);
    score += 6 * Math.max(0, sim);
    if (sim >= 0.6) reasons.push('著者相近');
  }

  // 有图像资源的簿册优先（不改变分数主体，只加 0..4）
  if (item && item.level === 'file') score += 2;
  if (item && item.hasImage) score += 2;

  const conf = Math.max(0, Math.min(100, Math.round(score)));
  return { score: conf, reasons };
}

/** 搜索结果重排：返回带 score 的副本（不修改原数组） */
export function rankResults(entry, items, limit = 20) {
  return (items || [])
    .map((item) => ({ item, ...scoreItem(entry, item) }))
    .sort((a, b) => b.score - a.score || String(a.item.title).localeCompare(String(b.item.title)))
    .slice(0, limit);
}

/** 匹配阈值：>=70 自动确认；45..69 需要人工确认；<45 视为未匹配 */
export function matchLevel(score) {
  const n = Number(score) || 0;
  if (n >= 70) return 'high';
  if (n >= 45) return 'medium';
  return 'low';
}

// ---------------------------------------------------------------- 批量文本

/**
 * 解析批量录入文本。支持：
 *   · 每行 1~3 列：书名 [Tab] 索书号 [Tab] URL
 *   · 逗号 / 全角逗号分隔
 *   · 首行列名（书名/索书号/URL 等）自动跳过
 * 返回 [{title,callNumber,url,raw,line}]
 */
export function parseBatchText(text) {
  const lines = String(text == null ? '' : text).replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let headerSkipped = false;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].trim();
    if (!raw || raw.startsWith('#')) continue;
    let cols;
    if (raw.includes('\t')) cols = raw.split('\t').map((x) => x.trim());
    else if (raw.includes('\u3000')) cols = raw.split('\u3000').map((x) => x.trim());
    else if (raw.includes(',')) cols = raw.split(',').map((x) => x.trim());
    else if (raw.includes('，')) cols = raw.split('，').map((x) => x.trim());
    else cols = [raw];

    // 首行表头识别
    if (!headerSkipped && out.length === 0) {
      const joined = cols.join(' ');
      if (/^(書名|书名|title|索書號|索书号|url|馆藏|館藏)/i.test(joined) && cols.length <= 3) {
        headerSkipped = true;
        continue;
      }
    }

    let title = '';
    let callNumber = '';
    let url = '';
    for (const c of cols) {
      if (/^https?:\/\//i.test(c) || /digital\.archives\.go\.jp/i.test(c)) { url = c; continue; }
      // 索书号：含数字/半角点/短横，且不像书名（不含较多汉字）
      if (!callNumber && /^[A-Za-z0-9０-９.．·\-—_/（）()]+$/.test(c)) { callNumber = c; continue; }
      if (!title) { title = c; continue; }
      if (!callNumber) { callNumber = c; continue; }
      if (!url && /^https?:/i.test(c)) url = c;
    }
    if (!title && !callNumber && !url) continue;
    out.push({ title, callNumber, url, raw, line: i + 1 });
  }
  return out;
}

/** 由 URL 判断馆藏记录层级 */
export function parseNajRef(url) {
  const m = String(url || '').match(/digital\.archives\.go\.jp\/(fonds|file|item)\/(\d+)/i);
  if (!m) return null;
  return { level: m[1], id: m[2], url: 'https://www.digital.archives.go.jp/' + m[1] + '/' + m[2] };
}

/** 批次进度文案 */
export function progressText(done, total, failed = 0) {
  const n = Math.max(0, Number(total) || 0);
  const d = Math.max(0, Math.min(n, Number(done) || 0));
  const f = Math.max(0, Number(failed) || 0);
  return '已匹配 ' + d + ' / ' + n + (f ? '（失败 ' + f + '）' : '');
}

/** 文件名简写 */
export function shortName(name, max = 26) {
  const s = String(name || '');
  if (s.length <= max) return s;
  const ext = (s.match(/\.[^.]+$/) || [''])[0];
  return s.slice(0, Math.max(4, max - ext.length - 1)) + '…' + ext;
}

/** 安全 HTML 转义（UI 共用） */
export function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

/** 把搜索结果字段压成少量可读行 */
export function itemSummary(item) {
  const fields = (item && item.fields) || [];
  const get = (label) => fields.find((f) => skeleton(f.label) === skeleton(label));
  const ref = get('請求番号') || get('請求番號');
  const inst = get('移管元機関等');
  const qty = get('数量');
  return [
    ref ? '請求番号：' + ref.value : '',
    inst ? '移管元機関：' + inst.value : '',
    qty ? '数量：' + qty.value : '',
    (item && item.hierarchy || []).map((h) => h.title).filter(Boolean).join(' ＞ '),
  ].filter(Boolean);
}
