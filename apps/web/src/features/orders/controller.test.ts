import { describe, expect, it, vi } from 'vitest';
import { executeOrderRetryAutoDelivery, toOrdersLoadError, toOrdersRetryDeliveryError, toOrdersSyncError } from './controller';
import type { OrderAutoDeliveryRetryResult } from './types';

describe('orders controller error mapping', () => {
  it('maps permission and missing order errors', () => {
    expect(toOrdersLoadError({ status: 403 })).toMatchObject({ code: 'FORBIDDEN', retryable: false });
    expect(toOrdersLoadError({ status: 404 })).toMatchObject({ code: 'NOT_FOUND', retryable: false });
  });

  it('keeps network errors retryable', () => {
    expect(toOrdersLoadError(new TypeError('fetch failed'))).toMatchObject({ code: 'NETWORK_ERROR', retryable: true });
  });

  it('uses an explicit sync failure message for external refresh errors', () => {
    expect(toOrdersSyncError(new Error('upstream failed'))).toMatchObject({ code: 'UNKNOWN', message: '订单同步失败，请稍后重试。', retryable: true });
    expect(toOrdersSyncError(new TypeError('fetch failed'))).toMatchObject({ code: 'NETWORK_ERROR', message: '订单同步失败，请检查连接后重试。', retryable: true });
  });

  it('maps retry auto-delivery errors cleanly', () => {
    expect(toOrdersRetryDeliveryError({ status: 403 })).toMatchObject({ code: 'FORBIDDEN', message: '当前管理员没有操作该订单发货的权限。', retryable: false });
    expect(toOrdersRetryDeliveryError(new TypeError('fetch failed'))).toMatchObject({ code: 'NETWORK_ERROR', message: '重试发货请求失败，请检查连接后重试。', retryable: true });
    expect(toOrdersRetryDeliveryError(new Error('当前订单不是发货失败状态，无需重试发货'))).toMatchObject({ code: 'UNKNOWN', message: '当前订单不是发货失败状态，无需重试发货' });
  });
});

describe('executeOrderRetryAutoDelivery', () => {
  it('prevents re-entrant clicks per orderNo while allowing independent orders and refreshing without reopening a closed drawer', async () => {
    let resolveFirst!: (value: OrderAutoDeliveryRetryResult) => void;
    const firstPromise = new Promise<OrderAutoDeliveryRetryResult>((resolve) => { resolveFirst = resolve; });
    const retryAutoDelivery = vi.fn((orderNo: string) => {
      if (orderNo === 'O-1') return firstPromise;
      return Promise.resolve<OrderAutoDeliveryRetryResult>({
        orderNo,
        outcome: 'already_delivered',
        status: 'skipped',
        message: '订单已发货，已同步最新状态，未重复发货',
      });
    });
    const retryingSet = new Set<string>();
    const retryingMap: Record<string, boolean> = {};
    const notices: Array<{ tone: string; message: string }> = [];
    const reload = vi.fn(async () => undefined);
    const openOrder = vi.fn(async () => undefined);
    let activeDetailOrderNo: string | undefined = 'O-1';

    const pendingFirst = executeOrderRetryAutoDelivery({
      orderNo: 'O-1',
      accountId: 'A',
      api: { retryAutoDelivery },
      retryingSet,
      setRetrying: (no, active) => { if (active) retryingMap[no] = true; else delete retryingMap[no]; },
      setNotice: (tone, message) => notices.push({ tone, message }),
      reload,
      getCurrentDetailOrderNo: () => activeDetailOrderNo,
      openOrder,
    });

    // Duplicate click on O-1 is ignored while in-flight
    const duplicate = await executeOrderRetryAutoDelivery({
      orderNo: 'O-1',
      accountId: 'A',
      api: { retryAutoDelivery },
      retryingSet,
      setRetrying: (no, active) => { if (active) retryingMap[no] = true; else delete retryingMap[no]; },
      setNotice: (tone, message) => notices.push({ tone, message }),
      reload,
      getCurrentDetailOrderNo: () => activeDetailOrderNo,
      openOrder,
    });
    expect(duplicate).toBeNull();
    expect(retryingMap['O-1']).toBe(true);

    // Different order O-2 can run independently
    const second = await executeOrderRetryAutoDelivery({
      orderNo: 'O-2',
      accountId: 'A',
      api: { retryAutoDelivery },
      retryingSet,
      setRetrying: (no, active) => { if (active) retryingMap[no] = true; else delete retryingMap[no]; },
      setNotice: (tone, message) => notices.push({ tone, message }),
      reload,
      getCurrentDetailOrderNo: () => activeDetailOrderNo,
      openOrder,
    });
    expect(second?.outcome).toBe('already_delivered');
    expect(retryingMap['O-2']).toBeUndefined();
    expect(retryingMap['O-1']).toBe(true);

    // User closes O-1 detail drawer before O-1 finishes; drawer must not reopen
    activeDetailOrderNo = undefined;
    resolveFirst({ orderNo: 'O-1', outcome: 'succeeded', status: 'succeeded', message: '重试发货成功' });
    const first = await pendingFirst;

    expect(first?.outcome).toBe('succeeded');
    expect(retryingMap['O-1']).toBeUndefined();
    expect(retryAutoDelivery).toHaveBeenCalledTimes(2);
    expect(reload).toHaveBeenCalledTimes(2);
    expect(openOrder).not.toHaveBeenCalled();
    expect(notices).toEqual([
      { tone: 'info', message: '订单已发货，已同步最新状态，未重复发货' },
      { tone: 'success', message: '重试发货成功' },
    ]);
  });
});
