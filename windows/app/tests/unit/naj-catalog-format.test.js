import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  toHalfwidth, formatShelf, formatCreator, formatVersion, formatCopies,
  formatCategory, formatAutoFields,
} from '../../src/js/core/naj-catalog-format.js';

test('formatShelf：全角数字/连字符转半角，去標籤，异体字规范', () => {
  assert.equal(formatShelf('別０３８－０００１-0002'), '別038-0001-0002');
  assert.equal(formatShelf('請求番号：別００９－０００１'), '別009-0001');
  assert.equal(formatShelf('AＢＣ１２３'), 'ABC123');
});

test('formatCreator：按 2025 细则整理 〔朝代〕姓名 著作方式', () => {
  assert.equal(formatCreator('著者:朱熹（宋）'), '〔宋〕朱熹 撰');
  assert.equal(formatCreator('編者:黎庶昌（清）'), '〔清〕黎庶昌 編');
  assert.equal(formatCreator('注釈者:郭璞（晋）'), '〔晋〕郭璞 注');
  assert.equal(formatCreator('その他:何晏集解（魏）'), '〔魏〕何晏集解');
});

test('formatVersion：書誌事項 → 年號+版本類別', () => {
  assert.equal(formatVersion('刊本::清光緒:100000:'), '清光緒刻本');
  assert.equal(formatVersion('刊本:::'), '刻本');
  assert.equal(formatVersion('刻本'), '刻本');
  assert.equal(formatVersion('清康熙刻本'), '清康熙刻本');
});

test('formatCopies：冊→册、全角数字转半角', () => {
  assert.equal(formatCopies('５０冊'), '50册');
  assert.equal(formatCopies('1函5冊'), '1函5册');
});

test('formatCategory：内閣文庫漢籍分類 → 2025 類目', () => {
  assert.equal(formatCategory(['漢書', '叢書の部']), '類叢部·叢書類');
  assert.equal(formatCategory(['經部']), '經部');
  assert.equal(formatCategory(['漢書']), '');
});

test('formatAutoFields：字段级格式和异体字自动规范', () => {
  const out = formatAutoFields({
    shelf: '別０３８－０００１',
    author: '著者:朱熹（宋）',
    version: '刊本::清光緒:100000:',
    copies: '50冊',
    title: '爾雅碍字',
    category: ['漢書', '叢書の部'],
  });
  assert.equal(out.shelf, '別038-0001');
  assert.equal(out.author, '〔宋〕朱熹 撰');
  assert.equal(out.version, '清光緒刻本');
  assert.equal(out.copies, '50册');
  assert.equal(out.title, '爾雅礙字');
  assert.equal(out.category, '類叢部·叢書類');
});
