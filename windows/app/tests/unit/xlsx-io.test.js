// ================================================
// tests/unit/xlsx-io.test.js — XLSX 保留样式读写模块单测
// 运行：cd app && node --test tests/unit/xlsx-io.test.js
// ================================================
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import os from 'node:os';

import { zipSync, unzipSync, strToU8, strFromU8 } from '../../src/js/vendor/fflate.js';
import {
  readXlsx, patchXlsx, readCsv, writeCsv, detectCatalogColumns, sheetToObjects,
} from '../../src/js/core/xlsx-io.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_DIR = path.resolve(HERE, '../..');

// 真实样表（任务给定路径；相对路径作为兜底）
const SAMPLE_CANDIDATES = [
  'D:/DeepseekHarness空间/文学院-古籍编目/全球漢籍合璧工程_內閣文庫子部_編目表.xlsx',
  path.resolve(APP_DIR, '..', '..', '全球漢籍合璧工程_內閣文庫子部_編目表.xlsx'),
  path.resolve(APP_DIR, '..', '全球漢籍合璧工程_內閣文庫子部_編目表.xlsx'),
];
const SAMPLE = SAMPLE_CANDIDATES.find((p) => existsSync(p)) || SAMPLE_CANDIDATES[0];
const HAS_SAMPLE = existsSync(SAMPLE);

// 已安装 openpyxl 的 Python（仅在存在时做实际打开验证）
const PYTHON_CANDIDATES = [
  'C:/Users/华为/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/python/python.exe',
  process.env.PYTHON || '',
].filter(Boolean);
const PYTHON = PYTHON_CANDIDATES.find((p) => existsSync(p)) || '';
const HAS_PYTHON = Boolean(PYTHON);

const XML_DECL = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const NS_MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const NS_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const REL_TYPE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

function lines(...parts) {
  return parts.join('\n');
}

function buildSyntheticXlsx() {
  const contentTypes = lines(
    XML_DECL,
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
    '  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
    '  <Default Extension="xml" ContentType="application/xml"/>',
    '  <Default Extension="bin" ContentType="application/octet-stream"/>',
    '  <Default Extension="png" ContentType="image/png"/>',
    '  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>',
    '  <Override PartName="/xl/worksheets/work-a.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>',
    '  <Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>',
    '  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>',
    '  <Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>',
    '  <Override PartName="/xl/calcChain.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.calcChain+xml"/>',
    '  <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>',
    '</Types>',
  );

  const rootRels = lines(
    XML_DECL,
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
    '  <Relationship Id="rId1" Type="' + REL_TYPE + '/officeDocument" Target="xl/workbook.xml"/>',
    '  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>',
    '</Relationships>',
  );

  const core = lines(
    XML_DECL,
    '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/">',
    '  <dc:title>fixture</dc:title>',
    '</cp:coreProperties>',
  );

  const workbook = lines(
    XML_DECL,
    '<workbook xmlns="' + NS_MAIN + '" xmlns:r="' + NS_REL + '">',
    '  <bookViews><workbookView activeTab="1"/></bookViews>',
    '  <sheets>',
    '    <sheet name="表一" sheetId="1" r:id="rId1"/>',
    '    <sheet name="Second" sheetId="2" r:id="rId2"/>',
    '  </sheets>',
    '</workbook>',
  );

  const workbookRels = lines(
    XML_DECL,
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
    '  <Relationship Id="rId1" Type="' + REL_TYPE + '/worksheet" Target="worksheets/work-a.xml"/>',
    '  <Relationship Id="rId2" Type="' + REL_TYPE + '/worksheet" Target="worksheets/sheet2.xml"/>',
    '  <Relationship Id="rId3" Type="' + REL_TYPE + '/sharedStrings" Target="sharedStrings.xml"/>',
    '  <Relationship Id="rId4" Type="' + REL_TYPE + '/styles" Target="styles.xml"/>',
    '</Relationships>',
  );

  const styles = lines(
    XML_DECL,
    '<styleSheet xmlns="' + NS_MAIN + '">',
    '  <fonts count="2">',
    '    <font><sz val="11"/><name val="Calibri"/></font>',
    '    <font><b/><sz val="11"/><name val="Calibri"/></font>',
    '  </fonts>',
    '  <fills count="2">',
    '    <fill><patternFill patternType="none"/></fill>',
    '    <fill><patternFill patternType="gray125"/></fill>',
    '  </fills>',
    '  <borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>',
    '  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>',
    '  <cellXfs count="4">',
    '    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>',
    '    <xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>',
    '    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>',
    '    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>',
    '  </cellXfs>',
    '  <cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>',
    '</styleSheet>',
  );

  // 共享字符串：普通 / rich text / 保留空格 / _x000D_ 换行 / 字面 _xHHHH_
  const sharedStrings = lines(
    XML_DECL,
    '<sst xmlns="' + NS_MAIN + '" count="6" uniqueCount="6">',
    '  <si><t>旧标题</t></si>',
    '  <si><t>列B</t></si>',
    '  <si><r><rPr><b/></rPr><t>富</t></r><r><t>文本</t></r></si>',
    '  <si><t xml:space="preserve"> 保留 空格 </t></si>',
    '  <si><t>一行_x000D_两行</t></si>',
    '  <si><t>字面_x005F_x0041_</t></si>',
    '</sst>',
  );

  const sheet1 = lines(
    XML_DECL,
    '<worksheet xmlns="' + NS_MAIN + '" xmlns:r="' + NS_REL + '">',
    '  <sheetPr/>',
    '  <dimension ref="A1:D5"/>',
    '  <sheetViews><sheetView tabSelected="1" workbookViewId="0"/></sheetViews>',
    '  <sheetFormatPr defaultRowHeight="15"/>',
    '  <cols>',
    '    <col min="1" max="1" width="22" customWidth="1"/>',
    '    <col min="2" max="4" width="12" customWidth="1"/>',
    '  </cols>',
    '  <sheetData>',
    '    <row r="1" ht="24" customHeight="1">',
    '      <c r="A1" s="1" t="s"><v>0</v></c>',
    '      <c r="B1" s="2" t="s"><v>1</v></c>',
    '      <c r="C1" s="2"/>',
    '    </row>',
    '    <row r="2">',
    '      <c r="A2" s="3" t="s"><v>2</v></c>',
    '      <c r="B2"><v>0042</v></c>',
    '      <c r="C2" t="str"><f>1+1</f><v>2</v></c>',
    '      <c r="D2" t="inlineStr"><is><t xml:space="preserve">内联 文本</t></is></c>',
    '    </row>',
    '    <row r="3">',
    '      <c r="A3" t="s"><v>4</v></c>',
    '      <c r="B3" t="b"><v>1</v></c>',
    '      <c r="C3" t="e"><v>#DIV/0!</v></c>',
    '      <c r="D3" t="s"><v>5</v></c>',
    '    </row>',
    '  </sheetData>',
    '  <autoFilter ref="A1:D3"/>',
    '  <mergeCells count="1"><mergeCell ref="A1:B1"/></mergeCells>',
    '  <pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/>',
    '  <pageSetup paperSize="9" orientation="landscape"/>',
    '  <headerFooter><oddHeader>&amp;C目录表</oddHeader></headerFooter>',
    '</worksheet>',
  );

  const sheet2 = lines(
    XML_DECL,
    '<worksheet xmlns="' + NS_MAIN + '">',
    '  <dimension ref="A1:B2"/>',
    '  <sheetData>',
    '    <row r="1"><c r="A1" s="1" t="s"><v>0</v></c><c r="B1"><v>2</v></c></row>',
    '    <row r="2"><c r="A2"><v>3</v></c><c r="B2" t="inlineStr"><is><t>第二表</t></is></c></row>',
    '  </sheetData>',
    '  <mergeCells count="1"><mergeCell ref="B2:B2"/></mergeCells>',
    '</worksheet>',
  );

  const calcChain = lines(
    XML_DECL,
    '<calcChain xmlns="' + NS_MAIN + '"><c r="C2" i="1"/></calcChain>',
  );

  const files = {
    '[Content_Types].xml': strToU8(contentTypes),
    '_rels/.rels': strToU8(rootRels),
    'docProps/core.xml': strToU8(core),
    'xl/workbook.xml': strToU8(workbook),
    'xl/_rels/workbook.xml.rels': strToU8(workbookRels),
    'xl/styles.xml': strToU8(styles),
    'xl/sharedStrings.xml': strToU8(sharedStrings),
    'xl/worksheets/work-a.xml': strToU8(sheet1),
    'xl/worksheets/sheet2.xml': strToU8(sheet2),
    'xl/calcChain.xml': strToU8(calcChain),
    'custom/extra.bin': Uint8Array.from([0, 1, 2, 255, 10, 13, 65]),
    'xl/media/image1.png': Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]),
  };
  return { bytes: zipSync(files, { level: 6 }), files, sheet1, sheet2 };
}

function entryText(files, name) {
  return strFromU8(files[name]);
}

function changedEntries(before, after) {
  const names = new Set(Object.keys(before).concat(Object.keys(after)));
  const out = [];
  for (const name of names) {
    const a = before[name];
    const b = after[name];
    if (!a || !b || a.length !== b.length) {
      out.push(name);
      continue;
    }
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) { out.push(name); break; }
    }
  }
  return out.sort();
}

function runPython(code) {
  const res = spawnSync(PYTHON, ['-c', code], {
    encoding: 'utf8',
    timeout: 180000,
    env: Object.assign({}, process.env, { PYTHONIOENCODING: 'utf-8' }),
  });
  assert.equal(res.error, undefined, 'Python 启动失败：' + (res.error && res.error.message));
  assert.equal(res.status, 0, 'Python 退出码非 0：' + res.stderr);
  return res.stdout;
}

function pythonPath(p) {
  return JSON.stringify(p.replace(/\\/g, '/'));
}

// ---------------------------------------------------------------------------
// 读取：自造工作簿
// ---------------------------------------------------------------------------

test('readXlsx：按 workbook.xml + rels 解析 sheet 顺序与真实文件路径', () => {
  const { bytes, files } = buildSyntheticXlsx();
  const wb = readXlsx(bytes);
  assert.equal(wb.kind, 'xlsx');
  assert.deepEqual(wb.sheets.map((s) => s.name), ['表一', 'Second']);
  assert.deepEqual(wb.sheets.map((s) => s.index), [0, 1]);
  assert.equal(wb.activeSheet, 1);
  assert.equal(wb.fileCount, Object.keys(files).length);
  assert.equal(wb.sheets[0].rowCount, 3);
  assert.equal(wb.sheets[0].colCount, 4);
});

test('readXlsx：共享字符串 / rich text / 内联 / 数字原样 / 布尔 / 错误 / _xHHHH_', () => {
  const { bytes } = buildSyntheticXlsx();
  const rows = readXlsx(bytes).sheets[0].rows;
  assert.equal(rows[0][0], '旧标题');
  assert.equal(rows[0][1], '列B');
  assert.equal(rows[0][2], '', '有样式但无值的空单元格按空文本处理');
  assert.equal(rows[1][0], '富文本', 'rich text 多个 <r><t> 应拼接');
  assert.equal(rows[1][1], '0042', '数字保留 <v> 原始文本，不丢前导 0');
  assert.equal(rows[1][2], '2', 't="str" 取缓存值');
  assert.equal(rows[1][3], '内联 文本');
  assert.equal(rows[2][0], '一行\r两行', '_x000D_ 解码为 CR');
  assert.equal(rows[2][1], 'TRUE');
  assert.equal(rows[2][2], '#DIV/0!');
  assert.equal(rows[2][3], '字面_x0041_', '_x005F_ 保护的字面转义不应二次解码');
});

// ---------------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------------

test('writeCsv：BOM + CRLF + 引号/逗号/换行转义', () => {
  assert.equal(writeCsv([['a', 'b'], ['c', 'd']]), '\uFEFFa,b\r\nc,d');
  assert.equal(writeCsv([['a,b', 'c"d', 'e\nf', 'g']]),
    '\uFEFF"a,b","c""d","e\nf",g');
  assert.equal(writeCsv([[null, undefined, 0, false]]), '\uFEFF,,0,false');
});

test('readCsv：BOM / CRLF / LF / 引号内逗号换行 / 中文', () => {
  const text = '\uFEFF書名,索書號,備註\r\n"尚書, 卷一",A-1,"第一行\r\n第二行"\r\n詩經,B-2,"引號""測試"';
  const out = readCsv(text);
  assert.equal(out.kind, 'csv');
  assert.equal(out.sheets.length, 1);
  assert.equal(out.sheets[0].name, 'CSV');
  assert.deepEqual(out.sheets[0].rows, [
    ['書名', '索書號', '備註'],
    ['尚書, 卷一', 'A-1', '第一行\r\n第二行'],
    ['詩經', 'B-2', '引號"測試'],
  ]);
});

test('readCsv / writeCsv 可互相往返', () => {
  const rows = [['a', 'b,c', 'd"e'], ['中文', 'x\ny', '']];
  const csv = writeCsv(rows);
  assert.deepEqual(readCsv(csv).sheets[0].rows, rows);
  // 空文本
  assert.deepEqual(readCsv('').sheets[0].rows, []);
  assert.deepEqual(readCsv('\uFEFFa,b\n').sheets[0].rows, [['a', 'b']]);
});

// ---------------------------------------------------------------------------
// 表头识别
// ---------------------------------------------------------------------------

test('detectCatalogColumns：繁体编目表头', () => {
  const rows = [['序號', '*類目', '*書名', '*卷數', '*索書號', '〔撰者時代〕撰（編 輯修）者',
    '版本（包括出版時間）', '版式（行款）', '附    録（刻書序跋）', '館藏URL', '備註']];
  const d = detectCatalogColumns(rows, 0);
  assert.equal(d.serial, 0);
  assert.equal(d.category, 1);
  assert.equal(d.title, 2);
  assert.equal(d.volume, 3);
  assert.equal(d.callNumber, 4);
  assert.equal(d.author, 5);
  assert.equal(d.edition, 6);
  assert.equal(d.format, 7);
  assert.equal(d.notes, 10);
  assert.equal(d.url, 9);
  assert.deepEqual(d.mapping, {
    serial: 0, category: 1, title: 2, volume: 3, callNumber: 4,
    author: 5, edition: 6, format: 7, notes: 10, url: 9,
  });
});

test('detectCatalogColumns：简体 / 英文 / 两字列名', () => {
  const cn = detectCatalogColumns([['序号', '分类', '书名', '卷数', '索书号', '著者', '版本', '备注']], 0);
  assert.equal(cn.serial, 0);
  assert.equal(cn.category, 1);
  assert.equal(cn.title, 2);
  assert.equal(cn.volume, 3);
  assert.equal(cn.callNumber, 4);
  assert.equal(cn.author, 5);
  assert.equal(cn.edition, 6);
  assert.equal(cn.notes, 7);

  const en = detectCatalogColumns([['No.', 'Category', 'Title', 'Volume', 'Call Number',
    'Author', 'Edition', 'Format', 'Notes', 'URL']], 0);
  assert.equal(en.serial, 0);
  assert.equal(en.category, 1);
  assert.equal(en.title, 2);
  assert.equal(en.volume, 3);
  assert.equal(en.callNumber, 4);
  assert.equal(en.author, 5);
  assert.equal(en.edition, 6);
  assert.equal(en.format, 7);
  assert.equal(en.notes, 8);
  assert.equal(en.url, 9);
});

test('detectCatalogColumns：找不到时返回 -1、mapping 为空；乱序表头按列号返回', () => {
  const none = detectCatalogColumns([['foo', 'bar']], 0);
  for (const key of ['title', 'callNumber', 'url', 'category', 'serial', 'author', 'edition', 'format', 'volume', 'notes']) {
    assert.equal(none[key], -1, key);
  }
  assert.deepEqual(none.mapping, {});

  const reorder = detectCatalogColumns([['索書號', '備註', '書名']], 0);
  assert.equal(reorder.title, 2);
  assert.equal(reorder.callNumber, 0);
  assert.equal(reorder.notes, 1);
});

// ---------------------------------------------------------------------------
// sheetToObjects
// ---------------------------------------------------------------------------

test('sheetToObjects：跳过示例行与空行；cells 原始文本、values 去空白', () => {
  const rows = [
    ['序號', '書名', '索書號', '備註'],
    ['示例', '示例書', 'X-1', '示例行'],
    ['1', '尚書', 'A-1', ''],
    ['2', '', '', ''],
    ['3', ' 詩經 ', 'B-2', ' 備註 '],
    ['', '', '', ''],
  ];
  const mapping = { serial: 0, title: 1, callNumber: 2, notes: 3 };
  const out = sheetToObjects(rows, 0, mapping);
  assert.deepEqual(out.headers, ['序號', '書名', '索書號', '備註']);
  assert.deepEqual(out.records.map((r) => r.rowIndex), [2, 3, 4]);
  assert.equal(out.records[0].cells.title, '尚書');
  assert.equal(out.records[0].values.title, '尚書');
  assert.equal(out.records[2].cells.title, ' 詩經 ');
  assert.equal(out.records[2].values.title, '詩經');
  assert.equal(out.records[2].values.notes, '備註');
});

test('sheetToObjects：无 serial 映射时全关键列为空的行被跳过；非法 headerRow 返回空', () => {
  const rows = [
    ['書名', '索書號'],
    ['示例', 'X-1'],
    ['', ''],
    ['尚書', 'A-1'],
  ];
  const out = sheetToObjects(rows, 0, { title: 0, callNumber: 1 });
  assert.deepEqual(out.records.map((r) => r.rowIndex), [3]);
  assert.deepEqual(sheetToObjects(rows, 9, { title: 0 }), { headers: [], records: [] });
  assert.deepEqual(sheetToObjects(rows, -1, { title: 0 }), { headers: [], records: [] });
});

// ---------------------------------------------------------------------------
// patchXlsx：自造工作簿
// ---------------------------------------------------------------------------

test('patchXlsx：修改已有单元格 / 空样式单元格 / 新单元格 / 新行 / 另一张表', () => {
  const { bytes } = buildSyntheticXlsx();
  const before = unzipSync(bytes);
  const out = patchXlsx(bytes, [
    { sheetIndex: 0, row: 1, col: 0, value: 'A & <B> "C" \'D\'' },
    { sheetIndex: 0, row: 0, col: 2, value: '新空样式' },
    { sheetIndex: 0, row: 1, col: 4, value: '新单元格E2' },
    { sheetIndex: 0, row: 4, col: 2, value: '第五行' },
    { sheetIndex: 1, row: 0, col: 1, value: '第二表改' },
  ]);
  const after = unzipSync(out);
  assert.deepEqual(changedEntries(before, after), [
    'xl/worksheets/sheet2.xml',
    'xl/worksheets/work-a.xml',
  ]);
  for (const name of ['[Content_Types].xml', 'xl/workbook.xml', 'xl/styles.xml',
    'xl/sharedStrings.xml', 'xl/calcChain.xml', 'xl/media/image1.png', 'custom/extra.bin']) {
    assert.deepEqual(Array.from(after[name]), Array.from(before[name]), name + ' 应逐字节保留');
  }

  const s1a = entryText(before, 'xl/worksheets/work-a.xml');
  const s1b = entryText(after, 'xl/worksheets/work-a.xml');
  for (const re of [/<cols>[\s\S]*?<\/cols>/, /<mergeCells[\s\S]*?<\/mergeCells>/,
    /<pageMargins[^>]*\/>/, /<pageSetup[^>]*\/>/, /<headerFooter>[\s\S]*?<\/headerFooter>/,
    /<autoFilter[^>]*\/>/]) {
    const a = re.exec(s1a);
    const b = re.exec(s1b);
    assert.ok(a && b, '片段应存在：' + re);
    assert.equal(b[0], a[0], '未修改的 XML 片段应原样保留：' + re);
  }
  const row3a = /<row r="3"[\s\S]*?<\/row>/.exec(s1a)[0];
  const row3b = /<row r="3"[\s\S]*?<\/row>/.exec(s1b)[0];
  assert.equal(row3b, row3a, '未修改的行应逐字节保留');

  // A2 保留 s="3"，改为 inlineStr，转义正确，旧 <v> 清掉
  const a2 = /<c r="A2"[^>]*>[\s\S]*?<\/c>/.exec(s1b)[0];
  assert.match(a2, /s="3"/);
  assert.match(a2, /t="inlineStr"/);
  assert.ok(a2.includes('A &amp; &lt;B&gt; "C" \'D\''));
  assert.ok(!a2.includes('<v>'));
  assert.ok(!a2.includes('<f>'));

  // C1 原为带样式空单元格（自闭合），补值后仍保留 s="2"
  const c1 = /<c r="C1"[^>]*>[\s\S]*?<\/c>/.exec(s1b)[0];
  assert.match(c1, /s="2"/);
  assert.match(c1, /新空样式/);

  // E2 新单元格插在 D2 之后、行尾之前
  const row2 = /<row r="2">[\s\S]*?<\/row>/.exec(s1b)[0];
  assert.ok(row2.indexOf('<c r="D2"') < row2.indexOf('<c r="E2"'));
  assert.match(row2, /<c r="E2" t="inlineStr">/);

  // 新行按行号顺序插入
  const rowPositions = ['1', '2', '3', '5'].map((r) => s1b.indexOf('<row r="' + r + '"'));
  assert.ok(rowPositions.every((p) => p >= 0));
  assert.deepEqual(rowPositions.slice().sort((a, b) => a - b), rowPositions);
  assert.ok(!s1b.includes('<row r="4"'));

  const wb2 = readXlsx(out);
  assert.deepEqual(wb2.sheets.map((s) => s.name), ['表一', 'Second']);
  assert.equal(wb2.sheets[0].rows[1][0], 'A & <B> "C" \'D\'');
  assert.equal(wb2.sheets[0].rows[0][2], '新空样式');
  assert.equal(wb2.sheets[0].rows[1][4], '新单元格E2');
  assert.equal(wb2.sheets[0].rows[4][2], '第五行');
  assert.equal(wb2.sheets[1].rows[0][1], '第二表改');
  assert.equal(wb2.sheets[0].rowCount, 5);
  assert.equal(wb2.sheets[0].colCount, 5);
});

test('patchXlsx：xml:space / 换行 / CR / 字面 _xHHHH_ 转义往返', () => {
  const { bytes } = buildSyntheticXlsx();
  const out = patchXlsx(bytes, [
    { sheetIndex: 0, row: 1, col: 0, value: '  前后空格  ' },
    { sheetIndex: 0, row: 1, col: 1, value: '第一行\n第二行' },
    { sheetIndex: 0, row: 1, col: 2, value: '字面_x000D_不是回车' },
    { sheetIndex: 0, row: 1, col: 3, value: 'a\r\nb' },
  ]);
  const s1 = entryText(unzipSync(out), 'xl/worksheets/work-a.xml');
  assert.ok(s1.includes('<t xml:space="preserve">  前后空格  </t>'));
  assert.ok(s1.includes('<t xml:space="preserve">第一行\n第二行</t>'));
  assert.ok(s1.includes('_x005F_x000D_'), '字面 _x000D_ 必须先转义为 _x005F_');
  assert.ok(s1.includes('_x000D_'), 'CR 应编码为 _x000D_');

  const rows = readXlsx(out).sheets[0].rows;
  assert.equal(rows[1][0], '  前后空格  ');
  assert.equal(rows[1][1], '第一行\n第二行');
  assert.equal(rows[1][2], '字面_x000D_不是回车');
  assert.equal(rows[1][3], 'a\r\nb');
});

test('patchXlsx：空 updates 不改任何条目内容；非法参数抛错', () => {
  const { bytes } = buildSyntheticXlsx();
  const before = unzipSync(bytes);
  const out = patchXlsx(bytes, []);
  assert.deepEqual(changedEntries(before, unzipSync(out)), []);
  assert.equal(readXlsx(out).sheets[0].rows[1][1], '0042');

  assert.throws(() => patchXlsx(bytes, null), TypeError);
  assert.throws(() => patchXlsx(bytes, [{ sheetIndex: 9, row: 0, col: 0, value: 'x' }]), RangeError);
  assert.throws(() => patchXlsx(bytes, [{ sheetIndex: 0, row: -1, col: 0, value: 'x' }]), RangeError);
  assert.throws(() => patchXlsx(bytes, [{ sheetIndex: 0, row: 0, col: 1.5, value: 'x' }]), RangeError);
});

test('patchXlsx：空 <sheetData/> 的工作表也能写入', () => {
  const { bytes } = buildSyntheticXlsx();
  const files = unzipSync(bytes);
  files['xl/worksheets/sheet2.xml'] = strToU8(lines(
    XML_DECL,
    '<worksheet xmlns="' + NS_MAIN + '">',
    '  <dimension ref="A1"/>',
    '  <sheetData/>',
    '</worksheet>',
  ));
  const rebuilt = zipSync(files, { level: 6 });
  const out = patchXlsx(rebuilt, [{ sheetIndex: 1, row: 0, col: 0, value: '空表写入' }]);
  const s2 = entryText(unzipSync(out), 'xl/worksheets/sheet2.xml');
  assert.match(s2, /<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>空表写入<\/t><\/is><\/c><\/row><\/sheetData>/);
  assert.equal(readXlsx(out).sheets[1].rows[0][0], '空表写入');
});

// ---------------------------------------------------------------------------
// patchXlsx：openpyxl 实际打开（自造工作簿）
// ---------------------------------------------------------------------------

test('patchXlsx：openpyxl 可打开自造工作簿，值/样式/合并/列宽正确',
  { skip: HAS_PYTHON ? false : '未找到可用的 Python/openpyxl' }, () => {
    const { bytes } = buildSyntheticXlsx();
    const out = patchXlsx(bytes, [
      { sheetIndex: 0, row: 1, col: 0, value: 'A & <B>' },
      { sheetIndex: 0, row: 0, col: 2, value: '新空样式' },
      { sheetIndex: 0, row: 1, col: 4, value: '新单元格E2' },
      { sheetIndex: 0, row: 4, col: 2, value: '第五行' },
      { sheetIndex: 1, row: 0, col: 1, value: '第二表改' },
    ]);
    const dir = mkdtempSync(path.join(os.tmpdir(), 'xlsxio-'));
    const file = path.join(dir, 'out.xlsx');
    writeFileSync(file, out);
    try {
      const code = [
        'import json, openpyxl',
        'wb = openpyxl.load_workbook(' + pythonPath(file) + ')',
        'ws = wb.worksheets[0]',
        'ws2 = wb.worksheets[1]',
        'out = {',
        '  "names": wb.sheetnames,',
        '  "a2": ws["A2"].value,',
        '  "c1": ws["C1"].value,',
        '  "e2": ws["E2"].value,',
        '  "c5": ws["C5"].value,',
        '  "a2_style": ws["A2"].style_id,',
        '  "c1_style": ws["C1"].style_id,',
        '  "merged": [str(r) for r in ws.merged_cells.ranges],',
        '  "width": ws.column_dimensions["A"].width,',
        '  "sheet2_b1": ws2["B1"].value,',
        '}',
        'print(json.dumps(out, ensure_ascii=False))',
      ].join('\n');
      const got = JSON.parse(runPython(code).trim());
      assert.deepEqual(got.names, ['表一', 'Second']);
      assert.equal(got.a2, 'A & <B>');
      assert.equal(got.c1, '新空样式');
      assert.equal(got.e2, '新单元格E2');
      assert.equal(got.c5, '第五行');
      assert.equal(got.a2_style, 3, 'A2 原 s="3" 样式应保留');
      assert.ok(Number.isInteger(got.c1_style) && got.c1_style >= 0, 'C1 应有可读样式索引');
      assert.deepEqual(got.merged, ['A1:B1']);
      assert.equal(Math.round(got.width), 22);
      assert.equal(got.sheet2_b1, '第二表改');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

// ---------------------------------------------------------------------------
// 真实样表
// ---------------------------------------------------------------------------

test('readXlsx：真实样表结构、表头候选、表头映射、条目抽取',
  { skip: HAS_SAMPLE ? false : '样表不存在：' + SAMPLE }, () => {
    const wb = readXlsx(readFileSync(SAMPLE));
    assert.equal(wb.kind, 'xlsx');
    assert.equal(wb.sheets.length, 1);
    assert.equal(wb.sheets[0].name, 'sheet1');
    assert.equal(wb.sheets[0].index, 0);
    assert.equal(wb.sheets[0].rowCount, 103);
    assert.equal(wb.sheets[0].colCount, 15);
    assert.match(wb.sheets[0].rows[0][0], /2026年/);
    assert.equal(wb.sheets[0].rows[1][0], '序号');
    assert.equal(wb.sheets[0].rows[1][2], '*書名');
    assert.ok(wb.sheets[0].rows[1][5].includes('\n'), '共享字符串里的 &#10; 应解码为换行');
    assert.equal(wb.sheets[0].rows[2][0], '示例');
    assert.ok(wb.fileCount > 0);

    const top = wb.headerCandidates[0];
    assert.ok(top, '应识别出表头候选');
    assert.equal(top.sheetIndex, 0);
    assert.equal(top.row, 1);
    assert.equal(top.colMap.title, 2);

    const d = detectCatalogColumns(wb.sheets[0].rows, 1);
    assert.equal(d.serial, 0);
    assert.equal(d.category, 1);
    assert.equal(d.title, 2);
    assert.equal(d.volume, 3);
    assert.equal(d.callNumber, 4);
    assert.equal(d.author, 5);
    assert.equal(d.edition, 6);
    assert.equal(d.format, 8);
    assert.equal(d.notes, 11);
    assert.equal(d.url, -1);

    const objs = sheetToObjects(wb.sheets[0].rows, 1, d.mapping);
    assert.equal(objs.headers.length, 15);
    assert.equal(objs.headers[2], '*書名');
    assert.equal(objs.records.length, 100);
    assert.equal(objs.records[0].rowIndex, 3, '第 3 行（示例行）应被跳过');
    assert.equal(objs.records[0].values.title, '醫壘元戎');
    assert.equal(objs.records[0].values.callNumber, '300-0217');
    assert.equal(objs.records[0].cells.serial, '子2201');
  });

test('patchXlsx：真实样表只改目标单元格，其余 XML/条目逐字节保留',
  { skip: HAS_SAMPLE ? false : '样表不存在：' + SAMPLE }, () => {
    const buf = readFileSync(SAMPLE);
    const beforeRows = readXlsx(buf).sheets[0].rows;
    const before = unzipSync(buf);
    const s1a = entryText(before, 'xl/worksheets/sheet1.xml');
    const c4Before = /<c r="C4"[^>]*>/.exec(s1a);
    assert.ok(c4Before, '样表应有 C4');
    const styleMatch = /s="(\d+)"/.exec(c4Before[0]);
    assert.ok(styleMatch, '样表 C4 应有 s= 样式');
    const styleId = styleMatch[1];

    const out = patchXlsx(buf, [
      { sheetIndex: 0, row: 3, col: 2, value: '醫壘元戎（修訂題名）' },
      { sheetIndex: 0, row: 3, col: 14, value: '新增備註' },
      { sheetIndex: 0, row: 110, col: 1, value: '新增類目' },
    ]);
    assert.ok(out instanceof Uint8Array);

    const after = unzipSync(out);
    assert.deepEqual(changedEntries(before, after), ['xl/worksheets/sheet1.xml']);
    for (const name of ['xl/sharedStrings.xml', 'xl/styles.xml', 'xl/theme/theme1.xml',
      'xl/workbook.xml', 'xl/_rels/workbook.xml.rels', '[Content_Types].xml',
      'docProps/core.xml', 'docProps/app.xml', 'docProps/custom.xml']) {
      assert.deepEqual(Array.from(after[name]), Array.from(before[name]), name + ' 应逐字节保留');
    }

    const s1b = entryText(after, 'xl/worksheets/sheet1.xml');
    const c4After = /<c r="C4"[^>]*>[\s\S]*?<\/c>/.exec(s1b);
    assert.ok(c4After);
    assert.match(c4After[0], new RegExp('s="' + styleId + '"'), 'C4 原样式必须保留');
    assert.match(c4After[0], /t="inlineStr"/);
    assert.ok(c4After[0].includes('醫壘元戎（修訂題名）'));
    assert.ok(!c4After[0].includes('<v>'), '旧 <v> 必须清掉');
    assert.ok(!c4After[0].includes('<f>'), '旧 <f> 必须清掉');

    for (const re of [/<cols>[\s\S]*?<\/cols>/, /<mergeCells[\s\S]*?<\/mergeCells>/,
      /<pageMargins[^>]*\/>/, /<headerFooter\/>/, /<autoFilter[\s\S]*?<\/autoFilter>/]) {
      const a = re.exec(s1a);
      const b = re.exec(s1b);
      assert.ok(a && b, '样表片段应存在：' + re);
      assert.equal(b[0], a[0], '未修改的样表 XML 应原样保留：' + re);
    }
    // 相邻数据行逐字节不变（只改了第 4 行与新行）
    const row5a = /<row r="5"[\s\S]*?<\/row>/.exec(s1a)[0];
    const row5b = /<row r="5"[\s\S]*?<\/row>/.exec(s1b)[0];
    assert.equal(row5b, row5a);

    const wb2 = readXlsx(out);
    assert.equal(wb2.sheets[0].rows[3][2], '醫壘元戎（修訂題名）');
    assert.equal(wb2.sheets[0].rows[3][14], '新增備註');
    assert.equal(wb2.sheets[0].rows[110][1], '新增類目');
    assert.equal(wb2.sheets[0].rows[3][4], '300-0217', '相邻单元格不受影响');
    assert.equal(wb2.sheets[0].rows[4][2], beforeRows[4][2], '下一行不受影响');
    assert.equal(wb2.sheets[0].rowCount, 111);
  });

test('patchXlsx：真实样表经 openpyxl 打开，值与样式/合并/列宽保留',
  { skip: !HAS_SAMPLE ? '样表不存在' : (!HAS_PYTHON ? '未找到 Python/openpyxl' : false) }, () => {
    const buf = readFileSync(SAMPLE);
    const beforeRows = readXlsx(buf).sheets[0].rows;
    const before = unzipSync(buf);
    const s1a = entryText(before, 'xl/worksheets/sheet1.xml');
    const styleId = /s="(\d+)"/.exec(/<c r="C4"[^>]*>/.exec(s1a)[0])[1];
    const out = patchXlsx(buf, [{ sheetIndex: 0, row: 3, col: 2, value: '醫壘元戎（openpyxl 驗證）' }]);
    const dir = mkdtempSync(path.join(os.tmpdir(), 'xlsxio-sample-'));
    const file = path.join(dir, 'sample-patched.xlsx');
    writeFileSync(file, out);
    try {
      const code = [
        'import json, openpyxl',
        'wb = openpyxl.load_workbook(' + pythonPath(file) + ')',
        'ws = wb.worksheets[0]',
        'out = {',
        '  "names": wb.sheetnames,',
        '  "c4": ws["C4"].value,',
        '  "c4_style": ws["C4"].style_id,',
        '  "a1": ws["A1"].value,',
        '  "c5": ws["C5"].value,',
        '  "merged": [str(r) for r in ws.merged_cells.ranges],',
        '  "width_a": ws.column_dimensions["A"].width,',
        '  "width_f": ws.column_dimensions["F"].width,',
        '}',
        'print(json.dumps(out, ensure_ascii=False))',
      ].join('\n');
      const got = JSON.parse(runPython(code).trim());
      assert.deepEqual(got.names, ['sheet1']);
      assert.equal(got.c4, '醫壘元戎（openpyxl 驗證）');
      assert.equal(got.c4_style, Number(styleId), 'openpyxl 读到的样式索引应与原 XML s= 一致');
      assert.match(got.a1, /2026年/);
      assert.equal(got.c5, beforeRows[4][2]);
      assert.deepEqual(got.merged, ['A1:M1']);
      assert.equal(Math.round(got.width_a * 1000) / 1000, 7.637);
      assert.equal(Math.round(got.width_f), 99);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
