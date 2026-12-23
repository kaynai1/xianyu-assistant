import { useCallback, useEffect, useRef, useState } from 'react';
import type { AccountProxyApi } from './proxy-api';
import type {
  AccountProxySaveInput,
  AccountProxySettingsState,
  AccountProxyTestInput,
  AccountProxyTestResultVM,
  TailscaleConnectInput,
  TailscaleGatewayStatusVM,
} from './types';

export interface AccountProxyTestState {
  phase: 'idle' | 'testing' | 'done' | 'error';
  result: AccountProxyTestResultVM | null;
  error: string | null;
}

export interface TailscaleControlState {
  phase: 'idle' | 'loading' | 'connecting' | 'ready' | 'error';
  status: TailscaleGatewayStatusVM | null;
  error: string | null;
}

export interface AccountProxySettingsController {
  state: AccountProxySettingsState;
  testState: AccountProxyTestState;
  tailscaleState: TailscaleControlState;
  reload(): Promise<void>;
  save(input: Omit<AccountProxySaveInput, 'accountId'>): Promise<void>;
  test(input?: Omit<AccountProxyTestInput, 'accountId'>): Promise<AccountProxyTestResultVM | null>;
  clearTest(): void;
  refreshTailscaleStatus(): Promise<TailscaleGatewayStatusVM | null>;
  connectTailscale(input?: Omit<TailscaleConnectInput, 'accountId'>): Promise<TailscaleGatewayStatusVM | null>;
  disconnectTailscale(purgeState?: boolean): Promise<void>;
}

export function useAccountProxySettingsController(
  api: AccountProxyApi,
  accountId?: string,
): AccountProxySettingsController {
  const [state, setState] = useState<AccountProxySettingsState>({
    phase: accountId ? 'loading' : 'idle',
    data: null,
    error: null,
  });
  const [testState, setTestState] = useState<AccountProxyTestState>({
    phase: 'idle',
    result: null,
    error: null,
  });
  const [tailscaleState, setTailscaleState] = useState<TailscaleControlState>({
    phase: 'idle',
    status: null,
    error: null,
  });
  const requestSeqRef = useRef(0);

  const reload = useCallback(async () => {
    if (!accountId) {
      setState({ phase: 'idle', data: null, error: null });
      setTestState({ phase: 'idle', result: null, error: null });
      setTailscaleState({ phase: 'idle', status: null, error: null });
      return;
    }
    const seq = ++requestSeqRef.current;
    setState((prev) => ({
      phase: 'loading',
      data: prev.data?.accountId === accountId ? prev.data : null,
      error: null,
    }));
    try {
      const data = await api.get(accountId);
      if (seq !== requestSeqRef.current) return;
      setState({ phase: 'success', data, error: null });
    } catch (error) {
      if (seq !== requestSeqRef.current) return;
      setState((prev) => ({
        phase: 'error',
        data: prev.data?.accountId === accountId ? prev.data : null,
        error: error instanceof Error ? error.message : '读取账号代理配置失败，请重试。',
      }));
    }
  }, [api, accountId]);

  useEffect(() => {
    setTestState({ phase: 'idle', result: null, error: null });
    setTailscaleState({ phase: 'idle', status: null, error: null });
    void reload();
  }, [reload]);

  const save = useCallback(async (input: Omit<AccountProxySaveInput, 'accountId'>) => {
    if (!accountId) return;
    const seq = ++requestSeqRef.current;
    setState((prev) => ({ ...prev, phase: 'submitting', error: null }));
    try {
      const saved = await api.save({ ...input, accountId });
      if (seq !== requestSeqRef.current) return;
      setState({ phase: 'saved', data: saved, error: null, lastAction: 'saved' });
    } catch (error) {
      if (seq !== requestSeqRef.current) return;
      setState((prev) => ({
        ...prev,
        phase: 'error',
        error: error instanceof Error ? error.message : '保存代理配置失败，请检查配置后重试。',
      }));
      throw error;
    }
  }, [api, accountId]);

  const test = useCallback(async (input?: Omit<AccountProxyTestInput, 'accountId'>) => {
    if (!accountId) return null;
    setTestState({ phase: 'testing', result: null, error: null });
    try {
      const result = await api.test({ ...(input ?? {}), accountId });
      setTestState({ phase: 'done', result, error: null });
      try {
        const latest = await api.get(accountId);
        setState((prev) => prev.data?.accountId === accountId ? { ...prev, data: latest } : prev);
      } catch {
        // Keep test result visible even if background refresh fails.
      }
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : '代理连通性测试失败，请检查主机、端口和 Tailscale 网络。';
      setTestState({ phase: 'error', result: null, error: message });
      return null;
    }
  }, [api, accountId]);

  const clearTest = useCallback(() => {
    setTestState({ phase: 'idle', result: null, error: null });
  }, []);

  const refreshTailscaleStatus = useCallback(async () => {
    if (!accountId || !api.getTailscaleStatus) return null;
    setTailscaleState((prev) => ({ ...prev, phase: prev.status ? prev.phase : 'loading', error: null }));
    try {
      const status = await api.getTailscaleStatus(accountId);
      setTailscaleState({ phase: 'ready', status, error: status.errorMessage ?? null });
      return status;
    } catch (error) {
      const message = error instanceof Error ? error.message : '查询 Tailscale 托管节点状态失败';
      setTailscaleState((prev) => ({ phase: 'error', status: prev.status, error: message }));
      return null;
    }
  }, [api, accountId]);

  const connectTailscale = useCallback(async (input?: Omit<TailscaleConnectInput, 'accountId'>) => {
    if (!accountId || !api.connectTailscale) return null;
    setTailscaleState((prev) => ({ ...prev, phase: 'connecting', error: null }));
    try {
      const status = await api.connectTailscale({ ...(input ?? {}), accountId });
      setTailscaleState({ phase: 'ready', status, error: status.errorMessage ?? null });
      return status;
    } catch (error) {
      const message = error instanceof Error ? error.message : '连接 Tailscale 失败，请检查 Auth Key 或托管网关状态';
      setTailscaleState((prev) => ({ phase: 'error', status: prev.status, error: message }));
      return null;
    }
  }, [api, accountId]);

  const disconnectTailscale = useCallback(async (purgeState = false) => {
    if (!accountId || !api.disconnectTailscale) return;
    setTailscaleState((prev) => ({ ...prev, phase: 'connecting', error: null }));
    try {
      await api.disconnectTailscale(accountId, purgeState);
      if (api.getTailscaleStatus) {
        const status = await api.getTailscaleStatus(accountId);
        setTailscaleState({ phase: 'ready', status, error: null });
      } else {
        setTailscaleState({ phase: 'idle', status: null, error: null });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : '断开 Tailscale 托管节点失败';
      setTailscaleState((prev) => ({ phase: 'error', status: prev.status, error: message }));
    }
  }, [api, accountId]);

  return {
    state,
    testState,
    tailscaleState,
    reload,
    save,
    test,
    clearTest,
    refreshTailscaleStatus,
    connectTailscale,
    disconnectTailscale,
  };
}
