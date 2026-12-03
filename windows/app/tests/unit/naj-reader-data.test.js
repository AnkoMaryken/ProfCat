// ================================================
// tests/unit/naj-reader-data.test.js — 图像在线阅读纯数据层单测
// ================================================
// 夹具来自真实站点（2026-10）：
//   manifest_591091.json —— /api/iiif/591091/manifest.json 前 3 个 canvas
//   file_page_volumes.html —— /file/1081945（古逸叢書）前 3 册
// ================================================
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  imageRequestUrl, thumbnailUrl, pageNo, clampIndex, preloadIndexes,
  fitScale, zoomPercent, clampZoom, parseReaderVolumes, isFilePageUrl,
  readerRecordOf, progressKey, restoreIndex, READER_WIDTH, READER_HIGH_WIDTH,
} from '../../src/js/core/naj-reader-data.js';
import { parseManifest } from '../../src/js/core/naj-dl.js';

const FIX = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'naj');
const fx = (n) => readFileSync(join(FIX, n), 'utf8');
const man = parseManifest(fx('manifest_591091.json'));
const c0 = man.canvases[0];

test('imageRequestUrl：按目标宽度走 IIIF Image API，不直接拉 full/max', () => {
  assert.equal(
    imageRequestUrl(c0, 2400),
    c0.serviceId + '/full/!2400,2400/0/default.jpg',
  );
  assert.equal(
    imageRequestUrl(c0, READER_HIGH_WIDTH),
    c0.serviceId + '/full/!3000,3000/0/default.jpg',
  );
  // 目标不小于原图时直接 full/max（避免服务端无意义放大）
  assert.equal(
    imageRequestUrl({ ...c0, width: 2000 }, 9999),
    c0.serviceId + '/full/max/0/default.jpg',
  );
  // 宽度下限/上限兜底
  assert.match(imageRequestUrl(c0, 1), /\/full\/!320,320\/0\/default\.jpg$/);
  assert.match(imageRequestUrl(c0, 99999), /\/full\/!3000,3000\/0\/default\.jpg$/);
  // 没有 service 时退回清单原图
  assert.equal(imageRequestUrl({ imageUrl: 'https://x/y.jpg' }, 2400), 'https://x/y.jpg');
  assert.equal(imageRequestUrl(null), '');
  assert.equal(READER_WIDTH, 1600);
});

test('thumbnailUrl：优先清单 cover 缩略图，否则用 Image API 生成', () => {
  assert.equal(thumbnailUrl(c0), c0.thumbnail);
  assert.equal(
    thumbnailUrl({ serviceId: c0.serviceId }),
    c0.serviceId + '/full/!180,180/0/default.jpg',
  );
  assert.equal(thumbnailUrl({ imageUrl: 'https://x/y.jpg' }), 'https://x/y.jpg');
  assert.equal(thumbnailUrl(null), '');
});

test('页码工具：clamp / 预加载范围 / 1 起显示', () => {
  assert.equal(pageNo(0), 1);
  assert.equal(pageNo(85), 86);
  assert.equal(clampIndex(-3, 86), 0);
  assert.equal(clampIndex(999, 86), 85);
  assert.equal(clampIndex(4, 0), 0);
  assert.deepEqual(preloadIndexes(0, 5, 1), [0, 1]);
  assert.deepEqual(preloadIndexes(2, 5, 1), [1, 2, 3]);
  assert.deepEqual(preloadIndexes(4, 5, 2), [2, 3, 4]);
  assert.deepEqual(preloadIndexes(0, 0, 1), []);
});

test('fitScale：适宽 = 可用宽/图宽，整页 = 两者较小值', () => {
  const base = { viewW: 1000, viewH: 700, imgW: 2000, imgH: 3000, pad: 20 };
  assert.equal(fitScale({ ...base, mode: 'width' }), (1000 - 40) / 2000);
  assert.equal(fitScale({ ...base, mode: 'page' }), Math.min((1000 - 40) / 2000, (700 - 40) / 3000));
  // 非法尺寸不产生 NaN/Infinity
  assert.ok(Number.isFinite(fitScale({ viewW: 0, viewH: 0, imgW: 0, imgH: 0 })));
  assert.equal(zoomPercent(0.1234), 12);
  assert.equal(zoomPercent(0), 1);
  assert.equal(clampZoom(0), 1);
  assert.equal(clampZoom(99), 6);
});

test('parseReaderVolumes：沿用下载模块解析 /file/ 页，保留册号/册名/ID', () => {
  const p = parseReaderVolumes(fx('file_page_volumes.html'));
  assert.equal(p.bookTitle, '古逸叢書');
  assert.equal(p.total, 3);
  assert.deepEqual(p.volumes.map((v) => v.id), ['591227', '591091', '590950']);
  assert.deepEqual(p.volumes.map((v) => v.no), [1, 2, 3]);
  assert.equal(p.volumes[1].title, '爾雅３');
});

test('readerRecordOf / isFilePageUrl：从检索条目或详情记录取最小信息', () => {
  assert.equal(isFilePageUrl('https://www.digital.archives.go.jp/file/1081945'), true);
  assert.equal(isFilePageUrl('https://www.digital.archives.go.jp/item/591091'), false);
  assert.deepEqual(
    readerRecordOf({ id: '591091', title: '爾雅３', url: 'https://www.digital.archives.go.jp/item/591091' }),
    { id: '591091', title: '爾雅３', url: 'https://www.digital.archives.go.jp/item/591091', isBook: false, categoryPath: [], fields: [] },
  );
  assert.deepEqual(
    readerRecordOf({ title: '古逸叢書', url: 'https://www.digital.archives.go.jp/file/1081945' }),
    { id: '1081945', title: '古逸叢書', url: 'https://www.digital.archives.go.jp/file/1081945', isBook: true, categoryPath: [], fields: [] },
  );
  assert.equal(readerRecordOf({ title: '无 ID' }), null);
});

test('阅读进度键与恢复：非法/越界一律回到第 1 页', () => {
  assert.equal(progressKey('591091'), 'kanseki.naj.reader.pos.591091');
  assert.equal(restoreIndex('12', 86), 12);
  assert.equal(restoreIndex('-5', 86), 0);
  assert.equal(restoreIndex('999', 86), 85);
  assert.equal(restoreIndex('abc', 86), 0);
  assert.equal(restoreIndex('12', 0), 0);
});

test('parseManifest 兼容 IIIF Presentation 3（未来改版兜底）', () => {
  const v3 = {
    '@context': 'http://iiif.io/api/presentation/3/context.json',
    id: 'https://example.org/manifest',
    type: 'Manifest',
    label: { none: ['测试书'] },
    rights: 'https://example.org/rights',
    items: [{
      id: 'https://example.org/canvas/1',
      type: 'Canvas',
      width: 4000,
      height: 3000,
      label: { none: ['第一页'] },
      items: [{
        id: 'https://example.org/page/1',
        type: 'AnnotationPage',
        items: [{
          id: 'https://example.org/anno/1',
          type: 'Annotation',
          body: {
            id: 'https://example.org/image/1/full/max/0/default.jpg',
            type: 'Image',
            width: 4000,
            height: 3000,
            service: [{ id: 'https://example.org/image/1', type: 'ImageService3' }],
          },
        }],
      }],
    }],
  };
  const m = parseManifest(v3);
  assert.equal(m.version, 3);
  assert.equal(m.label, '测试书');
  assert.equal(m.pageCount, 1);
  assert.equal(m.canvases[0].label, '第一页');
  assert.equal(m.canvases[0].serviceId, 'https://example.org/image/1');
  assert.equal(imageRequestUrl(m.canvases[0], 2400), 'https://example.org/image/1/full/!2400,2400/0/default.jpg');
});
