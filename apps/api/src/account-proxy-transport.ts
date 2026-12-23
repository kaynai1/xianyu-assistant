import { isIP } from 'node:net';
import tls from 'node:tls';
import { Redis } from 'ioredis';
import { SocksClient } from 'socks';
import { Agent as UndiciAgent, FormData as UndiciFormData, ProxyAgent as UndiciProxyAgent, fetch as undiciFetch, type Dispatcher } from 'undici';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { SocksProxyAgent } from 'socks-proxy-agent';
import { WebSocket } from 'ws';
import {
  AccountProxyError,
  classifyProxyTransportError,
  formatProxyEndpointLabel,
  formatProxyUrl,
  isAccountProxyError,
  type ResolvedAccountProxy,
} from './account-proxy-policy.js';
import {
  buildChromiumAntiLeakArgs,
  startChromiumProxyBridge,
  type ChromiumProxyLaunchConfig,
} from './account-proxy-bridge.js';

export const ACCOUNT_PROXY_REDIS_CHANNEL = 'xianyu:account-proxy:changed';

export interface AccountProxyFetchHandle {
  fetch: typeof fetch;
  close: () => Promise<void>;
}

export type AccountWebSocketFactory = (url: string, options: { headers: Record<string, string> }) => WebSocket;

export function createFetchForResolvedProxy(
  proxy: ResolvedAccountProxy,
  options: { baseFetch?: typeof fetch; connectTimeoutMs?: number } = {},
): AccountProxyFetchHandle {
  const baseFetch = options.baseFetch ?? globalThis.fetch.bind(globalThis);
  if (proxy.mode !== 'proxy') {
    return { fetch: baseFetch, close: async () => undefined };
  }
  const connectTimeoutMs = options.connectTimeoutMs ?? 20_000;
  const endpointLabel = formatProxyEndpointLabel(proxy);
  const dispatcher = createUndiciDispatcher(proxy, connectTimeoutMs);

  const proxiedFetch: typeof fetch = async (input, init) => {
    try {
      const normalizedInit = await normalizeProxiedFetchInit(init);
      const response = await undiciFetch(input as Parameters<typeof undiciFetch>[0], {
        ...normalizedInit,
        dispatcher,
      });
      return response as unknown as Response;
    } catch (error) {
      if (isExplicitNonTimeoutAbort(init?.signal, error)) throw error;
      if (isAccountProxyError(error)) throw error;
      throw classifyProxyTransportError(error, endpointLabel);
    }
  };

  let closed = false;
  return {
    fetch: proxiedFetch,
    close: async () => {
      if (closed) return;
      closed = true;
      await dispatcher.close().catch(() => undefined);
    },
  };
}

export function createWebSocketFactoryForResolvedProxy(
  proxy: ResolvedAccountProxy,
  options: { timeoutMs?: number } = {},
): AccountWebSocketFactory {
  if (proxy.mode !== 'proxy') {
    return (url, wsOptions) => new WebSocket(url, wsOptions);
  }
  const timeout = options.timeoutMs ?? 20_000;
  const proxyUrl = formatProxyUrl(proxy, { includeAuth: true });
  const agent = proxy.protocol === 'socks5h'
    ? new SocksProxyAgent(proxyUrl, { timeout })
    : new HttpsProxyAgent(proxyUrl);

  return (url, wsOptions) => new WebSocket(url, {
    ...wsOptions,
    agent,
    handshakeTimeout: timeout,
  });
}

export async function prepareBrowserProxyForResolvedProxy(
  proxy: ResolvedAccountProxy,
  options: { timeoutMs?: number } = {},
): Promise<ChromiumProxyLaunchConfig> {
  if (proxy.mode !== 'proxy') {
    return { proxy: undefined, extraArgs: [], close: async () => undefined };
  }
  if (!proxy.protocol || !proxy.host || !proxy.port) {
    throw new AccountProxyError('ACCOUNT_PROXY_CONFIG_INVALID', '账号代理配置不完整');
  }
  const hasAuth = Boolean(proxy.username || proxy.password);

  // Chromium natively supports unauthenticated SOCKS5 and HTTP (with or without auth).
  if (proxy.protocol === 'socks5h' && !hasAuth) {
    return {
      proxy: {
        server: formatProxyUrl(proxy, { includeAuth: false, chromiumSocksScheme: true }),
      },
      extraArgs: buildChromiumAntiLeakArgs(),
      close: async () => undefined,
    };
  }
  if (proxy.protocol === 'http') {
    return {
      proxy: {
        server: formatProxyUrl(proxy, { includeAuth: false }),
        ...(proxy.username !== undefined ? { username: proxy.username } : {}),
        ...(proxy.password !== undefined ? { password: proxy.password } : {}),
      },
      extraArgs: buildChromiumAntiLeakArgs(),
      close: async () => undefined,
    };
  }

  // Authenticated SOCKS5h and HTTPS proxies use an ephemeral per-launch loopback bridge.
  return startChromiumProxyBridge(proxy, options.timeoutMs ?? 20_000);
}

interface CachedAccountTransport {
  configVersion: number;
  fingerprint: string;
  resolved: ResolvedAccountProxy;
  fetchHandle: AccountProxyFetchHandle;
}

export class AccountProxyTransportManager {
  private readonly cache = new Map<string, CachedAccountTransport>();
  private readonly pub?: Redis;
  private readonly sub?: Redis;
  private closed = false;

  constructor(
    private readonly loadResolvedProxy: (adminId: string, accountId: string) => Promise<ResolvedAccountProxy>,
    private readonly options: {
      baseFetch?: typeof fetch;
      connectTimeoutMs?: number;
      redisUrl?: string;
      onRemoteInvalidate?: (accountId: string) => void;
    } = {},
  ) {
    if (options.redisUrl) {
      try {
        this.pub = new Redis(options.redisUrl, { lazyConnect: true, maxRetriesPerRequest: 1 });
        this.sub = new Redis(options.redisUrl, { lazyConnect: true, maxRetriesPerRequest: 1 });
        this.pub.on('error', () => undefined);
        this.sub.on('error', () => undefined);
        this.sub.on('message', (_channel, payload) => {
          try {
            const parsed = JSON.parse(payload) as { accountId?: unknown };
            if (typeof parsed.accountId === 'string' && parsed.accountId) {
              void this.invalidate(parsed.accountId);
              this.options.onRemoteInvalidate?.(parsed.accountId);
            }
          } catch {
            // Ignore malformed pubsub payload.
          }
        });
        void this.sub.subscribe(ACCOUNT_PROXY_REDIS_CHANNEL).catch(() => undefined);
      } catch {
        // Fallback cleanly to DB-backed version checks when Redis is unavailable.
      }
    }
  }

  async resolve(adminId: string, accountId: string): Promise<ResolvedAccountProxy> {
    return this.loadResolvedProxy(adminId, accountId);
  }

  async getFetchForAccount(adminId: string, accountId: string): Promise<typeof fetch> {
    const resolved = await this.loadResolvedProxy(adminId, accountId);
    if (resolved.mode !== 'proxy') {
      await this.invalidate(accountId);
      return this.options.baseFetch ?? globalThis.fetch.bind(globalThis);
    }
    const fingerprint = resolvedFingerprint(resolved);
    const existing = this.cache.get(accountId);
    if (existing && existing.configVersion === resolved.configVersion && existing.fingerprint === fingerprint) {
      return existing.fetchHandle.fetch;
    }
    if (existing) {
      this.cache.delete(accountId);
      await existing.fetchHandle.close();
    }
    const fetchHandle = createFetchForResolvedProxy(resolved, {
      baseFetch: this.options.baseFetch,
      connectTimeoutMs: this.options.connectTimeoutMs,
    });
    this.cache.set(accountId, { configVersion: resolved.configVersion, fingerprint, resolved, fetchHandle });
    return fetchHandle.fetch;
  }

  async getWebSocketFactoryForAccount(adminId: string, accountId: string): Promise<{
    resolved: ResolvedAccountProxy;
    webSocketFactory: AccountWebSocketFactory;
    fetch: typeof fetch;
  }> {
    const resolved = await this.loadResolvedProxy(adminId, accountId);
    const fetchImpl = await this.getFetchForAccount(adminId, accountId);
    const webSocketFactory = createWebSocketFactoryForResolvedProxy(resolved, {
      timeoutMs: this.options.connectTimeoutMs,
    });
    return { resolved, webSocketFactory, fetch: fetchImpl };
  }

  async prepareBrowserProxyForAccount(adminId: string, accountId: string): Promise<ChromiumProxyLaunchConfig> {
    const resolved = await this.loadResolvedProxy(adminId, accountId);
    return prepareBrowserProxyForResolvedProxy(resolved, {
      timeoutMs: this.options.connectTimeoutMs,
    });
  }

  async invalidate(accountId: string): Promise<void> {
    const existing = this.cache.get(accountId);
    if (!existing) return;
    this.cache.delete(accountId);
    await existing.fetchHandle.close();
  }

  async publishInvalidation(accountId: string, configVersion: number): Promise<void> {
    await this.invalidate(accountId);
    if (!this.pub || this.closed) return;
    try {
      await this.pub.publish(ACCOUNT_PROXY_REDIS_CHANNEL, JSON.stringify({ accountId, configVersion }));
    } catch {
      // Cross-process DB version checks still guarantee consistency even if Redis publish fails.
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const handles = [...this.cache.values()];
    this.cache.clear();
    await Promise.all(handles.map((entry) => entry.fetchHandle.close()));
    await Promise.all([
      this.sub?.quit().catch(() => this.sub?.disconnect()),
      this.pub?.quit().catch(() => this.pub?.disconnect()),
    ]);
  }
}

function createUndiciDispatcher(proxy: ResolvedAccountProxy, connectTimeoutMs: number): Dispatcher {
  if (!proxy.protocol || !proxy.host || !proxy.port) {
    throw new AccountProxyError('ACCOUNT_PROXY_CONFIG_INVALID', '账号代理配置不完整');
  }
  const endpointLabel = formatProxyEndpointLabel(proxy);

  if (proxy.protocol === 'http' || proxy.protocol === 'https') {
    const token = proxy.username || proxy.password
      ? `Basic ${Buffer.from(`${proxy.username ?? ''}:${proxy.password ?? ''}`).toString('base64')}`
      : undefined;
    return new UndiciProxyAgent({
      uri: formatProxyUrl(proxy, { includeAuth: false }),
      ...(token ? { token } : {}),
      connectTimeout: connectTimeoutMs,
      bodyTimeout: 60_000,
      headersTimeout: 30_000,
    });
  }

  // SOCKS5h dispatcher: passes destination hostname string to SocksClient so DNS
  // resolves remotely at the proxy endpoint (zero local DNS leak).
  return new UndiciAgent({
    connectTimeout: connectTimeoutMs,
    bodyTimeout: 60_000,
    headersTimeout: 30_000,
    connect: (opts, callback) => {
      const destHost = opts.hostname;
      const destPort = Number(opts.port) || (opts.protocol === 'https:' ? 443 : 80);
      void SocksClient.createConnection({
        proxy: {
          host: proxy.host!,
          port: proxy.port!,
          type: 5,
          ...(proxy.username !== undefined ? { userId: proxy.username } : {}),
          ...(proxy.password !== undefined ? { password: proxy.password } : {}),
        },
        command: 'connect',
        destination: { host: destHost, port: destPort },
        timeout: connectTimeoutMs,
      }).then(({ socket }) => {
        if (opts.protocol === 'https:') {
          const servername = opts.servername || (isIP(destHost) === 0 ? destHost : undefined);
          const tlsSocket = tls.connect({
            socket,
            ...(servername ? { servername } : {}),
            rejectUnauthorized: true,
          });
          let settled = false;
          const finish = (err: Error | null) => {
            if (settled) return;
            settled = true;
            if (err) {
              tlsSocket.destroy();
              callback(err, null);
              return;
            }
            callback(null, tlsSocket);
          };
          tlsSocket.once('secureConnect', () => finish(null));
          tlsSocket.once('error', (err) => finish(err));
        } else {
          callback(null, socket);
        }
      }).catch((error) => {
        callback(classifyProxyTransportError(error, endpointLabel), null);
      });
    },
  });
}

function resolvedFingerprint(proxy: ResolvedAccountProxy): string {
  return JSON.stringify([
    proxy.mode,
    proxy.protocol ?? '',
    proxy.host ?? '',
    proxy.port ?? 0,
    proxy.username ?? '',
    proxy.password ?? '',
    proxy.failClosed,
  ]);
}

function isExplicitNonTimeoutAbort(signal: AbortSignal | null | undefined, error: unknown): boolean {
  if (!signal?.aborted) return false;
  const reason = signal.reason ?? error;
  const name = reason && typeof reason === 'object' && 'name' in reason ? String((reason as { name?: unknown }).name) : '';
  return name !== 'TimeoutError';
}

async function normalizeProxiedFetchInit(init?: RequestInit): Promise<Parameters<typeof undiciFetch>[1]> {
  if (!init) return undefined;
  const body = init.body;
  const isForeignFormData = typeof globalThis.FormData === 'function'
    && body instanceof globalThis.FormData
    && !(body instanceof UndiciFormData);
  const isForeignBlob = typeof globalThis.Blob === 'function'
    && body instanceof globalThis.Blob
    && !(body instanceof Buffer);
  if (!isForeignFormData && !isForeignBlob) {
    return init as Parameters<typeof undiciFetch>[1];
  }
  const encoded = new Request('http://localhost/', { method: 'POST', body });
  const encodedContentType = encoded.headers.get('content-type');
  const encodedBody = Buffer.from(await encoded.arrayBuffer());
  const headers = new Headers(init.headers);
  if (encodedContentType) {
    headers.set('content-type', encodedContentType);
  }
  return {
    ...(init as Parameters<typeof undiciFetch>[1]),
    headers: Object.fromEntries(headers.entries()),
    body: encodedBody,
  };
}
