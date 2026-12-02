/* ============================================================
 * xulu-prompts.js — 古籍叙録提示词、模板与 JSON 规整（v1.13.0）
 * ------------------------------------------------------------
 * 纯逻辑模块：不碰 DOM、无外部依赖，浏览器与 Node 双端可用。
 *   · 浏览器：window.XuluPrompts（xulu.html 按顺序加载）
 *   · Node  ：require('./xulu-prompts.js')（供 work/xulu-dev/engine-test.mjs）
 *
 * 内容依据用户提供的《古籍叙録撰寫格式參考》：
 *   · 客觀著録項：標準化格式，照録原書文字；
 *   · 内容考辨項：著者生平／成書原委與内容大要／
 *                  學術價值與得失評判／版本源流與真偽考辨；
 *   · 撰寫原則：實證原則、客觀為先、體例統一、術語規範；
 *   · AI 限制：只依據資料與常識、禁止編造、未知寫（待核）／未檢得、
 *              事實句 [n] 溯源、通篇繁體、只輸出 JSON。
 *
 * 提示词分三条流水线（与契约 §6 一致）：
 *   buildPlanMessages   → 5–7 条检索计划（JSON）
 *   buildDraftMessages  → 按模板撰写叙録（JSON）
 *   buildCheckMessages  → 对照证据自查，只报问题、不改正文（JSON）
 * ============================================================ */
(function (root, factory) {
  'use strict';
  var mod = factory();
  if (typeof module === 'object' && module.exports) module.exports = mod;
  if (typeof window !== 'undefined') window.XuluPrompts = mod;
  else if (root) root.XuluPrompts = mod;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /* ---------------- 模板（繁体；docx 与提示词共用） ---------------- */

  var SECTION_KEYS = ['authorLife', 'origin', 'value', 'editions'];

  var RECORD_FORMAT = '《正題名》卷數，（時代）責任者及責任方式。版本。册（函）數。' +
    '行款版式：每半葉○行、行○字，○口，○邊，中縫魚尾下有○字。卷尾題○○。' +
    '序跋：前有○年○○序，後有○年○○跋。批校題跋：（時代）○○批校／題跋。' +
    '藏印：○○印。珍稀程度及存藏情況。';

  var TEMPLATE = {
    title: '古籍叙録撰寫格式參考',
    recordLabel: '客觀著録項',
    recordNote: '此部分遵循《古籍著録規則》的原則，要求照録原書文字，力求準確無誤。',
    recordFormat: RECORD_FORMAT,
    sectionLabels: {
      authorLife: '著者生平',
      origin: '成書原委與内容大要',
      value: '學術價值與得失評判',
      editions: '版本源流與真偽考辨'
    },
    sectionRequirements: {
      authorLife: '考述作者姓名、字號、籍貫、生卒年、仕履、學術淵源及師承。若作者生平不顯，應註明依據。',
      origin: '説明編纂緣起、成書過程、全書體例及主要内容。此部分宜簡明扼要，突出該書的特出之處或重要史料價值，切忌長篇羅列無關緊要之事。',
      value: '評判該書的學術貢獻、史料價值，指出其局限與不足。可吸納前人權威評價，但需註明出處。',
      editions: '若該書版本情況複雜，需梳理其刊刻源流、版本系統及優劣。若作者或内容存在真偽問題，應加以考辨，如《四庫全書總目》常辨一書之偽託。'
    },
    rules: [
      '實證原則：強調「所録之書，必經眼過目」，所有著録信息均應來自第一手目驗，不可僅憑二手目録。',
      '客觀為先：在「叙録」式寫法中，應將重心放在提供客觀的文獻知識上，不宜做過多的主觀評價與價值判斷，除非在某一專題有長期的學術積累。',
      '體例統一：若為叢書或系列叙録，應在凡例中明確界定撰寫體例與側重點，使各篇規格一致。',
      '術語規範：「叙録」「解題」「書志」「提要」等術語可視側重點選用：側重客觀描述的宜稱「叙録」或「書志」，側重内容闡發的宜稱「提要」。'
    ],
    checklist: [
      '題名卷數：是否照録卷端？卷數判斷是否準確？',
      '著者項：時代、姓名、責任方式是否完備？',
      '版本項：刊刻時地、刻書者、版本類型是否準確？',
      '行款版式：行字數、版口、邊欄、魚尾是否記録？',
      '序跋批校：是否揭示重要的序跋、批校、題跋信息？',
      '藏印與館藏：遞藏印記與現藏機構是否著録？',
      '作者生平：是否考述了作者的生平與學術淵源？',
      '成書與内容：是否說明了編纂原委及内容大要？',
      '價值與考辨：是否評判了學術價值，並對真偽、版本源流有所考辨？'
    ],
    /* 文獻記載 / 推斷 的分野（撰写 prompt 与自查 prompt 共用） */
    evidenceNote: '「文獻記載」指【資料】中可直接引用者；「推斷」指由資料或常識推演者，須用「推測」「或即」「疑爲」等措辭並列入 uncertainties。'
  };

  /* AI 撰寫限制（撰写 prompt 必须完整包含） */
  var AI_LIMITS = [
    '只依據【資料】與自身可確證的常識撰寫，禁止編造書名、卷數、年號、年份、人名、地名、藏印、行款、遞藏、批校、序跋等信息。',
    '資料不足或無法確認的內容：客觀著録項寫「（待核）」，内容考辨項寫「未檢得」，並在 uncertainties 中逐條說明；不得用想像填補空白。',
    '所有事實性句子必須在句末用 [n] 標註來源（n 爲【資料】編號）；一句話依據多條資料時寫 [1][3]。',
    '嚴格區分「文獻記載」與「推斷」；推斷性表述須用「推測」「或即」「疑爲」等措辭，並在 uncertainties 說明；引用前人評價須註明出處與資料編號。',
    '一律使用繁體中文（不得輸出簡體字），標點用中文全角符號；引文照録原文。',
    '只輸出一個 JSON 對象：不要 Markdown 代碼圍欄（三個反引號）、不要前後解釋、不要註釋。'
  ];

  /* ---------------- 内部小工具 ---------------- */

  function str(v) {
    return v == null ? '' : String(v);
  }

  function list(v) {
    return Array.isArray(v) ? v : [];
  }

  function sectionLabel(key) {
    return TEMPLATE.sectionLabels[key] || key;
  }

  /* 模板全文：撰写 prompt 的 system 必须原样包含（客觀著録項格式 + 四小节 + 撰写原则） */
  function templateText() {
    var lines = [];
    lines.push('【模板】古籍叙録撰寫格式參考');
    lines.push('');
    lines.push('一、整體結構：客觀著録與内容考辨分開撰寫');
    lines.push('現代權威體例主張，書志應將客觀描述與考證分開撰寫。一篇完整的叙録通常分爲兩大部分：');
    lines.push('· 客觀著録項：以標準化格式記録書名、卷數、著者、版本、行款版式等外部特徵。');
    lines.push('· 内容考辨項：以流暢文字撰寫提要，考述作者生平、成書原委、内容大要、學術價值、版本源流等。');
    lines.push('');
    lines.push('二、客觀著録項：標準化格式（照録原書文字，力求準確無誤）');
    lines.push(TEMPLATE.recordFormat);
    lines.push('説明：' + TEMPLATE.recordNote);
    lines.push('');
    lines.push('三、内容考辨項：提要的撰寫');
    lines.push('此部分即傳統的「叙録」或「提要」，重在「辨章學術，考鏡源流」。劉向所立之義例，至今仍為核心框架：一曰介紹著者生平，二曰説明著書原委及書之大旨，三曰評論書之得失。');
    lines.push('通用結構（四小節，每節均須有實質内容）：');
    SECTION_KEYS.forEach(function (key, i) {
      lines.push((i + 1) + '. ' + sectionLabel(key) + '：' + TEMPLATE.sectionRequirements[key]);
    });
    lines.push('');
    lines.push('四、撰寫原則與注意事項');
    TEMPLATE.rules.forEach(function (rule) {
      lines.push('· ' + rule);
    });
    lines.push('');
    lines.push('五、撰寫檢查清單');
    TEMPLATE.checklist.forEach(function (item, i) {
      lines.push((i + 1) + '. ' + item);
    });
    return lines.join('\n');
  }

  function inputBlock(input) {
    input = input || {};
    function shown(v) {
      var s = str(v).trim();
      return s || '（未提供）';
    }
    return [
      '書名：' + shown(input.title),
      '著者：' + shown(input.author),
      '版本／館藏線索：' + shown(input.edition),
      '其他要求：' + shown(input.notes),
      '叙録用語：' + (str(input.lang) === 't' || !input.lang ? '繁體中文' : str(input.lang))
    ].join('\n');
  }

  function limitsText() {
    return AI_LIMITS.map(function (s, i) { return (i + 1) + '. ' + s; }).join('\n');
  }

  var DRAFT_SCHEMA = [
    '{',
    '  "title": "《書名》叙録",',
    '  "record": "客觀著録項（一段，按標準格式；未知處寫（待核））",',
    '  "sections": { "authorLife": "…", "origin": "…", "value": "…", "editions": "…" },',
    '  "citations": [ { "n": 1, "title": "資料標題", "url": "https://…" } ],',
    '  "uncertainties": [ { "field": "版本", "note": "…" } ],',
    '  "note": "可選：撰寫說明/按語"',
    '}'
  ].join('\n');

  /* ---------------- ① 检索计划 ---------------- */

  function buildPlanMessages(input) {
    var system = [
      '你是中國古籍版本目録學專家，擅長爲古籍撰寫叙録、書志與提要，熟悉《四庫全書總目》《中國古籍善本書目》等體例。',
      '任務：根據用戶提供的古籍信息，制訂一份 DeepSeek 網頁檢索計劃，爲撰寫古籍叙録收集證據。',
      '',
      '要求：',
      '1. 只輸出 JSON，不要任何解釋文字、不要 Markdown 代碼圍欄。',
      '2. 輸出格式：{"queries":[{"q":"檢索詞","purpose":"用途"}],"scope":"檢索範圍說明"}',
      '3. 產出 5–7 條檢索詞，覆蓋以下方面：',
      '   · 書名＋著者（含異名、別稱、字號）；',
      '   · 版本／刊刻／藏地（刻本、抄本、活字本、館藏機構）；',
      '   · 内容提要／四庫提要／書志／解題；',
      '   · 遞藏／藏印／館藏目録；',
      '   · 學術評價／研究論文／書評；',
      '   · 同名書消歧（不同著者的同名著作）。',
      '4. 每條 query 不超過 80 字；可適當使用 site: 限定（如 site:hanjihebi.sdu.edu.cn、site:ctext.org、site:archive.org），但不要過度依賴。',
      '5. 檢索詞用繁體或簡體均可，但書名、人名、機構名要準確；可組合 "" 精確短語與 - 排除詞。',
      '6. 「scope」用一句話說明本次檢索的範圍與預期（如「以日本藏本與《四庫全書總目》著録爲主」）。'
    ].join('\n');

    var user = [
      '【古籍信息】',
      inputBlock(input),
      '',
      '【任務】請制訂 5–7 條檢索計劃，只輸出 JSON。'
    ].join('\n');

    return [
      { role: 'system', content: system },
      { role: 'user', content: user }
    ];
  }

  /* ---------------- ② 撰写叙録 ---------------- */

  function draftSystem() {
    return [
      '你是中國古典文獻學與古籍版本目録學專家，長期從事善本書志、叙録與提要的撰寫，熟悉《古籍著録規則》《四庫全書總目》《中國古籍善本書目》以及哈佛燕京圖書館善本書志的體例。',
      '任務：依據用戶提供的古籍信息與編號【資料】，撰寫一篇完整的古籍叙録，並嚴格按下述模板與輸出格式返回 JSON。',
      '',
      templateText(),
      '',
      '【AI 撰寫限制（必須逐條遵守）】',
      limitsText(),
      '',
      '【輸出 JSON Schema】',
      DRAFT_SCHEMA,
      '',
      '【字數要求】客觀著録項 150–400 字；四小節合計 2000–5000 字。資料不足時可短，但不得湊字數、不得重複堆砌。',
      '【輸出】只輸出上述 JSON 對象本身，第一個字符即「{」，最後一個字符即「}」。'
    ].join('\n');
  }

  function buildDraftMessages(input, sources) {
    input = input || {};
    sources = list(sources);
    var evidence = buildEvidencePack(sources);
    var user = [
      '【古籍信息】',
      inputBlock(input),
      '',
      '【資料】（共 ' + sources.length + ' 條；編號 [n] 與 citations.n 對應）',
      evidence || '（本次未取得任何網絡資料。請僅依據輸入信息與可確證的常識撰寫，未知一律標「（待核）」或「未檢得」，不得編造。）',
      '',
      '【任務】請按模板撰寫叙録，只輸出 JSON。',
      '要點：客觀著録項爲一段（150–400 字）；四小節鍵名固定爲 authorLife / origin / value / editions；事實句以 [n] 標註來源；未知寫（待核）或未檢得；citations 與 uncertainties 按需列出；通篇繁體中文。'
    ].join('\n');

    return [
      { role: 'system', content: draftSystem() },
      { role: 'user', content: user }
    ];
  }

  /* ---------------- ③ 自查（只报问题、不改正文） ---------------- */

  function checkSystem() {
    return [
      '你是資深古籍編目審校專家，負責核對「叙録」草稿與檢索資料是否一致。',
      '任務：逐項核對草稿中的數字、卷數、册數、行字數、年號、年份、人名、地名、藏印、版本描述（刊刻時地、刻書者、版本類型）、序跋批校、遞藏與引用編號是否與【資料】相符。',
      '',
      '規則：',
      '1. 只指出問題，不得改寫、重寫、補充或刪改正文，不得輸出修訂稿。',
      '2. 只依據【資料】判斷；資料未涉及的內容標爲 warn（存疑／待核），不要臆斷。',
      '3. 與資料明確矛盾、或明顯自相矛盾者標 error；資料缺失、證據不足者標 warn。',
      '4. 檢查 [n] 引用編號是否存在、是否指向實際資料；正文事實若無 [n] 支撐，記 warn。',
      '5. 只輸出一個 JSON 對象，不要 Markdown 代碼圍欄、不要任何解釋文字。',
      '',
      '【輸出 JSON Schema】',
      '{"issues":[{"field":"sections.value","severity":"error|warn","message":"問題描述","evidence":"依據（引【資料 n】原文或說明）"}],"unresolved":["無法核實的事項"]}',
      'field 取值：title / record / sections.authorLife / sections.origin / sections.value / sections.editions / citations / uncertainties。',
      'severity 只允許 error 或 warn。'
    ].join('\n');
  }

  function buildCheckMessages(draft, sources) {
    draft = draft || {};
    var rawSections = (draft.sections && typeof draft.sections === 'object') ? draft.sections : {};
    var brief = {
      title: str(draft.title),
      record: str(draft.record),
      sections: {},
      citations: list(draft.citations),
      uncertainties: list(draft.uncertainties)
    };
    SECTION_KEYS.forEach(function (key) {
      brief.sections[key] = str(rawSections[key]);
    });
    var evidence = buildEvidencePack(list(sources));
    var user = [
      '【待核對的叙録草稿】',
      JSON.stringify(brief, null, 2),
      '',
      '【資料】',
      evidence || '（無資料）',
      '',
      '請逐項核對後只輸出 JSON（issues / unresolved）。'
    ].join('\n');
    return [
      { role: 'system', content: checkSystem() },
      { role: 'user', content: user }
    ];
  }

  /* ---------------- ④ 修正（自查后：修正明显错误，只留待核） ---------------- */

  function fixSystem() {
    return [
      '你是資深古籍編目審校專家。現在根據【自查問題】修正叙録草稿中**有明確依據的明顯錯誤**。',
      '',
      '修正範圍（只改這些）：',
      '1. 與【資料】明確矛盾的數字、卷數、册數、行字數、年號、年份、人名、地名、藏印、版本描述；',
      '2. 引用編號 [n] 錯配、正文與 citations 不一致；',
      '3. 正文自相矛盾、明顯筆誤（如人名前後不一、卷數前後不一）。',
      '',
      '硬性規則：',
      '1. 不得新增【資料】未支持的事實；不得爲了「看起來完整」而補寫未知信息。',
      '2. 無法確證、但必須保留的表述，移入 uncertainties 並說明原因（寫「待核」）。',
      '3. 保持模板結構：record 一段；sections 四鍵 authorLife / origin / value / editions；通篇繁體中文。',
      '4. 不要解釋修改過程；只輸出一個 JSON 對象，不要 Markdown 代碼圍欄。',
      '',
      '【輸出 JSON Schema】',
      '{"title":"《書名》叙録","record":"...","sections":{"authorLife":"...","origin":"...","value":"...","editions":"..."},"citations":[{"n":1,"title":"...","url":"..."}],"uncertainties":[{"field":"...","note":"..."}],"fixed":[{"field":"sections.value","from":"...","to":"...","reason":"..."}],"note":"..."}'
    ].join('\n');
  }

  function buildFixMessages(draft, issues, sources) {
    draft = draft || {};
    var rawSections = (draft.sections && typeof draft.sections === 'object') ? draft.sections : {};
    var brief = {
      title: str(draft.title),
      record: str(draft.record),
      sections: {},
      citations: list(draft.citations),
      uncertainties: list(draft.uncertainties)
    };
    SECTION_KEYS.forEach(function (key) { brief.sections[key] = str(rawSections[key]); });
    var issueList = list(issues).map(function (it) {
      return {
        field: str(it && it.field),
        severity: str(it && it.severity) || 'warn',
        message: str(it && it.message),
        evidence: str(it && it.evidence)
      };
    });
    var evidence = buildEvidencePack(list(sources));
    var user = [
      '【自查問題】',
      JSON.stringify(issueList, null, 2),
      '',
      '【待修正的叙録草稿】',
      JSON.stringify(brief, null, 2),
      '',
      '【資料】',
      evidence || '（無資料）',
      '',
      '請只修正有明確依據的明顯錯誤，其餘保持原樣；無法確證的移入 uncertainties。只輸出 JSON（含 fixed 數組）。'
    ].join('\n');
    return [
      { role: 'system', content: fixSystem() },
      { role: 'user', content: user }
    ];
  }

  /* ---------------- JSON 解析与规整 ---------------- */

  /* 容错解析：去 BOM、去 JSON 代码围栏、截取首个 { 到末个 }。失败返回 null。 */
  function parseJson(text) {
    if (text && typeof text === 'object' && !Array.isArray(text)) return text;
    var s = str(text).replace(/^\uFEFF/, '').trim();
    if (!s) return null;
    var fence = /^```[a-zA-Z0-9_-]*\s*([\s\S]*?)\s*```$/.exec(s);
    if (fence) s = fence[1].trim();
    var start = s.indexOf('{');
    var end = s.lastIndexOf('}');
    if (start >= 0 && end > start) s = s.slice(start, end + 1);
    try {
      var v = JSON.parse(s);
      if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
      return v;
    } catch (e) {
      return null;
    }
  }

  function normCitation(item, index) {
    if (item == null) return null;
    if (typeof item === 'string') {
      var only = item.trim();
      return only ? { n: index + 1, title: only, url: '' } : null;
    }
    if (typeof item !== 'object') return null;
    var n = parseInt(item.n, 10);
    if (!isFinite(n) || n <= 0) n = index + 1;
    var title = str(item.title || item.name || '').trim();
    var url = str(item.url || item.link || '').trim();
    if (!title && !url) return null;
    return { n: n, title: title, url: url };
  }

  function normUncertainty(item) {
    if (item == null) return null;
    if (typeof item === 'string') {
      var only = item.trim();
      return only ? { field: '', note: only } : null;
    }
    if (typeof item !== 'object') return null;
    var field = str(item.field || item.item || '').trim();
    var note = str(item.note || item.message || item.desc || '').trim();
    if (!field && !note) return null;
    return { field: field, note: note };
  }

  function normIssue(item) {
    if (item == null) return null;
    if (typeof item === 'string') {
      var only = item.trim();
      return only ? { field: '', severity: 'warn', message: only, evidence: '' } : null;
    }
    if (typeof item !== 'object') return null;
    var severity = str(item.severity || '').toLowerCase();
    if (severity !== 'error' && severity !== 'warn') severity = 'warn';
    var message = str(item.message || item.msg || '').trim();
    if (!message) return null;
    return {
      field: str(item.field || '').trim(),
      severity: severity,
      message: message,
      evidence: str(item.evidence || '').trim()
    };
  }

  /* 补齐缺字段、数组化；兼容中文键名（如 sections['著者生平']）。 */
  function normalizeDraft(raw) {
    raw = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
    var rawSections = (raw.sections && typeof raw.sections === 'object' && !Array.isArray(raw.sections))
      ? raw.sections : {};
    var sections = {};
    SECTION_KEYS.forEach(function (key) {
      var value = rawSections[key];
      if (value == null) value = rawSections[sectionLabel(key)];
      sections[key] = str(value).trim();
    });

    var citations = [];
    list(raw.citations).forEach(function (item, i) {
      var c = normCitation(item, i);
      if (c) citations.push(c);
    });
    var uncertainties = [];
    list(raw.uncertainties).forEach(function (item) {
      var u = normUncertainty(item);
      if (u) uncertainties.push(u);
    });
    var issues = [];
    list(raw.issues).forEach(function (item) {
      var it = normIssue(item);
      if (it) issues.push(it);
    });

    return {
      title: str(raw.title).trim(),
      record: str(raw.record).trim(),
      sections: sections,
      citations: citations,
      uncertainties: uncertainties,
      issues: issues,
      note: str(raw.note).trim()
    };
  }

  /* 证据包：编号 [n] 的资料清单，供 draft / check 使用。
     content 超过 maxCharsPerSource 字则截断并标注「以下略」。 */
  function buildEvidencePack(sources, maxCharsPerSource) {
    var limit = (typeof maxCharsPerSource === 'number' && maxCharsPerSource > 0)
      ? Math.floor(maxCharsPerSource) : 3500;
    var blocks = [];
    list(sources).forEach(function (src, index) {
      if (!src || typeof src !== 'object') return;
      var n = parseInt(src.n, 10);
      if (!isFinite(n) || n <= 0) n = index + 1;
      var lines = ['【資料 ' + n + '】'];
      lines.push('標題：' + (str(src.title).trim() || '（無標題）'));
      var siteName = str(src.siteName).trim();
      if (siteName) lines.push('站點：' + siteName);
      var date = str(src.date).trim();
      if (date) lines.push('日期：' + date);
      var authority = (typeof src.authority === 'number') ? src.authority : parseInt(src.authority, 10);
      if (isFinite(authority)) lines.push('權威度：' + authority + '（0–4，≥3 極權威，-1 未知）');
      var rerank = (typeof src.rerankScore === 'number') ? src.rerankScore : parseFloat(src.rerankScore);
      if (isFinite(rerank)) lines.push('排序分：' + rerank + '（0–3）');
      var url = str(src.url).trim();
      if (url) lines.push('鏈接：' + url);
      var summary = str(src.summary).trim() || str(src.snippet).trim();
      if (summary) lines.push('摘要：' + summary);
      var content = str(src.content).trim();
      if (content) {
        if (content.length > limit) {
          content = content.slice(0, limit) + '\n……（正文過長，以下略）';
        }
        lines.push('正文：');
        lines.push(content);
      } else {
        lines.push('正文：（未取得，僅據摘要）');
      }
      blocks.push(lines.join('\n'));
    });
    return blocks.join('\n\n');
  }

  return {
    TEMPLATE: TEMPLATE,
    SECTION_KEYS: SECTION_KEYS,
    buildPlanMessages: buildPlanMessages,
    buildDraftMessages: buildDraftMessages,
    buildCheckMessages: buildCheckMessages,
    buildFixMessages: buildFixMessages,
    parseJson: parseJson,
    normalizeDraft: normalizeDraft,
    buildEvidencePack: buildEvidencePack
  };
});
