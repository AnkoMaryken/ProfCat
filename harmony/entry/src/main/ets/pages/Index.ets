import { webview } from '@kit.ArkWeb';
import { common } from '@kit.AbilityKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { WebNetErrorList } from '@ohos.web.netErrorList';
import { HarmonyBridge } from '../bridge/HarmonyBridge';

const MIME: Record<string, string> = {
  'html': 'text/html; charset=utf-8',
  'htm': 'text/html; charset=utf-8',
  'js': 'application/javascript; charset=utf-8',
  'mjs': 'application/javascript; charset=utf-8',
  'css': 'text/css; charset=utf-8',
  'json': 'application/json; charset=utf-8',
  'png': 'image/png',
  'jpg': 'image/jpeg',
  'jpeg': 'image/jpeg',
  'webp': 'image/webp',
  'gif': 'image/gif',
  'svg': 'image/svg+xml',
  'woff': 'font/woff',
  'woff2': 'font/woff2',
  'otf': 'font/otf',
  'ttf': 'font/ttf',
  'pdf': 'application/pdf',
  'txt': 'text/plain; charset=utf-8'
};

class StaticScheme {
  private controller: webview.WebviewController;
  private context: common.UIAbilityContext;

  constructor(controller: webview.WebviewController, context: common.UIAbilityContext) {
    this.controller = controller;
    this.context = context;
  }

  install(): void {
    hilog.info(0x0000, 'ProfCatWeb', 'install custom scheme');
    const handler = new webview.WebSchemeHandler();
    handler.onRequestStart((request: webview.WebSchemeHandlerRequest,
      responder: webview.WebResourceHandler): boolean => {
      const url = request.getRequestUrl();
      hilog.info(0x0000, 'ProfCatWeb', 'scheme request: %{public}s', url);
      if (!url.startsWith('profcatapp://app/')) return false;
      let rel = url.substring('profcatapp://app/'.length);
      const cut = rel.indexOf('?');
      if (cut >= 0) rel = rel.substring(0, cut);
      rel = rel.split('#')[0];
      if (!rel) rel = 'index.html';
      if (rel.indexOf('..') >= 0) {
        this.fail(responder);
        return true;
      }
      this.respond(rel, responder);
      return true;
    });
    this.controller.setWebSchemeHandler('profcatapp', handler);
  }

  private fail(responder: webview.WebResourceHandler): void {
    try {
      responder.didFail(WebNetErrorList.ERR_FILE_NOT_FOUND);
    } catch (e) {
      console.error('scheme fail: ' + JSON.stringify(e));
    }
  }

  private async respond(rel: string, responder: webview.WebResourceHandler): Promise<void> {
    try {
      const data = await this.context.resourceManager.getRawFileContent('www/' + rel);
      hilog.info(0x0000, 'ProfCatWeb', 'scheme response: %{public}s bytes=%{public}d', rel, data.length);
      const ext = rel.indexOf('.') >= 0 ? rel.substring(rel.lastIndexOf('.') + 1).toLowerCase() : '';
      const res = new webview.WebSchemeHandlerResponse();
      res.setStatus(200);
      res.setStatusText('OK');
      res.setMimeType(MIME[ext] || 'application/octet-stream');
      res.setHeaderByName('Access-Control-Allow-Origin', '*', true);
      res.setHeaderByName('Cache-Control', 'no-cache', true);
      responder.didReceiveResponse(res);
      responder.didReceiveResponseBody(data.buffer);
      responder.didFinish();
    } catch (e) {
      hilog.error(0x0000, 'ProfCatWeb', 'scheme read failed: %{public}s %{public}s', rel, JSON.stringify(e));
      this.fail(responder);
    }
  }
}

@Entry
@Component
struct Index {
  private controller: webview.WebviewController = new webview.WebviewController();
  private bridge: HarmonyBridge = new HarmonyBridge();
  private scheme: StaticScheme | null = null;

  build() {
    Stack() {
      Web({ src: 'http://127.0.0.1:18766/index.html', controller: this.controller })
        .javaScriptAccess(true)
        .domStorageAccess(true)
        .fileAccess(false)
        .imageAccess(true)
        .zoomAccess(false)
        .onlineImageAccess(true)
        .mixedMode(MixedMode.All)
        .javaScriptProxy({
          object: this.bridge,
          name: 'harmonyBridge',
          methodList: ['invoke'],
          controller: this.controller
        })
        .onPageBegin((event: OnPageBeginEvent) => {
          hilog.info(0x0000, 'ProfCatWeb', 'page begin: %{public}s', event.url);
        })
        .onPageEnd((event: OnPageEndEvent) => {
          hilog.info(0x0000, 'ProfCatWeb', 'page end: %{public}s', event.url);
        })
        .onConsole((event: OnConsoleEvent) => {
          hilog.info(0x0000, 'ProfCatWeb', 'console: %{public}s (%{public}s:%{public}d)', event.message.getMessage(), event.message.getSourceId(), event.message.getLineNumber());
          return false;
        })
        .onErrorReceive((event: OnErrorReceiveEvent) => {
          hilog.error(0x0000, 'ProfCatWeb', 'web error: %{public}s', event.error.getErrorInfo());
        })
        .onControllerAttached(() => {
          hilog.info(0x0000, 'ProfCatWeb', 'controller attached');
          this.bridge.setController(this.controller);
          this.bridge.setContext(getContext(this) as common.UIAbilityContext);
          try { webview.WebviewController.setWebDebuggingAccess(true); } catch (e) { hilog.error(0x0000, 'ProfCatWeb', 'debug access failed: %{public}s', JSON.stringify(e)); }
          try {
            const ctx = getContext(this) as common.UIAbilityContext;
            this.scheme = new StaticScheme(this.controller, ctx);
            hilog.info(0x0000, 'ProfCatWeb', 'using rawfile entry');
          } catch (e) {
            hilog.error(0x0000, 'ProfCatWeb', 'web init failed: %{public}s', JSON.stringify(e));
          }
        })
        .width('100%')
        .height('100%')
    }
    .width('100%')
    .height('100%')
    .backgroundColor('#FAFAFA')
  }
}
