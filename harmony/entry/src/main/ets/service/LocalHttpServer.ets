import { socket } from '@kit.NetworkKit';
import { common } from '@kit.AbilityKit';
import { util } from '@kit.ArkTS';
import { hilog } from '@kit.PerformanceAnalysisKit';

const PORT = 18766;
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

function mimeOf(path: string): string {
  const dot = path.lastIndexOf('.');
  if (dot < 0) return 'application/octet-stream';
  return MIME[path.substring(dot + 1).toLowerCase()] || 'application/octet-stream';
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

export class LocalHttpServer {
  private context: common.UIAbilityContext;
  private server: socket.TCPSocketServer | null = null;
  private started: boolean = false;
  private port: number = PORT;

  constructor(context: common.UIAbilityContext) {
    this.context = context;
  }

  get url(): string {
    return 'http://127.0.0.1:' + this.port + '/index.html';
  }

  async start(): Promise<number> {
    if (this.started) return this.port;
    const srv = socket.constructTCPSocketServerInstance();
    srv.on('connect', (conn: socket.TCPSocketConnection) => {
      this.handle(conn);
    });
    srv.on('error', (e) => {
      hilog.error(0x0000, 'ProfCatServer', 'server error: %{public}s', JSON.stringify(e));
    });
    try {
      await srv.listen({ address: '127.0.0.1', port: PORT, family: 1 });
      this.port = PORT;
      this.server = srv;
      this.started = true;
      hilog.info(0x0000, 'ProfCatServer', 'listening at %{public}s', this.url);
      return this.port;
    } catch (e) {
      hilog.error(0x0000, 'ProfCatServer', 'listen failed: %{public}s', JSON.stringify(e));
      throw new Error('本地资源服务器启动失败');
    }
  }

  private handle(conn: socket.TCPSocketConnection): void {
    let buffer = new Uint8Array(0);
    let handled = false;
    conn.on('message', (info: socket.SocketMessageInfo) => {
      if (handled) return;
      buffer = concat(buffer, new Uint8Array(info.message));
      if (buffer.length > 1024 * 1024) {
        handled = true;
        this.sendError(conn, 413, 'too large');
        return;
      }
      const text = new util.TextDecoder('utf-8').decodeToString(buffer);
      const end = text.indexOf('\r\n\r\n');
      if (end < 0) return;
      handled = true;
      this.serve(conn, text.substring(0, end));
    });
    conn.on('close', () => {});
    conn.on('error', (e) => {
      hilog.error(0x0000, 'ProfCatServer', 'connection error: %{public}s', JSON.stringify(e));
    });
  }

  private async serve(conn: socket.TCPSocketConnection, headers: string): Promise<void> {
    const first = headers.split('\r\n')[0] || '';
    const parts = first.split(' ');
    if (parts.length < 3) {
      await this.sendError(conn, 400, 'bad request');
      return;
    }
    const method = parts[0].toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      await this.sendError(conn, 405, 'method not allowed');
      return;
    }
    let path = parts[1].split('?')[0];
    if (!path || path === '/') path = '/index.html';
    try { path = decodeURIComponent(path); } catch (_) { /* keep */ }
    if (path.indexOf('..') >= 0) {
      await this.sendError(conn, 403, 'forbidden');
      return;
    }
    const rel = 'www' + path;
    try {
      const data = await this.context.resourceManager.getRawFileContent(rel);
      const body = data.buffer;
      const head = 'HTTP/1.1 200 OK\r\n' +
        'Content-Type: ' + mimeOf(path) + '\r\n' +
        'Content-Length: ' + body.byteLength + '\r\n' +
        'Cache-Control: no-store\r\n' +
        'Access-Control-Allow-Origin: *\r\n' +
        'Connection: close\r\n\r\n';
      await conn.send({ data: head });
      if (method !== 'HEAD') await conn.send({ data: body });
      await conn.close();
    } catch (e) {
      await this.sendError(conn, 404, 'not found');
    }
  }

  private async sendError(conn: socket.TCPSocketConnection, code: number, text: string): Promise<void> {
    const body = text;
    const head = 'HTTP/1.1 ' + code + ' ' + text + '\r\n' +
      'Content-Type: text/plain; charset=utf-8\r\n' +
      'Content-Length: ' + body.length + '\r\n' +
      'Connection: close\r\n\r\n';
    try { await conn.send({ data: head + body }); } catch (_) { /* ignore */ }
    try { await conn.close(); } catch (_) { /* ignore */ }
  }
}
