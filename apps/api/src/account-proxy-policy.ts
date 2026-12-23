import { isIP } from 'node:net';

export type AccountProxyMode = 'direct' | 'proxy' | 'tailscale_exit_node';
export type AccountProxyProtocol = 'socks5h' | 'http' | 'https';
export type AccountProxyCheckStatus = 'ok' | 'failed';

export function isProxyModeEnabled(mode: AccountProxyMode | undefined): boolean {
  return mode === 'proxy' || mode === 'tailscale_exit_node';
}
export type AccountProxyErrorCode =
  | 'ACCOUNT_PROXY_CONFIG_INVALID'
  | 'ACCOUNT_PROXY_HOST_FORBIDDEN'
  | 'ACCOUNT_PROXY_PROTOCOL_UNSUPPORTED'
  | 'ACCOUNT_PROXY_AUTH_FAILED'
  | 'ACCOUNT_PROXY_TIMEOUT'
  | 'ACCOUNT_PROXY_UNREACHABLE';

export interface AccountProxyRecord {
  accountId: string;
  mode: AccountProxyMode;
  protocol?: AccountProxyProtocol;
  host?: string;
  port?: number;
  username?: string;
  passwordCiphertext?: string;
  passwordFingerprint?: string;
  exitNodeIp?: string;
  exitNodeName?: string;
  failClosed: boolean;
  configVersion: number;
  lastCheckStatus?: AccountProxyCheckStatus;
  lastExitIp?: string;
  lastLatencyMs?: number;
  lastCheckedAt?: string;
  lastErrorCode?: string;
  lastErrorMessage?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ResolvedAccountProxy {
  accountId: string;
  mode: 'direct' | 'proxy';
  sourceMode?: AccountProxyMode;
  exitNodeIp?: string;
  exitNodeName?: string;
  protocol?: AccountProxyProtocol;
  host?: string;
  port?: number;
  username?: string;
  password?: string;
  failClosed: boolean;
  configVersion: number;
}

export interface AccountProxyPublicView {
  accountId: string;
  mode: AccountProxyMode;
  protocol?: AccountProxyProtocol;
  host?: string;
  port?: number;
  username?: string;
  hasPassword: boolean;
  passwordFingerprint?: string;
  exitNodeIp?: string;
  exitNodeName?: string;
  failClosed: boolean;
  configVersion: number;
  sharedEndpointAccountCount: number;
  lastCheckStatus?: AccountProxyCheckStatus;
  lastExitIp?: string;
  lastLatencyMs?: number;
  lastCheckedAt?: string;
  lastErrorCode?: string;
  lastErrorMessage?: string;
  updatedAt?: string;
}

export interface AccountProxySummaryView {
  mode: AccountProxyMode;
  protocol?: AccountProxyProtocol;
  host?: string;
  port?: number;
  exitNodeIp?: string;
  exitNodeName?: string;
  status: 'direct' | 'active' | 'error';
  lastExitIp?: string;
  lastCheckedAt?: string;
  lastErrorCode?: string;
}

export interface AccountProxyInput {
  mode?: string;
  proxyUrl?: string;
  protocol?: string;
  host?: string;
  port?: number | string;
  username?: string;
  password?: string;
  clearPassword?: boolean;
  exitNodeIp?: string;
  exitNodeName?: string;
  failClosed?: boolean;
  expectedConfigVersion?: number;
}

export interface AccountProxyHostPolicyOptions {
  allowLoopback?: boolean;
  allowedCidrs?: string[];
  allowedHosts?: string[];
}

export interface NormalizedAccountProxyInput {
  mode: AccountProxyMode;
  protocol?: AccountProxyProtocol;
  host?: string;
  port?: number;
  username?: string;
  password?: string;
  clearPassword: boolean;
  exitNodeIp?: string;
  exitNodeName?: string;
  failClosed: boolean;
}

export class AccountProxyError extends Error {
  readonly code: AccountProxyErrorCode;
  readonly statusCode: number;
  readonly retryable: boolean;

  constructor(code: AccountProxyErrorCode, message: string, options: { statusCode?: number; retryable?: boolean; cause?: unknown } = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'AccountProxyError';
    this.code = code;
    this.statusCode = options.statusCode ?? (code === 'ACCOUNT_PROXY_UNREACHABLE' || code === 'ACCOUNT_PROXY_TIMEOUT' ? 502 : 422);
    this.retryable = options.retryable ?? (code === 'ACCOUNT_PROXY_UNREACHABLE' || code === 'ACCOUNT_PROXY_TIMEOUT');
  }
}

export function isAccountProxyError(error: unknown): error is AccountProxyError {
  if (error instanceof AccountProxyError) return true;
  if (!error || typeof error !== 'object') return false;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && code.startsWith('ACCOUNT_PROXY_');
}

export function isAccountProxyErrorCode(code: string | undefined): boolean {
  return typeof code === 'string' && code.startsWith('ACCOUNT_PROXY_');
}

export function normalizeProxyProtocol(raw: string | undefined): AccountProxyProtocol {
  const value = (raw ?? '').trim().toLowerCase().replace(/:$/, '');
  if (value === 'socks5' || value === 'socks5h') return 'socks5h';
  if (value === 'http') return 'http';
  if (value === 'https') return 'https';
  throw new AccountProxyError('ACCOUNT_PROXY_PROTOCOL_UNSUPPORTED', '仅支持 socks5h、socks5、http 或 https 代理协议');
}

const INTERNAL_INFRA_HOSTS = new Set([
  'postgres',
  'postgresql',
  'redis',
  'object-storage',
  'minio',
  'api',
  'worker',
  'tailscale-gateway',
  'metadata',
  'metadata.google.internal',
  'metadata.google.com',
  'instance-data',
]);

export function normalizeAndValidateProxyInput(
  input: AccountProxyInput,
  policy: AccountProxyHostPolicyOptions = {},
): NormalizedAccountProxyInput {
  const modeRaw = (input.mode ?? (input.exitNodeIp ? 'tailscale_exit_node' : (input.proxyUrl || input.host ? 'proxy' : 'direct'))).trim().toLowerCase();
  if (modeRaw !== 'direct' && modeRaw !== 'proxy' && modeRaw !== 'tailscale_exit_node') {
    throw new AccountProxyError('ACCOUNT_PROXY_CONFIG_INVALID', '代理模式仅支持 direct、proxy 或 tailscale_exit_node');
  }
  if (modeRaw === 'direct') {
    return {
      mode: 'direct',
      clearPassword: true,
      failClosed: true,
    };
  }
  if (modeRaw === 'tailscale_exit_node') {
    const exitNodeIp = normalizeTailscaleExitNodeIp(input.exitNodeIp);
    const exitNodeName = normalizeOptionalCredentialPart(input.exitNodeName, '出口设备名称', 128);
    const failClosed = input.failClosed !== false;
    if (!failClosed) {
      throw new AccountProxyError('ACCOUNT_PROXY_CONFIG_INVALID', '开启代理时必须启用强制代理（Fail-Closed），禁止回退服务器直连');
    }
    return {
      mode: 'tailscale_exit_node',
      exitNodeIp,
      ...(exitNodeName !== undefined ? { exitNodeName } : {}),
      clearPassword: true,
      failClosed: true,
    };
  }

  let protocolRaw = input.protocol;
  let hostRaw = input.host;
  let portRaw = input.port;
  let usernameRaw = input.username;
  let passwordRaw = input.password;

  if (typeof input.proxyUrl === 'string' && input.proxyUrl.trim()) {
    const parsed = parseProxyUrl(input.proxyUrl.trim());
    protocolRaw = protocolRaw ?? parsed.protocol;
    hostRaw = hostRaw ?? parsed.host;
    portRaw = portRaw ?? parsed.port;
    usernameRaw = usernameRaw ?? parsed.username;
    passwordRaw = passwordRaw ?? parsed.password;
  }

  const protocol = normalizeProxyProtocol(protocolRaw);
  const host = normalizeProxyHost(hostRaw);
  const port = normalizeProxyPort(portRaw);
  assertAllowedProxyHost(host, policy);

  const username = normalizeOptionalCredentialPart(usernameRaw, '用户名', 128);
  const password = normalizeOptionalCredentialPart(passwordRaw, '密码', 256);
  const clearPassword = Boolean(input.clearPassword);
  // Fail-closed is mandatory for proxy mode: never silently fall back to server direct IP.
  const failClosed = input.failClosed !== false;
  if (!failClosed) {
    throw new AccountProxyError('ACCOUNT_PROXY_CONFIG_INVALID', '开启代理时必须启用强制代理（Fail-Closed），禁止回退服务器直连');
  }

  return {
    mode: 'proxy',
    protocol,
    host,
    port,
    ...(username !== undefined ? { username } : {}),
    ...(password !== undefined ? { password } : {}),
    clearPassword,
    failClosed: true,
  };
}

export function parseProxyUrl(raw: string): {
  protocol: AccountProxyProtocol;
  host: string;
  port: number;
  username?: string;
  password?: string;
} {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new AccountProxyError('ACCOUNT_PROXY_CONFIG_INVALID', '代理地址格式无效，请使用 socks5h://host:port 或 http://host:port');
  }
  if (parsed.pathname && parsed.pathname !== '/' || parsed.search || parsed.hash) {
    throw new AccountProxyError('ACCOUNT_PROXY_CONFIG_INVALID', '代理地址不能包含路径、查询参数或片段');
  }
  const protocol = normalizeProxyProtocol(parsed.protocol);
  const host = normalizeProxyHost(parsed.hostname);
  const port = normalizeProxyPort(parsed.port);
  const username = parsed.username ? decodeURIComponent(parsed.username) : undefined;
  const password = parsed.password ? decodeURIComponent(parsed.password) : undefined;
  return { protocol, host, port, username, password };
}

export function normalizeProxyHost(raw: string | undefined): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed || trimmed.length > 253) {
    throw new AccountProxyError('ACCOUNT_PROXY_CONFIG_INVALID', '代理主机地址不能为空且长度不能超过 253 字符');
  }
  if (/[\s/?#@\x00-\x1f\x7f]/u.test(trimmed)) {
    throw new AccountProxyError('ACCOUNT_PROXY_CONFIG_INVALID', '代理主机地址包含非法字符');
  }
  const unbracketed = trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed;
  const lower = unbracketed.toLowerCase().replace(/\.$/, '');
  if (!lower) throw new AccountProxyError('ACCOUNT_PROXY_CONFIG_INVALID', '代理主机地址无效');
  const ipVersion = isIP(lower);
  if (ipVersion === 0) {
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/u.test(lower)) {
      throw new AccountProxyError('ACCOUNT_PROXY_CONFIG_INVALID', '代理主机名格式无效');
    }
  }
  return lower;
}

export function normalizeProxyPort(raw: number | string | undefined): number {
  const num = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw.trim()) : NaN;
  if (!Number.isInteger(num) || num < 1 || num > 65535) {
    throw new AccountProxyError('ACCOUNT_PROXY_CONFIG_INVALID', '代理端口必须是 1 到 65535 之间的整数');
  }
  return num;
}

export function normalizeTailscaleExitNodeIp(raw: string | undefined): string {
  const trimmed = (raw ?? '').trim().replace(/^\[|\]$/g, '');
  if (!trimmed) {
    throw new AccountProxyError('ACCOUNT_PROXY_CONFIG_INVALID', '请选择或填写 Tailscale 出口节点的 IP 地址（如 100.x.y.z）');
  }
  const version = isIP(trimmed);
  if (version === 0) {
    throw new AccountProxyError('ACCOUNT_PROXY_CONFIG_INVALID', 'Tailscale 出口节点地址必须是有效的 IPv4 或 IPv6 地址');
  }
  assertAllowedProxyHost(trimmed, { allowLoopback: false });
  return trimmed;
}

function normalizeOptionalCredentialPart(raw: string | undefined, label: string, maxLen: number): string | undefined {
  if (raw === undefined) return undefined;
  const value = raw.trim();
  if (!value) return undefined;
  if (value.length > maxLen) throw new AccountProxyError('ACCOUNT_PROXY_CONFIG_INVALID', `代理${label}长度不能超过 ${maxLen} 字符`);
  if (/[\r\n\x00-\x1f\x7f]/u.test(value)) throw new AccountProxyError('ACCOUNT_PROXY_CONFIG_INVALID', `代理${label}包含非法控制字符`);
  return value;
}

export function assertAllowedProxyHost(host: string, policy: AccountProxyHostPolicyOptions = {}): void {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!normalized) throw new AccountProxyError('ACCOUNT_PROXY_HOST_FORBIDDEN', '代理主机不能为空');

  const allowLoopback = Boolean(policy.allowLoopback);
  const ipVersion = isIP(normalized);

  // Always block cloud metadata & internal Docker/infrastructure hostnames.
  if (INTERNAL_INFRA_HOSTS.has(normalized) || normalized.endsWith('.metadata.google.internal')) {
    throw new AccountProxyError('ACCOUNT_PROXY_HOST_FORBIDDEN', `出于安全限制，不允许将代理指向内部服务或元数据主机 (${normalized})`);
  }

  if (normalized === 'localhost' || normalized.endsWith('.localhost')) {
    if (!allowLoopback) {
      throw new AccountProxyError('ACCOUNT_PROXY_HOST_FORBIDDEN', '默认禁止将代理指向本机回环地址');
    }
  }

  if (ipVersion === 4) {
    const ipv4 = parseIpv4(normalized);
    if (ipv4 === undefined) throw new AccountProxyError('ACCOUNT_PROXY_CONFIG_INVALID', '代理 IPv4 地址无效');
    // 169.254.0.0/16 (Link-Local / AWS, GCP, Azure metadata)
    if (inIpv4Cidr(ipv4, '169.254.0.0/16')) {
      throw new AccountProxyError('ACCOUNT_PROXY_HOST_FORBIDDEN', '禁止将代理指向云元数据或链路本地网段 (169.254.0.0/16)');
    }
    // 100.100.100.200 (Alibaba Cloud instance metadata) & 100.100.2.136/138 (Aliyun internal DNS).
    // Do NOT block all of 100.100.0.0/16 because Tailscale allocates real node IPs inside 100.64.0.0/10 (including 100.100.x.y).
    if (normalized === '100.100.100.200' || normalized === '100.100.2.136' || normalized === '100.100.2.138') {
      throw new AccountProxyError('ACCOUNT_PROXY_HOST_FORBIDDEN', `禁止将代理指向云厂商内部元数据或基础服务地址 (${normalized})`);
    }
    // 0.0.0.0/8 (unspecified)
    if (inIpv4Cidr(ipv4, '0.0.0.0/8')) {
      throw new AccountProxyError('ACCOUNT_PROXY_HOST_FORBIDDEN', '禁止将代理指向未指定地址 (0.0.0.0/8)');
    }
    // 127.0.0.0/8 (loopback)
    if (inIpv4Cidr(ipv4, '127.0.0.0/8') && !allowLoopback) {
      throw new AccountProxyError('ACCOUNT_PROXY_HOST_FORBIDDEN', '默认禁止将代理指向回环地址 (127.0.0.0/8)');
    }
  } else if (ipVersion === 6) {
    // IPv4-mapped IPv6 (e.g. ::ffff:169.254.169.254 or ::ffff:100.100.100.200)
    const mapped = normalized.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/u);
    if (mapped) {
      assertAllowedProxyHost(mapped[1], policy);
      return;
    }
    if (normalized === '::' || normalized.startsWith('fe80:') || normalized.startsWith('fe9') || normalized.startsWith('fea') || normalized.startsWith('feb') || normalized === 'fd00:ec2::254') {
      throw new AccountProxyError('ACCOUNT_PROXY_HOST_FORBIDDEN', '禁止将代理指向链路本地或元数据 IPv6 地址');
    }
    if (normalized === '::1' && !allowLoopback) {
      throw new AccountProxyError('ACCOUNT_PROXY_HOST_FORBIDDEN', '默认禁止将代理指向 IPv6 回环地址 (::1)');
    }
  }

  // Optional strict operator allowlist (e.g. lock production to Tailscale 100.64.0.0/10 + *.ts.net).
  const allowedCidrs = (policy.allowedCidrs ?? []).map((item) => item.trim()).filter(Boolean);
  const allowedHosts = (policy.allowedHosts ?? []).map((item) => item.trim().toLowerCase()).filter(Boolean);
  if (allowedCidrs.length > 0 || allowedHosts.length > 0) {
    const matchedHost = allowedHosts.some((rule) => matchesHostPattern(normalized, rule));
    const matchedCidr = ipVersion === 4 && (() => {
      const ipv4 = parseIpv4(normalized);
      return ipv4 !== undefined && allowedCidrs.some((cidr) => inIpv4Cidr(ipv4, cidr));
    })();
    if (!matchedHost && !matchedCidr) {
      throw new AccountProxyError('ACCOUNT_PROXY_HOST_FORBIDDEN', `代理主机 ${normalized} 不在服务端允许的代理白名单范围内`);
    }
  }
}

export function formatProxyUrl(proxy: Pick<ResolvedAccountProxy, 'protocol' | 'host' | 'port' | 'username' | 'password'>, options: { includeAuth?: boolean; chromiumSocksScheme?: boolean } = {}): string {
  if (!proxy.protocol || !proxy.host || !proxy.port) {
    throw new AccountProxyError('ACCOUNT_PROXY_CONFIG_INVALID', '代理配置不完整');
  }
  const scheme = options.chromiumSocksScheme && proxy.protocol === 'socks5h' ? 'socks5' : proxy.protocol;
  const hostPart = isIP(proxy.host) === 6 ? `[${proxy.host}]` : proxy.host;
  if (options.includeAuth && (proxy.username || proxy.password)) {
    const user = encodeURIComponent(proxy.username ?? '');
    const pass = encodeURIComponent(proxy.password ?? '');
    return `${scheme}://${user}:${pass}@${hostPart}:${proxy.port}`;
  }
  return `${scheme}://${hostPart}:${proxy.port}`;
}

export function formatProxyEndpointLabel(proxy: Pick<AccountProxyRecord, 'mode' | 'protocol' | 'host' | 'port' | 'exitNodeIp' | 'exitNodeName'> | Pick<ResolvedAccountProxy, 'sourceMode' | 'protocol' | 'host' | 'port' | 'exitNodeIp' | 'exitNodeName'>): string | undefined {
  const sourceMode = 'sourceMode' in proxy ? proxy.sourceMode : ('mode' in proxy ? proxy.mode : undefined);
  if (sourceMode === 'tailscale_exit_node' && proxy.exitNodeIp) {
    return proxy.exitNodeName
      ? `tailscale://${proxy.exitNodeName} (${proxy.exitNodeIp})`
      : `tailscale://${proxy.exitNodeIp}`;
  }
  if (!proxy.protocol || !proxy.host || !proxy.port) return undefined;
  const hostPart = isIP(proxy.host) === 6 ? `[${proxy.host}]` : proxy.host;
  return `${proxy.protocol}://${hostPart}:${proxy.port}`;
}

export function toAccountProxyPublicView(record: AccountProxyRecord | undefined, accountId: string, sharedEndpointAccountCount = 0): AccountProxyPublicView {
  if (!record) {
    return {
      accountId,
      mode: 'direct',
      hasPassword: false,
      failClosed: true,
      configVersion: 1,
      sharedEndpointAccountCount: 0,
    };
  }
  return {
    accountId: record.accountId,
    mode: record.mode,
    protocol: record.protocol,
    host: record.host,
    port: record.port,
    username: record.username,
    hasPassword: Boolean(record.passwordCiphertext),
    passwordFingerprint: record.passwordFingerprint,
    exitNodeIp: record.exitNodeIp,
    exitNodeName: record.exitNodeName,
    failClosed: record.failClosed,
    configVersion: record.configVersion,
    sharedEndpointAccountCount: isProxyModeEnabled(record.mode) ? sharedEndpointAccountCount : 0,
    lastCheckStatus: record.lastCheckStatus,
    lastExitIp: record.lastExitIp,
    lastLatencyMs: record.lastLatencyMs,
    lastCheckedAt: record.lastCheckedAt,
    lastErrorCode: record.lastErrorCode,
    lastErrorMessage: record.lastErrorMessage,
    updatedAt: record.updatedAt,
  };
}

export function toAccountProxySummaryView(record: AccountProxyRecord | undefined): AccountProxySummaryView {
  if (!record || !isProxyModeEnabled(record.mode)) {
    return { mode: 'direct', status: 'direct' };
  }
  const hasError = record.lastCheckStatus === 'failed' || Boolean(record.lastErrorCode);
  return {
    mode: record.mode,
    protocol: record.protocol,
    host: record.host,
    port: record.port,
    exitNodeIp: record.exitNodeIp,
    exitNodeName: record.exitNodeName,
    status: hasError ? 'error' : 'active',
    lastExitIp: record.lastExitIp,
    lastCheckedAt: record.lastCheckedAt,
    lastErrorCode: record.lastErrorCode,
  };
}

export function classifyProxyTransportError(error: unknown, endpointLabel?: string): AccountProxyError {
  if (error instanceof AccountProxyError) return error;
  const parts = collectErrorText(error);
  const combined = parts.join(' | ');
  const label = endpointLabel ? ` (${endpointLabel})` : '';
  if (/407|proxy authentication|authentication failed|not allowed by ruleset|user\/pass|auth/iu.test(combined)) {
    return new AccountProxyError('ACCOUNT_PROXY_AUTH_FAILED', `账号代理认证失败${label}，请检查用户名与密码`, { statusCode: 502, retryable: false, cause: error });
  }
  if (/timeout|timed out|ETIMEDOUT|ABORT_ERR|TimeoutError/iu.test(combined)) {
    return new AccountProxyError('ACCOUNT_PROXY_TIMEOUT', `账号代理连接超时${label}，已按强制策略拦截直连`, { statusCode: 504, retryable: true, cause: error });
  }
  return new AccountProxyError('ACCOUNT_PROXY_UNREACHABLE', `账号代理不可达${label}，已按强制策略拦截直连，请检查 Tailscale 与代理设备状态`, { statusCode: 502, retryable: true, cause: error });
}

function collectErrorText(error: unknown, depth = 0): string[] {
  if (!error || depth > 4) return [];
  if (typeof error === 'string') return [error];
  if (typeof error !== 'object') return [String(error)];
  const record = error as { name?: unknown; code?: unknown; message?: unknown; cause?: unknown };
  const result: string[] = [];
  if (typeof record.name === 'string') result.push(record.name);
  if (typeof record.code === 'string') result.push(record.code);
  if (typeof record.message === 'string') result.push(record.message);
  if (record.cause !== undefined) result.push(...collectErrorText(record.cause, depth + 1));
  return result;
}

function parseIpv4(ip: string): number | undefined {
  const parts = ip.split('.');
  if (parts.length !== 4) return undefined;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/u.test(part)) return undefined;
    const octet = Number(part);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return undefined;
    value = ((value << 8) | octet) >>> 0;
  }
  return value;
}

function inIpv4Cidr(ip: number, cidr: string): boolean {
  const [baseStr, prefixStr] = cidr.split('/');
  const base = parseIpv4(baseStr ?? '');
  const prefix = Number(prefixStr);
  if (base === undefined || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) return false;
  if (prefix === 0) return true;
  const mask = (0xffffffff << (32 - prefix)) >>> 0;
  return ((ip & mask) >>> 0) === ((base & mask) >>> 0);
}

function matchesHostPattern(host: string, pattern: string): boolean {
  if (pattern.startsWith('*.')) {
    const suffix = pattern.slice(1);
    return host.endsWith(suffix) && host.length > suffix.length;
  }
  return host === pattern;
}
