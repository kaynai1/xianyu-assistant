export type CredentialStatus = 'active' | 'disabled' | 'rotating' | 'revoked';

export interface CredentialRefVM {
  id: string;
  accountId: string;
  kind: 'api_key';
  purpose: 'model_client';
  label?: string;
  status: CredentialStatus;
  version: number;
  provider: string;
  alias: string;
  fingerprint: string;
  metadata: Record<string, string>;
  lastRotatedAt?: string;
  createdAt: string;
  updatedAt: string;
  canReveal: false;
}

export interface CredentialListVM {
  accountId: string;
  items: CredentialRefVM[];
}

export type SettingsLoadPhase = 'idle' | 'loading' | 'empty' | 'success' | 'error' | 'submitting' | 'saved';

export interface SettingsState {
  phase: SettingsLoadPhase;
  data: CredentialListVM | null;
  error: string | null;
  lastAction?: string;
}

export type AutoReplyAgentSendMode = 'simulate' | 'live';

export interface AutoReplyAgentConfigVM {
  enabled: boolean;
  systemPrompt: string;
  userPromptTemplate: string;
  maxLoops: number;
  maxToolCalls: number;
  toolTimeoutSeconds: number;
  totalTimeoutSeconds: number;
  maxHistory: number;
  maxReplyLength: number;
  replySegmentDelaySeconds: number;
  /** Legacy response field retained for backward compatibility; the UI no longer edits it. */
  debounceMs?: number;
  sendDelaySeconds: number;
  sendMode: AutoReplyAgentSendMode;
  accountId: string;
  updatedByAdminId?: string;
  configVersion: number;
  configDigest: string;
  createdAt: string;
  updatedAt: string;
}

export interface AutoReplyAgentSettingsState {
  phase: SettingsLoadPhase;
  data: AutoReplyAgentConfigVM | null;
  error: string | null;
  lastAction?: string;
}

export type OpenAIConfigRole = 'primary' | 'backup';
export type OpenAIWireApi = 'responses' | 'chat';
export type OpenAIConnectivityState = 'unknown' | 'passed' | 'failed';

export interface OpenAIConfigVM {
  id?: string;
  accountId: string;
  role: OpenAIConfigRole;
  provider: string;
  alias: string;
  label?: string;
  baseUrl: string;
  model: string;
  reasoningEffort?: string;
  wireApi: OpenAIWireApi;
  timeoutMs: number;
  probeStrategy?: 'models' | 'completion' | 'health_url' | 'none';
  probeUrl?: string;
  probeModel?: string;
  probeTimeoutMs?: number;
  status: CredentialStatus;
  version: number;
  fingerprint?: string;
  apiKeyConfigured: boolean;
  apiKeyHint?: string;
  lastConnectivity?: OpenAIConnectivityState;
  lastConnectivityAt?: string;
  createdAt?: string;
  updatedAt?: string;
  canReveal: false;
}

export type ModelProviderCircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';
export type OpenAIRoutingMode = 'auto' | 'manual_primary' | 'manual_backup';

export interface OpenAIProviderStateVM {
  role: OpenAIConfigRole;
  state: ModelProviderCircuitState;
  failureCount: number;
  cooldownUntil?: string;
  nextProbeAt?: string;
  generation: number;
  lastTransitionReason?: string;
}

export interface OpenAIProviderRefVM { role: OpenAIConfigRole; id?: string; provider: string; model: string; }

export interface OpenAIRuntimeVM {
  feature_enabled?: boolean;
  mode: OpenAIRoutingMode;
  preferred_provider: OpenAIProviderRefVM | null;
  effective_provider: OpenAIProviderRefVM | null;
  last_successful_provider: OpenAIProviderRefVM | null;
  last_served_at?: string;
  observed_at: string;
  provider_states: Partial<Record<OpenAIConfigRole, OpenAIProviderStateVM>>;
  cooldown_until?: string;
  next_probe_at?: string;
  last_transition_reason?: string;
  config_generation: number;
  routing_version: number;
  server_time: string;
}

export interface OpenAIConfigListVM {
  accountId: string;
  items: OpenAIConfigVM[];
  runtime?: OpenAIRuntimeVM;
}

export interface OpenAIModelsState {
  phase: 'idle' | 'loading' | 'success' | 'empty' | 'error';
  items: string[];
  error: string | null;
}

export interface OpenAISettingsState {
  phase: SettingsLoadPhase;
  data: OpenAIConfigListVM | null;
  error: string | null;
  lastAction?: string;
}

export type AccountProxyMode = 'direct' | 'proxy' | 'tailscale_exit_node';
export type AccountProxyProtocol = 'socks5h' | 'http' | 'https';

export interface TailscaleExitNodePeerVM {
  id: string;
  hostName: string;
  dnsName?: string;
  ip: string;
  ips: string[];
  online: boolean;
  os: string;
  active: boolean;
}

export interface TailscaleGatewayStatusVM {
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
  exitNodes: TailscaleExitNodePeerVM[];
  errorMessage?: string;
}

export interface AccountProxyConfigVM {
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
  lastCheckStatus?: 'ok' | 'failed';
  lastExitIp?: string;
  lastLatencyMs?: number;
  lastCheckedAt?: string;
  lastErrorCode?: string;
  lastErrorMessage?: string;
  updatedAt?: string;
}

export interface AccountProxySaveInput {
  accountId: string;
  mode: AccountProxyMode;
  protocol?: AccountProxyProtocol;
  host?: string;
  port?: number;
  username?: string;
  password?: string;
  clearPassword?: boolean;
  exitNodeIp?: string;
  exitNodeName?: string;
  failClosed?: boolean;
  expectedConfigVersion?: number;
}

export interface AccountProxyTestInput {
  accountId: string;
  mode?: AccountProxyMode;
  protocol?: AccountProxyProtocol;
  host?: string;
  port?: number;
  username?: string;
  password?: string;
  clearPassword?: boolean;
  exitNodeIp?: string;
  exitNodeName?: string;
  failClosed?: boolean;
}

export interface TailscaleConnectInput {
  accountId: string;
  authKey?: string;
  exitNodeIp?: string;
  exitNodeName?: string;
}

export interface AccountProxyTestResultVM {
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

export interface AccountProxySettingsState {
  phase: SettingsLoadPhase;
  data: AccountProxyConfigVM | null;
  error: string | null;
  lastAction?: string;
}
