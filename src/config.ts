import fs from 'node:fs';
import path from 'node:path';
import { LogLevel } from './logger.js';

export interface RouteConfig {
  name: string;
  path: string;
  selfId?: string;
  upstream: string;
  accessToken?: string;
  filterFile?: string;
  passThroughMetaEvent: boolean;
}

export interface AppConfig {
  listen: {
    host: string;
    port: number;
  };
  logLevel: LogLevel;
  routes: RouteConfig[];
}

interface RawRouteConfig {
  name?: string;
  path?: string;
  selfId?: string | number;
  upstream?: string;
  accessToken?: string;
  filterFile?: string;
  passThroughMetaEvent?: boolean;
}

interface RawAppConfig {
  listen?: {
    host?: string;
    port?: number;
  };
  logLevel?: string;
  routes?: RawRouteConfig[];
}

const VALID_LOG_LEVELS = new Set<LogLevel>(['debug', 'info', 'warn', 'error']);

export function normalizePath(p: string): string {
  if (!p || p === '*') return '*';
  let normalized = p.startsWith('/') ? p : `/${p}`;
  if (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

export function loadConfig(configFilePath: string): AppConfig {
  const absConfigPath = path.resolve(configFilePath);
  const configDir = path.dirname(absConfigPath);
  const content = fs.readFileSync(absConfigPath, 'utf-8');
  const raw = JSON.parse(content) as RawAppConfig;

  const host = raw.listen?.host ?? '127.0.0.1';
  const port = raw.listen?.port ?? 8080;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid listen.port: ${String(port)}`);
  }

  const logLevel = (raw.logLevel ?? 'info') as LogLevel;
  if (!VALID_LOG_LEVELS.has(logLevel)) {
    throw new Error(`Invalid logLevel: ${String(raw.logLevel)}`);
  }

  if (!Array.isArray(raw.routes) || raw.routes.length === 0) {
    throw new Error('Config must define at least one route in "routes"');
  }

  const routes: RouteConfig[] = raw.routes.map((r, idx) => {
    if (!r.upstream || typeof r.upstream !== 'string') {
      throw new Error(`Route[${idx}] is missing a valid "upstream" WebSocket URL`);
    }
    const parsedUrl = new URL(r.upstream);
    if (parsedUrl.protocol !== 'ws:' && parsedUrl.protocol !== 'wss:') {
      throw new Error(`Route[${idx}] upstream must use ws:// or wss:// protocol`);
    }

    const filterFile = r.filterFile
      ? path.resolve(configDir, r.filterFile)
      : undefined;

    return {
      name: r.name ?? `route-${idx}`,
      path: normalizePath(r.path ?? '*'),
      selfId: r.selfId !== undefined && r.selfId !== '' ? String(r.selfId) : undefined,
      upstream: r.upstream,
      accessToken: r.accessToken ? String(r.accessToken) : undefined,
      filterFile,
      passThroughMetaEvent: Boolean(r.passThroughMetaEvent ?? false),
    };
  });

  return {
    listen: { host, port },
    logLevel,
    routes,
  };
}

/**
 * Match an incoming SnowLuma WS connection to a configured route.
 * Priority:
 *  1. Exact path + exact X-Self-ID
 *  2. Exact path + wildcard selfId
 *  3. Wildcard path ("*") + exact X-Self-ID
 *  4. Wildcard path ("*") + wildcard selfId
 */
export function matchRoute(
  routes: RouteConfig[],
  reqPathname: string,
  selfId?: string
): RouteConfig | undefined {
  const normPath = normalizePath(reqPathname);

  if (selfId) {
    const exactBoth = routes.find((r) => r.path === normPath && r.selfId === selfId);
    if (exactBoth) return exactBoth;
  }

  const exactPath = routes.find((r) => r.path === normPath && !r.selfId);
  if (exactPath) return exactPath;

  if (selfId) {
    const wildcardPathExactId = routes.find((r) => r.path === '*' && r.selfId === selfId);
    if (wildcardPathExactId) return wildcardPathExactId;
  }

  return routes.find((r) => r.path === '*' && !r.selfId);
}
