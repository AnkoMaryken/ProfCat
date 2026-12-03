/* V1.9：开场动画（logo + Prof.Cat × Ankoleopas × 全球汉籍合璧工程）+ 功能认识新手引导
 * · V2.2 起固定每次启动显示（不再读取关闭设置）
 * · 动画未完全出现时按钮即可点击（随时可进）
 * · 引导覆盖侧栏全部功能，设置/登录聚焦在侧栏底部登录栏
 */
(function () {
  'use strict';

  var K_ENABLED = 'kanseki_intro_enabled';
  var K_ONBOARD = 'kanseki_onboarded_v2';
  var $ = function (s) { return document.querySelector(s); };

  var introEl = null;
  var onboardEl = null;
  var obIndex = 0;

  var OB_STEPS = [
  {
    "sel": ".app-sidebar",
    "title": "欢迎使用 Prof.Cat",
    "html": "<p><b>欢迎使用 V2.2 正式版。</b>左侧侧栏顶部为 <b>首页</b> 和 <b>公文书馆检阅系统</b>，其下分为 <b>编目</b>、<b>叙录</b>、<b>校勘</b>、<b>工具</b>、<b>资料</b>，下面按顺序介绍本次新增与核心功能。</p>"
  },
  {
    "sel": "[data-view=\"wb\"]",
    "title": "首页",
    "html": "<p>打开软件先到这里：上方快捷入口进入各功能，中间是每日推荐与工作日历，右侧是「问问 AI」和学习资料。</p><p>快捷入口中的<b>「公文书馆编审系统」</b>可直接进入编目与审查工作台；<b>「公文书馆检阅系统」</b>用于检索与阅读馆藏。</p>"
  },
  {
    "sel": "[data-view=\"query\"]",
    "title": "纪年查询",
    "html": "<p>输入公历年、年号或干支，查中国历代纪年与日本年号对照；周边政权年号也会一并列出。</p><p>精确年份的结果可一键复制「年号（公历年）」。</p>"
  },
  {
    "sel": "[data-view=\"kanseki\"]",
    "title": "古籍类目查询",
    "html": "<p>按书名、著者或分类查《中国古籍总目》分类，支持批量查询。</p><p><b>页面中的「AI 复检」：</b>选中一条结果后点「AI 复检」（长按可整页复检），AI 会联网查证并给出判断，供你参考。</p><span class=\"ob-tip\">注意：《中国古籍总目》的类目并非百分之百准确。如果对结果不放心，请先做 AI 复检，不要直接照抄。</span>"
  },
  {
    "sel": "[data-view=\"kansekidb\"]",
    "title": "日本所藏汉籍检索",
    "html": "<p>检索日本各藏书机构的汉籍目录；可打开原站查看详细著录信息。</p>"
  },
  {
    "sel": "[data-view=\"najdb\"]",
    "title": "公文书馆检阅系统",
    "html": "<p>检索日本国立公文书馆的数字档案；簿册条目以亮绿色底色区分。</p><ul><li>点「阅读」进入高清图像阅读器，可切册、缩放、测量版框、导出本页或下载本书</li><li>打开某本书后会自动预载后续图像，连续翻页更快</li><li>阅读器右上角「在日藏汉籍数据库检索」可自动核对本书在京都大学日藏汉籍库中的著录</li><li>右侧面板含编目、存疑、AI 阅读：AI 可识别文字、判断版式、框选局部；存疑可贴截图并一键复制到 Word</li></ul>"
  },
  {
    "sel": "[data-view=\"najdb\"]",
    "title": "阅读器：AI 阅读 / 存疑 / 日藏核对",
    "html": "<p>进入阅读器后：</p><ul><li><b>AI 阅读</b>：可框选局部，选择「文字 + 版式 / 只识别文字 / 只判断版式」，结果可复制或一键填入版式</li><li><b>存疑</b>：按页记录问题、粘贴截图、修改提问者；每条都可复制文字+附图到 Word</li><li><b>在日藏汉籍数据库检索</b>：按书名/著者查京都大学藏汉籍库，以浮窗核对著录</li><li><b>测量</b>：设置比例尺后矩形/直线测量，测量结果可填入版式</li></ul>"
  },
  {
    "sel": "[data-view=\"najreview\"]",
    "title": "公文书馆编审系统（V2.2）",
    "html": "<p>既可用于新编目，也可用于审查已有编目：</p><ul><li><b>导入编目表格快捷编审</b>：支持 Excel / CSV，自动识别書名、索書號、館藏 URL；导出时只改单元格文字，完整保留原表样式</li><li><b>批量导入书目信息编审</b>：没有原表时，直接粘贴/导入书名、索书号、馆藏 URL；也可附加自己的 Excel 编审表模板并选择标题行</li><li><b>保存进度与分类</b>：导入时可填写任务分类；编审内容、当前书目和当前页会自动保存，退出后从「最近打开的编审任务」直接继续</li><li><b>编审工作台</b>：左侧悬浮书目栏、中央 IIIF 图像（翻页/缩放/测量/自动预载）、右上官方元数据、底部可编辑编目表（可固定列、拖动列宽并记住设置）；右上角退出直接回主界面</li><li><b>灵动岛</b>：顶部灵动岛新增「编审台」，可在编审台与主页面间切换；阅读器与编审台同时打开时，点击中间幽灵回主页面，左右分别切换阅读器/编审台</li><li><b>AI 编审助手</b>：右下角悬浮球可随时提问，也可辅助查阅类目</li></ul>"
  },
  {
    "sel": "#tbDl",
    "title": "下载中心在哪",
    "html": "<p>标题栏右侧的「下载情况」按钮就是<b>下载中心</b>入口，里面有：</p><ul><li>当前任务与逐册进度</li><li>失败 / 中断任务的重试</li><li>历史下载记录（含失败与打包失败清单，可复制后自行到原站下载）</li></ul>"
  },
  {
    "sel": "[data-view=\"xulu\"]",
    "title": "古籍叙录撰写",
    "html": "<p>输入书名（可附著者、版本线索），AI 会联网检索并按模板撰写叙录；可调思考强度，自查后自动修正，并保留历史叙录。</p><p>结果可导出 Word / Markdown；需要先在设置中配置 API。</p>"
  },
  {
    "sel": "[data-view=\"records\"]",
    "title": "编目结果（适配公文书馆）",
    "html": "<p>本机编目记录管理：新增、编辑、删除、导入导出；侧栏「编目结果」右侧标注「公文书馆」，页面显示真实本机条数。阅读器里的编目可直接保存到这里。</p>"
  },
  {
    "sel": "#navOcr",
    "title": "OCR 识别（校勘）",
    "html": "<p>校勘中的 OCR 识别目前仅占位，标注「尚未适配」，点击暂不会进入功能；后续版本开放。</p>"
  },
  {
    "sel": "[data-view=\"seal\"]",
    "title": "小篆检字",
    "html": "<p>按字直查《说文》小篆字形，也可按部首检字；缺字会以红色提示并用楷体显示。</p>"
  },
  {
    "sel": "[data-view=\"jump\"]",
    "title": "快速跳转",
    "html": "<p>常用古籍网站入口，点击后用系统默认浏览器打开。</p>"
  },
  {
    "sel": "[data-view=\"catalog\"][data-tab=\"0\"]",
    "title": "学习编目细则 / 类目表 / 整理手册",
    "html": "<p>「资料」区包含：</p><ul><li><b>学习编目细则</b>：细则全文与章节跳转</li><li><b>学习类目表</b>：按部、类、属查分类体系</li><li><b>学习整理手册</b>：PDF 内嵌翻阅</li></ul>"
  },
  {
    "sel": "[data-view=\"guide\"]",
    "title": "使用介绍与更新日志",
    "html": "<p>「使用介绍」是完整的功能与操作说明，遇到问题先看这里；「更新日志」记录每个版本的新增与修正。</p>"
  },
  {
    "sel": "#sideUserBtn",
    "title": "设置 → API 管理",
    "html": "<p>点侧栏底部用户区 →「设置」→「API 管理」，可添加软件调用的 AI API。</p><p><b>添加步骤：</b></p><ul><li>名称：便于区分，如「DeepSeek 主力」</li><li>服务商 + API Key：填你申请的 Key</li><li>调用模型：可点「刷新列表」读取账号可用模型</li><li>最大输出 tokens、API 地址：一般保持默认即可</li><li>保存后，可在各功能页的「选用 AI」中指定使用</li></ul><span class=\"ob-tip\">API Key 只保存在本机，不会上传；AI 相关功能需要配置 Key 才能使用。</span>"
  }
];

  function readEnabled() {
    try { return localStorage.getItem(K_ENABLED) !== '0'; } catch (e) { return true; }
  }
  function set(key, v) { try { localStorage.setItem(key, v ? '1' : '0'); } catch (e) { } }

  // 版本号：等 app.js 写入 window.__APP_VERSION（最多 3 秒）
  function watchVersion() {
    var el = $('#introVersionText') || $('#introVersion');
    if (!el) return;
    var tries = 0;
    (function tick() {
      var v = '';
      try { v = window.__APP_VERSION || ''; } catch (e) { }
      if (!v) { try { v = document.documentElement.dataset.appVersion || ''; } catch (e) { } }
      if (v) {
        var label = String(v).replace(/^v/i, '');
        el.textContent = 'v' + label;
        return;
      }
      if (tries++ > 30) return;
      setTimeout(tick, 100);
    })();
  }

  // ---------------- 开场 ----------------
  function showIntro() {
    if (!introEl) return;
    introEl.hidden = false;
    introEl.classList.remove('is-out');
    document.documentElement.classList.add('intro-lock');
    try { document.documentElement.removeAttribute('data-intro-default'); } catch (e) { }
    watchVersion();
  }

  function hideIntro(thenGuide) {
    if (!introEl) return;
    introEl.classList.add('is-out');
    document.documentElement.classList.remove('intro-lock');
    setTimeout(function () {
      introEl.hidden = true;
      introEl.classList.remove('is-out');
      if (thenGuide) showOnboard();
    }, 380);
  }

  // ---------------- 新手引导 ----------------
  function showOnboard() {
    if (!onboardEl) return;
    obIndex = 0;
    onboardEl.hidden = false;
    document.documentElement.classList.add('intro-lock');
    renderObStep();
  }

  function hideOnboard() {
    if (!onboardEl) return;
    onboardEl.hidden = true;
    document.documentElement.classList.remove('intro-lock');
    set(K_ONBOARD, true);
    document.querySelectorAll('.onboard-target').forEach(function (el) { el.classList.remove('onboard-target'); });
    var hole = $('#onboardHole');
    if (hole) hole.classList.remove('on');
  }

  function renderObStep() {
    var step = OB_STEPS[obIndex];
    if (!step) return;
    var target = $(step.sel);
    var hole = $('#onboardHole');
    var card = $('#onboardCard');
    if ($('#obTitle')) $('#obTitle').textContent = step.title;
    if ($('#obText')) $('#obText').innerHTML = step.html || '';
    if ($('#obStepNum')) $('#obStepNum').textContent = (obIndex + 1) + ' / ' + OB_STEPS.length;
    if ($('#obPrev')) $('#obPrev').disabled = obIndex === 0;
    if ($('#obNext')) $('#obNext').textContent = obIndex === OB_STEPS.length - 1 ? '开始使用' : '下一步';

    document.querySelectorAll('.onboard-target').forEach(function (el) { el.classList.remove('onboard-target'); });
    if (target && hole) {
      try { target.scrollIntoView({ block: 'nearest' }); } catch (e) { }
      target.classList.add('onboard-target');
      var r = target.getBoundingClientRect();
      var pad = 6;
      hole.style.left = Math.max(6, r.left - pad) + 'px';
      hole.style.top = Math.max(6, r.top - pad) + 'px';
      hole.style.width = Math.min(window.innerWidth - 12, r.width + pad * 2) + 'px';
      hole.style.height = Math.min(window.innerHeight - 12, r.height + pad * 2) + 'px';
      hole.classList.add('on');
      if (card) {
        var cw = 330;
        var left = r.right + 18;
        if (left + cw > window.innerWidth - 16) left = Math.max(16, r.left - cw - 18);
        var cardH = card.offsetHeight || 260;
        var top = Math.min(Math.max(16, r.top - 10), Math.max(16, window.innerHeight - cardH - 20));
        card.style.left = left + 'px';
        card.style.top = top + 'px';
        card.style.transform = 'none';
      }
    } else if (hole) {
      hole.classList.remove('on');
      if (card) { card.style.left = '50%'; card.style.top = '50%'; card.style.transform = 'translate(-50%,-50%)'; }
    }
  }

  // ---------------- 初始化 ----------------
  function init() {
    introEl = $('#introOverlay');
    onboardEl = $('#onboardLayer');

    var enter = $('#introEnter');
    if (enter) enter.addEventListener('click', function () { hideIntro(false); });
    var guide = $('#introGuide');
    if (guide) guide.addEventListener('click', function () { hideIntro(true); });

    if ($('#obNext')) $('#obNext').addEventListener('click', function () {
      if (obIndex >= OB_STEPS.length - 1) return hideOnboard();
      obIndex++; renderObStep();
    });
    if ($('#obPrev')) $('#obPrev').addEventListener('click', function () { if (obIndex > 0) { obIndex--; renderObStep(); } });
    if ($('#obSkip')) $('#obSkip').addEventListener('click', hideOnboard);
    window.addEventListener('resize', function () { if (onboardEl && !onboardEl.hidden) renderObStep(); });

    // V2.2：用户要求每次打开软件都播放开场动画；不再读取「关闭」设置。
    showIntro();

    window.__kansekiIntro = {
      show: function () { showIntro(); },
      onboard: showOnboard,
      enabled: readEnabled
    };
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();