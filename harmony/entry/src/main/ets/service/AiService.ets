import { http } from '@kit.NetworkKit';
import { HttpService } from './HttpService';

export interface ChatMessage {
  role?: string;
  content?: Object | string;
}

export interface AiChatRequest {
  api_key?: string;
  endpoint?: string;
  model?: string;
  messages?: ChatMessage[];
  temperature?: number;
  max_tokens?: number;
  timeout_secs?: number;
  thinking?: boolean;
}

interface Payload {
  model: string;
  messages: ChatMessage[];
  stream: boolean;
  temperature: number;
  max_tokens: number;
  thinking: ThinkingOption;
}

interface ThinkingOption {
  type: string;
}

interface ChoiceMessage {
  content?: string;
  reasoning_content?: string;
}

interface Choice {
  message?: ChoiceMessage;
  finish_reason?: string;
}

interface Usage {
  prompt_tokens?: number;
  completion_tokens?: number;
  reasoning_tokens?: number;
  total_tokens?: number;
}

interface Envelope {
  choices?: Choice[];
  model?: string;
  usage?: Usage;
}

interface ModelRow {
  id?: string;
}

interface ModelsEnvelope {
  data?: ModelRow[];
}

export interface AiChatResult {
  ok: boolean;
  content: string;
  error: string;
  model: string;
  finish_reason: string;
  prompt_tokens: number;
  completion_tokens: number;
  reasoning_tokens: number;
  total_tokens: number;
  from_reasoning: boolean;
}

export interface AiCheckResult {
  ok: boolean;
  message: string;
  model: string;
}

export interface AiModelsResult {
  ok: boolean;
  models: string[];
  error: string;
}

function num(v: number | undefined): number {
  return v === undefined ? 0 : v;
}

export class AiService {
  private static endpoint(req: AiChatRequest): string {
    const e = (req.endpoint || '').trim();
    return e || 'https://api.deepseek.com/chat/completions';
  }

  private static headers(req: AiChatRequest): Record<string, string> {
    const h: Record<string, string> = {
      'Content-Type': 'application/json',
      'Accept': 'application/json'
    };
    h['Authorization'] = 'Bearer ' + (req.api_key || '');
    return h;
  }

  static async chat(req: AiChatRequest): Promise<AiChatResult> {
    const key = (req.api_key || '').trim();
    if (!key) {
      return {
        ok: false, content: '', error: '尚未填写 AI API Key', model: req.model || '',
        finish_reason: '', prompt_tokens: 0, completion_tokens: 0, reasoning_tokens: 0,
        total_tokens: 0, from_reasoning: false
      };
    }
    const payload: Payload = {
      model: req.model || 'deepseek-chat',
      messages: req.messages || [],
      stream: false,
      temperature: req.temperature === undefined ? 0.1 : req.temperature,
      max_tokens: req.max_tokens === undefined ? 4000 : req.max_tokens,
      thinking: { type: req.thinking === false ? 'disabled' : 'enabled' }
    };
    const r = await HttpService.requestJson(
      AiService.endpoint(req),
      http.RequestMethod.POST,
      AiService.headers(req),
      JSON.stringify(payload),
      req.timeout_secs === undefined ? 300 : req.timeout_secs
    );
    if (r.status < 200 || r.status >= 300) {
      return {
        ok: false, content: '', error: 'AI 请求失败（HTTP ' + r.status + '）：' + r.text.substring(0, 300),
        model: req.model || '', finish_reason: '', prompt_tokens: 0, completion_tokens: 0,
        reasoning_tokens: 0, total_tokens: 0, from_reasoning: false
      };
    }
    let env: Envelope;
    try {
      env = JSON.parse(r.text) as Envelope;
    } catch (e) {
      return {
        ok: false, content: '', error: '解析 AI 响应失败：' + String(e), model: req.model || '',
        finish_reason: '', prompt_tokens: 0, completion_tokens: 0, reasoning_tokens: 0,
        total_tokens: 0, from_reasoning: false
      };
    }
    const choices = env.choices || [];
    const first = choices.length > 0 ? choices[0] : undefined;
    const msg = first && first.message ? first.message : undefined;
    const content = msg && msg.content ? msg.content : '';
    const reasoning = msg && msg.reasoning_content ? msg.reasoning_content : '';
    const usage = env.usage;
    return {
      ok: content.length > 0,
      content: content,
      error: content.length > 0 ? '' : (reasoning.length > 0 ? '模型只返回了思维链，未给出最终结果' : 'AI 返回了空内容'),
      model: env.model || req.model || '',
      finish_reason: first && first.finish_reason ? first.finish_reason : '',
      prompt_tokens: num(usage && usage.prompt_tokens),
      completion_tokens: num(usage && usage.completion_tokens),
      reasoning_tokens: num(usage && usage.reasoning_tokens),
      total_tokens: num(usage && usage.total_tokens),
      from_reasoning: content.length === 0 && reasoning.length > 0
    };
  }

  static async check(req: AiChatRequest): Promise<AiCheckResult> {
    const r = await AiService.chat({
      api_key: req.api_key, endpoint: req.endpoint, model: req.model,
      messages: [{ role: 'user', content: 'ping' }],
      temperature: 0, max_tokens: 512, timeout_secs: 60, thinking: false
    });
    return {
      ok: r.ok,
      message: r.ok ? '连接正常（模型 ' + r.model + '）' : r.error,
      model: r.model
    };
  }

  static async models(req: AiChatRequest): Promise<AiModelsResult> {
    const key = (req.api_key || '').trim();
    if (!key) return { ok: false, models: [], error: '尚未填写 AI API Key' };
    let url = AiService.endpoint(req);
    const cut = url.indexOf('/chat/completions');
    url = cut >= 0 ? url.substring(0, cut) + '/models' : url.replace(/\/+$/, '') + '/models';
    const h: Record<string, string> = {
      'Accept': 'application/json',
      'Authorization': 'Bearer ' + key
    };
    const r = await HttpService.requestJson(url, http.RequestMethod.GET, h, '', 60);
    if (r.status < 200 || r.status >= 300) {
      return { ok: false, models: [], error: '获取模型失败（HTTP ' + r.status + '）：' + r.text.substring(0, 200) };
    }
    try {
      const env = JSON.parse(r.text) as ModelsEnvelope;
      const rows = env.data || [];
      const out: string[] = [];
      for (let i = 0; i < rows.length; i++) {
        const id = rows[i].id || '';
        if (id) out.push(id);
      }
      return { ok: true, models: out, error: '' };
    } catch (e) {
      return { ok: false, models: [], error: '解析模型列表失败：' + String(e) };
    }
  }
}
