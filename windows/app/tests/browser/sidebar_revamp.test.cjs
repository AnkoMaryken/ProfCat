// ================================================
// app/tests/browser/sidebar_revamp.test.cjs — v1.14 侧栏重构 + 工作台调整
// 验证当前真实侧栏结构（15 项 / 5 个分组 + 顶部总控工作台）、名称、
// OCR 尚未适配灰态、在线编目暂停使用、小篆测试功能徽标、工作台快捷入口与
// 学习资料磁贴、以及各页面不再提供 API 设置入口（选择 AI 保留）。
// 对 app dev server（8766）验证。
// ================================================
const { pathToFileURL } = require('url');
const path = require('path');
const config = require('../../../tests/helpers/config.js');

(async () => {
  const pw = await import(pathToFileURL(config.playwrightCorePath()).href);
  const chromium = pw.default.chromium || pw.chromium;
  const browser = await chromium.launch(config.launchOptions);
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on('pageerror', e => errors.push('PAGEERROR: ' + e.message));
  page.on('console', m => {
    if (m.type() !== 'error') return;
    const t = m.text();
    if (/favicon|api.github.com|Failed to load resource/.test(t)) return; // 外网版本检查在离线测试环境必然 404
    errors.push('CONSOLE: ' + t);
  });

  const results = [];
  const check = (name, cond, extra = '') => results.push((cond ? 'PASS' : 'FAIL') + ' | ' + name + (extra ? ' | ' + extra : ''));

  await page.addInitScript(() => {
    try {
      localStorage.setItem('kanseki_intro_enabled', '0');
      localStorage.setItem('kanseki_lang', 's');
    } catch (_) {}
  });
  await page.goto(config.resolveAppUrl(), { waitUntil: 'networkidle', timeout: 30000 });
  await page.evaluate(() => { const o = document.getElementById('introOverlay'); if (o) o.remove(); });
  await page.waitForTimeout(900);

  // ---------- 1. 侧栏基础结构 ----------
  check('导航项 16 个', await page.locator('.nav-item').count() === 16, '实际 ' + await page.locator('.nav-item').count());
  check('视图 18 个', await page.locator('.view').count() === 18);
  const brand = await page.locator('.app-sidebar .st-tx').textContent().catch(() => '');
  const brandSub = await page.locator('.app-sidebar .st-sub').textContent().catch(() => '');
  check('侧栏品牌为 Prof.Cat Ancient', (brand || '').trim() === 'Prof.Cat Ancient', brand);
  check('侧栏副标题为适用于全球汉籍合璧工程', (brandSub || '').trim() === '适用于全球汉籍合璧工程', brandSub);
  const labels = await page.locator('.app-sidebar .nav-item > span:not(.nav-badge)').allTextContents();
  const clean = labels.map(s => s.trim()).filter(Boolean);
  const need = ['首页', '纪年查询', '古籍类目查询', '日本所藏汉籍检索', '公文书馆检阅系统', '公文书馆编审系统', '编目结果',
    '古籍叙录撰写', 'OCR识别', '小篆检字', '快速跳转', '学习编目细则', '学习类目表', '学习整理手册', '使用介绍', '更新日志'];
  const missing = need.filter(t => !clean.includes(t));
  check('侧栏入口文字齐全且为新名称', missing.length === 0, missing.length ? '缺 ' + missing.join('、') : '共 ' + clean.length + ' 项');

  const sideLabels = await page.locator('.app-sidebar .side-label').allTextContents();
  check('分组标签为 编目/叙录/校勘/工具/资料',
    ['编目', '叙录', '校勘', '工具', '资料'].every(t => sideLabels.includes(t)),
    JSON.stringify(sideLabels));

  const structure = await page.evaluate(() => {
    const secs = [...document.querySelectorAll('.app-sidebar .side-sec')].map(s => ({
      label: ((s.querySelector('.side-label') || {}).textContent || '').trim(),
      views: [...s.querySelectorAll('.nav-item')].map(el => el.dataset.view || el.id),
    }));
    return secs;
  });
  const byLabel = (n) => (structure.find(s => s.label === n) || {}).views || [];
  check('顶部分组为 首页/公文书馆检阅系统/公文书馆编审系统',
    JSON.stringify((structure.find(s => s.label === '') || {}).views) === '["wb","najdb","najreview"]', JSON.stringify(structure));
  check('编目组顺序为 纪年/类目/藏本/编目结果',
    JSON.stringify(byLabel('编目')) === '["query","kanseki","kansekidb","records"]', JSON.stringify(byLabel('编目')));
  check('叙录组含古籍叙录撰写', JSON.stringify(byLabel('叙录')) === '["xulu"]');
  check('校勘组含 OCR 灰态项', byLabel('校勘').includes('navOcr'));
  check('工具组含 小篆检字 + 快速跳转', JSON.stringify(byLabel('工具')) === '["seal","jump"]', JSON.stringify(byLabel('工具')));
  check('资料组含三学习项 + 使用介绍 + 更新日志',
    JSON.stringify(byLabel('资料')) === '["catalog","catalog","catalog","guide","changelog"]', JSON.stringify(byLabel('资料')));

  check('OCR识别带「尚未适配」', (await page.locator('#navOcr .nav-badge').textContent() || '').trim() === '尚未适配');
  check('编目结果带「公文书馆」状态', /公文书馆|公文書館/.test(((await page.locator('.nav-item[data-view="records"] .nav-badge').textContent()) || '').trim()));
  check('小篆检字带「测试功能」', (await page.locator('.nav-item[data-view="seal"] .nav-badge').textContent() || '').trim() === '测试功能');

  // OCR 灰态不跳转
  const beforeHash = await page.evaluate(() => location.hash);
  await page.locator('#navOcr').click({ force: true });
  await page.waitForTimeout(400);
  const afterHash = await page.evaluate(() => location.hash);
  check('点击 OCR识别 不跳转（灰态）', beforeHash === afterHash, beforeHash + ' -> ' + afterHash);

  // ---------- 2. 工作台调整 ----------
  await page.locator('.nav-item[data-view="wb"]').click();
  await page.waitForTimeout(900);
  check('工作台视图激活', await page.locator('#view-wb.active').count() === 1);
  const kicker = await page.locator('#wbRoot .wb2-kicker').textContent().catch(() => '');
  check('工作台标题改为首页', (kicker || '').includes('首页'), kicker || '');
  const qcards = await page.locator('#wbRoot .wb2-qcard b').allTextContents();
  check('工作台快捷入口含新名称',
    ['纪年查询', '古籍类目查询', '公文书馆编审系统', '古籍叙录撰写', '公文书馆检阅系统'].every(t => qcards.includes(t)),
    JSON.stringify(qcards));
  const tileHead = await page.locator('#wbRoot .wb2-tiles h3').textContent().catch(() => '');
  check('工作台资料磁贴改名为学习资料', (tileHead || '').includes('学习资料'), tileHead || '');
  const tiles = await page.locator('#wbRoot .wb2-tile b').allTextContents();
  check('学习资料磁贴为新名称',
    ['学习编目细则', '学习类目表', '学习整理手册', '使用介绍', '更新日志'].every(t => tiles.includes(t)),
    JSON.stringify(tiles));
  check('工作台 AI 卡片不再有「去设置」按钮', await page.locator('#wbRoot [data-act="ai-settings"]').count() === 0);

  // ---------- 3. 各页面不再有 API 设置入口 ----------
  const xuluFrame = page.frameLocator('#xuluFrame');
  await page.locator('.nav-item[data-view="xulu"]').click();
  await page.waitForTimeout(1800);
  await xuluFrame.locator('#xlTitle').waitFor({ state: 'visible', timeout: 15000 });
  check('古籍叙录：无 API 设置入口',
    await xuluFrame.locator('#xlOpenSettings, #xlConfigBtn').count() === 0);
  check('古籍叙录：保留选用 AI 下拉', await xuluFrame.locator('#xlProfile').count() === 1);

  await page.locator('.nav-item[data-view="kanseki"]').click();
  await page.waitForTimeout(3500);
  const ksFrame = page.frames().find(f => /pages\/kanseki\.html/.test(f.url() || ''));
  check('古籍类目查询：无设置按钮',
    ksFrame ? (await ksFrame.locator('#ksAiSet2, #ksAiOpenSet, #ksAiGoSet').count()) === 0 : false);
  check('古籍类目查询：保留两处选用 AI',
    ksFrame ? (await ksFrame.locator('#ksAiProfile, #ksAiProfile2').count()) === 2 : false);

  check('全程 0 JS 错误', errors.length === 0, errors.slice(0, 3).join(' ;; '));

  let fail = 0;
  for (const r of results) { console.log(r); if (r.startsWith('FAIL')) fail++; }
  console.log('TOTAL | ' + results.length + ' | FAIL ' + fail);
  await browser.close();
  setTimeout(() => process.exit(fail ? 1 : 0), 300).unref();
})();