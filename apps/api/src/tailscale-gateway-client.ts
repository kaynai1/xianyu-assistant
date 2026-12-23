import { AccountProxyError } from './account-proxy-policy.js';

export interface TailscaleExitNodePeer {
  id: string;
  hostName: string;
  dnsName?: string;
  ip: string;
  ips: string[];
  online: boolean;
  os: string;
  active: boolean;
}

export interface TailscaleGatewayInstanceStatus {
  gatewayConfigured: boolean;
  gatewayReachable: boolean;
  accountId: string;
  running: boolean;
  backendState: string;
  authUrl?: string;
  selfIp?: string;
  selfHostName?: string;
  selectedExitNodeIp?: string;
  selectedExitNodeName?: string;
  activeExitNodeOnline?: boolean;
  hasServerAuthKey: boolean;
  exitNodes: TailscaleExitNodePeer[];
  errorMessage?: string;
}

export interface TailscaleGatewayConfig {
  url?: string;
  token?: string;
  proxyHost?: string;
  socksPort?: number;
}

export interface TailscaleGatewayClient {
  readonly configured: boolean;
  readonly proxyHost: string;
  readonly socksPort: number;
  readonly token: string;
  getStatus(accountId: string): Promise<TailscaleGatewayInstanceStatus>;
  ensureConnected(accountId: string, input?: {
    authKey?: string;
    exitNodeIp?: string;
    exitNodeName?: string;
    clearExitNode?: boolean;
    persist?: boolean;
  }): Promise<TailscaleGatewayInstanceStatus>;
  stopInstance(accountId: string, options?: { purgeState?: boolean }): Promise<void>;
}

export class HttpTailscaleGatewayClient implements TailscaleGatewayClient {
  readonly configured: boolean;
  readonly baseUrl: string;
  readonly token: string;
  readonly proxyHost: string;
  readonly socksPort: number;
  private readonly fetchImpl: typeof fetch;

  constructor(config: TailscaleGatewayConfig, options: { fetchImpl?: typeof fetch } = {}) {
    this.baseUrl = (config.url ?? '').trim().replace(/\/+$/, '');
    this.token = (config.token ?? '').trim();
    this.proxyHost = (config.proxyHost ?? '').trim() || 'tailscale-gateway';
    this.socksPort = Number.isInteger(config.socksPort) && (config.socksPort ?? 0) > 0 ? Number(config.socksPort) : 18091;
    this.configured = Boolean(this.baseUrl);
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async getStatus(accountId: string): Promise<TailscaleGatewayInstanceStatus> {
    if (!this.configured) {
      return {
        gatewayConfigured: false,
        gatewayReachable: false,
        accountId,
        running: false,
        backendState: 'Unconfigured',
        hasServerAuthKey: false,
        exitNodes: [],
        errorMessage: '服务端未配置 TAILSCALE_GATEWAY_URL，无法使用托管 Tailscale 出口节点',
      };
    }
    try {
      const data = await this.requestJson<Omit<TailscaleGatewayInstanceStatus, 'gatewayConfigured' | 'gatewayReachable'>>(
        `/v1/instances/${encodeURIComponent(accountId)}/status`,
        { method: 'GET' },
      );
      return {
        ...data,
        gatewayConfigured: true,
        gatewayReachable: true,
      };
    } catch (error) {
      return {
        gatewayConfigured: true,
        gatewayReachable: false,
        accountId,
        running: false,
        backendState: 'Unreachable',
        hasServerAuthKey: false,
        exitNodes: [],
        errorMessage: error instanceof Error ? error.message : '无法连接 tailscale-gateway 服务',
      };
    }
  }

  async ensureConnected(accountId: string, input: {
    authKey?: string;
    exitNodeIp?: string;
    exitNodeName?: string;
    clearExitNode?: boolean;
    persist?: boolean;
  } = {}): Promise<TailscaleGatewayInstanceStatus> {
    if (!this.configured) {
      throw new AccountProxyError('ACCOUNT_PROXY_UNREACHABLE', '服务端未启用 tailscale-gateway 托管服务，请通过 Compose 启动 tailscale-gateway');
    }
    try {
      const data = await this.requestJson<Omit<TailscaleGatewayInstanceStatus, 'gatewayConfigured' | 'gatewayReachable'>>(
        `/v1/instances/${encodeURIComponent(accountId)}/ensure`,
        {
          method: 'POST',
          body: JSON.stringify({
            ...(input.authKey ? { authKey: input.authKey } : {}),
            ...(input.exitNodeIp ? { exitNodeIp: input.exitNodeIp } : {}),
            ...(input.exitNodeName ? { exitNodeName: input.exitNodeName } : {}),
            ...(input.clearExitNode ? { clearExitNode: true } : {}),
            ...(input.persist !== undefined ? { persist: input.persist } : {}),
          }),
        },
        30_000,
      );
      return {
        ...data,
        gatewayConfigured: true,
        gatewayReachable: true,
      };
    } catch (error) {
      if (error instanceof AccountProxyError) throw error;
      throw new AccountProxyError(
        'ACCOUNT_PROXY_UNREACHABLE',
        `无法连接 tailscale-gateway 托管服务：${error instanceof Error ? error.message : String(error)}`,
        { statusCode: 502, retryable: true, cause: error },
      );
    }
  }

  async stopInstance(accountId: string, options: { purgeState?: boolean } = {}): Promise<void> {
    if (!this.configured) return;
    const suffix = options.purgeState ? '?purge=true' : '';
    try {
      await this.requestJson(`/v1/instances/${encodeURIComponent(accountId)}${suffix}`, { method: 'DELETE' }, 10_000);
    } catch {
      // Best-effort cleanup when switching back to direct or deleting an account.
    }
  }

  private async requestJson<T>(pathname: string, init: RequestInit, timeoutMs = 15_000): Promise<T> {
    const response = await this.fetchImpl(`${this.baseUrl}${pathname}`, {
      ...init,
      headers: {
        'content-type': 'application/json',
        ...(this.token ? { 'x-gateway-token': this.token } : {}),
        ...(init.headers ?? {}),
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = { error: text };
    }
    if (!response.ok) {
      const message = typeof (parsed as { error?: unknown })?.error === 'string'
        ? String((parsed as { error?: unknown }).error)
        : `tailscale-gateway 返回 HTTP ${response.status}`;
      throw new AccountProxyError('ACCOUNT_PROXY_UNREACHABLE', message, { statusCode: 502, retryable: response.status >= 500 });
    }
    return parsed as T;
  }
}
