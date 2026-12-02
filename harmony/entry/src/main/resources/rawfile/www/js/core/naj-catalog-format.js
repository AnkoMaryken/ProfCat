// ================================================
// core/naj-catalog-format.js — 内阁文库自动置入信息的 2025 编目细则格式
// ================================================
// 只处理「网站原始字段 → 编目表单预填值」的规范化，不负责用户手改后的校验。
// 依据：《全球漢籍合璧工程境外漢籍編目工作細則（2025.10 修訂，徵求意見稿）》
//   · 所有條目以繁體中文著録；
//   · 索書號據實著録（半角數字/連字號便於排架與表格處理）；
//   · 著者：〔朝代〕姓名 撰/編/輯/修/注……；
//   · 版本：出版年（年號）+ 版本類別，如「清光緒刻本」；
//   · 函册：×函×册；
//   · 類目按經/史/子/集/類叢/新學。
// ================================================
import { normalizeVariants } from './variant-check.js';

/** 全角数字/字母/常见连接号 → 半角（用于索書號等排架号） */
export function toHalfwidth(s) {
  return String(s == null ? '' : s)
    .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
    .replace(/[Ａ-Ｚａ-ｚ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
    .replace(/[－‐‑–—−]/g, '-')
    .replace(/\u3000/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 索書號：去标签、半角数字/连字符、规范异体字 */
export function formatShelf(raw) {
  let s = String(raw == null ? '' : raw).trim();
  s = s.replace(/^(?:請求番号|請求番號|索書號|索书号)\s*[:：]?\s*/, '');
  s = toHalfwidth(s);
  return normalizeVariants(s);
}

/** 「著者:朱熹（宋）」→「〔宋〕朱熹 撰」；「注釈者:郭璞（晋）」→「〔晋〕郭璞 注」 */
export function formatCreator(raw) {
  let s = String(raw == null ? '' : raw).trim();
  if (!s) return '';
  let role = '';
  const i = s.indexOf(':');
  if (i >= 0 && i <= 12) { role = s.slice(0, i).trim(); s = s.slice(i + 1).trim(); }
  const m = s.match(/^(.*?)[（(]([^（）()]+)[）)]\s*$/);
  const name = (m ? m[1] : s).trim();
  const era = m ? m[2].trim() : '';
  const suffixMap = {
    著者: '撰', 撰者: '撰', 編者: '編', 編輯: '編',
    注釈者: '注', 注釈: '注', 注釋者: '注', 校訂: '校', 校訂者: '校',
  };
  let out = (era ? '〔' + era + '〕' : '') + name;
  if (suffixMap[role]) out += ' ' + suffixMap[role];
  else if (role && role !== 'その他' && role !== '其他') out += ' ' + role;
  return normalizeVariants(toHalfwidth(out)).trim();
}

const EDITION_MAP = [
  ['刊本', '刻本'], ['刻本', '刻本'], ['刊刻本', '刻本'],
  ['活字印本', '活字印本'], ['活字本', '活字印本'],
  ['套印本', '套印本'], ['餖版印本', '餖版印本'], ['饾版印本', '餖版印本'],
  ['石印本', '石印本'], ['珂羅版印本', '珂羅版印本'], ['珂罗版印本', '珂羅版印本'],
  ['影印本', '影印本'], ['鉛印本', '鉛印本'], ['铅印本', '鉛印本'],
  ['鈐印本', '鈐印本'], ['钤印本', '鈐印本'],
  ['抄本', '抄本'], ['寫本', '抄本'], ['写本', '抄本'], ['稿本', '稿本'],
  ['翻刻本', '翻刻本'], ['重刻本', '重刻本'],
];
const DYNASTY_RE = /(?:清|明|元|宋|遼|辽|金|西夏|蒙古|五代|唐|隋|南北朝|南朝|北朝|漢|汉|秦|日本|朝鮮|朝鲜)/;

function pickEdition(parts) {
  for (const raw of parts) {
    for (const [key, val] of EDITION_MAP) {
      if (raw.indexOf(key) >= 0) return val;
    }
  }
  return '';
}

/**
 * 原站「書誌事項」→ 2025 细则版本项。
 * 例：\`刊本::清光緒:100000:\` → \`清光緒刻本\`
 *     \`刊本:::\` → \`刻本\`
 */
export function formatVersion(raw) {
  const text = String(raw == null ? '' : raw).trim();
  if (!text) return '';
  if (/刻本|抄本|稿本|活字|石印|鉛印|铅印|影印|套印|鈐印|钤印/.test(text) && !/[:：]/.test(text)) {
    return normalizeVariants(toHalfwidth(text)).replace(/刊本/g, '刻本');
  }
  const parts = text.split(/[:：，,；;]/).map((x) => x.trim()).filter(Boolean);
  const edition = pickEdition(parts) || '刻本';
  const era = parts.find((p) => DYNASTY_RE.test(p) && !/^\d+$/.test(p)) || '';
  const cleanEra = normalizeVariants(toHalfwidth(era));
  const out = (cleanEra && cleanEra.indexOf(edition) < 0 ? cleanEra : '') + edition;
  return normalizeVariants(out);
}

/** 數量「50冊」→「50册」；「1函5冊」→「1函5册」 */
export function formatCopies(raw) {
  return normalizeVariants(toHalfwidth(raw)).replace(/冊/g, '册');
}

/** 内閣文庫漢籍分類路徑 → 2025 细则類目（未知部分保留，去掉日文助词） */
export function formatCategory(path) {
  const arr = Array.isArray(path) ? path : [];
  const known = {
    經部: '經部', 经部: '經部',
    史部: '史部', 子部: '子部', 集部: '集部',
    '叢書の部': '類叢部·叢書類', '叢書部': '類叢部·叢書類', '丛书部': '類叢部·叢書類',
    新書部: '新學類', '新书部': '新學類',
    漢書: '', 汉书: '', 漢籍: '', 汉籍: '',
  };
  const out = [];
  for (const p of arr) {
    const key = String(p || '').trim();
    if (!key) continue;
    if (Object.prototype.hasOwnProperty.call(known, key)) {
      if (known[key] && out.indexOf(known[key]) < 0) out.push(known[key]);
    } else if (!/の/.test(key)) {
      out.push(key);
    }
  }
  return normalizeVariants(out.join('·'));
}

/** 按字段应用 2025 细则格式；所有结果再做异体字规范 */
export function formatAutoField(field, value) {
  const raw = value == null ? '' : String(value);
  let out = raw;
  if (field === 'shelf') out = formatShelf(raw);
  else if (field === 'author') out = formatCreator(raw);
  else if (field === 'version') out = formatVersion(raw);
  else if (field === 'copies') out = formatCopies(raw);
  else if (field === 'category') out = formatCategory(Array.isArray(value) ? value : raw.split(/[·>＞\/]/));
  else out = normalizeVariants(raw);
  return out;
}

export function formatAutoFields(fields) {
  const out = {};
  for (const [k, v] of Object.entries(fields || {})) out[k] = formatAutoField(k, v);
  return out;
}
