export type AccountStatus = 'pending' | 'connected' | 'degraded' | 'disconnected' | 'expired' | 'verification_required' | 'disabled';

export type AccountConnectionStatus = 'online' | 'offline' | 'connecting' | 'expired' | 'unknown';

export type AccountCredentialState = 'configured' | 'refresh_required' | 'missing' | 'unknown';

export interface AccountConnectionVM {
  status: AccountConnectionStatus;
  lastConnectedAt?: string;
  latencyMs?: number;
  failureCode?: string;
  failureMessage?: string;
}

export interface AccountProxySummaryVM {
  mode: 'direct' | 'proxy' | 'tailscale_exit_node';
  protocol?: 'socks5h' | 'http' | 'https';
  host?: string;
  port?: number;
  exitNodeIp?: string;
  exitNodeName?: string;
  status: 'direct' | 'active' | 'error';
  lastExitIp?: string;
  lastCheckedAt?: string;
  lastErrorCode?: string;
}

export interface AccountVM {
  id: string;
  platform: 'xianyu';
  sellerRef: string;
  displayName: string;
  remark?: string;
  avatarUrl?: string;
  platformUserId?: string;
  status: AccountStatus;
  connection: AccountConnectionVM;
  proxy?: AccountProxySummaryVM;
  enabled: boolean;
  aiEnabled?: boolean;
  credentialState: AccountCredentialState;
  version: number;
  updatedAt: string;
  riskCode?: string;
  riskSource?: string;
  riskFirstSeenAt?: string;
  degradedSource?: string;
}

export interface AccountListFilters {
  search?: string;
  status?: AccountStatus | 'all';
  connectionStatus?: AccountConnectionStatus | 'all';
  page?: number;
  pageSize?: number;
}

export interface AccountsPageVM {
  items: AccountVM[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

export type AccountsLoadPhase = 'idle' | 'loading' | 'success' | 'empty' | 'error';

export interface AccountsLoadError {
  code: 'NETWORK_ERROR' | 'FORBIDDEN' | 'UNKNOWN';
  message: string;
  retryable: boolean;
}

export interface AccountsState {
  phase: AccountsLoadPhase;
  data: AccountsPageVM | null;
  error: AccountsLoadError | null;
}
