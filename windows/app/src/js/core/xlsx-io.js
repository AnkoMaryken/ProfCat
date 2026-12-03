// ================================================
// core/xlsx-io.js — 零依赖 XLSX 保留样式读写（浏览器 / Node / Tauri WebView2 通用）
// ================================================
// 设计目标：
//   · 只用原生 ES Module + vendored fflate，不依赖 DOM / Node API；
//   · 读取时解析 workbook.xml + rels 得到真实 sheet 顺序，解析 sharedStrings
//     （含 rich text <r><t>）与单元格类型 s / inlineStr / str / b / n / e；
//   · 回写时只替换目标 sheet 的 XML 文本里被点名的单元格：
//       其余行、合并单元格、列宽行高、打印设置、图片、条件格式、sharedStrings
//       以及其它 zip 条目全部按原内容保留；目标单元格原有 s= 样式保留，
//       值改为 inlineStr(<is><t>)，并清掉旧的 <v>/<f>/<is>。
//   · 所有 XML 文本均做正确转义；Excel/openpyxl 可直接打开输出。
//
// 说明 / 限制：
//   · 日期不做本地化，读到的是单元格原始 <v> 文本（Excel serial）；
//   · 修改单元格后不更新 calcChain / dimension（Excel 打开会自动重算，二者非权威）；
//   · 只支持 .xlsx（OOXML），不支持旧版 .xls；不支持加密工作簿；
//   · sheetIndex 以 readXlsx() 返回的 sheets 顺序为准（只含 worksheet，跳过 chartsheet）。
// ================================================
import { unzipSync, zipSync } from '../vendor/fflate.js';

const utf8Decoder = new TextDecoder('utf-8');

// ---------------------------------------------------------------------------
// 基础工具：字节 / XML 文本 / 实体
// ---------------------------------------------------------------------------

function toUint8(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (input && ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  throw new TypeError('readXlsx/patchXlsx 需要 ArrayBuffer 或 Uint8Array');
}

function decodeXmlPart(bytes) {
  if (!bytes || !bytes.length) return { text: '', encoding: 'utf-8', bom: false };
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return { text: utf8Decoder.decode(bytes), encoding: 'utf-8', bom: true };
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return { text: new TextDecoder('utf-16le').decode(bytes), encoding: 'utf-16le', bom: true };
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return { text: new TextDecoder('utf-16be').decode(bytes), encoding: 'utf-16be', bom: true };
  }
  return { text: utf8Decoder.decode(bytes), encoding: 'utf-8', bom: false };
}

function encodeXmlPart(text, info) {
  if (info && info.encoding === 'utf-16le') {
    const out = new Uint8Array(2 + text.length * 2);
    out[0] = 0xff; out[1] = 0xfe;
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      out[2 + i * 2] = c & 0xff;
      out[3 + i * 2] = c >> 8;
    }
    return out;
  }
  if (info && info.encoding === 'utf-16be') {
    const out = new Uint8Array(2 + text.length * 2);
    out[0] = 0xfe; out[1] = 0xff;
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      out[2 + i * 2] = c >> 8;
      out[3 + i * 2] = c & 0xff;
    }
    return out;
  }
  const body = new TextEncoder().encode(text);
  if (!info || !info.bom) return body;
  const out = new Uint8Array(body.length + 3);
  out[0] = 0xef; out[1] = 0xbb; out[2] = 0xbf;
  out.set(body, 3);
  return out;
}

const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0',
};

function decodeXmlEntities(s) {
  if (typeof s !== 'string' || s.indexOf('&') < 0) return s;
  return s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[A-Za-z][A-Za-z0-9]*);/g, (m, g) => {
    if (g.charAt(0) === '#') {
      const cp = g.charAt(1) === 'x' || g.charAt(1) === 'X'
        ? parseInt(g.slice(2), 16)
        : parseInt(g.slice(1), 10);
      try {
        return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
      } catch {
        return m;
      }
    }
    return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, g) ? NAMED_ENTITIES[g] : m;
  });
}

// OOXML 的 _xHHHH_ 控制字符转义（\r 常被写作 _x000D_；字面 "_xHHHH_" 用 _x005F_ 保护）
function decodeXlEscapes(s) {
  if (typeof s !== 'string' || s.indexOf('_x') < 0) return s;
  return s.replace(/_x005F_|_x([0-9A-Fa-f]{4})_/g, (m, hex) => (
    hex ? String.fromCharCode(parseInt(hex, 16)) : '_'
  ));
}

function encodeXlEscapes(s) {
  return String(s == null ? '' : s)
    .replace(/_x([0-9A-Fa-f]{4})_/g, '_x005F_x$1_')
    .replace(/\r/g, '_x000D_')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, (ch) => (
      '_x' + ('000' + ch.charCodeAt(0).toString(16).toUpperCase()).slice(-4) + '_'
    ));
}

function xmlEscapeText(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 从开始标签里取属性值；属性名可带命名空间前缀（如 r:id）。 */
function getAttr(tag, name) {
  if (!tag) return null;
  const re = new RegExp('(?:\\s|^)' + escapeRegExp(name) + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\')');
  const m = re.exec(tag);
  if (!m) return null;
  return decodeXmlEntities(m[1] != null ? m[1] : m[2]);
}

function dirname(p) {
  const i = p.lastIndexOf('/');
  return i < 0 ? '' : p.slice(0, i);
}

function basename(p) {
  const i = p.lastIndexOf('/');
  return i < 0 ? p : p.slice(i + 1);
}

function resolvePartPath(baseDir, target) {
  let t = String(target || '');
  if (!t || t.charAt(0) === '#') return '';
  t = t.replace(/\\/g, '/');
  if (t.charAt(0) === '/') {
    t = t.slice(1);
  } else if (baseDir) {
    t = baseDir + '/' + t;
  }
  const parts = t.split('/');
  const out = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return out.join('/');
}

// ---------------------------------------------------------------------------
// ZIP 条目访问
// ---------------------------------------------------------------------------

function normalizeEntryName(name) {
  return String(name || '').replace(/\\/g, '/').replace(/^\/+/, '');
}

function makeEntryIndex(files) {
  const index = new Map();
  for (const name of Object.keys(files)) index.set(normalizeEntryName(name), name);
  return index;
}

function getEntry(files, index, name) {
  const norm = normalizeEntryName(name);
  if (Object.prototype.hasOwnProperty.call(files, norm)) return files[norm];
  const actual = index.get(norm);
  return actual == null ? undefined : files[actual];
}

// ---------------------------------------------------------------------------
// workbook / rels / sharedStrings 解析
// ---------------------------------------------------------------------------

function parseRelationships(bytes) {
  const rels = { byId: new Map(), list: [] };
  if (!bytes) return rels;
  const text = decodeXmlPart(bytes).text;
  const re = /<((?:\w+:)?)Relationship\b([^>]*?)(?:\/>|>[\s\S]*?<\/\1Relationship>)/g;
  let m;
  while ((m = re.exec(text))) {
    const tag = '<Relationship' + m[2] + '>';
    const rel = {
      id: getAttr(tag, 'Id') || '',
      type: getAttr(tag, 'Type') || '',
      target: getAttr(tag, 'Target') || '',
      targetMode: getAttr(tag, 'TargetMode') || '',
    };
    rels.list.push(rel);
    if (rel.id) rels.byId.set(rel.id, rel);
  }
  return rels;
}

function findWorkbookPath(files, index) {
  const rootRels = getEntry(files, index, '_rels/.rels');
  if (rootRels) {
    const rels = parseRelationships(rootRels);
    for (const rel of rels.list) {
      if (/\/officeDocument$/.test(rel.type) && rel.target) {
        const p = resolvePartPath('', rel.target);
        if (getEntry(files, index, p)) return p;
      }
    }
  }
  for (const candidate of ['xl/workbook.xml', 'workbook.xml']) {
    if (getEntry(files, index, candidate)) return candidate;
  }
  throw new Error('不是有效的 .xlsx：找不到 workbook.xml');
}

/** 解析 workbook.xml 的 <sheets>，保持工作表（含隐藏表）的声明顺序。 */
function parseWorkbookSheetDefs(workbookXml) {
  const blockRe = /<((?:\w+:)?)sheets\b[^>]*>([\s\S]*?)<\/\1sheets>/;
  const block = blockRe.exec(workbookXml);
  if (!block) return [];
  const defs = [];
  const re = /<((?:\w+:)?)sheet\b([^>]*?)(?:\/>|>[\s\S]*?<\/\1sheet>)/g;
  const body = block[2];
  let m;
  while ((m = re.exec(body))) {
    const tag = '<sheet' + m[2] + '>';
    defs.push({
      name: getAttr(tag, 'name') || ('Sheet' + (defs.length + 1)),
      sheetId: getAttr(tag, 'sheetId') || '',
      rid: getAttr(tag, 'r:id') || getAttr(tag, 'relationshipId') || '',
      state: getAttr(tag, 'state') || '',
    });
  }
  return defs;
}

function parseActiveTab(workbookXml) {
  const re = /<((?:\w+:)?)workbookView\b[^>]*>/g;
  let m;
  while ((m = re.exec(workbookXml))) {
    const v = getAttr(m[0], 'activeTab');
    if (v != null && /^\d+$/.test(v)) return parseInt(v, 10);
  }
  return 0;
}

function extractTextRuns(xml) {
  if (!xml) return '';
  const clean = String(xml).replace(/<((?:\w+:)?)rPh\b[\s\S]*?<\/\1rPh>/g, '');
  const re = /<((?:\w+:)?)t\b[^>]*>([\s\S]*?)<\/\1t>/g;
  let out = '';
  let m;
  while ((m = re.exec(clean))) out += decodeXmlEntities(m[2]);
  return out;
}

function parseSharedStrings(bytes) {
  if (!bytes) return [];
  const text = decodeXmlPart(bytes).text;
  const out = [];
  const re = /<((?:\w+:)?)si\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\1si>)/g;
  let m;
  while ((m = re.exec(text))) out.push(extractTextRuns(m[3] || ''));
  return out;
}

/**
 * 统一装载 workbook 结构：book 路径、rels、worksheet 列表（按 workbook 顺序）。
 * readXlsx 与 patchXlsx 共用，保证 sheetIndex 完全一致。
 */
function loadWorkbook(files, index) {
  const workbookPath = findWorkbookPath(files, index);
  const workbookBytes = getEntry(files, index, workbookPath);
  const workbookInfo = decodeXmlPart(workbookBytes);
  const workbookXml = workbookInfo.text;
  const wbDir = dirname(workbookPath);
  const relsPath = (wbDir ? wbDir + '/' : '') + '_rels/' + basename(workbookPath) + '.rels';
  const rels = parseRelationships(getEntry(files, index, relsPath));

  const defs = parseWorkbookSheetDefs(workbookXml);
  const sheets = [];
  for (let i = 0; i < defs.length; i++) {
    const def = defs[i];
    const rel = def.rid ? rels.byId.get(def.rid) : null;
    const isWorksheet = rel ? /\/worksheet$/.test(rel.type) : true;
    if (!isWorksheet) continue; // chartsheet / dialogsheet 不参与表格读写
    const path = rel && rel.target
      ? resolvePartPath(wbDir, rel.target)
      : resolvePartPath(wbDir, 'worksheets/sheet' + (i + 1) + '.xml');
    sheets.push({
      index: sheets.length,
      name: def.name,
      state: def.state,
      path,
      relId: def.rid,
    });
  }
  return { workbookPath, workbookInfo, workbookXml, rels, sheets };
}

function findRelatedTarget(rels, baseDir, typeSuffix) {
  for (const rel of rels.list) {
    if (rel.type && rel.type.endsWith(typeSuffix) && rel.target) {
      return resolvePartPath(baseDir, rel.target);
    }
  }
  return '';
}

// ---------------------------------------------------------------------------
// 工作表读取
// ---------------------------------------------------------------------------

function colToLetters(col) {
  let n = col + 1;
  let s = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    s = String.fromCharCode(65 + rem) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

function parseCellRef(ref) {
  const m = /^\$?([A-Za-z]{1,3})\$?([0-9]+)$/.exec(String(ref || '').trim());
  if (!m) return null;
  let col = 0;
  const letters = m[1].toUpperCase();
  for (let i = 0; i < letters.length; i++) col = col * 26 + (letters.charCodeAt(i) - 64);
  const row = parseInt(m[2], 10);
  if (!(row >= 1)) return null;
  return { row: row - 1, col: col - 1 };
}

function findSheetDataRange(xml) {
  const re = /<((?:\w+:)?)sheetData\b[^>]*>/;
  const m = re.exec(xml);
  if (!m) {
    return {
      prefix: '', start: -1, end: -1, content: '', selfClosing: false, openTag: '',
    };
  }
  const prefix = m[1] || '';
  const openTag = m[0];
  const selfClosing = /\/>$/.test(openTag);
  const start = m.index + openTag.length;
  if (selfClosing) {
    return {
      prefix, start, end: start, content: '', selfClosing: true, openTag,
    };
  }
  const closeTag = '</' + prefix + 'sheetData>';
  const end = xml.indexOf(closeTag, start);
  if (end < 0) throw new Error('sheetData 未闭合，文件可能已损坏');
  return {
    prefix, start, end, content: xml.slice(start, end), selfClosing: false, openTag,
  };
}

function findCellTagStart(content, from, prefix) {
  const open = '<' + prefix + 'c';
  let idx = content.lastIndexOf(open, from);
  while (idx >= 0) {
    const ch = content.charAt(idx + open.length);
    if (ch === '' || ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '>' || ch === '/') {
      return idx;
    }
    idx = content.lastIndexOf(open, idx - 1);
  }
  return -1;
}

/** 读取一张工作表：只扫描真正带值的 <v>/<is>，避免被海量「有样式无值」空单元格拖慢。 */
function parseSheetRows(xml, sharedStrings) {
  const sd = findSheetDataRange(xml);
  if (!sd.content) return { rows: [], rowCount: 0, colCount: 0 };

  const { prefix, content } = sd;
  const rowOpen = '<' + prefix + 'row';
  const events = [];
  let m;

  const vRe = /<((?:\w+:)?)v\b[^>]*>([\s\S]*?)<\/\1v>/g;
  while ((m = vRe.exec(content))) events.push({ index: m.index, kind: 'v', raw: m[2] });
  const isRe = /<((?:\w+:)?)is\b[^>]*>([\s\S]*?)<\/\1is>/g;
  while ((m = isRe.exec(content))) events.push({ index: m.index, kind: 'is', raw: m[2] });
  if (!events.length) return { rows: [], rowCount: 0, colCount: 0 };
  events.sort((a, b) => a.index - b.index);

  const byRow = new Map();
  let maxRow = -1;
  let maxCol = -1;
  let prevRow = 0;

  for (const ev of events) {
    const cellStart = findCellTagStart(content, ev.index, prefix);
    if (cellStart < 0) continue;
    const tagEnd = content.indexOf('>', cellStart);
    if (tagEnd < 0) continue;
    const openTag = content.slice(cellStart, tagEnd + 1);

    let row;
    let col;
    const ref = getAttr(openTag, 'r');
    if (ref) {
      const rc = parseCellRef(ref);
      if (!rc) continue;
      row = rc.row;
      col = rc.col;
    } else {
      // 极少数文件省略 r=：按所在行 + 行内顺序推断。
      const rowStart = content.lastIndexOf(rowOpen, cellStart);
      if (rowStart < 0) continue;
      const rowTagEnd = content.indexOf('>', rowStart);
      if (rowTagEnd < 0 || rowTagEnd > cellStart) continue;
      const rowTag = content.slice(rowStart, rowTagEnd + 1);
      const rowAttr = getAttr(rowTag, 'r');
      row = rowAttr != null ? parseInt(rowAttr, 10) - 1 : prevRow;
      const rowSlice = content.slice(rowStart, cellStart);
      const cellRe = new RegExp('<' + escapeRegExp(prefix) + 'c(?=[\\s>/])', 'g');
      const found = rowSlice.match(cellRe);
      col = found ? found.length : 0;
    }
    if (!(row >= 0) || !(col >= 0)) continue;
    prevRow = row;

    const t = getAttr(openTag, 't') || '';
    let value = '';
    if (ev.kind === 'is') {
      value = decodeXlEscapes(extractTextRuns(ev.raw));
    } else if (t === 's') {
      const si = parseInt(String(ev.raw).trim(), 10);
      value = si >= 0 && si < sharedStrings.length ? sharedStrings[si] : '';
      value = decodeXlEscapes(value);
    } else if (t === 'b') {
      const b = String(ev.raw).trim();
      value = b === '1' ? 'TRUE' : (b === '0' ? 'FALSE' : '');
    } else if (t === 'inlineStr') {
      value = decodeXlEscapes(extractTextRuns(ev.raw));
    } else {
      // n / str / e / 无 t：保留 <v> 原始文本（数字不经过 JS 浮点）
      value = decodeXlEscapes(decodeXmlEntities(ev.raw));
    }
    if (value === '') continue;

    let rowMap = byRow.get(row);
    if (!rowMap) {
      rowMap = new Map();
      byRow.set(row, rowMap);
    }
    rowMap.set(col, value);
    if (row > maxRow) maxRow = row;
    if (col > maxCol) maxCol = col;
  }

  if (maxRow < 0 || maxCol < 0) return { rows: [], rowCount: 0, colCount: 0 };
  const rowCount = maxRow + 1;
  const colCount = maxCol + 1;
  const rows = new Array(rowCount);
  for (let r = 0; r < rowCount; r++) rows[r] = new Array(colCount).fill('');
  for (const [r, rowMap] of byRow) {
    const target = rows[r];
    for (const [c, v] of rowMap) target[c] = v;
  }
  return { rows, rowCount, colCount };
}

// ---------------------------------------------------------------------------
// 表头识别
// ---------------------------------------------------------------------------

// 列识别别名（繁体 / 简体 / 日文 / 英文混用；匹配时会去空白、去前导 * 并转小写）
const FIELD_ALIASES = {
  title: ['書名', '书名', '題名', '题名', '正題名', '正题名', '正書名', '正书名', '書名/題名',
    '书名/题名', '卷端題名', '卷端题名', 'title', 'book title', '書名/著者'],
  callNumber: ['索書號', '索书号', '索書號/請求番號', '請求番号', '請求番號', '请求番号', '請求記号',
    '请求记号', 'callNumber', 'call number', 'callno', 'call no', 'shelfmark', 'shelf mark',
    'shelfmark number', '書號', '书号', '索書號/書號'],
  url: ['url', 'uri', '網址', '网址', '链接', '鏈接', '連結', '链接地址', '連結地址', '馆藏', '館藏',
    '馆藏链接', '館藏鏈接', '館藏URL', '館藏 url', '全文链接', '全文鏈接', '影印本链接', '書影链接',
    'image url', 'iiif url'],
  category: ['類目', '类目', '分類', '分类', '類別', '类别', '部類', '部类', '四部類目', '四部类目',
    'category', 'class', '分類號', '分类号'],
  serial: ['序號', '序号', '序次', '編號', '编号', '序碼', '序码', 'no', 'no.', '#', 'serial',
    'serial number', 'item no', 'item no.'],
  author: ['撰者', '著者', '作者', '撰人', '著者/撰者', '撰者/著者', '编著者', '編著者', '编撰者',
    '編撰者', '〔撰者時代〕撰（編輯修）者', 'author', 'creator', '著者名'],
  edition: ['版本', '版次', '版本項', '版本项', '刊刻', '出版項', '出版项', 'edition', 'version',
    'impression'],
  format: ['版式', '行款', '版式行款', '形態', '形态', '裝幀', '装帧', 'format', 'layout',
    '行款版式'],
  volume: ['卷數', '卷数', '卷次', '卷冊', '卷册', 'volume', 'vol', 'vol.', '卷數/冊數', '卷数/册数'],
  notes: ['附註', '附注', '備註', '备注', '注記', '注记', '附錄', '附録', '說明', '说明', '備考',
    '备考', 'notes', 'note', 'remark', 'remarks', '附註/備註', '附注/备注'],
};

const FIELD_KEYS = Object.keys(FIELD_ALIASES);
const FIELD_PRIORITY = {
  title: 0, callNumber: 1, category: 2, author: 3, serial: 4,
  edition: 5, format: 6, volume: 7, url: 8, notes: 9,
};

function normalizeHeaderText(v) {
  let s = String(v == null ? '' : v);
  try {
    s = s.normalize('NFKC');
  } catch {
    /* 老环境没有 normalize 时忽略 */
  }
  s = s.replace(/^\uFEFF/, '').replace(/[\s\u3000]+/g, '').trim();
  s = s.replace(/^[*＊※#＃·•]+/u, '');
  return s.toLowerCase();
}

const NORMALIZED_ALIASES = {};
for (const key of FIELD_KEYS) {
  NORMALIZED_ALIASES[key] = FIELD_ALIASES[key]
    .map((a) => normalizeHeaderText(a))
    .filter(Boolean);
}

function aliasScore(header, alias) {
  if (!header || !alias) return 0;
  if (header === alias) return 3;
  if (alias.length <= 1) return 0; // 单字别名只认完全相等，避免「序」「卷」误伤
  if (/^[\x20-\x7e]+$/.test(alias)) {
    if (header.startsWith(alias)) {
      const next = header.charAt(alias.length);
      if (!/[a-z0-9]/.test(next)) return 2;
    }
    const idx = header.indexOf(alias);
    if (idx >= 0) {
      const before = header.charAt(idx - 1);
      const after = header.charAt(idx + alias.length);
      if (!/[a-z0-9]/.test(before) && !/[a-z0-9]/.test(after)) return 1;
    }
    return 0;
  }
  if (header.startsWith(alias)) return 2;
  if (header.includes(alias)) return 1;
  return 0;
}

/** 内部：给一行表头打分并返回 { mapping, score }。 */
function detectColumnsInternal(headerRow) {
  const headers = Array.from(headerRow || [], (v) => normalizeHeaderText(v));
  const candidates = [];
  for (const key of FIELD_KEYS) {
    for (let col = 0; col < headers.length; col++) {
      const h = headers[col];
      if (!h) continue;
      let best = 0;
      for (const alias of NORMALIZED_ALIASES[key]) {
        const s = aliasScore(h, alias);
        if (s > best) best = s;
        if (best === 3) break;
      }
      if (best > 0) candidates.push({ key, col, weight: best });
    }
  }
  candidates.sort((a, b) => (
    b.weight - a.weight
    || FIELD_PRIORITY[a.key] - FIELD_PRIORITY[b.key]
    || a.col - b.col
  ));
  const mapping = {};
  const usedCols = new Set();
  for (const c of candidates) {
    if (Object.prototype.hasOwnProperty.call(mapping, c.key)) continue;
    if (usedCols.has(c.col)) continue;
    mapping[c.key] = c.col;
    usedCols.add(c.col);
  }
  let score = 0;
  for (const key of Object.keys(mapping)) {
    const c = candidates.find((x) => x.key === key && x.col === mapping[key]);
    if (c) score += c.weight;
  }
  return { mapping, score };
}

/**
 * 识别常见编目表头。
 * @param {string[][]} rows
 * @param {number} headerRow 0-based
 * @returns {{title:number,callNumber:number,url:number,category:number,serial:number,
 *            author:number,edition:number,format:number,volume:number,notes:number,
 *            mapping:Object<string,number>}}
 */
export function detectCatalogColumns(rows, headerRow) {
  const header = Array.isArray(rows) && headerRow >= 0 && headerRow < rows.length ? rows[headerRow] : [];
  const { mapping } = detectColumnsInternal(header);
  const out = {};
  for (const key of FIELD_KEYS) out[key] = Object.prototype.hasOwnProperty.call(mapping, key) ? mapping[key] : -1;
  out.mapping = mapping;
  return out;
}

// ---------------------------------------------------------------------------
// readXlsx
// ---------------------------------------------------------------------------

function collectHeaderCandidates(sheets) {
  const out = [];
  for (const sheet of sheets) {
    const limit = Math.min(sheet.rows.length, 30);
    for (let r = 0; r < limit; r++) {
      const { mapping, score } = detectColumnsInternal(sheet.rows[r] || []);
      if (mapping.title == null || mapping.title < 0) continue;
      if (score < 6) continue;
      out.push({
        sheetIndex: sheet.index,
        row: r,
        colMap: { ...mapping },
        score,
      });
    }
  }
  out.sort((a, b) => (b.score - a.score) || (a.sheetIndex - b.sheetIndex) || (a.row - b.row));
  return out.slice(0, 10);
}

/**
 * 读取 .xlsx（只解析显示文本，保留数字原始文本；日期不转换）。
 * @param {ArrayBuffer|Uint8Array} arrayBuffer
 */
export function readXlsx(arrayBuffer) {
  const bytes = toUint8(arrayBuffer);
  const files = unzipSync(bytes);
  const index = makeEntryIndex(files);
  const book = loadWorkbook(files, index);
  const wbDir = dirname(book.workbookPath);
  const sharedPath = findRelatedTarget(book.rels, wbDir, '/sharedStrings')
    || resolvePartPath(wbDir, 'sharedStrings.xml');
  const sharedStrings = parseSharedStrings(getEntry(files, index, sharedPath));

  const sheets = [];
  for (const def of book.sheets) {
    const sheetBytes = getEntry(files, index, def.path);
    const parsed = sheetBytes
      ? parseSheetRows(decodeXmlPart(sheetBytes).text, sharedStrings)
      : { rows: [], rowCount: 0, colCount: 0 };
    sheets.push({
      name: def.name,
      index: sheets.length,
      rowCount: parsed.rowCount,
      colCount: parsed.colCount,
      rows: parsed.rows,
    });
  }

  let activeSheet = parseActiveTab(book.workbookXml);
  if (!(activeSheet >= 0) || activeSheet >= sheets.length) activeSheet = 0;

  return {
    kind: 'xlsx',
    sheets,
    activeSheet,
    headerCandidates: collectHeaderCandidates(sheets),
    fileCount: Object.keys(files).length,
  };
}

// ---------------------------------------------------------------------------
// patchXlsx
// ---------------------------------------------------------------------------

function buildInlineStrXml(value) {
  const raw = String(value == null ? '' : value);
  const text = xmlEscapeText(encodeXlEscapes(raw));
  const preserve = /^\s|\s$/.test(raw) || /[\r\n\t]/.test(raw);
  return '<is><t' + (preserve ? ' xml:space="preserve"' : '') + '>' + text + '</t></is>';
}

function stripCellTypeAttr(attrs) {
  return String(attrs || '')
    .replace(/(?:^|\s)t\s*=\s*(?:"[^"]*"|'[^']*')/g, '')
    .trim();
}

function buildPatchedCell(prefix, attrsRaw, value) {
  const attrs = stripCellTypeAttr(attrsRaw);
  return '<' + prefix + 'c' + (attrs ? ' ' + attrs : '') + ' t="inlineStr">'
    + buildInlineStrXml(value) + '</' + prefix + 'c>';
}

function buildNewCellXml(prefix, col, rowNum, value) {
  return '<' + prefix + 'c r="' + colToLetters(col) + rowNum + '" t="inlineStr">'
    + buildInlineStrXml(value) + '</' + prefix + 'c>';
}

function buildNewRowXml(prefix, rowNum, cells) {
  const cols = Array.from(cells.keys()).sort((a, b) => a - b);
  let xml = '<' + prefix + 'row r="' + rowNum + '">';
  for (const col of cols) xml += buildNewCellXml(prefix, col, rowNum, cells.get(col));
  xml += '</' + prefix + 'row>';
  return xml;
}

/** 解析 sheetData 内的 <row> 列表；只记录位置，不复制大段字符串。 */
function parseRowSpans(content, prefix) {
  const openRe = new RegExp('<' + escapeRegExp(prefix) + 'row\\b[^>]*>', 'g');
  const rows = [];
  let prevRow = 0;
  let m;
  while ((m = openRe.exec(content))) {
    const start = m.index;
    const openTag = m[0];
    const openEnd = start + openTag.length;
    const selfClosing = /\/>$/.test(openTag);
    let end;
    let innerEnd;
    if (selfClosing) {
      end = openEnd;
      innerEnd = openEnd;
    } else {
      const closeTag = '</' + prefix + 'row>';
      const close = content.indexOf(closeTag, openEnd);
      if (close < 0) throw new Error('row 未闭合，文件可能已损坏');
      end = close + closeTag.length;
      innerEnd = close;
    }
    const rAttr = getAttr(openTag, 'r');
    const rowNum = rAttr != null && /^\d+$/.test(rAttr) ? parseInt(rAttr, 10) : prevRow + 1;
    rows.push({
      rowNum, start, end, openTag, selfClosing, innerStart: openEnd, innerEnd,
    });
    prevRow = rowNum;
    openRe.lastIndex = end;
  }
  return rows;
}

function parseCellSpans(inner, prefix) {
  const openRe = new RegExp('<' + escapeRegExp(prefix) + 'c\\b[^>]*>', 'g');
  const cells = [];
  let prevCol = -1;
  let m;
  while ((m = openRe.exec(inner))) {
    const start = m.index;
    const openTag = m[0];
    const openEnd = start + openTag.length;
    const selfClosing = /\/>$/.test(openTag);
    let end;
    if (selfClosing) {
      end = openEnd;
    } else {
      const closeTag = '</' + prefix + 'c>';
      const close = inner.indexOf(closeTag, openEnd);
      if (close < 0) throw new Error('cell 未闭合，文件可能已损坏');
      end = close + closeTag.length;
    }
    const attrsRaw = openTag.slice(('<'.length + prefix.length + 1), openTag.length - 1)
      .replace(/\/$/, '');
    let col;
    const ref = getAttr(openTag, 'r');
    if (ref) {
      const rc = parseCellRef(ref);
      col = rc ? rc.col : prevCol + 1;
    } else {
      col = prevCol + 1;
    }
    const cell = {
      col, start, end, attrsRaw, selfClosing,
    };
    cells.push(cell);
    prevCol = col;
    openRe.lastIndex = end;
  }
  return cells;
}

function patchRowContent(row, cellsByCol, content, prefix) {
  const inner = row.selfClosing ? '' : content.slice(row.innerStart, row.innerEnd);
  let cells = parseCellSpans(inner, prefix);
  // 行内单元格按引用列升序（正常文件已升序；这里稳定排序以防万一）
  cells = cells.slice().sort((a, b) => a.col - b.col || a.start - b.start);
  const existing = new Set(cells.map((c) => c.col));
  const newCols = Array.from(cellsByCol.keys()).filter((c) => !existing.has(c)).sort((a, b) => a - b);

  let outInner = '';
  let cursor = 0;
  let ni = 0;
  for (const cell of cells) {
    outInner += inner.slice(cursor, cell.start);
    while (ni < newCols.length && newCols[ni] < cell.col) {
      const col = newCols[ni++];
      outInner += buildNewCellXml(prefix, col, row.rowNum, cellsByCol.get(col));
    }
    if (cellsByCol.has(cell.col)) {
      outInner += buildPatchedCell(prefix, cell.attrsRaw, cellsByCol.get(cell.col));
    } else {
      outInner += inner.slice(cell.start, cell.end);
    }
    cursor = cell.end;
  }
  while (ni < newCols.length) {
    const col = newCols[ni++];
    outInner += buildNewCellXml(prefix, col, row.rowNum, cellsByCol.get(col));
  }
  outInner += inner.slice(cursor);

  if (row.selfClosing) {
    const open = row.openTag.replace(/\/>$/, '>');
    return open + outInner + '</' + prefix + 'row>';
  }
  return row.openTag + outInner + '</' + prefix + 'row>';
}

function serializeSheetData(rows, newRows, modifiedRows, content) {
  const insertNums = Array.from(newRows.keys()).sort((a, b) => a - b);
  const pending = insertNums.slice();
  const parts = [];
  let cursor = 0;

  for (const row of rows) {
    while (pending.length && pending[0] < row.rowNum) {
      const n = pending.shift();
      parts.push(content.slice(cursor, row.start));
      parts.push(newRows.get(n));
      cursor = row.start;
    }
    parts.push(content.slice(cursor, row.start));
    parts.push(modifiedRows.has(row.rowNum)
      ? modifiedRows.get(row.rowNum)
      : content.slice(row.start, row.end));
    cursor = row.end;
  }
  while (pending.length) {
    parts.push(newRows.get(pending.shift()));
  }
  parts.push(content.slice(cursor));
  return parts.join('');
}

const TAGS_AFTER_SHEETDATA = [
  'sheetCalcPr', 'sheetProtection', 'protectedRanges', 'scenarios', 'autoFilter',
  'sortState', 'dataConsolidate', 'customSheetViews', 'mergeCells', 'phoneticPr',
  'conditionalFormatting', 'dataValidations', 'hyperlinks', 'printOptions',
  'pageMargins', 'pageSetup', 'headerFooter', 'rowBreaks', 'colBreaks',
  'customProperties', 'cellWatches', 'ignoredErrors', 'smartTags', 'drawing',
  'legacyDrawing', 'legacyDrawingHF', 'picture', 'oleObjects', 'controls',
  'webPublishItems', 'tableParts', 'extLst',
];

function sheetDataInsertPos(xml) {
  let pos = xml.length;
  const afterRe = new RegExp('<((?:\\w+:)?)(?:' + TAGS_AFTER_SHEETDATA.join('|') + ')\\b');
  const m = afterRe.exec(xml);
  if (m) pos = m.index;
  const close = xml.indexOf('</worksheet>');
  if (close >= 0 && close < pos) pos = close;
  return pos;
}

function worksheetPrefix(xml) {
  const m = /<((?:\w+:)?)worksheet\b/.exec(xml);
  return m ? (m[1] || '') : '';
}

/** 对单张 sheet XML 应用一组更新；未涉及的 XML 片段按原字符串拼接。 */
function applyUpdatesToSheetXml(xml, updates) {
  const sd = findSheetDataRange(xml);

  // 分组：行号(1-based) -> 列(0-based) -> 值（同一格后写覆盖先写）
  const updatesByRow = new Map();
  for (const u of updates) {
    const rowNum = u.row + 1;
    let rowMap = updatesByRow.get(rowNum);
    if (!rowMap) {
      rowMap = new Map();
      updatesByRow.set(rowNum, rowMap);
    }
    rowMap.set(u.col, u.value);
  }

  if (sd.start < 0) {
    // 没有 sheetData：新建（极少见，例如空工作表）。
    const prefix = worksheetPrefix(xml);
    const parts = [];
    for (const rowNum of Array.from(updatesByRow.keys()).sort((a, b) => a - b)) {
      parts.push(buildNewRowXml(prefix, rowNum, updatesByRow.get(rowNum)));
    }
    const inserted = '<' + prefix + 'sheetData>' + parts.join('') + '</' + prefix + 'sheetData>';
    const pos = sheetDataInsertPos(xml);
    return xml.slice(0, pos) + inserted + xml.slice(pos);
  }

  if (sd.selfClosing) {
    const parts = [];
    for (const rowNum of Array.from(updatesByRow.keys()).sort((a, b) => a - b)) {
      parts.push(buildNewRowXml(sd.prefix, rowNum, updatesByRow.get(rowNum)));
    }
    const open = sd.openTag.replace(/\/>$/, '>');
    const replacement = open + parts.join('') + '</' + sd.prefix + 'sheetData>';
    const start = sd.start - sd.openTag.length;
    return xml.slice(0, start) + replacement + xml.slice(sd.start);
  }

  const { prefix, content } = sd;
  const rows = parseRowSpans(content, prefix);
  const rowByNum = new Map();
  for (const row of rows) rowByNum.set(row.rowNum, row);

  const modifiedRows = new Map();
  const newRows = new Map();
  for (const [rowNum, cellsByCol] of updatesByRow) {
    const row = rowByNum.get(rowNum);
    if (row) {
      modifiedRows.set(rowNum, patchRowContent(row, cellsByCol, content, prefix));
    } else {
      newRows.set(rowNum, buildNewRowXml(prefix, rowNum, cellsByCol));
    }
  }

  const newContent = serializeSheetData(rows, newRows, modifiedRows, content);
  return xml.slice(0, sd.start) + newContent + xml.slice(sd.end);
}

function normalizeUpdates(updates) {
  if (!Array.isArray(updates)) throw new TypeError('patchXlsx 的 updates 必须是数组');
  return updates.map((u, i) => {
    if (!u || typeof u !== 'object') throw new TypeError('updates[' + i + '] 必须是对象');
    const sheetIndex = u.sheetIndex;
    const row = u.row;
    const col = u.col;
    if (!Number.isInteger(sheetIndex) || sheetIndex < 0) {
      throw new RangeError('updates[' + i + '].sheetIndex 必须是非负整数');
    }
    if (!Number.isInteger(row) || row < 0) {
      throw new RangeError('updates[' + i + '].row 必须是非负整数（0-based）');
    }
    if (!Number.isInteger(col) || col < 0) {
      throw new RangeError('updates[' + i + '].col 必须是非负整数（0-based）');
    }
    return {
      sheetIndex,
      row,
      col,
      value: u.value == null ? '' : String(u.value),
    };
  });
}

/**
 * 只改动目标单元格文本，保留文件其余内容（样式/合并/列宽/图片/条件格式/其他 sheet 等）。
 * @param {ArrayBuffer|Uint8Array} arrayBuffer
 * @param {Array<{sheetIndex:number,row:number,col:number,value:string}>} updates
 * @returns {Uint8Array} 新的 .xlsx 字节
 */
export function patchXlsx(arrayBuffer, updates) {
  const bytes = toUint8(arrayBuffer);
  const normalized = normalizeUpdates(updates);
  const files = unzipSync(bytes);
  const index = makeEntryIndex(files);
  const book = loadWorkbook(files, index);

  const bySheet = new Map();
  for (const u of normalized) {
    if (u.sheetIndex >= book.sheets.length) {
      throw new RangeError('sheetIndex ' + u.sheetIndex + ' 超出工作表数量 ' + book.sheets.length);
    }
    if (!bySheet.has(u.sheetIndex)) bySheet.set(u.sheetIndex, []);
    bySheet.get(u.sheetIndex).push(u);
  }

  for (const [sheetIndex, sheetUpdates] of bySheet) {
    const def = book.sheets[sheetIndex];
    const entryName = index.get(normalizeEntryName(def.path));
    if (entryName == null) throw new Error('找不到工作表文件：' + def.path);
    const info = decodeXmlPart(files[entryName]);
    const patched = applyUpdatesToSheetXml(info.text, sheetUpdates);
    files[entryName] = encodeXmlPart(patched, info);
  }

  return zipSync(files, { level: 6 });
}

// ---------------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------------

/**
 * 解析 CSV 文本（自动去 BOM；支持引号转义、CRLF/LF/CR）。
 * @param {string} text
 * @returns {{kind:'csv',sheets:Array<{name:string,rows:string[][]}>}}
 */
export function readCsv(text) {
  const s = String(text == null ? '' : text).replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s.charAt(i);
    if (inQuotes) {
      if (ch === '"') {
        if (s.charAt(i + 1) === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      if (s.charAt(i + 1) === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return { kind: 'csv', sheets: [{ name: 'CSV', rows }] };
}

/**
 * 生成 CSV：UTF-8 BOM + CRLF，按 RFC4180 转义引号/逗号/换行。
 * @param {Array<Array<any>>} rows
 * @returns {string}
 */
export function writeCsv(rows) {
  const lines = Array.from(rows || [], (row) => {
    if (!Array.isArray(row)) return csvField(row);
    return row.map(csvField).join(',');
  });
  return '\uFEFF' + lines.join('\r\n');
}

function csvField(value) {
  const s = value == null ? '' : String(value);
  if (/[",\r\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
  return s;
}

// ---------------------------------------------------------------------------
// 表头行 -> 对象记录
// ---------------------------------------------------------------------------

const SKIP_FIRST_VALUES = new Set(['示例', '示例行', '例', '示例：', '示例:', '例：', '例:']);

/**
 * 按表头映射把数据行转为对象，供 UI 建立条目。
 * 行选择：headerRow+1 起；跳过首列为「示例/示例行/例」的行；跳过关键列全空的行。
 * @param {string[][]} rows
 * @param {number} headerRow
 * @param {Object<string,number>} mapping  detectCatalogColumns().mapping
 * @returns {{headers:string[],records:Array<{rowIndex:number,values:Object,cells:Object}>}}
 */
export function sheetToObjects(rows, headerRow, mapping) {
  const safeRows = Array.isArray(rows) ? rows : [];
  if (!Number.isInteger(headerRow) || headerRow < 0 || headerRow >= safeRows.length) {
    return { headers: [], records: [] };
  }
  const header = safeRows[headerRow] || [];
  const headers = Array.from(header, (v) => (v == null ? '' : String(v)));
  const entries = Object.entries(mapping || {})
    .filter(([, col]) => Number.isInteger(col) && col >= 0);
  const records = [];
  for (let r = headerRow + 1; r < safeRows.length; r++) {
    const row = safeRows[r] || [];
    if (SKIP_FIRST_VALUES.has(String(row[0] == null ? '' : row[0]).trim())) continue;
    const cells = {};
    const values = {};
    let hasContent = false;
    for (const [key, col] of entries) {
      const raw = row[col] == null ? '' : String(row[col]);
      cells[key] = raw;
      const trimmed = raw.trim();
      values[key] = trimmed;
      if (trimmed !== '') hasContent = true;
    }
    if (entries.length === 0) {
      hasContent = row.some((v) => String(v == null ? '' : v).trim() !== '');
    }
    if (!hasContent) continue;
    records.push({ rowIndex: r, values, cells });
  }
  return { headers, records };
}
