import type { AccountRecord, ConversationRecord, ConversationTradeRole, ConversationTradeRoleSource, Store } from './domain.js';

export const CONVERSATION_BUYER_ROLE_IGNORED = 'CONVERSATION_BUYER_ROLE_IGNORED';
export const CONVERSATION_ROLE_UNVERIFIED = 'CONVERSATION_ROLE_UNVERIFIED';

export interface TradeRoleResolution {
  tradeRole: ConversationTradeRole;
  tradeRoleSource: ConversationTradeRoleSource;
  tradeRoleItemRef?: string;
  itemSellerRef?: string;
  tradeRoleVerifiedAt: string;
}

export interface ConversationTradeRoleGateResult {
  allowed: boolean;
  tradeRole: ConversationTradeRole;
  code?: typeof CONVERSATION_BUYER_ROLE_IGNORED | typeof CONVERSATION_ROLE_UNVERIFIED;
  riskFlag?: 'buyer_conversation_role' | 'conversation_role_unverified';
}

export interface ItemDetailSellerLookup {
  lookupItemSeller(adminId: string, accountId: string, itemRef: string): Promise<{ sellerId?: string; notFound?: boolean }>;
}

export interface ResolveTradeRoleInput {
  adminId: string;
  accountId: string;
  account?: AccountRecord;
  conversation?: Pick<ConversationRecord, 'id' | 'buyerRef' | 'itemRef' | 'tradeRole' | 'tradeRoleSource' | 'tradeRoleItemRef' | 'itemSellerRef' | 'tradeRoleVerifiedAt'>;
  peerRef: string;
  itemRef?: string;
  explicitItemSellerRef?: string;
  extraSelfUserIds?: readonly string[];
  allowRemoteLookup?: boolean;
  forceRefresh?: boolean;
}

interface CacheEntry {
  sellerId?: string;
  notFound?: boolean;
  expiresAt: number;
}

const POSITIVE_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const NEGATIVE_CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_CACHE_ENTRIES = 5_000;

export function normalizeTradeIdentity(value: unknown): string | undefined {
  if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'bigint') return undefined;
  const trimmed = String(value).replace(/@goofish$/i, '').trim();
  if (!trimmed || trimmed === '0' || trimmed === '<nil>' || trimmed.startsWith('pending_')) return undefined;
  return trimmed;
}

export function collectSelfUserIds(account?: Pick<AccountRecord, 'sellerRef' | 'platformUserId'>, extraSelfUserIds?: readonly string[]): string[] {
  const result = new Set<string>();
  for (const candidate of [account?.sellerRef, account?.platformUserId, ...(extraSelfUserIds ?? [])]) {
    const normalized = normalizeTradeIdentity(candidate);
    if (normalized) result.add(normalized);
  }
  return [...result];
}

export function matchesTradeIdentity(value: unknown, candidates: readonly string[]): boolean {
  const normalized = normalizeTradeIdentity(value);
  if (!normalized) return false;
  return candidates.some((candidate) => normalizeTradeIdentity(candidate) === normalized);
}

/**
 * Check whether an existing persisted tradeRole on a conversation is still valid
 * for the given itemRef. If the conversation switched to a different itemRef,
 * any previous verdict is stale and must be re-verified.
 */
export function isStoredTradeRoleFresh(
  conversation: Pick<ConversationRecord, 'tradeRole' | 'tradeRoleSource' | 'tradeRoleItemRef' | 'itemRef'> | undefined,
  effectiveItemRef?: string,
): boolean {
  if (!conversation) return false;
  if (conversation.tradeRole !== 'seller' && conversation.tradeRole !== 'buyer') return false;
  // Local test/seed conversations explicitly created with tradeRole='seller'
  // (no external Xianyu sync) are trusted as-is unless itemRef explicitly changed
  // from a previously bound tradeRoleItemRef.
  if (conversation.tradeRoleSource === 'local_seed') {
    const normalizedEffective = normalizeTradeIdentity(effectiveItemRef ?? conversation.itemRef);
    const normalizedBound = normalizeTradeIdentity(conversation.tradeRoleItemRef);
    return !normalizedBound || !normalizedEffective || normalizedBound === normalizedEffective;
  }
  // A role explicitly confirmed by the operator in the chat console stays valid
  // for the same item (or item-less conversations) unless the item changes later.
  if (conversation.tradeRoleSource === 'manual') {
    const normalizedEffective = normalizeTradeIdentity(effectiveItemRef ?? conversation.itemRef);
    const normalizedBound = normalizeTradeIdentity(conversation.tradeRoleItemRef);
    return !normalizedEffective || !normalizedBound || normalizedBound === normalizedEffective;
  }
  const normalizedEffective = normalizeTradeIdentity(effectiveItemRef ?? conversation.itemRef);
  const normalizedBound = normalizeTradeIdentity(conversation.tradeRoleItemRef);
  if (normalizedEffective) {
    return Boolean(normalizedBound && normalizedBound === normalizedEffective);
  }
  // Without an itemRef, only a sold_order explicitly bound to this conversation
  // (where tradeRoleItemRef is undefined) can stay fresh.
  return !normalizedBound && conversation.tradeRoleSource === 'sold_order';
}

/**
 * Fail-closed gate for seller auto-reply: ONLY a conversation explicitly
 * verified as `tradeRole === 'seller'` (and fresh for its current itemRef)
 * may ever trigger or send a seller auto-reply.
 */
export function evaluateSellerAutoReplyRoleGate(
  conversation: Pick<ConversationRecord, 'tradeRole' | 'tradeRoleSource' | 'tradeRoleItemRef' | 'itemRef'> | undefined,
  effectiveItemRef?: string,
): ConversationTradeRoleGateResult {
  if (!conversation || !isStoredTradeRoleFresh(conversation, effectiveItemRef)) {
    return { allowed: false, tradeRole: 'unknown', code: CONVERSATION_ROLE_UNVERIFIED, riskFlag: 'conversation_role_unverified' };
  }
  if (conversation.tradeRole === 'seller') {
    return { allowed: true, tradeRole: 'seller' };
  }
  if (conversation.tradeRole === 'buyer') {
    return { allowed: false, tradeRole: 'buyer', code: CONVERSATION_BUYER_ROLE_IGNORED, riskFlag: 'buyer_conversation_role' };
  }
  return { allowed: false, tradeRole: 'unknown', code: CONVERSATION_ROLE_UNVERIFIED, riskFlag: 'conversation_role_unverified' };
}

export async function resolveAndPersistConversationTradeRole(
  store: Store,
  resolver: ConversationTradeRoleResolver,
  adminId: string,
  conversation: ConversationRecord,
  options: { itemRef?: string; explicitItemSellerRef?: string; extraSelfUserIds?: readonly string[]; allowRemoteLookup?: boolean; forceRefresh?: boolean } = {},
): Promise<ConversationRecord> {
  const effectiveItemRef = options.itemRef ?? conversation.itemRef;
  if (!options.forceRefresh && isStoredTradeRoleFresh(conversation, effectiveItemRef)) return conversation;
  const resolved = await resolver.resolve({
    adminId,
    accountId: conversation.accountId,
    conversation,
    peerRef: conversation.buyerRef,
    itemRef: effectiveItemRef,
    explicitItemSellerRef: options.explicitItemSellerRef,
    extraSelfUserIds: options.extraSelfUserIds,
    allowRemoteLookup: options.allowRemoteLookup,
    forceRefresh: options.forceRefresh,
  });
  if (
    resolved.tradeRole !== conversation.tradeRole
    || resolved.tradeRoleSource !== conversation.tradeRoleSource
    || resolved.tradeRoleItemRef !== conversation.tradeRoleItemRef
    || resolved.itemSellerRef !== conversation.itemSellerRef
  ) {
    const updated = await store.updateConversationTradeRole({
      adminId,
      conversationId: conversation.id,
      tradeRole: resolved.tradeRole,
      tradeRoleSource: resolved.tradeRoleSource,
      tradeRoleItemRef: resolved.tradeRoleItemRef,
      itemSellerRef: resolved.itemSellerRef,
      tradeRoleVerifiedAt: resolved.tradeRoleVerifiedAt,
    });
    if (updated) return updated;
  }
  return {
    ...conversation,
    tradeRole: resolved.tradeRole,
    tradeRoleSource: resolved.tradeRoleSource,
    tradeRoleItemRef: resolved.tradeRoleItemRef,
    itemSellerRef: resolved.itemSellerRef,
    tradeRoleVerifiedAt: resolved.tradeRoleVerifiedAt,
  };
}

export class ConversationTradeRoleResolver {
  private readonly itemSellerCache = new Map<string, CacheEntry>();
  private readonly inFlightLookups = new Map<string, Promise<{ sellerId?: string; notFound?: boolean }>>();

  constructor(
    private readonly store: Store,
    private readonly itemLookup?: ItemDetailSellerLookup,
    private readonly now: () => number = () => Date.now(),
  ) {}

  clearCache(accountId?: string): void {
    if (!accountId) {
      this.itemSellerCache.clear();
      return;
    }
    for (const key of this.itemSellerCache.keys()) {
      if (key.startsWith(`${accountId}:`)) this.itemSellerCache.delete(key);
    }
  }

  needsRemoteLookup(accountId: string, itemRef?: string): boolean {
    if (!this.itemLookup) return false;
    const normalized = normalizeTradeIdentity(itemRef);
    if (!normalized || !isNumericItemId(normalized)) return false;
    return !this.readCache(accountId, normalized);
  }

  async resolve(input: ResolveTradeRoleInput): Promise<TradeRoleResolution> {
    const verifiedAt = new Date(this.now()).toISOString();
    const effectiveItemRef = normalizeTradeIdentity(input.itemRef ?? input.conversation?.itemRef);
    const peerRef = normalizeTradeIdentity(input.peerRef ?? input.conversation?.buyerRef);
    const explicitSeller = normalizeTradeIdentity(input.explicitItemSellerRef);
    const storedItemSeller = normalizeTradeIdentity(input.conversation?.itemSellerRef);
    const hasExplicitSellerCheck = Boolean(
      explicitSeller
      && input.conversation
      && (!storedItemSeller || storedItemSeller !== explicitSeller),
    );

    if (!input.forceRefresh && !hasExplicitSellerCheck && isStoredTradeRoleFresh(input.conversation, effectiveItemRef)) {
      return {
        tradeRole: input.conversation!.tradeRole,
        tradeRoleSource: input.conversation!.tradeRoleSource ?? 'unresolved',
        ...(effectiveItemRef ? { tradeRoleItemRef: effectiveItemRef } : input.conversation!.tradeRoleItemRef ? { tradeRoleItemRef: input.conversation!.tradeRoleItemRef } : {}),
        ...(input.conversation!.itemSellerRef ? { itemSellerRef: input.conversation!.itemSellerRef } : {}),
        tradeRoleVerifiedAt: input.conversation!.tradeRoleVerifiedAt ?? verifiedAt,
      };
    }

    const account = input.account ?? await this.store.getAccount(input.adminId, input.accountId);
    const selfUserIds = collectSelfUserIds(account, input.extraSelfUserIds);
    if (selfUserIds.length === 0) {
      return {
        tradeRole: 'unknown',
        tradeRoleSource: 'unresolved',
        ...(effectiveItemRef ? { tradeRoleItemRef: effectiveItemRef } : {}),
        tradeRoleVerifiedAt: verifiedAt,
      };
    }

    const votes: Array<{ role: 'seller' | 'buyer'; source: ConversationTradeRoleSource; sellerRef?: string }> = [];

    // 1. Explicit unambiguous item seller/owner from IM payload
    if (explicitSeller) {
      votes.push({
        role: matchesTradeIdentity(explicitSeller, selfUserIds) ? 'seller' : 'buyer',
        source: 'im_payload',
        sellerRef: explicitSeller,
      });
    }

    // 2. Local seller product catalog (scoped strictly to this account)
    if (effectiveItemRef) {
      const product = await this.findAccountProduct(input.adminId, input.accountId, effectiveItemRef);
      if (product) {
        const detailSeller = extractProductDetailSellerId(product.attributes);
        if (detailSeller) {
          votes.push({
            role: matchesTradeIdentity(detailSeller, selfUserIds) ? 'seller' : 'buyer',
            source: 'own_product',
            sellerRef: detailSeller,
          });
        } else {
          votes.push({
            role: 'seller',
            source: 'own_product',
            sellerRef: selfUserIds[0],
          });
        }
      }
    }

    // 3. Local sold orders (orders.orders only stores seller-side sold orders for this account)
    //    NEVER infer role from peerRef alone across different items!
    if (peerRef && !matchesTradeIdentity(peerRef, selfUserIds)) {
      if (effectiveItemRef) {
        const orders = await this.store.listAutoReplyOrders(input.adminId, {
          accountId: input.accountId,
          buyerId: peerRef,
          conversationId: input.conversation?.id,
          limit: 50,
        });
        const matchedOrder = orders.items.find((order) => normalizeTradeIdentity(order.itemId) === effectiveItemRef);
        if (matchedOrder) {
          votes.push({ role: 'seller', source: 'sold_order', sellerRef: selfUserIds[0] });
        }
      } else if (input.conversation?.id) {
        // Without itemRef, require an order explicitly bound to this exact conversationId
        const convOrders = await this.store.listAutoReplyOrders(input.adminId, {
          accountId: input.accountId,
          conversationId: input.conversation.id,
          limit: 20,
        });
        if (convOrders.items.length > 0) {
          votes.push({ role: 'seller', source: 'sold_order', sellerRef: selfUserIds[0] });
        }
      }
    }

    // 4. Remote/cached Xianyu item detail (mtop.taobao.idle.pc.detail)
    //    Also verify when local evidence exists ONLY if allowRemoteLookup is true and we don't already have an authoritative sellerId,
    //    OR when no local votes exist yet.
    let remoteLookupSkipped = false;
    if (effectiveItemRef && isNumericItemId(effectiveItemRef)) {
      const cached = this.readCache(input.accountId, effectiveItemRef);
      let detailResult: { sellerId?: string; notFound?: boolean } | undefined = cached;
      if (!detailResult && input.allowRemoteLookup !== false && this.itemLookup) {
        detailResult = await this.lookupItemSellerCached(input.adminId, input.accountId, effectiveItemRef);
      } else if (!detailResult && input.allowRemoteLookup === false && this.itemLookup) {
        remoteLookupSkipped = true;
      }
      const detailSeller = normalizeTradeIdentity(detailResult?.sellerId);
      if (detailSeller) {
        votes.push({
          role: matchesTradeIdentity(detailSeller, selfUserIds) ? 'seller' : 'buyer',
          source: 'item_detail',
          sellerRef: detailSeller,
        });
      }
    }

    // Never overturn an existing conflict verdict for the same item when remote
    // verification was skipped (e.g. listConversations remote lookup budget exhausted).
    if (
      remoteLookupSkipped
      && input.conversation?.tradeRoleSource === 'conflict'
      && normalizeTradeIdentity(input.conversation.tradeRoleItemRef) === effectiveItemRef
    ) {
      return {
        tradeRole: 'unknown',
        tradeRoleSource: 'conflict',
        ...(effectiveItemRef ? { tradeRoleItemRef: effectiveItemRef } : {}),
        ...(input.conversation.itemSellerRef ? { itemSellerRef: input.conversation.itemSellerRef } : {}),
        tradeRoleVerifiedAt: input.conversation.tradeRoleVerifiedAt ?? verifiedAt,
      };
    }

    if (votes.length === 0) {
      return {
        tradeRole: 'unknown',
        tradeRoleSource: 'unresolved',
        ...(effectiveItemRef ? { tradeRoleItemRef: effectiveItemRef } : {}),
        tradeRoleVerifiedAt: verifiedAt,
      };
    }

    const hasSellerVote = votes.some((vote) => vote.role === 'seller');
    const hasBuyerVote = votes.some((vote) => vote.role === 'buyer');
    if (hasSellerVote && hasBuyerVote) {
      return {
        tradeRole: 'unknown',
        tradeRoleSource: 'conflict',
        ...(effectiveItemRef ? { tradeRoleItemRef: effectiveItemRef } : {}),
        ...(votes.find((vote) => vote.sellerRef)?.sellerRef ? { itemSellerRef: votes.find((vote) => vote.sellerRef)!.sellerRef } : {}),
        tradeRoleVerifiedAt: verifiedAt,
      };
    }

    // Pick highest-priority source among unanimous votes
    const priority: Record<ConversationTradeRoleSource, number> = {
      item_detail: 1,
      own_product: 2,
      sold_order: 3,
      im_payload: 4,
      local_seed: 5,
      manual: 5,
      conflict: 6,
      unresolved: 7,
    };
    const winning = [...votes].sort((a, b) => priority[a.source] - priority[b.source])[0]!;
    return {
      tradeRole: winning.role,
      tradeRoleSource: winning.source,
      ...(effectiveItemRef ? { tradeRoleItemRef: effectiveItemRef } : {}),
      ...(winning.sellerRef ? { itemSellerRef: winning.sellerRef } : {}),
      tradeRoleVerifiedAt: verifiedAt,
    };
  }

  private async findAccountProduct(adminId: string, accountId: string, itemRef: string) {
    if (isUuid(itemRef)) {
      const product = await this.store.getProduct(adminId, itemRef);
      return product && product.accountId === accountId ? product : undefined;
    }
    const found = await this.store.getAutoReplyProduct(adminId, { accountId, externalProductRef: itemRef });
    if (!found) return undefined;
    const full = await this.store.getProduct(adminId, found.id);
    return full && full.accountId === accountId ? full : undefined;
  }

  private readCache(accountId: string, itemRef: string): { sellerId?: string; notFound?: boolean } | undefined {
    const key = `${accountId}:${itemRef}`;
    const entry = this.itemSellerCache.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.itemSellerCache.delete(key);
      return undefined;
    }
    return { sellerId: entry.sellerId, notFound: entry.notFound };
  }

  private writeCache(accountId: string, itemRef: string, value: { sellerId?: string; notFound?: boolean }): void {
    const key = `${accountId}:${itemRef}`;
    if (this.itemSellerCache.size >= MAX_CACHE_ENTRIES) {
      const oldest = this.itemSellerCache.keys().next().value;
      if (oldest) this.itemSellerCache.delete(oldest);
    }
    const ttl = value.sellerId ? POSITIVE_CACHE_TTL_MS : NEGATIVE_CACHE_TTL_MS;
    this.itemSellerCache.set(key, { ...value, expiresAt: this.now() + ttl });
  }

  private async lookupItemSellerCached(adminId: string, accountId: string, itemRef: string): Promise<{ sellerId?: string; notFound?: boolean }> {
    const cached = this.readCache(accountId, itemRef);
    if (cached) return cached;
    const key = `${accountId}:${itemRef}`;
    const existing = this.inFlightLookups.get(key);
    if (existing) return existing;
    const task = Promise.resolve()
      .then(async () => {
        if (!this.itemLookup) return {};
        const result = await this.itemLookup.lookupItemSeller(adminId, accountId, itemRef);
        const sellerId = normalizeTradeIdentity(result.sellerId);
        if (sellerId || result.notFound) {
          this.writeCache(accountId, itemRef, { sellerId, notFound: result.notFound });
        }
        return { sellerId, notFound: result.notFound };
      })
      .catch(() => ({}))
      .finally(() => {
        if (this.inFlightLookups.get(key) === task) this.inFlightLookups.delete(key);
      });
    this.inFlightLookups.set(key, task);
    return task;
  }
}

function extractProductDetailSellerId(attributes: Record<string, unknown> | undefined): string | undefined {
  if (!attributes || typeof attributes !== 'object') return undefined;
  const xianyu = attributes.xianyu;
  if (!xianyu || typeof xianyu !== 'object' || Array.isArray(xianyu)) return undefined;
  const detail = (xianyu as Record<string, unknown>).detail;
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return undefined;
  const summary = (detail as Record<string, unknown>).summary;
  if (!summary || typeof summary !== 'object' || Array.isArray(summary)) return undefined;
  const seller = (summary as Record<string, unknown>).seller;
  if (!seller || typeof seller !== 'object' || Array.isArray(seller)) return undefined;
  return normalizeTradeIdentity((seller as Record<string, unknown>).sellerId);
}

function isNumericItemId(value: string): boolean {
  return /^\d{5,24}$/.test(value);
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}
