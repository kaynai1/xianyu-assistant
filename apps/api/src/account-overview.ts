import type { AccountRecord } from './domain.js';
import type { AutoReplyAgentSettingsService } from './auto-reply-agent-settings.js';
import type { AccountProxyService } from './account-proxy-service.js';
import { connectionView } from './account-connection.js';

export async function accountOverviews(
  accounts: AccountRecord[],
  adminId: string,
  settings: Pick<AutoReplyAgentSettingsService, 'enabledForAccounts'>,
  accountProxy?: Pick<AccountProxyService, 'summariesForAccounts'>,
) {
  // A single scoped read preserves tombstones without making a setting read
  // per account on the three-second list refresh. No prompt is loaded here.
  const activeIds = accounts.filter(account => account.status !== 'disabled').map(account => account.id);
  const [enabled, proxies] = await Promise.all([
    settings.enabledForAccounts(adminId, activeIds),
    accountProxy ? accountProxy.summariesForAccounts(adminId, accounts.map(account => account.id)) : Promise.resolve(new Map()),
  ]);
  return accounts.map(account => ({ ...account, displayName: account.displayName?.trim() || '闲鱼账号',
    autoReplyEnabled: enabled.get(account.id) ?? null,
    connection: connectionView(account),
    proxy: proxies.get(account.id) ?? { mode: 'direct' as const, status: 'direct' as const } }));
}
