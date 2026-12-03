// ================================================
// tests/unit/naj-issues.test.js — 存疑问题导出 HTML 纯逻辑单测
// ================================================
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildIssuesHtml, buildIssueWordHtml, buildIssuePlainText, newIssueId,
} from '../../src/js/core/naj-issues.js';

test('buildIssuesHtml：书名/正文/册名转义，页面与册信息完整', () => {
  const html = buildIssuesHtml('古逸<叢書>', [{
    pageIndex: 5,
    pageNumber: 6,
    volumeId: '591091',
    volumeTitle: '爾雅<3>',
    text: '此处有缺笔 & 墨污\n需核对',
    createdAt: 1700000000000,
  }]);
  assert.match(html, /存疑问题 · 古逸&lt;叢書&gt;/);
  assert.match(html, /第 6 页/);
  assert.match(html, /爾雅&lt;3&gt;/);
  assert.match(html, /此处有缺笔 &amp; 墨污<br>需核对/);
  assert.ok(!html.includes('古逸<叢書>'));
});

test('buildIssuesHtml：只内嵌 data:image 截图，拒绝其它 URL', () => {
  const ok = buildIssuesHtml('书', [{
    pageIndex: 0, pageNumber: 1, text: 'x',
    image: 'data:image/jpeg;base64,AAAA',
  }]);
  assert.match(ok, /<img class="shot" src="data:image\/jpeg;base64,AAAA"/);
  const bad = buildIssuesHtml('书', [{ pageIndex: 0, pageNumber: 1, text: 'x', image: 'https://evil/x.png' }]);
  assert.ok(!bad.includes('<img class="shot"'));
});

test('buildIssuesHtml：空列表仍生成可打开页面', () => {
  const html = buildIssuesHtml('书', []);
  assert.match(html, /共 0 条/);
  assert.match(html, /<\/html>$/);
});

test('newIssueId：非空且不重复', () => {
  const a = newIssueId(), b = newIssueId();
  assert.ok(a && b && a !== b);
});

test('buildIssuesHtml：软件 Logo/名称、提问者/时间/书目/页数/每条复制按钮齐全', () => {
  const logo = 'data:image/png;base64,AAAA';
  const html = buildIssuesHtml('古逸叢書', [{
    pageIndex: 2, pageNumber: 3, volumeTitle: '爾雅',
    asker: '张三', bookTitle: '古逸叢書',
    createdAt: 1700000000000, text: '缺笔', image: 'data:image/jpeg;base64,BBBB',
    sourceUrl: 'https://www.digital.archives.go.jp/item/591091',
  }], { logo, appName: 'Prof.Cat 古典文献学版本', appSub: '内阁文库编目系统 · 存疑问题' });
  assert.match(html, /Prof\.Cat 古典文献学版本/);
  assert.match(html, /内阁文库编目系统 · 存疑问题/);
  assert.match(html, new RegExp(logo));
  assert.match(html, /提问者：张三/);
  assert.match(html, /设问时间：/);
  assert.match(html, /原站链接：/);
  assert.match(html, /https:\/\/www\.digital\.archives\.go\.jp\/item\/591091/);
  assert.match(html, /书目[：:]<\/b>古逸叢書/);
  assert.match(html, /所在页数[：:]<\/b>第 3 页/);
  assert.match(html, /复制本问题/);
  assert.match(html, /class="shot" src="data:image\/jpeg;base64,BBBB"/);
});

test('buildIssueWordHtml / buildIssuePlainText：文字 + 附图可直接进 Word', () => {
  const it = {
    pageIndex: 0, pageNumber: 1, asker: '李四', bookTitle: '某书',
    createdAt: 1700000000000, text: '第一行\n第二行',
    image: 'data:image/png;base64,CCCC',
    sourceUrl: 'https://www.digital.archives.go.jp/item/591091',
  };
  const html = buildIssueWordHtml(it, {});
  for (const k of ['提问者：', '设问时间：', '书目：', '原站链接：', '所在页数：', '问题：', '附图：']) {
    assert.ok(html.includes(k), k);
  }
  assert.match(html, /李四/);
  assert.match(html, /<img src="data:image\/png;base64,CCCC"/);
  const text = buildIssuePlainText(it, {});
  assert.match(text, /提问者：李四/);
  assert.match(text, /书目：某书/);
});
