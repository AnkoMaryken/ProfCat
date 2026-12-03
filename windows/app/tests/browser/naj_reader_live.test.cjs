// ================================================
// tests/browser/naj_reader_live.test.cjs — 国立公文书馆图像在线阅读 真窗口实测
// -------------------------------------------------
// 用真 exe + CDP 驱动 WebView2，验证完整链路：
//   界面 → window.__najReaderOpen → naj_fetch（清单）→ Rust naj_reader_image
//   → 本机缓存 → <img> 显示 → 翻页/缩略图/高清/关闭
//
// 前置：node scripts/build.mjs && cd tauri && cargo build --release
// 用法：node app/tests/browser/naj_reader_live.test.cjs
// ================================================
const { pathToFileURL } = require('url');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const http = require('http');
const fs = require('fs');
const config = require('../../../tests/helpers/config.js');

const EXE = path.join(__dirname, '..', '..', 'tauri', 'target', 'release', 'kanseki-app.exe');
const PORT = 9226;
const TL = 180000;

for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'ALL_PROXY', 'all_proxy']) delete process.env[k];
process.env.NO_PROXY = '*';
process.env.no_proxy = '*';

function killApp() {
  try { execFileSync('taskkill', ['/F', '/IM', 'kanseki-app.exe'], { stdio: 'ignore' }); } catch (_) { }
  try { execFileSync('taskkill', ['/F', '/IM', 'msedgewebview2.exe'], { stdio: 'ignore' }); } catch (_) { }
}
// 任何异常退出都清理真窗口，避免 WebView2 锁住 exe / 用户数据目录
process.on('exit', killApp);
process.on('uncaughtException', (e) => { console.error(e); killApp(); process.exit(1); });
process.on('unhandledRejection', (e) => { console.error(e); killApp(); process.exit(1); });
function waitForCdp(timeoutMs = 40000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const tick = () => {
      const req = http.get({ host: '127.0.0.1', port: PORT, path: '/json/version' }, (res) => {
        let body = '';
        res.on('data', (c) => { body += c; });
        res.on('end', () => resolve(body));
      });
      req.on('error', () => { if (Date.now() > deadline) resolve(null); else setTimeout(tick, 500); });
    };
    tick();
  });
}

(async () => {
  const pw = await import(pathToFileURL(config.playwrightCorePath()).href);
  const chromium = pw.default.chromium || pw.chromium;
  if (!fs.existsSync(EXE)) { console.log('!! 未找到 exe:', EXE); process.exit(2); }
  const results = [];
  const ok = (name, cond, extra = '') => {
    results.push((cond ? 'PASS' : 'FAIL') + ' | ' + name + (extra ? ' | ' + extra : ''));
    console.log((cond ? '  ✔ ' : '  ✘ ') + name + (extra ? '  [' + extra + ']' : ''));
  };

  killApp();
  await new Promise((r) => setTimeout(r, 1200));
  const env = Object.assign({}, process.env);
  for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'ALL_PROXY', 'all_proxy']) delete env[k];
  env.NO_PROXY = '*'; env.no_proxy = '*';
  env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--remote-debugging-port=' + PORT + ' --no-sandbox';
  const child = spawn(EXE, [], { cwd: path.dirname(EXE), env, detached: true, stdio: 'ignore' });
  child.unref();

  console.log('启动 exe（CDP ' + PORT + '）...');
  if (!await waitForCdp()) { console.log('!! CDP 未就绪'); killApp(); process.exit(1); }
  const browser = await chromium.connectOverCDP('http://127.0.0.1:' + PORT, { timeout: 30000 });
  let page = null;
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    for (const c of browser.contexts()) {
      for (const p of c.pages()) {
        if (/devtools/.test(p.url())) continue;
        try { if (await p.evaluate(() => !!document.getElementById('app'))) { page = p; break; } } catch (_) { }
      }
      if (page) break;
    }
    if (page) break;
    await new Promise((r) => setTimeout(r, 600));
  }
  if (!page) { console.log('!! 未找到应用页面'); await browser.close(); killApp(); process.exit(1); }
  page.on('pageerror', (e) => console.log('  PAGEERROR: ' + e.message));
  await page.evaluate(() => {
    try { localStorage.setItem('kanseki_intro_enabled', '0'); } catch (_) { }
    const o = document.getElementById('introOverlay');
    if (o) o.remove();
    document.documentElement.classList.remove('intro-lock');
  });
  await page.waitForSelector('#view-najdb', { state: 'attached', timeout: 30000 });
  await page.locator('.nav-item[data-view="najdb"]').click();
  await page.waitForSelector('#view-najdb.active', { timeout: 30000 });
  await page.waitForFunction(() => !!window.__najReaderOpen, null, { timeout: 30000 });

  const state = () => page.evaluate(() => window.__najReaderState());
  const waitState = async (fn, timeout = TL) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      const s = await state().catch(() => null);
      if (s && fn(s)) return s;
      await page.waitForTimeout(500);
    }
    return null;
  };

  console.log('\n[1] 打开单册阅读器（/item/591091，86 页）');
  await page.evaluate(() => {
    try { localStorage.removeItem('kanseki.naj.reader.pos.591091'); } catch (_) { }
    try { localStorage.removeItem('kanseki.naj.reader.pos.591227'); } catch (_) { }
    // 清掉本用例可能产生的编目草稿/比例尺，避免污染真实使用数据
    for (const k of ['kanseki.naj.reader.catalog.v1.volume:591091', 'kanseki.naj.reader.catalog.v1.book:1081945', 'kanseki.naj.reader.scale.v1.591091', 'kanseki.naj.reader.scale.v1.591227']) {
      try { localStorage.removeItem(k); } catch (_) { }
    }
  });
  await page.evaluate(() => window.__najReaderOpen({
    id: '591091', title: '爾雅３',
    url: 'https://www.digital.archives.go.jp/item/591091',
  }));
  ok('阅读器遮罩已显示', await page.locator('#najReader:not([hidden])').count() === 1);
  let s = await waitState((x) => x.open && x.pageCount === 86);
  ok('清单解析出 86 页', !!s, JSON.stringify(s));
  ok('标题含「爾雅３」', /爾雅/.test(await page.locator('#nrTitle').textContent()));
  ok('页总数显示 86', (await page.locator('#nrPageTotal').textContent()) === '86');
  const imgOk = await page.waitForFunction(() => {
    const img = document.getElementById('nrImg');
    return !!img && img.naturalWidth > 0;
  }, null, { timeout: TL }).then(() => true).catch(() => false);
  ok('首页图像已渲染（先显示 cover 预览）', imgOk);
  const fullOk = await page.waitForFunction(() => {
    const img = document.getElementById('nrImg');
    return !!img && img.naturalWidth >= 1500 && !img.classList.contains('is-preview');
  }, null, { timeout: TL }).then(() => true).catch(() => false);
  ok('完整图像替换预览（宽 ≥ 1500）', fullOk);
  const imgW = await page.evaluate(() => document.getElementById('nrImg').naturalWidth);
  ok('完整图像宽度 ≥ 1500', imgW >= 1500, 'naturalWidth=' + imgW);
  const fitInfo = await page.evaluate(() => {
    const img = document.getElementById('nrImg');
    const st = document.getElementById('nrStage');
    const a = img.getBoundingClientRect();
    return { ih: a.height, sh: st.clientHeight };
  });
  ok('默认打开为整页显示', fitInfo.ih <= fitInfo.sh + 3,
    'image=' + Math.round(fitInfo.ih) + ' stage=' + fitInfo.sh);
  await page.hover('#nrStage');
  await page.mouse.wheel(0, 120);
  s = await waitState((x) => x.index === 1, 8000);
  ok('滚轮向下可翻到下一页', !!s, JSON.stringify(s));
  await page.waitForTimeout(320);
  await page.mouse.wheel(0, -120);
  s = await waitState((x) => x.index === 0, 8000);
  ok('滚轮向上可翻到上一页', !!s, JSON.stringify(s));
  const src = await page.evaluate(() => document.getElementById('nrImg').src.slice(0, 16));
  ok('图像经 Rust 以 data URL 提供（不是直连原站）', src.startsWith('data:image/jpeg'), src);

  const themeBg = () => page.evaluate(() => {
    const c = getComputedStyle(document.getElementById('najReader')).backgroundColor;
    const n = (c.match(/\d+/g) || []).map(Number);
    return n.length >= 3 ? Math.round((n[0] + n[1] + n[2]) / 3) : -1;
  });
  const lightAvg = await themeBg();
  ok('浅色外观下阅读器为浅色（平均 RGB ≥ 180）', lightAvg >= 180, 'avg=' + lightAvg);
  await page.evaluate(() => { document.documentElement.setAttribute('data-theme', 'dark'); });
  await page.waitForTimeout(350);
  const darkAvg = await themeBg();
  ok('深色外观下阅读器跟随变深（平均 RGB ≤ 90）', darkAvg <= 90, 'avg=' + darkAvg);
  await page.screenshot({ path: path.join(__dirname, '..', '..', '.shot_naj_reader_dark.png') });
  await page.evaluate(() => { document.documentElement.removeAttribute('data-theme'); });
  await page.waitForTimeout(250);
  ok('标题栏灵动岛在阅读时出现', (await page.locator('#tbIsland:not([hidden])').count()) === 1);
  await page.click('#tbIslandHome');
  await page.waitForTimeout(110);
  await page.screenshot({ path: path.join(__dirname, '..', '..', '.shot_naj_island.png') });
  ok('灵动岛「主页面」可收起阅读器', await page.locator('#najReader').isHidden());
  ok('收起阅读器后灵动岛仍显示且高亮「主页面」',
    (await page.locator('#tbIsland:not([hidden])').count()) === 1
    && (await page.locator('#tbIslandHome.on').count()) === 1);
  await page.click('#tbIslandReader');
  await page.waitForSelector('#najReader:not([hidden])', { timeout: 8000 });
  ok('灵动岛「阅读器」可恢复阅读器', (await page.locator('#najReader:not([hidden])').count()) === 1);

  console.log('\n[1a] 日藏汉籍数据库核对');
  await page.click('[data-nr-kanseki-lookup]');
  const kdbOpen = await page.waitForSelector('#nrKdbDrop', { timeout: 5000 }).then(() => true).catch(() => false);
  ok('阅读器可打开日藏汉籍数据库核对浮窗', kdbOpen);
  if (kdbOpen) {
    const kdbDone = await page.waitForFunction(() => {
      const b = document.querySelector('#nrKdbDrop .nr-kdb-body');
      return b && !/正在连接/.test(b.textContent || '');
    }, null, { timeout: 180000 }).then(() => true).catch(() => false);
    ok('日藏汉籍数据库核对返回结果或明确未命中', kdbDone,
      kdbDone ? (await page.locator('#nrKdbDrop .nr-kdb-body').textContent() || '').slice(0, 120) : 'timeout');
    await page.screenshot({ path: path.join(__dirname, '..', '..', '.shot_naj_kdb.png') });
    await page.click('#nrKdbDrop [data-kdb-close]');
  }

  console.log('\n[1b] 编目面板与比例尺测量');
  await page.click('#nrCatBtn');
  await page.waitForSelector('#nrCat:not([hidden])', { timeout: 5000 });
  ok('右侧编目面板已打开', await page.locator('#nrCat:not([hidden])').count() === 1);
  ok('编目有〔〕与□快捷复制键', (await page.locator('[data-nr-copy-symbol]').count()) === 2,
    'symbols=' + await page.locator('[data-nr-copy-symbol]').count());
  await page.click('[data-nr-copy-symbol="〔〕"]');
  await page.waitForTimeout(120);
  ok('编目表单 13 个业务字段', (await page.locator('#nrCatFields .nr-cat-field').count()) === 13,
    'fields=' + await page.locator('#nrCatFields .nr-cat-field').count());
  ok('工具栏不再显示「测量」按钮', (await page.locator('[data-nr-measure-toggle]').count()) === 0);
  ok('测量面板文案为 设置比例尺/矩形/直线/清除比例尺',
    (await page.locator('#nrCalibrateBtn').textContent()) === '设置比例尺'
    && (await page.locator('#nrMeasureRectBtn').textContent()) === '矩形'
    && (await page.locator('#nrMeasureLineBtn').textContent()) === '直线'
    && (await page.locator('[data-nr-meas-clear]').textContent()) === '清除比例尺');
  ok('已知长度默认 1 cm', (await page.locator('#nrScaleCm').inputValue()) === '1',
    await page.locator('#nrScaleCm').inputValue());
  ok('所有字段均可换行（textarea）且无必填星号',
    (await page.locator('#nrCatFields textarea').count()) === 13
    && (await page.locator('#nrCatFields input').count()) === 0
    && (await page.locator('#nrCatFields .nr-req:visible').count()) === 0);
  ok('类目右侧有 AI 判断按钮', (await page.locator('#nrCatFields [data-nr-ai-category]').count()) === 1);
  ok('已去掉「含序号」复制', (await page.locator('[data-nr-copy-row]').count()) === 0);
  ok('阅读器有「导出本页」「下载本书」', (await page.locator('#nrDownloadImage').textContent()).indexOf('导出本页') >= 0
    && (await page.locator('#nrDownloadBook').count()) === 1);
  await page.fill('#nrcat-title', '测试编目·爾雅３');
  await page.waitForTimeout(400);
  ok('标题已写入草稿', (await page.locator('#nrcat-title').inputValue()) === '测试编目·爾雅３');
  ok('自动填充撰著者（注釈者）', /郭璞/.test(await page.locator('#nrcat-author').inputValue()),
    await page.locator('#nrcat-author').inputValue());
  ok('自动填充索書號（請求番号，半角数字）', /別038-0001-0002/.test(await page.locator('#nrcat-shelf').inputValue()),
    await page.locator('#nrcat-shelf').inputValue());

  await page.fill('#nrScaleCm', '10');
  await page.click('#nrCalibrateBtn');
  const g = await page.evaluate(() => {
    const i = document.getElementById('nrImg').getBoundingClientRect();
    const s = document.getElementById('nrStage').getBoundingClientRect();
    return { il: i.left, it: i.top, iw: i.width, ih: i.height, st: s.top, sb: s.bottom, sl: s.left, sr: s.right };
  });
  const yMid = Math.max(g.st + 30, Math.min(g.sb - 30, g.it + g.ih * 0.5));
  await page.mouse.click(g.il + g.iw * 0.20, yMid);
  await page.mouse.click(g.il + g.iw * 0.45, yMid);
  const scaled = await page.waitForFunction(() => {
    const el = document.getElementById('nrScaleState');
    return el && /已校准/.test(el.textContent || '');
  }, null, { timeout: 10000 }).then(() => true).catch(() => false);
  ok('两点量取后比例尺已校准', scaled, (await page.locator('#nrScaleState').textContent()) || '');

  await page.click('#nrMeasureRectBtn');
  const y1 = Math.max(g.st + 30, Math.min(g.sb - 30, g.it + g.ih * 0.30));
  const y2 = Math.max(g.st + 30, Math.min(g.sb - 30, g.it + g.ih * 0.70));
  await page.mouse.move(g.il + g.iw * 0.30, y1);
  await page.mouse.down();
  await page.mouse.move(g.il + g.iw * 0.70, y2, { steps: 8 });
  await page.mouse.up();
  const rectOk = await page.waitForFunction(() => /框高/.test(document.getElementById('nrMeasureResult').textContent || ''), null, { timeout: 10000 })
    .then(() => true).catch(() => false);
  ok('拖动框选得到框高/框宽', rectOk, (await page.locator('#nrMeasureResult').textContent()) || '');
  const svgInfo = await page.evaluate(() => {
    const s = document.getElementById('nrMeasureSvg');
    const r = s.getBoundingClientRect();
    return {
      hidden: s.hidden, children: s.childElementCount, html: s.innerHTML.length,
      rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
      style: { left: s.style.left, top: s.style.top, width: s.style.width, height: s.style.height },
      display: getComputedStyle(s).display, z: getComputedStyle(s).zIndex,
    };
  });
  ok('测量框覆盖层已显示在图上', svgInfo.display !== 'none' && svgInfo.children > 0,
    JSON.stringify({ display: svgInfo.display, children: svgInfo.children, rect: svgInfo.rect }));
  if (rectOk) {
    await page.click('[data-nr-fill-format]');
    await page.waitForTimeout(200);
    const fmt = await page.locator('#nrcat-format').inputValue();
    ok('测量结果已填入「版式」字段', /版框高.*cm.*宽.*cm/.test(fmt), fmt);
    await page.screenshot({ path: path.join(__dirname, '..', '..', '.shot_naj_catalog.png') });
    await page.click('[data-nr-meas-clear]');
    ok('「清除比例尺」会恢复未设置状态',
      /未设置比例尺/.test(await page.locator('#nrScaleState').textContent())
      && (await page.locator('#nrScaleCm').inputValue()) === '1');
  }
  // 复制时也检查异体字
  await page.fill('#nrcat-title', '复制碍测试');
  await page.click('[data-nr-copy-settings]');
  await page.waitForSelector('.nr-copy-picker', { timeout: 5000 });
  ok('复制支持选择字段', (await page.locator('.nr-copy-check input').count()) === 13,
    'fields=' + await page.locator('.nr-copy-check input').count());
  await page.click('[data-copy-all]');
  await page.click('[data-copy-confirm]');
  ok('复制选择已保存到本机', await page.evaluate(() => !!localStorage.getItem('kanseki.naj.reader.copyfields.v1')));
  const copyVariant = await page.waitForSelector('.nr-variant-overlay', { timeout: 5000 }).then(() => true).catch(() => false);
  ok('复制前检测不规范异体字', copyVariant);
  if (copyVariant) await page.locator('.nr-variant-actions button').last().click();
  await page.fill('#nrcat-title', '测试编目·爾雅３');
  // 返回主界面后还能继续：收起阅读器不销毁状态，由顶部灵动岛恢复
  await page.click('[data-nr-minimize]');
  ok('返回主界面后阅读器隐藏', await page.locator('#najReader').isHidden());
  ok('底部不再有「继续阅读」浮栏', (await page.locator('#najReaderResume').count()) === 0);
  await page.click('#tbIslandReader');
  ok('灵动岛恢复阅读器', await page.locator('#najReader:not([hidden])').count() === 1);
  ok('恢复后编目面板仍在', await page.locator('#nrCat:not([hidden])').count() === 1);
  ok('恢复后编目草稿仍在', (await page.locator('#nrcat-title').inputValue()) === '测试编目·爾雅３');

  await page.click('#nrCat [data-nr-cat-close]');
  ok('编目面板可收起', await page.locator('#nrCat').isHidden());

  console.log('\n[1d] 下载当前页图像');
  await page.click('#nrDownloadImage');
  const dlOk = await page.waitForFunction(() => {
    const t = document.getElementById('toast');
    return t && /已下载当前页图像/.test(t.textContent || '');
  }, null, { timeout: 30000 }).then(() => true).catch(() => false);
  ok('阅读器可下载当前页图像', dlOk);
  await page.click('#nrDownloadBook');
  const bookDl = await page.waitForSelector('#najDlOverlay:not([hidden])', { timeout: 20000 }).then(() => true).catch(() => false);
  ok('阅读器内可打开「下载本书」面板', bookDl);
  if (bookDl) await page.click('#najDlOverlay [data-dl-close]');
  if (dlOk) {
    const fs2 = require('fs');
    const dlDir = path.join(process.env.USERPROFILE || process.env.HOME || '', 'Downloads');
    const files = fs2.existsSync(dlDir) ? fs2.readdirSync(dlDir).filter((n) => n.indexOf('公文书馆图像_') === 0) : [];
    files.sort((a, b) => fs2.statSync(path.join(dlDir, b)).mtimeMs - fs2.statSync(path.join(dlDir, a)).mtimeMs);
    const f = files[0] ? path.join(dlDir, files[0]) : '';
    const size = f && fs2.existsSync(f) ? fs2.statSync(f).size : 0;
    ok('下载文件已落盘且非空', size > 1000, f + ' size=' + size);
    if (f && fs2.existsSync(f)) { try { fs2.unlinkSync(f); } catch (_) { } }
  }

  console.log('\n[1c] 存疑问题');
  await page.click('#nrIssuesBtn');
  await page.waitForSelector('#nrIssuesPane:not([hidden])', { timeout: 5000 });
  ok('存疑问题面板已打开', await page.locator('#nrIssuesPane:not([hidden])').count() === 1);
  await page.fill('#nrIssueText', '[TEST] 此处有一处墨污，需核对是否缺笔');
  await page.evaluate(async () => {
    const b64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=';
    const blob = await (await fetch('data:image/png;base64,' + b64)).blob();
    const file = new File([blob], 'shot.png', { type: 'image/png' });
    const dt = new DataTransfer();
    dt.items.add(file);
    let ev;
    try { ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }); } catch (_) { ev = null; }
    if (!ev || !ev.clipboardData) {
      ev = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(ev, 'clipboardData', { value: dt });
    }
    window.__pasteProbe = { dtItems: dt.items.length, type: dt.items[0] && dt.items[0].type, evItems: ev.clipboardData ? ev.clipboardData.items.length : -1 };
    document.getElementById('nrIssueText').dispatchEvent(ev);
  });
  const issueImg = await page.waitForSelector('#nrIssueImageBox:not([hidden])', { timeout: 8000 }).then(() => true).catch(() => false);
  ok('可粘贴图片到存疑问题', issueImg, JSON.stringify(await page.evaluate(() => window.__pasteProbe || null)));
  if (!issueImg) console.log('  PASTE STATUS', await page.locator('#nrIssueStatus').textContent());
  await page.fill('#nrIssueAsker', '测试提问者');
  await page.click('#nrIssueSave');
  const issueSaved = await page.waitForFunction(() => {
    const box = document.getElementById('nrIssueList');
    return box && /墨污/.test(box.textContent || '');
  }, null, { timeout: 10000 }).then(() => true).catch(() => false);
  ok('存疑问题已保存到列表', issueSaved);
  ok('存疑提问者可保存并显示', /测试提问者/.test(await page.locator('#nrIssueList .nr-issue-asker').first().textContent() || ''));
  ok('存疑条目带截图', (await page.locator('#nrIssueList img').count()) > 0);
  ok('存疑列表支持勾选', (await page.locator('#nrIssueList .nr-issue-checkbox').count()) >= 1);
  await page.check('#nrIssueSelectAll');
  ok('存疑支持全选', /已选 1 条/.test(await page.locator('#nrIssueSelCount').textContent() || ''),
    await page.locator('#nrIssueSelCount').textContent());
  await page.uncheck('#nrIssueSelectAll');
  await page.click('[data-nr-issue-summary]');
  const sumOpen = await page.waitForSelector('.nr-issue-sum-overlay', { timeout: 5000 }).then(() => true).catch(() => false);
  ok('阅读器可打开存疑问题汇总', sumOpen);
  if (sumOpen) {
    ok('汇总列出跨书问题', (await page.locator('.nr-issue-sum-item').count()) >= 1,
      'items=' + await page.locator('.nr-issue-sum-item').count());
    await page.locator('[data-sum-edit]').first().click();
    ok('汇总编辑支持更换/删除图片', (await page.locator('.nr-sum-image-edit').count()) >= 1
      && (await page.locator('[data-sum-image-pick]').count()) >= 1);
    await page.locator('[data-sum-edit-cancel]').first().click();
    ok('汇总条目支持复制', (await page.locator('[data-sum-copy]').count()) >= 1);
    ok('汇总支持多选', (await page.locator('[data-sum-select]').count()) >= 1);
    await page.check('[data-sum-select-all]');
    await page.click('[data-sum-resolve]');
    await page.waitForTimeout(500);
    await page.click('[data-sum-reopen]');
    await page.waitForTimeout(500);
    await page.locator('[data-sum-toggle]').first().click();
    await page.waitForTimeout(400);
    await page.click('[data-sum-filter="resolved"]');
    await page.waitForTimeout(200);
    ok('汇总可划分已解决/未解决', (await page.locator('.nr-issue-sum-item').count()) >= 1,
      await page.locator('.nr-issue-sum-count').textContent());
    await page.click('[data-sum-close]');
  }
  const wordBtn = page.locator('[data-issue-act="word"]').first();
  ok('每个存疑问题有「复制到 Word」', (await wordBtn.count()) === 1);
  await wordBtn.click();
  const wordCopied = await page.waitForFunction(() => {
    const st = document.getElementById('nrIssueStatus');
    return st && /已复制本问题/.test(st.textContent || '');
  }, null, { timeout: 8000 }).then(() => true).catch(() => false);
  ok('存疑问题可复制文字+图片到 Word', wordCopied,
    (await page.locator('#nrIssueStatus').textContent()) || '');
  await page.screenshot({ path: path.join(__dirname, '..', '..', '.shot_naj_issues.png') });
  await page.click('#nrIssueExport');
  const exportOk = await page.waitForFunction(() => {
    const t = document.getElementById('toast');
    return t && /已导出存疑问题 HTML/.test(t.textContent || '');
  }, null, { timeout: 20000 }).then(() => true).catch(() => false);
  ok('存疑问题可导出带品牌的 HTML', exportOk);
  if (exportOk) {
    const fs3 = require('fs');
    const dl = path.join(process.env.USERPROFILE || process.env.HOME || '', 'Downloads');
    const files = fs3.existsSync(dl) ? fs3.readdirSync(dl).filter((n) => /^公文书馆存疑_.*\.html$/.test(n)) : [];
    files.sort((a, b) => fs3.statSync(path.join(dl, b)).mtimeMs - fs3.statSync(path.join(dl, a)).mtimeMs);
    const f = files[0] ? path.join(dl, files[0]) : '';
    const html = f && fs3.existsSync(f) ? fs3.readFileSync(f, 'utf8') : '';
    ok('导出 HTML 含 Logo/软件名/每条复制按钮',
      /Prof\.Cat 古典文献学版本/.test(html) && /复制本问题/.test(html) && /data:image\/png;base64,/.test(html),
      f);
    ok('导出 HTML 含原站链接与设问时间',
      /原站链接：/.test(html) && /设问时间：/.test(html) && /digital\.archives\.go\.jp/.test(html));
    if (f && fs3.existsSync(f)) { try { fs3.unlinkSync(f); } catch (_) { } }
  }
  // 跳到第 3 页再点存疑条目的「跳转」，应回到第 1 页
  await page.fill('#nrPageInput', '3');
  await page.press('#nrPageInput', 'Enter');
  s = await waitState((x) => x.index === 2);
  ok('已跳到第 3 页', !!s);
  await page.click('[data-issue-act="jump"]');
  s = await waitState((x) => x.index === 0);
  ok('存疑条目可跳回问题所在页', !!s, JSON.stringify(s));
  page.on('dialog', (d) => d.accept().catch(() => { }));
  await page.click('[data-issue-act="delete"]');
  await page.waitForFunction(() => /暂无存疑问题/.test(document.getElementById('nrIssueList').textContent || ''), null, { timeout: 8000 }).catch(() => { });
  ok('存疑问题已删除', /暂无存疑问题/.test(await page.locator('#nrIssueList').textContent()));
  await page.click('#nrCat [data-nr-cat-close]');

  console.log('\n[1e] AI 阅读面板');
  await page.click('#nrAiBtn');
  const aiPane = await page.waitForSelector('#nrAiPane:not([hidden])', { timeout: 5000 }).then(() => true).catch(() => false);
  ok('AI 阅读面板已打开', aiPane);
  ok('AI 面板有阅读/复制/填入按钮',
    (await page.locator('#nrAiRead').count()) === 1
    && (await page.locator('#nrAiCopy').count()) === 1
    && (await page.locator('#nrAiFill').count()) === 1);
  ok('AI 面板可选择文字/版式/两者', (await page.locator('#nrAiMode option').count()) === 3,
    'options=' + await page.locator('#nrAiMode option').count());
  ok('AI 面板显示配置状态', /当前|AI|设置|模型|deepseek/i.test((await page.locator('#nrAiStatus').textContent()) || ''),
    (await page.locator('#nrAiStatus').textContent()) || '');
  await page.click('#nrAiRead');
  const aiReadDone = await page.waitForFunction(() => {
    const t = document.getElementById('nrAiStatus');
    return t && /已识别|失败/.test(t.textContent || '');
  }, null, { timeout: 180000 }).then(() => true).catch(() => false);
  ok('AI 可阅读当前页', aiReadDone, (await page.locator('#nrAiStatus').textContent()) || '');
  if (aiReadDone) {
    console.log('  AI STATUS', await page.locator('#nrAiStatus').textContent());
    const aiText = await page.locator('#nrAiText').inputValue();
    const aiLayout = await page.locator('#nrAiLayout').inputValue();
    ok('AI 识别出文字', aiText.trim().length > 5, 'chars=' + aiText.trim().length);
    ok('AI 给出非空版式判断', aiLayout.trim().length > 0, aiLayout.slice(0, 80));
    await page.screenshot({ path: path.join(__dirname, '..', '..', '.shot_naj_ai.png') });
    const beforeFormat = await page.locator('#nrcat-format').inputValue();
    await page.click('#nrAiFill');
    const afterFormat = await page.locator('#nrcat-format').inputValue();
    ok('AI 版式可一键填入', afterFormat.trim().length > 0 && afterFormat !== beforeFormat,
      afterFormat);

    // 框选局部 + 只判断版式
    await page.click('#nrAiCropBtn');
    await page.waitForSelector('#nrAiCrop:not([hidden])', { timeout: 5000 });
    const ib = await page.locator('#nrImg').boundingBox();
    if (ib) {
      await page.mouse.move(ib.x + ib.width * 0.30, ib.y + ib.height * 0.35);
      await page.mouse.down();
      await page.mouse.move(ib.x + ib.width * 0.70, ib.y + ib.height * 0.65, { steps: 8 });
      await page.mouse.up();
    }
    const regionOk = await page.waitForSelector('#nrAiRegionInfo:not([hidden])', { timeout: 5000 }).then(() => true).catch(() => false);
    ok('AI 可框选局部区域', regionOk, regionOk ? await page.locator('#nrAiRegionInfo').textContent() : '');
    await page.screenshot({ path: path.join(__dirname, '..', '..', '.shot_naj_crop.png') });
    await page.selectOption('#nrAiMode', 'layout');
    await page.click('#nrAiRead');
    const cropAiDone = await page.waitForFunction(() => {
      const t = document.getElementById('nrAiStatus');
      return t && /已识别|失败/.test(t.textContent || '');
    }, null, { timeout: 180000 }).then(() => true).catch(() => false);
    ok('框选区域可按「只判断版式」识别', cropAiDone && /框选区域/.test(await page.locator('#nrAiStatus').textContent() || ''),
      (await page.locator('#nrAiStatus').textContent()) || '');
  }
  await page.click('[data-nr-panel-tab="catalog"]');
  await page.click('#nrCatFields [data-nr-ai-category]');
  const aiCatDone = await page.waitForFunction(() => {
    const t = document.getElementById('nrCatStatus');
    return t && /已由 AI 判断|AI 判断类目失败/.test(t.textContent || '');
  }, null, { timeout: 120000 }).then(() => true).catch(() => false);
  ok('类目 AI 判断可执行', aiCatDone, (await page.locator('#nrCatStatus').textContent()) || '');
  if (aiCatDone) {
    const cat = await page.locator('#nrcat-category').inputValue();
    ok('AI 类目可一键置入', cat.trim().length > 0, cat);
    console.log('  AI CATEGORY', cat);
  }

  console.log('\n[2] 翻页');
  await page.click('#nrStage [data-nr-next]');
  s = await waitState((x) => x.index === 1);
  ok('下一页索引为 2', !!s, JSON.stringify(s));
  ok('页码输入框同步为 2', (await page.locator('#nrPageInput').inputValue()) === '2');
  await page.click('#nrStage [data-nr-prev]');
  s = await waitState((x) => x.index === 0);
  ok('上一页回到第 1 页', !!s);

  console.log('\n[3] 缩略图');
  await page.click('#nrThumbsBtn');
  ok('缩略图栏已打开', await page.locator('#nrThumbs:not([hidden])').count() === 1);
  const thumbCount = await page.locator('.nr-thumb').count();
  ok('缩略图数量 = 86', thumbCount === 86, 'count=' + thumbCount);
  await page.locator('.nr-thumb[data-idx="5"]').click();
  s = await waitState((x) => x.index === 5);
  ok('点缩略图跳到第 6 页', !!s, JSON.stringify(s));

  console.log('\n[4] 高清取图');
  await page.click('#nrHi');
  s = await waitState((x) => x.quality === 'high');
  ok('已切到高清', !!s && s.quality === 'high', JSON.stringify(s));
  const w2 = await page.waitForFunction(() => document.getElementById('nrImg').naturalWidth >= 2800, null, { timeout: TL })
    .then(() => page.evaluate(() => document.getElementById('nrImg').naturalWidth)).catch(() => 0);
  ok('高清图宽度 ≥ 2800', w2 >= 2800, 'naturalWidth=' + w2);

  console.log('\n[5] 关闭与整部书入口');
  await page.click('#najReader [data-nr-close]');
  ok('阅读器已关闭', await page.locator('#najReader').isHidden());
  ok('未打开阅读器时灵动岛隐藏', await page.locator('#tbIsland').isHidden());
  await page.evaluate(() => window.__najReaderOpen({
    id: '1081945', title: '古逸叢書',
    url: 'https://www.digital.archives.go.jp/file/1081945',
  }));
  s = await waitState((x) => x.open && x.volumes >= 3 && x.pageCount > 0, TL);
  ok('整部书自动列出多册', !!s && s.volumes >= 3, JSON.stringify(s));
  const opts = await page.locator('#nrVol option').count();
  ok('册下拉有多个选项', opts >= 3, 'options=' + opts);
  const thumbPos = await page.evaluate(() => {
    const t = document.getElementById('nrThumbsBtn');
    const v = document.getElementById('nrVolWrap');
    return { t: t.getBoundingClientRect().left, v: v.getBoundingClientRect().left, vh: v.hidden };
  });
  ok('缩略图按钮位于选择册左侧', thumbPos.t < thumbPos.v, JSON.stringify(thumbPos));
  ok('标题含「古逸叢書」', /古逸叢書/.test(await page.locator('#nrTitle').textContent()));
  // 跨册保留：第一册写入的编目内容，切到第二册后仍在
  await page.click('#nrCatBtn');
  await page.fill('#nrcat-title', '跨册保留测试');
  await page.waitForTimeout(350);
  const firstVol = await page.evaluate(() => window.__najReaderState().volumeId);
  await page.selectOption('#nrVol', '1');
  s = await waitState((x) => x.open && x.volumeId !== firstVol && x.pageCount > 0, TL);
  ok('切换册成功', !!s, JSON.stringify(s));
  ok('编目内容跨册保留', (await page.locator('#nrcat-title').inputValue()) === '跨册保留测试',
    await page.locator('#nrcat-title').inputValue());
  await page.click('#nrCat [data-nr-cat-close]');
  await page.waitForFunction(() => {
    const img = document.getElementById('nrImg');
    return !!img && img.naturalWidth > 0;
  }, null, { timeout: TL }).catch(() => { });
  await page.waitForTimeout(700);
  await page.screenshot({ path: path.join(__dirname, '..', '..', '.shot_naj_reader.png') });
  await page.click('#najReader [data-nr-close]');

  console.log('\n[6] 检索结果入口');
  await page.fill('#najKw', '古逸叢書');
  await page.selectOption('#najScope', 'kw_all');
  await page.click('#najSearchBtn');
  await page.waitForSelector('.naj-row', { timeout: TL });
  await page.waitForTimeout(700);
  ok('内阁文库页面标题已更新', /日本.*公文.*(检索|檢索).*(编目|編目)/.test(await page.locator('#view-najdb h2').textContent() || ''), await page.locator('#view-najdb h2').textContent());
  ok('簿册检索结果使用亮绿色底色', (await page.locator('.naj-row.is-book').count()) > 0,
    'rows=' + await page.locator('.naj-row.is-book').count());
  const readBtns = await page.locator('.naj-read-btn').count();
  ok('检索结果行出现「阅读」入口', readBtns > 0, 'buttons=' + readBtns);
  const btnSizes = await page.evaluate(() => {
    const a = document.querySelector('.naj-read-btn');
    const b = document.querySelector('.dl-row-btn');
    if (!a || !b) return null;
    const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
    return { aw: ra.width, ah: ra.height, bw: rb.width, bh: rb.height };
  });
  ok('结果行「阅读」「下载」按钮同等大小', !!btnSizes
    && Math.abs(btnSizes.aw - btnSizes.bw) < 1 && Math.abs(btnSizes.ah - btnSizes.bh) < 1,
    JSON.stringify(btnSizes));
  await page.screenshot({ path: path.join(__dirname, '..', '..', '.shot_naj_results.png') });
  await page.locator('.naj-read-btn').first().click();
  s = await waitState((x) => x.open && x.pageCount > 0, TL);
  ok('从检索结果可打开阅读器', !!s, JSON.stringify(s));
  await page.click('#nrCatBtn');
  await page.waitForSelector('#nrCat:not([hidden])', { timeout: 5000 });
  const ver = await page.locator('#nrcat-version').inputValue();
  const copies = await page.locator('#nrcat-copies').inputValue();
  ok('自动填充版本（2025 细则：清光緒刻本）', ver === '清光緒刻本', ver);
  ok('自动填充函册（2025 细则：50册）', copies === '50册', copies);
  await page.click('#nrCat [data-nr-cat-close]');
  await page.click('#najReader [data-nr-close]');

  console.log('\n[7] 无子册行的簿冊（1077384 論語百篇詩）');
  await page.evaluate(() => window.__najReaderOpen({
    id: '1077384', title: '論語百篇詩',
    url: 'https://www.digital.archives.go.jp/file/1077384',
  }));
  s = await waitState((x) => x.open && x.pageCount >= 50, TL);
  ok('无子册行时回落为单册打开且页数正确', !!s && s.volumes === 0, JSON.stringify(s));
  await page.click('#najReader [data-nr-close]');

  console.log('\n[7b] 多开书目与灵动岛');
  await page.evaluate(() => window.__najReaderOpen({
    id: '591091', title: '爾雅３',
    url: 'https://www.digital.archives.go.jp/item/591091',
  }));
  s = await waitState((x) => x.open && x.pageCount === 86, TL);
  await page.evaluate(() => window.__najReaderOpen({
    id: '1081945', title: '古逸叢書',
    url: 'https://www.digital.archives.go.jp/file/1081945',
  }));
  s = await waitState((x) => x.open && x.volumes >= 3 && x.pageCount > 0, TL);
  const sessions = await page.evaluate(() => window.__najReaderSessions());
  ok('阅读器可同时打开多本书', sessions.length >= 2, JSON.stringify(sessions));
  await page.hover('#tbIsland');
  await page.waitForTimeout(300);
  ok('灵动岛悬停显示已打开书籍与新增按钮',
    (await page.locator('.tb-book-chip').count()) >= 2 && (await page.locator('.tb-book-add').count()) === 1,
    'chips=' + await page.locator('.tb-book-chip').count());
  const firstKey = sessions.find((x) => x.key.indexOf('591091') >= 0).key;
  await page.locator('[data-tb-book="' + firstKey + '"]').click();
  s = await waitState((x) => x.open && x.pageCount === 86, TL);
  ok('可切回之前打开的书并保留页数', !!s, JSON.stringify(s));
  await page.hover('#tbIsland');
  await page.waitForTimeout(200);
  await page.click('[data-tb-book-add]');
  await page.waitForTimeout(600);
  ok('新增阅读页会收起阅读器并回到检索',
    (await page.evaluate(() => window.__najReaderState().minimized)) === true
    && (await page.evaluate(() => location.hash)) === '#/najdb');
  // 关闭所有会话，恢复干净状态
  for (let i = 0; i < 4; i++) {
    await page.evaluate(() => window.__najReaderClose());
    await page.waitForTimeout(250);
    if (await page.evaluate(() => !window.__najReaderState().open && !window.__najReaderState().minimized)) break;
  }
  ok('多开页面可全部关闭', await page.locator('#najReader').isHidden());

  console.log('\n[8] 保存到在线编目并清理测试记录');
  await page.evaluate(() => window.__najReaderOpen({
    id: '591091', title: '爾雅３',
    url: 'https://www.digital.archives.go.jp/item/591091',
  }));
  s = await waitState((x) => x.open && x.pageCount === 86, TL);
  await page.click('#nrCatBtn');
  await page.fill('#nrcat-title', '自动化测试碍编目（请删除）');
  await page.click('#nrCatSave');
  const variantShown = await page.waitForSelector('.nr-variant-overlay', { timeout: 5000 }).then(() => true).catch(() => false);
  ok('保存前检测到不规范异体字并提示', variantShown);
  if (variantShown) {
    await page.screenshot({ path: path.join(__dirname, '..', '..', '.shot_naj_variants.png') });
    await page.locator('.nr-variant-actions button').first().click();
  }
  const saved = await page.waitForFunction(() => {
    const st = document.getElementById('nrCatStatus');
    return st && /已保存/.test(st.textContent || '');
  }, null, { timeout: 30000 }).then(() => true).catch(() => false);
  ok('修正异体字后保存成功', saved, (await page.locator('#nrCatStatus').textContent()) || '');
  ok('异体字已修正为「礙」', (await page.locator('#nrcat-title').inputValue()).includes('礙'),
    await page.locator('#nrcat-title').inputValue());
  ok('保存后出现「在线编目」入口', await page.locator('#nrCatOpenRecords').isVisible());
  const savedId = await page.evaluate(() => (window.__najReaderLastSave || {}).id || '');
  ok('取得新记录 ID', !!savedId, savedId);
  if (savedId) {
    page.on('dialog', (d) => d.accept().catch(() => { }));
    await page.click('#nrCatOpenRecords');
    await page.waitForSelector('#view-records.active', { timeout: 30000 });
    const cardBtn = page.locator('.rec-vs[data-rec-view="card"]');
    if (await cardBtn.count()) await cardBtn.click();
    const row = page.locator('#recordsList .rec-item[data-id="' + savedId + '"]');
    await row.waitFor({ timeout: 15000 });
    ok('在线编目列表可见刚保存的记录', (await row.textContent() || '').includes('自动化测试'));
    await page.click('#recordsList .rec-item[data-id="' + savedId + '"] [data-rec-del]');
    await page.waitForTimeout(800);
    ok('测试记录已删除（不污染用户数据）', (await page.locator('#recordsList .rec-item[data-id="' + savedId + '"]').count()) === 0);
  }
  await page.evaluate(() => {
    for (const k of ['kanseki.naj.reader.catalog.v1.volume:591091', 'kanseki.naj.reader.catalog.v1.book:1081945', 'kanseki.naj.reader.scale.v1.591091', 'kanseki.naj.reader.scale.v1.591227']) {
      try { localStorage.removeItem(k); } catch (_) { }
    }
  });

  console.log('\n[9] 下载中心列表宽度');
  await page.click('#tbDl');
  await page.waitForSelector('#view-downloads.active', { timeout: 10000 }).catch(() => { });
  const wCur = await page.locator('#view-downloads .dlv3-card').first().boundingBox().then((b) => b ? b.width : 0).catch(() => 0);
  await page.click('#view-downloads [data-tab="history"]').catch(() => { });
  await page.waitForTimeout(300);
  const wHis = await page.locator('#view-downloads .dlv3-card').first().boundingBox().then((b) => b ? b.width : 0).catch(() => 0);
  ok('下载中心「当前任务」与「历史记录」列表等宽', wCur > 0 && wHis > 0 && Math.abs(wCur - wHis) < 1,
    'current=' + wCur + ' history=' + wHis);

  // 清理测试存疑问题（含旧测试残留），不污染用户数据
  await page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open('kanseki-naj-issues', 1);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    await new Promise((resolve) => {
      const tx = db.transaction('issues', 'readwrite');
      const st = tx.objectStore('issues');
      const all = st.getAll();
      all.onsuccess = () => {
        for (const row of all.result || []) {
          const txt = String(row.text || '');
          if (txt.indexOf('[TEST]') >= 0 || row.asker === '测试提问者' || txt === '此处有一处墨污，需核对是否缺笔') {
            st.delete(row.id);
          }
        }
      };
      tx.oncomplete = resolve;
      tx.onerror = resolve;
    });
    db.close();
  });

  console.log('\n================ 结果 ================');
  for (const r of results) console.log(r);
  const failed = results.filter((r) => r.startsWith('FAIL')).length;
  console.log('\n' + (failed ? 'FAIL' : 'PASS') + '：' + (results.length - failed) + '/' + results.length);
  await browser.close();
  killApp();
  process.exit(failed ? 1 : 0);
})();
