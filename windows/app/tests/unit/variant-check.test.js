import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  VARIANT_MAP, AMBIGUOUS_VARIANTS, normalizeVariants, scanVariants,
  applyVariantFixes, variantSummaryText,
} from '../../src/js/core/variant-check.js';

test('VARIANT_MAP：767 条表数据已加载，歧义字 傯 排除自动替换', () => {
  assert.ok(VARIANT_MAP.size > 700);
  assert.equal(VARIANT_MAP.get('碍'), '礙');
  assert.equal(VARIANT_MAP.get('闇'), '暗');
  assert.equal(VARIANT_MAP.has('傯'), false);
  assert.deepEqual(AMBIGUOUS_VARIANTS.get('傯').sort(), ['匆', '偬'].sort());
});

test('normalizeVariants：只改表内唯一映射，不改正字/表外字', () => {
  assert.equal(normalizeVariants('碍闇'), '礙暗');
  assert.equal(normalizeVariants('礙暗'), '礙暗');
  assert.equal(normalizeVariants('傯'), '傯');
  assert.equal(normalizeVariants('龘'), '龘');
  assert.equal(normalizeVariants(''), '');
});

test('scanVariants：逐处报告字段、上下文、表内行号与建议', () => {
  const r = scanVariants({
    title: '爾雅碍字',
    author: '〔晋〕郭璞注',
    format: '十行二十字，闇黑',
  }, { title: '書名', author: '著者', format: '版式' });
  assert.equal(r.count, 2);
  assert.equal(r.fieldCount, 2);
  assert.ok(r.findings.some((x) => x.field === 'title' && x.char === '碍' && x.suggestions[0] === '礙'));
  assert.ok(r.findings.some((x) => x.field === 'format' && x.char === '闇' && x.suggestions[0] === '暗'));
  assert.ok(r.findings[0].line.length > 0);
  assert.match(variantSummaryText(r), /碍→礙/);
});

test('scanVariants：歧义字给出多个候选，不擅自定夺', () => {
  const r = scanVariants({ author: '傯' }, { author: '著者' });
  assert.equal(r.count, 1);
  assert.deepEqual(r.findings[0].suggestions.sort(), ['匆', '偬'].sort());
});

test('applyVariantFixes：生成修正副本且不修改原对象', () => {
  const src = { title: '碍', author: '傯', format: '闇' };
  const out = applyVariantFixes(src);
  assert.deepEqual(out, { title: '礙', author: '傯', format: '暗' });
  assert.deepEqual(src, { title: '碍', author: '傯', format: '闇' });
});
