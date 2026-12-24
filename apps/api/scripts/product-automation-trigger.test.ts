import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryStore } from '../src/store-memory.js';
import type { AutomationExecutionPort, AutomationExternalResult, AutomationOrderSnapshot } from '../src/product-automation.js';
import { AutomationWorkflowService, ProductAutomationService, defaultProductAutomationConfig } from '../src/product-automation.js';
import { NotConfiguredAutomationExecutionAdapter, ProductAutomationTrigger, ProductAutomationWorker } from '../src/product-automation-trigger.js';
import type { ProductAutomationConfig } from '../src/domain.js';
import { resolveProductAutomationLiveConfig, type ProductAutomationLiveConfig } from '../src/product-automation-live-gate.js';

function testLiveGate(): ProductAutomationLiveConfig {
  return { executionMode: 'live', liveConfirmed: true, buyerAllowlist: ['买家'] };
}

function external(status: AutomationExternalResult['status'], errorCode?: string): AutomationExternalResult { return { status, errorCode, externalRef: status === 'succeeded' ? `ext-${status}` : undefined }; }

function order(overrides: Partial<AutomationOrderSnapshot> = {}): AutomationOrderSnapshot {
  return {
    id: 'order-1', orderNo: 'ORDER-1', accountId: 'account-1', buyerId: 'buyer-1', buyerName: '买家', itemId: 'item-1', itemTitle: '商品', amountMinor: 1000,
    paymentStatus: 'paid', orderStatus: 'open', deliveryStatus: 'pending', afterSalesStatus: 'none', deliveryType: 'coupon_only', createdAt: '2026-09-20T00:00:00.000Z', updatedAt: '2026-09-20T00:00:00.000Z', configVersion: 1, source: 'local', productId: 'product-1', conversationId: 'conversation-1', ...overrides,
  };
}

class ReadyPort implements AutomationExecutionPort {
  readonly calls: string[] = [];
  reviewCreated = true;
  reviewError?: Error;
  readOrderResult?: AutomationOrderSnapshot;
  async reserveCoupon(input: { purpose: 'delivery' | 'gift'; quantity: number }): Promise<{ reservationId: string; quantity: number }> { this.calls.push(`reserve:${input.purpose}`); return { reservationId: 'reservation-1', quantity: input.quantity }; }
  async sendCoupon(input: { purpose: 'delivery' | 'gift' }): Promise<AutomationExternalResult> { this.calls.push(`send:${input.purpose}`); return external('succeeded'); }
  async commitCoupon(): Promise<void> { this.calls.push('commit'); }
  async releaseCoupon(input: { reason: string }): Promise<void> { this.calls.push(`release:${input.reason}`); }
  async confirmShipment(): Promise<AutomationExternalResult> { this.calls.push('confirm'); return external('succeeded'); }
  async repriceOrder(input: { targetPriceMinor: number }): Promise<AutomationExternalResult> { this.calls.push(`reprice:${input.targetPriceMinor}`); return external('succeeded'); }
  async sendText(input: { text: string }): Promise<AutomationExternalResult> { this.calls.push(`text:${input.text}`); return external('succeeded'); }
  async persistReviewFact(): Promise<{ created: boolean }> { this.calls.push('review-fact'); if (this.reviewError) throw this.reviewError; return { created: this.reviewCreated }; }
  async readOrder(): Promise<AutomationOrderSnapshot | undefined> { this.calls.push('read-order'); return this.readOrderResult; }
  async markManualReview(input: { reason: string }): Promise<void> { this.calls.push(`manual:${input.reason}`); }
}

async function setup() {
  const store = new MemoryStore();
  const admin = await store.createAdmin({ email: `trigger-${Math.random()}@example.com`, passwordHash: 'hash', displayName: 'Trigger' });
  const account = await store.createAccount({ adminId: admin.id, platform: 'xianyu', sellerRef: `trigger-${Math.random()}` });
  const product = await store.createProduct({ adminId: admin.id, accountId: account.id, title: '自动化商品', status: 'published' });
  const coupon = await store.createCouponBatch({ adminId: admin.id, accountId: account.id, label: '自动化卡券', purpose: 'text' });
  await store.importCouponItems({ adminId: admin.id, batchId: coupon.id, contents: ['coupon-1', 'coupon-2'] });
  const configs = new ProductAutomationService(store, async () => 'audit');
  return { store, admin, account, product, coupon, configs };
}

test('order refresh trigger dispatches paid and unpaid workflows through a ready adapter', async () => {
  const { store, admin, account, product, coupon, configs } = await setup();
  const config = defaultProductAutomationConfig();
  config.paidAutoDelivery = { ...config.paidAutoDelivery, enabled: true, couponBatchIds: [coupon.id] };
  config.unpaidAutoReprice = { ...config.unpaidAutoReprice, enabled: true, targetPriceMinor: 880 };
  await configs.update({ adminId: admin.id, productId: product.id, expectedConfigVersion: 1, config, requestId: 'config', traceId: 'config' });
  const port = new ReadyPort();
  const trigger = new ProductAutomationTrigger(store, configs, new AutomationWorkflowService(port), Object.assign(port, { readiness: 'ready' as const }), undefined, testLiveGate());
  const paid = order({ id: 'paid', orderNo: 'PAID-1', accountId: account.id, productId: product.id });
  const unpaid = order({ id: 'unpaid', orderNo: 'UNPAID-1', accountId: account.id, productId: product.id, paymentStatus: 'unpaid' });
  port.readOrderResult = unpaid;
  const result = await trigger.onOrderRefresh({ adminId: admin.id, accountId: account.id, items: [paid, unpaid], requestId: 'refresh', traceId: 'refresh' });
  assert.deepEqual(result.results.map((item) => item.status), ['succeeded', 'succeeded']);
  assert.deepEqual(port.calls, ['reserve:delivery', 'send:delivery', 'commit', 'confirm', 'read-order', 'reprice:880']);
});

test('paid live gate matches buyer nickname instead of order real-name field', async () => {
  const { store, admin, account, product, coupon, configs } = await setup();
  const config = defaultProductAutomationConfig();
  config.paidAutoDelivery = { ...config.paidAutoDelivery, enabled: true, couponBatchIds: [coupon.id] };
  await configs.update({ adminId: admin.id, productId: product.id, expectedConfigVersion: 1, config, requestId: 'nickname-config', traceId: 'nickname-config' });

  const port = new ReadyPort();
  const trigger = new ProductAutomationTrigger(
    store,
    configs,
    new AutomationWorkflowService(port),
    Object.assign(port, { readiness: 'ready' as const }),
    undefined,
    { executionMode: 'live', liveConfirmed: true, buyerAllowlist: ['一只橘喵喵亮晶晶'] },
  );
  const result = await trigger.onOrderRefresh({
    adminId: admin.id,
    accountId: account.id,
    items: [order({ accountId: account.id, productId: product.id, buyerName: '陈晨', buyerNickname: '一只橘喵喵亮晶晶' })],
    requestId: 'nickname-refresh',
    traceId: 'nickname-refresh',
  });

  assert.equal(result.results[0]?.status, 'succeeded');
  assert.deepEqual(port.calls, ['reserve:delivery', 'send:delivery', 'commit', 'confirm']);
});

test('default adapter blocks without fabricating shipment/reprice success and worker polls reminders', async () => {
  const { store, admin, account, product, coupon, configs } = await setup();
  const config = defaultProductAutomationConfig();
  config.paidAutoDelivery = { ...config.paidAutoDelivery, enabled: true, couponBatchIds: [coupon.id] };
  config.reviewReminder = { ...config.reviewReminder, enabled: true, firstDelayMinutes: 60, message: '请评价' };
  await configs.update({ adminId: admin.id, productId: product.id, expectedConfigVersion: 1, config, requestId: 'config', traceId: 'config' });
  const blocked = new NotConfiguredAutomationExecutionAdapter();
  const trigger = new ProductAutomationTrigger(store, configs, new AutomationWorkflowService(blocked), blocked, undefined, testLiveGate());
  const blockedResult = await trigger.onOrderRefresh({ adminId: admin.id, accountId: account.id, items: [order({ accountId: account.id, productId: product.id })], requestId: 'refresh', traceId: 'refresh' });
  assert.equal(blockedResult.results[0]?.status, 'blocked');
  assert.equal(blockedResult.results[0]?.reason, 'AUTOMATION_EXECUTION_NOT_CONFIGURED');
  const worker = new ProductAutomationWorker(store, trigger);
  await store.createOrder({ adminId: admin.id, order: { ...order({ id: 'reminder', orderNo: 'REMINDER-1', accountId: account.id, productId: product.id, deliveryStatus: 'delivered', paymentStatus: 'paid' }), source: 'local' } });
  const reminders = await worker.pollReviewReminders({ adminId: admin.id, accountId: account.id, now: '2026-09-24T00:00:00.000Z' });
  assert.equal(reminders.results.length, 1);
  assert.equal(reminders.results[0]?.status, 'blocked');
});

test('blocked adapter never fabricates success for all four automation flows', async () => {
  const { store, admin, account, product, coupon, configs } = await setup();
  const config = defaultProductAutomationConfig();
  config.paidAutoDelivery = { ...config.paidAutoDelivery, enabled: true, couponBatchIds: [coupon.id] };
  config.unpaidAutoReprice = { ...config.unpaidAutoReprice, enabled: true, targetPriceMinor: 880 };
  config.reviewGift = { ...config.reviewGift, enabled: true, couponBatchIds: [coupon.id] };
  config.reviewReminder = { ...config.reviewReminder, enabled: true, firstDelayMinutes: 60 };
  await configs.update({ adminId: admin.id, productId: product.id, expectedConfigVersion: 1, config, requestId: 'blocked-config', traceId: 'blocked-config' });
  const blocked = new NotConfiguredAutomationExecutionAdapter();
  const trigger = new ProductAutomationTrigger(store, configs, new AutomationWorkflowService(blocked), blocked, undefined, testLiveGate());
  const paid = order({ id: 'blocked-paid', orderNo: 'BLOCKED-PAID', accountId: account.id, productId: product.id, paymentStatus: 'paid' });
  const unpaid = order({ id: 'blocked-unpaid', orderNo: 'BLOCKED-UNPAID', accountId: account.id, productId: product.id, paymentStatus: 'unpaid' });
  await store.createOrder({ adminId: admin.id, order: { ...paid, source: 'local' } });
  await store.createOrder({ adminId: admin.id, order: { ...unpaid, source: 'local' } });
  const refresh = await trigger.onOrderRefresh({ adminId: admin.id, accountId: account.id, items: [paid, unpaid], requestId: 'blocked-refresh', traceId: 'blocked-refresh' });
  assert.deepEqual(refresh.results.map((item) => item.status), ['blocked', 'blocked']);
  const gift = await trigger.onReviewEvent({ adminId: admin.id, accountId: account.id, orderNo: paid.orderNo, eventId: 'blocked-review' });
  assert.equal(gift.status, 'blocked');
  const reminder = await trigger.onReviewReminder({ adminId: admin.id, order: { ...paid, deliveryStatus: 'delivered' }, now: '2026-09-22T00:00:00.000Z' });
  assert.equal(reminder.status, 'blocked');
});

test('successful reminder persists count and next polling pass does not resend', async () => {
  const { store, admin, account, product, configs } = await setup();
  const config = defaultProductAutomationConfig();
  config.reviewReminder = { ...config.reviewReminder, enabled: true, firstDelayMinutes: 60, maxReminders: 1, message: '请评价' };
  await configs.update({ adminId: admin.id, productId: product.id, expectedConfigVersion: 1, config, requestId: 'reminder-config', traceId: 'reminder-config' });
  const created = await store.createOrder({ adminId: admin.id, order: { ...order({ id: 'reminder-persist', orderNo: 'REMINDER-PERSIST', accountId: account.id, productId: product.id, deliveryStatus: 'delivered', paymentStatus: 'paid', createdAt: '2026-09-20T00:00:00.000Z', conversationId: 'conversation-1' }), source: 'local' } });
  const port = new ReadyPort();
  port.readOrderResult = { ...created, deliveryStatus: 'delivered', reviewedAt: undefined, reminderCount: 0 };
  const adapter = Object.assign(port, { readiness: 'ready' as const });
  const trigger = new ProductAutomationTrigger(store, configs, new AutomationWorkflowService(port), adapter, undefined, testLiveGate());
  const first = await trigger.onReviewReminder({ adminId: admin.id, order: created, now: '2026-09-21T00:00:00.000Z' });
  assert.equal(first.status, 'succeeded');
  assert.equal((await store.getOrder(admin.id, created.orderNo, account.id))?.reminderCount, 1);
  const sendsAfterFirst = port.calls.filter((call) => call === 'text:请评价').length;
  const worker = new ProductAutomationWorker(store, trigger);
  const secondPass = await worker.pollReviewReminders({ adminId: admin.id, accountId: account.id, now: '2026-09-21T00:00:00.000Z' });
  assert.equal(secondPass.results.find((item) => item.orderNo === created.orderNo)?.reason, 'not_due_or_capped');
  assert.equal(port.calls.filter((call) => call === 'text:请评价').length, sendsAfterFirst);
});

test('IM adapter envelope accepts only explicit review signals', async () => {
  const { store, admin, account, product, configs } = await setup();
  const config = defaultProductAutomationConfig();
  const trigger = new ProductAutomationTrigger(store, configs, new AutomationWorkflowService(new NotConfiguredAutomationExecutionAdapter()), new NotConfiguredAutomationExecutionAdapter(), undefined, testLiveGate());
  const ignored = await trigger.onImEvent(admin.id, { accountId: account.id, externalConversationRef: 'c', externalMessageRef: 'm-1', senderRef: 'buyer', direction: 'inbound', bodyType: 'text', bodyText: '[已付款，等待发货]', occurredAt: '2026-09-23T00:00:00.000Z', raw: { text: '[已付款，等待发货]' } });
  assert.deepEqual(ignored, { accepted: false, reason: 'AUTOMATION_SIGNAL_NOT_PRESENT' });
  const accepted = await trigger.onImEvent(admin.id, { accountId: account.id, externalConversationRef: 'c', externalMessageRef: 'm-2', senderRef: 'buyer', direction: 'inbound', bodyType: 'system', occurredAt: '2026-09-23T00:00:00.000Z', raw: { productAutomation: { kind: 'review_created', orderNo: 'MISSING', eventId: 'review-1' } } });
  assert.equal(accepted.accepted, true);
  assert.equal(accepted.result?.reason, 'ORDER_NOT_FOUND');
  assert.equal(product.accountId, account.id);
});

test('IM review signal validates buyer and conversation ownership before execution', async () => {
  const { store, admin, account, product, configs } = await setup();
  const created = await store.createOrder({ adminId: admin.id, order: { ...order({ id: 'review-owner', orderNo: 'REVIEW-OWNER', accountId: account.id, productId: product.id, buyerId: 'buyer-owner', conversationId: 'conversation-owner' }), source: 'local' } });
  const adapter = new NotConfiguredAutomationExecutionAdapter();
  const trigger = new ProductAutomationTrigger(store, configs, new AutomationWorkflowService(adapter), adapter, undefined, testLiveGate());
  const mismatchedBuyer = await trigger.onImEvent(admin.id, { accountId: account.id, externalConversationRef: created.conversationId!, externalMessageRef: 'm-owner-1', senderRef: 'attacker', direction: 'inbound', bodyType: 'system', occurredAt: '2026-09-22T00:00:00.000Z', raw: { productAutomation: { kind: 'review_created', orderNo: created.orderNo, eventId: 'review-owner-1' } } });
  assert.deepEqual(mismatchedBuyer, { accepted: false, reason: 'AUTOMATION_SIGNAL_BUYER_MISMATCH' });
  const mismatchedConversation = await trigger.onImEvent(admin.id, { accountId: account.id, externalConversationRef: 'conversation-other', externalMessageRef: 'm-owner-2', senderRef: created.buyerId, direction: 'inbound', bodyType: 'system', occurredAt: '2026-09-22T00:00:00.000Z', raw: { productAutomation: { kind: 'review_created', orderNo: created.orderNo, eventId: 'review-owner-2' } } });
  assert.deepEqual(mismatchedConversation, { accepted: false, reason: 'AUTOMATION_SIGNAL_CONVERSATION_MISMATCH' });
  assert.equal(product.accountId, account.id);
});

for (const legacyFlag of [undefined, 'false', 'true']) {
  test(`enabled review rules execute with legacy review confirmation ${legacyFlag ?? 'unset'}`, async () => {
    const { store, admin, account, product, coupon, configs } = await setup();
    const config = defaultProductAutomationConfig();
    config.reviewGift = { ...config.reviewGift, enabled: true, couponBatchIds: [coupon.id] };
    config.reviewReminder = { ...config.reviewReminder, enabled: true, firstDelayMinutes: 1, message: '请评价' };
    await configs.update({ adminId: admin.id, productId: product.id, expectedConfigVersion: 1, config, requestId: 'review-config', traceId: 'review-config' });
    const port = new ReadyPort();
    const adapter = Object.assign(port, { readiness: 'ready' as const });
    const liveConfig = resolveProductAutomationLiveConfig({
      PRODUCT_AUTOMATION_EXECUTION_MODE: 'live',
      PRODUCT_AUTOMATION_LIVE_CONFIRMED: 'true',
      PRODUCT_AUTOMATION_REVIEW_EXTERNAL_WRITES_CONFIRMED: legacyFlag,
    });
    const trigger = new ProductAutomationTrigger(store, configs, new AutomationWorkflowService(port), adapter, undefined, liveConfig);
    const giftOrder = await store.createOrder({ adminId: admin.id, order: { ...order({ id: 'review-gift', orderNo: 'REVIEW-GIFT', accountId: account.id, productId: product.id, orderStatus: 'completed', deliveryStatus: 'delivered' }), source: 'local' } });
    const reminderOrder = await store.createOrder({ adminId: admin.id, order: { ...order({ id: 'review-reminder', orderNo: 'REVIEW-REMINDER', accountId: account.id, productId: product.id, orderStatus: 'completed', deliveryStatus: 'delivered' }), source: 'local' } });
    port.readOrderResult = reminderOrder;

    const gift = await trigger.onReviewEvent({ adminId: admin.id, accountId: account.id, orderNo: giftOrder.orderNo, eventId: 'review-event' });
    assert.equal(gift.status, 'succeeded');
    assert.deepEqual(port.calls, ['review-fact', 'reserve:gift', 'send:gift', 'commit']);

    const reminder = await trigger.onReviewReminder({ adminId: admin.id, order: reminderOrder, now: '2026-09-21T00:00:00.000Z' });
    assert.equal(reminder.status, 'succeeded');
    assert.deepEqual(port.calls.slice(4), ['read-order', 'text:请评价']);
    assert.equal((await store.getOrder(admin.id, reminderOrder.orderNo, account.id))?.reminderCount, 1);
  });
}

test('disabled review rules never send a gift or reminder without the legacy gate', async () => {
  const { store, admin, account, product, configs } = await setup();
  const port = new ReadyPort();
  const trigger = new ProductAutomationTrigger(store, configs, new AutomationWorkflowService(port), Object.assign(port, { readiness: 'ready' as const }), undefined, resolveProductAutomationLiveConfig({ PRODUCT_AUTOMATION_EXECUTION_MODE: 'live', PRODUCT_AUTOMATION_LIVE_CONFIRMED: 'true' }));
  const created = await store.createOrder({ adminId: admin.id, order: { ...order({ accountId: account.id, productId: product.id, orderStatus: 'completed', deliveryStatus: 'delivered' }), source: 'local' } });
  const gift = await trigger.onReviewEvent({ adminId: admin.id, accountId: account.id, orderNo: created.orderNo, eventId: 'disabled-review' });
  const reminder = await trigger.onReviewReminder({ adminId: admin.id, order: created, now: '2026-09-25T00:00:00.000Z' });
  assert.equal(gift.status, 'skipped');
  assert.equal(gift.reason, 'rule_disabled');
  assert.equal(reminder.status, 'skipped');
  assert.equal(reminder.reason, 'rule_disabled');
  assert.deepEqual(port.calls, []);
});

const commonReviewGateCases: Array<[string, Partial<ProductAutomationLiveConfig>, string]> = [
  ['simulation', { executionMode: 'simulate' as const }, 'PRODUCT_AUTOMATION_LIVE_MODE_REQUIRED'],
  ['unconfirmed live mode', { liveConfirmed: false }, 'PRODUCT_AUTOMATION_LIVE_CONFIRMATION_REQUIRED'],
  ['buyer restriction', { buyerAllowlist: ['其他买家'] }, 'PRODUCT_AUTOMATION_BUYER_NOT_ALLOWLISTED'],
];
for (const [label, overrides, reason] of commonReviewGateCases) {
  test(`review rules still obey the common live gate: ${label}`, async () => {
    const { store, admin, account, product, coupon, configs } = await setup();
    const config = defaultProductAutomationConfig();
    config.reviewGift = { ...config.reviewGift, enabled: true, couponBatchIds: [coupon.id] };
    config.reviewReminder = { ...config.reviewReminder, enabled: true };
    await configs.update({ adminId: admin.id, productId: product.id, expectedConfigVersion: 1, config, requestId: 'common-gate', traceId: 'common-gate' });
    const port = new ReadyPort();
    const liveConfig = { ...testLiveGate(), ...overrides, buyerAllowlist: [...(overrides.buyerAllowlist ?? testLiveGate().buyerAllowlist)] };
    const trigger = new ProductAutomationTrigger(store, configs, new AutomationWorkflowService(port), Object.assign(port, { readiness: 'ready' as const }), undefined, liveConfig);
    const created = await store.createOrder({ adminId: admin.id, order: { ...order({ accountId: account.id, productId: product.id, orderStatus: 'completed', deliveryStatus: 'delivered' }), source: 'local' } });
    const gift = await trigger.onReviewEvent({ adminId: admin.id, accountId: account.id, orderNo: created.orderNo, eventId: 'common-gate-review' });
    const reminder = await trigger.onReviewReminder({ adminId: admin.id, order: created, now: '2026-09-25T00:00:00.000Z' });
    assert.equal(gift.status, 'blocked');
    assert.equal(gift.reason, reason);
    assert.equal(reminder.status, 'blocked');
    assert.equal(reminder.reason, reason);
    assert.deepEqual(port.calls, []);
  });
}

test('verified Xianyu review system message resolves the unique completed order', async () => {
  const { store, admin, account, product, coupon, configs } = await setup();
  const config = defaultProductAutomationConfig();
  config.reviewGift = { ...config.reviewGift, enabled: true, couponBatchIds: [coupon.id] };
  await configs.update({ adminId: admin.id, productId: product.id, expectedConfigVersion: 1, config, requestId: 'review-system-config', traceId: 'review-system-config' });
  const conversation = await store.createConversation({ adminId: admin.id, accountId: account.id, buyerRef: 'buyer-review-system', externalConversationRef: 'review-system-conversation', itemRef: 'item-1' });
  const created = await store.createOrder({ adminId: admin.id, order: { ...order({ id: 'review-system-order', orderNo: 'REVIEW-SYSTEM-1', accountId: account.id, buyerId: 'buyer-review-system', productId: product.id, conversationId: conversation.id, orderStatus: 'completed', deliveryStatus: 'delivered' }), source: 'local' } });
  const adapter = new NotConfiguredAutomationExecutionAdapter();
  const trigger = new ProductAutomationTrigger(store, configs, new AutomationWorkflowService(adapter), adapter, undefined, testLiveGate());
  const result = await trigger.onImEvent(admin.id, { accountId: account.id, externalConversationRef: conversation.externalConversationRef!, externalMessageRef: 'review-system-event', senderRef: created.buyerId, itemRef: created.itemId, direction: 'inbound', bodyType: 'system', platformSystemMessage: true, bodyText: '已评价', occurredAt: '2026-09-25T01:00:00.000Z' });
  assert.equal(result.accepted, true);
  assert.equal(result.result?.orderNo, created.orderNo);
  assert.equal(result.result?.reason, 'AUTOMATION_EXECUTION_NOT_CONFIGURED');
});

test('review trigger is idempotent, contains persistence failure, and does not send gift before fact commit', async () => {
  const { store, admin, account, product, coupon, configs } = await setup();
  const config = defaultProductAutomationConfig();
  config.reviewGift = { ...config.reviewGift, enabled: true, couponBatchIds: [coupon.id] };
  await configs.update({ adminId: admin.id, productId: product.id, expectedConfigVersion: 1, config, requestId: 'config', traceId: 'config' });
  await store.createOrder({ adminId: admin.id, order: { ...order({ id: 'review-order', orderNo: 'REVIEW-1', accountId: account.id, productId: product.id }), source: 'local' } });
  const port = new ReadyPort();
  const trigger = new ProductAutomationTrigger(store, configs, new AutomationWorkflowService(port), Object.assign(port, { readiness: 'ready' as const }), undefined, testLiveGate());
  const first = await trigger.onReviewEvent({ adminId: admin.id, accountId: account.id, orderNo: 'REVIEW-1', eventId: 'review-event-1' });
  const duplicate = await trigger.onReviewEvent({ adminId: admin.id, accountId: account.id, orderNo: 'REVIEW-1', eventId: 'review-event-1' });
  assert.equal(first.status, 'succeeded');
  assert.deepEqual(duplicate, first);
  assert.deepEqual(port.calls, ['review-fact', 'reserve:gift', 'send:gift', 'commit']);

  const failedPort = new ReadyPort();
  failedPort.reviewError = new Error('REVIEW_FACT_PERSIST_FAILED');
  const failedTrigger = new ProductAutomationTrigger(store, configs, new AutomationWorkflowService(failedPort), Object.assign(failedPort, { readiness: 'ready' as const }), undefined, testLiveGate());
  const failed = await failedTrigger.onReviewEvent({ adminId: admin.id, accountId: account.id, orderNo: 'REVIEW-1', eventId: 'review-event-2' });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.reason, 'REVIEW_FACT_PERSIST_FAILED');
  assert.deepEqual(failedPort.calls, ['review-fact']);
});

test('trigger reports scope mismatch and audit failure without masking the outcome', async () => {
  const { store, admin, account, product, configs } = await setup();
  const port = new ReadyPort();
  const trigger = new ProductAutomationTrigger(store, configs, new AutomationWorkflowService(port), Object.assign(port, { readiness: 'ready' as const }), async () => { throw new Error('AUDIT_STORE_DOWN'); }, testLiveGate());
  const mismatch = await trigger.onOrderRefresh({ adminId: admin.id, accountId: 'different-account', items: [order({ accountId: account.id, productId: product.id })], requestId: 'scope', traceId: 'scope' });
  assert.equal(mismatch.results[0]?.status, 'blocked');
  assert.equal(mismatch.results[0]?.reason, 'ACCOUNT_SCOPE_MISMATCH');
  const disabled = await trigger.onOrderRefresh({ adminId: admin.id, accountId: account.id, items: [order({ accountId: account.id, productId: product.id })], requestId: 'audit', traceId: 'audit' });
  assert.equal(disabled.results[0]?.status, 'skipped');
});

test('external order upsert links productId from account-scoped externalProductRef', async () => {
  const { store, admin, account, product } = await setup();
  const upserted = await store.upsertExternalOrder({
    adminId: admin.id,
    accountId: account.id,
    syncedAt: '2026-09-22T00:00:00.000Z',
    item: {
      orderNo: 'LINK-1', buyerId: 'buyer-link', buyerName: '关联买家', itemId: product.externalProductRef!, itemTitle: product.externalProductRef!, amountMinor: 1000,
      paymentStatus: 'paid', orderStatus: 'open', deliveryStatus: 'pending', afterSalesStatus: 'none', deliveryType: 'coupon_only', createdAt: '2026-09-22T00:00:00.000Z', sourcePayloadDigest: 'link-fixture',
    },
  });
  assert.equal(upserted.order.productId, product.id);
  assert.equal((await store.getOrder(admin.id, 'LINK-1', account.id))?.productId, product.id);
});

test('external order upsert links an existing buyer-item conversation when Xianyu omits conversationId', async () => {
  const { store, admin, account, product } = await setup();
  const conversation = await store.createConversation({ adminId: admin.id, accountId: account.id, buyerRef: 'buyer-conversation-link', itemRef: product.externalProductRef!, externalConversationRef: 'external-conversation-link' });
  const item = {
    orderNo: 'LINK-CONVERSATION-1', buyerId: 'buyer-conversation-link', buyerName: '会话关联买家', itemId: product.externalProductRef!, itemTitle: product.externalProductRef!, amountMinor: 1000,
    paymentStatus: 'paid' as const, orderStatus: 'open' as const, deliveryStatus: 'pending' as const, afterSalesStatus: 'none' as const, deliveryType: 'coupon_only' as const,
    createdAt: '2026-09-22T00:00:00.000Z', sourcePayloadDigest: 'conversation-link-fixture',
  };
  const first = await store.upsertExternalOrder({ adminId: admin.id, accountId: account.id, syncedAt: '2026-09-22T00:00:01.000Z', item });
  assert.equal(first.order.conversationId, conversation.id);
  const second = await store.upsertExternalOrder({ adminId: admin.id, accountId: account.id, syncedAt: '2026-09-22T00:00:02.000Z', item: { ...item, paymentStatus: 'paid', conversationId: undefined } });
  assert.equal(second.order.conversationId, conversation.id);
});

test('retryPaidAutoDelivery checks authoritative order state and re-runs automation for failed orders', async () => {
  const { store, admin, account, product, coupon, configs } = await setup();
  const config = defaultProductAutomationConfig();
  config.paidAutoDelivery = { ...config.paidAutoDelivery, enabled: true, couponBatchIds: [coupon.id], maxAttempts: 1, retryBackoffSeconds: 3600 };
  await configs.update({ adminId: admin.id, productId: product.id, expectedConfigVersion: 1, config, requestId: 'retry-cfg', traceId: 'retry-cfg' });

  const failedOrder = await store.createOrder({
    adminId: admin.id,
    order: {
      ...order({
        id: 'retry-order-1',
        orderNo: 'RETRY-ORDER-1',
        accountId: account.id,
        productId: product.id,
        paymentStatus: 'paid',
        orderStatus: 'open',
        deliveryStatus: 'pending',
        deliveryFailReason: 'coupon_delivery_item_unavailable',
      }),
      source: 'xianyu',
    },
  });

  const executionKey = `paid_auto_delivery:${account.id}:${failedOrder.orderNo}`;
  await store.claimAutomationExecution({ executionKey, fingerprint: 'stale-fingerprint', ownerToken: 'owner-1', leaseUntil: '2099-01-01T00:00:00.000Z' });
  await store.completeAutomationExecution({
    executionKey,
    ownerToken: 'owner-1',
    result: { status: 'manual_review', executionKey, reason: 'coupon_delivery_item_unavailable' },
    retryable: false,
  });

  const { PersistentAutomationExecutionLedger } = await import('../src/product-automation.js');
  const port = new ReadyPort();
  port.readOrderResult = { ...failedOrder, deliveryStatus: 'pending', orderStatus: 'open', paymentStatus: 'paid', afterSalesStatus: 'none' };
  const trigger = new ProductAutomationTrigger(
    store,
    configs,
    new AutomationWorkflowService(port, new PersistentAutomationExecutionLedger(store)),
    Object.assign(port, { readiness: 'ready' as const }),
    undefined,
    testLiveGate(),
  );

  const retried = await trigger.retryPaidAutoDelivery({
    adminId: admin.id,
    accountId: account.id,
    orderNo: failedOrder.orderNo,
    requestId: 'retry-req-1',
    traceId: 'retry-trace-1',
  });

  assert.equal(retried.outcome, 'succeeded');
  assert.equal(retried.status, 'succeeded');
  assert.equal(retried.order?.deliveryStatus, 'delivered');
  assert.equal(retried.order?.deliveryFailReason, undefined);
  assert.deepEqual(port.calls, ['read-order', 'reserve:delivery', 'send:delivery', 'commit', 'confirm']);
});

test('retryPaidAutoDelivery never re-delivers when remote or local order is already delivered', async () => {
  const { store, admin, account, product, coupon, configs } = await setup();
  const config = defaultProductAutomationConfig();
  config.paidAutoDelivery = { ...config.paidAutoDelivery, enabled: true, couponBatchIds: [coupon.id] };
  await configs.update({ adminId: admin.id, productId: product.id, expectedConfigVersion: 1, config, requestId: 'already-cfg', traceId: 'already-cfg' });

  const staleFailedOrder = await store.createOrder({
    adminId: admin.id,
    order: {
      ...order({
        id: 'retry-already-1',
        orderNo: 'RETRY-ALREADY-1',
        accountId: account.id,
        productId: product.id,
        paymentStatus: 'paid',
        orderStatus: 'failed',
        deliveryStatus: 'failed',
        deliveryFailReason: 'shipment_confirmation_unknown',
      }),
      source: 'xianyu',
    },
  });

  const port = new ReadyPort();
  port.readOrderResult = { ...staleFailedOrder, orderStatus: 'open', deliveryStatus: 'delivered' };
  const trigger = new ProductAutomationTrigger(
    store,
    configs,
    new AutomationWorkflowService(port),
    Object.assign(port, { readiness: 'ready' as const }),
    undefined,
    testLiveGate(),
  );

  const first = await trigger.retryPaidAutoDelivery({
    adminId: admin.id,
    accountId: account.id,
    orderNo: staleFailedOrder.orderNo,
    requestId: 'retry-already-req-1',
    traceId: 'retry-already-trace-1',
  });
  assert.equal(first.outcome, 'already_delivered');
  assert.equal(first.reason, 'ALREADY_DELIVERED');
  assert.equal(first.order?.deliveryStatus, 'delivered');
  assert.equal(first.order?.orderStatus, 'open');
  assert.equal(first.order?.deliveryFailReason, undefined);
  assert.deepEqual(port.calls, ['read-order']);

  const second = await trigger.retryPaidAutoDelivery({
    adminId: admin.id,
    accountId: account.id,
    orderNo: staleFailedOrder.orderNo,
    requestId: 'retry-already-req-2',
    traceId: 'retry-already-trace-2',
  });
  assert.equal(second.outcome, 'already_delivered');
  assert.deepEqual(port.calls, ['read-order']);
});

test('retryPaidAutoDelivery fails closed when authoritative state is unavailable and rejects non-failed orders', async () => {
  const { store, admin, account, product, coupon, configs } = await setup();
  const config = defaultProductAutomationConfig();
  config.paidAutoDelivery = { ...config.paidAutoDelivery, enabled: true, couponBatchIds: [coupon.id] };
  await configs.update({ adminId: admin.id, productId: product.id, expectedConfigVersion: 1, config, requestId: 'guard-cfg', traceId: 'guard-cfg' });

  const failedOrder = await store.createOrder({
    adminId: admin.id,
    order: {
      ...order({
        id: 'retry-unavailable-1',
        orderNo: 'RETRY-UNAVAILABLE-1',
        accountId: account.id,
        productId: product.id,
        deliveryStatus: 'failed',
        deliveryFailReason: 'XIANYU_IM_NOT_READY',
      }),
      source: 'xianyu',
    },
  });
  const pendingOrder = await store.createOrder({
    adminId: admin.id,
    order: {
      ...order({
        id: 'retry-pending-1',
        orderNo: 'RETRY-PENDING-1',
        accountId: account.id,
        productId: product.id,
        deliveryStatus: 'pending',
        deliveryFailReason: undefined,
      }),
      source: 'xianyu',
    },
  });

  const port = new ReadyPort();
  port.readOrderResult = undefined;
  const trigger = new ProductAutomationTrigger(
    store,
    configs,
    new AutomationWorkflowService(port),
    Object.assign(port, { readiness: 'ready' as const }),
    undefined,
    testLiveGate(),
  );

  const blocked = await trigger.retryPaidAutoDelivery({
    adminId: admin.id,
    accountId: account.id,
    orderNo: failedOrder.orderNo,
    requestId: 'retry-unavail-req',
    traceId: 'retry-unavail-trace',
  });
  assert.equal(blocked.outcome, 'blocked');
  assert.equal(blocked.reason, 'AUTHORITATIVE_ORDER_UNAVAILABLE');
  assert.deepEqual(port.calls, ['read-order']);

  await assert.rejects(
    () => trigger.retryPaidAutoDelivery({
      adminId: admin.id,
      accountId: account.id,
      orderNo: pendingOrder.orderNo,
      requestId: 'retry-pending-req',
      traceId: 'retry-pending-trace',
    }),
    (error: unknown) => (error as { code?: string; statusCode?: number })?.code === 'ORDER_RETRY_NOT_FAILED' && (error as { statusCode?: number })?.statusCode === 409,
  );
});

test('retryPaidAutoDelivery returns already_delivered without resending when ledger already succeeded', async () => {
  const { store, admin, account, product, coupon, configs } = await setup();
  const config = defaultProductAutomationConfig();
  config.paidAutoDelivery = { ...config.paidAutoDelivery, enabled: true, couponBatchIds: [coupon.id] };
  await configs.update({ adminId: admin.id, productId: product.id, expectedConfigVersion: 1, config, requestId: 'ledger-ok-cfg', traceId: 'ledger-ok-cfg' });

  const staleFailedOrder = await store.createOrder({
    adminId: admin.id,
    order: {
      ...order({
        id: 'retry-ledger-ok-1',
        orderNo: 'RETRY-LEDGER-OK-1',
        accountId: account.id,
        productId: product.id,
        paymentStatus: 'paid',
        orderStatus: 'open',
        deliveryStatus: 'failed',
        deliveryFailReason: 'LOCAL_ORDER_STATUS_PERSIST_FAILED',
      }),
      source: 'xianyu',
    },
  });

  const executionKey = `paid_auto_delivery:${account.id}:${staleFailedOrder.orderNo}`;
  await store.claimAutomationExecution({ executionKey, fingerprint: 'orig-fp', ownerToken: 'owner-ok', leaseUntil: '2099-01-01T00:00:00.000Z' });
  await store.completeAutomationExecution({
    executionKey,
    ownerToken: 'owner-ok',
    result: { status: 'succeeded', executionKey, externalRef: 'ext-done-1' },
    retryable: false,
  });

  const { PersistentAutomationExecutionLedger } = await import('../src/product-automation.js');
  const port = new ReadyPort();
  port.readOrderResult = { ...staleFailedOrder, deliveryStatus: 'pending', orderStatus: 'open', paymentStatus: 'paid', afterSalesStatus: 'none' };
  const trigger = new ProductAutomationTrigger(
    store,
    configs,
    new AutomationWorkflowService(port, new PersistentAutomationExecutionLedger(store)),
    Object.assign(port, { readiness: 'ready' as const }),
    undefined,
    testLiveGate(),
  );

  const result = await trigger.retryPaidAutoDelivery({
    adminId: admin.id,
    accountId: account.id,
    orderNo: staleFailedOrder.orderNo,
    requestId: 'retry-ledger-ok-req',
    traceId: 'retry-ledger-ok-trace',
  });
  assert.equal(result.outcome, 'already_delivered');
  assert.equal(result.reason, 'ALREADY_DELIVERED');
  assert.equal(result.order?.deliveryStatus, 'delivered');
  assert.equal(result.order?.deliveryFailReason, undefined);
  assert.deepEqual(port.calls, ['read-order']);
});

test('retryPaidAutoDelivery blocks refunded or closed remote orders without sending', async () => {
  const { store, admin, account, product, coupon, configs } = await setup();
  const config = defaultProductAutomationConfig();
  config.paidAutoDelivery = { ...config.paidAutoDelivery, enabled: true, couponBatchIds: [coupon.id] };
  await configs.update({ adminId: admin.id, productId: product.id, expectedConfigVersion: 1, config, requestId: 'refund-cfg', traceId: 'refund-cfg' });

  const failedOrder = await store.createOrder({
    adminId: admin.id,
    order: {
      ...order({
        id: 'retry-refund-1',
        orderNo: 'RETRY-REFUND-1',
        accountId: account.id,
        productId: product.id,
        deliveryStatus: 'failed',
        deliveryFailReason: 'coupon_delivery_item_unavailable',
      }),
      source: 'xianyu',
    },
  });

  const port = new ReadyPort();
  port.readOrderResult = { ...failedOrder, paymentStatus: 'paid', orderStatus: 'open', deliveryStatus: 'pending', afterSalesStatus: 'refunding' };
  const trigger = new ProductAutomationTrigger(
    store,
    configs,
    new AutomationWorkflowService(port),
    Object.assign(port, { readiness: 'ready' as const }),
    undefined,
    testLiveGate(),
  );

  const result = await trigger.retryPaidAutoDelivery({
    adminId: admin.id,
    accountId: account.id,
    orderNo: failedOrder.orderNo,
    requestId: 'retry-refund-req',
    traceId: 'retry-refund-trace',
  });
  assert.equal(result.outcome, 'blocked');
  assert.equal(result.reason, 'ORDER_NOT_DELIVERABLE');
  assert.deepEqual(port.calls, ['read-order']);
});

test('retryPaidAutoDelivery recovers shipment confirmation only when coupon was already sent and MTOP failed', async () => {
  const { store, admin, account, product, coupon, configs } = await setup();
  const config = defaultProductAutomationConfig();
  config.paidAutoDelivery = { ...config.paidAutoDelivery, enabled: true, couponBatchIds: [coupon.id], autoConfirm: true };
  await configs.update({ adminId: admin.id, productId: product.id, expectedConfigVersion: 1, config, requestId: 'ship-only-cfg', traceId: 'ship-only-cfg' });

  const failedOrder = await store.createOrder({
    adminId: admin.id,
    order: {
      ...order({
        id: 'retry-ship-only-1',
        orderNo: 'RETRY-SHIP-ONLY-1',
        accountId: account.id,
        productId: product.id,
        deliveryStatus: 'pending',
      }),
      source: 'xianyu',
    },
  });

  const { PersistentAutomationExecutionLedger } = await import('../src/product-automation.js');
  const port = new ReadyPort();
  let failConfirmOnce = true;
  port.confirmShipment = async () => {
    port.calls.push('confirm');
    if (failConfirmOnce) {
      failConfirmOnce = false;
      return external('failed', 'MTOP_BUSINESS_ERROR');
    }
    return external('succeeded');
  };
  port.readOrderResult = { ...failedOrder, paymentStatus: 'paid', orderStatus: 'open', deliveryStatus: 'pending', afterSalesStatus: 'none' };

  const workflow = new AutomationWorkflowService(port, new PersistentAutomationExecutionLedger(store));
  const trigger = new ProductAutomationTrigger(
    store,
    configs,
    workflow,
    Object.assign(port, { readiness: 'ready' as const }),
    undefined,
    testLiveGate(),
  );

  const initial = await trigger.onOrderRefresh({
    adminId: admin.id,
    accountId: account.id,
    items: [failedOrder],
    requestId: 'ship-only-initial',
    traceId: 'ship-only-initial',
  });
  assert.equal(initial.results[0]?.status, 'manual_review');
  assert.equal(initial.results[0]?.reason, 'shipment_confirmation_failed:MTOP_BUSINESS_ERROR');
  assert.deepEqual(port.calls, ['read-order', 'reserve:delivery', 'send:delivery', 'commit', 'confirm', 'manual:shipment_confirmation_failed:MTOP_BUSINESS_ERROR']);

  port.calls.length = 0;
  const retried = await trigger.retryPaidAutoDelivery({
    adminId: admin.id,
    accountId: account.id,
    orderNo: failedOrder.orderNo,
    requestId: 'ship-only-retry',
    traceId: 'ship-only-retry',
  });
  assert.equal(retried.outcome, 'succeeded');
  assert.equal(retried.order?.deliveryStatus, 'delivered');
  assert.deepEqual(port.calls, ['read-order', 'confirm']);
});

test('retryPaidAutoDelivery resets quarantined DELIVERY_SEND_RESULT_UNKNOWN state after verifying remote pending, while background refresh stays fail-closed and succeeded ledger is never overwritten', async () => {
  const { store, admin, account, product, coupon, configs } = await setup();
  const config = defaultProductAutomationConfig();
  config.paidAutoDelivery = { ...config.paidAutoDelivery, enabled: true, couponBatchIds: [coupon.id] };
  await configs.update({ adminId: admin.id, productId: product.id, expectedConfigVersion: 1, config, requestId: 'unknown-mr-cfg', traceId: 'unknown-mr-cfg' });

  const unknownOrder = await store.createOrder({
    adminId: admin.id,
    order: {
      ...order({
        id: 'retry-unknown-mr-1',
        orderNo: 'RETRY-UNKNOWN-MR-1',
        accountId: account.id,
        productId: product.id,
        deliveryStatus: 'pending',
        deliveryFailReason: 'DELIVERY_SEND_RESULT_UNKNOWN',
      }),
      source: 'xianyu',
    },
  });

  const executionKey = `paid_auto_delivery:${account.id}:${unknownOrder.orderNo}`;
  // Simulate the exact production quarantined state: reserved & quarantined coupon, unknown guard/step, manual_review ledger
  const reserved = await store.reserveCoupon({ adminId: admin.id, accountId: account.id, batchIds: [coupon.id], quantity: 1, executionKey, purpose: 'delivery' });
  await store.bindDeliveryReservation({ adminId: admin.id, accountId: account.id, orderNo: unknownOrder.orderNo, reservationId: reserved.reservationId, executionKey });
  await store.beginDeliverySendStep({ adminId: admin.id, accountId: account.id, orderNo: unknownOrder.orderNo, executionKey, stepKey: `${reserved.items[0]!.itemId}:image:0` });
  await store.markDeliverySendUnknown({ accountId: account.id, orderNo: unknownOrder.orderNo, executionKey, stepKey: `${reserved.items[0]!.itemId}:image:0` });
  await store.quarantineCouponReservation({ adminId: admin.id, executionKey, reason: 'DELIVERY_SEND_RESULT_UNKNOWN' });
  await store.claimAutomationExecution({ executionKey, fingerprint: 'orig-fp', ownerToken: 'owner-u', leaseUntil: '2099-01-01T00:00:00.000Z' });
  await store.completeAutomationExecution({
    executionKey,
    ownerToken: 'owner-u',
    result: { status: 'manual_review', executionKey, reason: 'DELIVERY_SEND_RESULT_UNKNOWN' },
    retryable: false,
  });

  // Succeeded ledger must never be claimed or reset
  const succeededKey = `paid_auto_delivery:${account.id}:SUCCEEDED-GUARD`;
  await store.claimAutomationExecution({ executionKey: succeededKey, fingerprint: 'fp-ok', ownerToken: 'owner-s', leaseUntil: '2099-01-01T00:00:00.000Z' });
  await store.completeAutomationExecution({
    executionKey: succeededKey,
    ownerToken: 'owner-s',
    result: { status: 'succeeded', executionKey: succeededKey, externalRef: 'ext-1' },
    retryable: false,
  });
  const claimedSucceeded = await store.claimAutomationExecution({ executionKey: succeededKey, fingerprint: 'fp-ok', ownerToken: 'owner-s2', leaseUntil: '2099-01-01T00:00:00.000Z', allowFailureRecovery: true });
  assert.equal(claimedSucceeded.claimed, false);
  const resetSucceeded = await store.resetFailedAutoDeliveryForManualRetry({ adminId: admin.id, accountId: account.id, orderNo: 'SUCCEEDED-GUARD', executionKey: succeededKey });
  assert.deepEqual(resetSucceeded, { reset: false, mode: 'skipped', reason: 'ALREADY_SUCCEEDED' });

  const { PersistentAutomationExecutionLedger } = await import('../src/product-automation.js');
  const port = new ReadyPort();
  port.readOrderResult = { ...unknownOrder, paymentStatus: 'paid', orderStatus: 'open', deliveryStatus: 'pending', afterSalesStatus: 'none' };
  const trigger = new ProductAutomationTrigger(
    store,
    configs,
    new AutomationWorkflowService(port, new PersistentAutomationExecutionLedger(store)),
    Object.assign(port, { readiness: 'ready' as const }),
    undefined,
    testLiveGate(),
  );

  // Background automatic refresh MUST still stay fail-closed on DELIVERY_SEND_RESULT_UNKNOWN (never reserves or sends)
  const bg = await trigger.onOrderRefresh({ adminId: admin.id, accountId: account.id, items: [unknownOrder], requestId: 'bg-refresh', traceId: 'bg-refresh' });
  assert.notEqual(bg.results[0]?.status, 'succeeded');
  assert.deepEqual(port.calls, ['read-order']);

  // Explicit operator manual retry verifies remote pending, resets quarantined state, and succeeds
  port.calls.length = 0;
  const retried = await trigger.retryPaidAutoDelivery({
    adminId: admin.id,
    accountId: account.id,
    orderNo: unknownOrder.orderNo,
    requestId: 'unknown-mr-req',
    traceId: 'unknown-mr-trace',
  });
  assert.equal(retried.outcome, 'succeeded');
  assert.equal(retried.order?.deliveryStatus, 'delivered');
  assert.equal(retried.order?.deliveryFailReason, undefined);
  assert.deepEqual(port.calls, ['read-order', 'reserve:delivery', 'send:delivery', 'commit', 'confirm']);
});

test('resetFailedAutoDeliveryForManualRetry preserves reserved coupon item on partial send success and skips active running ledger', async () => {
  const { store, admin, account, coupon } = await setup();

  // Active running execution must not be reset
  const runningKey = `paid_auto_delivery:${account.id}:RUNNING-ORDER-1`;
  await store.claimAutomationExecution({ executionKey: runningKey, fingerprint: 'fp-run', ownerToken: 'owner-run', leaseUntil: '2099-01-01T00:00:00.000Z' });
  const runningReset = await store.resetFailedAutoDeliveryForManualRetry({ adminId: admin.id, accountId: account.id, orderNo: 'RUNNING-ORDER-1', executionKey: runningKey });
  assert.deepEqual(runningReset, { reset: false, mode: 'skipped', reason: 'EXECUTION_RUNNING' });

  // Partial send success (image:0 succeeded, text:0 unknown) must keep original reservation & item reserved, never leaking item back to pool
  const partialOrderNo = 'PARTIAL-ORDER-1';
  const partialKey = `paid_auto_delivery:${account.id}:${partialOrderNo}`;
  const reserved = await store.reserveCoupon({ adminId: admin.id, accountId: account.id, batchIds: [coupon.id], quantity: 1, executionKey: partialKey, purpose: 'delivery' });
  const itemId = reserved.items[0]!.itemId;
  await store.bindDeliveryReservation({ adminId: admin.id, accountId: account.id, orderNo: partialOrderNo, reservationId: reserved.reservationId, executionKey: partialKey });
  await store.beginDeliverySendStep({ adminId: admin.id, accountId: account.id, orderNo: partialOrderNo, executionKey: partialKey, stepKey: `${itemId}:image:0` });
  await store.completeDeliverySendStep({ accountId: account.id, orderNo: partialOrderNo, executionKey: partialKey, stepKey: `${itemId}:image:0`, externalRef: 'msg-img-1' });
  await store.beginDeliverySendStep({ adminId: admin.id, accountId: account.id, orderNo: partialOrderNo, executionKey: partialKey, stepKey: `${itemId}:text:0` });
  await store.markDeliverySendUnknown({ accountId: account.id, orderNo: partialOrderNo, executionKey: partialKey, stepKey: `${itemId}:text:0` });
  await store.quarantineCouponReservation({ adminId: admin.id, executionKey: partialKey, reason: 'DELIVERY_SEND_RESULT_UNKNOWN' });

  const reset = await store.resetFailedAutoDeliveryForManualRetry({ adminId: admin.id, accountId: account.id, orderNo: partialOrderNo, executionKey: partialKey });
  assert.deepEqual(reset, { reset: true, mode: 'full' });

  // Original reservation is restored in-place (same reservationId & itemId) so item is not leaked to other orders
  const restored = await store.getCouponReservation({ adminId: admin.id, reservationId: reserved.reservationId, executionKey: partialKey });
  assert.equal(restored?.status, 'reserved');
  assert.equal(restored?.items[0]?.itemId, itemId);

  // Already-succeeded image:0 step is skipped on replay, while text:0 is ready to send
  const imgReplay = await store.beginDeliverySendStep({ adminId: admin.id, accountId: account.id, orderNo: partialOrderNo, executionKey: partialKey, stepKey: `${itemId}:image:0` });
  assert.deepEqual(imgReplay, { status: 'succeeded', externalRef: 'msg-img-1' });
  const txtReplay = await store.beginDeliverySendStep({ adminId: admin.id, accountId: account.id, orderNo: partialOrderNo, executionKey: partialKey, stepKey: `${itemId}:text:0` });
  assert.deepEqual(txtReplay, { status: 'ready' });
});
