import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import {
  evaluateInboundMessageRecency,
  HISTORICAL_MESSAGE_IGNORED,
} from '../src/auto-reply-freshness.js';
import {
  CONVERSATION_BUYER_ROLE_IGNORED,
  CONVERSATION_ROLE_UNVERIFIED,
  ConversationTradeRoleResolver,
  evaluateSellerAutoReplyRoleGate,
  resolveAndPersistConversationTradeRole,
} from '../src/conversation-trade-role.js';
import { AUTO_REPLY_SEND_OUTBOX_SCOPE, ReliableExternalAutoReplySender } from '../src/auto-reply-outbox.js';
import { XianyuImService } from '../src/xianyu-im-service.js';
import type { XianyuMtopClient } from '../src/xianyu-mtop.js';

function createTestRuntime(overrides: Record<string, string> = {}) {
  return createApp(loadConfig({
    AUTO_REPLY_AGENT_SEND_DELAY_SECONDS: '0',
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
    ...overrides,
  }));
}

test('resolves seller role when item detail sellerId matches current account', async () => {
  const runtime = createTestRuntime();
  try {
    const admin = await runtime.store.createAdmin({ email: 'seller-role@example.com', passwordHash: 'hash', displayName: 'Seller' });
    const account = await runtime.store.createAccount({ adminId: admin.id, platform: 'xianyu', sellerRef: '1000010001' });
    const resolver = new ConversationTradeRoleResolver(runtime.store, {
      lookupItemSeller: async () => ({ sellerId: '1000010001' }),
    });
    const resolved = await resolver.resolve({
      adminId: admin.id,
      accountId: account.id,
      peerRef: '99887766',
      itemRef: '9000000000001',
    });
    assert.equal(resolved.tradeRole, 'seller');
    assert.equal(resolved.tradeRoleSource, 'item_detail');
    assert.equal(resolved.itemSellerRef, '1000010001');
    assert.equal(resolved.tradeRoleItemRef, '9000000000001');
  } finally {
    await runtime.close();
  }
});

test('resolves buyer role when item detail sellerId belongs to peer', async () => {
  const runtime = createTestRuntime();
  try {
    const admin = await runtime.store.createAdmin({ email: 'buyer-role@example.com', passwordHash: 'hash', displayName: 'Buyer' });
    const account = await runtime.store.createAccount({ adminId: admin.id, platform: 'xianyu', sellerRef: '1000010001' });
    const resolver = new ConversationTradeRoleResolver(runtime.store, {
      lookupItemSeller: async () => ({ sellerId: '2000020002' }),
    });
    const resolved = await resolver.resolve({
      adminId: admin.id,
      accountId: account.id,
      peerRef: '2000020002',
      itemRef: '9000000000001',
    });
    assert.equal(resolved.tradeRole, 'buyer');
    assert.equal(resolved.tradeRoleSource, 'item_detail');
    assert.equal(resolved.itemSellerRef, '2000020002');
  } finally {
    await runtime.close();
  }
});

test('fails closed to unknown when item is missing, deleted, or evidence conflicts', async () => {
  const runtime = createTestRuntime();
  try {
    const admin = await runtime.store.createAdmin({ email: 'unknown-conflict@example.com', passwordHash: 'hash', displayName: 'Admin' });
    const account = await runtime.store.createAccount({ adminId: admin.id, platform: 'xianyu', sellerRef: '1000010001' });

    const notFoundResolver = new ConversationTradeRoleResolver(runtime.store, {
      lookupItemSeller: async () => ({ notFound: true }),
    });
    const missingItem = await notFoundResolver.resolve({
      adminId: admin.id,
      accountId: account.id,
      peerRef: '3000030003',
      itemRef: undefined,
    });
    assert.equal(missingItem.tradeRole, 'unknown');
    assert.equal(missingItem.tradeRoleSource, 'unresolved');

    const deletedItem = await notFoundResolver.resolve({
      adminId: admin.id,
      accountId: account.id,
      peerRef: '3000030003',
      itemRef: '9000000000002',
    });
    assert.equal(deletedItem.tradeRole, 'unknown');
    assert.equal(deletedItem.tradeRoleSource, 'unresolved');

    // Conflict: own_product claims seller, but item_detail returns a different sellerId
    await runtime.store.createProduct({
      adminId: admin.id,
      accountId: account.id,
      externalProductRef: '1099000000001',
      title: '冲突测试商品',
      status: 'published',
    });
    const conflictResolver = new ConversationTradeRoleResolver(runtime.store, {
      lookupItemSeller: async () => ({ sellerId: '88888888' }),
    });
    const conflict = await conflictResolver.resolve({
      adminId: admin.id,
      accountId: account.id,
      peerRef: '88888888',
      itemRef: '1099000000001',
    });
    assert.equal(conflict.tradeRole, 'unknown');
    assert.equal(conflict.tradeRoleSource, 'conflict');
  } finally {
    await runtime.close();
  }
});

test('same peer switching from seller item to buyer item invalidates old role and blocks auto-reply', async () => {
  const runtime = createTestRuntime();
  try {
    const admin = await runtime.store.createAdmin({ email: 'role-switch@example.com', passwordHash: 'hash', displayName: 'Switch' });
    const account = await runtime.store.createAccount({ adminId: admin.id, platform: 'xianyu', sellerRef: '1000010001' });
    const peerId = '555666777';
    const myItemId = '1000000000011';
    const peerItemId = '1000000000022';

    // Account owns myItemId and even has a historical sold order from peerId for myItemId
    await runtime.store.createProduct({
      adminId: admin.id,
      accountId: account.id,
      externalProductRef: myItemId,
      title: '我卖的商品',
      status: 'published',
    });
    await runtime.store.createOrder({
      adminId: admin.id,
      order: {
        orderNo: 'ORDER-MINE-1',
        accountId: account.id,
        buyerId: peerId,
        itemId: myItemId,
        itemTitle: '我卖的商品',
        amountMinor: 1000,
        paymentStatus: 'paid',
        orderStatus: 'open',
        deliveryStatus: 'pending',
        afterSalesStatus: 'none',
        deliveryType: 'manual',
      },
    });

    const fakeMtop = {
      fetchChatUserInfo: async () => ({ success: false, accountInvalid: false }),
      fetchItemDetailForRoleLookup: async (_a: string, _b: string, itemRef: string) => {
        if (itemRef === myItemId) return { sellerId: '1000010001' };
        if (itemRef === peerItemId) return { sellerId: peerId };
        return { notFound: true };
      },
    } as unknown as XianyuMtopClient;

    const resolver = new ConversationTradeRoleResolver(runtime.store, {
      lookupItemSeller: (a, b, itemRef) => fakeMtop.fetchItemDetailForRoleLookup(a, b, itemRef),
    });
    const imService = new XianyuImService(runtime.store, fakeMtop, runtime.messages, runtime.autoReply, undefined, undefined, undefined, undefined, undefined, undefined, resolver);

    // 1. Peer asks about MY item -> resolved as seller -> auto-reply succeeds
    const nowMs = Date.now();
    const first = await imService.handleExternalEvent(admin.id, {
      accountId: account.id,
      externalConversationRef: 'shared-peer-conv',
      externalMessageRef: 'msg-sell-1.PNM',
      senderRef: peerId,
      senderName: '双向交易用户',
      itemRef: myItemId,
      itemTitle: '我卖的商品',
      direction: 'inbound',
      bodyType: 'text',
      bodyText: '有货吗',
      occurredAt: new Date(nowMs + 1_000).toISOString(),
    });
    assert.equal(first.autoReply?.run.status, 'persisted');
    assert.equal(first.autoReply?.run.decision, 'replied');
    const convAfterFirst = await runtime.store.findConversationByExternalRef(admin.id, account.id, 'shared-peer-conv');
    assert.equal(convAfterFirst?.tradeRole, 'seller');
    assert.equal(convAfterFirst?.tradeRoleItemRef, myItemId);

    // 2. Same peer now messages about THEIR item -> role flips to buyer -> NO auto-reply!
    const second = await imService.handleExternalEvent(admin.id, {
      accountId: account.id,
      externalConversationRef: 'shared-peer-conv',
      externalMessageRef: 'msg-buy-2.PNM',
      senderRef: peerId,
      senderName: '双向交易用户',
      itemRef: peerItemId,
      itemTitle: '对方卖的商品',
      direction: 'inbound',
      bodyType: 'text',
      bodyText: '亲，这个今天就能发顺丰',
      occurredAt: new Date(nowMs - 5_000).toISOString(),
    });
    assert.equal(second.created, true);
    assert.equal(second.autoReply, undefined);
    const convAfterSecond = await runtime.store.findConversationByExternalRef(admin.id, account.id, 'shared-peer-conv');
    assert.equal(convAfterSecond?.tradeRole, 'buyer');
    assert.equal(convAfterSecond?.tradeRoleItemRef, peerItemId);
    assert.equal(convAfterSecond?.itemSellerRef, peerId);

    // 3. Even direct AutoReplyService.processInbound on the second message MUST skip with CONVERSATION_BUYER_ROLE_IGNORED
    const secondMsg = await runtime.store.findMessageByExternalRef(admin.id, convAfterSecond!.id, 'msg-buy-2.PNM');
    const directRun = await runtime.autoReply.processInbound({
      adminId: admin.id,
      conversationId: convAfterSecond!.id,
      inboundMessageId: secondMsg!.id,
      requestId: 'direct-buy-check',
      traceId: 'direct-buy-check',
    });
    assert.equal(directRun.run.status, 'skipped');
    assert.equal(directRun.run.failureCode, CONVERSATION_BUYER_ROLE_IGNORED);
    assert.equal(directRun.outboundMessage, undefined);
  } finally {
    await runtime.close();
  }
});

test('AutoReplyService, OutboxSender, and beforeSend fence all fail closed on buyer/unknown roles and mid-flight disable', async () => {
  const runtime = createTestRuntime();
  try {
    const admin = await runtime.store.createAdmin({ email: 'gates@example.com', passwordHash: 'hash', displayName: 'Gates' });
    const account = await runtime.store.createAccount({ adminId: admin.id, platform: 'xianyu', sellerRef: '1000010001' });

    const buyerConv = await runtime.store.upsertExternalConversation({
      adminId: admin.id,
      accountId: account.id,
      externalConversationRef: 'conv-buyer-1',
      buyerRef: '2000020002',
      buyerDisplayName: '我是卖家对方',
      itemRef: '9000000000001',
      tradeRole: 'buyer',
      tradeRoleSource: 'item_detail',
      tradeRoleItemRef: '9000000000001',
      itemSellerRef: '2000020002',
    });
    const unknownConv = await runtime.store.upsertExternalConversation({
      adminId: admin.id,
      accountId: account.id,
      externalConversationRef: 'conv-unknown-1',
      buyerRef: '3000030003',
      buyerDisplayName: '已删商品对方',
      itemRef: '9000000000002',
    });
    assert.equal(unknownConv.tradeRole, 'unknown');

    const buyerInbound = (await runtime.messages.createMessage({
      adminId: admin.id,
      conversationId: buyerConv.id,
      direction: 'inbound',
      senderRole: 'buyer',
      bodyType: 'text',
      bodyText: '已经给你发出啦',
      source: 'system',
      requestId: 'req-b1',
      traceId: 'trc-b1',
    })).message;
    const unknownInbound = (await runtime.messages.createMessage({
      adminId: admin.id,
      conversationId: unknownConv.id,
      direction: 'inbound',
      senderRole: 'buyer',
      bodyType: 'text',
      bodyText: '你好',
      source: 'system',
      requestId: 'req-u1',
      traceId: 'trc-u1',
    })).message;

    // AutoReplyService rejects both
    const buyerRes = await runtime.autoReply.processInbound({ adminId: admin.id, conversationId: buyerConv.id, inboundMessageId: buyerInbound.messageId });
    assert.equal(buyerRes.run.status, 'skipped');
    assert.equal(buyerRes.run.failureCode, CONVERSATION_BUYER_ROLE_IGNORED);

    const unknownRes = await runtime.autoReply.processInbound({ adminId: admin.id, conversationId: unknownConv.id, inboundMessageId: unknownInbound.messageId });
    assert.equal(unknownRes.run.status, 'skipped');
    assert.equal(unknownRes.run.failureCode, CONVERSATION_ROLE_UNVERIFIED);

    // OutboxSender rejects and dead-letters buyer, unknown, and disabled without calling sendExternal
    let externalCalls = 0;
    let autoReplyEnabled = true;
    const outboxSender = new ReliableExternalAutoReplySender(runtime.store, runtime.messages, async () => {
      externalCalls += 1;
      return { externalMessageRef: 'should-never-send.PNM' };
    }, {
      assertAutoReplyEnabled: async () => {
        if (!autoReplyEnabled) throw new Error('AUTO_REPLY_DISABLED');
      },
    });

    await assert.rejects(() => outboxSender.send({
      adminId: admin.id,
      accountId: account.id,
      requestId: 'outbox-buyer-1',
      conversation: buyerConv,
      recipientRef: buyerConv.buyerRef,
      text: '不该发出',
      mode: 'live',
      traceId: 'trace-buyer-1',
    }), /CONVERSATION_BUYER_ROLE_IGNORED/);
    assert.equal((await runtime.store.getAutoReplyOutbox('auto_reply_send', 'outbox-buyer-1'))?.status, 'dead_lettered');

    await assert.rejects(() => outboxSender.send({
      adminId: admin.id,
      accountId: account.id,
      requestId: 'outbox-unknown-1',
      conversation: unknownConv,
      recipientRef: unknownConv.buyerRef,
      text: '不该发出',
      mode: 'live',
      traceId: 'trace-unknown-1',
    }), /CONVERSATION_ROLE_UNVERIFIED/);
    assert.equal((await runtime.store.getAutoReplyOutbox('auto_reply_send', 'outbox-unknown-1'))?.status, 'retryable');

    // Seller conversation blocked if auto-reply was disabled before outbox executes
    const sellerConv = await runtime.store.upsertExternalConversation({
      adminId: admin.id,
      accountId: account.id,
      externalConversationRef: 'conv-seller-1',
      buyerRef: '9999991',
      itemRef: '1000000000099',
      tradeRole: 'seller',
      tradeRoleSource: 'item_detail',
      tradeRoleItemRef: '1000000000099',
      itemSellerRef: '1000010001',
    });
    autoReplyEnabled = false;
    await assert.rejects(() => outboxSender.send({
      adminId: admin.id,
      accountId: account.id,
      requestId: 'outbox-disabled-1',
      conversation: sellerConv,
      recipientRef: sellerConv.buyerRef,
      text: '关闭后不该发出',
      mode: 'live',
      traceId: 'trace-disabled-1',
    }), /AUTO_REPLY_DISABLED/);
    assert.equal((await runtime.store.getAutoReplyOutbox('auto_reply_send', 'outbox-disabled-1'))?.status, 'dead_lettered');
    assert.equal(externalCalls, 0);

    // Gate check rejects stale tradeRoleItemRef
    const staleGate = evaluateSellerAutoReplyRoleGate({
      tradeRole: 'seller',
      tradeRoleSource: 'item_detail',
      tradeRoleItemRef: '1000000000099',
      itemRef: '1000000000888',
    });
    assert.equal(staleGate.allowed, false);
    assert.equal(staleGate.code, CONVERSATION_ROLE_UNVERIFIED);

    // Gate check requires item binding whenever an effective itemRef is present (matches isStoredTradeRoleFresh)
    const itemlessSoldOrder = {
      tradeRole: 'seller' as const,
      tradeRoleSource: 'sold_order' as const,
      tradeRoleItemRef: undefined,
      itemRef: undefined,
    };
    assert.equal(evaluateSellerAutoReplyRoleGate(itemlessSoldOrder).allowed, true);
    const soldOrderWithNewItem = evaluateSellerAutoReplyRoleGate(itemlessSoldOrder, '1000000000555');
    assert.equal(soldOrderWithNewItem.allowed, false);
    assert.equal(soldOrderWithNewItem.code, CONVERSATION_ROLE_UNVERIFIED);

    const sellerMissingBoundItem = evaluateSellerAutoReplyRoleGate({
      tradeRole: 'seller',
      tradeRoleSource: 'item_detail',
      tradeRoleItemRef: undefined,
      itemRef: '1000000000555',
    });
    assert.equal(sellerMissingBoundItem.allowed, false);
    assert.equal(sellerMissingBoundItem.code, CONVERSATION_ROLE_UNVERIFIED);

    const staleBuyerRole = evaluateSellerAutoReplyRoleGate({
      tradeRole: 'buyer',
      tradeRoleSource: 'item_detail',
      tradeRoleItemRef: '1000000000099',
      itemRef: '1000000000888',
    });
    assert.equal(staleBuyerRole.allowed, false);
    assert.equal(staleBuyerRole.code, CONVERSATION_ROLE_UNVERIFIED);
  } finally {
    await runtime.close();
  }
});

test('outbox recovery preserves pending jobs awaiting role backfill and resolves unknown roles on demand', async () => {
  const runtime = createTestRuntime();
  try {
    const admin = await runtime.store.createAdmin({ email: 'outbox-backfill@example.com', passwordHash: 'hash', displayName: 'Backfill' });
    const account = await runtime.store.createAccount({ adminId: admin.id, platform: 'xianyu', sellerRef: '1000010001' });

    // 1. Pre-upgrade pending outbox job on an unknown conversation stays pending until backfilled to seller
    const preUpgradeConv = await runtime.store.upsertExternalConversation({
      adminId: admin.id,
      accountId: account.id,
      externalConversationRef: 'conv-pre-upgrade-seller',
      buyerRef: '4000040004',
      itemRef: '1000000000777',
    });
    assert.equal(preUpgradeConv.tradeRole, 'unknown');
    const inbound = (await runtime.messages.createMessage({
      adminId: admin.id,
      conversationId: preUpgradeConv.id,
      direction: 'inbound',
      senderRole: 'buyer',
      bodyType: 'text',
      bodyText: '什么时候发货',
      source: 'system',
      requestId: 'req-pre-1',
      traceId: 'trc-pre-1',
    })).message;
    const preRun = await runtime.store.createAutoReplyRun({
      adminId: admin.id,
      accountId: account.id,
      conversationId: preUpgradeConv.id,
      inboundMessageId: inbound.messageId,
      intent: 'logistics',
      decision: 'replied',
      status: 'generated',
      inputDigest: 'digest-pre-1',
    });
    await runtime.store.enqueueAutoReplyOutbox({
      scope: AUTO_REPLY_SEND_OUTBOX_SCOPE,
      aggregateType: 'auto_reply_run',
      aggregateId: preRun.id,
      operation: 'send_text',
      idempotencyKey: 'pre-upgrade-send-1',
      traceId: 'trc-pre-1',
      payload: {
        adminId: admin.id,
        accountId: account.id,
        conversationId: preUpgradeConv.id,
        recipientRef: preUpgradeConv.buyerRef,
        text: '今天下午发货',
        requestId: 'pre-upgrade-send-1',
        traceId: 'trc-pre-1',
        runId: preRun.id,
        inboundMessageId: inbound.messageId,
        conversation: {
          id: preUpgradeConv.id,
          accountId: preUpgradeConv.accountId,
          buyerRef: preUpgradeConv.buyerRef,
          externalConversationRef: preUpgradeConv.externalConversationRef,
        },
      },
    });

    const sentPayloads: string[] = [];
    const deferredSender = new ReliableExternalAutoReplySender(runtime.store, runtime.messages, async (input) => {
      sentPayloads.push(input.requestId);
      return { externalMessageRef: `ext:${input.requestId}` };
    });

    // Before backfill: recoverRun must NOT send and must NOT dead-letter
    const beforeBackfill = await deferredSender.recoverRun({ adminId: admin.id, runId: preRun.id });
    assert.deepEqual(beforeBackfill.outboundMessageIds, []);
    assert.deepEqual(sentPayloads, []);
    assert.equal((await runtime.store.getAutoReplyOutbox(AUTO_REPLY_SEND_OUTBOX_SCOPE, 'pre-upgrade-send-1'))?.status, 'pending');

    // Replay on AutoReplyService while still unknown must also preserve pending outbox job
    const replayWhileUnknown = await runtime.autoReply.processInbound({
      adminId: admin.id,
      conversationId: preUpgradeConv.id,
      inboundMessageId: inbound.messageId,
      requestId: 'pre-upgrade-send-1',
      traceId: 'trc-pre-1',
    });
    assert.equal(replayWhileUnknown.outboundMessage, undefined);
    assert.equal((await runtime.store.getAutoReplyOutbox(AUTO_REPLY_SEND_OUTBOX_SCOPE, 'pre-upgrade-send-1'))?.status, 'pending');

    // After backfill marks conversation as seller: recoverRun sends and persists the pending reply
    await runtime.store.updateConversationTradeRole({
      adminId: admin.id,
      conversationId: preUpgradeConv.id,
      tradeRole: 'seller',
      tradeRoleSource: 'item_detail',
      tradeRoleItemRef: '1000000000777',
      itemSellerRef: '1000010001',
      tradeRoleVerifiedAt: new Date().toISOString(),
    });
    const afterBackfill = await deferredSender.recoverRun({ adminId: admin.id, runId: preRun.id });
    assert.equal(afterBackfill.outboundMessageIds.length, 1);
    assert.deepEqual(sentPayloads, ['pre-upgrade-send-1']);
    assert.equal((await runtime.store.getAutoReplyOutbox(AUTO_REPLY_SEND_OUTBOX_SCOPE, 'pre-upgrade-send-1'))?.status, 'succeeded');

    // 2. Outbox sender wired with tradeRoleResolver resolves unknown conversations on demand
    const onDemandResolver = new ConversationTradeRoleResolver(runtime.store, {
      lookupItemSeller: async (_a, _b, itemRef) => {
        if (itemRef === '1000000000881') return { sellerId: '1000010001' };
        if (itemRef === '1000000000882') return { sellerId: '5000050005' };
        return {};
      },
    });
    const resolvingSender = new ReliableExternalAutoReplySender(runtime.store, runtime.messages, async (input) => {
      sentPayloads.push(input.requestId);
      return { externalMessageRef: `ext:${input.requestId}` };
    }, {
      resolveConversationTradeRole: (reqAdminId, conversation) => resolveAndPersistConversationTradeRole(runtime.store, onDemandResolver, reqAdminId, conversation),
    });

    const sellerUnknownConv = await runtime.store.upsertExternalConversation({
      adminId: admin.id,
      accountId: account.id,
      externalConversationRef: 'conv-ondemand-seller',
      buyerRef: '4000040005',
      itemRef: '1000000000881',
    });
    const sellerInbound = (await runtime.messages.createMessage({
      adminId: admin.id,
      conversationId: sellerUnknownConv.id,
      direction: 'inbound',
      senderRole: 'buyer',
      bodyType: 'text',
      bodyText: '还在吗',
      source: 'system',
      requestId: 'req-od-s1',
      traceId: 'trc-od-s1',
    })).message;
    const sellerRun = await runtime.store.createAutoReplyRun({
      adminId: admin.id,
      accountId: account.id,
      conversationId: sellerUnknownConv.id,
      inboundMessageId: sellerInbound.messageId,
      intent: 'availability',
      decision: 'replied',
      status: 'generated',
      inputDigest: 'digest-od-s1',
    });
    await runtime.store.enqueueAutoReplyOutbox({
      scope: AUTO_REPLY_SEND_OUTBOX_SCOPE,
      aggregateType: 'auto_reply_run',
      aggregateId: sellerRun.id,
      operation: 'send_text',
      idempotencyKey: 'ondemand-seller-send',
      traceId: 'trc-od-s1',
      payload: {
        adminId: admin.id,
        accountId: account.id,
        conversationId: sellerUnknownConv.id,
        recipientRef: sellerUnknownConv.buyerRef,
        text: '在的，可以直接拍',
        requestId: 'ondemand-seller-send',
        traceId: 'trc-od-s1',
        runId: sellerRun.id,
        inboundMessageId: sellerInbound.messageId,
        conversation: {
          id: sellerUnknownConv.id,
          accountId: sellerUnknownConv.accountId,
          buyerRef: sellerUnknownConv.buyerRef,
          externalConversationRef: sellerUnknownConv.externalConversationRef,
        },
      },
    });
    const resolvedSellerRecovery = await resolvingSender.recoverRun({ adminId: admin.id, runId: sellerRun.id });
    assert.equal(resolvedSellerRecovery.outboundMessageIds.length, 1);
    assert.equal((await runtime.store.getConversation(admin.id, sellerUnknownConv.id))?.tradeRole, 'seller');
    assert.equal((await runtime.store.getAutoReplyOutbox(AUTO_REPLY_SEND_OUTBOX_SCOPE, 'ondemand-seller-send'))?.status, 'succeeded');

    const buyerUnknownConv = await runtime.store.upsertExternalConversation({
      adminId: admin.id,
      accountId: account.id,
      externalConversationRef: 'conv-ondemand-buyer',
      buyerRef: '5000050005',
      itemRef: '1000000000882',
    });
    const buyerInbound = (await runtime.messages.createMessage({
      adminId: admin.id,
      conversationId: buyerUnknownConv.id,
      direction: 'inbound',
      senderRole: 'buyer',
      bodyType: 'text',
      bodyText: '已发货请查收',
      source: 'system',
      requestId: 'req-od-b1',
      traceId: 'trc-od-b1',
    })).message;
    const buyerRun = await runtime.store.createAutoReplyRun({
      adminId: admin.id,
      accountId: account.id,
      conversationId: buyerUnknownConv.id,
      inboundMessageId: buyerInbound.messageId,
      intent: 'logistics',
      decision: 'replied',
      status: 'generated',
      inputDigest: 'digest-od-b1',
    });
    await runtime.store.enqueueAutoReplyOutbox({
      scope: AUTO_REPLY_SEND_OUTBOX_SCOPE,
      aggregateType: 'auto_reply_run',
      aggregateId: buyerRun.id,
      operation: 'send_text',
      idempotencyKey: 'ondemand-buyer-send',
      traceId: 'trc-od-b1',
      payload: {
        adminId: admin.id,
        accountId: account.id,
        conversationId: buyerUnknownConv.id,
        recipientRef: buyerUnknownConv.buyerRef,
        text: '不该发出给卖家',
        requestId: 'ondemand-buyer-send',
        traceId: 'trc-od-b1',
        runId: buyerRun.id,
        inboundMessageId: buyerInbound.messageId,
        conversation: {
          id: buyerUnknownConv.id,
          accountId: buyerUnknownConv.accountId,
          buyerRef: buyerUnknownConv.buyerRef,
          externalConversationRef: buyerUnknownConv.externalConversationRef,
        },
      },
    });
    const resolvedBuyerRecovery = await resolvingSender.recoverRun({ adminId: admin.id, runId: buyerRun.id });
    assert.deepEqual(resolvedBuyerRecovery.outboundMessageIds, []);
    assert.equal((await runtime.store.getConversation(admin.id, buyerUnknownConv.id))?.tradeRole, 'buyer');
    assert.equal((await runtime.store.getAutoReplyOutbox(AUTO_REPLY_SEND_OUTBOX_SCOPE, 'ondemand-buyer-send'))?.status, 'dead_lettered');
    assert.deepEqual(sentPayloads, ['pre-upgrade-send-1', 'ondemand-seller-send']);
  } finally {
    await runtime.close();
  }
});

test('multi-account isolation: product owned by account A does not authorize seller role on account B', async () => {
  const runtime = createTestRuntime();
  try {
    const adminA = await runtime.store.createAdmin({ email: 'admin-a@example.com', passwordHash: 'hash', displayName: 'A' });
    const accountA = await runtime.store.createAccount({ adminId: adminA.id, platform: 'xianyu', sellerRef: '111111' });
    const adminB = await runtime.store.createAdmin({ email: 'admin-b@example.com', passwordHash: 'hash', displayName: 'B' });
    const accountB = await runtime.store.createAccount({ adminId: adminB.id, platform: 'xianyu', sellerRef: '222222' });

    await runtime.store.createProduct({
      adminId: adminA.id,
      accountId: accountA.id,
      externalProductRef: '7777777777',
      title: 'A的商品',
      status: 'published',
    });

    const resolver = new ConversationTradeRoleResolver(runtime.store);
    const resolvedForA = await resolver.resolve({
      adminId: adminA.id,
      accountId: accountA.id,
      peerRef: '222222',
      itemRef: '7777777777',
    });
    const resolvedForB = await resolver.resolve({
      adminId: adminB.id,
      accountId: accountB.id,
      peerRef: '111111',
      itemRef: '7777777777',
    });
    assert.equal(resolvedForA.tradeRole, 'seller');
    assert.equal(resolvedForB.tradeRole, 'unknown');
  } finally {
    await runtime.close();
  }
});

test('outbound item switch synchronizes itemRef and keeps subsequent itemless peer replies blocked', async () => {
  const runtime = createTestRuntime();
  try {
    const admin = await runtime.store.createAdmin({ email: 'outbound-switch@example.com', passwordHash: 'hash', displayName: 'Outbound' });
    const account = await runtime.store.createAccount({ adminId: admin.id, platform: 'xianyu', sellerRef: '1000010001' });
    const peerId = '555666777';
    const myItemId = '1000000000011';
    const peerItemId = '1000000000022';

    await runtime.store.createProduct({
      adminId: admin.id,
      accountId: account.id,
      externalProductRef: myItemId,
      title: '我卖的商品',
      status: 'published',
    });

    const fakeMtop = {
      fetchChatUserInfo: async () => ({ success: false, accountInvalid: false }),
      fetchItemDetailForRoleLookup: async (_a: string, _b: string, itemRef: string) => {
        if (itemRef === myItemId) return { sellerId: '1000010001' };
        if (itemRef === peerItemId) return { sellerId: peerId };
        return { notFound: true };
      },
    } as unknown as XianyuMtopClient;

    const resolver = new ConversationTradeRoleResolver(runtime.store, {
      lookupItemSeller: (a, b, itemRef) => fakeMtop.fetchItemDetailForRoleLookup(a, b, itemRef),
    });
    const imService = new XianyuImService(runtime.store, fakeMtop, runtime.messages, runtime.autoReply, undefined, undefined, undefined, undefined, undefined, undefined, resolver);

    // 1. Peer inquires about my item -> seller conversation
    const nowMs = Date.now();
    const first = await imService.handleExternalEvent(admin.id, {
      accountId: account.id,
      externalConversationRef: 'outbound-switch-conv',
      externalMessageRef: 'msg-sell-1.PNM',
      senderRef: peerId,
      senderName: '对方昵称',
      itemRef: myItemId,
      itemTitle: '我卖的商品',
      direction: 'inbound',
      bodyType: 'text',
      bodyText: '这个还有吗',
      occurredAt: new Date(nowMs + 1_000).toISOString(),
    });
    assert.equal(first.autoReply?.run.decision, 'replied');

    // 2. Current account sends outbound inquiry on peer's item in the same thread
    await imService.handleExternalEvent(admin.id, {
      accountId: account.id,
      externalConversationRef: 'outbound-switch-conv',
      externalMessageRef: 'msg-self-buy-2.PNM',
      senderRef: '1000010001',
      senderName: '我自己',
      itemRef: peerItemId,
      itemTitle: '对方卖的商品',
      direction: 'outbound',
      bodyType: 'text',
      bodyText: '老板这个包邮吗',
      occurredAt: new Date(nowMs - 30_000).toISOString(),
    });
    const convAfterOutbound = await runtime.store.findConversationByExternalRef(admin.id, account.id, 'outbound-switch-conv');
    assert.equal(convAfterOutbound?.buyerRef, peerId);
    assert.equal(convAfterOutbound?.buyerDisplayName, '对方昵称');
    assert.equal(convAfterOutbound?.itemRef, peerItemId);
    assert.equal(convAfterOutbound?.itemTitle, '对方卖的商品');
    assert.equal(convAfterOutbound?.tradeRole, 'buyer');
    assert.equal(convAfterOutbound?.tradeRoleItemRef, peerItemId);

    // 3. Peer replies without itemRef -> MUST remain buyer and NOT trigger seller auto-reply
    const replyWithoutItem = await imService.handleExternalEvent(admin.id, {
      accountId: account.id,
      externalConversationRef: 'outbound-switch-conv',
      externalMessageRef: 'msg-peer-reply-3.PNM',
      senderRef: peerId,
      senderName: '对方昵称',
      direction: 'inbound',
      bodyType: 'text',
      bodyText: '包邮的，直接拍就行',
      occurredAt: new Date(nowMs - 10_000).toISOString(),
    });
    assert.equal(replyWithoutItem.created, true);
    assert.equal(replyWithoutItem.autoReply, undefined);
    const convAfterReply = await runtime.store.findConversationByExternalRef(admin.id, account.id, 'outbound-switch-conv');
    assert.equal(convAfterReply?.tradeRole, 'buyer');
    assert.equal(convAfterReply?.itemRef, peerItemId);
  } finally {
    await runtime.close();
  }
});

test('recoverRecentMessages does not revert buyer role from older history and syncs itemRef on newer switch', async () => {
  const runtime = createTestRuntime();
  try {
    const admin = await runtime.store.createAdmin({ email: 'recovery-role@example.com', passwordHash: 'hash', displayName: 'Recovery' });
    const account = await runtime.store.createAccount({ adminId: admin.id, platform: 'xianyu', sellerRef: '1000010001' });
    await runtime.store.upsertCredential({ adminId: admin.id, accountId: account.id, platform: 'xianyu', cookieHeader: 'unb=1000010001', accessToken: 'tok', deviceId: 'dev-1' });
    const peerId = '555666777';
    const myItemId = '1000000000011';
    const peerItemId = '1000000000022';

    const nowMs = Date.now();
    const conv = await runtime.store.upsertExternalConversation({
      adminId: admin.id,
      accountId: account.id,
      externalConversationRef: 'recovery-conv',
      buyerRef: peerId,
      itemRef: peerItemId,
      tradeRole: 'buyer',
      tradeRoleSource: 'item_detail',
      tradeRoleItemRef: peerItemId,
      itemSellerRef: peerId,
      lastMessageAt: new Date(nowMs - 60_000).toISOString(),
    });
    await runtime.messages.importExternalMessage({
      adminId: admin.id,
      conversationId: conv.id,
      direction: 'inbound',
      senderRole: 'buyer',
      bodyType: 'text',
      bodyText: '最新买方消息',
      externalMessageRef: 'msg-latest.PNM',
      source: 'system',
      createdAt: new Date(nowMs - 60_000).toISOString(),
      traceId: 'trace-latest',
    });

    const fakeMtop = {
      fetchChatUserInfo: async () => ({ success: false, accountInvalid: false }),
      fetchItemDetailForRoleLookup: async (_a: string, _b: string, itemRef: string) => {
        if (itemRef === myItemId) return { sellerId: '1000010001' };
        if (itemRef === peerItemId) return { sellerId: peerId };
        return { notFound: true };
      },
    } as unknown as XianyuMtopClient;

    let historyModels: unknown[] = [
      {
        message: {
          messageId: 'msg-latest.PNM',
          senderUserId: peerId,
          createAt: nowMs - 60_000,
          content: { custom: { data: Buffer.from(JSON.stringify({ text: { text: '最新买方消息' } })).toString('base64') } },
        },
      },
      {
        message: {
          messageId: 'msg-old-seller.PNM',
          senderUserId: peerId,
          createAt: nowMs - 120_000,
          extension: { itemId: myItemId },
          content: { custom: { data: Buffer.from(JSON.stringify({ text: { text: '历史卖方消息' } })).toString('base64') } },
        },
      },
    ];

    const fakeClient = {
      selfUserIds: ['1000010001'],
      connect: async () => undefined,
      close: async () => undefined,
      listMessages: async () => ({ hasMore: false, userMessageModels: historyModels }),
    };

    const resolver = new ConversationTradeRoleResolver(runtime.store, {
      lookupItemSeller: (a, b, itemRef) => fakeMtop.fetchItemDetailForRoleLookup(a, b, itemRef),
    });
    const imService = new XianyuImService(
      runtime.store,
      fakeMtop,
      runtime.messages,
      runtime.autoReply,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      () => fakeClient as never,
      resolver,
    );

    const firstRecovery = await imService.recoverRecentMessages(admin.id, account.id);
    assert.equal(firstRecovery.queued, 0);
    const afterOldHistory = await runtime.store.getConversation(admin.id, conv.id);
    assert.equal(afterOldHistory?.tradeRole, 'buyer');
    assert.equal(afterOldHistory?.itemRef, peerItemId);
    assert.equal(afterOldHistory?.tradeRoleItemRef, peerItemId);

    // Newer recovered message switches back to myItemId via reminderUrl -> updates both itemRef and tradeRole
    historyModels = [
      {
        message: {
          messageId: 'msg-new-seller.PNM',
          senderUserId: peerId,
          createAt: nowMs - 10_000,
          extension: { reminderUrl: `fleamarket://item?itemId=${myItemId}&sellerId=1000010001` },
          content: { custom: { data: Buffer.from(JSON.stringify({ text: { text: '你好我再问下你这个商品' } })).toString('base64') } },
        },
      },
    ];
    const secondRecovery = await imService.recoverRecentMessages(admin.id, account.id);
    assert.equal(secondRecovery.queued, 1);
    const afterNewSwitch = await runtime.store.getConversation(admin.id, conv.id);
    assert.equal(afterNewSwitch?.tradeRole, 'seller');
    assert.equal(afterNewSwitch?.itemRef, myItemId);
    assert.equal(afterNewSwitch?.tradeRoleItemRef, myItemId);
  } finally {
    await runtime.close();
  }
});

test('conflict verdict is preserved when remote lookup is skipped and explicit seller conflicts are detected', async () => {
  const runtime = createTestRuntime();
  try {
    const admin = await runtime.store.createAdmin({ email: 'conflict-keep@example.com', passwordHash: 'hash', displayName: 'Conflict' });
    const account = await runtime.store.createAccount({ adminId: admin.id, platform: 'xianyu', sellerRef: '1000010001' });
    await runtime.store.createProduct({
      adminId: admin.id,
      accountId: account.id,
      externalProductRef: '1099000000009',
      title: '冲突商品',
      status: 'published',
    });

    let remoteLookups = 0;
    const resolver = new ConversationTradeRoleResolver(runtime.store, {
      lookupItemSeller: async () => {
        remoteLookups += 1;
        return { sellerId: '88888888' };
      },
    });
    const conv = await runtime.store.upsertExternalConversation({
      adminId: admin.id,
      accountId: account.id,
      externalConversationRef: 'conv-conflict-keep',
      buyerRef: '88888888',
      itemRef: '1099000000009',
      tradeRole: 'unknown',
      tradeRoleSource: 'conflict',
      tradeRoleItemRef: '1099000000009',
      itemSellerRef: '88888888',
    });

    // When allowRemoteLookup is false (e.g. listConversations budget exhausted),
    // local own_product must NOT silently overturn a persisted conflict into seller.
    const skippedResult = await resolver.resolve({
      adminId: admin.id,
      accountId: account.id,
      conversation: conv,
      peerRef: conv.buyerRef,
      itemRef: conv.itemRef,
      allowRemoteLookup: false,
    });
    assert.equal(remoteLookups, 0);
    assert.equal(skippedResult.tradeRole, 'unknown');
    assert.equal(skippedResult.tradeRoleSource, 'conflict');

    // Fresh seller role must still re-evaluate if an incoming IM payload carries a contradicting explicitItemSellerRef
    const sellerConv = await runtime.store.upsertExternalConversation({
      adminId: admin.id,
      accountId: account.id,
      externalConversationRef: 'conv-explicit-conflict',
      buyerRef: '77777777',
      itemRef: '1099000000009',
      tradeRole: 'seller',
      tradeRoleSource: 'own_product',
      tradeRoleItemRef: '1099000000009',
      itemSellerRef: '1000010001',
    });
    const contradicted = await resolver.resolve({
      adminId: admin.id,
      accountId: account.id,
      conversation: sellerConv,
      peerRef: sellerConv.buyerRef,
      itemRef: sellerConv.itemRef,
      explicitItemSellerRef: '77777777',
      allowRemoteLookup: false,
    });
    assert.equal(contradicted.tradeRole, 'unknown');
    assert.equal(contradicted.tradeRoleSource, 'conflict');
  } finally {
    await runtime.close();
  }
});

test('buyer conversations are excluded from seller AI context & KB, and role updates preserve updatedAt', async () => {
  const runtime = createTestRuntime();
  try {
    const admin = await runtime.store.createAdmin({ email: 'isolation@example.com', passwordHash: 'hash', displayName: 'Isolation' });
    const account = await runtime.store.createAccount({ adminId: admin.id, platform: 'xianyu', sellerRef: '1000010001' });
    const product = await runtime.store.createProduct({
      adminId: admin.id,
      accountId: account.id,
      externalProductRef: '1000000000333',
      title: '我的在售商品',
      status: 'published',
    });

    const sellerConv = await runtime.store.upsertExternalConversation({
      adminId: admin.id,
      accountId: account.id,
      externalConversationRef: 'conv-seller-ctx',
      buyerRef: 'peer-dual',
      itemRef: product.externalProductRef,
      tradeRole: 'seller',
      tradeRoleSource: 'own_product',
      tradeRoleItemRef: product.externalProductRef,
      lastMessageAt: '2026-12-09T01:00:00.000Z',
    });
    const buyerConv = await runtime.store.upsertExternalConversation({
      adminId: admin.id,
      accountId: account.id,
      externalConversationRef: 'conv-buyer-ctx',
      buyerRef: 'peer-dual',
      itemRef: product.externalProductRef,
      tradeRole: 'buyer',
      tradeRoleSource: 'item_detail',
      tradeRoleItemRef: product.externalProductRef,
      itemSellerRef: 'peer-dual',
      lastMessageAt: '2026-12-09T02:00:00.000Z',
    });
    await runtime.store.createMessage({ adminId: admin.id, conversationId: sellerConv.id, direction: 'inbound', senderRole: 'buyer', bodyType: 'text', bodyText: '卖家会话问题', source: 'system' });
    await runtime.store.createMessage({ adminId: admin.id, conversationId: buyerConv.id, direction: 'inbound', senderRole: 'buyer', bodyType: 'text', bodyText: '买方会话隐私消息', source: 'system' });

    const agentConvs = await runtime.store.listAutoReplyConversations(admin.id, { accountId: account.id, buyerRef: 'peer-dual', limit: 20 });
    assert.deepEqual(agentConvs.items.map((item) => item.id), [sellerConv.id]);

    const kbMessages = await runtime.store.listProductKnowledgeBaseMessages(admin.id, product.id);
    assert.deepEqual(kbMessages.map((item) => item.conversationId), [sellerConv.id]);

    // updateConversationTradeRole bumps version without mutating updatedAt
    const seeded = await runtime.store.createConversation({
      adminId: admin.id,
      accountId: account.id,
      buyerRef: 'peer-order',
      externalConversationRef: 'conv-order-preserve',
    });
    const beforeUpdatedAt = seeded.updatedAt;
    const beforeVersion = seeded.version;
    await new Promise((resolve) => setTimeout(resolve, 15));
    const updated = await runtime.store.updateConversationTradeRole({
      adminId: admin.id,
      conversationId: seeded.id,
      tradeRole: 'buyer',
      tradeRoleSource: 'item_detail',
      tradeRoleItemRef: '1000000000999',
      itemSellerRef: 'peer-order',
    });
    assert.equal(updated?.version, beforeVersion + 1);
    assert.equal(updated?.updatedAt, beforeUpdatedAt);

    // Attaching a new external itemRef without tradeRole invalidates previous local_seed role
    const itemlessSeeded = await runtime.store.createConversation({
      adminId: admin.id,
      accountId: account.id,
      buyerRef: 'peer-itemless',
      externalConversationRef: 'conv-itemless-attach',
    });
    assert.equal(itemlessSeeded.tradeRole, 'seller');
    const attached = await runtime.store.upsertExternalConversation({
      adminId: admin.id,
      accountId: account.id,
      externalConversationRef: 'conv-itemless-attach',
      buyerRef: 'peer-itemless',
      itemRef: '1000000000444',
    });
    assert.equal(attached.tradeRole, 'unknown');
    assert.equal(attached.tradeRoleSource, 'unresolved');
  } finally {
    await runtime.close();
  }
});

test('sendAutoReplyText re-checks fresh conversation tradeRole after ensureClient before wire send', async () => {
  const runtime = createTestRuntime();
  try {
    const admin = await runtime.store.createAdmin({ email: 'presend-race@example.com', passwordHash: 'hash', displayName: 'Race' });
    const account = await runtime.store.createAccount({ adminId: admin.id, platform: 'xianyu', sellerRef: '1000010001' });
    await runtime.store.upsertCredential({ adminId: admin.id, accountId: account.id, platform: 'xianyu', cookieHeader: 'unb=1000010001', accessToken: 'tok', deviceId: 'dev-race' });

    const conv = await runtime.store.upsertExternalConversation({
      adminId: admin.id,
      accountId: account.id,
      externalConversationRef: 'conv-race-send',
      buyerRef: '2000020002',
      itemRef: '1000000000111',
      tradeRole: 'seller',
      tradeRoleSource: 'item_detail',
      tradeRoleItemRef: '1000000000111',
      itemSellerRef: '1000010001',
    });

    let wireSendCalls = 0;
    const fakeClient = {
      selfUserIds: ['1000010001'],
      connect: async () => {
        // Simulate a concurrent inbound/outbound event flipping the conversation to buyer while connecting
        await runtime.store.updateConversationTradeRole({
          adminId: admin.id,
          conversationId: conv.id,
          tradeRole: 'buyer',
          tradeRoleSource: 'item_detail',
          tradeRoleItemRef: '1000000000111',
          itemSellerRef: '2000020002',
        });
      },
      close: async () => undefined,
      sendText: async (_ref: string, _peer: string, _text: string, _reqId: string, beforeSend?: () => void) => {
        beforeSend?.();
        wireSendCalls += 1;
        return { externalMessageRef: 'should-not-send.PNM' };
      },
    };

    const fakeMtop = {
      fetchChatUserInfo: async () => ({ success: false, accountInvalid: false }),
      fetchItemDetailForRoleLookup: async () => ({}),
    } as unknown as XianyuMtopClient;

    const imService = new XianyuImService(
      runtime.store,
      fakeMtop,
      runtime.messages,
      runtime.autoReply,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      () => fakeClient as never,
    );

    await assert.rejects(
      () => imService.sendAutoReplyText(admin.id, account.id, conv.id, '不该发出的消息', 'req-race-1', 'trace-race-1'),
      (error: unknown) => (error as { code?: string })?.code === CONVERSATION_BUYER_ROLE_IGNORED,
    );
    assert.equal(wireSendCalls, 0);
  } finally {
    await runtime.close();
  }
});

test('historical inbound messages are imported for visibility but never trigger auto-reply across push, recovery, service, and outbox', async () => {
  const runtime = createTestRuntime({ AUTO_REPLY_MAX_MESSAGE_AGE_SECONDS: '300' });
  try {
    const admin = await runtime.store.createAdmin({ email: 'historical-guard@example.com', passwordHash: 'hash', displayName: 'Historical' });
    const account = await runtime.store.createAccount({ adminId: admin.id, platform: 'xianyu', sellerRef: '1000010001' });
    await runtime.store.upsertCredential({ adminId: admin.id, accountId: account.id, platform: 'xianyu', cookieHeader: 'unb=1000010001', accessToken: 'tok', deviceId: 'dev-hist' });
    const myItemId = '1000000000555';
    await runtime.store.createProduct({ adminId: admin.id, accountId: account.id, externalProductRef: myItemId, title: '在售商品', status: 'published' });

    const nowMs = Date.now();
    // 1. Live push carrying a historical message (30 minutes old) is imported but NEVER triggers auto-reply
    const historicalPush = await runtime.xianyuIm.handleExternalEvent(admin.id, {
      accountId: account.id,
      externalConversationRef: 'conv-hist-push',
      externalMessageRef: 'hist-push-1.PNM',
      senderRef: '6000060006',
      senderName: '老买家',
      itemRef: myItemId,
      itemTitle: '在售商品',
      direction: 'inbound',
      bodyType: 'text',
      bodyText: '半小时前发的历史消息',
      occurredAt: new Date(nowMs - 30 * 60_000).toISOString(),
    });
    assert.equal(historicalPush.created, true);
    assert.equal(historicalPush.autoReply, undefined);
    const histConv = await runtime.store.findConversationByExternalRef(admin.id, account.id, 'conv-hist-push');
    assert.equal(histConv?.tradeRole, 'seller');
    const histMsg = await runtime.store.findMessageByExternalRef(admin.id, histConv!.id, 'hist-push-1.PNM');
    assert.ok(histMsg);

    // 2. Direct AutoReplyService.processInbound on the historical message skips with HISTORICAL_MESSAGE_IGNORED
    const directHistorical = await runtime.autoReply.processInbound({
      adminId: admin.id,
      conversationId: histConv!.id,
      inboundMessageId: histMsg!.id,
      requestId: 'direct-hist-check',
      traceId: 'direct-hist-check',
    });
    assert.equal(directHistorical.run.status, 'skipped');
    assert.equal(directHistorical.run.failureCode, HISTORICAL_MESSAGE_IGNORED);
    assert.ok(directHistorical.run.riskFlags.includes('historical_inbound_message'));
    assert.equal(directHistorical.outboundMessage, undefined);

    // 3. Recent message on the same seller conversation DOES trigger auto-reply
    const recentPush = await runtime.xianyuIm.handleExternalEvent(admin.id, {
      accountId: account.id,
      externalConversationRef: 'conv-hist-push',
      externalMessageRef: 'recent-push-2.PNM',
      senderRef: '6000060006',
      senderName: '老买家',
      itemRef: myItemId,
      itemTitle: '在售商品',
      direction: 'inbound',
      bodyType: 'text',
      bodyText: '现在还有货吗',
      occurredAt: new Date(nowMs + 1_000).toISOString(),
    });
    assert.equal(recentPush.created, true);
    assert.equal(recentPush.autoReply?.run.status, 'persisted');
    assert.equal(recentPush.autoReply?.run.decision, 'replied');

    // 4. recoverRecentMessages on a newly synced conversation with 0 local messages:
    //    - imports old (2h ago), invalid-timestamp, already-answered (answered by seller outbound), and recent unanswered messages
    //    - ONLY enqueues the recent unanswered buyer message!
    const freshConv = await runtime.store.upsertExternalConversation({
      adminId: admin.id,
      accountId: account.id,
      externalConversationRef: 'conv-hist-recovery',
      buyerRef: '7000070007',
      itemRef: myItemId,
      tradeRole: 'seller',
      tradeRoleSource: 'own_product',
      tradeRoleItemRef: myItemId,
    });
    const encodeText = (text: string) => Buffer.from(JSON.stringify({ text: { text } })).toString('base64');
    const historyModels = [
      // Newest first (as Xianyu listMessages returns)
      { message: { messageId: 'rec-recent-unanswered.PNM', senderUserId: '7000070007', createAt: nowMs - 15_000, content: { custom: { data: encodeText('最新未回复问题') } } } },
      { message: { messageId: 'rec-seller-reply.PNM', senderUserId: '1000010001', createAt: nowMs - 60_000, content: { custom: { data: encodeText('刚才在手机上回复过了') } } } },
      { message: { messageId: 'rec-recent-answered.PNM', senderUserId: '7000070007', createAt: nowMs - 90_000, content: { custom: { data: encodeText('已经被卖家手动回过的问题') } } } },
      { message: { messageId: 'rec-missing-ts.PNM', senderUserId: '7000070007', content: { custom: { data: encodeText('缺失时间戳的旧消息') } } } },
      { message: { messageId: 'rec-old-2h.PNM', senderUserId: '7000070007', createAt: nowMs - 2 * 60 * 60_000, content: { custom: { data: encodeText('两小时前的历史消息') } } } },
    ];
    const fakeClient = {
      selfUserIds: ['1000010001'],
      connect: async () => undefined,
      close: async () => undefined,
      listMessages: async (ref: string) => ({
        hasMore: false,
        userMessageModels: ref === 'conv-hist-recovery' ? historyModels : [],
      }),
    };
    const fakeMtop = {
      fetchChatUserInfo: async () => ({ success: false, accountInvalid: false }),
      fetchItemDetailForRoleLookup: async () => ({ sellerId: '1000010001' }),
    } as unknown as XianyuMtopClient;
    const recoveryService = new XianyuImService(
      runtime.store,
      fakeMtop,
      runtime.messages,
      runtime.autoReply,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      () => fakeClient as never,
      undefined,
      300_000,
    );

    const recovered = await recoveryService.recoverRecentMessages(admin.id, account.id);
    assert.equal(recovered.imported, 5);
    assert.equal(recovered.queued, 1);
    const claimed = await runtime.store.claimInboundInbox({ workerId: 'hist-worker', limit: 10, leaseMs: 5_000 });
    assert.deepEqual(claimed.map((item) => item.externalMessageRef), ['rec-recent-unanswered.PNM']);

    // 5. Stale outbox job whose inbound message is historical is dead-lettered without external send
    let outboxSends = 0;
    const outboxSender = new ReliableExternalAutoReplySender(runtime.store, runtime.messages, async () => {
      outboxSends += 1;
      return { externalMessageRef: 'should-not-send.PNM' };
    }, {
      assertMessageRecent: async (input) => {
        const list = await runtime.store.listMessages(input.adminId, input.conversation.id, { limit: 200 });
        const inbound = list.items.find((message) => message.id === input.inboundMessageId);
        if (inbound && !evaluateInboundMessageRecency({ timestamp: inbound.createdAt, maxAgeMs: 300_000, nowMs }).recent) {
          throw new Error(HISTORICAL_MESSAGE_IGNORED);
        }
      },
    });
    await assert.rejects(() => outboxSender.send({
      adminId: admin.id,
      accountId: account.id,
      requestId: 'outbox-stale-hist-1',
      conversation: histConv!,
      recipientRef: histConv!.buyerRef,
      text: '迟到半小时的回复',
      mode: 'live',
      traceId: 'trace-stale-hist-1',
      inboundMessageId: histMsg!.id,
    }), /HISTORICAL_MESSAGE_IGNORED/);
    assert.equal((await runtime.store.getAutoReplyOutbox(AUTO_REPLY_SEND_OUTBOX_SCOPE, 'outbox-stale-hist-1'))?.status, 'dead_lettered');
    assert.equal(outboxSends, 0);
  } finally {
    await runtime.close();
  }
});
