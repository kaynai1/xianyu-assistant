import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryStore } from '../src/store-memory.js';

test('MemoryStore derives coupon_only deliveryType from product automation and surfaces auto-delivery manual_review failure without sync clobber', async () => {
  const store = new MemoryStore();
  const admin = await store.createAdmin({ email: 'orders-proj@example.com', passwordHash: 'hash', displayName: 'Admin' });
  const account = await store.createAccount({ adminId: admin.id, sellerRef: '1903703477', displayName: '陈陈cc' });
  const product = await store.createProduct({
    adminId: admin.id,
    accountId: account.id,
    externalProductRef: '1078553391460',
    title: 'PPT Master 安装脚本',
    status: 'published',
  });
  const batch = await store.createCouponBatch({
    adminId: admin.id,
    accountId: account.id,
    name: 'PPT Master 卡券',
    couponType: 'text',
    status: 'active',
  });
  await store.updateProductAutomation({
    adminId: admin.id,
    productId: product.id,
    expectedConfigVersion: 1,
    configDigest: 'digest-1',
    config: {
      paidAutoDelivery: { enabled: true, couponBatchIds: [batch.id], autoConfirm: true, maxAttempts: 3, retryBackoffSeconds: 30 },
      unpaidAutoReprice: { enabled: false, mode: 'fixed', targetPriceMinor: 0, maxAttempts: 3, retryBackoffSeconds: 30 },
      reviewGift: { enabled: false, couponBatchIds: [], maxAttempts: 3, retryBackoffSeconds: 30 },
      reviewReminder: { enabled: false, firstDelayMinutes: 4320, repeatIntervalMinutes: 1440, maxReminders: 1, message: '' },
    },
  });

  const synced = await store.upsertExternalOrder({
    adminId: admin.id,
    accountId: account.id,
    syncedAt: '2026-12-21T04:27:00.000Z',
    item: {
      orderNo: '5127646682309034527',
      buyerId: '2681303081',
      buyerName: '买家',
      itemId: '1078553391460',
      itemTitle: '',
      amountMinor: 50,
      paymentStatus: 'paid',
      orderStatus: 'open',
      deliveryStatus: 'pending',
      afterSalesStatus: 'none',
      deliveryType: 'manual',
      createdAt: '2026-12-21T04:26:31.000Z',
      sourcePayloadDigest: 'digest-order-1',
    },
  });
  assert.equal(synced.order.deliveryType, 'coupon_only');
  assert.equal(synced.order.deliveryFailReason, undefined);

  const executionKey = `paid_auto_delivery:${account.id}:5127646682309034527`;
  await store.claimAutomationExecution({
    executionKey,
    fingerprint: 'fp-1',
    ownerToken: 'owner-1',
    leaseUntil: '2026-12-21T04:30:00.000Z',
  });
  await store.completeAutomationExecution({
    executionKey,
    ownerToken: 'owner-1',
    retryable: false,
    result: { status: 'manual_review', reason: 'DELIVERY_SEND_RESULT_UNKNOWN', executionKey },
  });

  const failedOrder = await store.getOrder(admin.id, '5127646682309034527', account.id);
  assert.equal(failedOrder?.deliveryType, 'coupon_only');
  assert.equal(failedOrder?.deliveryFailReason, 'DELIVERY_SEND_RESULT_UNKNOWN');

  const failedList = await store.listOrders(admin.id, { accountId: account.id, deliveryStatus: 'failed' });
  assert.equal(failedList.total, 1);
  assert.equal(failedList.items[0]?.orderNo, '5127646682309034527');

  // Subsequent sync with pending/manual must not clobber non-manual deliveryType or failure reason
  await store.updateOrderDelivery({
    adminId: admin.id,
    accountId: account.id,
    orderNo: '5127646682309034527',
    deliveryStatus: 'pending',
    deliveryType: 'no_logistics',
    deliveryFailReason: 'DELIVERY_SEND_RESULT_UNKNOWN',
  });
  const resynced = await store.upsertExternalOrder({
    adminId: admin.id,
    accountId: account.id,
    syncedAt: '2026-12-21T04:28:45.000Z',
    item: {
      orderNo: '5127646682309034527',
      buyerId: '2681303081',
      buyerName: '买家',
      itemId: '1078553391460',
      itemTitle: '',
      amountMinor: 50,
      paymentStatus: 'paid',
      orderStatus: 'open',
      deliveryStatus: 'pending',
      afterSalesStatus: 'none',
      deliveryType: 'manual',
      createdAt: '2026-12-21T04:26:31.000Z',
      sourcePayloadDigest: 'digest-order-2',
    },
  });
  assert.equal(resynced.order.deliveryType, 'no_logistics');
  assert.equal(resynced.order.deliveryFailReason, 'DELIVERY_SEND_RESULT_UNKNOWN');

  // Once platform marks delivered/completed, stale deliveryFailReason clears
  const deliveredSync = await store.upsertExternalOrder({
    adminId: admin.id,
    accountId: account.id,
    syncedAt: '2026-12-21T04:35:00.000Z',
    item: {
      orderNo: '5127646682309034527',
      buyerId: '2681303081',
      buyerName: '买家',
      itemId: '1078553391460',
      itemTitle: '',
      amountMinor: 50,
      paymentStatus: 'paid',
      orderStatus: 'completed',
      deliveryStatus: 'delivered',
      afterSalesStatus: 'none',
      deliveryType: 'manual',
      createdAt: '2026-12-21T04:26:31.000Z',
      sourcePayloadDigest: 'digest-order-3',
    },
  });
  assert.equal(deliveredSync.order.deliveryStatus, 'delivered');
  assert.equal(deliveredSync.order.deliveryFailReason, undefined);
});
