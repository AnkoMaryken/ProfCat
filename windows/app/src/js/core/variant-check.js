// ================================================
// core/variant-check.js — 编目保存前的异体字检查（2025 编目细则）
// ================================================
// 依据：variant-char-check 技能内置「可以通改的异体字表」767 条。
// 原则（与技能一致）：
//   · 只按表内映射报告/提示，表外异体字不擅自扩大；
//   · 不自动改用户正在编辑的正文，由保存提示让用户决定；
//   · 自动置入的网站原始信息可用 normalizeVariants() 先行规范。
// 本模块为纯函数，可在 node:test 中直接验证。
import { VARIANT_ENTRIES } from '../data/naj-variants.mjs';

/** 异体字 → 表内行号列表/正规字；多正字（傯）不自动改 */
export const VARIANT_MAP = new Map();
export const VARIANT_LINES = new Map();
export const AMBIGUOUS_VARIANTS = new Map();

for (const row of VARIANT_ENTRIES) {
  const [variant, standard, line] = row;
  if (!variant || !standard) continue;
  if (!VARIANT_MAP.has(variant)) VARIANT_MAP.set(variant, new Set());
  VARIANT_MAP.get(variant).add(standard);
  if (!VARIANT_LINES.has(variant)) VARIANT_LINES.set(variant, []);
  VARIANT_LINES.get(variant).push(line);
}
for (const [variant, set] of VARIANT_MAP) {
  if (set.size > 1) {
    AMBIGUOUS_VARIANTS.set(variant, Array.from(set));
    VARIANT_MAP.delete(variant);
  } else {
    VARIANT_MAP.set(variant, set.values().next().value);
  }
}

function uniq(arr) { return Array.from(new Set(arr)); }

/** 单字建议；歧义字返回多个候选 */
export function suggestionOf(ch) {
  if (AMBIGUOUS_VARIANTS.has(ch)) return AMBIGUOUS_VARIANTS.get(ch).slice();
  const s = VARIANT_MAP.get(ch);
  return s ? [s] : [];
}

/** 自动规范：只改表内唯一映射，歧义字和表外字不动 */
export function normalizeVariants(text) {
  const src = String(text == null ? '' : text);
  if (!src) return '';
  let out = '';
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    const s = VARIANT_MAP.get(ch);
    out += s ? s : ch;
  }
  return out;
}

/** 对一组字段值做自动规范（返回新对象，不修改入参） */
export function normalizeVariantFields(fields) {
  const out = {};
  for (const k of Object.keys(fields || {})) out[k] = normalizeVariants(fields[k]);
  return out;
}

/**
 * 扫描字段中的不规范异体字。
 * @param {Object} fields 字段 key -> 文本
 * @param {Object} labels 字段 key -> 中文标签（可选）
 * @returns {{count:number, findings:Array, fieldCount:number, summary:Array}}
 */
export function scanVariants(fields, labels = {}) {
  const findings = [];
  const fieldSet = new Set();
  for (const [field, raw] of Object.entries(fields || {})) {
    const text = String(raw == null ? '' : raw);
    if (!text) continue;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      const suggestions = suggestionOf(ch);
      if (!suggestions.length) continue;
      fieldSet.add(field);
      const from = Math.max(0, i - 10);
      const to = Math.min(text.length, i + 11);
      findings.push({
        field,
        label: labels[field] || field,
        char: ch,
        codepoint: ch.codePointAt(0),
        suggestions,
        line: uniq(VARIANT_LINES.get(ch) || []),
        context: (from > 0 ? '…' : '') + text.slice(from, to) + (to < text.length ? '…' : ''),
        index: i,
      });
    }
  }
  const summaryMap = new Map();
  for (const f of findings) {
    const key = f.char + '→' + f.suggestions.join('/');
    const cur = summaryMap.get(key) || { char: f.char, suggestion: f.suggestions.join('/'), count: 0, codepoint: f.codepoint };
    cur.count += 1;
    summaryMap.set(key, cur);
  }
  return {
    count: findings.length,
    fieldCount: fieldSet.size,
    findings,
    summary: Array.from(summaryMap.values()),
  };
}

/** 按唯一映射修正字段；歧义字保持原样（调用方需提示人工判断） */
export function applyVariantFixes(fields) {
  return normalizeVariantFields(fields);
}

/** 生成简短提示句，如「碍→礙（2 处）」 */
export function variantSummaryText(report) {
  if (!report || !report.count) return '未发现表内不规范异体字';
  return report.summary.map((s) => s.char + '→' + s.suggestion + '（' + s.count + ' 处）').join('；');
}
