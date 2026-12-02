// ============================================================
// tests/test_browser14_nav.js — 新统一顶栏（site-nav.js V2.0）专项验证
// ------------------------------------------------------------
// 六页：index / kanseki / catalog?tab=0 / guide / changelog / embed
// 期望 DOM（1440 视口）：
//   1 个 header.app-header，0 个 .web-nav-strip；
//   header.app-header > .header-inner > [button#mHamburger, a.header-brand,
//   nav.header-nav（说明文档下拉 + 4 个直接链接）, div.header-actions]；
//   header 之后存在 .drawer-overlay 与 aside#mDrawer（mobile-nav.js 驱动）。
// 运行：node tests/test_browser14_nav.js（需 8765 静态服务）
// ============================================================
const fs = require('fs');
const path = require('path');
const { CHROME_PATH, BASE_URL, playwrightCorePath } = require('./helpers/config');
const { chromium } = require(playwrightCorePath());

const SITE = BASE_URL.replace(/\/index\.html$/i, '');
const VIEW = { width: 1440, height: 900 };
const BRAND_TEXT = 'Prof.Cat';
const DIRECT_LINKS = [
  { text: '纪年查询', href: 'index.html' },
  { text: '编目规范', href: 'catalog.html' },
  { text: '古籍类目查询', href: 'kanseki.html' },
  { text: '快速跳转', href: 'embed.html' }
];
const DOC_ITEMS = [
  { text: '使用介绍', href: 'guide.html' },
  { text: '更新日志', href: 'changelog.html' }
];
const PAGES = [
  { url: 'index.html',         label: 'index.html',         direct: '纪年查询',     doc: null,       lang: true },
  { url: 'kanseki.html',       label: 'kanseki.html',       direct: '古籍类目查询', doc: null,       lang: true },
  { url: 'catalog.html?tab=0', label: 'catalog.html?tab=0', direct: '编目规范',     doc: null,       lang: false },
  { url: 'guide.html',         label: 'guide.html',         direct: null,           doc: '使用介绍', lang: false },
  { url: 'changelog.html',     label: 'changelog.html',     direct: null,           doc: '更新日志', lang: false },
  { url: 'embed.html',         label: 'embed.html',         direct: '快速跳转',     doc: null,       lang: false }
];

let pass = 0, fail = 0;
const jsErrors = [];
function check(name, cond, extra) {
  if (cond) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name + ' | ' + (extra === undefined ? '' : extra)); }
}
function sameJson(a, b) { return JSON.stringify(a) === JSON.stringify(b); }

async function goPage(page, url) {
  await page.goto(SITE + '/' + url, { waitUntil: 'load', timeout: 60000 });
  await page.waitForSelector('.app-header .header-nav', { timeout: 15000 });
  await page.waitForTimeout(150);
}

/** 采集一页顶栏的完整快照（在页面内执行） */
function collectTopbar() {
  const hdr = document.querySelector('.app-header');
  const inner = hdr ? hdr.querySelector('.header-inner') : null;
  const brand = hdr ? hdr.querySelector('.header-brand') : null;
  const nav = hdr ? hdr.querySelector('.header-nav') : null;
  const actions = hdr ? hdr.querySelector('.header-actions') : null;
  const ddBtn = nav ? nav.querySelector('.nav-dropdown-btn') : null;
  const ddMenu = nav ? nav.querySelector('.nav-dropdown-menu') : null;
  const overlay = document.getElementById('mDrawerOverlay');
  const drawer = document.getElementById('mDrawer');
  const rect = (el) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { l: Math.round(r.left), t: Math.round(r.top), r: Math.round(r.right), b: Math.round(r.bottom), w: Math.round(r.width) };
  };
  const direct = nav ? Array.from(nav.querySelectorAll(':scope > a')) : [];
  const innerStyle = inner ? getComputedStyle(inner) : null;
  return {
    vw: window.innerWidth,
    vh: window.innerHeight,
    headerCount: document.querySelectorAll('.app-header').length,
    webNavCount: document.querySelectorAll('.web-nav-strip').length,
    headerIsFirst: document.body.firstElementChild === hdr,
    innerChildren: inner ? Array.from(inner.children).map((c) => c.tagName + (c.className ? '.' + String(c.className).split(' ')[0] : '') + (c.id ? '#' + c.id : '')) : [],
    brandH1: brand && brand.querySelector('h1') ? brand.querySelector('h1').textContent.trim() : null,
    brandHref: brand ? brand.getAttribute('href') : null,
    brandHasImg: !!(brand && brand.querySelector('img')),
    navAria: nav ? nav.getAttribute('aria-label') : null,
    navDirect: direct.map((a) => ({
      text: a.textContent.trim(),
      href: a.getAttribute('href'),
      active: a.classList.contains('active'),
      font: getComputedStyle(a).fontSize,
      rect: rect(a)
    })),
    activeDirect: direct.filter((a) => a.classList.contains('active')).map((a) => a.textContent.trim()),
    ddBtn: ddBtn ? {
      text: ddBtn.textContent.trim(),
      active: ddBtn.classList.contains('active'),
      font: getComputedStyle(ddBtn).fontSize,
      rect: rect(ddBtn)
    } : null,
    ddMenu: ddMenu ? Array.from(ddMenu.querySelectorAll('a')).map((a) => ({
      text: a.textContent.trim(),
      href: a.getAttribute('href'),
      active: a.classList.contains('active')
    })) : [],
    menuActive: ddMenu ? Array.from(ddMenu.querySelectorAll('a.active')).map((a) => a.textContent.trim()) : [],
    langSwitchCount: hdr ? hdr.querySelectorAll('.lang-switch').length : 0,
    hasLangS: !!document.getElementById('langBtnS'),
    hasLangT: !!document.getElementById('langBtnT'),
    hasTheme: !!document.getElementById('themeToggle'),
    hasUserDropdown: !!document.querySelector('.header-actions .user-dropdown'),
    userLabel: (document.querySelector('.user-dropdown .user-btn-label') || {}).textContent || '',
    userMenuText: (document.querySelector('.user-dropdown .user-menu') || {}).textContent || '',
    overlayExists: !!(overlay && overlay.classList.contains('drawer-overlay')),
    drawerIsAside: !!(drawer && drawer.tagName === 'ASIDE' && drawer.classList.contains('drawer')),
    drawerAfterHeader: !!(hdr && drawer && (hdr.compareDocumentPosition(drawer) & Node.DOCUMENT_POSITION_FOLLOWING)),
    innerRect: rect(inner),
    padLeft: innerStyle ? parseFloat(innerStyle.paddingLeft) || 0 : 0,
    padRight: innerStyle ? parseFloat(innerStyle.paddingRight) || 0 : 0,
    brandRect: rect(brand),
    navRect: rect(nav),
    actionsRect: rect(actions)
  };
}

/** 主题切换：点击 #themeToggle 应切换 data-theme 并写入 localStorage.theme，验后还原 */
async function checkThemeToggle(page, tag) {
  const before = await page.evaluate(() => {
    let ls = null;
    try { ls = localStorage.getItem('theme'); } catch (e) {}
    return { attr: document.documentElement.getAttribute('data-theme'), ls };
  });
  const expected = before.attr === 'dark' ? 'light' : 'dark';
  await page.click('#themeToggle');
  try {
    await page.waitForFunction((exp) => document.documentElement.getAttribute('data-theme') === exp, expected, { timeout: 3000 });
  } catch (e) { /* 下面按实测值断言并给出详情 */ }
  const after = await page.evaluate(() => {
    let ls = null;
    try { ls = localStorage.getItem('theme'); } catch (e) {}
    return { attr: document.documentElement.getAttribute('data-theme'), ls };
  });
  check(tag + 'themeToggle 切换 data-theme 并写 localStorage.theme',
    after.attr === expected && after.ls === expected,
    JSON.stringify({ before, expected, after }));
  // 还原：属性与 localStorage 都回到测试前状态
  await page.evaluate((b) => {
    if (b.attr === null) document.documentElement.removeAttribute('data-theme');
    else document.documentElement.setAttribute('data-theme', b.attr);
    try {
      if (b.ls === null) localStorage.removeItem('theme');
      else localStorage.setItem('theme', b.ls);
    } catch (e) {}
  }, before);
}

/** hover 下拉：返回菜单可见性与文本 */
async function hoverMenu(page, rootSel, menuSel) {
  await page.hover(rootSel);
  try {
    await page.waitForFunction((sel) => {
      const m = document.querySelector(sel);
      if (!m) return false;
      const cs = getComputedStyle(m);
      return cs.visibility === 'visible' && parseFloat(cs.opacity) > 0.9;
    }, menuSel, { timeout: 3000 });
  } catch (e) { /* 下面按实测值断言 */ }
  return page.evaluate((sel) => {
    const m = document.querySelector(sel);
    if (!m) return { visible: false, text: '' };
    const cs = getComputedStyle(m);
    return {
      visible: cs.visibility === 'visible' && parseFloat(cs.opacity) > 0.9,
      text: (m.innerText || m.textContent || '').replace(/\s+/g, ' ').trim()
    };
  }, menuSel);
}

/** 简繁按钮：点击简/繁应写入 kanseki_lang 返回 s/t，验后还原 */
async function checkLangSwitch(page, tag) {
  const before = await page.evaluate(() => {
    let ls = null;
    try { ls = localStorage.getItem('kanseki_lang'); } catch (e) {}
    return { key: window.KansekiLang && typeof window.KansekiLang.get === 'function' ? window.KansekiLang.get() : null, ls };
  });
  await page.click('#langBtnS');
  try {
    await page.waitForFunction(() => {
      try { return localStorage.getItem('kanseki_lang') === 's' && window.KansekiLang && window.KansekiLang.get() === 's'; } catch (e) { return false; }
    }, null, { timeout: 3000 });
  } catch (e) {}
  const s = await page.evaluate(() => {
    let ls = null;
    try { ls = localStorage.getItem('kanseki_lang'); } catch (e) {}
    return {
      key: window.KansekiLang && typeof window.KansekiLang.get === 'function' ? window.KansekiLang.get() : null,
      ls,
      sActive: !!(document.getElementById('langBtnS') && document.getElementById('langBtnS').classList.contains('active')),
      tActive: !!(document.getElementById('langBtnT') && document.getElementById('langBtnT').classList.contains('active'))
    };
  });
  await page.click('#langBtnT');
  try {
    await page.waitForFunction(() => {
      try { return localStorage.getItem('kanseki_lang') === 't' && window.KansekiLang && window.KansekiLang.get() === 't'; } catch (e) { return false; }
    }, null, { timeout: 3000 });
  } catch (e) {}
  const t = await page.evaluate(() => {
    let ls = null;
    try { ls = localStorage.getItem('kanseki_lang'); } catch (e) {}
    return {
      key: window.KansekiLang && typeof window.KansekiLang.get === 'function' ? window.KansekiLang.get() : null,
      ls,
      tActive: !!(document.getElementById('langBtnT') && document.getElementById('langBtnT').classList.contains('active')),
      sActive: !!(document.getElementById('langBtnS') && document.getElementById('langBtnS').classList.contains('active'))
    };
  });
  check(tag + '简/繁按钮切换到 s/t 并写 kanseki_lang',
    s.key === 's' && s.ls === 's' && s.sActive && !s.tActive &&
    t.key === 't' && t.ls === 't' && t.tActive && !t.sActive,
    JSON.stringify({ before, s, t }));
  // 还原
  await page.evaluate((b) => {
    try { if (window.KansekiLang && typeof window.KansekiLang.set === 'function' && b.key) window.KansekiLang.set(b.key); } catch (e) {}
    try {
      if (b.ls === null) localStorage.removeItem('kanseki_lang');
      else localStorage.setItem('kanseki_lang', b.ls);
    } catch (e) {}
  }, before);
}

(async () => {
  const browser = await chromium.launch({
    executablePath: CHROME_PATH,
    headless: true,
    args: ['--no-sandbox', '--disable-gpu']
  });
  const context = await browser.newContext({ viewport: VIEW });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  page.setDefaultNavigationTimeout(60000);
  page.on('pageerror', (e) => jsErrors.push(String((e && e.message) || e)));

  // ================= 1. 六页顶栏结构 / 导航 / active / 交互基础 =================
  for (const spec of PAGES) {
    const errStart = jsErrors.length;
    await goPage(page, spec.url);
    const s = await page.evaluate(collectTopbar);
    const tag = '[' + spec.label + '] ';

    check(tag + '恰好 1 个 .app-header', s.headerCount === 1, '实际 ' + s.headerCount);
    check(tag + '0 个 .web-nav-strip（旧导航已删除）', s.webNavCount === 0, '实际 ' + s.webNavCount);
    check(tag + 'header 是 body 第一个元素', s.headerIsFirst, '');
    check(tag + 'header 结构 = mHamburger/brand/nav/actions',
      sameJson(s.innerChildren, ['BUTTON.m-hamburger#mHamburger', 'A.header-brand', 'NAV.header-nav', 'DIV.header-actions']),
      JSON.stringify(s.innerChildren));
    check(tag + '品牌 h1 文本正确', s.brandH1 === BRAND_TEXT, String(s.brandH1));
    check(tag + '品牌链接到 index.html 且含 logo', s.brandHref === 'index.html' && s.brandHasImg,
      JSON.stringify({ href: s.brandHref, img: s.brandHasImg }));
    check(tag + '抽屉 DOM：.drawer-overlay + aside#mDrawer，且位于 header 之后',
      s.overlayExists && s.drawerIsAside && s.drawerAfterHeader,
      JSON.stringify({ overlay: s.overlayExists, aside: s.drawerIsAside, afterHeader: s.drawerAfterHeader }));
    check(tag + '导航栏 aria-label = 站点导航', s.navAria === '站点导航', String(s.navAria));

    const linkTexts = s.navDirect.map((x) => x.text);
    const linkHrefs = s.navDirect.map((x) => x.href);
    check(tag + '导航 4 个直接链接且文案/顺序正确',
      sameJson(linkTexts, DIRECT_LINKS.map((x) => x.text)),
      JSON.stringify(linkTexts));
    check(tag + '导航链接 href 正确',
      sameJson(linkHrefs, DIRECT_LINKS.map((x) => x.href)),
      JSON.stringify(linkHrefs));
    check(tag + '说明文档下拉 = 按钮 + 使用介绍/更新日志',
      !!s.ddBtn && s.ddBtn.text.indexOf('说明文档') >= 0 &&
      sameJson(s.ddMenu.map((x) => x.text), DOC_ITEMS.map((x) => x.text)) &&
      sameJson(s.ddMenu.map((x) => x.href), DOC_ITEMS.map((x) => x.href)),
      JSON.stringify({ btn: s.ddBtn, menu: s.ddMenu }));

    const fonts = s.navDirect.map((x) => x.font).concat(s.ddBtn ? [s.ddBtn.font] : []);
    check(tag + '导航链接与说明文档按钮字号 13.5px',
      fonts.length === 5 && fonts.every((f) => f === '13.5px'),
      JSON.stringify(fonts));

    const inViewport = s.navDirect.concat(s.ddBtn ? [s.ddBtn] : []).every((x) => x.rect &&
      x.rect.l >= -1 && x.rect.t >= -1 && x.rect.r <= s.vw + 1 && x.rect.b <= s.vh + 1);
    check(tag + '导航链接均在 1440 视口内', inViewport,
      JSON.stringify(s.navDirect.map((x) => x.rect)));

    let activeOk, activeDetail;
    if (spec.direct) {
      activeOk = sameJson(s.activeDirect, [spec.direct]) && s.ddBtn && !s.ddBtn.active && s.menuActive.length === 0;
      activeDetail = JSON.stringify({ direct: s.activeDirect, ddActive: s.ddBtn ? s.ddBtn.active : null, menuActive: s.menuActive });
    } else {
      activeOk = s.activeDirect.length === 0 && !!s.ddBtn && s.ddBtn.active === true && sameJson(s.menuActive, [spec.doc]);
      activeDetail = JSON.stringify({ direct: s.activeDirect, ddActive: s.ddBtn ? s.ddBtn.active : null, menuActive: s.menuActive, expected: spec.doc });
    }
    check(tag + 'active 规则正确（当前页唯一高亮）', activeOk, activeDetail);

    const langOk = spec.lang
      ? (s.langSwitchCount === 1 && s.hasLangS && s.hasLangT)
      : (s.langSwitchCount === 0 && !s.hasLangS && !s.hasLangT);
    const actionsOk = langOk && s.hasTheme && s.hasUserDropdown &&
      s.userLabel.indexOf('登录') >= 0 &&
      s.userMenuText.indexOf('登录') >= 0 && s.userMenuText.indexOf('注册') >= 0;
    check(tag + 'header-actions：简繁(按页)/主题/登录入口齐全', actionsOk,
      JSON.stringify({ langSwitch: s.langSwitchCount, langS: s.hasLangS, langT: s.hasLangT, theme: s.hasTheme, user: s.hasUserDropdown, label: s.userLabel.trim(), menu: s.userMenuText.replace(/\s+/g, '') }));

    const contentLeft = s.innerRect.l + s.padLeft;
    const contentRight = s.innerRect.r - s.padRight;
    const layoutOk = Math.abs(s.brandRect.l - contentLeft) <= 2 &&
      Math.abs(s.actionsRect.r - contentRight) <= 2 &&
      s.brandRect.r < s.navRect.l && (s.navRect.l - s.brandRect.r) <= 50 &&
      s.actionsRect.l > s.navRect.r;
    check(tag + '品牌在左、导航紧随品牌、操作区靠右', layoutOk,
      JSON.stringify({ brand: s.brandRect, nav: s.navRect, actions: s.actionsRect, contentLeft, contentRight }));

    const embed = await page.evaluate(() => {
      const h = document.querySelector('.app-header');
      const root = document.documentElement;
      root.classList.add('is-embed');
      const hidden = getComputedStyle(h).display;
      root.classList.remove('is-embed');
      const shown = getComputedStyle(h).display;
      return { hidden, shown };
    });
    check(tag + 'is-embed 时 .app-header 隐藏', embed.hidden === 'none' && embed.shown !== 'none',
      JSON.stringify(embed));

    await checkThemeToggle(page, tag);
    check(tag + '0 个 pageerror', jsErrors.length === errStart,
      jsErrors.slice(errStart).join('; '));
  }

  // ================= 2. 说明文档 / 登录下拉 hover =================
  await goPage(page, 'index.html');
  await page.mouse.move(720, 600);
  await page.waitForTimeout(200);
  const docMenu = await hoverMenu(page, '.header-nav .nav-dropdown', '.header-nav .nav-dropdown-menu');
  check('[交互] 说明文档 hover 出菜单且含使用介绍/更新日志',
    docMenu.visible && docMenu.text.indexOf('使用介绍') >= 0 && docMenu.text.indexOf('更新日志') >= 0,
    JSON.stringify(docMenu));

  await page.mouse.move(720, 600);
  await page.waitForTimeout(250);
  const userMenu = await hoverMenu(page, '.header-actions .user-dropdown', '.header-actions .user-dropdown .user-menu');
  check('[交互] 登录下拉 hover 出菜单且含登录/注册',
    userMenu.visible && userMenu.text.indexOf('登录') >= 0 && userMenu.text.indexOf('注册') >= 0,
    JSON.stringify(userMenu));

  // ================= 3. index / kanseki 简繁切换 =================
  for (const spec of PAGES.filter((p) => p.lang)) {
    await goPage(page, spec.url);
    await checkLangSwitch(page, '[' + spec.label + '] ');
  }

  // ================= 4. 响应式：≤1000 折行 / ≤768 汉堡抽屉 =================
  await goPage(page, 'index.html');
  await page.setViewportSize({ width: 1000, height: 900 });
  await page.waitForTimeout(400);
  const wrap = await page.evaluate(() => {
    const inner = document.querySelector('.header-inner');
    const brand = document.querySelector('.header-brand');
    const nav = document.querySelector('.header-nav');
    const rb = brand.getBoundingClientRect();
    const rn = nav.getBoundingClientRect();
    const innerStyle = getComputedStyle(inner);
    const contentWidth = Math.round(inner.getBoundingClientRect().width -
      (parseFloat(innerStyle.paddingLeft) || 0) - (parseFloat(innerStyle.paddingRight) || 0));
    return {
      flexWrap: innerStyle.flexWrap,
      navOrder: getComputedStyle(nav).order,
      brandTop: Math.round(rb.top),
      navTop: Math.round(rn.top),
      navWidth: Math.round(rn.width),
      contentWidth
    };
  });
  check('[响应式] ≤1000px 导航折第二行（品牌在上、导航在下）',
    wrap.flexWrap === 'wrap' && wrap.navTop > wrap.brandTop &&
    Math.abs(wrap.navWidth - wrap.contentWidth) <= 2,
    JSON.stringify(wrap));

  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(500);
  const mobileBefore = await page.evaluate(() => {
    const disp = (sel) => { const el = document.querySelector(sel); return el ? getComputedStyle(el).display : null; };
    const btn = document.getElementById('mHamburger');
    const r = btn ? btn.getBoundingClientRect() : null;
    return {
      hamburger: disp('#mHamburger'),
      hamburgerSize: r ? Math.round(r.width) : 0,
      nav: disp('.header-nav'),
      lang: disp('.lang-switch'),
      user: disp('.user-dropdown'),
      drawer: disp('#mDrawer')
    };
  });
  check('[响应式] 390px：hamburger 可见、header-nav/lang/user 隐藏',
    mobileBefore.hamburger !== 'none' && mobileBefore.hamburgerSize > 0 &&
    mobileBefore.nav === 'none' && mobileBefore.lang === 'none' && mobileBefore.user === 'none',
    JSON.stringify(mobileBefore));

  await page.click('#mHamburger');
  await page.waitForTimeout(450);
  const opened = await page.evaluate(() => {
    const drawer = document.getElementById('mDrawer');
    const overlay = document.getElementById('mDrawerOverlay');
    const btn = document.getElementById('mHamburger');
    const r = drawer.getBoundingClientRect();
    return {
      drawerClass: drawer.className,
      drawerDisplay: getComputedStyle(drawer).display,
      drawerOnScreen: r.left < window.innerWidth && r.right > 0,
      overlayOpen: overlay.classList.contains('open'),
      ariaExpanded: btn.getAttribute('aria-expanded'),
      bodyOverflow: document.body.style.overflow
    };
  });
  check('[响应式] 390px：点击 #mHamburger 可打开 #mDrawer',
    opened.drawerClass.indexOf('open') >= 0 && opened.drawerDisplay === 'flex' &&
    opened.drawerOnScreen && opened.overlayOpen && opened.ariaExpanded === 'true',
    JSON.stringify(opened));

  await page.keyboard.press('Escape');
  await page.waitForTimeout(400);
  const closed = await page.evaluate(() => {
    const drawer = document.getElementById('mDrawer');
    const btn = document.getElementById('mHamburger');
    return { drawerClass: drawer.className, ariaExpanded: btn.getAttribute('aria-expanded') };
  });
  check('[响应式] 390px：Esc 可关闭 #mDrawer',
    closed.drawerClass.indexOf('open') < 0 && closed.ariaExpanded === 'false',
    JSON.stringify(closed));

  await page.setViewportSize(VIEW);
  await page.waitForTimeout(300);

  // ================= 5. 截图 + 汇总 =================
  try {
    await goPage(page, 'index.html');
    const shotDir = path.join(__dirname, '..', '.workbuddy');
    fs.mkdirSync(shotDir, { recursive: true });
    await page.screenshot({ path: path.join(shotDir, 'v11_site_nav.png') });
  } catch (e) {
    console.log('提示 截图失败 | ' + ((e && e.message) || e));
  }

  console.log('\n结果: ' + pass + ' 通过, ' + fail + ' 失败');
  console.log('JS错误:', jsErrors.length ? jsErrors.join('; ') : '无');
  await browser.close().catch(() => {});
  process.exit(fail > 0 ? 1 : 0);
})().catch((e) => {
  console.error('测试异常:', (e && e.message) || e);
  process.exit(1);
});
