// ================================================
// tests/browser/najreview_live.test.cjs — 公文书馆审校台真机（CDP）
// ================================================
// 启动真 exe → WebView2 CDP，验证：
// 表格导入 → invoke naj_fetch 真实访问 /file/<ID>.json → 匹配 → 进入审校 →
// invoke naj_reader_image 真实取图 → 元数据/图像渲染。
// 不会跑全量 100 行，用两条 URL 直连的测试表，耗时可控。
const { pathToFileURL } = require('url');
const path = require('path');
const fs = require('fs');
const { spawn, execFileSync } = require('child_process');
const http = require('http');
const config = require('../../../tests/helpers/config.js');

const EXE = path.join(__dirname, '..', '..', 'tauri', 'target', 'release', 'kanseki-app.exe');
const FIXTURE = path.resolve(__dirname, '..', 'fixtures', 'najreview_fixture.xlsx');
const PORT = 9225;

for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'ALL_PROXY', 'all_proxy']) delete process.env[k];
process.env.NO_PROXY = '*';
process.env.no_proxy = '*';

function killApp() {
  try { execFileSync('taskkill', ['/F', '/IM', 'kanseki-app.exe'], { stdio: 'ignore' }); } catch (_) {}
  try { execFileSync('taskkill', ['/F', '/IM', 'msedgewebview2.exe'], { stdio: 'ignore' }); } catch (_) {}
}
function waitForCdp(timeoutMs = 35000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const tick = () => {
      const req = http.get({ host: '127.0.0.1', port: PORT, path: '/json/version' }, (res) => {
        let body = ''; res.on('data', c => body += c); res.on('end', () => resolve(body));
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
  if (!fs.existsSync(FIXTURE)) { console.log('!! 未找到测试表:', FIXTURE); process.exit(2); }
  killApp();
  await new Promise(r => setTimeout(r, 800));
  const env = { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-port=' + PORT + ' --no-sandbox' };
  const child = spawn(EXE, [], { env, detached: true, stdio: 'ignore' });
  child.unref();
  if (!await waitForCdp()) { console.log('!! 未能连上 CDP'); killApp(); process.exit(1); }
  console.log('CDP 就绪');
  const browser = await chromium.connectOverCDP('http://127.0.0.1:' + PORT, { timeout: 30000 });
  const ctx = browser.contexts()[0];
  const page = ctx.pages()[0] || await ctx.waitForEvent('page');
  const errors = [];
  page.on('pageerror', e => errors.push('PAGEERROR: ' + e.message));
  page.on('console', m => { if (m.type() === 'error') errors.push('CONSOLE: ' + m.text()); });
  const results = [];
  const check = (name, cond, extra = '') => { results.push((cond ? 'PASS' : 'FAIL') + ' | ' + name + (extra ? ' | ' + extra : '')); console.log(results[results.length - 1]); };

  await page.waitForTimeout(1200);
  if (await page.locator('#introOverlay').isVisible()) await page.click('#introEnter');
  await page.waitForTimeout(400);
  await page.evaluate(() => { location.hash = '#/najreview'; });
  await page.waitForTimeout(900);
  check('审校台路由可进入', await page.locator('#view-najreview.active').count() === 1);

  await page.click('.nrv-feature[data-nrv-mode="import"]');
  await page.waitForTimeout(300);
  await page.setInputFiles('#nrvFileInput', FIXTURE);
  await page.waitForTimeout(1000);
  check('表格解析成功', await page.locator('#nrvImportConfig').isVisible());
  check('识别 2 条数据', ((await page.locator('#nrvRowCount').textContent()) || '').includes('2'));
  await page.click('#nrvBuildEntries');
  await page.waitForTimeout(800);
  check('进入匹配页', await page.locator('#nrvMatch').isVisible());

  // 真链取 detail JSON（Rust naj_fetch）
  const deadline = Date.now() + 120000;
  while (Date.now() < deadline) {
    const t = (await page.locator('#nrvMatchProgressText').textContent()) || '';
    if (/已匹配 2 \/ 2/.test(t)) break;
    await page.waitForTimeout(1000);
  }
  const progress = (await page.locator('#nrvMatchProgressText').textContent()) || '';
  check('真实馆藏匹配 2/2', /已匹配 2 \/ 2/.test(progress), progress);
  check('匹配行有题名', ((await page.locator('.nrv-mrow-match h5').first().textContent()) || '').length > 1);
  const thumbDeadline = Date.now() + 60000;
  while (Date.now() < thumbDeadline) {
    const ok = await page.evaluate(() => { const img = document.querySelector('.nrv-thumb img'); return !!img && img.complete && img.naturalWidth > 0; });
    if (ok) break;
    await page.waitForTimeout(1000);
  }
  const thumbOk = await page.evaluate(() => {
    const img = document.querySelector('.nrv-thumb img');
    return !!img && img.complete && img.naturalWidth > 0;
  });
  check('真实图像预览已加载', thumbOk);

  if (/已匹配 2 \/ 2/.test(progress)) {
    await page.click('#nrvConfirmAll');
    await page.waitForTimeout(2500);
    check('进入审校台', await page.locator('#nrvReview').isVisible());
    const imgDeadline = Date.now() + 60000;
    while (Date.now() < imgDeadline) {
      const ok = await page.evaluate(() => { const img = document.getElementById('nrvImg'); return !!img && img.complete && img.naturalWidth > 0; });
      if (ok) break;
      await page.waitForTimeout(1000);
    }
    check('元数据已读取', ((await page.locator('#nrvMetaBody').textContent()) || '').length > 10);
    const imageOk = await page.evaluate(() => {
      const img = document.getElementById('nrvImg');
      return !!img && img.complete && img.naturalWidth > 0;
    });
    check('真实 IIIF 图像已加载', imageOk);
    await page.screenshot({ path: 'D:/ProfCatHarmony/shot_najreview_live.png' });
  }
  check('0 JS 错误', errors.length === 0, errors.slice(0, 3).join('; '));
  const fail = results.filter(x => x.startsWith('FAIL')).length;
  console.log('TOTAL | ' + results.length + ' | FAIL ' + fail);
  await browser.close();
  killApp();
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); killApp(); process.exit(1); });