// tests/unit/naj-review-core.test.js — 公文书馆审校台纯逻辑
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeText, similarity, detectHeaderRow, detectCatalogColumns, buildEntries,
  parseBatchText, rankResults, matchLevel, parseNajRef, progressText, esc,
} from '../../src/js/core/naj-review-core.js';

test('normalizeText: 全角转半角、空白归一', () => {
  assert.equal(normalizeText('　ＡＢＣ　１２３　'), 'ABC 123');
  assert.equal(normalizeText('醫壘元戎\n十二卷'), '醫壘元戎 十二卷');
});

test('similarity: 完全一致与包含关系', () => {
  assert.equal(similarity('論語', '論語'), 1);
  assert.ok(similarity('論語集註', '論語集註大全') > 0.7);
  assert.ok(similarity('論語', '孟子') < 0.4);
});

test('detectHeaderRow: 跳过总标题，命中第二行表头', () => {
  const rows = [
    ['2026年图书馆编目表'],
    ['序號', '*類目', '*書名', '*卷數', '*索書號', '撰者'],
    ['示例', '子部', '示例書', '一卷', '300-0000', '示例'],
    ['子2201', '子部·醫家類', '醫壘元戎', '十二卷', '300-0217', '〔元〕王好古撰'],
  ];
  const h = detectHeaderRow(rows);
  assert.equal(h.row, 1);
  const map = detectCatalogColumns(rows, h.row);
  assert.equal(map.title, 2);
  assert.equal(map.callNumber, 4);
  assert.equal(map.category, 1);
});

test('buildEntries: 跳过示例行、保留原行号', () => {
  const rows = [
    ['标题'],
    ['序號', '書名', '索書號'],
    ['示例', '示例書', '300-0000'],
    ['1', '醫壘元戎', '300-0217'],
    ['', '', ''],
    ['2', '永類鈐方', '300-0218'],
  ];
  const h = detectHeaderRow(rows);
  const map = detectCatalogColumns(rows, h.row);
  const built = buildEntries(rows, h.row, map);
  assert.equal(built.entries.length, 2);
  assert.equal(built.entries[0].rowIndex, 3);
  assert.equal(built.entries[0].values.title, '醫壘元戎');
  assert.equal(built.entries[1].values.callNumber, '300-0218');
});

test('parseBatchText: Tab / 逗号 / 表头 / URL', () => {
  const text = '書名\t索書號\t館藏URL\n'
    + '論語集註大全\t300-0217\thttps://www.digital.archives.go.jp/file/3879332\n'
    + '醫壘元戎,300-0217\n'
    + '永類鈐方\n';
  const rows = parseBatchText(text);
  assert.equal(rows.length, 3);
  assert.equal(rows[0].title, '論語集註大全');
  assert.equal(rows[0].callNumber, '300-0217');
  assert.match(rows[0].url, /archives/);
  assert.equal(rows[1].title, '醫壘元戎');
  assert.equal(rows[2].title, '永類鈐方');
});

test('rankResults: 标题完全一致者排第一', () => {
  const entry = { values: { title: '醫壘元戎', callNumber: '300-0217' } };
  const items = [
    { title: '醫壘元戎', level: 'file', fields: [{ label: '請求番号', value: '300-0217' }] },
    { title: '醫壘元戎補遺', level: 'file', fields: [] },
    { title: '永類鈐方', level: 'file', fields: [] },
  ];
  const ranked = rankResults(entry, items);
  assert.equal(ranked[0].item.title, '醫壘元戎');
  assert.ok(ranked[0].score >= 70);
  assert.ok(ranked[2].score < ranked[0].score);
});

test('matchLevel 阈值', () => {
  assert.equal(matchLevel(90), 'high');
  assert.equal(matchLevel(50), 'medium');
  assert.equal(matchLevel(10), 'low');
});

test('parseNajRef', () => {
  assert.deepEqual(parseNajRef('https://www.digital.archives.go.jp/file/3879332'),
    { level: 'file', id: '3879332', url: 'https://www.digital.archives.go.jp/file/3879332' });
  assert.equal(parseNajRef('https://example.com/file/1'), null);
});

test('progressText / esc', () => {
  assert.equal(progressText(3, 10, 1), '已匹配 3 / 10（失败 1）');
  assert.equal(esc('<a&b>'), '&lt;a&amp;b&gt;');
});
