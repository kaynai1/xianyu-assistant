import type { AppConfig } from './config.js';
import type { AutoPolishConfigRecord, AutoPolishRunRecord, AutoPolishRunAccount, Store } from './domain.js';
import type { ProductLifecycleService } from './product-lifecycle.js';
import { ServiceError } from './services.js';

const DEFAULT_TIME = '09:00';

export interface AutoPolishConfigInput {
  adminId: string;
  enabled: boolean;
  timeOfDay: string;
  accountIds?: string[];
}

/**
 * Daily automatic "擦亮" (polish) scheduler.
 *
 * The user picks a time of day; once per local calendar day after that time the
 * service walks every bound, logged-in account and polishes all active listings
 * through ProductLifecycleService (same MTOP call as the manual button).
 * Runs are guarded so a restart on the same day does not polish twice, and
 * enabling after today's time starts tomorrow instead of firing immediately.
 */
export class AutoPolishService {
  private timer?: ReturnType<typeof setInterval>;
  private running = false;
  private bootTimer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly store: Store,
    private readonly lifecycle: ProductLifecycleService,
    private readonly now: () => Date = () => new Date(),
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), 30_000);
    this.timer.unref?.();
    this.bootTimer = setTimeout(() => void this.tick(), 10_000);
    this.bootTimer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.bootTimer) clearTimeout(this.bootTimer);
    this.timer = undefined;
    this.bootTimer = undefined;
  }

  async getConfig(): Promise<AutoPolishConfigRecord> {
    const config = await this.store.getAutoPolishConfig();
    return normalizeRecord(config);
  }

  async save(input: AutoPolishConfigInput): Promise<AutoPolishConfigRecord> {
    const timeOfDay = normalizeTime(input.timeOfDay);
    if (!timeOfDay) throw new ServiceError(422, 'VALIDATION_FAILED', '擦亮时间格式应为 HH:MM，例如 09:00');
    const accountIds: string[] = [];
    for (const accountId of [...new Set(input.accountIds ?? [])]) {
      if (!(await this.store.hasAccountScope(input.adminId, accountId))) throw new ServiceError(403, 'FORBIDDEN', '所选账号不属于当前用户');
      accountIds.push(accountId);
    }
    const existing = await this.store.getAutoPolishConfig();
    const now = this.now();
    const today = localDate(now);
    // Turning it on after today's slot has passed should start tomorrow, not run at once.
    let lastRunDate = existing?.lastRunDate;
    if (input.enabled && localMinutes(now) >= (timeToMinutes(timeOfDay) ?? 0)) {
      if (lastRunDate !== today) lastRunDate = today;
    }
    return this.store.saveAutoPolishConfig({ enabled: input.enabled, timeOfDay: timeOfDay!, accountIds, lastRunDate: lastRunDate ?? null });
  }

  async tick(): Promise<void> {
    if (this.running) return;
    try {
      const config = await this.store.getAutoPolishConfig();
      if (!config || !config.enabled) return;
      const now = this.now();
      const today = localDate(now);
      if (config.lastRunDate === today) return;
      const target = timeToMinutes(config.timeOfDay);
      if (target === undefined || localMinutes(now) < target) return;
      this.running = true;
      await this.runForAccounts(config.accountIds, today, now);
    } catch (error) {
      console.warn(JSON.stringify({ component: 'auto-polish', event: 'tick_failed', message: error instanceof Error ? error.message : String(error) }));
    } finally {
      this.running = false;
    }
  }

  /** Run immediately for the given admin's accounts and record the result (manual "立即擦亮" button). */
  async runNow(adminId: string): Promise<AutoPolishRunRecord> {
    if (this.running) throw new ServiceError(409, 'CONFLICT', '自动擦亮正在执行中，请稍后再试');
    const config = await this.store.getAutoPolishConfig();
    const accountIds = config?.accountIds ?? [];
    const now = this.now();
    this.running = true;
    try {
      const record = await this.runForAccounts(accountIds, localDate(now), now, adminId, false);
      return record!;
    } finally {
      this.running = false;
    }
  }

  private async runForAccounts(accountIds: string[], date: string, now: Date, onlyAdminId?: string, recordDate = true): Promise<AutoPolishRunRecord | undefined> {
    const adminIds = onlyAdminId ? [onlyAdminId] : await this.store.listAdminIds();
    const accounts: AutoPolishRunAccount[] = [];
    let totalOk = 0;
    let totalFailed = 0;
    for (const adminId of adminIds) {
      let candidates;
      try {
        const listed = await this.store.listAccounts(adminId, { page: 1, pageSize: 100 });
        candidates = listed.items;
      } catch { continue; }
      const accountsMap = new Map(candidates.map((account) => [account.id, account]));
      if (accountIds.length > 0) {
        // Restrict to the configured accounts of the first admin that owns them.
        if (!accountIds.some((id) => accountsMap.has(id))) continue;
        candidates = candidates.filter((account) => accountIds.includes(account.id));
      }
      for (const account of candidates) {
        if (account.status === 'disabled' || account.status === 'expired') { accounts.push({ accountId: account.id, accountName: account.displayName ?? account.remark ?? account.id, total: 0, ok: 0, failed: 0, message: '账号未登录或登录已失效，已跳过' }); continue; }
        if (account.riskEpisode) { accounts.push({ accountId: account.id, accountName: account.displayName ?? account.remark ?? account.id, total: 0, ok: 0, failed: 0, message: '账号需要安全验证，已跳过' }); continue; }
        const productIds: string[] = [];
        for (let page = 1; page <= 5; page += 1) {
          const listed = await this.store.listProducts(adminId, { accountId: account.id, page, pageSize: 100 });
          for (const product of listed.items) {
            if (product.status !== 'archived' && String(product.externalProductRef ?? '').trim()) productIds.push(product.id);
          }
          if (page >= listed.totalPages) break;
        }
        if (productIds.length === 0) { accounts.push({ accountId: account.id, accountName: account.displayName ?? account.remark ?? account.id, total: 0, ok: 0, failed: 0, message: '没有在售商品' }); continue; }
        try {
          const result = await this.lifecycle.polish({ adminId, accountId: account.id, productIds, requestId: `auto-polish-${date}`, traceId: `auto-polish-${date}` });
          const ok = result.results.filter((item) => item.ok).length;
          const failed = result.results.length - ok;
          const errors = [...new Set(result.results.filter((item) => !item.ok && item.message).map((item) => item.message!))].slice(0, 3);
          totalOk += ok; totalFailed += failed;
          accounts.push({ accountId: account.id, accountName: account.displayName ?? account.remark ?? account.id, total: result.results.length, ok, failed, ...(errors.length ? { message: errors.join('；') } : {}) });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          totalFailed += productIds.length;
          accounts.push({ accountId: account.id, accountName: account.displayName ?? account.remark ?? account.id, total: productIds.length, ok: 0, failed: productIds.length, message: message.slice(0, 160) });
        }
      }
    }
    const record: AutoPolishRunRecord = { date, at: now.toISOString(), totalOk, totalFailed, accounts };
    if (recordDate) await this.store.recordAutoPolishRun({ date, at: now.toISOString(), result: record });
    return record;
  }
}

function normalizeRecord(config: AutoPolishConfigRecord | undefined): AutoPolishConfigRecord {
  return config ?? { enabled: false, timeOfDay: DEFAULT_TIME, accountIds: [], updatedAt: new Date().toISOString() };
}

export function normalizeTime(value: string | undefined): string | undefined {
  const match = String(value ?? '').trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return undefined;
  const hours = Number(match[1]); const minutes = Number(match[2]);
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return undefined;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
}
function timeToMinutes(value: string): number | undefined {
  const normalized = normalizeTime(value);
  if (!normalized) return undefined;
  const [hours, minutes] = normalized.split(':').map(Number);
  return hours * 60 + minutes;
}
function localMinutes(now: Date): number { return now.getHours() * 60 + now.getMinutes(); }
function localDate(now: Date): string { return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`; }

export type { AppConfig };
