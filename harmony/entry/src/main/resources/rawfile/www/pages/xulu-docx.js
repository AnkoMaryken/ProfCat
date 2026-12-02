/* ============================================================
 * xulu-docx.js — 古籍叙録 Word（.docx）导出
 * ------------------------------------------------------------
 * 职责：把「古籍叙録」草稿（draft，结构见开发契约 §6）生成一份
 *       严格按用户模板版式的 .docx（版式规范见契约 §7）。
 *
 * 为什么自己写 ZIP / OOXML：
 *   · 项目要求零新增运行时依赖、离线可用（契约 §0）；
 *   · .docx 本质是「一组 XML + 一个 ZIP 包」，用 store（不压缩）
 *     方式打包即可被 Word / WPS / python-docx 正常打开；
 *   · 唯一必须自己算对的是 CRC32 —— 采用标准多项式 0xEDB88320。
 *
 * 版式（契约 §7）：
 *   A4（11906×16838 twips），页边距 上/下 1440、左/右 1800；
 *   标题 15pt 黑体加粗居中；正文 12pt 宋体（西文 Times New Roman）、
 *   1.5 倍行距（line=360 auto）、首行缩进 480（客觀著録項不缩进）；
 *   小节标题 12pt 黑体加粗（段前 6pt、段后 3pt）；
 *   四小节段首粗体「著者生平：」等；引用來源 / 待核項 10.5pt 宋体；
 *   页脚居中 PAGE 页码域。
 *
 * 对外接口（契约 §4.3）：
 *   window.XuluDocx.buildDocxBytes(draft, opts)  -> Uint8Array
 *   window.XuluDocx.buildDocxBase64(draft, opts) -> string（供 Tauri 保存）
 *   window.XuluDocx.suggestFilename(draft)       -> string
 *   window.XuluDocx.download(draft, opts)        -> void（浏览器兜底）
 * opts（可选）：{ now: Date|string|number } —— 只影响 docProps 时间与文件名
 *   里的日期，便于测试时固定输出。
 *
 * 同时提供 CommonJS 导出：Node 侧生成样例、做自动化校验时 require 即可。
 * ============================================================ */
(function () {
  'use strict';

  /* ============================================================
   * 一、版式常量（twips = 1/20 pt；字号为半磅值 = pt × 2）
   * ============================================================ */
  var FONT_SONG = '宋体';              // 正文中文
  var FONT_HEI = '黑体';               // 标题 / 小节标题 / 附录标题
  var FONT_LATIN = 'Times New Roman';  // 正文西文
  var SZ_TITLE = 30;                   // 15pt：叙録标题
  var SZ_BODY = 24;                    // 12pt：正文、小节标题
  var SZ_SMALL = 21;                   // 10.5pt：引用來源、待核項
  var FIRST_LINE = 480;                // 首行缩进 2 字符（12pt × 2 = 480 twips）
  var LINE_150 = 360;                  // 1.5 倍行距（240 × 1.5）
  var PAGE_W = 11906;                  // A4 宽（twips）
  var PAGE_H = 16838;                  // A4 高（twips）
  var MARGIN_TB = 1440;                // 上下页边距（1 英寸）
  var MARGIN_LR = 1800;                // 左右页边距（1.25 英寸）

  var XML_DECL = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n';
  var NS_W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
  var NS_R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  var REL_TYPE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  var PKG_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';

  /* 四小节：顺序与契约 §7 一致（key 与 XuluPrompts.TEMPLATE.sectionLabels 对齐） */
  var SECTION_ORDER = [
    { key: 'authorLife', label: '著者生平' },
    { key: 'origin', label: '成書原委與内容大要' },
    { key: 'value', label: '學術價值與得失評判' },
    { key: 'editions', label: '版本源流與真偽考辨' }
  ];

  /* ============================================================
   * 二、文本工具（清洗 / 转义 / 拆分 / 日期）
   * ============================================================ */

  /* XML 1.0 不允许的控制字符（保留 \t \n \r 之外的 C0 段与不可见字符） */
  var RE_XML_ILLEGAL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g;

  /* 把任意值收敛成干净字符串：统一换行、去非法控制字符 */
  function cleanText(v) {
    if (v === null || v === undefined) return '';
    return String(v)
      .replace(/\r\n?/g, '\n')
      .replace(RE_XML_ILLEGAL, '');
  }

  /* XML 文本节点转义（& 必须最先替换） */
  function esc(s) {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');
  }

  /* 按行拆分正文：去掉每行首尾空白（含全角空格），丢弃空行。
     AI 常在段落开头带「　　」，这里统一清掉，缩进交给 w:ind 控制。 */
  function splitLines(v) {
    var s = cleanText(v);
    var raw = s.split('\n');
    var out = [];
    for (var i = 0; i < raw.length; i++) {
      var t = raw[i].replace(/^[\s\u3000]+/, '').replace(/[\s\u3000]+$/, '');
      if (t) out.push(t);
    }
    return out;
  }

  /* 去掉正文段首重复的小节标题（有些模型会把「著者生平：」写进正文） */
  function stripLeadingLabel(text, label) {
    var t = String(text || '');
    var full = label + '：';
    if (t.indexOf(full) === 0) return t.slice(full.length).replace(/^[\s\u3000]+/, '');
    var half = label + ':';
    if (t.indexOf(half) === 0) return t.slice(half.length).replace(/^[\s\u3000]+/, '');
    return t;
  }

  function toDate(v) {
    if (v instanceof Date && !isNaN(v.getTime())) return v;
    if (typeof v === 'string' || typeof v === 'number') {
      var d = new Date(v);
      if (!isNaN(d.getTime())) return d;
    }
    return new Date();
  }

  /* ISO 8601（W3CDTF）：2026-10-28T12:00:00Z */
  function isoDateTime(d) {
    return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
  }

  /* 文件名日期：YYYYMMDD */
  function ymd(d) {
    var y = d.getFullYear();
    var m = d.getMonth() + 1;
    var day = d.getDate();
    return '' + y + (m < 10 ? '0' : '') + m + (day < 10 ? '0' : '') + day;
  }

  /* ============================================================
   * 三、段落 / 文本运行构造
   * ============================================================ */

  /* 文本运行属性：
     · 黑体类（标题、小节标题、附录标题）：中英文都用黑体
     · 宋体类（正文）：中文宋体、西文 Times New Roman */
  function rPrHei(size, bold) {
    return '<w:rPr><w:rFonts w:ascii="' + FONT_HEI + '" w:hAnsi="' + FONT_HEI +
      '" w:eastAsia="' + FONT_HEI + '" w:cs="' + FONT_HEI + '"/>' +
      (bold ? '<w:b/><w:bCs/>' : '') +
      '<w:sz w:val="' + size + '"/><w:szCs w:val="' + size + '"/></w:rPr>';
  }

  function rPrSong(size, bold) {
    return '<w:rPr><w:rFonts w:ascii="' + FONT_LATIN + '" w:hAnsi="' + FONT_LATIN +
      '" w:eastAsia="' + FONT_SONG + '" w:cs="' + FONT_LATIN + '"/>' +
      (bold ? '<w:b/><w:bCs/>' : '') +
      '<w:sz w:val="' + size + '"/><w:szCs w:val="' + size + '"/></w:rPr>';
  }

  function runXml(text, rPrXml) {
    return '<w:r>' + rPrXml + '<w:t xml:space="preserve">' + esc(text) + '</w:t></w:r>';
  }

  /* 标题：《書名》叙録，15pt 黑体加粗居中 */
  function pTitle(text) {
    /* pPr 子元素顺序须遵循 OOXML 架构：spacing 在 jc 之前，否则 Word 可能报文档损坏 */
    return '<w:p><w:pPr>' +
      '<w:spacing w:before="0" w:after="240"/>' +
      '<w:jc w:val="center"/>' +
      '</w:pPr>' + runXml(text, rPrHei(SZ_TITLE, true)) + '</w:p>';
  }

  /* 小节标题：12pt 黑体加粗，段前 6pt（120）、段后 3pt（60） */
  function pHeading(text) {
    return '<w:p><w:pPr>' +
      '<w:spacing w:before="120" w:after="60"/>' +
      '</w:pPr>' + runXml(text, rPrHei(SZ_BODY, true)) + '</w:p>';
  }

  /* 正文段落：12pt 宋体、1.5 倍行距；indent=true 时首行缩进 2 字符 */
  function pBodyText(text, indent) {
    return '<w:p><w:pPr><w:spacing w:line="' + LINE_150 + '" w:lineRule="auto"/>' +
      (indent ? '<w:ind w:firstLine="' + FIRST_LINE + '"/>' : '') +
      '</w:pPr>' + runXml(text, rPrSong(SZ_BODY, false)) + '</w:p>';
  }

  /* 四小节的首段：段首粗体「著者生平：」后接正文（同一段） */
  function pSection(label, text) {
    var runs = runXml(label + '：', rPrSong(SZ_BODY, true));
    if (text) runs += runXml(text, rPrSong(SZ_BODY, false));
    return '<w:p><w:pPr><w:spacing w:line="' + LINE_150 + '" w:lineRule="auto"/>' +
      '<w:ind w:firstLine="' + FIRST_LINE + '"/>' +
      '</w:pPr>' + runs + '</w:p>';
  }

  /* 附录条目（引用來源 / 待核項）：10.5pt 宋体 */
  function pSmall(text) {
    return '<w:p><w:pPr><w:spacing w:line="' + LINE_150 + '" w:lineRule="auto"/>' +
      '</w:pPr>' + runXml(text, rPrSong(SZ_SMALL, false)) + '</w:p>';
  }

  /* ============================================================
   * 四、draft -> 正文段落
   * ============================================================ */

  function docTitle(draft) {
    var t = cleanText(draft && draft.title).trim();
    if (t) return t;
    var name = cleanText(draft && draft.input && draft.input.title).trim();
    if (name) {
      name = name.replace(/^[《〈]+/, '').replace(/[》〉]+$/, '');
      return '《' + name + '》叙録';
    }
    return '叙録';
  }

  /* 引用來源：每条「[n] 标题。URL」 */
  function citationLines(draft) {
    var arr = (draft && draft.citations) || [];
    var out = [];
    if (!arr || typeof arr.length !== 'number') return out;
    for (var i = 0; i < arr.length; i++) {
      var c = arr[i] || {};
      var n = c.n === null || c.n === undefined || c.n === '' ? (i + 1) : c.n;
      var title = cleanText(c.title).replace(/^[\s\u3000]+|[\s\u3000]+$/g, '');
      var url = cleanText(c.url).replace(/^[\s\u3000]+|[\s\u3000]+$/g, '');
      if (!title && !url) continue;
      var line = '[' + n + '] ' + (title || '（未題）');
      if (url) {
        if (!/[。.！!？?]$/.test(line)) line += '。';
        line += url;
      }
      out.push(line);
    }
    return out;
  }

  /* 待核項：每条「（n）字段：说明」 */
  function uncertaintyLines(draft) {
    var arr = (draft && draft.uncertainties) || [];
    var out = [];
    if (!arr || typeof arr.length !== 'number') return out;
    for (var i = 0; i < arr.length; i++) {
      var u = arr[i] || {};
      var field = cleanText(u.field).replace(/^[\s\u3000]+|[\s\u3000]+$/g, '');
      var note = cleanText(u.note).replace(/^[\s\u3000]+|[\s\u3000]+$/g, '');
      if (!field && !note) continue;
      out.push('（' + (i + 1) + '）' + (field ? field + '：' : '') + note);
    }
    return out;
  }

  function buildBodyXml(draft) {
    draft = draft || {};
    var out = [];

    /* 1）标题 */
    out.push(pTitle(docTitle(draft)));

    /* 2）一、客觀著録項（不缩进） */
    out.push(pHeading('一、客觀著録項'));
    var recordLines = splitLines(draft.record);
    for (var i = 0; i < recordLines.length; i++) {
      out.push(pBodyText(recordLines[i], false));
    }

    /* 3）二、内容考辨項（四小节，各自首行缩进、段首粗体标签） */
    out.push(pHeading('二、内容考辨項'));
    var sections = draft.sections || {};
    for (var j = 0; j < SECTION_ORDER.length; j++) {
      var key = SECTION_ORDER[j].key;
      var label = SECTION_ORDER[j].label;
      var lines = splitLines(sections[key]);
      if (!lines.length) {
        out.push(pSection(label, ''));
        continue;
      }
      out.push(pSection(label, stripLeadingLabel(lines[0], label)));
      for (var k = 1; k < lines.length; k++) {
        out.push(pBodyText(lines[k], true));
      }
    }

    /* 4）附：引用來源（固定结构，始终输出标题） */
    out.push(pHeading('附：引用來源'));
    var cites = citationLines(draft);
    for (var m = 0; m < cites.length; m++) out.push(pSmall(cites[m]));

    /* 5）附：待核項（仅当 uncertainties 非空） */
    var unc = uncertaintyLines(draft);
    if (unc.length) {
      out.push(pHeading('附：待核項'));
      for (var n = 0; n < unc.length; n++) out.push(pSmall(unc[n]));
    }

    return out.join('');
  }

  /* ============================================================
   * 五、OOXML 包部件
   * ============================================================ */

  function contentTypesXml() {
    return XML_DECL + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
      '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
      '<Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>' +
      '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>' +
      '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>' +
      '</Types>';
  }

  function rootRelsXml() {
    return XML_DECL + '<Relationships xmlns="' + PKG_REL + '">' +
      '<Relationship Id="rId1" Type="' + REL_TYPE + '/officeDocument" Target="word/document.xml"/>' +
      '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>' +
      '<Relationship Id="rId3" Type="' + REL_TYPE + '/extended-properties" Target="docProps/app.xml"/>' +
      '</Relationships>';
  }

  function documentRelsXml() {
    return XML_DECL + '<Relationships xmlns="' + PKG_REL + '">' +
      '<Relationship Id="rId1" Type="' + REL_TYPE + '/styles" Target="styles.xml"/>' +
      '<Relationship Id="rId2" Type="' + REL_TYPE + '/footer" Target="footer1.xml"/>' +
      '</Relationships>';
  }

  /* 页脚自身没有外部关系，但契约 §7 要求存在 [+ rels]，给一个空关系包 */
  function footerRelsXml() {
    return XML_DECL + '<Relationships xmlns="' + PKG_REL + '"></Relationships>';
  }

  function documentXml(bodyXml) {
    return XML_DECL +
      '<w:document xmlns:w="' + NS_W + '" xmlns:r="' + NS_R + '">' +
      '<w:body>' + bodyXml +
      '<w:sectPr>' +
      '<w:footerReference w:type="default" r:id="rId2"/>' +
      '<w:pgSz w:w="' + PAGE_W + '" w:h="' + PAGE_H + '"/>' +
      '<w:pgMar w:top="' + MARGIN_TB + '" w:right="' + MARGIN_LR +
      '" w:bottom="' + MARGIN_TB + '" w:left="' + MARGIN_LR +
      '" w:header="851" w:footer="992" w:gutter="0"/>' +
      '</w:sectPr>' +
      '</w:body></w:document>';
  }

  /* 样式：默认文档字体（宋体 + Times New Roman）、12pt、1.5 倍行距 */
  function stylesXml() {
    return XML_DECL +
      '<w:styles xmlns:w="' + NS_W + '">' +
      '<w:docDefaults>' +
      '<w:rPrDefault><w:rPr>' +
      '<w:rFonts w:ascii="' + FONT_LATIN + '" w:hAnsi="' + FONT_LATIN +
      '" w:eastAsia="' + FONT_SONG + '" w:cs="' + FONT_LATIN + '"/>' +
      '<w:sz w:val="' + SZ_BODY + '"/><w:szCs w:val="' + SZ_BODY + '"/>' +
      '<w:lang w:val="en-US" w:eastAsia="zh-TW" w:bidi="ar-SA"/>' +
      '</w:rPr></w:rPrDefault>' +
      '<w:pPrDefault><w:pPr><w:spacing w:line="' + LINE_150 + '" w:lineRule="auto"/></w:pPr></w:pPrDefault>' +
      '</w:docDefaults>' +
      '<w:style w:type="paragraph" w:default="1" w:styleId="Normal">' +
      '<w:name w:val="Normal"/><w:qFormat/></w:style>' +
      '<w:style w:type="character" w:default="1" w:styleId="DefaultParagraphFont">' +
      '<w:name w:val="Default Paragraph Font"/><w:uiPriority w:val="1"/>' +
      '<w:semiHidden/><w:unhideWhenUsed/></w:style>' +
      '</w:styles>';
  }

  /* 页脚：居中 PAGE 域（10.5pt 宋体） */
  function footerXml() {
    var rPr = rPrSong(SZ_SMALL, false);
    return XML_DECL +
      '<w:ftr xmlns:w="' + NS_W + '" xmlns:r="' + NS_R + '">' +
      '<w:p><w:pPr>' +
      '<w:spacing w:before="0" w:after="0" w:line="240" w:lineRule="auto"/>' +
      '<w:jc w:val="center"/></w:pPr>' +
      '<w:r>' + rPr + '<w:fldChar w:fldCharType="begin"/></w:r>' +
      '<w:r>' + rPr + '<w:instrText xml:space="preserve"> PAGE </w:instrText></w:r>' +
      '<w:r>' + rPr + '<w:fldChar w:fldCharType="separate"/></w:r>' +
      '<w:r>' + rPr + '<w:t>1</w:t></w:r>' +
      '<w:r>' + rPr + '<w:fldChar w:fldCharType="end"/></w:r>' +
      '</w:p></w:ftr>';
  }

  /* core.xml 子元素顺序按 OPC CT_CoreProperties 架构：
     created -> creator -> lastModifiedBy -> modified -> title */
  function coreXml(draft, iso) {
    return XML_DECL +
      '<cp:coreProperties ' +
      'xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" ' +
      'xmlns:dc="http://purl.org/dc/elements/1.1/" ' +
      'xmlns:dcterms="http://purl.org/dc/terms/" ' +
      'xmlns:dcmitype="http://purl.org/dc/dcmitype/" ' +
      'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">' +
      '<dcterms:created xsi:type="dcterms:W3CDTF">' + iso + '</dcterms:created>' +
      '<dc:creator>古籍叙録</dc:creator>' +
      '<cp:lastModifiedBy>古籍叙録</cp:lastModifiedBy>' +
      '<dcterms:modified xsi:type="dcterms:W3CDTF">' + iso + '</dcterms:modified>' +
      '<dc:title>' + esc(docTitle(draft)) + '</dc:title>' +
      '</cp:coreProperties>';
  }

  function appXml() {
    return XML_DECL +
      '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" ' +
      'xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">' +
      /* 子元素顺序按 CT_Properties 架构排列，避免 Word 报「内容有问题」 */
      '<Company>Kanseki</Company>' +
      '<ScaleCrop>false</ScaleCrop>' +
      '<LinksUpToDate>false</LinksUpToDate>' +
      '<SharedDoc>false</SharedDoc>' +
      '<HyperlinksChanged>false</HyperlinksChanged>' +
      '<Application>Kanseki Xulu Docx</Application>' +
      '<AppVersion>1.0</AppVersion>' +
      '<DocSecurity>0</DocSecurity>' +
      '</Properties>';
  }

  function buildParts(draft, now) {
    var iso = isoDateTime(now);
    return [
      { name: '[Content_Types].xml', data: contentTypesXml() },
      { name: '_rels/.rels', data: rootRelsXml() },
      { name: 'docProps/core.xml', data: coreXml(draft, iso) },
      { name: 'docProps/app.xml', data: appXml() },
      { name: 'word/document.xml', data: documentXml(buildBodyXml(draft)) },
      { name: 'word/styles.xml', data: stylesXml() },
      { name: 'word/footer1.xml', data: footerXml() },
      { name: 'word/_rels/document.xml.rels', data: documentRelsXml() },
      { name: 'word/_rels/footer1.xml.rels', data: footerRelsXml() }
    ];
  }

  /* ============================================================
   * 六、ZIP 打包（store 方式 + CRC32）
   * ============================================================ */

  var CRC_TABLE = null;

  function crcTable() {
    if (CRC_TABLE) return CRC_TABLE;
    CRC_TABLE = new Int32Array(256);
    for (var n = 0; n < 256; n++) {
      var c = n;
      for (var k = 0; k < 8; k++) {
        c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      }
      CRC_TABLE[n] = c;
    }
    return CRC_TABLE;
  }

  /* 标准 CRC32（IEEE 802.3，反射多项式 0xEDB88320） */
  function crc32(bytes) {
    var table = crcTable();
    var crc = -1;
    for (var i = 0; i < bytes.length; i++) {
      crc = table[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
    }
    return (crc ^ -1) >>> 0;
  }

  /* UTF-8 编码：优先 TextEncoder（浏览器 / Node 18+），否则手工编码兜底 */
  function utf8Encode(str) {
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(str);
    var s = String(str);
    var out = [];
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i);
      if (c < 0x80) {
        out.push(c);
      } else if (c < 0x800) {
        out.push(0xC0 | (c >> 6), 0x80 | (c & 0x3F));
      } else if (c >= 0xD800 && c <= 0xDBFF) {
        var c2 = s.charCodeAt(++i);
        var cp = 0x10000 + ((c - 0xD800) << 10) + (c2 - 0xDC00);
        out.push(0xF0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3F),
          0x80 | ((cp >> 6) & 0x3F), 0x80 | (cp & 0x3F));
      } else {
        out.push(0xE0 | (c >> 12), 0x80 | ((c >> 6) & 0x3F), 0x80 | (c & 0x3F));
      }
    }
    return new Uint8Array(out);
  }

  /* DOS 时间戳（ZIP 要求 1980 起） */
  function dosDateTime(d) {
    var year = d.getFullYear();
    if (year < 1980) {
      return { date: (1 << 5) | 1, time: 0 };  // 1980-01-01 00:00:00
    }
    var date = ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
    var time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
    return { date: date & 0xFFFF, time: time & 0xFFFF };
  }

  /* 组装 ZIP：全部条目用 store（method 0）；文件名一律 ASCII，仍置 UTF-8 标志位 */
  function buildZip(files, now) {
    var stamp = dosDateTime(now);
    var localChunks = [];
    var centralChunks = [];
    var offset = 0;

    for (var i = 0; i < files.length; i++) {
      var nameBytes = utf8Encode(files[i].name);
      var data = files[i].data;
      if (!(data instanceof Uint8Array)) data = utf8Encode(String(data));
      var crc = crc32(data);

      var local = new Uint8Array(30 + nameBytes.length);
      var lv = new DataView(local.buffer);
      lv.setUint32(0, 0x04034B50, true);       // 本地文件头签名
      lv.setUint16(4, 20, true);               // 解压所需版本 2.0
      lv.setUint16(6, 0x0800, true);           // 通用标志：文件名 UTF-8
      lv.setUint16(8, 0, true);                // 压缩方式 0 = store
      lv.setUint16(10, stamp.time, true);
      lv.setUint16(12, stamp.date, true);
      lv.setUint32(14, crc, true);
      lv.setUint32(18, data.length, true);     // 压缩后大小
      lv.setUint32(22, data.length, true);     // 原始大小
      lv.setUint16(26, nameBytes.length, true);
      lv.setUint16(28, 0, true);               // extra 长度
      local.set(nameBytes, 30);
      localChunks.push(local, data);

      var central = new Uint8Array(46 + nameBytes.length);
      var cv = new DataView(central.buffer);
      cv.setUint32(0, 0x02014B50, true);       // 中央目录签名
      cv.setUint16(4, 20, true);               // 制作版本
      cv.setUint16(6, 20, true);               // 解压所需版本
      cv.setUint16(8, 0x0800, true);
      cv.setUint16(10, 0, true);
      cv.setUint16(12, stamp.time, true);
      cv.setUint16(14, stamp.date, true);
      cv.setUint32(16, crc, true);
      cv.setUint32(20, data.length, true);
      cv.setUint32(24, data.length, true);
      cv.setUint16(28, nameBytes.length, true);
      cv.setUint16(30, 0, true);               // extra 长度
      cv.setUint16(32, 0, true);               // 注释长度
      cv.setUint16(34, 0, true);               // 起始磁盘号
      cv.setUint16(36, 0, true);               // 内部属性
      cv.setUint32(38, 0, true);               // 外部属性
      cv.setUint32(42, offset, true);          // 本地文件头偏移
      central.set(nameBytes, 46);
      centralChunks.push(central);

      offset += local.length + data.length;
    }

    var centralSize = 0;
    for (var c = 0; c < centralChunks.length; c++) centralSize += centralChunks[c].length;

    var end = new Uint8Array(22);
    var ev = new DataView(end.buffer);
    ev.setUint32(0, 0x06054B50, true);         // 目录结束签名
    ev.setUint16(4, 0, true);                  // 当前磁盘号
    ev.setUint16(6, 0, true);                  // 中央目录起始磁盘号
    ev.setUint16(8, files.length, true);       // 本磁盘条目数
    ev.setUint16(10, files.length, true);      // 条目总数
    ev.setUint32(12, centralSize, true);       // 中央目录大小
    ev.setUint32(16, offset, true);            // 中央目录偏移
    ev.setUint16(20, 0, true);                 // 注释长度

    var total = offset + centralSize + end.length;
    var zip = new Uint8Array(total);
    var pos = 0;
    for (var a = 0; a < localChunks.length; a++) {
      zip.set(localChunks[a], pos);
      pos += localChunks[a].length;
    }
    for (var b = 0; b < centralChunks.length; b++) {
      zip.set(centralChunks[b], pos);
      pos += centralChunks[b].length;
    }
    zip.set(end, pos);
    return zip;
  }

  /* ============================================================
   * 七、对外接口
   * ============================================================ */

  function buildDocxBytes(draft, opts) {
    opts = opts || {};
    var now = toDate(opts.now);
    return buildZip(buildParts(draft || {}, now), now);
  }

  /* 浏览器 btoa / Node Buffer 双通道 base64 */
  function toBase64(bytes) {
    if (typeof Buffer !== 'undefined' && typeof Buffer.from === 'function') {
      return Buffer.from(bytes).toString('base64');
    }
    var CHUNK = 0x8000;
    var parts = [];
    for (var i = 0; i < bytes.length; i += CHUNK) {
      parts.push(String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK)));
    }
    return btoa(parts.join(''));
  }

  function buildDocxBase64(draft, opts) {
    return toBase64(buildDocxBytes(draft, opts));
  }

  /* 文件名：《書名》_叙録_YYYYMMDD.docx（去掉 Windows 非法字符与书名号） */
  function suggestFilename(draft, opts) {
    draft = draft || {};
    opts = opts || {};
    var now = toDate(opts.now);
    var raw = cleanText(draft.input && draft.input.title);
    if (!raw) {
      /* 兜底：只有 draft.title（形如「《書名》叙録」）时，去掉书名号与「叙録」后缀 */
      raw = cleanText(draft.title)
        .replace(/[《》〈〉「」『』]/g, '')
        .replace(/(叙録|叙录)$/, '');
    }
    var base = raw
      .replace(/[《》〈〉「」『』]/g, '')
      .replace(/[\\/:*?"<>|]/g, '')
      .replace(/[\r\n\t]/g, '')
      .replace(/[\s\u3000]+/g, '')
      .replace(/[.。]+$/g, '');
    if (!base) base = '叙録';
    if (base.length > 60) base = base.slice(0, 60);
    return base + '_叙録_' + ymd(now) + '.docx';
  }

  /* 浏览器兜底：Blob + <a download>（桌面版应优先走 Rust save_export_bytes） */
  function download(draft, opts) {
    if (typeof document === 'undefined' || typeof Blob === 'undefined') return;
    var bytes = buildDocxBytes(draft, opts);
    var name = suggestFilename(draft, opts);
    var blob = new Blob([bytes], {
      type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
  }

  var api = {
    VERSION: '1.0.0',
    buildDocxBytes: buildDocxBytes,
    buildDocxBase64: buildDocxBase64,
    suggestFilename: suggestFilename,
    download: download
  };

  if (typeof window !== 'undefined') window.XuluDocx = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
