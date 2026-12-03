// ================================================
// js/core/naj-reader-data.js — 国立公文书馆「图像在线阅读」纯数据层
// ================================================
// 本模块只做纯函数：从 IIIF canvas 生成取图地址、翻页/预加载范围、
// 缩放适配计算、册列表解析。不碰 DOM、网络与 Tauri，便于 node:test 完整单测。
//
// 实测（2026-10，/api/iiif/591091/manifest.json）：
//   · canvas 的 resource.service["@id"] 是 Image API 2 服务地址；
//   · /full/!1800,1800/0/default.jpg 可用，返回约 246KB 的 JPEG；
//   · 原站单次响应有 3000px 上限（full/max 亦只回 3000×2312）；
//   · 图像响应带 ACAO:*，但 Cache-Control 为 no-store，故阅读器必须做本地缓存
//     （桌面版由 Rust naj_reader_image 落盘；浏览器版只能靠内存）。
// ================================================
import { parseVolumeListPage } from './naj-dl.js';

/** 阅读器默认取图宽度：1600px 在适宽显示下已足够清晰，且比 2400px 少约一半流量/等待 */
export const READER_WIDTH = 1600;
/** 「高清」取图宽度（原站上限 3000，超出也只会回 3000） */
export const READER_HIGH_WIDTH = 3000;
/** 服务端 IIIF 最大输出边长（实测） */
export const IIIF_MAX_EDGE = 3000;
export const MIN_ZOOM = 0.05;
export const MAX_ZOOM = 6;

/** 把宽度限制在合理范围内 */
export function normalizeWidth(width) {
  const n = Math.round(Number(width) || READER_WIDTH);
  return Math.max(320, Math.min(IIIF_MAX_EDGE, n));
}

/**
 * 由 canvas 生成指定宽度的 IIIF Image API 取图地址。
 * 优先用 serviceId（可让服务端缩放，省流量）；没有 service 时退回清单里的原图地址。
 * @param {{serviceId?:string,imageUrl?:string,width?:number,height?:number}} canvas
 * @param {number} width 目标宽度（CSS px，服务端按比例缩放）
 */
export function imageRequestUrl(canvas, width = READER_WIDTH) {
  if (!canvas) return '';
  const w = normalizeWidth(width);
  const sid = String(canvas.serviceId || '').replace(/\/+$/, '');
  if (sid) {
    // 目标宽度 >= 原图宽度时直接要 max，避免服务端做无意义放大
    if (Number(canvas.width) > 0 && w >= Number(canvas.width)) {
      return sid + '/full/max/0/default.jpg';
    }
    return sid + '/full/!' + w + ',' + w + '/0/default.jpg';
  }
  return String(canvas.imageUrl || '');
}

/** 缩略图地址：清单自带 cover 缩略图优先，否则让 Image API 生成小图 */
export function thumbnailUrl(canvas, width = 180) {
  if (!canvas) return '';
  if (canvas.thumbnail) return canvas.thumbnail;
  const sid = String(canvas.serviceId || '').replace(/\/+$/, '');
  const w = Math.max(64, Math.min(400, Math.round(Number(width) || 180)));
  if (sid) return sid + '/full/!' + w + ',' + w + '/0/default.jpg';
  return String(canvas.imageUrl || '');
}

/** 页码显示：1 起 */
export function pageNo(index) {
  return Math.max(0, Number(index) || 0) + 1;
}

/** 把页码限制在 [0, total-1]，total<=0 时返回 0 */
export function clampIndex(index, total) {
  const n = Math.max(0, Number(total) || 0);
  if (!n) return 0;
  return Math.max(0, Math.min(n - 1, Math.round(Number(index) || 0)));
}

/** 当前页 + 前后各 radius 页（去重、有序、越界剔除） */
export function preloadIndexes(index, total, radius = 1) {
  const n = Math.max(0, Number(total) || 0);
  if (!n) return [];
  const cur = clampIndex(index, n);
  const r = Math.max(0, Math.round(Number(radius) || 0));
  const out = [];
  for (let i = cur - r; i <= cur + r; i++) {
    if (i >= 0 && i < n) out.push(i);
  }
  return out;
}

/**
 * 计算适应宽度/整页的缩放比例。
 * @param {{mode:'width'|'page'|'custom', viewW:number, viewH:number, imgW:number, imgH:number, pad?:number}} o
 * @returns {number} 相对原图 CSS 像素的倍率（img 宽 = imgW * scale）
 */
export function fitScale(o) {
  const viewW = Math.max(1, Number(o && o.viewW) || 1);
  const viewH = Math.max(1, Number(o && o.viewH) || 1);
  const imgW = Math.max(1, Number(o && o.imgW) || 1);
  const imgH = Math.max(1, Number(o && o.imgH) || 1);
  const pad = Math.max(0, Number(o && o.pad) || 0);
  const availW = Math.max(1, viewW - pad * 2);
  const availH = Math.max(1, viewH - pad * 2);
  const mode = (o && o.mode) || 'width';
  if (mode === 'page') return Math.min(availW / imgW, availH / imgH);
  return availW / imgW;
}

/** 缩放倍率 → 显示百分比（保留整数，最小 1%） */
export function zoomPercent(scale) {
  const n = Number(scale);
  if (!Number.isFinite(n) || n <= 0) return 1;
  return Math.max(1, Math.round(n * 100));
}

/** 限制缩放倍率在可用范围 */
export function clampZoom(scale) {
  const n = Number(scale);
  if (!Number.isFinite(n) || n <= 0) return 1;
  return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, n));
}

/**
 * 从 /file/<主册ID> 页面解析「这本书的全部册」。
 * 直接复用下载模块的解析器（同一套原站 HTML），只做展示字段整理。
 * @returns {{bookTitle:string,total:number,volumes:Array<{no:number,id:string,title:string,url:string}>}}
 */
export function parseReaderVolumes(html) {
  const p = parseVolumeListPage(html);
  return {
    bookTitle: p.bookTitle || '',
    total: p.total,
    volumes: (p.volumes || []).map((v) => ({
      no: v.no,
      id: v.id,
      title: v.title || ('第' + v.no + '册'),
      url: v.url || '',
    })),
  };
}

/** 判断检索条目是否指向「整部书」的目录页（/file/） */
export function isFilePageUrl(url) {
  return /\/file\/\d+/.test(String(url || ''));
}

/** 从检索条目/详情记录取出打开阅读器所需的最小信息（无 ID 返回 null） */
export function readerRecordOf(item) {
  if (!item) return null;
  const raw = item.id || item.url || item.pageUrl || '';
  const m = String(raw).match(/(\d{3,})\s*$/);
  const id = m ? m[1] : '';
  if (!id) return null;
  const url = item.url || item.pageUrl || '';
  return {
    id,
    title: item.title || '',
    url,
    isBook: isFilePageUrl(url),
    categoryPath: Array.isArray(item.categoryPath) ? item.categoryPath.slice() : [],
    fields: Array.isArray(item.fields)
      ? item.fields.map((x) => ({ label: x && x.label ? String(x.label) : '', value: x && x.value != null ? String(x.value) : '' }))
      : [],
  };
}

/** 打开时恢复上次阅读页（localStorage 键；读不到按第 1 页） */
export function progressKey(volumeId) {
  return 'kanseki.naj.reader.pos.' + String(volumeId || '');
}

/** 校验并返回可恢复的页码（0 起）；非法/越界返回 0 */
export function restoreIndex(raw, total) {
  const n = Math.max(0, Number(total) || 0);
  if (!n) return 0;
  const i = Number(raw);
  if (!Number.isFinite(i)) return 0;
  return clampIndex(i, n);
}
