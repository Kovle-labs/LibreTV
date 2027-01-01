import { http, socket } from '@kit.NetworkKit';
import { util } from '@kit.ArkTS';

/**
 * 手机本地 HTTP 中转：
 * 电视只接受 http:// 时，由手机在局域网起一个临时 HTTP 服务，
 * 把云端签名投屏流（HTTPS 或 HTTP 均可）边拉边转发给电视。
 *
 * 仅实现 DLNA 拉流所需的 GET：读取请求头 → 校验随机路径 → 请求云端签名流 →
 * 把响应头与数据块写回 TCP 连接。随机路径在每次投屏时重新生成。
 */

interface RelayHttpRequest {
  method: string;
  path: string;
  range: string;
}

function parseRelayRequest(text: string): RelayHttpRequest {
  const lines = text.split('\r\n');
  const first = lines.length > 0 ? lines[0] : '';
  const parts = first.split(' ');
  const method = parts.length > 0 ? parts[0].toUpperCase() : 'GET';
  let path = parts.length > 1 ? parts[1] : '';
  const q = path.indexOf('?');
  if (q >= 0) {
    path = path.slice(0, q);
  }
  let range = '';
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    const idx = line.indexOf(':');
    if (idx <= 0) {
      continue;
    }
    if (line.slice(0, idx).trim().toLowerCase() === 'range') {
      range = line.slice(idx + 1).trim();
    }
  }
  return { method: method, path: path, range: range };
}

function readHeader(headers: Record<string, Object>, name: string): string {
  const value = headers[name];
  if (typeof value === 'string') {
    return value as string;
  }
  return '';
}

export class LocalRelay {
  private server: socket.TCPSocketServer | null = null;
  private port: number = 0;
  private pathId: string = '';
  private targetUrl: string = '';
  private contentType: string = '';
  private connections: Map<number, socket.TCPSocketConnection> = new Map<number, socket.TCPSocketConnection>();
  private requests: Map<number, http.HttpRequest> = new Map<number, http.HttpRequest>();

  isActive(): boolean {
    return this.server !== null && this.port > 0;
  }

  getLocalUrl(ip: string): string {
    return 'http://' + ip + ':' + this.port + '/r/' + this.pathId;
  }

  async start(url: string, contentType: string): Promise<void> {
    await this.stop();
    this.targetUrl = url;
    this.contentType = contentType;
    this.pathId = Date.now().toString(36) + Math.floor(Math.random() * 0x7fffffff).toString(36);

    const server = socket.constructTCPSocketServerInstance();
    await server.listen({ address: '0.0.0.0', port: 0, family: 1 });
    // 文档要求先 listen 成功再注册 connect 回调
    server.on('connect', (connection: socket.TCPSocketConnection) => {
      this.handleConnection(connection);
    });
    const local = await server.getLocalAddress();
    const port = local.port;
    if (port === undefined || port <= 0) {
      await server.close();
      throw new Error('本地中转服务启动失败');
    }
    this.port = port;
    this.server = server;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    this.port = 0;
    this.pathId = '';
    const reqs: http.HttpRequest[] = Array.from(this.requests.values());
    this.requests.clear();
    for (let i = 0; i < reqs.length; i++) {
      try {
        reqs[i].destroy();
      } catch (e) {
        // 忽略
      }
    }
    const conns: socket.TCPSocketConnection[] = Array.from(this.connections.values());
    this.connections.clear();
    for (let i = 0; i < conns.length; i++) {
      try {
        await conns[i].close();
      } catch (e) {
        // 忽略关闭错误
      }
    }
    if (server !== null) {
      try {
        await server.close();
      } catch (e) {
        // 忽略关闭错误
      }
    }
  }

  private handleConnection(conn: socket.TCPSocketConnection): void {
    this.connections.set(conn.clientId, conn);
    const decoder = util.TextDecoder.create('utf-8');
    let headerText = '';
    let headerParsed = false;
    let closed = false;
    let closing = false;
    let sendChain: Promise<void> = Promise.resolve();
    let activeRequest: http.HttpRequest | null = null;

    const enqueue = (data: string | ArrayBuffer): void => {
      sendChain = sendChain.then((): Promise<void> => {
        if (closed || closing) {
          return Promise.resolve();
        }
        return conn.send({ data: data }).catch(() => {
          closed = true;
        });
      });
    };

    // 等待已排队的数据全部发完再关闭连接，避免 404/502 响应头被提前丢弃
    const closeConnection = (): void => {
      if (closed || closing) {
        return;
      }
      closing = true;
      sendChain.then((): void => {
        closed = true;
        conn.close().catch(() => {});
        this.connections.delete(conn.clientId);
      });
    };

    const writeHead = (status: string, contentType: string, contentRange: string): void => {
      const extra = contentRange.length > 0
        ? 'Content-Range: ' + contentRange + '\r\nAccept-Ranges: bytes\r\n'
        : '';
      const head = 'HTTP/1.1 ' + status + '\r\n' +
        'Content-Type: ' + contentType + '\r\n' +
        extra +
        'transferMode.dlna.org: Streaming\r\n' +
        'Connection: close\r\n' +
        'Cache-Control: no-store\r\n' +
        '\r\n';
      enqueue(head);
    };

    const startStreaming = (range: string): void => {
      const request = http.createHttp();
      activeRequest = request;
      this.requests.set(conn.clientId, request);
      let headersWritten = false;
      const writeOnce = (status: string, contentType: string, contentRange: string): void => {
        if (headersWritten) {
          return;
        }
        headersWritten = true;
        writeHead(status, contentType, contentRange);
      };

      request.on('headersReceive', (obj: Object) => {
        if (closed) {
          return;
        }
        const headers = obj as Record<string, Object>;
        let ct = readHeader(headers, 'content-type');
        if (ct.length === 0) {
          ct = readHeader(headers, 'Content-Type');
        }
        let cr = readHeader(headers, 'content-range');
        if (cr.length === 0) {
          cr = readHeader(headers, 'Content-Range');
        }
        writeOnce(cr.length > 0 ? '206 Partial Content' : '200 OK',
          ct.length > 0 ? ct : this.contentType, cr);
      });

      request.on('dataReceive', (chunk: ArrayBuffer) => {
        if (closed) {
          return;
        }
        writeOnce('200 OK', this.contentType, '');
        enqueue(chunk);
      });

      request.on('dataEnd', () => {
        this.requests.delete(conn.clientId);
        if (closed) {
          return;
        }
        writeOnce('200 OK', this.contentType, '');
        sendChain.then((): void => {
          closeConnection();
        });
      });

      const headers: Record<string, string> = {};
      if (range.length > 0) {
        headers['Range'] = range;
      }
      const options: http.HttpRequestOptions = {
        method: http.RequestMethod.GET,
        header: headers,
        expectDataType: http.HttpDataType.ARRAY_BUFFER,
        connectTimeout: 10000,
        readTimeout: 0,
        usingCache: false,
      };

      request.requestInStream(this.targetUrl, options).then((code: number) => {
        if (closed) {
          return;
        }
        if (code < 200 || code >= 400) {
          if (!headersWritten) {
            writeOnce('502 Bad Gateway', 'text/plain', '');
          }
          sendChain.then((): void => {
            closeConnection();
          });
        }
      }).catch(() => {
        if (closed) {
          return;
        }
        if (!headersWritten) {
          writeOnce('502 Bad Gateway', 'text/plain', '');
        }
        sendChain.then((): void => {
          closeConnection();
        });
      });
    };

    conn.on('message', (info: socket.SocketMessageInfo) => {
      if (headerParsed || closed) {
        return;
      }
      headerText += decoder.decodeToString(new Uint8Array(info.message));
      if (headerText.length > 16384) {
        closeConnection();
        return;
      }
      if (!headerText.includes('\r\n\r\n')) {
        return;
      }
      headerParsed = true;
      const req = parseRelayRequest(headerText);
      if (req.path !== '/r/' + this.pathId) {
        writeHead('404 Not Found', 'text/plain', '');
        closeConnection();
        return;
      }
      // 部分 DLNA 电视会先发 HEAD 探测媒体类型：只回头部，不拉流
      if (req.method === 'HEAD') {
        writeHead('200 OK', this.contentType, '');
        closeConnection();
        return;
      }
      startStreaming(req.range);
    });

    conn.on('close', () => {
      closed = true;
      this.connections.delete(conn.clientId);
      this.requests.delete(conn.clientId);
      if (activeRequest !== null) {
        try {
          activeRequest.destroy();
        } catch (e) {
          // 忽略
        }
        activeRequest = null;
      }
    });

    conn.on('error', () => {
      closed = true;
      this.connections.delete(conn.clientId);
      this.requests.delete(conn.clientId);
      if (activeRequest !== null) {
        try {
          activeRequest.destroy();
        } catch (e) {
          // 忽略
        }
        activeRequest = null;
      }
    });
  }
}

