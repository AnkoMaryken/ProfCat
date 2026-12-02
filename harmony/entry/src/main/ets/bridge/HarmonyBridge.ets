import { HttpService } from '../service/HttpService';
import { AiChatRequest, AiService } from '../service/AiService';
import { ExportService } from '../service/ExportService';
import { ShellService } from '../service/ShellService';
import { WebDavService } from '../service/WebDavService';
import { common } from '@kit.AbilityKit';
import { util } from '@kit.ArkTS';
import { webview } from '@kit.ArkWeb';

interface InvokeArgs {
  url?: string;
  timeoutSecs?: number;
  maxAttempts?: number;
  name?: string;
  content?: string;
  data_b64?: string;
  text?: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  username?: string;
  password?: string;
  req?: Object;
  path?: string;
}

interface SaveReq {
  name?: string;
  data_b64?: string;
}

export class HarmonyBridge {
  private controller: webview.WebviewController | null = null;
  private context: common.UIAbilityContext | null = null;
  private seq: number = 0;

  setContext(context: common.UIAbilityContext): void {
    this.context = context;
  }

  setController(controller: webview.WebviewController): void {
    this.controller = controller;
  }

  invoke(command: string, argsJson: string): string {
    const id = String(++this.seq);
    this.dispatch(command, argsJson).then((result: string) => {
      this.resolve(id, result);
    }).catch((e: Error) => {
      this.resolve(id, JSON.stringify({ __error: String(e) }));
    });
    return id;
  }

  private resolve(id: string, result: string): void {
    const c = this.controller;
    if (!c) return;
    const script = 'window.__harmonyResolve(' + JSON.stringify(id) + ',' + JSON.stringify(result) + ');';
    c.runJavaScript(script).catch((e: Error) => {
      console.error('harmony resolve failed: ' + String(e));
    });
  }

  private async dispatch(command: string, argsJson: string): Promise<string> {
    try {
      let args: InvokeArgs = {};
      try {
        args = JSON.parse(argsJson) as InvokeArgs;
      } catch (_) {
        args = {};
      }
      if (command === 'app_version') return JSON.stringify('2.0.0');
      if (command === 'harmony_bridge_info') {
        return JSON.stringify({ platform: 'harmony', version: '2.0.0' });
      }
      if (command === 'naj_fetch') {
        const url = String(args.url || '');
        if (!HttpService.isNajUrl(url)) {
          return JSON.stringify({ __error: '仅允许访问日本国立公文书馆数字档案的 HTTPS 地址' });
        }
        const r = await HttpService.getText(url, Number(args.timeoutSecs || 45), Number(args.maxAttempts || 2));
        return JSON.stringify(r);
      }
      if (command === 'kanseki_fetch') {
        const url = String(args.url || '');
        if (!HttpService.isKansekiUrl(url)) {
          return JSON.stringify({ __error: '仅允许访问全国漢籍データベース的 /kanseki 地址' });
        }
        const r = await HttpService.getText(url, Number(args.timeoutSecs || 20), Number(args.maxAttempts || 2));
        return JSON.stringify(r);
      }
      if (command === 'naj_reader_image') {
        const url = String(args.url || '');
        if (!HttpService.isReaderImageUrl(url)) {
          return JSON.stringify({ __error: '阅读器只允许取国立公文书馆的图像地址' });
        }
        const r = await HttpService.getBytes(url, 45);
        if (r.status < 200 || r.status >= 300) {
          return JSON.stringify({ __error: '图像请求失败（HTTP ' + r.status + '）' });
        }
        const mime = HttpService.mimeOf(r.bytes);
        const b64 = HttpService.base64(r.bytes);
        return JSON.stringify({
          url,
          bytes: r.bytes.byteLength,
          cached: false,
          mime,
          data_url: 'data:' + mime + ';base64,' + b64
        });
      }
      if (command === 'ai_chat' || command === 'ai_check' || command === 'ai_models') {
        const req = args.req as AiChatRequest;
        if (command === 'ai_chat') return JSON.stringify(await AiService.chat(req));
        if (command === 'ai_check') return JSON.stringify(await AiService.check(req));
        return JSON.stringify(await AiService.models(req));
      }
      if (command === 'save_export') {
        if (!this.context) return JSON.stringify({ __error: '文件上下文未就绪' });
        const uri = await ExportService.saveText(this.context, String(args.name || 'export.html'), String(args.content || ''));
        return JSON.stringify(uri);
      }
      if (command === 'save_export_bytes') {
        if (!this.context) return JSON.stringify({ __error: '文件上下文未就绪' });
        const req = args.req as SaveReq;
        const name = String((req && req.name) || args.name || 'export.bin');
        const b64 = String((req && req.data_b64) || args.data_b64 || '');
        const uri = await ExportService.saveBase64(this.context, name, b64);
        return JSON.stringify(uri);
      }
      if (command === 'open_external') {
        if (!this.context) return JSON.stringify({ __error: '系统上下文未就绪' });
        await ShellService.openExternal(this.context, String(args.url || ''));
        return JSON.stringify('');
      }
      if (command === 'read_asset') {
        if (!this.context) return JSON.stringify({ __error: '资源上下文未就绪' });
        const rel = String(args.path || '').replace(/^\.\//, '');
        if (rel.indexOf('..') >= 0 || !rel.startsWith('www/')) {
          return JSON.stringify({ __error: '非法本地资源路径' });
        }
        const data = await this.context.resourceManager.getRawFileContent(rel);
        return JSON.stringify(new util.TextDecoder('utf-8').decodeToString(data));
      }
      if (command === 'webdav_request') {
        return JSON.stringify(await WebDavService.request({
          method: args.method, url: args.url, headers: args.headers, body: args.body,
          username: args.username, password: args.password
        }));
      }
      if (command === 'webdav_check') {
        return JSON.stringify(await WebDavService.check(String(args.url || ''), String(args.username || ''), String(args.password || '')));
      }
      return JSON.stringify({ __error: 'HarmonyOS bridge command not implemented yet: ' + command });
    } catch (e) {
      return JSON.stringify({ __error: String(e) });
    }
  }
}
