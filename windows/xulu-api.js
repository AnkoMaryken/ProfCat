/* ============================================================
 * xulu-api.js — 古籍叙録 DeepSeek 引擎封装（v1.13.0）
 * ------------------------------------------------------------
 * 纯逻辑模块：不碰 DOM、不弹提示、不新增依赖，浏览器与 Node 双端可用。
 *   · 浏览器：window.XuluAPI（xulu.html 按顺序加载）
 *   · Node  ：require('./xulu-api.js')（work/xulu-dev/engine-test.mjs 用 mock fetch 自测）
 *
 * 配置来源：window.KansekiAI.getFeatureConfig('xulu')（ai-config.js，同一套 localStorage key；
 *   旧版 ai-config.js 回退 getConfig()），只使用 provider === 'deepseek' 的配置 ——
 *   Search / Fetch 为 DeepSeek 独有接口。多 API 下请求使用所选 profile 的 key/endpoint/model。
 *
 * 通道与口径：
 *   · chat  ：POST {endpoint}（OpenAI 兼容 /chat/completions），fetch 直连；
 *   · search：POST {base}/v1/tools/search（官方文档：deepseek.com/v1/tools/search）；
 *   · fetch ：POST {base}/v1/tools/fetch；
 *   · 错误文案复用 KansekiAI.friendlyError(status, body)（与 ai.rs 同一套中文口径），
 *     网络错误、超时、取消另给中文提示；失败一律 reject(new Error(可展示文案))。
 *
 * 安全：API Key 只放在单次请求的 Authorization 头里，不落盘、不打印、不缓存。
 * ============================================================ */
(function (root, factory) {
  'use strict';
  var mod = factory();
  if (typeof module === 'object' && module.exports) module.exports = mod;
  if (typeof window !== 'undefined') window.XuluAPI = mod;
  else if (root) root.XuluAPI = mod;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var DEFAULT_ENDPOINT = 'https://api.deepseek.com/chat/completions';
  var DEFAULT_MODEL = 'deepseek-flash';
  var DEFAULT_MAX_TOKENS = 8000;
  var DEFAULT_CHAT_TIMEOUT = 300;   // 秒
  var DEFAULT_TOOLS_TIMEOUT = 90;   // 秒（Search / Fetch）

  /* 成本估算常量（仅展示用；官方现价：Search/Fetch 各 5 元/1000 次成功请求，
     deepseek-flash 高峰价 输入 2 元、输出 8 元 / 百万 tokens） */
  var PRICE = {
    searchPer1000Usd: 0.75,   // 契约口径：$0.75/1000 次（≈ 官方 5 元/1000 次）
    usdToCny: 7.2,
    chatInputPerMTokCny: 2,
    chatOutputPerMTokCny: 8
  };

  /* ---------------- 配置读取 ---------------- */

  function getAI() {
    var w = (typeof window !== 'undefined') ? window : null;
    if (w && w.KansekiAI) return w.KansekiAI;
    if (typeof globalThis !== 'undefined' && globalThis.KansekiAI) return globalThis.KansekiAI;
    return null;
  }

  function readConfig() {
    var ai = getAI();
    var raw = null;
    /* v1.14 多 API：优先读取「古籍叙录」功能选用的配置；
       旧版 ai-config.js（无 getFeatureConfig）回退 getConfig()，保证兼容。 */
    if (ai) {
      try {
        if (typeof ai.getFeatureConfig === 'function') raw = ai.getFeatureConfig('xulu');
      } catch (e) { raw = null; }
      if (!raw && typeof ai.getConfig === 'function') {
        try { raw = ai.getConfig(); } catch (e) { raw = null; }
      }
    }
    raw = (raw && typeof raw === 'object') ? raw : {};

    var profileId = String(raw.profileId || '').trim();
    var profileName = String(raw.profileName || '').trim();
    var provider = String(raw.provider || 'deepseek').trim().toLowerCase() || 'deepseek';
    var key = String(raw.key || '').trim();
    var endpoint = String(raw.endpoint || DEFAULT_ENDPOINT).trim() || DEFAULT_ENDPOINT;
    var model = String(raw.model || DEFAULT_MODEL).trim() || DEFAULT_MODEL;
    var maxTokens = parseInt(raw.maxTokens, 10);
    if (!isFinite(maxTokens) || maxTokens < 256) maxTokens = DEFAULT_MAX_TOKENS;
    var hasKey = ('hasKey' in raw) ? !!raw.hasKey : !!key;
    var desktop = !!raw.desktop;
    if (!desktop && typeof window !== 'undefined' && window.__TAURI_INTERNALS__ &&
      typeof window.__TAURI_INTERNALS__.invoke === 'function') {
      desktop = true;
    }
    var providerName = String(raw.providerName || '').trim();
    if (!providerName) providerName = (provider === 'deepseek') ? 'DeepSeek' : provider;

    return {
      aiLoaded: !!ai,
      profileId: profileId,
      profileName: profileName,
      provider: provider,
      providerName: providerName,
      key: key,
      endpoint: endpoint,
      model: model,
      maxTokens: maxTokens,
      hasKey: hasKey || !!key,
      desktop: desktop
    };
  }

  /* 供 UI 判断能否开始：ok=false 时 reason 可直接展示 */
  function getConfigInfo() {
    var cfg = readConfig();
    var info = {
      ok: false,
      pending: false,
      reason: '',
      profileId: cfg.profileId,
      profileName: cfg.profileName,
      provider: cfg.provider,
      providerName: cfg.providerName,
      model: cfg.model,
      hasKey: cfg.hasKey,
      desktop: cfg.desktop
    };
    if (!cfg.aiLoaded) {
      info.reason = 'AI 配置模块（ai-config.js）未加载，请刷新页面后重试';
      return info;
    }
    if (cfg.provider !== 'deepseek') {
      info.pending = cfg.hasKey;
      info.reason = '古籍叙录需使用 DeepSeek API（搜索/抓取为 DeepSeek 独有），请到设置切换';
      return info;
    }
    if (!cfg.hasKey || !cfg.key) {
      info.reason = '尚未配置 DeepSeek API Key，请先到设置填写';
      return info;
    }
    info.ok = true;
    return info;
  }

  /* 每次调用前复核配置；不满足条件时抛出可直接展示的中文错误 */
  function ensureReady() {
    var cfg = readConfig();
    if (!cfg.aiLoaded) throw new Error('AI 配置模块（ai-config.js）未加载，请刷新页面后重试');
    if (cfg.provider !== 'deepseek') {
      throw new Error('古籍叙录需使用 DeepSeek API（搜索/抓取为 DeepSeek 独有），请到设置切换');
    }
    if (!cfg.key) throw new Error('尚未配置 DeepSeek API Key，请先到设置填写');
    return cfg;
  }

  /* 从聊天端点推导工具接口根：去掉 /chat/completions，补齐 /v1。
     例：https://api.deepseek.com/chat/completions → https://api.deepseek.com/v1
         https://api.deepseek.com/v1/chat/completions → https://api.deepseek.com/v1 */
  function apiBase(endpoint) {
    var t = String(endpoint || DEFAULT_ENDPOINT).trim().replace(/\/+$/, '');
    var i = t.indexOf('/chat/completions');
    if (i >= 0) t = t.slice(0, i);
    t = t.replace(/\/+$/, '');
    if (!t) t = 'https://api.deepseek.com';
    if (!/\/v1$/.test(t)) t += '/v1';
    return t;
  }

  function toolsUrl(endpoint, name) {
    return apiBase(endpoint) + '/tools/' + name;
  }

  /* 聊天端点容错：允许用户把 base、/v1 或完整 /chat/completions 填进设置 */
  function chatEndpoint(endpoint) {
    var t = String(endpoint || DEFAULT_ENDPOINT).trim().replace(/\/+$/, '');
    if (!t) return DEFAULT_ENDPOINT;
    if (/\/chat\/completions$/.test(t)) return t;
    if (/\/v1$/.test(t)) return t + '/chat/completions';
    if (/^https?:\/\/[^\/]+$/i.test(t)) return t + '/chat/completions';
    return t;
  }

  function authHeaders(key) {
    return {
      'Authorization': 'Bearer ' + key,
      'Content-Type': 'application/json'
    };
  }

  /* ---------------- HTTP 错误与请求基础设施 ---------------- */

  function str(v) {
    return v == null ? '' : String(v);
  }

  function toInt(v, fallback) {
    var n = parseInt(v, 10);
    if (!isFinite(n) || n < 0) return fallback || 0;
    return n;
  }

  function apiError(message, status, body) {
    var err = new Error(message);
    err.name = 'ApiError';
    err.status = status;
    if (body !== undefined) err.body = body;
    return err;
  }

  /* 与 ai-config.js friendlyError / ai.rs friendly_error 同一套中文口径 */
  function friendlyError(status, body) {
    var ai = getAI();
    if (ai && typeof ai.friendlyError === 'function') {
      try {
        var mapped = ai.friendlyError(status, body);
        if (mapped) return String(mapped);
      } catch (e) { /* 落到本地兜底 */ }
    }
    var apiMsg = '';
    try {
      var j = JSON.parse(body || '');
      if (j && j.error && j.error.message) apiMsg = String(j.error.message);
    } catch (e) { /* 非 JSON 响应 */ }
    var base;
    if (status === 400) base = '请求格式有误';
    else if (status === 401) base = 'API Key 无效或已过期，请在设置中重新填写';
    else if (status === 402) base = 'DeepSeek 账户余额不足';
    else if (status === 403) base = '该 Key 无权访问此模型';
    else if (status === 404) base = '接口地址不存在（请检查 API 地址设置）';
    else if (status === 422) base = '请求参数不被接受';
    else if (status === 429) base = '请求过于频繁或已达配额上限，请稍后再试';
    else if (status >= 500 && status <= 599) base = 'DeepSeek 服务暂时不可用';
    else base = '请求失败';
    return apiMsg ? (base + '（HTTP ' + status + '）：' + apiMsg) : (base + '（HTTP ' + status + '）');
  }

  /* Search / Fetch 有独立的状态码语义（见官方 Search & Fetch 文档） */
  function httpError(status, body, kind) {
    var message;
    if (kind === 'fetch' && status === 403) {
      message = '抓取被目标站点的安全策略拒绝（HTTP 403），请换用其他资料';
    } else if (kind === 'fetch' && status === 404) {
      message = '无法抓取该网页（HTTP 404）：链接不可用、被站点策略拦截，或页面没有可提取的正文';
    } else if (status === 408) {
      message = '请求超时（HTTP 408）：服务端读取请求超时，请稍后重试';
    } else if (status === 413) {
      message = '请求内容过大（HTTP 413），已超过接口限制';
    } else if (status === 504) {
      message = '服务端下游请求超时（HTTP 504），请稍后重试';
    } else {
      message = friendlyError(status, body);
    }
    return apiError(message, status, body);
  }

  function networkErrorText(err) {
    var msg = String((err && err.message) || err || '');
    if (!msg) return '无法连接 DeepSeek：请检查网络或代理设置';
    if (/Failed to fetch|NetworkError|Load failed|fetch failed/i.test(msg)) {
      return '无法连接 DeepSeek：网络请求失败，请检查网络、代理或跨域设置';
    }
    return '无法连接 DeepSeek：' + msg;
  }

  function textOf(v) {
    if (v == null) return '';
    if (typeof v === 'string') return v;
    if (Array.isArray(v)) {
      return v.map(function (part) {
        if (part && typeof part === 'object') return str(part.text);
        return part == null ? '' : String(part);
      }).join('');
    }
    return String(v);
  }

  /* 统一 POST + JSON 解析：超时用 AbortController；opts.signal 由调用方合并取消。
     成功 resolve 响应 JSON；失败 reject(new Error(中文可展示文案))。 */
  function requestJson(url, payload, headers, opts, defaultTimeoutSecs, kind) {
    opts = opts || {};
    var timeoutSecs = (typeof opts.timeoutSecs === 'number' && opts.timeoutSecs > 0)
      ? opts.timeoutSecs : defaultTimeoutSecs;
    var externalSignal = opts.signal || null;
    var controller = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    var timer = null;
    var timedOut = false;

    function cleanup() {
      if (timer) { clearTimeout(timer); timer = null; }
      if (externalSignal && typeof externalSignal.removeEventListener === 'function') {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    }
    function onExternalAbort() {
      if (controller) {
        try { controller.abort(); } catch (e) { /* 忽略 */ }
      }
    }

    return new Promise(function (resolve, reject) {
      if (externalSignal && externalSignal.aborted) {
        reject(new Error('已取消'));
        return;
      }
      if (controller) {
        if (externalSignal && typeof externalSignal.addEventListener === 'function') {
          externalSignal.addEventListener('abort', onExternalAbort);
        }
        timer = setTimeout(function () {
          timedOut = true;
          try { controller.abort(); } catch (e) { /* 忽略 */ }
        }, Math.max(1, timeoutSecs * 1000));
      }

      var fetchFn = (typeof fetch === 'function') ? fetch : null;
      if (!fetchFn) {
        cleanup();
        reject(new Error('当前环境不支持 fetch，无法访问 DeepSeek API'));
        return;
      }
      var init = {
        method: 'POST',
        headers: headers || {},
        body: JSON.stringify(payload)
      };
      if (controller) init.signal = controller.signal;

      var pending;
      try {
        pending = fetchFn(url, init);
      } catch (syncErr) {
        cleanup();
        reject(new Error(networkErrorText(syncErr)));
        return;
      }
      pending.then(function (resp) {
        var status = (resp && typeof resp.status === 'number') ? resp.status : 0;
        var okFlag = !!(resp && (resp.ok === true ||
          (resp.ok === undefined && status >= 200 && status < 300)));
        return Promise.resolve(resp && typeof resp.text === 'function' ? resp.text() : '').then(function (body) {
          return { ok: okFlag, status: status, body: body };
        });
      }).then(function (r) {
        cleanup();
        if (!r.ok) {
          reject(httpError(r.status, r.body, kind));
          return;
        }
        var env;
        try {
          env = JSON.parse(r.body);
        } catch (e) {
          reject(apiError('解析 DeepSeek 响应失败：返回内容不是合法 JSON', r.status, r.body));
          return;
        }
        resolve(env);
      }, function (err) {
        cleanup();
        if (timedOut) {
          reject(new Error('请求超时（' + timeoutSecs + ' 秒）：DeepSeek 未在预期时间内返回，可稍后重试'));
          return;
        }
        if (externalSignal && externalSignal.aborted) {
          reject(new Error('已取消'));
          return;
        }
        if (err && err.name === 'AbortError') {
          reject(new Error('请求已取消'));
          return;
        }
        if (err && err.name === 'ApiError') {
          reject(err);
          return;
        }
        reject(new Error(networkErrorText(err)));
      });
    });
  }

  /* ---------------- 对话（/chat/completions） ---------------- */

  function normalizeChat(env, fallbackModel) {
    env = env || {};
    var choice = (env.choices && env.choices[0]) || {};
    var msg = choice.message || {};
    var content = textOf(msg.content).trim();
    var finish = String(choice.finish_reason || '');
    var usageRaw = env.usage || {};
    var prompt = toInt(usageRaw.prompt_tokens, 0);
    var completion = toInt(usageRaw.completion_tokens, 0);
    var total = toInt(usageRaw.total_tokens, 0) || (prompt + completion);

    if (!content) {
      var reasoning = String(msg.reasoning_content || '').trim();
      var err;
      if (reasoning) {
        // 思考模式下思维链与正文共享 max_tokens；思考把预算吃光时 content 为空
        err = new Error('模型本次只输出了思维链、未返回最终 JSON（finish_reason=' +
          (finish || '未知') + '，本次输出 ' + completion + ' tokens，思维链约 ' +
          reasoning.length + ' 字）。');
        err.code = 'reasoning_only';
      } else if (finish === 'length') {
        err = new Error('输出被截断：已达 max_tokens 上限（本次输出 ' + completion +
          ' tokens），请调高 maxTokens 或缩短输入后重试');
        err.code = 'length';
      } else {
        err = new Error('DeepSeek 返回了空内容，请重试');
        err.code = 'empty';
      }
      err.finishReason = finish;
      err.usage = { prompt: prompt, completion: completion, total: total };
      throw err;
    }
    return {
      ok: true,
      content: content,
      usage: { prompt: prompt, completion: completion, total: total },
      model: String(env.model || fallbackModel || '')
    };
  }

  function chat(messages, opts) {
    opts = opts || {};
    return Promise.resolve().then(function () {
      var cfg = ensureReady();
      if (!Array.isArray(messages) || !messages.length) throw new Error('没有要发送的内容');
      var temperature = (opts.temperature == null) ? 0.2 : opts.temperature;
      var body = {
        model: cfg.model,
        messages: messages,
        stream: false,
        temperature: temperature
      };
      // 思考模式：默认开启且 effort=high（DeepSeek V4），思维链与正文共享 max_tokens。
      // 不传 maxTokens 时用接口默认（思考模式 64K）；传了也必须在 1..393216 之间。
      var maxTokens = (opts.maxTokens == null) ? 0 : toInt(opts.maxTokens, 0);
      if (maxTokens > 0) body.max_tokens = Math.min(maxTokens, 393216);
      if (opts.thinking === false) body.thinking = { type: 'disabled' };
      else if (opts.thinking && typeof opts.thinking === 'object') body.thinking = opts.thinking;
      if (opts.reasoningEffort) body.reasoning_effort = String(opts.reasoningEffort);
      if (opts.json) body.response_format = { type: 'json_object' };
      return requestJson(chatEndpoint(cfg.endpoint), body, authHeaders(cfg.key), opts,
        DEFAULT_CHAT_TIMEOUT, 'chat').then(function (env) {
        return normalizeChat(env, cfg.model);
      });
    });
  }

  /* ---------------- 官方搜索 / 抓页 ---------------- */

  function normalizeResult(raw) {
    raw = (raw && typeof raw === 'object') ? raw : {};
    var authority = (typeof raw.authority === 'number') ? raw.authority : parseInt(raw.authority, 10);
    if (!isFinite(authority)) authority = -1;
    var rerank = (typeof raw.rerank_score === 'number') ? raw.rerank_score : parseFloat(raw.rerank_score);
    if (!isFinite(rerank) && typeof raw.rerankScore === 'number') rerank = raw.rerankScore;
    if (!isFinite(rerank)) rerank = 0;
    return {
      title: str(raw.title),
      url: str(raw.url),
      snippet: str(raw.snippet),
      summary: str(raw.summary),
      content: str(raw.content),
      siteName: str(raw.site_name != null ? raw.site_name : raw.siteName),
      date: raw.date == null ? '' : str(raw.date),
      authority: authority,
      rerankScore: rerank
    };
  }

  function extractResults(env) {
    if (Array.isArray(env)) return env;
    if (!env || typeof env !== 'object') return [];
    if (Array.isArray(env.results)) return env.results;
    if (env.data && Array.isArray(env.data.results)) return env.data.results;
    if (env.data && Array.isArray(env.data)) return env.data;
    return [];
  }

  function search(query, opts) {
    opts = opts || {};
    return Promise.resolve().then(function () {
      var cfg = ensureReady();
      var q = String(query == null ? '' : query).trim();
      if (!q) throw new Error('检索词为空');
      if (q.length > 128) q = q.slice(0, 128);
      var count = parseInt(opts.count, 10);
      if (!isFinite(count) || count < 1) count = 6;
      if (count > 50) count = 50;
      var body = {
        query: q,
        count: count,
        need_content: opts.needContent !== false
      };
      if (opts.oriQuestion) body.ori_question = String(opts.oriQuestion).slice(0, 128);
      return requestJson(toolsUrl(cfg.endpoint, 'search'), body, authHeaders(cfg.key), opts,
        DEFAULT_TOOLS_TIMEOUT, 'search').then(function (env) {
        return { ok: true, results: extractResults(env).map(normalizeResult), query: q };
      });
    });
  }

  function fetchPage(url, opts) {
    opts = opts || {};
    return Promise.resolve().then(function () {
      var cfg = ensureReady();
      var u = String(url == null ? '' : url).trim();
      if (!u) throw new Error('抓取链接为空');
      if (!/^https?:\/\//i.test(u)) throw new Error('抓取链接必须以 http:// 或 https:// 开头');
      if (u.length > 8192) u = u.slice(0, 8192);
      return requestJson(toolsUrl(cfg.endpoint, 'fetch'), { url: u }, authHeaders(cfg.key), opts,
        DEFAULT_TOOLS_TIMEOUT, 'fetch').then(function (env) {
        var data = (env && env.data && typeof env.data === 'object') ? env.data : (env || {});
        return { ok: true, title: str(data.title), content: str(data.content) };
      });
    });
  }

  /* ---------------- 成本估算（仅展示；标注「估算」） ---------------- */

  function estimateCost(usage) {
    usage = usage || {};
    var promptTokens = toInt(usage.promptTokens, 0);
    var completionTokens = toInt(usage.completionTokens, 0);
    var searchCalls = toInt(usage.searchCalls, 0);
    var fetchCalls = toInt(usage.fetchCalls, 0);

    var chatCny = (promptTokens / 1e6) * PRICE.chatInputPerMTokCny +
      (completionTokens / 1e6) * PRICE.chatOutputPerMTokCny;
    var searchCny = (searchCalls / 1000) * PRICE.searchPer1000Usd * PRICE.usdToCny;
    var fetchCny = (fetchCalls / 1000) * PRICE.searchPer1000Usd * PRICE.usdToCny;
    var cny = chatCny + searchCny + fetchCny;

    return {
      cny: Math.round(cny * 10000) / 10000,
      note: '估算：检索/抓取按 $0.75/1000 次（官方现价 5 元/1000 次）；对话按 deepseek-flash 高峰价 2 元/百万输入、8 元/百万输出；仅供参考，实际费用以 DeepSeek 账单为准。'
    };
  }

  return {
    getConfigInfo: getConfigInfo,
    chat: chat,
    search: search,
    fetchPage: fetchPage,
    estimateCost: estimateCost
  };
});
