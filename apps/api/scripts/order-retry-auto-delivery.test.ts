import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { defaultProductAutomationConfig } from '../src/product-automation.js';

function cookiesFrom(response: Response): string {
  return (response.headers.getSetCookie?.() ?? []).map((value) => value.split(';', 1)[0]).join('; ');
}

test('POST /api/v1/orders/:orderNo/retry-auto-delivery enforces validation, scope, idempotency, and already-delivered guard', async () => {
  const port = 19100 + (process.pid % 200);
  const runtime = createApp({
    host: '127.0.0.1',
    port,
    cookieSecure: false,
    allowInMemory: true,
    sessionIdleMs: 1_800_000,
    sessionAbsoluteMs: 28_800_000,
    xianyuQrMode: 'stub',
    productAutomationExecutionMode: 'live',
    productAutomationLiveConfirmed: true,
    buyerAllowlist: ['测试买家'],
  });
  await runtime.listen();

  async function request(path: string, options: RequestInit = {}) {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      ...options,
      headers: { ...(options.body ? { 'content-type': 'application/json' } : {}), ...(options.headers ?? {}) },
    });
    return { response, body: await response.json() as { code?: string; data?: Record<string, unknown> } };
  }

  try {
    const bootstrap = await request('/api/v1/auth/bootstrap', {
      method: 'POST',
      headers: { 'Idempotency-Key': 'retry-route-bootstrap' },
      body: JSON.stringify({ email: 'retry-route@example.com', password: 'password-123', displayName: 'Retry Admin' }),
    });
    assert.equal(bootstrap.response.status, 200);
    const cookie = cookiesFrom(bootstrap.response);
    const csrf = decodeURIComponent(cookie.match(/csrf_token=([^;]+)/)?.[1] ?? '');
    const adminId = (bootstrap.body.data?.profile as { id: string }).id;

    const account = await runtime.store.createAccount({ adminId, platform: 'xianyu', sellerRef: 'retry-route-seller', displayName: 'Retry Account' });
    const otherAdmin = await runtime.store.createAdmin({ email: 'other-admin@example.com', passwordHash: 'hash', displayName: 'Other' });
    const otherAccount = await runtime.store.createAccount({ adminId: otherAdmin.id, platform: 'xianyu', sellerRef: 'other-seller', displayName: 'Other Account' });

    const product = await runtime.store.createProduct({ adminId, accountId: account.id, externalProductRef: 'item-retry-1', title: '自动发货测试商品', status: 'published' });
    const batch = await runtime.store.createCouponBatch({
      adminId,
      accountId: account.id,
      label: '免物流自动发货卡券',
      purpose: 'text',
      metadata: { useNoLogisticsForm: true, textContent: '自动发货文本内容' },
    });
    await runtime.store.importCouponItems({ adminId, batchId: batch.id, contents: ['code-1', 'code-2'] });

    const cfg = defaultProductAutomationConfig();
    cfg.paidAutoDelivery = { ...cfg.paidAutoDelivery, enabled: true, couponBatchIds: [batch.id], autoConfirm: true };
    await runtime.productAutomation.update({ adminId, productId: product.id, expectedConfigVersion: 1, config: cfg, requestId: 'cfg-1', traceId: 'cfg-1' });

    const failedOrderNo = 'XY-RETRY-HTTP-001';
    const deliveredOrderNo = 'XY-RETRY-HTTP-002';
    await runtime.store.createOrder({
      adminId,
      order: {
        accountId: account.id,
        orderNo: failedOrderNo,
        buyerId: 'buyer-http-1',
        buyerName: '测试买家',
        buyerNickname: '测试买家',
        itemId: 'item-retry-1',
        itemTitle: '自动发货测试商品',
        amountMinor: 500,
        paymentStatus: 'paid',
        orderStatus: 'open',
        deliveryStatus: 'failed',
        deliveryFailReason: 'coupon_delivery_item_unavailable',
        afterSalesStatus: 'none',
        deliveryType: 'coupon_only',
        productId: product.id,
        source: 'xianyu',
      },
    });
    await runtime.store.createOrder({
      adminId,
      order: {
        accountId: account.id,
        orderNo: deliveredOrderNo,
        buyerId: 'buyer-http-2',
        buyerName: '测试买家',
        buyerNickname: '测试买家',
        itemId: 'item-retry-1',
        itemTitle: '自动发货测试商品',
        amountMinor: 500,
        paymentStatus: 'paid',
        orderStatus: 'open',
        deliveryStatus: 'failed',
        deliveryFailReason: 'shipment_confirmation_unknown',
        afterSalesStatus: 'none',
        deliveryType: 'coupon_only',
        productId: product.id,
        source: 'xianyu',
      },
    });

    let confirmCalls = 0;
    runtime.xianyu.fetchOrderCandidates = async (_adminId, _accountId, requestedOrderNo) => ({
      success: true,
      accountInvalid: false,
      cookieHeader: '',
      items: [{
        orderNo: requestedOrderNo ?? failedOrderNo,
        buyerId: requestedOrderNo === deliveredOrderNo ? 'buyer-http-2' : 'buyer-http-1',
        itemId: 'item-retry-1',
        paymentStatus: 'paid',
        orderStatus: 'open',
        deliveryStatus: requestedOrderNo === deliveredOrderNo ? 'delivered' : 'pending',
        afterSalesStatus: 'none',
      }],
    });
    runtime.xianyu.readOrderDetail = async (_adminId, _accountId, requestedOrderNo) => ({
      success: true,
      accountInvalid: false,
      cookieHeader: '',
      detail: {
        orderNo: requestedOrderNo,
        paymentStatus: 'paid',
        deliveryStatus: requestedOrderNo === deliveredOrderNo ? 'delivered' : 'pending',
        itemId: 'item-retry-1',
        itemTitle: '自动发货测试商品',
      },
    });
    runtime.xianyu.confirmShipment = async (_adminId, _accountId, requestedOrderNo) => {
      confirmCalls += 1;
      return { status: 'succeeded', externalRef: requestedOrderNo, cookieHeader: '' };
    };

    // 1. Missing accountId -> 422
    const missingAccount = await request(`/api/v1/orders/${encodeURIComponent(failedOrderNo)}/retry-auto-delivery`, {
      method: 'POST',
      headers: { cookie, 'X-CSRF-Token': csrf, 'Idempotency-Key': 'retry-missing-account' },
      body: JSON.stringify({}),
    });
    assert.equal(missingAccount.response.status, 422);

    // 2. Missing Idempotency-Key -> 400
    const missingIdempotency = await request(`/api/v1/orders/${encodeURIComponent(failedOrderNo)}/retry-auto-delivery`, {
      method: 'POST',
      headers: { cookie, 'X-CSRF-Token': csrf },
      body: JSON.stringify({ accountId: account.id }),
    });
    assert.equal(missingIdempotency.response.status, 400);

    // 3. Cross-account scope -> 403
    const crossAccount = await request(`/api/v1/orders/${encodeURIComponent(failedOrderNo)}/retry-auto-delivery`, {
      method: 'POST',
      headers: { cookie, 'X-CSRF-Token': csrf, 'Idempotency-Key': 'retry-cross-account' },
      body: JSON.stringify({ accountId: otherAccount.id }),
    });
    assert.equal(crossAccount.response.status, 403);

    // 4. Existing /retry route remains untouched (409 when no manual delivery record exists)
    const legacyRetry = await request(`/api/v1/orders/${encodeURIComponent(failedOrderNo)}/retry`, {
      method: 'POST',
      headers: { cookie, 'X-CSRF-Token': csrf, 'Idempotency-Key': 'legacy-retry-1' },
      body: JSON.stringify({ accountId: account.id }),
    });
    assert.equal(legacyRetry.response.status, 409);

    // 5. Already delivered on remote -> 200 already_delivered, zero confirmShipment calls
    const alreadyDelivered = await request(`/api/v1/orders/${encodeURIComponent(deliveredOrderNo)}/retry-auto-delivery`, {
      method: 'POST',
      headers: { cookie, 'X-CSRF-Token': csrf, 'Idempotency-Key': 'retry-already-delivered-1' },
      body: JSON.stringify({ accountId: account.id }),
    });
    assert.equal(alreadyDelivered.response.status, 200);
    assert.equal(alreadyDelivered.body.data?.outcome, 'already_delivered');
    assert.equal((alreadyDelivered.body.data?.order as { deliveryStatus?: string })?.deliveryStatus, 'delivered');
    assert.equal(confirmCalls, 0);

    // 6. Failed order verified pending on remote -> 200 succeeded, confirmShipment called once
    const succeeded = await request(`/api/v1/orders/${encodeURIComponent(failedOrderNo)}/retry-auto-delivery`, {
      method: 'POST',
      headers: { cookie, 'X-CSRF-Token': csrf, 'Idempotency-Key': 'retry-failed-1' },
      body: JSON.stringify({ accountId: account.id }),
    });
    assert.equal(succeeded.response.status, 200);
    assert.equal(succeeded.body.data?.outcome, 'succeeded');
    assert.equal((succeeded.body.data?.order as { deliveryStatus?: string })?.deliveryStatus, 'delivered');
    assert.equal(confirmCalls, 1);

    // 7. Quarantined DELIVERY_SEND_RESULT_UNKNOWN order (exact production failure state) -> resets guard/step/reservation and succeeds
    const quarantinedOrderNo = 'XY-RETRY-HTTP-QUARANTINED-003';
    await runtime.store.createOrder({
      adminId,
      order: {
        accountId: account.id,
        orderNo: quarantinedOrderNo,
        buyerId: 'buyer-http-1',
        buyerName: '测试买家',
        buyerNickname: '测试买家',
        itemId: 'item-retry-1',
        itemTitle: '自动发货测试商品',
        amountMinor: 500,
        paymentStatus: 'paid',
        orderStatus: 'open',
        deliveryStatus: 'pending',
        deliveryFailReason: 'DELIVERY_SEND_RESULT_UNKNOWN',
        afterSalesStatus: 'none',
        deliveryType: 'coupon_only',
        productId: product.id,
        source: 'xianyu',
      },
    });
    const qKey = `paid_auto_delivery:${account.id}:${quarantinedOrderNo}`;
    const qRes = await runtime.store.reserveCoupon({ adminId, accountId: account.id, batchIds: [batch.id], quantity: 1, executionKey: qKey, purpose: 'delivery' });
    await runtime.store.bindDeliveryReservation({ adminId, accountId: account.id, orderNo: quarantinedOrderNo, reservationId: qRes.reservationId, executionKey: qKey });
    await runtime.store.beginDeliverySendStep({ adminId, accountId: account.id, orderNo: quarantinedOrderNo, executionKey: qKey, stepKey: `${qRes.items[0]!.itemId}:image:0` });
    await runtime.store.markDeliverySendUnknown({ accountId: account.id, orderNo: quarantinedOrderNo, executionKey: qKey, stepKey: `${qRes.items[0]!.itemId}:image:0` });
    await runtime.store.quarantineCouponReservation({ adminId, executionKey: qKey, reason: 'DELIVERY_SEND_RESULT_UNKNOWN' });
    await runtime.store.claimAutomationExecution({ executionKey: qKey, fingerprint: 'stale-fp', ownerToken: 'q-owner', leaseUntil: '2099-01-01T00:00:00.000Z' });
    await runtime.store.completeAutomationExecution({
      executionKey: qKey,
      ownerToken: 'q-owner',
      result: { status: 'manual_review', executionKey: qKey, reason: 'DELIVERY_SEND_RESULT_UNKNOWN' },
      retryable: false,
    });

    const recovered = await request(`/api/v1/orders/${encodeURIComponent(quarantinedOrderNo)}/retry-auto-delivery`, {
      method: 'POST',
      headers: { cookie, 'X-CSRF-Token': csrf, 'Idempotency-Key': 'retry-quarantined-1' },
      body: JSON.stringify({ accountId: account.id }),
    });
    assert.equal(recovered.response.status, 200);
    assert.equal(recovered.body.data?.outcome, 'succeeded');
    assert.equal((recovered.body.data?.order as { deliveryStatus?: string })?.deliveryStatus, 'delivered');
    assert.equal((recovered.body.data?.order as { deliveryFailReason?: string })?.deliveryFailReason, undefined);
    assert.equal(confirmCalls, 2);
  } finally {
    await runtime.close();
  }
});
