#!/usr/bin/env node
/* ================================================================
 * tests/run_acceptance.js — 网页版验收自动门禁（可重复运行）
 * ----------------------------------------------------------------
 * 把《网页版验收规则》里可自动化的部分固化成一个串行命令：
 *   1) 起始静态扫描（仓库根 *.html 的原生对话框 / 外链静态依赖）
 *   2) 确认 8765 静态服务确实在服务本仓库根目录
 *   3) Playwright 逐页逐状态验收（默认 6 页 × 5 状态，独立 context 隔离存储）
 *
 * 用法：
 *   node tests/run_acceptance.js                  # 全量
 *   node tests/run_acceptance.js --quick          # 只跑 1440 浅色（冒烟）
 *   node tests/run_acceptance.js --pages=index.html,guide.html
 *   node tests/run_acceptance.js --shots          # 额外存 1440 浅色/暗色截图
 *   node tests/run_acceptance.js --help
 *
 * 退出码：0 = 全部 PASS/SKIP；1 = 有 FAIL；2 = 参数错误。
 * 依赖：仅 playwright-core 与 Node 内置模块；浏览器配置见 tests/helpers/config.js。
 *
 * 约定：
 *   · 全程串行，不并发启动浏览器；遇到浏览器/端口冲突等 60s 后重试，绝不杀进程。
 *   · 每页每状态使用独立 browser context（localStorage 天然隔离）。
 *   · 页面默认超时 15s；单页导航/readyState 超时 45s（kanseki 需加载 9.6MB 数据）。
 *   · console.error / requestfailed / HTTP>=400 一律如实 FAIL，不做静默过滤；
 *     若人工判断为环境噪声，应在报告里单独说明，而不是让脚本悄悄放过。
 *   · 静态扫描口径对齐《网页版验收规则》G11：原生对话框白名单为
 *     admin.html（基线 28 处）与 settings.html（基线 5 处），仅打印提示、不阻断；
 *     其余根目录 HTML 出现 alert/confirm/prompt 即 FAIL。
 *     口径为「仓库根 *.html」，故规则里提到的 pwa.js .prompt() 不在扫描范围内。
 * ================================================================ */
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');

const { CHROME_PATH, playwrightCorePath, BASE_URL } = require('./helpers/config');

// ================================================================
// 一、常量与配置
// ================================================================
const ROOT = path.resolve(__dirname, '..');
// 站内页面基址：BASE_URL 默认是 http://localhost:8765/index.html
const SITE_BASE = /\/index\.html$/i.test(BASE_URL)
  ? BASE_URL.replace(/index\.html$/i, '')
  : BASE_URL.replace(/\/?$/, '/');
const ORIGIN = new URL(BASE_URL).origin;
const SHOT_DIR = path.join(ROOT, '.workbuddy', 'screenshots', 'acceptance');

const VIEWPORT_HEIGHT = 900;          // 统一视口高度（宽随状态变化）
const SETTLE_MS = 500;                // load 之后再静置，等 defer 脚本/站点导航注入完成
const PAGE_TIMEOUT = 15000;           // 页面默认超时（验收要求）
const NAV_TIMEOUT = 45000;            // 单页导航 / readyState 超时（验收要求）
const RETRY_WAIT_MS = 60000;          // 浏览器/端口冲突时的等待时长
const MAX_LAUNCH_ATTEMPTS = 3;

// 根目录 HTML 静态扫描的排除目录（根目录扫描天然不含；显式声明验收口径）
const SCAN_EXCLUDED_DIRS = ['app', 'promo', '.workbuddy', 'node_modules'];
// 《网页版验收规则》G11：admin.html（28 处）、settings.html（5 处）为历史遗留白名单，
// 仅在报告里打印提示、不阻断门禁；白名单之外的文件出现原生对话框即 FAIL。
const DIALOG_WHITELIST = new Set(['admin.html', 'settings.html']);
// 规则 G11 记录的基线数量（仅用于提示核对，不单独作为 FAIL 依据）
const DIALOG_WHITELIST_BASELINE = { 'admin.html': 28, 'settings.html': 5 };

// 默认页面（顺序即执行顺序）
const DEFAULT_PAGES = [
  'index.html',
  'kanseki.html',
  'catalog.html?tab=0',
  'guide.html',
  'changelog.html',
  'embed.html'
];

// 支持简繁切换的页面（其余页在「1440 简繁」状态下 SKIP）
const SUPPORTED_LANG_PAGES = new Set(['index.html', 'kanseki.html']);

// 默认状态：1440/1280/1100 浅色、1440 暗色、1440 简繁
const ALL_STATES = [
  { key: '1440-light', label: '1440浅色', width: 1440, kind: 'light' },
  { key: '1280-light', label: '1280浅色', width: 1280, kind: 'light' },
  { key: '1100-light', label: '1100浅色', width: 1100, kind: 'light' },
  { key: '1440-dark',  label: '1440暗色', width: 1440, kind: 'dark'  },
  { key: '1440-lang',  label: '1440简繁', width: 1440, kind: 'lang'  }
];

// 需要 --shots 截图的 1440 状态
const SHOT_STATE_KEYS = new Set(['1440-light', '1440-dark']);

// ================================================================
// 二、参数解析 / 用法
// ================================================================
function printUsage() {
  console.log([
    '用法：node tests/run_acceptance.js [选项]',
    '',
    '选项：',
    '  --pages=index.html,guide.html  只验收指定页面（逗号分隔；catalog 可带 ?tab=0/1/2）',
    '  --quick                        只跑 1440 浅色状态（快速冒烟）',
    '  --shots                        额外把 1440 浅色 + 1440 暗色截图存到',
    '                                 .workbuddy/screenshots/acceptance/（该目录已 gitignore）',
    '  -h, --help                     显示本帮助并退出',
    '',
    '默认页面：' + DEFAULT_PAGES.join('、'),
    '默认状态：1440 浅色、1280 浅色、1100 浅色、1440 暗色、1440 简繁（仅 index/kanseki）'
  ].join('\n'));
}

/** 解析单个页面参数：返回 { raw, file, base, tab, key, url } */
function parsePageSpec(raw) {
  const normalized = String(raw || '').trim();
  if (!normalized) throw new Error('页面参数不能为空');

  const [filePart, queryPart = ''] = normalized.split('?');
  const file = filePart.replace(/^\.?\//, '');
  if (!/^[A-Za-z0-9._-]+\.html$/i.test(file)) {
    throw new Error('页面名不合法：' + normalized);
  }

  const base = file.replace(/\.html$/i, '');
  const knownBases = new Set(DEFAULT_PAGES.map((p) => p.split('?')[0].replace(/\.html$/i, '')));
  if (!knownBases.has(base)) {
    throw new Error('不在验收范围内的页面：' + normalized +
      '（可用：index / kanseki / catalog / guide / changelog / embed）');
  }

  // catalog 有三个 tab 链接，高亮校验需要知道当前 tab
  let tab = null;
  if (base === 'catalog') {
    const qs = new URLSearchParams(queryPart);
    tab = qs.get('tab') || '0';
    if (!['0', '1', '2'].includes(tab)) {
      throw new Error('catalog 的 tab 只支持 0/1/2：' + normalized);
    }
  }

  return {
    raw: normalized,
    file,
    base,
    tab,
    key: base + (tab ? '-tab' + tab : ''),
    url: SITE_BASE + normalized
  };
}

/** 解析命令行参数；未知参数打印用法并 exit 2 */
function parseArgs(argv) {
  const opts = { quick: false, shots: false, pageSpecs: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--quick') {
      opts.quick = true;
    } else if (arg === '--shots') {
      opts.shots = true;
    } else if (arg === '--help' || arg === '-h') {
      printUsage();
      process.exit(0);
    } else if (arg.startsWith('--pages=')) {
      const raw = arg.slice('--pages='.length);
      if (!raw.trim()) {
        console.error('错误：--pages 不能为空');
        printUsage();
        process.exit(2);
      }
      opts.pageSpecs = raw.split(',').map((s) => s.trim()).filter(Boolean);
    } else {
      console.error('未知参数：' + arg);
      printUsage();
      process.exit(2);
    }
  }

  const rawPages = opts.pageSpecs || DEFAULT_PAGES;
  const seen = new Set();
  const pageSpecs = [];
  try {
    for (const raw of rawPages) {
      const spec = parsePageSpec(raw);
      if (seen.has(spec.raw)) continue;
      seen.add(spec.raw);
      pageSpecs.push(spec);
    }
  } catch (err) {
    console.error('参数错误：' + err.message);
    printUsage();
    process.exit(2);
  }
  if (!pageSpecs.length) {
    console.error('参数错误：没有可执行的页面');
    printUsage();
    process.exit(2);
  }
  opts.pageSpecs = pageSpecs;
  return opts;
}

// ================================================================
// 三、结果输出与统计
// ================================================================
const STARTED_AT = Date.now();
const tally = { pass: 0, fail: 0, skip: 0 };

/** 输出一行 PASS/FAIL/SKIP，并累计统计 */
function emit(status, pageLabel, stateLabel, name, detail) {
  const suffix = detail ? ' | ' + detail : '';
  console.log(status + '  [' + pageLabel + '][' + stateLabel + '] ' + name + suffix);
  if (status === 'PASS') tally.pass++;
  else if (status === 'FAIL') tally.fail++;
  else if (status === 'SKIP') tally.skip++;
}

/** 输出一条检查项：{ status, name, detail } */
function emitEntry(entry, pageLabel, stateLabel) {
  emit(entry.status, pageLabel, stateLabel, entry.name, entry.detail || '');
}

/** 截断长文本，避免报告行过长 */
function clip(text, max) {
  const s = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  const limit = max || 160;
  return s.length > limit ? s.slice(0, limit) + '…' : s;
}

/** 汇总一组字符串（去重、限量）用于 FAIL 详情 */
function summarizeItems(items, max) {
  const limit = max || 3;
  const list = items.map((x) => clip(x, 160));
  const uniq = Array.from(new Set(list));
  const head = uniq.slice(0, limit).join(' ;; ');
  return uniq.length > limit ? head + ' ;; …共 ' + uniq.length + ' 条' : head;
}

/** 汇总扫描命中：文件:行号 片段 */
function summarizeHits(hits, max) {
  const limit = max || 5;
  const parts = hits.slice(0, limit).map((h) => h.file + ':' + h.line + ' ' + clip(h.text, 90));
  if (hits.length > limit) parts.push('…另 ' + (hits.length - limit) + ' 处');
  return parts.join(' ;; ');
}

/** 结束：打印中文汇总行、设置退出码、挂退出守卫（项目历史坑） */
function finish() {
  const seconds = Math.round((Date.now() - STARTED_AT) / 1000);
  console.log('\n===== 网页版验收：' + tally.pass + ' 通过，' + tally.fail + ' 失败，' +
    tally.skip + ' 跳过（耗时 ' + seconds + 's）=====');

  const exitCode = tally.fail > 0 ? 1 : 0;
  process.exitCode = exitCode;
  // 退出守卫：项目历史坑 —— 断言全绿但 Playwright 残留句柄让 node 进程不退出。
  // unref() 的定时器不会阻止正常退出；若仍有残留句柄，800ms 后强制退出。
  setTimeout(() => process.exit(exitCode), 800).unref();
}

// ================================================================
// 四、WCAG 相对亮度 / 对比度（自行实现，不引第三方库）
// ================================================================
function parseColor(colorText) {
  if (!colorText) return null;
  const m = String(colorText).match(
    /rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*(?:,\s*([\d.]+)\s*)?\)/
  );
  if (!m) return null;
  return {
    r: parseFloat(m[1]),
    g: parseFloat(m[2]),
    b: parseFloat(m[3]),
    a: m[4] === undefined ? 1 : parseFloat(m[4])
  };
}

/** 半透明前景色按 alpha 合成到不透明背景上 */
function blendOver(fg, bg) {
  const a = fg.a === undefined ? 1 : fg.a;
  return {
    r: fg.r * a + bg.r * (1 - a),
    g: fg.g * a + bg.g * (1 - a),
    b: fg.b * a + bg.b * (1 - a),
    a: 1
  };
}

/** sRGB 单通道线性化 */
function srgbToLinear(channel) {
  const c = channel / 255;
  return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

/** WCAG 相对亮度 */
function relativeLuminance(rgb) {
  return 0.2126 * srgbToLinear(rgb.r) +
    0.7152 * srgbToLinear(rgb.g) +
    0.0722 * srgbToLinear(rgb.b);
}

/** WCAG 对比度 (L1 + 0.05) / (L2 + 0.05) */
function contrastRatio(fg, bg) {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

// ================================================================
// 五、静态扫描（脚本开始时执行一次）
// ================================================================
/**
 * G11 特别豁免：pwa.js:126 的 deferredPrompt.prompt() 是 PWA 安装提示，
 * 不是阻断式对话框。本脚本只扫描仓库根 *.html，pwa.js 本不在范围内；
 * 这里仍显式按调用形态排除，避免将来把扫描扩到根目录 JS 时误报。
 */
function isPwaDeferredPrompt(line) {
  return /deferredPrompt\s*\.\s*prompt\s*\(\s*\)/.test(line);
}

/** 判断一行是否引入外链静态依赖（<a> 外链不计） */
function hasExternalStaticDependency(line) {
  return (
    // <script src="http... / <script src='https...'
    /<\s*script\b[^>]*\bsrc\s*=\s*["']\s*https?:/i.test(line) ||
    // <link rel="stylesheet" href="http..."
    /<\s*link\b[^>]*\brel\s*=\s*["'][^"']*stylesheet[^"']*["'][^>]*\bhref\s*=\s*["']\s*https?:/i.test(line) ||
    // 兼容 href 写在 rel 前面的写法
    /<\s*link\b[^>]*\bhref\s*=\s*["']\s*https?:[^>]*\brel\s*=\s*["'][^"']*stylesheet/i.test(line) ||
    // CSS @import url(http...) / @import "http..."
    /@import\s+(?:url\(\s*)?["']?\s*https?:/i.test(line)
  );
}

/**
 * 扫描仓库根的 *.html（排除 app/、promo/、.workbuddy/、node_modules/）。
 * (a) 除 admin.html 历史遗留外，不得出现 alert(/confirm(/prompt(
 * (b) 不得出现 <script src="http、<link rel="stylesheet" href="http、@import url(http 外链依赖
 */
function scanRootHtml() {
  const entries = [];
  const files = fs.readdirSync(ROOT)
    .filter((name) => /\.html$/i.test(name))
    .filter((name) => {
      try { return fs.statSync(path.join(ROOT, name)).isFile(); } catch (e) { return false; }
    })
    .sort();

  // 根目录扫描天然不会进入排除目录；这里仍显式过滤一遍，防止将来改成递归后口径走样
  const normalizedRoot = ROOT.replace(/\\/g, '/') + '/';
  const scannedFiles = files.filter((name) => {
    const rel = normalizedRoot + name;
    return !SCAN_EXCLUDED_DIRS.some((dir) => rel.includes('/' + dir + '/'));
  });

  const dialogHits = [];
  const whitelistedHits = [];
  const externalHits = [];

  for (const name of scannedFiles) {
    let text = '';
    try {
      text = fs.readFileSync(path.join(ROOT, name), 'utf8');
    } catch (err) {
      entries.push({
        status: 'FAIL',
        name: '静态扫描可读取：' + name,
        detail: '读取失败：' + clip(err.message, 120)
      });
      continue;
    }
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      // (a) 原生阻断式对话框
      if (/\b(alert|confirm|prompt)\s*\(/.test(line) && !isPwaDeferredPrompt(line)) {
        const rec = { file: name, line: i + 1, text: line.trim() };
        if (DIALOG_WHITELIST.has(name)) whitelistedHits.push(rec);
        else dialogHits.push(rec);
      }
      // (b) 外链静态依赖
      if (hasExternalStaticDependency(line)) {
        externalHits.push({ file: name, line: i + 1, text: line.trim() });
      }
    }
  }

  entries.push({
    status: dialogHits.length === 0 ? 'PASS' : 'FAIL',
    name: '根目录 HTML 无原生阻断对话框（alert/confirm/prompt）',
    detail: dialogHits.length
      ? '实测 ' + dialogHits.length + ' 处：' + summarizeHits(dialogHits)
      : '已扫描 ' + scannedFiles.length + ' 个根目录 HTML'
  });

  entries.push({
    status: externalHits.length === 0 ? 'PASS' : 'FAIL',
    name: '根目录 HTML 无外链静态依赖（script/link/@import）',
    detail: externalHits.length
      ? '实测 ' + externalHits.length + ' 处：' + summarizeHits(externalHits)
      : '已扫描 ' + scannedFiles.length + ' 个根目录 HTML'
  });

  // G11 白名单基线核对：历史遗留文件里的原生对话框只允许持平或减少，
  // 超过基线（新增 alert/confirm/prompt）即 FAIL，不能只打印提示放行。
  const whitelistCounts = new Map();
  for (const hit of whitelistedHits) {
    whitelistCounts.set(hit.file, (whitelistCounts.get(hit.file) || 0) + 1);
  }
  const whitelistExceeded = [];
  for (const [fileName, count] of whitelistCounts) {
    const baseline = DIALOG_WHITELIST_BASELINE[fileName];
    if (baseline !== undefined && count > baseline) {
      whitelistExceeded.push(fileName + ' ' + count + ' 处（基线 ' + baseline + '）');
    }
  }
  const whitelistSummary = Array.from(DIALOG_WHITELIST).map(function (fileName) {
    return fileName + ' ' + (whitelistCounts.get(fileName) || 0) + ' 处';
  }).join('、');
  entries.push({
    status: whitelistExceeded.length === 0 ? 'PASS' : 'FAIL',
    name: '白名单历史对话框数量未超基线（不得新增 alert/confirm/prompt）',
    detail: whitelistExceeded.length
      ? '超过基线：' + whitelistExceeded.join('；')
      : whitelistSummary + '（基线 admin.html 28 / settings.html 5）'
  });

  return { entries, dialogHits, whitelistedHits, externalHits, scannedFiles };
}

// ================================================================
// 六、静态服务校验（确认 8765 服务的是本仓库根）
// ================================================================
/** HTTP GET 取二进制响应体（支持一次重定向） */
function httpGetBuffer(urlStr, timeoutMs) {
  return new Promise((resolve, reject) => {
    const target = new URL(urlStr);
    const lib = target.protocol === 'https:' ? https : http;
    const req = lib.get(target, { timeout: timeoutMs || 8000 }, (res) => {
      // 跟随一次重定向（本地静态服务一般不会用到）
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        resolve(httpGetBuffer(new URL(res.headers.location, target).href, timeoutMs));
        return;
      }
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('请求超时')));
    req.on('error', reject);
  });
}

/** 校验 8765 端口服务的内容确实来自本仓库：拿 site-nav.js 字节做比对 */
async function verifyStaticServer() {
  const navUrl = new URL('site-nav.js', BASE_URL).href;
  const name = '静态服务可访问且指向本仓库根';
  try {
    const local = fs.readFileSync(path.join(ROOT, 'site-nav.js'));
    const res = await httpGetBuffer(navUrl, 8000);
    if (res.status !== 200) {
      return { status: 'FAIL', name, detail: navUrl + ' 返回 HTTP ' + res.status };
    }
    if (!res.body.equals(local)) {
      return {
        status: 'FAIL',
        name,
        detail: navUrl + ' 内容与本仓库 site-nav.js 不一致（服务可能指向了别的目录）'
      };
    }
    return { status: 'PASS', name, detail: ORIGIN };
  } catch (err) {
    return {
      status: 'FAIL',
      name,
      detail: ORIGIN + ' 无法访问：' + clip(err.message, 140) +
        '（不要杀进程；请确认静态服务并报告 lead）'
    };
  }
}

// ================================================================
// 七、浏览器与页面工具
// ================================================================
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function firstLine(err) {
  return clip(String((err && err.message) || err || '未知错误'), 180);
}

/** 启动 Chromium；冲突/失败时等 60s 重试（不杀任何进程） */
async function launchBrowserWithRetry() {
  const { chromium } = require(playwrightCorePath());
  const launchOptions = {
    executablePath: CHROME_PATH,
    headless: true,
    args: ['--no-sandbox', '--disable-gpu']
  };
  let lastError = null;
  for (let attempt = 1; attempt <= MAX_LAUNCH_ATTEMPTS; attempt++) {
    try {
      return await chromium.launch(launchOptions);
    } catch (err) {
      lastError = err;
      if (attempt >= MAX_LAUNCH_ATTEMPTS) break;
      console.log('提示  [总控][-] 浏览器启动失败，' + (RETRY_WAIT_MS / 1000) +
        's 后重试（第 ' + attempt + '/' + MAX_LAUNCH_ATTEMPTS + ' 次）：' + firstLine(err));
      await sleep(RETRY_WAIT_MS);
    }
  }
  throw lastError;
}

/** 导航；失败（多为并发/端口冲突）等 60s 重试一次 */
async function gotoWithRetry(page, url) {
  let lastError = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      await page.goto(url, { waitUntil: 'load', timeout: NAV_TIMEOUT });
      return;
    } catch (err) {
      lastError = err;
      if (attempt >= 2) break;
      console.log('提示  [总控][-] 页面加载失败，' + (RETRY_WAIT_MS / 1000) +
        's 后重试：' + url + '（' + firstLine(err) + '）');
      await sleep(RETRY_WAIT_MS);
    }
  }
  throw lastError;
}

/** 等 readyState === complete（kanseki 需加载 9.6MB 数据） */
async function waitForDocumentComplete(page) {
  await page.waitForFunction(
    () => document.readyState === 'complete',
    null,
    { timeout: NAV_TIMEOUT }
  );
}

/** 等 documentElement 的 data-theme 变为期望值（主题由各页内联脚本读取 localStorage 后写入） */
async function waitForDataTheme(page, theme, timeoutMs) {
  try {
    await page.waitForFunction(
      (expected) => document.documentElement.getAttribute('data-theme') === expected,
      theme,
      { timeout: timeoutMs || 5000 }
    );
    return true;
  } catch (err) {
    return false;
  }
}

/** 等某个元素文本包含指定字符串 */
async function waitTextIncludes(page, selector, needle, timeoutMs) {
  try {
    await page.waitForFunction(
      (args) => {
        const el = document.querySelector(args.selector);
        return !!el && (el.innerText || '').includes(args.needle);
      },
      { selector, needle },
      { timeout: timeoutMs || 5000 }
    );
    return true;
  } catch (err) {
    return false;
  }
}

/** 新 context：注入一次性存储清理（隔离 localStorage 的简繁/主题记忆） */
async function newIsolatedContext(browser, state) {
  const context = await browser.newContext({
    viewport: { width: state.width, height: VIEWPORT_HEIGHT }
  });
  await context.addInitScript(() => {
    try {
      // sessionStorage 标记随标签页存活：只在首次进入时清空 localStorage，
      // 后续 reload（暗色/简繁持久化验证）必须保留用户选择。
      if (sessionStorage.getItem('__acceptance_seeded')) return;
      sessionStorage.setItem('__acceptance_seeded', '1');
      localStorage.clear();
    } catch (e) { /* 隐私模式等场景忽略 */ }
  });
  return context;
}

// ------- 页面内执行的采集函数（必须自包含，不能引用 Node 侧变量） -------

/**
 * 采集新顶栏（V2.0，site-nav.js 生成）与页面溢出快照。
 * 结构：header.app-header > .header-inner > [#mHamburger, a.header-brand, nav.header-nav, .header-actions]
 */
function collectHeaderSnapshotInPage() {
  const rectOf = (el) => {
    const r = el.getBoundingClientRect();
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
  };
  const textOf = (el) => (el && el.textContent ? el.textContent : "").trim();

  const header = document.querySelector("header.app-header");
  const headerCount = document.querySelectorAll("header.app-header").length;
  const webNavStripCount = document.querySelectorAll(".web-nav-strip").length;
  const inner = header ? header.querySelector(".header-inner") : null;
  const brand = header ? header.querySelector(".header-brand") : null;
  const nav = header ? header.querySelector(".header-nav") : null;
  const actions = header ? header.querySelector(".header-actions") : null;
  const dropdown = nav ? nav.querySelector(".nav-dropdown") : null;
  const dropdownBtn = dropdown ? dropdown.querySelector(".nav-dropdown-btn") : null;
  const dropdownMenu = dropdown ? dropdown.querySelector(".nav-dropdown-menu") : null;
  const anchors = nav ? Array.from(nav.querySelectorAll(":scope > a")) : [];
  const menuItems = dropdownMenu ? Array.from(dropdownMenu.querySelectorAll("a")) : [];

  // “在视口内”只核对可见控件（隐藏的 #mHamburger、默认收起的下拉菜单项不参与）
  const visibleControls = [];
  if (brand) visibleControls.push(brand);
  anchors.forEach((a) => visibleControls.push(a));
  if (dropdownBtn) visibleControls.push(dropdownBtn);
  if (actions) {
    Array.from(actions.querySelectorAll("button")).forEach((btn) => {
      if (btn.offsetParent !== null) visibleControls.push(btn);
    });
  }
  const viewportFailures = [];
  visibleControls.forEach((el) => {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return;
    if (r.left < -1 || r.right > window.innerWidth + 1 || r.top < -1 || r.bottom > window.innerHeight + 1) {
      viewportFailures.push({ tag: el.tagName, id: el.id || "", text: textOf(el).slice(0, 16), rect: rectOf(el) });
    }
  });

  return {
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    docScrollWidth: document.documentElement.scrollWidth,
    docClientWidth: document.documentElement.clientWidth,
    headerCount,
    webNavStripCount,
    header: header ? { display: getComputedStyle(header).display, rect: rectOf(header) } : null,
    inner: inner ? { rect: rectOf(inner) } : null,
    brand: brand ? {
      text: textOf(brand.querySelector("h1")),
      hasImg: !!brand.querySelector("img"),
      insideHeader: header.contains(brand),
      rect: rectOf(brand)
    } : null,
    nav: nav ? {
      insideHeader: header.contains(nav),
      rect: rectOf(nav),
      anchors: anchors.map((a) => ({
        text: textOf(a),
        href: a.getAttribute("href"),
        fontSize: getComputedStyle(a).fontSize,
        active: a.classList.contains("active"),
        rect: rectOf(a)
      })),
      dropdownBtn: dropdownBtn ? {
        text: textOf(dropdownBtn),
        fontSize: getComputedStyle(dropdownBtn).fontSize,
        active: dropdownBtn.classList.contains("active"),
        wrapperActive: dropdown ? dropdown.classList.contains("active") : false,
        rect: rectOf(dropdownBtn)
      } : null,
      menuItems: menuItems.map((a) => ({
        text: textOf(a),
        href: a.getAttribute("href"),
        active: a.classList.contains("active")
      }))
    } : null,
    actions: actions ? {
      insideHeader: header.contains(actions),
      rect: rectOf(actions),
      marginLeft: getComputedStyle(actions).marginLeft,
      themeToggle: !!document.getElementById("themeToggle"),
      userDropdown: (() => {
        const user = actions.querySelector(".user-dropdown");
        return user ? { text: textOf(user), hasLogin: textOf(user).indexOf("登录") >= 0 } : null;
      })(),
      langSwitch: !!actions.querySelector(".lang-switch"),
      langBtnS: !!document.getElementById("langBtnS"),
      langBtnT: !!document.getElementById("langBtnT")
    } : null,
    viewportFailures
  };
}

/** 验证 is-embed 时整条顶栏隐藏，并移除标记（回归护栏） */
function collectEmbedStateInPage() {
  const root = document.documentElement;
  const header = document.querySelector("header.app-header");
  const displayOf = () => (header ? getComputedStyle(header).display : null);
  const before = displayOf();
  const classBefore = root.classList.contains("is-embed");
  root.classList.add("is-embed");
  const during = displayOf();
  root.classList.remove("is-embed");
  const after = displayOf();
  const classAfter = root.classList.contains("is-embed");
  return { before, during, after, classBefore, classAfter };
}

/** 采集暗色下的主题属性与 body 实际背景/文字色 */
function collectDarkInfoInPage() {
  const body = document.body;
  const colorOf = getComputedStyle(body).color;
  // body 背景有可能透明：向上找到第一个非透明背景，才是页面实际底色
  const effectiveBackground = (el) => {
    let cur = el;
    while (cur) {
      const bg = getComputedStyle(cur).backgroundColor || '';
      const m = bg.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*(?:,\s*([\d.]+)\s*)?\)/);
      if (m) {
        const alpha = m[4] === undefined ? 1 : parseFloat(m[4]);
        if (alpha > 0) return bg;
      }
      cur = cur.parentElement;
    }
    return 'rgb(255, 255, 255)';
  };
  return {
    themeAttr: document.documentElement.getAttribute('data-theme'),
    bodyColor: colorOf,
    bodyBackground: effectiveBackground(body)
  };
}

// ================================================================
// 八、单项断言辅助
// ================================================================
/**
 * 新顶栏的当前页高亮期望：
 *   · link 型（index/kanseki/catalog/embed）：对应直接子链接 a.active；
 *   · doc 型（guide/changelog）：说明文档按钮 .nav-dropdown-btn.active，且菜单对应项 a.active。
 */
function expectedNavActive(pageSpec) {
  switch (pageSpec.base) {
    case "guide": return { type: "doc", text: "使用介绍" };
    case "changelog": return { type: "doc", text: "更新日志" };
    case "catalog": return { type: "link", text: "编目规范" };
    case "kanseki": return { type: "link", text: "古籍类目查询" };
    case "embed": return { type: "link", text: "快速跳转" };
    case "index":
    default: return { type: "link", text: "纪年查询" };
  }
}

/**
 * 简繁校验（仅 index / kanseki；验收规则第 10 条）
 * 返回单条检查项：{ status, name, detail }
 */
async function runLangChecks(page, pageSpec, pageErrors) {
  if (pageSpec.file === 'index.html') {
    const init = await page.evaluate(() => {
      const api = window.KansekiLang;
      const head = document.getElementById('tableHead');
      let stored = null;
      try { stored = localStorage.getItem('kanseki_lang'); } catch (e) { stored = null; }
      return {
        ready: !!(api && typeof api.get === 'function' && typeof api.set === 'function'),
        lang: api && typeof api.get === 'function' ? api.get() : null,
        headText: head ? head.innerText : '',
        stored
      };
    });

    const headTrad0 = init.headText.includes('中國年號');
    let headSimp = false;
    let headTrad2 = false;
    let langS = null;
    let langT = null;

    if (init.ready) {
      await page.evaluate(() => window.KansekiLang.set('s'));
      headSimp = await waitTextIncludes(page, '#tableHead', '中国年号', 5000);
      langS = await page.evaluate(() => window.KansekiLang.get());

      await page.evaluate(() => window.KansekiLang.set('t'));
      headTrad2 = await waitTextIncludes(page, '#tableHead', '中國年號', 5000);
      langT = await page.evaluate(() => window.KansekiLang.get());
    }

    const ok = init.ready && headTrad0 && headSimp && headTrad2 && pageErrors.length === 0;
    return {
      status: ok ? 'PASS' : 'FAIL',
      name: '简繁切换（默认繁体 → set(s) 简体 → set(t) 恢复）',
      detail: '接口就绪=' + init.ready +
        '；初始表头含「中國年號」=' + headTrad0 +
        '；set("s") 后含「中国年号」=' + headSimp + '（get=' + langS + '）' +
        '；set("t") 后恢复=' + headTrad2 + '（get=' + langT + '）' +
        '；pageerror=' + pageErrors.length
    };
  }

  // kanseki.html：默认繁体 → set('s') → 刷新后保持 's'
  // 注意：kanseki 没有 #tableHead，只能以 KansekiLang.get() 的返回值断言。
  const init = await page.evaluate(() => {
    const api = window.KansekiLang;
    return {
      ready: !!(api && typeof api.get === 'function' && typeof api.set === 'function'),
      lang: api && typeof api.get === 'function' ? api.get() : null
    };
  });

  let g0 = init.lang;
  let g1 = null;
  let stored = null;
  let g2 = null;
  let reloadError = '';
  if (init.ready) {
    await page.evaluate(() => window.KansekiLang.set('s'));
    g1 = await page.evaluate(() => window.KansekiLang.get());
    stored = await page.evaluate(() => {
      try { return localStorage.getItem('kanseki_lang'); } catch (e) { return null; }
    });
    try {
      await page.reload({ waitUntil: 'load', timeout: NAV_TIMEOUT });
      await waitForDocumentComplete(page);
      await page.waitForFunction(
        () => !!(window.KansekiLang && typeof window.KansekiLang.get === 'function'),
        null,
        { timeout: PAGE_TIMEOUT }
      );
      await page.waitForTimeout(400);
      g2 = await page.evaluate(() => window.KansekiLang.get());
    } catch (err) {
      reloadError = firstLine(err);
    }
  }

  const ok = init.ready && g0 === 't' && g1 === 's' && !reloadError && g2 === 's' && pageErrors.length === 0;
  return {
    status: ok ? 'PASS' : 'FAIL',
    name: '简繁切换与刷新持久化（默认繁体 → set(s) → 刷新仍为 s）',
    detail: '接口就绪=' + init.ready +
      '；默认=' + g0 + '（期望 t）' +
      '；set("s") 后=' + g1 + '（期望 s）' +
      '；localStorage=' + stored +
      '；刷新后=' + g2 + '（期望 s）' +
      (reloadError ? '；刷新异常=' + reloadError : '') +
      '；pageerror=' + pageErrors.length
  };
}

// ================================================================
// 九、单页单状态验收
// ================================================================
/**
 * 跑一个 page × state 组合，返回检查项数组（顺序对应验收规则 1-10）。
 * 每个组合独立 context；失败不抛异常，尽量把已采集到的信息都带进报告。
 */
async function runOneState(browser, pageSpec, state, opts) {
  const entries = [];
  let context = null;
  let page = null;

  try {
    context = await newIsolatedContext(browser, state);
    page = await context.newPage();
    page.setDefaultTimeout(PAGE_TIMEOUT);
    page.setDefaultNavigationTimeout(NAV_TIMEOUT);

    // ---- 事件监听：pageerror / console.error / requestfailed / HTTP>=400 / dialog ----
    const pageErrors = [];
    const consoleErrors = [];
    const requestFailures = [];
    const httpErrors = [];
    const dialogs = [];

    page.on('pageerror', (err) => {
      pageErrors.push(firstLine(err));
    });
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(clip(msg.text(), 220));
    });
    page.on('requestfailed', (req) => {
      const failure = req.failure();
      requestFailures.push(clip((req.url() || '') + ' :: ' +
        ((failure && failure.errorText) || 'unknown'), 200));
    });
    page.on('response', (res) => {
      if (res.status() >= 400) httpErrors.push(res.status() + ' ' + clip(res.url(), 160));
    });
    page.on('dialog', (dialog) => {
      dialogs.push(dialog.type() + ': ' + clip(dialog.message(), 120));
      dialog.dismiss().catch(() => { /* 出现即 FAIL，但仍要先关掉，避免页面卡死 */ });
    });

    // ---- 进入页面 ----
    await gotoWithRetry(page, pageSpec.url);
    await waitForDocumentComplete(page);
    await page.waitForTimeout(SETTLE_MS);

    // ---- 暗色：写 localStorage.theme='dark' 后 reload（验收规则第 9 条）----
    // 说明：初始浅色主题因页而异（index/kanseki/catalog 的 <html> 自带 data-theme="light"，
    // guide/changelog/embed 初始无 data-theme 属性），故暗色断言一律以「reload 后行为」为准。
    if (state.kind === 'dark') {
      await page.evaluate(() => localStorage.setItem('theme', 'dark'));
      await page.reload({ waitUntil: 'load', timeout: NAV_TIMEOUT });
      await waitForDocumentComplete(page);
      await waitForDataTheme(page, 'dark', 5000);
      await page.waitForTimeout(300);
    }

    // ---- 采集页面状态 ----
    const headerSnapshot = await page.evaluate(collectHeaderSnapshotInPage);
    const embedState = await page.evaluate(collectEmbedStateInPage);
    const darkInfo = state.kind === 'dark'
      ? await page.evaluate(collectDarkInfoInPage)
      : null;

    // ---- 简繁状态：标准检查跑完后，再做切换/持久化专项 ----
    let langEntry = null;
    if (state.kind === 'lang') {
      langEntry = await runLangChecks(page, pageSpec, pageErrors);
    }

    // ---- 截图（--shots，仅 1440 浅色/暗色）----
    if (opts.shots && SHOT_STATE_KEYS.has(state.key)) {
      try {
        const shotPath = path.join(SHOT_DIR, pageSpec.key + '_' + state.key + '.png');
        await page.screenshot({ path: shotPath });
        console.log('提示  [' + pageSpec.raw + '][' + state.label + '] 截图：' +
          path.relative(ROOT, shotPath));
      } catch (err) {
        console.log('提示  [' + pageSpec.raw + '][' + state.label + '] 截图失败：' + firstLine(err));
      }
    }

    // ============================================================
    // 生成检查项（PASS/FAIL 行）
    // ============================================================

    // 规则 1：0 pageerror
    entries.push({
      status: pageErrors.length === 0 ? 'PASS' : 'FAIL',
      name: '0 个 pageerror',
      detail: pageErrors.length ? '实测 ' + pageErrors.length + ' 条：' + summarizeItems(pageErrors) : ''
    });

    // 规则 2：console.error 计数 0
    entries.push({
      status: consoleErrors.length === 0 ? 'PASS' : 'FAIL',
      name: '0 个 console.error',
      detail: consoleErrors.length
        ? '实测 ' + consoleErrors.length + ' 条：' + summarizeItems(consoleErrors)
        : ''
    });

    // 规则 3：requestfailed 与 HTTP>=400 均为 0
    const trafficOk = requestFailures.length === 0 && httpErrors.length === 0;
    entries.push({
      status: trafficOk ? 'PASS' : 'FAIL',
      name: '0 个 requestfailed 且 0 个 HTTP>=400',
      detail: trafficOk
        ? ''
        : 'requestfailed=' + requestFailures.length +
          (requestFailures.length ? '（' + summarizeItems(requestFailures) + '）' : '') +
          '；HTTP>=400=' + httpErrors.length +
          (httpErrors.length ? '（' + summarizeItems(httpErrors) + '）' : '')
    });

    // 规则 4：无横向溢出
    const overflowPx = headerSnapshot.docScrollWidth - headerSnapshot.docClientWidth;
    entries.push({
      status: overflowPx <= 1 ? 'PASS' : 'FAIL',
      name: '无横向溢出',
      detail: overflowPx <= 1
        ? ''
        : 'scrollWidth=' + headerSnapshot.docScrollWidth + ' clientWidth=' +
          headerSnapshot.docClientWidth + '（超出 ' + overflowPx + 'px）'
    });

    // ============================================================
    // 新顶栏（V2.0，site-nav.js 统一生成）断言
    // 替换旧口径：不再有 .web-nav-strip / 8 链接 / 水平居中
    // ============================================================
    const navExpect = expectedNavActive(pageSpec);
    const nav = headerSnapshot.nav;
    const actions = headerSnapshot.actions;

    // 规则 5a：结构 —— 恰好 1 个 header.app-header、0 个 .web-nav-strip
    const structureFailures = [];
    if (headerSnapshot.headerCount !== 1) {
      structureFailures.push("header.app-header 数量=" + headerSnapshot.headerCount + "（期望 1）");
    }
    if (headerSnapshot.webNavStripCount !== 0) {
      structureFailures.push(".web-nav-strip 数量=" + headerSnapshot.webNavStripCount + "（期望 0）");
    }
    entries.push({
      status: structureFailures.length === 0 ? "PASS" : "FAIL",
      name: "顶栏结构：header.app-header 恰 1 个、旧 .web-nav-strip 为 0",
      detail: structureFailures.length ? structureFailures.join("；") : ""
    });

    // 规则 5b：品牌 —— .header-brand h1 文本；品牌在左、导航紧随其后
    const brandFailures = [];
    const brand = headerSnapshot.brand;
    if (!brand) {
      brandFailures.push(".header-brand 不存在");
    } else {
      if (brand.text !== "Prof.Cat") {
        brandFailures.push(".header-brand h1 文本=" + JSON.stringify(brand.text) +
          "（期望 \"Prof.Cat\"）");
      }
      if (!brand.hasImg) brandFailures.push(".header-brand 内缺少 logo img");
      if (!brand.insideHeader) brandFailures.push(".header-brand 不在 header.app-header 内");
      if (!nav) {
        brandFailures.push(".header-nav 不存在，无法校验「品牌在左、导航紧随品牌」");
      } else if (!(brand.rect.right <= nav.rect.left + 1)) {
        brandFailures.push("品牌右边界=" + brand.rect.right.toFixed(1) +
          "px 未在导航左边界=" + nav.rect.left.toFixed(1) + "px 左侧（期望品牌在左、导航紧随）");
      }
      if (headerSnapshot.inner && brand.rect.left < headerSnapshot.inner.rect.left - 1) {
        brandFailures.push("品牌左边界=" + brand.rect.left.toFixed(1) +
          "px 超出内容区左边界=" + headerSnapshot.inner.rect.left.toFixed(1) + "px");
      }
    }
    entries.push({
      status: brandFailures.length === 0 ? "PASS" : "FAIL",
      name: "顶栏品牌：.header-brand h1 为「Prof.Cat」且在左",
      detail: brandFailures.length ? brandFailures.join("；") : ""
    });

    // 规则 5c：导航内容与字号 —— 4 个直接子链接文本集合 + 说明文档按钮 + 13.5px
    const navFailures = [];
    const EXPECTED_NAV_TEXTS = ["纪年查询", "编目规范", "古籍类目查询", "快速跳转"];
    if (!nav) {
      navFailures.push(".header-nav 不存在");
    } else {
      const anchorTexts = nav.anchors.map((a) => a.text);
      if (anchorTexts.length !== 4) {
        navFailures.push(".header-nav > a 数量=" + anchorTexts.length + "（期望 4）");
      }
      const gotSet = anchorTexts.slice().sort().join("|");
      const wantSet = EXPECTED_NAV_TEXTS.slice().sort().join("|");
      if (gotSet !== wantSet) {
        navFailures.push("链接文本集合=" + JSON.stringify(anchorTexts) +
          "（期望 " + JSON.stringify(EXPECTED_NAV_TEXTS) + "）");
      }
      if (!nav.dropdownBtn) {
        navFailures.push(".nav-dropdown-btn 不存在");
      } else if (nav.dropdownBtn.text.indexOf("说明文档") < 0) {
        navFailures.push(".nav-dropdown-btn 文本=" + JSON.stringify(nav.dropdownBtn.text) +
          "（期望含「说明文档」）");
      }
      const badFonts = [];
      nav.anchors.forEach((a) => {
        if (a.fontSize !== "13.5px") badFonts.push((a.text || "链接") + "=" + a.fontSize);
      });
      if (nav.dropdownBtn && nav.dropdownBtn.fontSize !== "13.5px") {
        badFonts.push((nav.dropdownBtn.text || "说明文档") + "=" + nav.dropdownBtn.fontSize);
      }
      if (badFonts.length) {
        navFailures.push("computed font-size 非 13.5px：" + summarizeItems(badFonts));
      }
    }
    entries.push({
      status: navFailures.length === 0 ? "PASS" : "FAIL",
      name: "顶栏导航：4 个链接 + 说明文档按钮，文本与 13.5px 字号正确",
      detail: navFailures.length ? navFailures.join("；") : ""
    });

    // 规则 5d：当前页高亮 —— 按新顶栏规则断言
    const activeFailures = [];
    if (!nav) {
      activeFailures.push(".header-nav 不存在，无法校验高亮");
    } else {
      const activeAnchors = nav.anchors.filter((a) => a.active).map((a) => a.text);
      const activeMenuItems = nav.menuItems.filter((a) => a.active).map((a) => a.text);
      const btnActive = !!(nav.dropdownBtn && nav.dropdownBtn.active);
      const wrapperActive = !!(nav.dropdownBtn && nav.dropdownBtn.wrapperActive);
      if (navExpect.type === "link") {
        if (activeAnchors.length !== 1 || activeAnchors[0] !== navExpect.text) {
          activeFailures.push("a.active 文本=" + JSON.stringify(activeAnchors) +
            "（期望恰好 [" + JSON.stringify(navExpect.text) + "]）");
        }
        if (btnActive) activeFailures.push("说明文档按钮不应高亮");
      } else {
        if (!btnActive) activeFailures.push("说明文档按钮 .nav-dropdown-btn 应高亮");
        if (!wrapperActive) activeFailures.push(".nav-dropdown 应带 active 类");
        if (activeMenuItems.length !== 1 || activeMenuItems[0] !== navExpect.text) {
          activeFailures.push("说明文档菜单 a.active 文本=" + JSON.stringify(activeMenuItems) +
            "（期望恰好 [" + JSON.stringify(navExpect.text) + "]）");
        }
        if (activeAnchors.length !== 0) {
          activeFailures.push("直接子链接不应高亮，实测 a.active=" + JSON.stringify(activeAnchors));
        }
      }
    }
    entries.push({
      status: activeFailures.length === 0 ? "PASS" : "FAIL",
      name: "顶栏高亮：当前页 active 规则正确（链接型 / 说明文档型）",
      detail: activeFailures.length ? activeFailures.join("；") : ""
    });

    // 规则 5e：右侧操作区 —— 靠右、#themeToggle、.user-dropdown 含「登录」
    const actionFailures = [];
    if (!actions) {
      actionFailures.push(".header-actions 不存在");
    } else {
      if (!actions.insideHeader) actionFailures.push(".header-actions 不在 header.app-header 内");
      if (!actions.themeToggle) actionFailures.push("#themeToggle 不存在");
      if (!actions.userDropdown) {
        actionFailures.push(".user-dropdown 不存在");
      } else if (!actions.userDropdown.hasLogin) {
        actionFailures.push(".user-dropdown 文本=" + JSON.stringify(actions.userDropdown.text) +
          "（期望含「登录」）");
      }
      if (nav && !(actions.rect.left > nav.rect.right - 1)) {
        actionFailures.push("操作区左边界=" + actions.rect.left.toFixed(1) +
          "px 未在导航右边界=" + nav.rect.right.toFixed(1) + "px 右侧");
      }
      if (headerSnapshot.inner) {
        const rightGap = headerSnapshot.inner.rect.right - actions.rect.right;
        if (rightGap > 40 || rightGap < -1) {
          actionFailures.push("操作区右边界距内容区右边界=" + rightGap.toFixed(1) +
            "px（期望靠右，<=40px）");
        }
      }
    }
    entries.push({
      status: actionFailures.length === 0 ? "PASS" : "FAIL",
      name: "顶栏右侧：.header-actions 靠右、含 #themeToggle 与「登录」.user-dropdown",
      detail: actionFailures.length ? actionFailures.join("；") : ""
    });

    // 规则 5f：简繁按钮能力差异（index/kanseki 必须有；其他页没有属页面能力差异，不判失败）
    if (pageSpec.base === "index" || pageSpec.base === "kanseki") {
      const langFailures = [];
      if (!actions) {
        langFailures.push(".header-actions 不存在，无法校验简繁按钮");
      } else {
        if (!actions.langSwitch) langFailures.push("index/kanseki 应有 .header-actions .lang-switch");
        if (!actions.langBtnS) langFailures.push("#langBtnS 不存在");
        if (!actions.langBtnT) langFailures.push("#langBtnT 不存在");
      }
      entries.push({
        status: langFailures.length === 0 ? "PASS" : "FAIL",
        name: "顶栏简繁按钮：index/kanseki 含 .lang-switch 与 #langBtnS/#langBtnT",
        detail: langFailures.length ? langFailures.join("；") : ""
      });
    } else {
      entries.push({
        status: "PASS",
        name: "顶栏简繁按钮：本页无简繁能力（页面能力差异，不判失败）",
        detail: actions && actions.langSwitch ? "实测存在 .lang-switch（按能力差异仍放行）" : ""
      });
    }

    // 规则 5g：is-embed 时整条顶栏隐藏（回归护栏）
    const embedOk = embedState.during === "none" && embedState.classAfter === false;
    entries.push({
      status: embedOk ? "PASS" : "FAIL",
      name: "顶栏内嵌：is-embed 时 .app-header display:none（验后移除标记）",
      detail: embedOk
        ? ""
        : "加 is-embed 后 .app-header display=" + JSON.stringify(embedState.during) +
          "（期望 \"none\"）；移除后仍带 is-embed=" + embedState.classAfter +
          "；加前 display=" + JSON.stringify(embedState.before) +
          "；移除后 display=" + JSON.stringify(embedState.after)
    });

    // 规则 5h：可见的导航链接与顶栏按钮都在视口内
    const viewportFailures = headerSnapshot.viewportFailures;
    entries.push({
      status: viewportFailures.length === 0 ? "PASS" : "FAIL",
      name: "顶栏视口：导航链接与按钮均在视口内",
      detail: viewportFailures.length
        ? "实测 " + viewportFailures.length + " 个控件越界：" + summarizeItems(
            viewportFailures.map((v) => (v.id || v.text || v.tag) +
              " left=" + v.rect.left.toFixed(1) + " right=" + v.rect.right.toFixed(1))
          )
        : ""
    });

    // 规则 8：0 阻断式对话框
    entries.push({
      status: dialogs.length === 0 ? 'PASS' : 'FAIL',
      name: '0 个阻断式对话框',
      detail: dialogs.length
        ? '实测 ' + dialogs.length + ' 个：' + summarizeItems(dialogs)
        : ''
    });

    // 规则 9（仅 1440 暗色）：data-theme=dark；body 背景相对亮度 < 0.35；正文对比度 >= 4.5
    if (state.kind === 'dark') {
      const bg = parseColor(darkInfo.bodyBackground);
      const fgRaw = parseColor(darkInfo.bodyColor);
      const themeOk = darkInfo.themeAttr === 'dark';
      let luminance = null;
      let ratio = null;
      let colorOk = false;
      if (bg && fgRaw) {
        const fg = fgRaw.a < 1 ? blendOver(fgRaw, bg) : fgRaw;
        luminance = relativeLuminance(bg);
        ratio = contrastRatio(fg, bg);
        colorOk = luminance < 0.35 && ratio >= 4.5;
      }
      const darkOk = themeOk && colorOk;
      entries.push({
        status: darkOk ? 'PASS' : 'FAIL',
        name: '暗色主题生效且 body 背景亮度低、正文对比度 >= 4.5:1',
        detail: darkOk
          ? ''
          : 'data-theme=' + JSON.stringify(darkInfo.themeAttr) + '（期望 "dark"）' +
            '；body 背景=' + JSON.stringify(darkInfo.bodyBackground) +
            '（相对亮度=' + (luminance === null ? '无法解析' : luminance.toFixed(4)) + '，期望 <0.35）' +
            '；body 文字=' + JSON.stringify(darkInfo.bodyColor) +
            '（对比度=' + (ratio === null ? '无法解析' : ratio.toFixed(2)) + ':1，期望 >=4.5）'
      });
    }

    // 规则 10（仅 1440 简繁）：index / kanseki 的切换与持久化
    if (state.kind === 'lang' && langEntry) {
      entries.push(langEntry);
    }
  } catch (err) {
    entries.push({
      status: 'FAIL',
      name: '状态执行异常',
      detail: firstLine(err)
    });
  } finally {
    if (page) await page.close().catch(() => {});
    if (context) await context.close().catch(() => {});
  }

  return entries;
}

// ================================================================
// 十、主流程
// ================================================================
async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const states = opts.quick ? [ALL_STATES[0]] : ALL_STATES;

  console.log('网页版验收门禁 · tests/run_acceptance.js');
  console.log('站点基址：' + SITE_BASE);
  console.log('验收页面：' + opts.pageSpecs.map((p) => p.raw).join('、'));
  console.log('验收状态：' + states.map((s) => s.label).join('、') +
    (opts.quick ? '（--quick 冒烟，仅 1440 浅色）' : ''));
  console.log('---------------------------------------------------------------');

  // ---- 1) 脚本开始即做一次静态扫描 ----
  const scan = scanRootHtml();
  for (const entry of scan.entries) emitEntry(entry, '静态扫描', '-');
  if (scan.whitelistedHits.length) {
    // 白名单文件只打印提示：G11 要求「不得新增」，基线数量记录在验收规则里
    const counts = new Map();
    for (const hit of scan.whitelistedHits) {
      counts.set(hit.file, (counts.get(hit.file) || 0) + 1);
    }
    const parts = [];
    for (const [fileName, count] of counts) {
      const baseline = DIALOG_WHITELIST_BASELINE[fileName];
      const baselineText = baseline === undefined
        ? '基线未记录'
        : (count === baseline ? '基线 ' + baseline : '基线 ' + baseline + '，与基线不一致，请复核');
      parts.push(fileName + ' ' + count + ' 处（' + baselineText + '）');
    }
    console.log('提示  [静态扫描][-] ' + parts.join('、') +
      ' 原生对话框属历史遗留白名单（网页版验收规则 G11，不得新增），已打印提示并放行');
  }
  if (scan.dialogHits.length) {
    console.log('提示  [静态扫描][-] 以上非白名单文件的命中项应由 lead 决定修复或明确扩展白名单；' +
      '本脚本不擅自放宽验收规则。');
  }

  // ---- 2) 静态服务校验（不是本仓库根就停下，绝不杀进程）----
  const serverEntry = await verifyStaticServer();
  emitEntry(serverEntry, '静态服务', '-');
  if (serverEntry.status !== 'PASS') {
    console.log('提示  [总控][-] 静态服务异常：请确认 8765 端口服务的是本仓库根目录；' +
      '不要杀掉已有进程，报告 lead 处理。');
    finish();
    return;
  }

  // ---- 3) 逐页逐状态串行验收 ----
  if (opts.shots) {
    fs.mkdirSync(SHOT_DIR, { recursive: true });
  }

  let browser = null;
  try {
    browser = await launchBrowserWithRetry();
    console.log('提示  [总控][-] Chromium 已启动，开始串行验收（' +
      opts.pageSpecs.length + ' 页 × ' + states.length + ' 状态）');

    for (const pageSpec of opts.pageSpecs) {
      for (const state of states) {
        // 简繁状态只覆盖支持简繁的页面，其余页 SKIP
        if (state.kind === 'lang' && !SUPPORTED_LANG_PAGES.has(pageSpec.file)) {
          emit('SKIP', pageSpec.raw, state.label,
            '简繁状态（页面不支持简繁切换，按验收规则 SKIP）', '');
          continue;
        }

        // 若浏览器中途断开（例如被外部清理），等 60s 后重新拉起
        if (!browser || !browser.isConnected()) {
          console.log('提示  [总控][-] 浏览器连接已断开，' + (RETRY_WAIT_MS / 1000) +
            's 后重新启动');
          await sleep(RETRY_WAIT_MS);
          browser = await launchBrowserWithRetry();
        }

        const entries = await runOneState(browser, pageSpec, state, opts);
        for (const entry of entries) emitEntry(entry, pageSpec.raw, state.label);
      }
    }
  } finally {
    if (browser) await browser.close().catch(() => {});
  }

  finish();
}

main().catch((err) => {
  emit('FAIL', '总控', '-', '运行异常', firstLine(err));
  finish();
});
