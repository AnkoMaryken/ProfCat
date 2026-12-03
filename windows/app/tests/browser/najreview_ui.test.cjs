// ================================================
// tests/browser/najreview_ui.test.cjs — 公文书馆审校台 UI（不联网）
// ================================================
// 用 __TAURI_INTERNALS__ 桩模拟 naj_fetch / naj_reader_image / save_export_bytes，
// 验证：侧栏入口 → 首页两入口 → 批量/表格导入 → 匹配核对 → 审校台 → 编辑/导出。
const { pathToFileURL } = require('url');
const path = require('path');
const config = require('../../../tests/helpers/config.js');
const FIXTURE = path.resolve(__dirname, '..', 'fixtures', 'najreview_fixture.xlsx');
const FIXTURE14 = path.resolve(__dirname, '..', 'fixtures', 'najreview_template14_filled.xlsx');

(async () => {
  const pw = await import(pathToFileURL(config.playwrightCorePath()).href);
  const chromium = pw.default.chromium || pw.chromium;
  const browser = await chromium.launch(config.launchOptions);
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on('dialog', async (d) => { await d.accept(); });
  page.on('pageerror', e => errors.push('PAGEERROR: ' + e.message));
  page.on('console', m => { if (m.type() === 'error') errors.push('CONSOLE: ' + m.text()); });

  const manifest = { label: '醫壘元戎', sequences: [{ canvases: [
    { '@id': 'https://example/canvas/1', label: '1', width: 1000, height: 1400,
      images: [{ resource: { '@id': 'https://example/img/1.jpg', service: { '@id': 'https://example/iiif/1' } } }] },
    { '@id': 'https://example/canvas/2', label: '2', width: 1000, height: 1400,
      images: [{ resource: { '@id': 'https://example/img/2.jpg', service: { '@id': 'https://example/iiif/2' } } }] },
  ] }] };
  const record = { '@graph': [
    { '@id': 'https://www.digital.archives.go.jp/file/3879332', 'dct:title': '醫壘元戎', 'dct:identifier': '寄贈02349100', 'foaf:name': '王好古（元）', 'dct:abstract': '十二冊。明萬曆二十一年刻本。', 'ead:materialspec': '_:spec1' },
    { '@id': '_:spec1', 'rdfs:label': '資料種別', 'rdf:value': '簿冊' },
  ] };
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="1400"><rect width="1000" height="1400" fill="#f6f1e7"/><text x="500" y="200" text-anchor="middle" font-size="58" font-family="serif">醫壘元戎</text></svg>';
  await page.addInitScript(({ manifest, record, svg }) => {
    window.__imgCalls = [];
    const img = 'data:image/svg+xml;base64,' + btoa(unescape(encodeURIComponent(svg)));
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
      invoke: async (cmd, args) => {
        if (cmd === 'naj_fetch') {
          const u = String(args && args.url || '');
          if (u.includes('manifest.json')) return { status: 200, body: JSON.stringify(manifest) };
          if (/\/file\/\d+\.json/.test(u)) return { status: 200, body: JSON.stringify(record) };
          return { status: 200, body: '<html><head><title>醫壘元戎</title></head><body></body></html>' };
        }
        if (cmd === 'naj_reader_image') { window.__imgCalls.push(String(args && args.url || '')); return { data_url: img, mime: 'image/svg+xml' }; }
        if (cmd === 'save_export_bytes') return 'D:/tmp/' + (args.req && args.req.name || 'out.xlsx');
        if (cmd === 'save_export') return 'D:/tmp/' + (args && args.name || 'out.csv');
        return null;
      },
    };
  }, { manifest, record, svg });

  const results = [];
  const check = (name, cond, extra = '') => results.push((cond ? 'PASS' : 'FAIL') + ' | ' + name + (extra ? ' | ' + extra : ''));

  await page.goto(config.resolveAppUrl('#/najreview'), { waitUntil: 'networkidle', timeout: 30000 });
  await page.waitForTimeout(800);
  if (await page.locator('#introOverlay').isVisible()) await page.click('#introEnter');
  await page.waitForTimeout(300);

  // 1. 入口与首页
  check('侧栏入口存在', (await page.locator('.nav-item[data-view="najreview"]').count()) === 1);
  check('入口文字为「公文书馆编审系统」', /[编編][审審]系統|编审系统/.test((await page.locator('.nav-item[data-view="najreview"]').textContent()) || ''));
  check('入口位于编目系统下方', await page.evaluate(() => {
    const a = document.querySelector('.nav-item[data-view="najdb"]');
    const b = document.querySelector('.nav-item[data-view="najreview"]');
    return !!a && !!b && !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
  }));
  check('首页两个功能入口', (await page.locator('.nrv-feature').count()) === 2);
  check('首页可见', await page.locator('#nrvHome').isVisible());
  check('当前视图激活', (await page.locator('#view-najreview.active').count()) === 1);

  // 2. 批量导入 → 匹配 → 审校
  await page.click('.nrv-feature[data-nrv-mode="batch"]');
  await page.waitForTimeout(250);
  await page.fill('#nrvBatchText', '論語集註大全\t300-0217\thttps://www.digital.archives.go.jp/file/3879332\n醫壘元戎\t300-0217\thttps://www.digital.archives.go.jp/file/3879332');
  await page.waitForTimeout(250);
  check('批量计数为 2', ((await page.locator('#nrvBatchCount').textContent()) || '').includes('2'));
  await page.click('#nrvBatchBuild');
  await page.waitForTimeout(1800);
  check('匹配核对页可见', await page.locator('#nrvMatch').isVisible());
  check('两条匹配行', (await page.locator('.nrv-mrow').count()) === 2);
  check('两条均已匹配', ((await page.locator('#nrvMatchProgressText').textContent()) || '').includes('已匹配 2 / 2'));

  await page.click('#nrvConfirmAll');
  await page.waitForTimeout(1200);
  check('进入审校台', await page.locator('#nrvReview').isVisible());
  check('编审台隐藏 APP 侧栏（沉浸）', await page.evaluate(() => document.getElementById('app').classList.contains('nrv-immersive')));
  check('灵动岛出现编审台选项', await page.locator('#tbIsland').isVisible() && await page.locator('#tbIslandReview').isVisible());
  check('编审台模式下不显示阅读器按钮', await page.locator('#tbIslandReader').isHidden());
  await page.click('#tbIslandHome');
  await page.waitForTimeout(700);
  check('灵动岛可回主页面且保留编审台', (await page.locator('#view-wb.active').count()) === 1 && await page.locator('#tbIslandReview').isVisible());
  await page.click('#tbIslandReview');
  await page.waitForTimeout(700);
  check('灵动岛可切回编审台', await page.locator('#view-najreview.active').count() === 1 && await page.locator('#nrvReview').isVisible());
  check('编审台按钮高亮', (await page.locator('#tbIslandReview.on').count()) === 1);
  check('左侧书目 2 条', (await page.locator('.nrv-book-item').count()) === 2);
  check('书目栏默认收起为序号', (await page.locator('#nrvBooks.is-collapsed').count()) === 1 && (await page.locator('#nrvBooksRail .nrv-rail-no').count()) === 2);
  check('顶栏不再有重复的 AI 类目/标记已审', (await page.locator('#nrvAiCatTop, #nrvMarkReviewed').count()) === 0);
  check('底部编目表可编辑', (await page.locator('#nrvTableBody textarea').count()) === 3);
  check('右上角官方元数据已显示', ((await page.locator('#nrvMetaBody').textContent()) || '').includes('寄贈02349100'));
  await page.waitForTimeout(1800);
  const preloaded = await page.evaluate(() => (window.__imgCalls || []).filter((u) => /!1600,|full\/max/.test(u)).length);
  check('打开后自动预载后续页图像', preloaded >= 2, '已请求 ' + preloaded);
  check('图像已加载', await page.evaluate(() => {
    const img = document.getElementById('nrvImg');
    return !!img && !!img.getAttribute('src') && img.complete && img.naturalWidth > 0;
  }));
  check('AI 悬浮球常驻', await page.locator('#nrvAiBall').isVisible());
  check('书目栏浮于表格上方且不遮挡', await page.evaluate(() => {
    const b = document.getElementById('nrvBooks').getBoundingClientRect();
    const t = document.getElementById('nrvTable').getBoundingClientRect();
    return b.bottom <= t.top + 12 && b.width >= 40;
  }));

  await page.fill('#nrvTableBody textarea[data-nrv-cell="0"]', '論語集註大全（審校）');
  await page.waitForTimeout(200);
  check('编辑后标记已修改', ((await page.locator('#nrvTableDirty').textContent()) || '').includes('已修改'));
  await page.click('#nrvTableMark');
  await page.waitForTimeout(200);
  check('已审计数更新', ((await page.locator('#nrvRvReviewed').textContent()) || '').includes('已审 1'));
  await page.hover('#nrvBooks');
  await page.waitForTimeout(320);
  const hoverBooks = await page.evaluate(() => {
    const b = document.getElementById('nrvBooks');
    return { hover: b.classList.contains('is-hover'), w: b.getBoundingClientRect().width };
  });
  check('书目栏移入自动展开', hoverBooks.hover && hoverBooks.w > 180, JSON.stringify(hoverBooks));
  await page.mouse.move(720, 420);
  await page.waitForTimeout(320);
  check('书目栏移出自动收起', (await page.locator('#nrvBooks.is-hover').count()) === 0);
  await page.click('#nrvMeasureBtn');
  await page.waitForTimeout(200);
  const meas = await page.evaluate(() => {
    const m = document.getElementById('nrvMeasure').getBoundingClientRect();
    const body = document.getElementById('nrvRvBody').getBoundingClientRect();
    return { visible: !document.getElementById('nrvMeasure').hidden, rightGap: Math.round(body.right - m.right), leftGap: Math.round(m.left - body.left) };
  });
  check('测量面板位于右下角', meas.visible && meas.rightGap <= 16 && meas.leftGap > 100, JSON.stringify(meas));
  await page.click('#nrvAiBall');
  await page.waitForTimeout(300);
  check('AI 面板可唤起', await page.locator('#nrvAiPanel').isVisible());
  const aiPos = await page.evaluate(() => {
    const p = document.getElementById('nrvAiPanel').getBoundingClientRect();
    const m = document.getElementById('nrvMeta').getBoundingClientRect();
    const body = document.getElementById('nrvRvBody').getBoundingClientRect();
    return { top: p.top, metaBottom: m.bottom, rightGap: Math.round(body.right - p.right), w: p.width };
  });
  check('AI 面板默认在元数据下方', aiPos.top >= aiPos.metaBottom - 2 && aiPos.w > 250, JSON.stringify(aiPos));
  const aiBefore = await page.locator('#nrvAiPanel').boundingBox();
  await page.mouse.move(aiBefore.x + 50, aiBefore.y + 18);
  await page.mouse.down();
  await page.mouse.move(aiBefore.x - 120, aiBefore.y + 80, { steps: 5 });
  await page.mouse.up();
  await page.waitForTimeout(200);
  const aiAfter = await page.locator('#nrvAiPanel').boundingBox();
  check('AI 面板可自由拖动', Math.abs(aiAfter.x - aiBefore.x) > 20 || Math.abs(aiAfter.y - aiBefore.y) > 20, JSON.stringify({ before: aiBefore, after: aiAfter }));

  // 3. 表格导入（xlsx）识别
  await page.reload({ waitUntil: 'networkidle', timeout: 30000 });
  await page.waitForTimeout(600);
  if (await page.locator('#introOverlay').isVisible()) await page.click('#introEnter');
  await page.waitForTimeout(350);
  await page.click('.nrv-feature[data-nrv-mode="import"]');
  await page.waitForTimeout(250);
  await page.setInputFiles('#nrvFileInput', FIXTURE);
  await page.waitForTimeout(800);
  check('xlsx 配置区出现', await page.locator('#nrvImportConfig').isVisible());
  check('自动识别表头行（第 2 行）', (await page.locator('#nrvHeaderSelect').inputValue()) === '1');
  check('自动识别書名列', (await page.locator('#nrvColTitle').inputValue()) === '2');
  check('自动识别索書號列', (await page.locator('#nrvColCall').inputValue()) === '4');
  check('自动识别館藏 URL 列', (await page.locator('#nrvColUrl').inputValue()) === '5');
  check('数据行 2 条（跳过示例行）', ((await page.locator('#nrvRowCount').textContent()) || '').includes('2'));


  // 4. 14 列编目模板：横向滚动、固定列、列宽拖动、任务保存/恢复
  await page.reload({ waitUntil: 'networkidle', timeout: 30000 });
  await page.waitForTimeout(600);
  if (await page.locator('#introOverlay').isVisible()) await page.click('#introEnter');
  await page.waitForTimeout(300);
  await page.click('.nrv-feature[data-nrv-mode="import"]');
  await page.waitForTimeout(250);
  await page.setInputFiles('#nrvFileInput', FIXTURE14);
  await page.waitForTimeout(900);
  await page.fill('#nrvCategoryInput', '测试分类甲');
  check('14 列表模板识别 2 行', ((await page.locator('#nrvRowCount').textContent()) || '').includes('2'));
  check('14 列表模板识别 14 列表头', (await page.locator('#nrvColTitle option').count()) >= 14);
  await page.click('#nrvBuildEntries');
  await page.waitForTimeout(1500);
  await page.click('#nrvConfirmAll');
  await page.waitForTimeout(1200);
  check('14 列表格渲染 14 列', (await page.locator('#nrvTableHead th').count()) === 14);
  check('14 列表格可横向滚动', await page.evaluate(() => {
    const s = document.getElementById('nrvTableScroll');
    return !!s && s.scrollWidth > s.clientWidth + 100;
  }));
  check('14 列表格底部完整可见', await page.evaluate(() => {
    const t = document.getElementById('nrvTable').getBoundingClientRect();
    const b = document.getElementById('nrvRvBody').getBoundingClientRect();
    return t.bottom <= b.bottom + 1;
  }));
  check('任务分类显示在编审台', ((await page.locator('#nrvTaskCategoryTag').textContent()) || '').includes('测试分类甲'));
  check('默认固定前 2 列', (await page.locator('#nrvFixedCols').inputValue()) === '2' && (await page.locator('#nrvTableHead th.nrv-fixed-col').count()) === 2);
  const widthBefore = await page.evaluate(() => document.querySelector('#nrvTableCols col').style.width);
  const hb = await page.locator('#nrvTableHead th[data-col="0"] .col-resizer').boundingBox();
  await page.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2);
  await page.mouse.down();
  await page.mouse.move(hb.x + hb.width / 2 + 70, hb.y + hb.height / 2, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(400);
  let widthAfter = await page.evaluate(() => document.querySelector('#nrvTableCols col').style.width);
  check('可拖动调整列宽', parseInt(widthAfter, 10) > parseInt(widthBefore, 10) + 30, widthBefore + ' → ' + widthAfter);
  await page.selectOption('#nrvFixedCols', '3');
  await page.waitForTimeout(300);
  check('可固定前 3 列', (await page.locator('#nrvTableHead th.nrv-fixed-col').count()) === 3);
  // 拉到最窄：检查固定列实际宽度与 left 偏移不再错位
  const hb2 = await page.locator('#nrvTableHead th[data-col="0"] .col-resizer').boundingBox();
  await page.mouse.move(hb2.x + hb2.width / 2, hb2.y + hb2.height / 2);
  await page.mouse.down();
  await page.mouse.move(hb2.x + hb2.width / 2 - 260, hb2.y + hb2.height / 2, { steps: 10 });
  await page.mouse.up();
  await page.waitForTimeout(500);
  const narrow = await page.evaluate(() => {
    const ths = [...document.querySelectorAll('#nrvTableHead th[data-col]')].slice(0, 3);
    const tds = [...document.querySelectorAll('#nrvTableBody td[data-col]')].slice(0, 3);
    return {
      th: ths.map(e => ({ w: e.getBoundingClientRect().width, left: parseFloat(e.style.left || '0') })),
      td: tds.map(e => e.getBoundingClientRect().width),
      cols: [...document.querySelectorAll('#nrvTableCols col')].slice(0, 3).map(c => c.style.width),
    };
  });
  widthAfter = narrow.cols[0];
  check('列宽拉至最窄后仍与单元格对齐', Math.abs(narrow.th[0].w - narrow.td[0]) < 2, JSON.stringify(narrow));
  check('最窄列宽固定列偏移无错位',
    Math.abs(narrow.th[1].left - narrow.th[0].w) < 2 &&
    Math.abs(narrow.th[2].left - (narrow.th[0].w + narrow.th[1].w)) < 2,
    JSON.stringify(narrow.th));
  const sticky = await page.evaluate(() => {
    const s = document.getElementById('nrvTableScroll');
    s.scrollLeft = 700;
    const box = s.getBoundingClientRect();
    const rows = [0, 1, 2].map((i) => {
      const th = document.querySelector('#nrvTableHead th[data-col="' + i + '"]').getBoundingClientRect();
      const td = document.querySelector('#nrvTableBody td[data-col="' + i + '"]').getBoundingClientRect();
      return { i, thLeft: th.left, tdLeft: td.left, thW: th.width, tdW: td.width, delta: Math.abs(th.left - td.left), wDelta: Math.abs(th.width - td.width) };
    });
    return { delta: Math.abs(rows[0].thLeft - box.left), scroll: s.scrollLeft, rows };
  });
  check('横向滚动时固定列保持可见', sticky.scroll > 500 && sticky.delta < 3, JSON.stringify(sticky));
  check('固定列表头与单元格逐列对齐', sticky.rows.every((r) => r.delta < 2 && r.wDelta < 2), JSON.stringify(sticky.rows));
  await page.fill('#nrvTableBody textarea[data-nrv-cell="2"]', '醫壘元戎（編審保存測試）');
  await page.click('#nrvSaveNow');
  await page.waitForTimeout(800);
  check('显示已保存状态', ((await page.locator('#nrvSaveState').textContent()) || '').includes('已保存'));

  // 退出后从最近任务快捷进入
  await page.click('#nrvCloseReview');
  await page.waitForTimeout(1200);
  check('编审完成后退出直接回主界面', await page.locator('#nrvHome').isVisible());
  // 完整刷新页面，验证 IndexedDB 持久化（不只是内存状态）
  await page.reload({ waitUntil: 'networkidle', timeout: 30000 });
  await page.waitForTimeout(700);
  if (await page.locator('#introOverlay').isVisible()) await page.click('#introEnter');
  await page.waitForTimeout(700);
  const recentBefore = await page.locator('.nrv-recent-item').count();
  check('最近任务可快捷进入', recentBefore >= 1);
  check('最近任务显示自定义分类', ((await page.locator('.nrv-recent-item').first().textContent()) || '').includes('测试分类甲'));
  await page.locator('.nrv-recent-item').first().click();
  await page.waitForTimeout(1800);
  check('恢复后仍在编审台', await page.locator('#nrvReview').isVisible());
  check('恢复后任务分类仍在', ((await page.locator('#nrvTaskCategoryTag').textContent()) || '').includes('测试分类甲'));
  check('恢复后编目内容仍在', ((await page.locator('#nrvTableBody textarea[data-nrv-cell="2"]').inputValue()) || '').includes('編審保存測試'));
  check('恢复后列宽保持', (await page.evaluate(() => document.querySelector('#nrvTableCols col').style.width)) === widthAfter, widthAfter);
  check('恢复后固定列保持', (await page.locator('#nrvFixedCols').inputValue()) === '3');

  // 删除最近任务
  await page.click('#nrvCloseReview');
  await page.waitForTimeout(1200);
  const beforeDel = await page.locator('.nrv-recent-item').count();
  await page.locator('.nrv-recent-item').first().locator('[data-nrv-recent-del]').click();
  await page.waitForTimeout(600);
  check('最近任务可删除', (await page.locator('.nrv-recent-item').count()) === beforeDel - 1);


  // 6. 批量导入 + 自定义编审表模板
  await page.click('.nrv-feature[data-nrv-mode="batch"]');
  await page.waitForTimeout(250);
  await page.fill('#nrvBatchText', '論語集註大全\t300-0217\thttps://www.digital.archives.go.jp/file/3879332\n醫壘元戎\t300-0217\thttps://www.digital.archives.go.jp/file/3879332');
  await page.fill('#nrvBatchCategory', '模板测试分类');
  await page.setInputFiles('#nrvBatchTemplateInput', FIXTURE14);
  await page.waitForTimeout(800);
  check('批量导入可选择编审表模板', ((await page.locator('#nrvBatchTemplateName').textContent()) || '').includes('14 列'));
  check('模板默认识别第 2 行为标题行', (await page.locator('#nrvBatchTemplateHeader').inputValue()) === '1');
  await page.click('#nrvBatchBuild');
  await page.waitForTimeout(1500);
  check('模板批量书目生成 2 条', (await page.locator('.nrv-mrow').count()) === 2);
  await page.click('#nrvConfirmAll');
  await page.waitForTimeout(1200);
  check('批量导入使用模板 14 列', (await page.locator('#nrvTableHead th').count()) === 14);
  check('模板批量任务分类保留', ((await page.locator('#nrvTaskCategoryTag').textContent()) || '').includes('模板测试分类'));

  check('0 JS 错误', errors.length === 0, errors.slice(0, 4).join('; '));

  let fail = 0;
  for (const r of results) { console.log(r); if (r.startsWith('FAIL')) fail++; }
  console.log('TOTAL | ' + results.length + ' | FAIL ' + fail);
  await browser.close();
  process.exit(fail ? 1 : 0);
})();