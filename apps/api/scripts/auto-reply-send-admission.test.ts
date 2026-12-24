import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { assertScopedAutoReplyAdmission } from '../src/auto-reply-enqueue-gate.js';
import { ReliableExternalAutoReplySender } from '../src/auto-reply-outbox.js';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import type { Store } from '../src/domain.js';
import { XianyuImService } from '../src/xianyu-im-service.js';

function runtime() {
  return createApp(loadConfig({
    HOST: '127.0.0.1',
    PORT: '0',
    DATABASE_URL: '',
    REDIS_URL: '',
    ALLOW_IN_MEMORY: 'true',
    COOKIE_SECURE: 'false',
    XIANYU_QR_MODE: 'stub',
    AGENT_RUNTIME: 'in-process',
    API_KEY: 'test-key',
    AUTO_REPLY_MODEL_ENABLED: 'false',
    AUTO_REPLY_SEND_MODE: 'simulate',
  }));
}

async function enableAccount(app: ReturnType<typeof createApp>, adminId: string, accountId: string) {
  await app.autoReplyAgentSettings.update({
    adminId,
    accountId,
    expectedVersion: 0,
    patch: { enabled: true },
    requestId: `enable-${accountId}`,
    traceId: `enable-${accountId}`,
  });
}

function admission(store: Store, settings: { enabled: boolean }) {
  return (input: { adminId: string; accountId: string; conversationId?: string; inboundMessageId?: string }) => assertScopedAutoReplyAdmission({
    settings,
    getConversation: (adminId, conversationId) => store.getConversation(adminId, conversationId),
    getMessage: (adminId, conversationId, messageId) => store.getMessage(adminId, conversationId, messageId),
    findProductAutoReplyEnabled: (adminId, accountId, itemRef) => store.findProductAutoReplyEnabled(adminId, accountId, itemRef),
  }, input);
}

async function seedSeller(app: ReturnType<typeof createApp>, label: string) {
  const admin = await app.store.createAdmin({ email: `${label}@example.com`, passwordHash: 'hash', displayName: label });
  const account = await app.store.createAccount({ adminId: admin.id, platform: 'xianyu', sellerRef: `${label}-seller` });
  await enableAccount(app, admin.id, account.id);
  const product = await app.store.createProduct({ adminId: admin.id, accountId: account.id, externalProductRef: `${label}-item`, title: label, status: 'published' });
  const conversation = await app.store.createConversation({ adminId: admin.id, accountId: account.id, buyerRef: `${label}-buyer`, buyerDisplayName: 'Buyer', itemRef: product.externalProductRef, externalConversationRef: `${label}-conversation` });
  return { admin, account, product, conversation };
}

test('turning the product switch off while IM is connecting cancels the send', async () => {
  const app = runtime();
  const { admin, account, product, conversation } = await seedSeller(app, 'im-wait');
  const inbound = await app.store.createMessage({ adminId: admin.id, conversationId: conversation.id, direction: 'inbound', senderRole: 'buyer', bodyType: 'text', bodyText: '在吗' });
  const service = new XianyuImService(app.store, {} as never, app.messages);
  const mutable = service as unknown as {
    ensureClient: () => Promise<{ sendText: () => Promise<{ externalMessageRef?: string }> }>;
    autoReplySendGate: ReturnType<typeof admission>;
  };
  let release!: () => void;
  let entered = false;
  let writes = 0;
  const waiting = new Promise<void>((resolve) => { release = resolve; });
  mutable.ensureClient = async () => {
    entered = true;
    await waiting;
    return { sendText: async () => { writes += 1; return { externalMessageRef: 'should-not-send.PNM' }; } };
  };
  mutable.autoReplySendGate = async (input) => {
    const settings = await app.autoReplyAgentSettings.get(input.adminId, input.accountId);
    await admission(app.store, settings)(input);
  };
  const pending = service.sendAutoReplyText(admin.id, account.id, conversation.id, '自动回复', 'im-wait-request', 'im-wait-trace', inbound.message.id);
  while (!entered) await new Promise((resolve) => setTimeout(resolve, 5));
  await app.products.update({ adminId: admin.id, productId: product.id, expectedConfigVersion: product.configVersion, patch: { autoReplyEnabled: false }, requestId: 'im-wait-off', traceId: 'im-wait-off' });
  release();
  await assert.rejects(pending, (error: Error) => error.message === 'PRODUCT_AUTO_REPLY_DISABLED');
  assert.equal(writes, 0);
  assert.deepEqual(await app.store.findProductAutoReplyEnabled(admin.id, account.id, product.externalProductRef!), { enabled: false });
  await app.close();
});

test('a product switch turned off before the reconnect retry is not sent', async () => {
  const app = runtime();
  const { admin, account, product, conversation } = await seedSeller(app, 'im-retry');
  const inbound = await app.store.createMessage({ adminId: admin.id, conversationId: conversation.id, direction: 'inbound', senderRole: 'buyer', bodyType: 'text', bodyText: '在吗' });
  const service = new XianyuImService(app.store, {} as never, app.messages);
  const mutable = service as unknown as {
    ensureClient: () => Promise<{ sendText: (conversationRef: string, recipientRef: string, text: string, requestId?: string, beforeSend?: () => Promise<void>) => Promise<{ externalMessageRef?: string }> }>;
    autoReplySendGate: ReturnType<typeof admission>;
  };
  let writes = 0;
  let attempts = 0;
  mutable.ensureClient = async () => ({
    sendText: async (_conversationRef, _recipientRef, _text, _requestId, beforeSend) => {
      attempts += 1;
      await beforeSend?.();
      await app.products.update({ adminId: admin.id, productId: product.id, expectedConfigVersion: product.configVersion, patch: { autoReplyEnabled: false }, requestId: 'im-retry-off', traceId: 'im-retry-off' });
      throw new Error('XIANYU_IM_NOT_CONNECTED');
    },
  });
  mutable.autoReplySendGate = async (input) => {
    const settings = await app.autoReplyAgentSettings.get(input.adminId, input.accountId);
    await admission(app.store, settings)(input);
  };
  await assert.rejects(
    service.sendAutoReplyText(admin.id, account.id, conversation.id, '自动回复', 'im-retry-request', 'im-retry-trace', inbound.message.id),
    (error: Error) => error.message === 'PRODUCT_AUTO_REPLY_DISABLED',
  );
  assert.equal(attempts, 1);
  assert.equal(writes, 0);
  await app.close();
});

test('a message older than the newest 200 is still admitted when it is after the enable time', async () => {
  const app = runtime();
  const { admin, account, product, conversation } = await seedSeller(app, 'window-after');
  const inbound = await app.store.createMessage({ adminId: admin.id, conversationId: conversation.id, direction: 'inbound', senderRole: 'buyer', bodyType: 'text', bodyText: '开启后的消息', createdAt: '2099-01-01T00:00:00.000Z' });
  for (let index = 0; index < 200; index += 1) {
    await app.store.createMessage({ adminId: admin.id, conversationId: conversation.id, direction: 'inbound', senderRole: 'buyer', bodyType: 'text', bodyText: `后续${index}`, createdAt: '2099-01-02T00:00:00.000Z', externalMessageRef: `window-after-${index}.PNM` });
  }
  const page = await app.store.listMessages(admin.id, conversation.id, { limit: 200 });
  assert.equal(page.items.some((message) => message.id === inbound.message.id), false);
  assert.equal((await app.store.getMessage(admin.id, conversation.id, inbound.message.id))?.createdAt, '2099-01-01T00:00:00.000Z');
  let calls = 0;
  const sender = new ReliableExternalAutoReplySender(app.store, app.messages, async () => { calls += 1; return { externalMessageRef: 'window-after-sent.PNM' }; }, {
    assertAutoReplyEnabled: async (adminId, accountId, input) => {
      const settings = await app.autoReplyAgentSettings.get(adminId, accountId);
      await admission(app.store, settings)({ adminId, accountId, conversationId: input?.conversation.id, inboundMessageId: input?.inboundMessageId });
    },
    assertMessageRecent: async (input) => {
      assert.ok(await app.store.getMessage(input.adminId, input.conversation.id, input.inboundMessageId!));
    },
  });
  const sent = await sender.send({ adminId: admin.id, accountId: account.id, requestId: 'window-after-request', traceId: 'window-after-trace', runId: randomUUID(), inboundMessageId: inbound.message.id, conversation, recipientRef: conversation.buyerRef, text: '可以拍', mode: 'live' });
  assert.equal(sent.outcome, 'known_success');
  assert.equal(calls, 1);
  const recoverRequest = 'window-after-recover';
  const recoverRun = randomUUID();
  await app.store.enqueueAutoReplyOutbox({ scope: 'auto_reply_send', aggregateType: 'auto_reply_run', aggregateId: recoverRun, operation: 'send_text', idempotencyKey: recoverRequest, payload: { adminId: admin.id, accountId: account.id, conversationId: conversation.id, recipientRef: conversation.buyerRef, text: '恢复回复', requestId: recoverRequest, traceId: recoverRequest, runId: recoverRun, inboundMessageId: inbound.message.id, conversation: { id: conversation.id, accountId: account.id, buyerRef: conversation.buyerRef, externalConversationRef: conversation.externalConversationRef } } });
  await sender.recoverRun({ adminId: admin.id, runId: recoverRun });
  assert.equal(calls, 2);
  assert.equal((await app.store.getAutoReplyOutbox('auto_reply_send', recoverRequest))?.status, 'succeeded');
  assert.equal(product.autoReplyEnabled, true);
  await app.close();
});

test('a message older than the newest 200 is still rejected when it is before the product enable time', async () => {
  const app = runtime();
  const { admin, account, conversation } = await seedSeller(app, 'window-before');
  const inbound = await app.store.createMessage({ adminId: admin.id, conversationId: conversation.id, direction: 'inbound', senderRole: 'buyer', bodyType: 'text', bodyText: '开启前的消息', createdAt: '2020-01-01T00:00:00.000Z' });
  for (let index = 0; index < 200; index += 1) {
    await app.store.createMessage({ adminId: admin.id, conversationId: conversation.id, direction: 'inbound', senderRole: 'buyer', bodyType: 'text', bodyText: `后续${index}`, createdAt: '2099-01-02T00:00:00.000Z', externalMessageRef: `window-before-${index}.PNM` });
  }
  const page = await app.store.listMessages(admin.id, conversation.id, { limit: 200 });
  assert.equal(page.items.some((message) => message.id === inbound.message.id), false);
  let calls = 0;
  const sender = new ReliableExternalAutoReplySender(app.store, app.messages, async () => { calls += 1; return { externalMessageRef: 'window-before-sent.PNM' }; }, {
    assertAutoReplyEnabled: async (adminId, accountId, input) => {
      const settings = await app.autoReplyAgentSettings.get(adminId, accountId);
      await admission(app.store, settings)({ adminId, accountId, conversationId: input?.conversation.id, inboundMessageId: input?.inboundMessageId });
    },
  });
  await assert.rejects(
    sender.send({ adminId: admin.id, accountId: account.id, requestId: 'window-before-request', traceId: 'window-before-trace', runId: randomUUID(), inboundMessageId: inbound.message.id, conversation, recipientRef: conversation.buyerRef, text: '不应发送', mode: 'live' }),
    (error: Error) => error.message === 'PRODUCT_AUTO_REPLY_BEFORE_ENABLE',
  );
  const recoverRequest = 'window-before-recover';
  const recoverRun = randomUUID();
  await app.store.enqueueAutoReplyOutbox({ scope: 'auto_reply_send', aggregateType: 'auto_reply_run', aggregateId: recoverRun, operation: 'send_text', idempotencyKey: recoverRequest, payload: { adminId: admin.id, accountId: account.id, conversationId: conversation.id, recipientRef: conversation.buyerRef, text: '不应恢复', requestId: recoverRequest, traceId: recoverRequest, runId: recoverRun, inboundMessageId: inbound.message.id, conversation: { id: conversation.id, accountId: account.id, buyerRef: conversation.buyerRef, externalConversationRef: conversation.externalConversationRef } } });
  await sender.recoverRun({ adminId: admin.id, runId: recoverRun });
  assert.equal(calls, 0);
  assert.equal((await app.store.getAutoReplyOutbox('auto_reply_send', recoverRequest))?.lastErrorCode, 'PRODUCT_AUTO_REPLY_BEFORE_ENABLE');
  await app.close();
});


test('persisted master/product combinations gate live outbox sends without changing either switch', async () => {
  const app = runtime();
  try {
    for (const masterEnabled of [false, true]) for (const productEnabled of [false, true]) {
      const label = 'linkage-' + masterEnabled + '-' + productEnabled;
      const { admin, account, product, conversation } = await seedSeller(app, label);
      const settings = await app.autoReplyAgentSettings.get(admin.id, account.id);
      await app.autoReplyAgentSettings.update({ adminId: admin.id, accountId: account.id, expectedVersion: settings.configVersion, patch: { enabled: masterEnabled }, requestId: label, traceId: label });
      if (!productEnabled) await app.products.update({ adminId: admin.id, productId: product.id, expectedConfigVersion: product.configVersion, patch: { autoReplyEnabled: false }, requestId: label, traceId: label });
      const beforeMaster = await app.autoReplyAgentSettings.get(admin.id, account.id);
      const beforeProduct = await app.store.getProduct(admin.id, product.id);
      const inbound = await app.store.createMessage({ adminId: admin.id, conversationId: conversation.id, direction: 'inbound', senderRole: 'buyer', bodyType: 'text', bodyText: '有货吗' });
      let writes = 0;
      const sender = new ReliableExternalAutoReplySender(app.store, app.messages, async () => { writes++; return { externalMessageRef: label + '.PNM' }; }, {
        assertAutoReplyEnabled: async (adminId, accountId, input) => admission(app.store, await app.autoReplyAgentSettings.get(adminId, accountId))({ adminId, accountId, conversationId: input?.conversation.id, inboundMessageId: input?.inboundMessageId }),
      });
      const send = () => sender.send({ adminId: admin.id, accountId: account.id, conversation, recipientRef: conversation.buyerRef, text: '有货', mode: 'live', runId: randomUUID(), inboundMessageId: inbound.message.id, requestId: label, traceId: label });
      if (masterEnabled && productEnabled) assert.equal((await send()).outcome, 'known_success');
      else await assert.rejects(send, (error: Error) => error.message === (!masterEnabled ? 'AUTO_REPLY_DISABLED' : 'PRODUCT_AUTO_REPLY_DISABLED'));
      assert.equal(writes, masterEnabled && productEnabled ? 1 : 0);
      assert.deepEqual(await app.autoReplyAgentSettings.get(admin.id, account.id), beforeMaster);
      assert.deepEqual(await app.store.getProduct(admin.id, product.id), beforeProduct);
    }
  } finally { await app.close(); }
});
