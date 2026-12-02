// ================================================
// core/ai-client.js — 主界面直接读取「API 管理」配置并调用视觉模型
// ================================================
// 设置页/ai-config.js 把配置存在 localStorage：
//   kanseki_ai_profiles_v2 = [{id,name,provider,key,model,endpoint,maxTokens,...}]
//   kanseki_ai_active_v2   = 默认 profile id
// 阅读器只读这些配置，不复制 Key；请求仍经 Rust ai_chat 转发（无 CORS 限制）。
// 视觉消息使用 OpenAI 兼容格式：
//   [{role:'user', content:[{type:'text',text:...},{type:'image_url',image_url:{url:dataURL}}]}]
// 需要模型本身支持图像输入（如 GPT-4o、Qwen-VL 等）；不支持时接口会返回错误。

const K_PROFILES = 'kanseki_ai_profiles_v2';
const K_ACTIVE = 'kanseki_ai_active_v2';
const K_FEATURE = 'kanseki_ai_feature_v2';
const K_KEY = 'kanseki_deepseek_key';
const K_MODEL = 'kanseki_deepseek_model';
const K_ENDPOINT = 'kanseki_deepseek_endpoint';
const K_NAJ_PROFILE = 'kanseki_naj_reader_ai_profile';

function isDesktop() {
  return !!(typeof window !== 'undefined' && window.__TAURI_INTERNALS__
    && typeof window.__TAURI_INTERNALS__.invoke === 'function');
}

function readJson(key) {
  try {
    const s = localStorage.getItem(key);
    return s ? JSON.parse(s) : null;
  } catch (_) { return null; }
}

function normalize(p) {
  if (!p) return null;
  return {
    id: String(p.id || ''),
    name: String(p.name || 'AI'),
    provider: String(p.provider || 'deepseek'),
    key: String(p.key || ''),
    endpoint: String(p.endpoint || 'https://api.deepseek.com/chat/completions'),
    model: String(p.model || 'deepseek-flash'),
    maxTokens: Math.max(256, Number(p.maxTokens) || 8000),
  };
}

export function listAiProfiles() {
  const arr = readJson(K_PROFILES);
  if (Array.isArray(arr) && arr.length) {
    return arr.map(normalize).filter((p) => p && p.key);
  }
  const key = (() => { try { return localStorage.getItem(K_KEY) || ''; } catch (_) { return ''; } })();
  if (!key) return [];
  return [normalize({
    id: 'legacy',
    name: '默认 API',
    key,
    model: (() => { try { return localStorage.getItem(K_MODEL) || 'deepseek-flash'; } catch (_) { return 'deepseek-flash'; } })(),
    endpoint: (() => { try { return localStorage.getItem(K_ENDPOINT) || ''; } catch (_) { return ''; } })(),
  })].filter(Boolean);
}

export function activeAiProfileId() {
  const profiles = listAiProfiles();
  if (!profiles.length) return '';
  let preferred = '';
  try { preferred = localStorage.getItem(K_NAJ_PROFILE) || ''; } catch (_) { /* 忽略 */ }
  if (preferred && profiles.some((p) => p.id === preferred)) return preferred;
  let active = '';
  try { active = localStorage.getItem(K_ACTIVE) || ''; } catch (_) { /* 忽略 */ }
  if (active && profiles.some((p) => p.id === active)) return active;
  const feature = readJson(K_FEATURE) || {};
  for (const f of ['workbench', 'kanseki', 'xulu']) {
    if (feature[f] && profiles.some((p) => p.id === feature[f])) return feature[f];
  }
  return profiles[0].id;
}

export function setReaderAiProfileId(id) {
  try { localStorage.setItem(K_NAJ_PROFILE, String(id || '')); } catch (_) { /* 忽略 */ }
}

export function getAiProfile(id) {
  const profiles = listAiProfiles();
  const selected = id || activeAiProfileId();
  return profiles.find((p) => p.id === selected) || profiles[0] || null;
}

export function aiProfileLabel(profile) {
  if (!profile) return '未配置 AI';
  return profile.name + ' · ' + profile.model;
}

/** 视觉/文本 messages 直通 Rust ai_chat；失败抛出中文错误 */
export async function aiChat(messages, opts = {}) {
  const profile = getAiProfile(opts.profileId);
  if (!profile) throw new Error('尚未配置 AI API。请先在「设置 → API 管理」添加 Key 并选择支持图像输入的模型。');
  if (!profile.key) throw new Error('AI API Key 为空，请到设置中重新填写。');
  const body = {
    api_key: profile.key,
    endpoint: profile.endpoint,
    model: profile.model,
    messages,
    temperature: opts.temperature == null ? 0.1 : opts.temperature,
    max_tokens: opts.maxTokens || Math.min(profile.maxTokens || 8000, 8000),
    timeout_secs: opts.timeoutSecs || 300,
    // 阅读/版式/类目要的是最终结果，不是思维链；显式关闭思考模式
    thinking: false,
  };
  if (isDesktop()) {
    const r = await window.__TAURI_INTERNALS__.invoke('ai_chat', { req: body });
    if (!r || !r.ok) throw new Error((r && r.error) || 'AI 未返回内容');
    if (r.from_reasoning) throw new Error('模型只返回了思维链，未给出最终结果；已自动关闭思考模式，请重试');
    return { ...r, profileName: profile.name, profileModel: profile.model };
  }
  const resp = await fetch(profile.endpoint, {
    method: 'POST',
    headers: { 'Authorization': 'Bearer ' + profile.key, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: profile.model,
      messages,
      stream: false,
      temperature: body.temperature,
      max_tokens: body.max_tokens,
      thinking: { type: 'disabled' },
    }),
  });
  const text = await resp.text();
  if (!resp.ok) throw new Error('AI 请求失败（HTTP ' + resp.status + '）：' + text.slice(0, 300));
  let env;
  try { env = JSON.parse(text); } catch (e) { throw new Error('解析 AI 响应失败：' + e.message); }
  const msg = env && env.choices && env.choices[0] && env.choices[0].message;
  const content = (msg && msg.content) || '';
  if (!content) throw new Error((msg && msg.reasoning_content) ? '模型只返回了思维链，未给出最终结果' : 'AI 返回了空内容');
  return { ok: true, content, model: env.model || profile.model, profileName: profile.name, profileModel: profile.model };
}

/** 构造「一图 + 提示词」的 OpenAI 兼容视觉消息 */
export function visionMessages(dataUrl, prompt) {
  return [{
    role: 'user',
    content: [
      { type: 'text', text: prompt },
      { type: 'image_url', image_url: { url: dataUrl } },
    ],
  }];
}
