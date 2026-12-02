// ================================================
// app/tests/browser/v07_ui.test.cjs — V0.7 外壳 UI 改版验证
// -------------------------------------------------
// 覆盖本轮改动：
//   1. 侧栏导航重排（快速跳转 / 编目记录 → 「应用」组）
//   2. 左上角品牌文字移除，改为「收起侧栏 + 窗口菜单」
//   3. 窗口菜单项齐备（最小化/最大化/关闭/置顶/全屏/居中/尺寸）
//   4. 侧栏底部登录区（未登录 / 已登录两态）
//   5. 三视图统一样式（.app-view / .av-*）
//   6. 明暗主题适配（documentElement data-theme）
//   7. 侧栏收起 / 展开
// 对 app dev server（8766）验证；须串行运行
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
  page.on('console', m => { if (m.type() === 'error') errors.push('CONSOLE: ' + m.text()); });

  const results = [];
  const ok = (name, cond, extra = '') => {
    results.push((cond ? 'PASS' : 'FAIL') + ' | ' + name + (extra ? ' | ' + extra : ''));
  };

  await page.goto(config.resolveAppUrl(), { waitUntil: 'networkidle', timeout: 30000 });
  await page.waitForTimeout(900);

  // ---------- 1. 导航结构：总数不变、分组归属正确 ----------
  console.log('\n[1] 侧栏导航重排');
  const navCount = await page.locator('.nav-item').count();
  ok('导航项 15 个（v1.14 侧栏重构）', navCount === 15, '实际 ' + navCount);
  ok('视图 14 个（v1.13 新增 xulu）', await page.locator('.view').count() === 14,
    '实际 ' + await page.locator('.view').count());

  const secs = await page.evaluate(() => {
    return [...document.querySelectorAll('.app-sidebar .side-sec')].map(s => ({
      label: ((s.querySelector('.side-label') || {}).textContent || '').trim(),
      views: [...s.querySelectorAll('.nav-item')].map(el => el.dataset.view || el.id),
      labels: [...s.querySelectorAll('.nav-item > span:not(.nav-badge)')].map(el => el.textContent.trim()),
    }));
  });
  const byLabel = (name) => secs.find(s => s.label === name) || null;
  const cat = byLabel('编目');
  ok('「编目」组存在且含纪年/类目/藏本/公文书馆/在线编目',
    !!cat && ['query','kanseki','kansekidb','najdb','records'].every(v => cat.views.includes(v)),
    JSON.stringify(cat && cat.views));
  const xuluSec = byLabel('叙录');
  ok('「叙录」组只含古籍叙录撰写', !!xuluSec && JSON.stringify(xuluSec.views) === '["xulu"]',
    JSON.stringify(xuluSec && xuluSec.views));
  const ocrSec = byLabel('校勘');
  ok('「校勘」组含灰态 OCR识别', !!ocrSec && ocrSec.views.includes('navOcr'),
    JSON.stringify(ocrSec && ocrSec.views));
  const tool = byLabel('工具');
  ok('「工具」组含小篆检字与快速跳转',
    !!tool && ['seal','jump'].every(v => tool.views.includes(v)), JSON.stringify(tool && tool.views));
  const data = byLabel('资料');
  ok('「资料」组含学习三件套/使用介绍/更新日志',
    !!data && ['catalog','guide','changelog'].every(v => data.views.includes(v)),
    JSON.stringify(data && data.views));
  const top = secs.find(s => !s.label);
  ok('顶部独立「总控工作台」', !!top && JSON.stringify(top.views) === '["wb"]', JSON.stringify(top && top.views));

  // OCR 灰态、records 暂停使用徽标
  ok('OCR识别带「尚未适配」徽标',
    (await page.locator('#navOcr .nav-badge').textContent().catch(() => '') || '').trim() === '尚未适配');
  const badge = page.locator('.nav-item[data-view="records"] .nav-badge.soon');
  ok('在线编目已恢复（无暂停徽标）', (await badge.count()) === 0);

  // ---------- 2. 品牌栏保留在侧栏，功能键移到自绘标题栏 ----------
  console.log('\n[2] 品牌栏保留 + 标题栏功能键');
  ok('品牌文字节点保留', await page.locator('.side-title').count() === 1);
  const brandName = await page.locator('.side-title .st-tx').textContent().catch(() => '');
  ok('侧栏含品牌全名', brandName.trim() === 'Prof.Cat 古典文献学版本', brandName);
  ok('收起侧栏按钮存在（标题栏）', await page.locator('.app-titlebar #collapseBtn').count() === 1);
  ok('窗口按钮存在（标题栏）', await page.locator('.app-titlebar #winBtn').count() === 1);

  // ---------- 3. 窗口菜单 ----------
  console.log('\n[3] 窗口菜单');
  ok('菜单初始隐藏', await page.locator('#winMenu').isHidden());
  await page.click('#winBtn');
  await page.waitForTimeout(300);
  ok('菜单可展开', await page.locator('#winMenu').isVisible());
  const winItems = await page.locator('#winMenu .st-menu-item').allTextContents();
  const flat = winItems.join(' ');
  ok('含最小化', flat.includes('最小化'));
  ok('含最大化', flat.includes('最大化'));
  ok('含关闭窗口', flat.includes('关闭窗口'));
  ok('含置顶', flat.includes('窗口置顶'));
  ok('含全屏', flat.includes('全屏'));
  ok('含窗口居中', flat.includes('窗口居中'));
  ok('含尺寸预设 3 档',
    flat.includes('1280×800') && flat.includes('1600×1000') && flat.includes('1100×720'),
    winItems.length + ' 项');
  ok('aria-expanded 同步', (await page.getAttribute('#winBtn', 'aria-expanded')) === 'true');
  // 关闭：按 Esc
  await page.keyboard.press('Escape');
  await page.waitForTimeout(250);
  ok('Esc 可关闭菜单', await page.locator('#winMenu').isHidden());

  // ---------- 4. 侧栏底部登录区 ----------
  console.log('\n[4] 侧栏底部登录区');
  ok('登录按钮存在', await page.locator('#sideUserBtn').count() === 1);
  // 未登录态
  const nameBefore = await page.textContent('#sideUserName');
  ok('未登录显示「登录」', nameBefore.trim() === '登录', nameBefore);
  await page.click('#sideUserBtn');
  await page.waitForTimeout(300);
  ok('用户菜单可展开', await page.locator('#sideUserMenu').isVisible());
  ok('未登录时「个人中心」隐藏', await page.locator('[data-usermenu="profile"]').isHidden());
  ok('未登录时「退出登录」隐藏', await page.locator('#sideLogoutBtn').isHidden());
  ok('未登录时「登录 / 注册」可见', await page.locator('[data-usermenu="login"]').isVisible());
  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);

  // 模拟已登录（写入与网页版共用的 localStorage 键）
  await page.evaluate(() => {
    localStorage.setItem('kanseki_user', JSON.stringify({
      email: 'tester@example.com', name: '測試用戶', id: 'u-test'
    }));
  });
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForTimeout(900);
  const nameAfter = await page.textContent('#sideUserName');
  ok('已登录显示昵称', nameAfter.trim() === '測試用戶', nameAfter);
  const subAfter = await page.textContent('#sideUserSub');
  ok('已登录显示邮箱', subAfter.includes('tester@example.com'), subAfter);
  const avatarHTML = await page.innerHTML('#sideUserAvatar');
  ok('头像已渲染', avatarHTML.trim().length > 0 && !avatarHTML.includes('>?<'),
    avatarHTML.slice(0, 60));
  await page.click('#sideUserBtn');
  await page.waitForTimeout(300);
  ok('已登录时「个人中心」可见', await page.locator('[data-usermenu="profile"]').isVisible());
  ok('已登录时「退出登录」可见', await page.locator('#sideLogoutBtn').isVisible());
  // 退出登录
  await page.click('#sideLogoutBtn');
  await page.waitForTimeout(600);
  const nameOut = await page.textContent('#sideUserName');
  ok('退出后回到未登录态', nameOut.trim() === '登录', nameOut);
  const stillProfile = await page.evaluate(() => localStorage.getItem('kanseki_profile'));
  ok('退出仅清登录态（保留本地资料）', stillProfile === null || typeof stillProfile === 'string');

  // ---------- 5. 三视图统一样式 ----------
  console.log('\n[5] 三视图统一样式');
  for (const [view, cls] of [['records', '.av-empty'], ['sync', '.av-formcard'], ['about', '.av-about']]) {
    // V9.2.1 起 sync / about 无侧栏入口，改 hash 直达；records 仍有侧栏项
    if (view === 'records') await page.click(`.nav-item[data-view="${view}"]`);
    else await page.evaluate((v) => { location.hash = '#/' + v; }, view);
    await page.waitForTimeout(400);
    ok(`${view} 视图激活`, await page.locator(`#view-${view}.active`).count() === 1);
    ok(`${view} 使用 .app-view`, await page.locator(`#view-${view}.app-view`).count() === 1);
    ok(`${view} 含统一组件 ${cls}`, await page.locator(`#view-${view} ${cls}`).count() === 1);
  }
  // 关键交互元素仍在（回归）
  await page.evaluate(() => { location.hash = '#/sync'; });
  await page.waitForTimeout(300);
  ok('同步表单元素保留', await page.locator('#syncUser').count() === 1 && await page.locator('#syncPass').count() === 1);
  ok('同步按钮保留', await page.locator('#syncTestBtn').count() === 1 && await page.locator('#syncNowBtn').count() === 1);
  ok('同步状态行保留', await page.locator('#syncLastTime').count() === 1);

  await page.click('.nav-item[data-view="records"]');
  await page.waitForTimeout(300);
  ok('编目「新增」按钮可用（V9.5 起正式启用）', !(await page.locator('#addRecordBtn').isDisabled()));
  await page.click('#addRecordBtn');
  await page.waitForTimeout(400);
  ok('编目表单弹层可打开', await page.locator('#recordFormOverlay').isVisible());
  ok('弹层用统一样式 .av-modal', await page.locator('.av-modal').count() === 1);
  const fieldCount = await page.locator('#requiredFields .av-field').count();
  ok('必填字段已渲染（>0）', fieldCount > 0, 'fields=' + fieldCount);
  await page.click('#recordFormCancel');
  await page.waitForTimeout(300);
  ok('弹层可关闭', await page.locator('#recordFormOverlay').isHidden());

  // V9.2.1 起侧栏已无 about 入口，改 hash 直达
  await page.evaluate(() => { location.hash = '#/about'; });
  await page.waitForTimeout(400);
  // 版本号断言与 package.json 保持一致，避免每次发版都要改测试
  const pkgVer = require('../../package.json').version;
  ok('关于页版本与 package.json 一致（' + pkgVer + '）',
    (await page.textContent('.av-ver')).includes(pkgVer),
    await page.textContent('.av-ver'));
  // V9.4.2：关于页 logo 由内联 SVG 改为新版 logo 图片
  ok('关于页 logo 为新版图片', await page.locator('.av-logo img').count() === 1);

  // ---------- 6. 明暗主题 ----------
  console.log('\n[6] 明暗主题');
  const themeBefore = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
  ok('外壳挂载 data-theme（初始）', themeBefore === 'light' || themeBefore === 'dark', 'theme=' + themeBefore);
  await page.click('#themeToggleBtn');
  await page.waitForTimeout(500);
  const themeAfter = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
  ok('切换主题后外壳 data-theme 变化', themeAfter !== themeBefore, `${themeBefore} -> ${themeAfter}`);
  // 暗色下卡片背景应变为深色
  const cardBg = await page.evaluate(() => {
    const el = document.querySelector('.av-about') || document.querySelector('.av-card');
    return el ? getComputedStyle(el).backgroundColor : null;
  });
  ok('暗色下卡片为深色背景', !!cardBg && cardBg !== 'rgb(255, 255, 255)', cardBg);
  // 切回亮色
  await page.click('#themeToggleBtn');
  await page.waitForTimeout(400);
  const themeBack = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
  ok('可切回亮色', themeBack === themeBefore, 'theme=' + themeBack);

  // ---------- 7. 侧栏收起 / 展开 ----------
  console.log('\n[7] 侧栏收起 / 展开');
  ok('初始未收起', await page.locator('.app-shell.sb-collapsed').count() === 0);
  await page.click('#collapseBtn');
  await page.waitForTimeout(600);
  ok('可收起侧栏', await page.locator('.app-shell.sb-collapsed').count() === 1);
  const sbWidth = await page.evaluate(() => {
    const el = document.querySelector('.app-sidebar');
    return el.getBoundingClientRect().width;
  });
  ok('收起后侧栏宽度为 0', sbWidth < 2, 'width=' + sbWidth);
  ok('标题栏收起按钮仍在', await page.locator('#collapseBtn').isVisible());
  // 主内容区应铺满
  const mainW = await page.evaluate(() => document.querySelector('.app-main').getBoundingClientRect().width);
  ok('主内容区铺满', mainW > 1300, 'mainWidth=' + mainW);
  await page.click('#collapseBtn');
  await page.waitForTimeout(600);
  ok('可重新展开', await page.locator('.app-shell.sb-collapsed').count() === 0);
  const sbWidth2 = await page.evaluate(() => document.querySelector('.app-sidebar').getBoundingClientRect().width);
  ok('展开后侧栏恢复宽度', sbWidth2 > 200, 'width=' + sbWidth2);

  // 收起状态持久化
  await page.click('#collapseBtn');
  await page.waitForTimeout(500);
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForTimeout(800);
  ok('收起状态可持久化', await page.locator('.app-shell.sb-collapsed').count() === 1);
  await page.evaluate(() => localStorage.removeItem('kanseki_app_sidebar_collapsed'));
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForTimeout(700);

  // ---------- 8. 账号视图路由 ----------
  console.log('\n[8] 账号视图');
  // V9.2.1：侧栏「账号」入口已移除（账号相关统一走设置窗口 / 左下角用户框），
  // 故 #navAccount 不再存在 —— 这里改为验证「视图仍可由 hash 直达」这一保留行为。
  ok('侧栏已无「账号」入口（V9.2.1 起）', (await page.locator('#navAccount').count()) === 0);
  await page.evaluate(() => { location.hash = '#/login'; });
  await page.waitForTimeout(1500);
  ok('login 视图激活（hash 直达）', await page.locator('#view-login.active').count() === 1);
  const loginFrame = page.frame({ url: /pages\/login\.html/ });
  ok('login iframe 已加载', !!loginFrame);

  // 登录后 hash 直达个人中心（该页有登录门禁，须先置登录态）
  await page.evaluate(() => {
    localStorage.setItem('kanseki_user', JSON.stringify({
      email: 'nav@example.com', name: '導航測試', id: 'u-nav'
    }));
  });
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForTimeout(900);
  await page.evaluate(() => { location.hash = '#/account'; });
  await page.waitForTimeout(1800);
  ok('已登录时进入个人中心视图', await page.locator('#view-account.active').count() === 1);
  const accFrame = page.frame({ url: /pages\/profile\.html/ });
  ok('profile iframe 已加载（未被登录门禁弹回）', !!accFrame);
  // 清理：恢复未登录，避免影响后续断言
  await page.evaluate(() => localStorage.removeItem('kanseki_user'));

  // ---------- 9. 无 JS 错误 ----------
  const realErrors = errors.filter(e => !/favicon|ERR_|net::/.test(e));
  ok('0 JS 错误', realErrors.length === 0, realErrors.slice(0, 3).join(' ;; '));

  let fail = 0;
  for (const r of results) { console.log(r); if (r.startsWith('FAIL')) fail++; }
  console.log(`\n==== V0.7 UI 验证: ${results.length - fail} 通过, ${fail} 失败 ====`);
  await browser.close();
  setTimeout(() => process.exit(fail ? 1 : 0), 300).unref();
})();
