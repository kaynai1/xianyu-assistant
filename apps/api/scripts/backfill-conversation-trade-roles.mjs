import { PostgresStore } from '../dist/store-postgres.js';
import { XianyuMtopClient } from '../dist/xianyu-mtop.js';
import { ConversationTradeRoleResolver } from '../dist/conversation-trade-role.js';

const args = process.argv.slice(2);
const accountFilter = readArg('--account-id');
const forceAll = args.includes('--all');
const dryRun = args.includes('--dry-run');
const rawDelayMs = readArg('--delay-ms');
const parsedDelayMs = rawDelayMs === undefined ? 120 : Number(rawDelayMs);
const delayMs = Number.isFinite(parsedDelayMs) ? Math.max(0, parsedDelayMs) : 120;
const limit = Number(readArg('--limit') ?? 0) || 0;

if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is required');
  process.exit(1);
}

const store = new PostgresStore(process.env.DATABASE_URL);
const mtop = new XianyuMtopClient({
  timeoutMs: 6_000,
  loadCredential: (adminId, accountId) => store.getCredential(adminId, accountId),
  saveCookie: async () => undefined,
});

try {
  const accountsResult = await store.pool.query(`
    SELECT a.id::text AS account_id, a.seller_ref, a.platform_user_id,
           (SELECT s.admin_id::text FROM auth.account_scopes s
            WHERE s.account_id = a.id AND s.status = 'active' AND (s.expires_at IS NULL OR s.expires_at > now())
            ORDER BY s.created_at ASC LIMIT 1) AS admin_id
    FROM accounts.accounts a
    WHERE a.platform = 'xianyu'
      AND a.status <> 'disabled'
      AND a.deletion_started_at IS NULL
      AND ($1::uuid IS NULL OR a.id = $1::uuid)
    ORDER BY a.created_at ASC
  `, [accountFilter || null]);

  for (const acc of accountsResult.rows) {
    if (!acc.admin_id) {
      console.log(JSON.stringify({ accountId: acc.account_id, skipped: 'no_active_admin_scope' }));
      continue;
    }
    const adminId = String(acc.admin_id);
    const accountId = String(acc.account_id);
    const account = await store.getAccount(adminId, accountId);
    let remoteCalls = 0;
    const resolver = new ConversationTradeRoleResolver(store, {
      lookupItemSeller: async (a, b, itemRef) => {
        if (remoteCalls > 0 && delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
        remoteCalls += 1;
        return mtop.fetchItemDetailForRoleLookup(a, b, itemRef);
      },
    });

    const whereClause = forceAll
      ? 'account_id = $1'
      : "account_id = $1 AND (trade_role = 'unknown' OR (item_ref IS NOT NULL AND trade_role_item_ref IS DISTINCT FROM item_ref))";
    const limitClause = limit > 0 ? ` LIMIT ${Math.trunc(limit)}` : '';
    const convsResult = await store.pool.query(
      `SELECT * FROM messages.conversations WHERE ${whereClause} ORDER BY COALESCE(last_message_at, updated_at) DESC${limitClause}`,
      [accountId],
    );

    const summary = {
      accountId,
      dryRun,
      scanned: convsResult.rows.length,
      remoteLookups: 0,
      seller: 0,
      buyer: 0,
      unknown: 0,
      conflict: 0,
      updated: 0,
    };

    for (const row of convsResult.rows) {
      const conversation = await store.getConversation(adminId, String(row.id));
      if (!conversation) continue;
      const resolved = await resolver.resolve({
        adminId,
        accountId,
        account,
        conversation,
        peerRef: conversation.buyerRef,
        itemRef: conversation.itemRef,
        forceRefresh: true,
        allowRemoteLookup: true,
      });
      if (resolved.tradeRole === 'seller') summary.seller += 1;
      else if (resolved.tradeRole === 'buyer') summary.buyer += 1;
      else summary.unknown += 1;
      if (resolved.tradeRoleSource === 'conflict') summary.conflict += 1;

      if (!dryRun) {
        const changed = resolved.tradeRole !== conversation.tradeRole
          || resolved.tradeRoleSource !== conversation.tradeRoleSource
          || resolved.tradeRoleItemRef !== conversation.tradeRoleItemRef
          || resolved.itemSellerRef !== conversation.itemSellerRef;
        if (changed) {
          await store.updateConversationTradeRole({
            adminId,
            conversationId: conversation.id,
            tradeRole: resolved.tradeRole,
            tradeRoleSource: resolved.tradeRoleSource,
            tradeRoleItemRef: resolved.tradeRoleItemRef,
            itemSellerRef: resolved.itemSellerRef,
            tradeRoleVerifiedAt: resolved.tradeRoleVerifiedAt,
          });
          summary.updated += 1;
        }
      }
    }
    summary.remoteLookups = remoteCalls;
    console.log(JSON.stringify(summary));
  }
} finally {
  await store.close();
}

function readArg(flag) {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}
