import { isIP } from 'node:net';
import { credentialFingerprint, decryptCredentialValue, encryptCredentialValue } from './credential-crypto.js';
import type { Store } from './domain.js';
import {
  AccountProxyError,
  assertAllowedProxyHost,
  classifyProxyTransportError,
  formatProxyEndpointLabel,
  isProxyModeEnabled,
  normalizeAndValidateProxyInput,
  toAccountProxyPublicView,
  toAccountProxySummaryView,
  type AccountProxyHostPolicyOptions,
  type AccountProxyInput,
  type AccountProxyMode,
  type AccountProxyPublicView,
  type AccountProxyRecord,
  type AccountProxySummaryView,
  type ResolvedAccountProxy,
} from './account-proxy-policy.js';
import {
  AccountProxyTransportManager,
  createFetchForResolvedProxy,
  type AccountWebSocketFactory,
} from './account-proxy-transport.js';
import type { ChromiumProxyLaunchConfig } from './account-proxy-bridge.js';
import type { TailscaleGatewayClient, TailscaleGatewayInstanceStatus } from './tailscale-gateway-client.js';

export interface AccountProxyTestResult {
  ok: boolean;
  mode: AccountProxyMode;
  endpoint?: string;
  exitIp?: string;
  latencyMs: number;
  xianyuReachable: boolean;
  errorCode?: string;
  errorMessage?: string;
  checkedAt: string;
}

export interface AccountProxyServiceOptions {
  encryptionKey: string;
  hostPolicy?: AccountProxyHostPolicyOptions;
  tailscaleGateway?: TailscaleGatewayClient;
  redisUrl?: string;
  testIpUrls?: string[];
  testXianyuUrl?: string;
  connectTimeoutMs?: number;
  baseFetch?: typeof fetch;
  onProxyChanged?: (input: { adminId: string; accountId: string; configVersion: number }) => Promise<void> | void;
  onRemoteInvalidate?: (accountId: string) => void;
  audit?: (input: { adminId: string; action: string; accountId: string; payload?: unknown; requestId?: string; traceId?: string }) => Promise<void> | void;
}

export class AccountProxyService {
  readonly transport: AccountProxyTransportManager;
  private readonly encryptionKey: string;
  private readonly hostPolicy: AccountProxyHostPolicyOptions;
  private readonly tailscaleGateway?: TailscaleGatewayClient;
  private readonly testIpUrls: string[];
  private readonly testXianyuUrl: string;
  private readonly connectTimeoutMs: number;
  private readonly baseFetch?: typeof fetch;
  private onProxyChanged?: AccountProxyServiceOptions['onProxyChanged'];
  private readonly audit?: AccountProxyServiceOptions['audit'];

  constructor(private readonly store: Store, options: AccountProxyServiceOptions) {
    this.encryptionKey = options.encryptionKey;
    this.hostPolicy = options.hostPolicy ?? {};
    this.tailscaleGateway = options.tailscaleGateway;
    this.testIpUrls = options.testIpUrls?.length ? options.testIpUrls : ['https://myip.ipip.net/s', 'https://ifconfig.me/ip', 'https://api.ipify.org?format=json'];
    this.testXianyuUrl = options.testXianyuUrl || 'https://www.goofish.com/';
    this.connectTimeoutMs = options.connectTimeoutMs ?? 20_000;
    this.baseFetch = options.baseFetch;
    this.onProxyChanged = options.onProxyChanged;
    this.audit = options.audit;
    this.transport = new AccountProxyTransportManager(
      (adminId, accountId) => this.resolveRuntimeProxy(adminId, accountId),
      {
        baseFetch: options.baseFetch,
        connectTimeoutMs: this.connectTimeoutMs,
        redisUrl: options.redisUrl,
        onRemoteInvalidate: options.onRemoteInvalidate,
      },
    );
  }

  setOnProxyChanged(listener: AccountProxyServiceOptions['onProxyChanged']): void {
    this.onProxyChanged = listener;
  }

  async close(): Promise<void> {
    await this.transport.close();
  }

  async get(adminId: string, accountId: string): Promise<AccountProxyPublicView> {
    await this.assertAccountAccess(adminId, accountId);
    const record = await this.store.getAccountProxy(adminId, accountId);
    const sharedCount = await this.countSharedAccountsForRecord(adminId, accountId, record);
    return toAccountProxyPublicView(record, accountId, sharedCount);
  }

  async getTailscaleStatus(adminId: string, accountId: string): Promise<TailscaleGatewayInstanceStatus> {
    await this.assertAccountAccess(adminId, accountId);
    if (!this.tailscaleGateway?.configured) {
      return {
        gatewayConfigured: false,
        gatewayReachable: false,
        accountId,
        running: false,
        backendState: 'Unconfigured',
        hasServerAuthKey: false,
        exitNodes: [],
        errorMessage: '服务端未启用 tailscale-gateway 托管服务',
      };
    }
    return this.tailscaleGateway.getStatus(accountId);
  }

  async connectTailscale(input: {
    adminId: string;
    accountId: string;
    authKey?: string;
    exitNodeIp?: string;
    exitNodeName?: string;
    requestId?: string;
    traceId?: string;
  }): Promise<TailscaleGatewayInstanceStatus> {
    await this.assertAccountAccess(input.adminId, input.accountId);
    if (!this.tailscaleGateway?.configured) {
      throw new AccountProxyError('ACCOUNT_PROXY_UNREACHABLE', '服务端未启用 tailscale-gateway 托管服务，请通过 Compose 启动 tailscale-gateway');
    }
    const status = await this.tailscaleGateway.ensureConnected(input.accountId, {
      authKey: input.authKey?.trim() || undefined,
      exitNodeIp: input.exitNodeIp?.trim() || undefined,
      exitNodeName: input.exitNodeName?.trim() || undefined,
      persist: true,
    });
    await this.audit?.({
      adminId: input.adminId,
      action: 'account.proxy.tailscale.connected',
      accountId: input.accountId,
      requestId: input.requestId,
      traceId: input.traceId,
      payload: {
        usedAuthKey: Boolean(input.authKey?.trim()),
        backendState: status.backendState,
        selectedExitNodeIp: status.selectedExitNodeIp ?? null,
      },
    });
    return status;
  }

  async disconnectTailscale(input: {
    adminId: string;
    accountId: string;
    purgeState?: boolean;
    requestId?: string;
    traceId?: string;
  }): Promise<{ stopped: boolean }> {
    await this.assertAccountAccess(input.adminId, input.accountId);
    await this.tailscaleGateway?.stopInstance(input.accountId, { purgeState: input.purgeState });
    await this.audit?.({
      adminId: input.adminId,
      action: 'account.proxy.tailscale.disconnected',
      accountId: input.accountId,
      requestId: input.requestId,
      traceId: input.traceId,
      payload: { purgeState: Boolean(input.purgeState) },
    });
    return { stopped: true };
  }

  async cleanupDeletedAccount(accountId: string): Promise<void> {
    await this.transport.publishInvalidation(accountId, 0).catch(() => undefined);
    await this.tailscaleGateway?.stopInstance(accountId, { purgeState: true }).catch(() => undefined);
  }

  async summariesForAccounts(adminId: string, accountIds: string[]): Promise<Map<string, AccountProxySummaryView>> {
    const records = await this.store.listAccountProxies(adminId, accountIds);
    const map = new Map<string, AccountProxySummaryView>();
    for (const record of records) {
      map.set(record.accountId, toAccountProxySummaryView(record));
    }
    return map;
  }

  async isProxyEnabled(adminId: string, accountId: string): Promise<boolean> {
    if (!accountId) return false;
    const record = await this.store.getAccountProxy(adminId, accountId);
    return isProxyModeEnabled(record?.mode);
  }

  async update(input: {
    adminId: string;
    accountId: string;
    config: AccountProxyInput;
    requestId?: string;
    traceId?: string;
  }): Promise<AccountProxyPublicView> {
    await this.assertAccountAccess(input.adminId, input.accountId);
    const normalized = normalizeAndValidateProxyInput(input.config, this.hostPolicy);
    const existing = await this.store.getAccountProxy(input.adminId, input.accountId);

    let passwordCiphertext: string | undefined;
    let passwordFingerprint: string | undefined;
    if (normalized.mode === 'proxy') {
      if (normalized.password !== undefined) {
        passwordCiphertext = encryptCredentialValue(normalized.password, this.encryptionKey);
        passwordFingerprint = credentialFingerprint(normalized.password);
      } else if (!normalized.clearPassword && existing?.mode === 'proxy' && existing.passwordCiphertext) {
        passwordCiphertext = existing.passwordCiphertext;
        passwordFingerprint = existing.passwordFingerprint;
      }
    }

    if (normalized.mode === 'tailscale_exit_node') {
      if (!this.tailscaleGateway?.configured) {
        throw new AccountProxyError('ACCOUNT_PROXY_UNREACHABLE', '服务端未启用 tailscale-gateway 托管服务，请通过 Compose 启动 tailscale-gateway');
      }
      const status = await this.tailscaleGateway.ensureConnected(input.accountId, {
        exitNodeIp: normalized.exitNodeIp,
        exitNodeName: normalized.exitNodeName,
        persist: true,
      });
      if (!status.running) {
        throw new AccountProxyError(
          'ACCOUNT_PROXY_UNREACHABLE',
          '该账号的 Tailscale 节点尚未完成登录认证，请先在页面输入 Auth Key 或点击授权链接完成接入',
          { statusCode: 422, retryable: false },
        );
      }
    }

    const saved = await this.store.upsertAccountProxy({
      adminId: input.adminId,
      accountId: input.accountId,
      mode: normalized.mode,
      protocol: normalized.protocol,
      host: normalized.host,
      port: normalized.port,
      username: normalized.username,
      passwordCiphertext,
      passwordFingerprint,
      exitNodeIp: normalized.exitNodeIp,
      exitNodeName: normalized.exitNodeName,
      failClosed: normalized.failClosed,
      expectedConfigVersion: input.config.expectedConfigVersion,
    });

    if (saved.mode !== 'tailscale_exit_node' && existing?.mode === 'tailscale_exit_node') {
      await this.tailscaleGateway?.stopInstance(input.accountId, { purgeState: false });
    }

    await this.transport.publishInvalidation(input.accountId, saved.configVersion);
    await this.onProxyChanged?.({ adminId: input.adminId, accountId: input.accountId, configVersion: saved.configVersion });
    await this.audit?.({
      adminId: input.adminId,
      action: 'account.proxy.updated',
      accountId: input.accountId,
      requestId: input.requestId,
      traceId: input.traceId,
      payload: {
        mode: saved.mode,
        protocol: saved.protocol ?? null,
        host: saved.host ?? null,
        port: saved.port ?? null,
        exitNodeIp: saved.exitNodeIp ?? null,
        exitNodeName: saved.exitNodeName ?? null,
        hasUsername: Boolean(saved.username),
        hasPassword: Boolean(saved.passwordCiphertext),
        failClosed: saved.failClosed,
        configVersion: saved.configVersion,
      },
    });

    const sharedCount = await this.countSharedAccountsForRecord(input.adminId, input.accountId, saved);
    return toAccountProxyPublicView(saved, input.accountId, sharedCount);
  }

  async resolveDraftProxy(input: {
    adminId?: string;
    accountId?: string;
    draft: AccountProxyInput;
  }): Promise<ResolvedAccountProxy> {
    const normalized = normalizeAndValidateProxyInput(input.draft, this.hostPolicy);
    if (normalized.mode === 'direct') {
      return { accountId: input.accountId ?? 'draft', mode: 'direct', sourceMode: 'direct', failClosed: true, configVersion: 0 };
    }
    if (normalized.mode === 'tailscale_exit_node') {
      return this.resolveTailscaleGatewayProxy({
        accountId: input.accountId ?? 'draft',
        exitNodeIp: normalized.exitNodeIp,
        exitNodeName: normalized.exitNodeName,
        configVersion: 0,
      });
    }
    let password = normalized.password;
    if (password === undefined && !normalized.clearPassword && input.adminId && input.accountId) {
      const existing = await this.store.getAccountProxy(input.adminId, input.accountId);
      const sameEndpoint = existing?.mode === 'proxy'
        && existing.protocol === normalized.protocol
        && existing.host === normalized.host
        && existing.port === normalized.port
        && (existing.username ?? undefined) === normalized.username;
      if (sameEndpoint && existing.passwordCiphertext) {
        password = this.decryptPassword(existing.passwordCiphertext);
      }
    }
    return {
      accountId: input.accountId ?? 'draft',
      mode: 'proxy',
      sourceMode: 'proxy',
      protocol: normalized.protocol,
      host: normalized.host,
      port: normalized.port,
      username: normalized.username,
      password,
      failClosed: true,
      configVersion: 0,
    };
  }

  async test(input: {
    adminId: string;
    accountId: string;
    draft?: AccountProxyInput;
    persistIfMatchesSaved?: boolean;
  }): Promise<AccountProxyTestResult> {
    await this.assertAccountAccess(input.adminId, input.accountId);
    const saved = await this.store.getAccountProxy(input.adminId, input.accountId);
    const resolved = input.draft
      ? await this.resolveDraftProxy({ adminId: input.adminId, accountId: input.accountId, draft: input.draft })
      : await this.resolveRuntimeProxy(input.adminId, input.accountId);

    const reportedMode: AccountProxyMode = resolved.sourceMode ?? resolved.mode;
    const endpoint = resolved.mode === 'proxy' ? formatProxyEndpointLabel(resolved) : undefined;
    const startedAt = Date.now();
    const checkedAt = new Date().toISOString();

    let restoreExitNodeAfterTest: { exitNodeIp?: string; exitNodeName?: string; clear?: boolean } | undefined;
    if (reportedMode === 'tailscale_exit_node' && resolved.exitNodeIp) {
      if (!this.tailscaleGateway?.configured) {
        throw new AccountProxyError('ACCOUNT_PROXY_UNREACHABLE', '服务端未启用 tailscale-gateway 托管服务');
      }
      const gwStatus = await this.tailscaleGateway.ensureConnected(input.accountId, {
        exitNodeIp: resolved.exitNodeIp,
        exitNodeName: resolved.exitNodeName,
        persist: false,
      });
      if (!gwStatus.running) {
        return {
          ok: false,
          mode: 'tailscale_exit_node',
          endpoint,
          latencyMs: Math.max(1, Date.now() - startedAt),
          xianyuReachable: false,
          errorCode: 'ACCOUNT_PROXY_UNREACHABLE',
          errorMessage: '该账号的 Tailscale 节点尚未完成登录认证，请先填入 Auth Key 或完成网页授权',
          checkedAt,
        };
      }
      if (saved?.mode === 'tailscale_exit_node' && saved.exitNodeIp && saved.exitNodeIp !== resolved.exitNodeIp) {
        restoreExitNodeAfterTest = { exitNodeIp: saved.exitNodeIp, exitNodeName: saved.exitNodeName };
      }
    }

    const handle = createFetchForResolvedProxy(resolved, {
      baseFetch: this.baseFetch,
      connectTimeoutMs: Math.min(this.connectTimeoutMs, 15_000),
    });

    let result: AccountProxyTestResult;
    try {
      const exitIp = await this.probeExitIp(handle.fetch, endpoint);
      const xianyuReachable = await this.probeXianyuReachability(handle.fetch);
      result = {
        ok: true,
        mode: reportedMode,
        endpoint,
        exitIp,
        latencyMs: Math.max(1, Date.now() - startedAt),
        xianyuReachable,
        checkedAt,
      };
    } catch (error) {
      const classified = classifyProxyTransportError(error, endpoint);
      result = {
        ok: false,
        mode: reportedMode,
        endpoint,
        latencyMs: Math.max(1, Date.now() - startedAt),
        xianyuReachable: false,
        errorCode: classified.code,
        errorMessage: classified.message,
        checkedAt,
      };
    } finally {
      await handle.close();
      if (restoreExitNodeAfterTest && this.tailscaleGateway?.configured) {
        await this.tailscaleGateway.ensureConnected(input.accountId, {
          exitNodeIp: restoreExitNodeAfterTest.exitNodeIp,
          exitNodeName: restoreExitNodeAfterTest.exitNodeName,
          persist: false,
        }).catch(() => undefined);
      }
    }

    const matchesSaved = Boolean(
      saved
      && saved.mode === reportedMode
      && (saved.mode === 'direct'
        || (saved.mode === 'tailscale_exit_node' && saved.exitNodeIp === resolved.exitNodeIp)
        || (saved.mode === 'proxy'
          && saved.protocol === resolved.protocol
          && saved.host === resolved.host
          && saved.port === resolved.port
          && (saved.username ?? undefined) === resolved.username)),
    );
    if ((input.persistIfMatchesSaved ?? true) && matchesSaved) {
      await this.store.recordAccountProxyCheck({
        adminId: input.adminId,
        accountId: input.accountId,
        status: result.ok ? 'ok' : 'failed',
        exitIp: result.exitIp,
        latencyMs: result.latencyMs,
        checkedAt: result.checkedAt,
        errorCode: result.errorCode,
        errorMessage: result.errorMessage,
      });
    }

    return result;
  }

  async resolveRuntimeProxy(adminId: string, accountId: string): Promise<ResolvedAccountProxy> {
    const record = await this.store.getAccountProxy(adminId, accountId);
    if (!record || !isProxyModeEnabled(record.mode)) {
      return { accountId, mode: 'direct', sourceMode: 'direct', failClosed: true, configVersion: record?.configVersion ?? 1 };
    }
    if (record.mode === 'tailscale_exit_node') {
      return this.resolveTailscaleGatewayProxy({
        accountId: record.accountId,
        exitNodeIp: record.exitNodeIp,
        exitNodeName: record.exitNodeName,
        configVersion: record.configVersion,
      });
    }
    return this.decryptRecord(record);
  }

  async getFetchForAccount(adminId: string, accountId: string): Promise<typeof fetch> {
    return this.transport.getFetchForAccount(adminId, accountId);
  }

  async getWebSocketFactoryForAccount(adminId: string, accountId: string): Promise<{
    resolved: ResolvedAccountProxy;
    webSocketFactory: AccountWebSocketFactory;
    fetch: typeof fetch;
  }> {
    return this.transport.getWebSocketFactoryForAccount(adminId, accountId);
  }

  async prepareBrowserProxyForAccount(adminId: string, accountId: string): Promise<ChromiumProxyLaunchConfig> {
    return this.transport.prepareBrowserProxyForAccount(adminId, accountId);
  }

  async recordRuntimeTransportOutcome(input: {
    adminId: string;
    accountId: string;
    ok: boolean;
    errorCode?: string;
    errorMessage?: string;
  }): Promise<void> {
    try {
      const existing = await this.store.getAccountProxy(input.adminId, input.accountId);
      if (!existing || !isProxyModeEnabled(existing.mode)) return;
      if (input.ok && existing.lastCheckStatus === 'ok' && !existing.lastErrorCode) return;
      await this.store.recordAccountProxyCheck({
        adminId: input.adminId,
        accountId: input.accountId,
        status: input.ok ? 'ok' : 'failed',
        exitIp: existing.lastExitIp,
        latencyMs: existing.lastLatencyMs,
        checkedAt: new Date().toISOString(),
        errorCode: input.ok ? undefined : input.errorCode,
        errorMessage: input.ok ? undefined : input.errorMessage,
      });
    } catch {
      // Telemetry update must never break main transport path.
    }
  }

  private async countSharedAccountsForRecord(adminId: string, accountId: string, record: AccountProxyRecord | undefined): Promise<number> {
    if (!record) return 0;
    if (record.mode === 'proxy' && record.host && record.port) {
      return this.store.countSharedAccountProxyEndpoints(adminId, accountId, record.host, record.port);
    }
    if (record.mode === 'tailscale_exit_node' && record.exitNodeIp) {
      return this.store.countSharedTailscaleExitNodes(adminId, accountId, record.exitNodeIp);
    }
    return 0;
  }

  private resolveTailscaleGatewayProxy(input: {
    accountId: string;
    exitNodeIp?: string;
    exitNodeName?: string;
    configVersion: number;
  }): ResolvedAccountProxy {
    if (!input.exitNodeIp) {
      throw new AccountProxyError('ACCOUNT_PROXY_CONFIG_INVALID', 'Tailscale 出口节点 IP 缺失，已拦截直连');
    }
    if (!this.tailscaleGateway?.configured) {
      throw new AccountProxyError('ACCOUNT_PROXY_UNREACHABLE', '服务端未启用 tailscale-gateway 托管服务，已拦截直连');
    }
    return {
      accountId: input.accountId,
      mode: 'proxy',
      sourceMode: 'tailscale_exit_node',
      exitNodeIp: input.exitNodeIp,
      exitNodeName: input.exitNodeName,
      protocol: 'socks5h',
      host: this.tailscaleGateway.proxyHost,
      port: this.tailscaleGateway.socksPort,
      // Bind every new tunnel to the DB-selected exit, including concurrent updates/tests.
      username: `${input.accountId}@${input.exitNodeIp}`,
      password: this.tailscaleGateway.token || undefined,
      failClosed: true,
      configVersion: input.configVersion,
    };
  }

  private decryptRecord(record: AccountProxyRecord): ResolvedAccountProxy {
    if (!record.protocol || !record.host || !record.port) {
      throw new AccountProxyError('ACCOUNT_PROXY_CONFIG_INVALID', '账号代理配置不完整，已拦截直连');
    }
    assertAllowedProxyHost(record.host, this.hostPolicy);
    const password = record.passwordCiphertext ? this.decryptPassword(record.passwordCiphertext) : undefined;
    return {
      accountId: record.accountId,
      mode: 'proxy',
      sourceMode: 'proxy',
      protocol: record.protocol,
      host: record.host,
      port: record.port,
      username: record.username,
      password,
      failClosed: record.failClosed,
      configVersion: record.configVersion,
    };
  }

  private decryptPassword(ciphertext: string): string {
    try {
      return decryptCredentialValue(ciphertext, this.encryptionKey);
    } catch (error) {
      throw new AccountProxyError('ACCOUNT_PROXY_CONFIG_INVALID', '代理密码密文无法解密，请重新保存代理配置', { statusCode: 500, retryable: false, cause: error });
    }
  }

  private async assertAccountAccess(adminId: string, accountId: string): Promise<void> {
    if (!accountId || !await this.store.hasAccountScope(adminId, accountId)) {
      throw new AccountProxyError('ACCOUNT_PROXY_CONFIG_INVALID', '无权访问该账号的代理配置', { statusCode: 403, retryable: false });
    }
    const account = await this.store.getAccount(adminId, accountId);
    if (!account) {
      throw new AccountProxyError('ACCOUNT_PROXY_CONFIG_INVALID', '账号不存在', { statusCode: 404, retryable: false });
    }
  }

  private async probeExitIp(fetchImpl: typeof fetch, endpointLabel?: string): Promise<string> {
    let lastError: unknown;
    for (const url of this.testIpUrls) {
      try {
        const response = await fetchImpl(url, {
          method: 'GET',
          headers: { accept: 'application/json, text/plain;q=0.9' },
          signal: AbortSignal.timeout(12_000),
        });
        if (!response.ok) throw new Error(`HTTP_${response.status}`);
        const text = (await response.text()).trim();
        const ip = extractIpFromProbeBody(text);
        if (ip) return ip;
        throw new Error('PROBE_IP_MISSING');
      } catch (error) {
        lastError = error;
      }
    }
    throw classifyProxyTransportError(lastError ?? new Error('PROXY_PROBE_FAILED'), endpointLabel);
  }

  private async probeXianyuReachability(fetchImpl: typeof fetch): Promise<boolean> {
    try {
      const response = await fetchImpl(this.testXianyuUrl, {
        method: 'GET',
        redirect: 'manual',
        headers: { accept: 'text/html,*/*;q=0.8' },
        signal: AbortSignal.timeout(12_000),
      });
      return response.status > 0 && response.status < 500;
    } catch {
      return false;
    }
  }
}

function extractIpFromProbeBody(raw: string): string | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const candidate = String(parsed.ip ?? parsed.origin ?? parsed.query ?? '').trim();
    if (candidate && isIP(candidate) > 0) return candidate;
  } catch {
    // Plain-text IP endpoint.
  }
  const firstToken = raw.split(/[\s,]+/u)[0]?.trim() ?? '';
  if (firstToken && isIP(firstToken) > 0) return firstToken;
  return undefined;
}
