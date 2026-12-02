import { http } from '@kit.NetworkKit';
import { util } from '@kit.ArkTS';

export interface WebDavRequest {
  method?: string;
  url?: string;
  headers?: Record<string, string>;
  body?: string;
  username?: string;
  password?: string;
}

export interface WebDavResponse {
  status: number;
  headers: Record<string, string>;
  bodyText: string;
}

export interface WebDavCheck {
  ok: boolean;
  message: string;
}

function authHeader(username: string, password: string): string {
  const raw = new util.TextEncoder('utf-8').encodeInto(username + ':' + password);
  return 'Basic ' + new util.Base64Helper().encodeToStringSync(raw);
}

interface EtagHeader {
  etag?: string;
  ETag?: string;
}

function responseHeader(response: http.HttpResponse, name: string): string {
  if (name.toLowerCase() !== 'etag') return '';
  const h = response.header as EtagHeader;
  if (!h) return '';
  return h.etag || h.ETag || '';
}

export class WebDavService {
  static async request(req: WebDavRequest): Promise<WebDavResponse> {
    const url = (req.url || '').trim();
    if (!/^https?:\/\//i.test(url)) throw new Error('WebDAV 地址必须是 http/https');
    const method = (req.method || 'GET').toUpperCase();
    const headers: Record<string, string> = {};
    const src = req.headers || {};
    const keys = Object.keys(src);
    for (let i = 0; i < keys.length; i++) headers[keys[i]] = src[keys[i]];
    if (req.username && req.password) headers['Authorization'] = authHeader(req.username, req.password);
    const request = http.createHttp();
    try {
      const response = await request.request(url, {
        method: method as http.RequestMethod,
        header: headers,
        extraData: req.body === undefined ? undefined : req.body,
        expectDataType: http.HttpDataType.STRING,
        usingCache: false,
        connectTimeout: 20000,
        readTimeout: 30000
      });
      const outHeaders: Record<string, string> = {};
      const etag = responseHeader(response, 'etag');
      if (etag) outHeaders.etag = etag;
      return {
        status: Number(response.responseCode) || 0,
        headers: outHeaders,
        bodyText: typeof response.result === 'string' ? response.result : String(response.result || '')
      };
    } finally {
      request.destroy();
    }
  }

  static async check(url: string, username: string, password: string): Promise<WebDavCheck> {
    try {
      const r = await WebDavService.request({
        method: 'PROPFIND', url,
        headers: {
          'Depth': '0',
          'Content-Type': 'application/xml'
        },
        body: '<?xml version="1.0"?><propfind xmlns="DAV:"><prop><resourcetype/></prop></propfind>',
        username, password
      });
      if (r.status === 207 || (r.status >= 200 && r.status < 300)) {
        return { ok: true, message: '连接正常' };
      }
      if (r.status === 401 || r.status === 403) {
        return { ok: false, message: '认证失败：请检查邮箱与应用密码' };
      }
      return { ok: false, message: 'HTTP ' + r.status };
    } catch (e) {
      return { ok: false, message: String(e) };
    }
  }
}
