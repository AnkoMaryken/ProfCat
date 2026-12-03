/* ================================================================
 * site-nav.js — 全站统一顶栏（V2.0，2026-10-24）
 * ----------------------------------------------------------------
 * 目标：所有网页版页面共用同一条顶栏：
 *   左：Logo + 站名「Prof.Cat」
 *   中左：说明文档▾ / 纪年查询 / 编目规范 / 古籍类目查询 / 快速跳转
 *   右：简繁（仅 index/kanseki）、明暗主题、登录/用户菜单
 * 说明：
 *   · 页面 HTML 里不再手写 header / 站点导航；由本脚本统一创建（defer）。
 *   · 旧的 .web-nav-strip 全面删除；站点导航只此一条。
 *   · 桌面内嵌（html.is-embed）时整条顶栏隐藏（回归护栏）。
 *   · 移动端（≤768px）隐藏导航与右侧登录，汉堡抽屉由 mobile-nav.js 驱动。
 * ================================================================ */
(function () {
  'use strict';

  var PAGE_KEY = (function () {
    var f = (location.pathname.split('/').pop() || 'index.html').toLowerCase();
    return f.replace(/\.html$/, '') || 'index';
  })();

  // 顶栏导航（顺序即展示顺序；说明文档为下拉，单独处理）
  var NAV_LINKS = [
    { key: 'index',   href: 'index.html',   label: '纪年查询' },
    { key: 'catalog', href: 'catalog.html', label: '编目规范' },
    { key: 'kanseki', href: 'kanseki.html', label: '古籍类目查询' },
    { key: 'embed',   href: 'embed.html',   label: '快速跳转' }
  ];
  var DOC_ITEMS = [
    { key: 'guide',     href: 'guide.html',     label: '使用介绍' },
    { key: 'changelog', href: 'changelog.html', label: '更新日志' }
  ];
  var SUPPORTS_LANG = PAGE_KEY === 'index' || PAGE_KEY === 'kanseki';
  var HEADER_MAX = (PAGE_KEY === 'index' || PAGE_KEY === 'kanseki') ? '1400px' : '1080px';

  var ICON_CHEV = '<svg class="nav-chev" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>';
  var ICON_SUN = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.42 1.42M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.42-1.42M17.66 6.34l1.41-1.41"/></svg>';
  var ICON_MOON = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>';
  var ICON_MENU = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><line x1="3" y1="6" x2="21" y2="6"/><line x1="3" y1="12" x2="21" y2="12"/><line x1="3" y1="18" x2="21" y2="18"/></svg>';

  // ---------------------------------------------------------------
  // 样式：自包含；颜色尽量走各页既有设计令牌（带兜底）
  // ---------------------------------------------------------------
  var CSS = [
    /* 顶栏外框 */
    '.app-header{position:sticky;top:0;z-index:100;padding:13px 0;margin:0;border:0;border-bottom:1px solid var(--divider,var(--v3-divider,var(--color-border,#ECEEF1)));',
    '  border-radius:0;box-shadow:none;animation:none;color:var(--t1,var(--v3-t1,var(--color-text,#171A1F)));',
    '  background:color-mix(in srgb,var(--bg-page,var(--v3-bg-page,var(--color-bg,#F2F3F5))) 88%,transparent);',
    '  -webkit-backdrop-filter:blur(14px);backdrop-filter:blur(14px)}',
    '.app-header .header-inner{max-width:var(--site-header-max,1080px);margin:0 auto;padding:0 28px;display:flex;align-items:center;',
    '  gap:0;flex-wrap:nowrap;height:auto;min-height:42px;position:static;background:none;border:0}',
    /* 品牌 */
    '.app-header .header-brand{display:flex;align-items:center;gap:10px;flex:0 0 auto;text-decoration:none;color:inherit;min-width:0}',
    '.app-header .header-brand img,.app-header .header-brand .bi,.app-header .header-brand .brand-icon{width:32px;height:32px;border-radius:9px;object-fit:contain;display:block;flex:0 0 32px;background:transparent}',
    '.app-header .header-brand h1{font-family:inherit;font-size:14px;font-weight:600;line-height:1.25;letter-spacing:-.01em;white-space:nowrap;margin:0;color:inherit;max-width:none}',
    /* 导航 */
    '.app-header .header-nav{display:flex;align-items:center;gap:2px;margin-left:26px;flex:0 0 auto;flex-wrap:nowrap}',
    '.app-header .header-nav>a,.app-header .header-nav .nav-dropdown-btn{display:inline-flex;align-items:center;gap:2px;font-family:inherit;',
    '  font-size:13.5px;font-weight:500;line-height:1.2;color:var(--t1,var(--v3-t1,var(--color-text,#171A1F)));opacity:.74;text-decoration:none;',
    '  padding:7px 12px;border-radius:999px;border:0;background:none;white-space:nowrap;cursor:pointer;transition:background .15s,color .15s}',
    '.app-header .header-nav>a:hover,.app-header .header-nav .nav-dropdown-btn:hover{background:var(--bg-badge,var(--v3-badge,var(--color-bg-alt,#EDEEF0)));',
    '  color:var(--t1,var(--v3-t1,var(--color-text,#171A1F)));opacity:1}',
    '.app-header .header-nav>a.active,.app-header .header-nav .nav-dropdown-btn.active{background:var(--bg-badge,var(--v3-badge,var(--color-bg-alt,#EDEEF0)));',
    '  color:var(--t1,var(--v3-t1,var(--color-text,#171A1F)));opacity:1;font-weight:600}',
    /* 右侧操作区 */
    '.app-header .header-actions{margin-left:auto;display:flex;align-items:center;gap:6px;flex:0 0 auto}',
    '.app-header .btn-icon{width:34px;height:34px;flex:0 0 34px;border:0;border-radius:999px;background:var(--bg-badge,var(--v3-badge,var(--color-bg-alt,#EDEEF0)));',
    '  color:var(--t2,var(--v3-t2,var(--color-text-muted,#5F6672)));cursor:pointer;display:inline-flex;align-items:center;justify-content:center;',
    '  font-size:15px;line-height:1;padding:0;transition:background .15s,color .15s}',
    '.app-header .btn-icon:hover{background:var(--bg-badge-hover,var(--v3-badge-hover,var(--color-surface-hover,#E2E4E8)));',
    '  color:var(--t1,var(--v3-t1,var(--color-text,#171A1F)))}',
    '.app-header .btn-icon svg{width:16px;height:16px;display:block}',
    /* 简繁切换（index/kanseki 才有） */
    '.app-header .lang-switch{display:inline-flex;align-items:center;gap:2px;background:var(--bg-badge,var(--v3-badge,var(--color-bg-alt,#EDEEF0)));',
    '  border:0;border-radius:999px;padding:2px;flex:0 0 auto;overflow:visible}',
    '.app-header .lang-switch button{height:28px;min-width:30px;padding:0 8px;border:0;border-radius:999px;background:transparent;',
    '  color:var(--t2,var(--v3-t2,var(--color-text-muted,#5F6672)));font-family:inherit;font-size:11.5px;font-weight:600;line-height:1;cursor:pointer;transition:background .15s,color .15s}',
    '.app-header .lang-switch button:hover{color:var(--t1,var(--v3-t1,var(--color-text,#171A1F)))}',
    '.app-header .lang-switch button.active{background:var(--bg-card,var(--v3-card,var(--color-surface,#FFF)));',
    '  color:var(--t1,var(--v3-t1,var(--color-text,#171A1F)));box-shadow:0 1px 2px rgba(0,0,0,.10)}',
    /* 用户 / 说明文档 下拉 */
    '.app-header .nav-dropdown{position:relative;flex:0 0 auto}',
    '.app-header .nav-dropdown-btn svg{transition:transform .15s;margin-left:2px}',
    '.app-header .nav-dropdown:hover .nav-dropdown-btn svg,.app-header .nav-dropdown:focus-within .nav-dropdown-btn svg{transform:rotate(180deg)}',
    '.app-header .nav-dropdown-menu{position:absolute;top:100%;left:0;margin-top:8px;min-width:140px;padding:6px;border-radius:16px;',
    '  background:var(--bg-card,var(--v3-card,var(--color-surface,#FFF)));box-shadow:0 20px 50px rgba(0,0,0,.18);',
    '  opacity:0;visibility:hidden;transform:translateY(-6px);transition:opacity .16s ease,visibility .16s ease,transform .16s ease;z-index:210}',
    '.app-header .nav-dropdown:hover .nav-dropdown-menu,.app-header .nav-dropdown:focus-within .nav-dropdown-menu{opacity:1;visibility:visible;transform:translateY(0)}',
    '.app-header .nav-dropdown-menu a{display:block;padding:8px 12px;border-radius:10px;font-size:13px;font-weight:500;text-decoration:none;',
    '  color:var(--t2,var(--v3-t2,var(--color-text-muted,#5F6672)));white-space:nowrap;transition:background .15s,color .15s}',
    '.app-header .nav-dropdown-menu a:hover,.app-header .nav-dropdown-menu a.active{background:var(--bg-fill,var(--v3-fill,var(--color-bg-alt,#F2F3F5)));',
    '  color:var(--t1,var(--v3-t1,var(--color-text,#171A1F)))}',
    '.app-header .user-dropdown .user-menu{left:auto;right:0;min-width:132px}',
    '.app-header .user-btn{display:inline-flex;align-items:center;gap:4px;font-family:inherit;font-size:13.5px;font-weight:500;line-height:1.2;',
    '  color:var(--t1,var(--v3-t1,var(--color-text,#171A1F)));opacity:.82;background:none;border:0;border-radius:999px;padding:7px 10px;cursor:pointer;white-space:nowrap}',
    '.app-header .user-btn:hover{background:var(--bg-badge,var(--v3-badge,var(--color-bg-alt,#EDEEF0)));color:var(--t1,var(--v3-t1,var(--color-text,#171A1F)));opacity:1}',
    '.app-header .user-btn .user-login-link{color:inherit;text-decoration:none}',
    '.app-header .user-btn .user-btn-label{display:inline-flex;align-items:center;justify-content:center}',
    '.app-header .user-menu-settings{margin-top:4px;padding-top:8px !important;border-top:1px solid var(--divider,var(--v3-divider,var(--color-border,#ECEEF1)));border-radius:0 0 10px 10px !important}',
    /* 汉堡与抽屉 */
    '.m-hamburger{display:none;width:38px;height:38px;flex:0 0 38px;background:var(--bg-badge,var(--color-bg-alt,#EDEEF0));border:0;border-radius:999px;',
    '  cursor:pointer;align-items:center;justify-content:center;color:var(--t1,var(--color-text,#171A1F));padding:0}',
    '.drawer-overlay{display:none;position:fixed;inset:0;z-index:900;background:rgba(0,0,0,.45);opacity:0;visibility:hidden;transition:opacity .2s,visibility .2s}',
    '.drawer-overlay.open{opacity:1;visibility:visible}',
    '.drawer{display:none;position:fixed;top:0;right:0;bottom:0;z-index:950;width:min(78vw,320px);flex-direction:column;',
    '  background:var(--bg-card,var(--v3-card,var(--color-surface,#FFF)));box-shadow:-20px 0 50px rgba(0,0,0,.18);',
    '  transform:translateX(105%);transition:transform .22s ease;overflow-y:auto;padding:16px 14px 32px}',
    '.drawer.open{transform:translateX(0)}',
    '.drawer-brand{display:flex;align-items:center;gap:10px;padding:6px 6px 16px;border-bottom:1px solid var(--divider,var(--color-border,#ECEEF1));margin-bottom:12px}',
    '.drawer-brand img{width:30px;height:30px;border-radius:9px;object-fit:contain;display:block}',
    '.drawer-brand h2{font-size:14px;font-weight:600;margin:0;line-height:1.3}',
    '.drawer-nav{display:flex;flex-direction:column;gap:2px}',
    '.drawer-nav-group{font-size:11.5px;color:var(--t3,var(--color-text-muted,#8F959E));padding:12px 6px 4px;letter-spacing:.03em}',
    '.drawer-link{display:flex;align-items:center;gap:8px;padding:10px 10px;border-radius:12px;font-size:14px;color:var(--t1,var(--color-text,#171A1F));text-decoration:none;transition:background .15s}',
    '.drawer-link:hover,.drawer-link.active{background:var(--bg-fill,var(--color-bg-alt,#F2F3F5));font-weight:600}',
    '.drawer-user{margin-top:14px;padding-top:14px;border-top:1px solid var(--divider,var(--color-border,#ECEEF1))}',
    /* 桌面内嵌：整条隐藏（回归护栏） */
    'html.is-embed .app-header,html.is-embed .drawer,html.is-embed .drawer-overlay{display:none !important}',
    /* 响应式 */
    '@media (max-width:1180px){.app-header .header-inner{padding:0 20px}.app-header .header-nav{margin-left:14px}}',
    '@media (max-width:1000px){.app-header .header-inner{flex-wrap:wrap;row-gap:4px}.app-header .header-nav{order:3;width:100%;margin-left:0;justify-content:flex-start}.app-header .header-brand h1{font-size:13.5px}}',
    '@media (max-width:768px){.app-header{padding:8px 0}.app-header .header-inner{padding:0 14px;min-height:40px;flex-wrap:nowrap;row-gap:0}',
    '  .app-header .header-nav{display:none !important}.app-header .lang-switch{display:none !important}.app-header .user-dropdown{display:none !important}',
    '  .m-hamburger{display:inline-flex}.drawer-overlay,.drawer{display:flex}.drawer{display:none}.drawer.open{display:flex}}',
    '@media (max-width:420px){.app-header .header-brand h1{font-size:13px;max-width:48vw;overflow:hidden;text-overflow:ellipsis}}',
    /* guide 页的吸顶页头要给顶栏让位 */
    'html[data-site-page="guide"] .page-head{top:var(--site-header-h,60px)}'
  ].join('\n');

  function injectCss() {
    if (document.getElementById('site-header-style')) return;
    var s = document.createElement('style');
    s.id = 'site-header-style';
    s.textContent = CSS;
    (document.head || document.documentElement).appendChild(s);
  }

  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function isActive(key) {
    if (key === 'guide' || key === 'changelog') return PAGE_KEY === key;
    return PAGE_KEY === key;
  }

  // ---------------------------------------------------------------
  // 顶栏 DOM
  // ---------------------------------------------------------------
  function navHTML() {
    var html = '';
    // 说明文档（guide/changelog 时按钮高亮）
    var docActive = PAGE_KEY === 'guide' || PAGE_KEY === 'changelog';
    html += '<div class="nav-dropdown' + (docActive ? ' active' : '') + '">' +
      '<button class="nav-dropdown-btn' + (docActive ? ' active' : '') + '" type="button" aria-haspopup="true" aria-label="说明文档">说明文档' + ICON_CHEV + '</button>' +
      '<div class="nav-dropdown-menu" role="menu">';
    DOC_ITEMS.forEach(function (it) {
      html += '<a href="' + it.href + '" role="menuitem"' + (PAGE_KEY === it.key ? ' class="active"' : '') + '>' + esc(it.label) + '</a>';
    });
    html += '</div></div>';
    NAV_LINKS.forEach(function (it) {
      html += '<a href="' + it.href + '"' + (isActive(it.key) ? ' class="active" aria-current="page"' : '') + '>' + esc(it.label) + '</a>';
    });
    return html;
  }

  function langHTML() {
    if (!SUPPORTS_LANG) return '';
    return '<div class="lang-switch" role="group" aria-label="显示字形切换">' +
      '<button id="langBtnS" type="button" title="显示简体字">简</button>' +
      '<button id="langBtnT" type="button" title="显示繁体字" class="active">繁</button></div>';
  }

  function userHTML() {
    return '<div class="nav-dropdown user-dropdown">' +
      '<button class="nav-dropdown-btn user-btn" type="button" aria-haspopup="true" aria-expanded="false" aria-label="账号">' +
      '<span class="user-btn-label"><a href="login.html" class="user-login-link">登录</a></span>' + ICON_CHEV + '</button>' +
      '<div class="nav-dropdown-menu user-menu" role="menu">' +
      '<a href="login.html" role="menuitem">登录</a><a href="signup.html" role="menuitem">注册</a>' +
      '<a href="settings.html#api" role="menuitem" class="user-menu-settings">设置</a></div></div>';
  }

  function buildHeader() {
    var header = document.createElement('header');
    header.className = 'app-header';
    header.setAttribute('role', 'banner');
    header.innerHTML =
      '<div class="header-inner">' +
        '<button class="m-hamburger" id="mHamburger" type="button" aria-label="打开菜单" aria-expanded="false">' + ICON_MENU + '</button>' +
        '<a class="header-brand" href="index.html" aria-label="Prof.Cat">' +
          '<img src="assets/logo.png" alt="" aria-hidden="true">' +
          '<h1>Prof.Cat</h1>' +
        '</a>' +
        '<nav class="header-nav" aria-label="站点导航">' + navHTML() + '</nav>' +
        '<div class="header-actions">' + langHTML() +
          '<button class="btn-icon" id="themeToggle" type="button" title="暗色/亮色" aria-label="切换明暗主题"></button>' +
          userHTML() +
        '</div>' +
      '</div>';
    return header;
  }

  function buildDrawer() {
    var wrap = document.createElement('div');
    var html = '<div class="drawer-overlay" id="mDrawerOverlay"></div>' +
      '<aside class="drawer" id="mDrawer" aria-label="移动端导航菜单">' +
        '<div class="drawer-brand"><img src="assets/logo.png" alt="" aria-hidden="true"><h2>Prof.Cat</h2></div>' +
        '<nav class="drawer-nav">' +
          '<div class="drawer-nav-group">导航</div>';
    NAV_LINKS.forEach(function (it) {
      html += '<a href="' + it.href + '" class="drawer-link' + (isActive(it.key) ? ' active' : '') + '">' + esc(it.label) + '</a>';
    });
    html += '<div class="drawer-nav-group">说明文档</div>';
    DOC_ITEMS.forEach(function (it) {
      html += '<a href="' + it.href + '" class="drawer-link' + (PAGE_KEY === it.key ? ' active' : '') + '">' + esc(it.label) + '</a>';
    });
    html += '</nav><div class="drawer-user"><a href="login.html" class="drawer-link" style="padding-left:2px">登录 / 注册</a></div></aside>';
    wrap.innerHTML = html;
    return wrap;
  }

  // ---------------------------------------------------------------
  // 主题 / 简繁 / 用户态
  // ---------------------------------------------------------------
  var themeBtn = null;

  function themeIcon() {
    return document.documentElement.getAttribute('data-theme') === 'dark' ? ICON_MOON : ICON_SUN;
  }
  function syncThemeBtn() {
    if (!themeBtn) return;
    themeBtn.innerHTML = themeIcon();
    var dark = document.documentElement.getAttribute('data-theme') === 'dark';
    themeBtn.title = dark ? '切换到亮色' : '切换到暗色';
  }
  function bindTheme() {
    themeBtn = document.getElementById('themeToggle');
    if (!themeBtn) return;
    syncThemeBtn();
    themeBtn.addEventListener('click', function () {
      var next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', next);
      try { localStorage.setItem('theme', next); } catch (e) {}
      syncThemeBtn();
    });
  }

  function bindLang() {
    if (!SUPPORTS_LANG) return;
    var bs = document.getElementById('langBtnS');
    var bt = document.getElementById('langBtnT');
    if (!bs || !bt) return;
    function current() {
      if (window.KansekiLang && typeof window.KansekiLang.get === 'function') return window.KansekiLang.get();
      try { return localStorage.getItem('kanseki_lang') === 's' ? 's' : 't'; } catch (e) { return 't'; }
    }
    function sync() {
      var l = current();
      bs.classList.toggle('active', l === 's');
      bt.classList.toggle('active', l === 't');
    }
    function set(l) {
      if (window.KansekiLang && typeof window.KansekiLang.set === 'function') {
        window.KansekiLang.set(l);
      } else {
        try { localStorage.setItem('kanseki_lang', l); } catch (e) {}
        location.reload();
      }
      sync();
    }
    bs.addEventListener('click', function () { set('s'); });
    bt.addEventListener('click', function () { set('t'); });
    if (window.KansekiLang && typeof window.KansekiLang.onChange === 'function') {
      window.KansekiLang.onChange(function () { sync(); });
    }
    sync();
  }

  function bindUser() {
    if (window.UserState && typeof window.UserState.initHeader === 'function') {
      window.UserState.initHeader();
    }
  }

  // ---------------------------------------------------------------
  // 初始化
  // ---------------------------------------------------------------
  function syncMetrics() {
    var header = document.querySelector('.app-header');
    if (!header) return;
    var h = header.offsetHeight || 0;
    document.documentElement.style.setProperty('--site-header-h', h + 'px');
    if (PAGE_KEY === 'catalog') {
      document.documentElement.style.setProperty('--ph-sticky-top', h + 'px');
    }
  }

  function init() {
    injectCss();

    // 清掉旧导航（V1.1 web-nav-strip / 旧 header）——新顶栏是唯一一条
    var olds = document.querySelectorAll('.web-nav-strip, header.app-header');
    for (var i = 0; i < olds.length; i++) {
      if (olds[i].parentNode) olds[i].parentNode.removeChild(olds[i]);
    }

    document.documentElement.setAttribute('data-site-page', PAGE_KEY);
    document.documentElement.style.setProperty('--site-header-max', HEADER_MAX);

    var header = buildHeader();
    document.body.insertBefore(header, document.body.firstChild);

    var drawer = buildDrawer();
    document.body.appendChild(drawer);

    bindTheme();
    bindLang();
    bindUser();
    syncMetrics();

    // 页面自身可能在 defer 之后才写入 data-theme（如 index 的 initTheme），用观察器同步图标
    if (themeBtn && typeof MutationObserver === 'function') {
      var mo = new MutationObserver(syncThemeBtn);
      mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    }

    // 主题 / 字形跨页同步
    window.addEventListener('storage', function (e) {
      if (!e || !e.key) return;
      if (e.key === 'theme') syncThemeBtn();
      if (e.key === 'kanseki_lang' && SUPPORTS_LANG) {
        var bs = document.getElementById('langBtnS');
        var bt = document.getElementById('langBtnT');
        if (bs && bt) {
          var l = e.newValue === 's' ? 's' : 't';
          bs.classList.toggle('active', l === 's');
          bt.classList.toggle('active', l === 't');
        }
      }
    });

    var rt = null;
    window.addEventListener('resize', function () {
      if (rt) clearTimeout(rt);
      rt = setTimeout(syncMetrics, 120);
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
