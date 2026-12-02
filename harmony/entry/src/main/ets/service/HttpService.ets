import { http } from '@kit.NetworkKit';
import { util } from '@kit.ArkTS';

export interface ByteResponse {
  status: number;
  bytes: ArrayBuffer;
}

export interface JsonResponse {
  status: number;
  text: string;
}

export interface HttpTextResponse {
  status: number;
  body: string;
  bytes: number;
  truncated: boolean;
  url: string;
  attempts: number;
}

const NAJ_HOST = 'www.digital.archives.go.jp';
const KANSEKI_HOST = 'kanji.zinbun.kyoto-u.ac.jp';
const MAX_BODY = 8 * 1024 * 1024;

export class HttpService {
  static isNajUrl(url: string): boolean {
    const u = url.trim();
    if (!u.startsWith('https://' + NAJ_HOST + '/')) return false;
    return true;
  }

  static isKansekiUrl(url: string): boolean {
    const u = url.trim();
    if (!u.startsWith('http://' + KANSEKI_HOST + '/kanseki')) return false;
    return true;
  }

  static isReaderImageUrl(url: string): boolean {
    const u = url.trim();
    return u.startsWith('https://' + NAJ_HOST + '/') &&
      (u.indexOf('/api/content/') >= 0 || u.indexOf('/thumb/') >= 0 || u.indexOf('/img/') >= 0);
  }

  private static textOf(result: string | Object | ArrayBuffer): string {
    if (typeof result === 'string') return result;
    if (result instanceof ArrayBuffer) {
      return new util.TextDecoder('utf-8').decodeToString(new Uint8Array(result));
    }
    return String(result);
  }

  static async getText(url: string, timeoutSecs: number, attempts: number): Promise<HttpTextResponse> {
    const timeoutMs = Math.max(5000, Math.min(120000, timeoutSecs * 1000));
    let lastError = '';
    for (let attempt = 1; attempt <= Math.max(1, attempts); attempt++) {
      const request = http.createHttp();
      try {
        const response = await request.request(url, {
          method: http.RequestMethod.GET,
          connectTimeout: timeoutMs,
          readTimeout: timeoutMs,
          expectDataType: http.HttpDataType.STRING,
          usingCache: false,
          header: {
            'User-Agent': 'Prof.Cat-Harmony/2.0 (tablet)',
            'Accept': 'text/html,application/xhtml+xml,application/json,application/ld+json;q=0.9,*/*;q=0.8'
          }
        });
        const status = Number(response.responseCode) || 0;
        const text = HttpService.textOf(response.result);
        return {
          status,
          body: text.length > MAX_BODY ? text.substring(0, MAX_BODY) : text,
          bytes: text.length,
          truncated: text.length > MAX_BODY,
          url,
          attempts: attempt
        };
      } catch (e) {
        lastError = JSON.stringify(e);
      } finally {
        request.destroy();
      }
      if (attempt < attempts) {
        await new Promise<void>((resolve) => setTimeout(() => resolve(), attempt === 1 ? 350 : 850));
      }
    }
    throw new Error('原站连续 ' + attempts + ' 次未正常响应：' + lastError);
  }

  static async getBytes(url: string, timeoutSecs: number): Promise<ByteResponse> {
    const timeoutMs = Math.max(5000, Math.min(120000, timeoutSecs * 1000));
    const request = http.createHttp();
    try {
      const response = await request.request(url, {
        method: http.RequestMethod.GET,
        connectTimeout: timeoutMs,
        readTimeout: timeoutMs,
        expectDataType: http.HttpDataType.ARRAY_BUFFER,
        usingCache: false,
        header: {
          'User-Agent': 'Prof.Cat-Harmony/2.0 (tablet)',
          'Accept': 'image/*,*/*;q=0.8'
        }
      });
      if (response.result instanceof ArrayBuffer) {
        const out: ByteResponse = { status: Number(response.responseCode) || 0, bytes: response.result };
        return out;
      }
      throw new Error('原站未返回图像数据');
    } finally {
      request.destroy();
    }
  }

  static async requestJson(url: string, method: http.RequestMethod, headers: Record<string, string>, body: string, timeoutSecs: number): Promise<JsonResponse> {
    const timeoutMs = Math.max(5000, Math.min(120000, timeoutSecs * 1000));
    const request = http.createHttp();
    try {
      const response = await request.request(url, {
        method,
        connectTimeout: timeoutMs,
        readTimeout: timeoutMs,
        expectDataType: http.HttpDataType.STRING,
        usingCache: false,
        header: headers,
        extraData: body
      });
      const out: JsonResponse = { status: Number(response.responseCode) || 0, text: HttpService.textOf(response.result) };
      return out;
    } finally {
      request.destroy();
    }
  }

  static mimeOf(buffer: ArrayBuffer): string {
    const b = new Uint8Array(buffer);
    if (b.length >= 3 && b[0] === 0xFF && b[1] === 0xD8) return 'image/jpeg';
    if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E && b[3] === 0x47) return 'image/png';
    if (b.length >= 12 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp';
    if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return 'image/gif';
    return 'image/jpeg';
  }

  static base64(buffer: ArrayBuffer): string {
    return new util.Base64Helper().encodeToStringSync(new Uint8Array(buffer));
  }
}
