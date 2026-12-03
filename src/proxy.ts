import http, { IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import { WebSocket, WebSocketServer, RawData } from 'ws';
import { AppConfig, RouteConfig, matchRoute } from './config.js';
import { FilterStore } from './filter/watcher.js';
import { Logger } from './logger.js';

interface QueuedFrame {
  data: RawData;
  isBinary: boolean;
}

interface RouteRuntime {
  config: RouteConfig;
  filter: FilterStore;
}

const MAX_PENDING_FRAMES = 500;
const FORWARDED_HEADERS = ['x-self-id', 'x-client-role', 'user-agent', 'authorization'] as const;

function sanitizeCloseCode(code?: number): number {
  if (
    typeof code !== 'number' ||
    code < 1000 ||
    code >= 5000 ||
    code === 1005 ||
    code === 1006 ||
    code === 1015
  ) {
    return 1000;
  }
  return code;
}

function safeClose(ws: WebSocket, code?: number, reason?: Buffer | string): void {
  if (ws.readyState === WebSocket.CLOSING || ws.readyState === WebSocket.CLOSED) {
    return;
  }
  try {
    ws.close(sanitizeCloseCode(code), reason);
  } catch {
    ws.terminate();
  }
}

function rawDataToString(data: RawData): string {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf-8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf-8');
  return Buffer.from(data).toString('utf-8');
}

function summarizeEvent(event: Record<string, unknown>): Record<string, unknown> {
  const summary: Record<string, unknown> = {
    post_type: event.post_type,
  };
  if (event.message_type !== undefined) summary.message_type = event.message_type;
  if (event.notice_type !== undefined) summary.notice_type = event.notice_type;
  if (event.request_type !== undefined) summary.request_type = event.request_type;
  if (event.meta_event_type !== undefined) summary.meta_event_type = event.meta_event_type;
  if (event.group_id !== undefined) summary.group_id = event.group_id;
  if (event.user_id !== undefined) summary.user_id = event.user_id;
  if (typeof event.raw_message === 'string') {
    summary.raw_message =
      event.raw_message.length > 80 ? `${event.raw_message.slice(0, 80)}...` : event.raw_message;
  }
  return summary;
}

export class ReverseWsProxyServer {
  private readonly config: AppConfig;
  private readonly logger: Logger;
  private readonly runtimes: RouteRuntime[];
  private readonly httpServer: http.Server;
  private readonly wss: WebSocketServer;
  private readonly activeSockets = new Set<WebSocket>();
  private connSeq = 0;

  constructor(config: AppConfig, logger: Logger) {
    this.config = config;
    this.logger = logger;
    this.runtimes = config.routes.map((route) => ({
      config: route,
      filter: new FilterStore(route.name, route.filterFile, logger),
    }));

    this.wss = new WebSocketServer({ noServer: true });
    this.httpServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('snowluma-ob11-filter is running\n');
    });

    this.httpServer.on('upgrade', (req, socket, head) => {
      this.handleUpgrade(req, socket as Socket, head);
    });
  }

  async start(): Promise<{ host: string; port: number }> {
    for (const rt of this.runtimes) {
      rt.filter.loadInitial();
      rt.filter.startWatching();
    }

    return new Promise((resolve, reject) => {
      this.httpServer.once('error', reject);
      this.httpServer.listen(this.config.listen.port, this.config.listen.host, () => {
        this.httpServer.removeListener('error', reject);
        const addr = this.httpServer.address();
        const boundPort = typeof addr === 'object' && addr ? addr.port : this.config.listen.port;
        const boundHost =
          typeof addr === 'object' && addr ? addr.address : this.config.listen.host;
        this.logger.info('Reverse-WS filter middleware listening', {
          host: boundHost,
          port: boundPort,
          routes: this.config.routes.map((r) => ({
            name: r.name,
            path: r.path,
            selfId: r.selfId ?? '*',
            upstream: r.upstream,
          })),
        });
        resolve({ host: boundHost, port: boundPort });
      });
    });
  }

  async stop(): Promise<void> {
    for (const rt of this.runtimes) {
      rt.filter.close();
    }
    for (const ws of this.activeSockets) {
      safeClose(ws, 1001, 'Server shutting down');
    }
    this.activeSockets.clear();

    await new Promise<void>((resolve) => {
      this.wss.close(() => resolve());
    });
    await new Promise<void>((resolve) => {
      this.httpServer.close(() => resolve());
    });
  }

  private handleUpgrade(req: IncomingMessage, socket: Socket, head: Buffer): void {
    const reqUrl = new URL(req.url ?? '/', 'http://localhost');
    const selfIdHeader = req.headers['x-self-id'];
    const selfId = Array.isArray(selfIdHeader) ? selfIdHeader[0] : selfIdHeader;

    const matchedConfig = matchRoute(this.config.routes, reqUrl.pathname, selfId);
    if (!matchedConfig) {
      this.logger.warn('Rejected incoming WS connection: no matching route', {
        path: reqUrl.pathname,
        selfId,
      });
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const runtime = this.runtimes.find((r) => r.config === matchedConfig)!;

    this.wss.handleUpgrade(req, socket, head, (clientWs) => {
      this.bridgeConnection(clientWs, req, reqUrl, runtime, selfId);
    });
  }

  private bridgeConnection(
    clientWs: WebSocket,
    req: IncomingMessage,
    reqUrl: URL,
    runtime: RouteRuntime,
    selfId?: string
  ): void {
    const connId = ++this.connSeq;
    const { config: route, filter } = runtime;

    // Build upstream URL: preserve incoming query params if not already present on upstream
    const upstreamUrl = new URL(route.upstream);
    for (const [key, val] of reqUrl.searchParams.entries()) {
      if (!upstreamUrl.searchParams.has(key)) {
        upstreamUrl.searchParams.set(key, val);
      }
    }

    // Forward relevant OneBot 11 headers
    const headers: Record<string, string> = {};
    for (const headerName of FORWARDED_HEADERS) {
      const val = req.headers[headerName];
      if (typeof val === 'string' && val.length > 0) {
        headers[headerName] = val;
      } else if (Array.isArray(val) && val.length > 0) {
        headers[headerName] = val[0];
      }
    }
    if (route.accessToken) {
      headers['authorization'] = `Bearer ${route.accessToken}`;
    }

    this.logger.info('Accepted SnowLuma connection, dialing upstream', {
      connId,
      route: route.name,
      selfId,
      upstream: upstreamUrl.origin + upstreamUrl.pathname,
    });

    const upstreamWs = new WebSocket(upstreamUrl.toString(), { headers });
    this.activeSockets.add(clientWs);
    this.activeSockets.add(upstreamWs);

    const pendingToUpstream: QueuedFrame[] = [];

    const forwardToUpstream = (data: RawData, isBinary: boolean): void => {
      if (upstreamWs.readyState === WebSocket.OPEN) {
        upstreamWs.send(data, { binary: isBinary });
      } else if (upstreamWs.readyState === WebSocket.CONNECTING) {
        if (pendingToUpstream.length >= MAX_PENDING_FRAMES) {
          this.logger.warn('Upstream handshake queue full, dropping oldest frame', {
            connId,
            route: route.name,
          });
          pendingToUpstream.shift();
        }
        pendingToUpstream.push({ data, isBinary });
      }
    };

    // Upstream (SnowLuma -> Remote OneBot11 Server)
    clientWs.on('message', (data, isBinary) => {
      if (isBinary) {
        forwardToUpstream(data, true);
        return;
      }

      const text = rawDataToString(data);
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        // Non-JSON payload: pass through untouched
        forwardToUpstream(data, false);
        return;
      }

      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        forwardToUpstream(data, false);
        return;
      }

      const payload = parsed as Record<string, unknown>;

      // API responses (echo / status / retcode) do NOT have post_type: always pass through!
      if (typeof payload.post_type !== 'string') {
        forwardToUpstream(data, false);
        return;
      }

      if (route.passThroughMetaEvent && payload.post_type === 'meta_event') {
        forwardToUpstream(data, false);
        return;
      }

      if (filter.match(payload)) {
        this.logger.debug('Passed upstream event', {
          connId,
          route: route.name,
          ...summarizeEvent(payload),
        });
        forwardToUpstream(data, false);
      } else {
        this.logger.debug('Filtered upstream event', {
          connId,
          route: route.name,
          ...summarizeEvent(payload),
        });
      }
    });

    // Downstream (Remote OneBot11 Server -> SnowLuma): always pass through
    upstreamWs.on('message', (data, isBinary) => {
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.send(data, { binary: isBinary });
      }
    });

    upstreamWs.on('open', () => {
      this.logger.info('Connected to upstream OneBot11 server', {
        connId,
        route: route.name,
        selfId,
        flushedFrames: pendingToUpstream.length,
      });
      while (pendingToUpstream.length > 0 && upstreamWs.readyState === WebSocket.OPEN) {
        const frame = pendingToUpstream.shift()!;
        upstreamWs.send(frame.data, { binary: frame.isBinary });
      }
    });

    // Forward WS-level ping/pong
    clientWs.on('ping', (data) => {
      if (upstreamWs.readyState === WebSocket.OPEN) upstreamWs.ping(data);
    });
    upstreamWs.on('ping', (data) => {
      if (clientWs.readyState === WebSocket.OPEN) clientWs.ping(data);
    });

    // Bidirectional close & error linkage
    clientWs.on('close', (code, reason) => {
      this.activeSockets.delete(clientWs);
      this.logger.info('SnowLuma disconnected', {
        connId,
        route: route.name,
        code,
        reason: reason.toString('utf-8'),
      });
      safeClose(upstreamWs, code, reason);
    });

    upstreamWs.on('close', (code, reason) => {
      this.activeSockets.delete(upstreamWs);
      this.logger.info('Upstream disconnected', {
        connId,
        route: route.name,
        code,
        reason: reason.toString('utf-8'),
      });
      safeClose(clientWs, code, reason);
    });

    clientWs.on('error', (err) => {
      this.logger.warn('SnowLuma socket error', {
        connId,
        route: route.name,
        error: err.message,
      });
      safeClose(upstreamWs, 1011, 'Downstream error');
    });

    upstreamWs.on('error', (err) => {
      this.logger.warn('Upstream socket error', {
        connId,
        route: route.name,
        error: err.message,
      });
      safeClose(clientWs, 1011, 'Upstream error');
    });
  }
}
