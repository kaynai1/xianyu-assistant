import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createMockOrdersApi, type OrdersApi } from './api';
import type { OrderAutoDeliveryRetryResult, OrderDetailState, OrderFilters, OrdersLoadError, OrderQueryState } from './types';

const defaultApi = createMockOrdersApi();

export function toOrdersLoadError(error: unknown): OrdersLoadError {
  const status = typeof error === 'object' && error && 'status' in error ? Number((error as { status?: unknown }).status) : undefined;
  if (status === 403) return { code: 'FORBIDDEN', message: '当前管理员没有读取订单的权限。', retryable: false };
  if (status === 404) return { code: 'NOT_FOUND', message: '订单不存在或已被归档。', retryable: false };
  if (error instanceof TypeError) return { code: 'NETWORK_ERROR', message: '订单服务暂时不可用，请检查连接后重试。', retryable: true };
  return { code: 'UNKNOWN', message: error instanceof Error ? error.message : '订单列表加载失败，请重试。', retryable: true };
}

export function toOrdersSyncError(error: unknown): OrdersLoadError {
  const mapped = toOrdersLoadError(error);
  if (mapped.code === 'FORBIDDEN' || mapped.code === 'NOT_FOUND') return mapped;
  return { ...mapped, message: mapped.code === 'NETWORK_ERROR' ? '订单同步失败，请检查连接后重试。' : '订单同步失败，请稍后重试。' };
}

export function toOrdersRetryDeliveryError(error: unknown): OrdersLoadError {
  const mapped = toOrdersLoadError(error);
  if (mapped.code === 'FORBIDDEN') return { ...mapped, message: '当前管理员没有操作该订单发货的权限。' };
  if (mapped.code === 'NOT_FOUND') return mapped;
  if (mapped.code === 'NETWORK_ERROR') return { ...mapped, message: '重试发货请求失败，请检查连接后重试。' };
  return { ...mapped, message: error instanceof Error && error.message.trim() ? error.message.trim() : '重试发货失败，请稍后重试。' };
}

export interface OrdersActionNotice {
  id: number;
  tone: 'success' | 'info' | 'error';
  message: string;
}

export async function executeOrderRetryAutoDelivery(input: {
  orderNo: string;
  accountId?: string;
  filtersAccountId?: string;
  api: Pick<OrdersApi, 'retryAutoDelivery'>;
  retryingSet: Set<string>;
  setRetrying: (orderNo: string, active: boolean) => void;
  setNotice: (tone: OrdersActionNotice['tone'], message: string) => void;
  reload: () => Promise<void>;
  getCurrentDetailOrderNo: () => string | undefined;
  openOrder: (orderNo: string) => Promise<void>;
}): Promise<OrderAutoDeliveryRetryResult | null> {
  if (!input.api.retryAutoDelivery || input.retryingSet.has(input.orderNo)) return null;
  input.retryingSet.add(input.orderNo);
  input.setRetrying(input.orderNo, true);
  try {
    const targetAccountId = input.accountId ?? (input.filtersAccountId !== '__no_active_account__' ? input.filtersAccountId : undefined);
    const result = await input.api.retryAutoDelivery(input.orderNo, targetAccountId);
    const tone: OrdersActionNotice['tone'] = result.outcome === 'succeeded'
      ? 'success'
      : result.outcome === 'already_delivered'
        ? 'info'
        : 'error';
    const fallbackMessage = result.outcome === 'succeeded'
      ? '重试发货成功'
      : result.outcome === 'already_delivered'
        ? '订单已发货，已同步最新状态，未重复发货'
        : '重试发货失败，请稍后重试';
    input.setNotice(tone, result.message || fallbackMessage);
    await input.reload();
    if (input.getCurrentDetailOrderNo() === input.orderNo) void input.openOrder(input.orderNo);
    return result;
  } catch (error) {
    const mapped = toOrdersRetryDeliveryError(error);
    input.setNotice('error', mapped.message);
    return null;
  } finally {
    input.retryingSet.delete(input.orderNo);
    input.setRetrying(input.orderNo, false);
  }
}

export interface OrdersController {
  filters: OrderFilters;
  setFilters: (filters: OrderFilters | ((previous: OrderFilters) => OrderFilters)) => void;
  setKeyword: (keyword: string) => void;
  reload: () => Promise<void>;
  refreshFromXianyu: () => Promise<void>;
  syncing: boolean;
  syncError: OrdersLoadError | null;
  retryingOrderNos: Record<string, boolean>;
  retryAutoDelivery: (orderNo: string, accountId?: string) => Promise<OrderAutoDeliveryRetryResult | null>;
  actionNotice: OrdersActionNotice | null;
  clearActionNotice: () => void;
  openOrder: (orderNo: string) => Promise<void>;
  closeOrder: () => void;
  state: OrderQueryState;
  detail: OrderDetailState;
}

export function useOrdersController(options: { api?: OrdersApi; initialFilters?: OrderFilters } = {}): OrdersController {
  const api = options.api ?? defaultApi;
  const [filters, setFilters] = useState<OrderFilters>({ page: 1, pageSize: 20, sortBy: 'createdAt', sortOrder: 'desc', ...options.initialFilters });
  const [state, setState] = useState<OrderQueryState>({ phase: 'idle', data: null, error: null });
  const [detail, setDetail] = useState<OrderDetailState>({ phase: 'idle', data: null, error: null });
  const [syncing, setSyncing] = useState(false);
  const [syncError, setSyncError] = useState<OrdersLoadError | null>(null);
  const [retryingOrderNos, setRetryingOrderNos] = useState<Record<string, boolean>>({});
  const [actionNotice, setActionNotice] = useState<OrdersActionNotice | null>(null);
  const requestId = useRef(0);
  const detailRequestId = useRef(0);
  const detailOrderNoRef = useRef<string | undefined>(undefined);
  const noticeId = useRef(0);
  const retryingSet = useRef<Set<string>>(new Set());
  const filtersKey = useMemo(() => JSON.stringify(filters), [filters]);

  const reload = useCallback(async () => {
    const current = ++requestId.current;
    setState((previous) => ({ ...previous, phase: 'loading', error: null }));
    try {
      const data = await api.list(filters);
      if (current !== requestId.current) return;
      setState({ phase: data.items.length ? 'success' : 'empty', data, error: null });
    } catch (error) {
      if (current !== requestId.current) return;
      const mapped = toOrdersLoadError(error);
      setState({ phase: mapped.code === 'FORBIDDEN' ? 'forbidden' : 'error', data: null, error: mapped });
    }
  }, [api, filters]);

  useEffect(() => {
    // AccountContext uses a sentinel while accounts are still loading or none is selected.
    // Do not send that UI-only value to the scoped API and surface a misleading 403 state.
    if (filters.accountId === '__no_active_account__') {
      requestId.current += 1;
      setState({ phase: 'idle', data: null, error: null });
      return;
    }
    void reload();
  }, [filters.accountId, filtersKey, reload]);

  const refreshFromXianyu = useCallback(async () => {
    setSyncing(true);
    setSyncError(null);
    try {
      await api.refresh(filters.accountId);
      await reload();
    } catch (error) {
      setSyncError(toOrdersSyncError(error));
    } finally {
      setSyncing(false);
    }
  }, [api, filters.accountId, reload]);
  const openOrder = useCallback(async (orderNo: string) => {
    const current = ++detailRequestId.current;
    detailOrderNoRef.current = orderNo;
    setDetail({ phase: 'loading', orderNo, data: null, error: null });
    try {
      const data = await api.getDetail(orderNo, filters.accountId);
      if (current !== detailRequestId.current) return;
      setDetail({ phase: 'success', orderNo, data, error: null });
    } catch (error) {
      if (current !== detailRequestId.current) return;
      const mapped = toOrdersLoadError(error);
      setDetail({ phase: mapped.code === 'FORBIDDEN' ? 'forbidden' : 'error', orderNo, data: null, error: mapped });
    }
  }, [api, filters.accountId]);
  const closeOrder = useCallback(() => { detailRequestId.current += 1; detailOrderNoRef.current = undefined; setDetail({ phase: 'idle', data: null, error: null }); }, []);
  const clearActionNotice = useCallback(() => { setActionNotice(null); }, []);
  const retryAutoDelivery = useCallback((orderNo: string, accountId?: string): Promise<OrderAutoDeliveryRetryResult | null> => executeOrderRetryAutoDelivery({
    orderNo,
    accountId,
    filtersAccountId: filters.accountId,
    api,
    retryingSet: retryingSet.current,
    setRetrying: (targetOrderNo, active) => {
      setRetryingOrderNos((previous) => {
        if (active) return { ...previous, [targetOrderNo]: true };
        if (!previous[targetOrderNo]) return previous;
        const next = { ...previous };
        delete next[targetOrderNo];
        return next;
      });
    },
    setNotice: (tone, message) => setActionNotice({ id: ++noticeId.current, tone, message }),
    reload,
    getCurrentDetailOrderNo: () => detailOrderNoRef.current,
    openOrder,
  }), [api, filters.accountId, openOrder, reload]);
  const setKeyword = useCallback((keyword: string) => setFilters((previous) => ({ ...previous, keyword, page: 1 })), []);

  return { filters, setFilters, setKeyword, reload, refreshFromXianyu, syncing, syncError, retryingOrderNos, retryAutoDelivery, actionNotice, clearActionNotice, openOrder, closeOrder, state, detail };
}
