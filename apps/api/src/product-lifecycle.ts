import type { ProductRecord, Store } from './domain.js';
import { ServiceError } from './services.js';
import type { MtopResult, XianyuMtopClient } from './xianyu-mtop.js';

export interface ProductLifecycleItemResult {
  productId: string;
  itemId: string;
  title?: string;
  ok: boolean;
  message?: string;
}

export interface ProductLifecycleResult {
  results: ProductLifecycleItemResult[];
}

interface LifecycleTarget {
  product: ProductRecord;
  itemId: string;
}

interface ItemOutcome {
  ok: boolean;
  message?: string;
}

/**
 * Seller-side listing lifecycle actions that talk to Xianyu's item management APIs:
 * taking listings offline (下架) and deleting them (删除).
 *
 * Xianyu answers these MTOP calls with `ret: SUCCESS::调用成功` even when the business
 * layer rejected the item, so outcomes are read from `response.data` / itemProcessResultList.
 */
export class ProductLifecycleService {
  constructor(
    private readonly store: Store,
    private readonly xianyu: XianyuMtopClient,
    private readonly audit: (input: { actorId: string; action: string; targetRef?: string; requestId: string; traceId: string; payload: unknown; accountId?: string }) => Promise<string>,
  ) {}

  async offline(input: { adminId: string; accountId: string; productIds: string[]; requestId: string; traceId: string }): Promise<ProductLifecycleResult> {
    const targets = await this.resolveTargets(input.adminId, input.accountId, input.productIds);
    const actionable = targets.filter((target) => target.product.status !== 'archived');
    const outcomes = new Map<string, ItemOutcome>();
    for (const target of targets) if (target.product.status === 'archived') outcomes.set(target.product.id, { ok: true, message: '商品已是下架状态' });
    if (actionable.length > 0) {
      const response = await this.xianyu.offlineItems(input.adminId, input.accountId, actionable.map((target) => target.itemId));
      if (!response.success) throw this.lifecycleError(response, '下架');
      const root = recordOf(recordOf(response.response)?.data);
      const inner = recordOf(root?.data);
      const codeOk = String(root?.code ?? '').toLowerCase() === 'success';
      const itemResults = new Map<string, ItemOutcome>();
      for (const entry of Array.isArray(inner?.itemProcessResultList) ? inner.itemProcessResultList : []) {
        const item = recordOf(entry);
        const itemId = String(item?.itemId ?? '').trim();
        if (!itemId) continue;
        const ok = Boolean(item?.success);
        itemResults.set(itemId, { ok, ...(ok ? {} : { message: describeItemError(item?.errorCode, item?.errorMsg) }) });
      }
      const fallbackMessage = describeItemError(root?.code, root?.msg) || '闲鱼下架失败';
      for (const target of actionable) {
        const outcome = itemResults.get(target.itemId) ?? (codeOk ? { ok: true } : { ok: false, message: fallbackMessage });
        outcomes.set(target.product.id, outcome);
        if (outcome.ok) await this.store.setProductStatus({ adminId: input.adminId, productId: target.product.id, status: 'archived' });
      }
    }
    const results: ProductLifecycleItemResult[] = targets.map((target) => {
      const outcome = outcomes.get(target.product.id) ?? { ok: false, message: '未知结果' };
      return { productId: target.product.id, itemId: target.itemId, title: target.product.title, ok: outcome.ok, ...(outcome.message ? { message: outcome.message } : {}) };
    });
    await this.audit({
      actorId: input.adminId, action: 'product.offlined', targetRef: actionable.map((target) => target.product.id).join(','),
      requestId: input.requestId, traceId: input.traceId, accountId: input.accountId,
      payload: { results },
    });
    return { results };
  }

  async remove(input: { adminId: string; accountId: string; productIds: string[]; requestId: string; traceId: string }): Promise<ProductLifecycleResult> {
    const targets = await this.resolveTargets(input.adminId, input.accountId, input.productIds);
    const results: ProductLifecycleItemResult[] = [];
    for (const target of targets) {
      const response = await this.xianyu.deleteItems(input.adminId, input.accountId, target.itemId);
      if (!response.success) throw this.lifecycleError(response, '删除');
      const data = recordOf(response.response)?.data;
      const dataRecord = recordOf(data);
      const dataOk = data === true || dataRecord?.data === true || dataRecord?.success === true || String(dataRecord?.code ?? '').toLowerCase() === 'success';
      if (!dataOk) {
        results.push({ productId: target.product.id, itemId: target.itemId, title: target.product.title, ok: false, message: describeItemError(dataRecord?.code, dataRecord?.msg) || '闲鱼删除失败' });
        continue;
      }
      await this.store.deleteProductRecord({ adminId: input.adminId, productId: target.product.id });
      results.push({ productId: target.product.id, itemId: target.itemId, title: target.product.title, ok: true });
    }
    await this.audit({
      actorId: input.adminId, action: 'product.deleted', targetRef: targets.map((target) => target.product.id).join(','),
      requestId: input.requestId, traceId: input.traceId, accountId: input.accountId,
      payload: { results },
    });
    return { results };
  }

  async polish(input: { adminId: string; accountId: string; productIds: string[]; requestId: string; traceId: string }): Promise<ProductLifecycleResult> {
    const primaryTargets = await this.resolveTargets(input.adminId, input.accountId, input.productIds);
    // One click polishes the same product on every bound account: grouped items first, otherwise same-title active listings.
    const targets = [...primaryTargets];
    const seen = new Set(targets.map((target) => target.product.id));
    try {
      const accounts = (await this.store.listAccounts(input.adminId, { page: 1, pageSize: 100 })).items.filter((account) => account.id !== input.accountId && account.status !== 'disabled' && account.status !== 'expired' && !account.riskEpisode);
      const titleKey = (title: string) => title.trim().toLowerCase().replace(/\s+/g, '');
      for (const primary of primaryTargets) {
        for (const account of accounts) {
          let match = await this.store.findGroupedProductForAccount(input.adminId, primary.product.id, account.id);
          if (!match) {
            const listed = await this.store.listProducts(input.adminId, { accountId: account.id, page: 1, pageSize: 200 });
            const key = titleKey(primary.product.title);
            match = listed.items.find((item) => item.status !== 'archived' && String(item.externalProductRef ?? '').trim() && titleKey(item.title) === key);
          }
          if (!match || seen.has(match.id) || match.status === 'archived') continue;
          const itemId = String(match.externalProductRef ?? '').trim();
          if (!itemId) continue;
          seen.add(match.id);
          targets.push({ product: match, itemId });
        }
      }
    } catch (error) {
      console.warn(JSON.stringify({ component: 'product-lifecycle', event: 'polish_expand_failed', accountId: input.accountId, message: error instanceof Error ? error.message : String(error) }));
    }
    const results: ProductLifecycleItemResult[] = [];
    for (const target of targets) {
      if (target.product.status === 'archived') { results.push({ productId: target.product.id, itemId: target.itemId, title: target.product.title, ok: false, message: '商品已下架，无法擦亮' }); continue; }
      const response = await this.xianyu.polishItem(input.adminId, target.product.accountId, target.itemId);
      if (response.success) {
        results.push({ productId: target.product.id, itemId: target.itemId, title: target.product.title, ok: true });
      } else {
        const message = describeFailure(response);
        results.push({ productId: target.product.id, itemId: target.itemId, title: target.product.title, ok: false, message });
      }
    }
    await this.audit({ actorId: input.adminId, action: 'product.polished', targetRef: targets.map((target) => target.product.id).join(','), requestId: input.requestId, traceId: input.traceId, accountId: input.accountId, payload: { results } });
    return { results };
  }

  /** Xianyu-style "one-click polish": polish every active listing on all logged-in bound accounts. */
  async polishAll(input: { adminId: string; accountIds?: string[]; requestId: string; traceId: string }): Promise<ProductLifecycleResult & { total: number; ok: number; failed: number }> {
    const requested = new Set((input.accountIds ?? []).map((id) => String(id ?? '').trim()).filter(Boolean));
    const accounts = (await this.store.listAccounts(input.adminId, { page: 1, pageSize: 100 })).items.filter((account) => account.status !== 'disabled' && account.status !== 'expired' && !account.riskEpisode && (requested.size === 0 || requested.has(account.id)));
    const results: ProductLifecycleItemResult[] = [];
    for (const account of accounts) {
      const targets: LifecycleTarget[] = [];
      for (let page = 1; page <= 5; page += 1) {
        const listed = await this.store.listProducts(input.adminId, { accountId: account.id, page, pageSize: 100 });
        for (const product of listed.items) {
          const itemId = String(product.externalProductRef ?? '').trim();
          if (product.status !== 'archived' && itemId) targets.push({ product, itemId });
        }
        if (page >= listed.totalPages) break;
      }
      for (let index = 0; index < targets.length; index += 1) {
        const target = targets[index]!;
        try {
          const response = await this.xianyu.polishItem(input.adminId, account.id, target.itemId);
          if (response.success) results.push({ productId: target.product.id, itemId: target.itemId, title: target.product.title, ok: true });
          else results.push({ productId: target.product.id, itemId: target.itemId, title: target.product.title, ok: false, message: describeFailure(response) });
        } catch (error) {
          results.push({ productId: target.product.id, itemId: target.itemId, title: target.product.title, ok: false, message: error instanceof Error ? error.message.slice(0, 120) : '擦亮失败' });
        }
        if (index < targets.length - 1) await new Promise((resolve) => setTimeout(resolve, 300));
      }
    }
    const ok = results.filter((item) => item.ok).length;
    const failed = results.length - ok;
    await this.audit({ actorId: input.adminId, action: 'product.polished_all', targetRef: accounts.map((account) => account.id).join(','), requestId: input.requestId, traceId: input.traceId, payload: { total: results.length, ok, failed } });
    return { results, total: results.length, ok, failed };
  }

  private async resolveTargets(adminId: string, accountId: string, productIds: string[]): Promise<LifecycleTarget[]> {
    if (!accountId) throw new ServiceError(422, 'VALIDATION_FAILED', 'accountId is required');
    if (!(await this.store.hasAccountScope(adminId, accountId))) throw new ServiceError(403, 'FORBIDDEN', 'account scope required');
    const uniqueIds = [...new Set(productIds.map((id) => String(id ?? '').trim()).filter(Boolean))].slice(0, 50);
    if (uniqueIds.length === 0) throw new ServiceError(422, 'VALIDATION_FAILED', '请先选择要操作的商品');
    const targets: LifecycleTarget[] = [];
    for (const productId of uniqueIds) {
      const product = await this.store.getProduct(adminId, productId);
      if (!product) throw new ServiceError(404, 'NOT_FOUND', '商品不存在或已删除，请刷新列表后重试');
      if (product.accountId !== accountId) throw new ServiceError(403, 'FORBIDDEN', '所选商品不属于当前账号');
      const itemId = String(product.externalProductRef ?? '').trim();
      if (!itemId) throw new ServiceError(422, 'VALIDATION_FAILED', `「${product.title}」还没有发布到闲鱼，无法下架或删除`);
      targets.push({ product, itemId });
    }
    return targets;
  }

  private lifecycleError(response: MtopResult, action: string): ServiceError {
    if (response.accountInvalid || response.errorCode === 'ACCOUNT_VALIDATION_REQUIRED' || response.errorCode === 'SESSION_EXPIRED' || response.errorCode === 'MTOP_TOKEN_MISSING' || response.errorCode === 'CREDENTIAL_MISSING') {
      return new ServiceError(409, 'ACCOUNT_REAUTH_REQUIRED', `闲鱼账号登录态失效或需要安全验证，无法${action}商品，请先到「账号管理」处理该账号。`, { errorCode: response.errorCode });
    }
    return new ServiceError(502, action === '下架' ? 'XIANYU_OFFLINE_FAILED' : 'XIANYU_DELETE_FAILED', `闲鱼${action}失败：${describeFailure(response)}`, { errorCode: response.errorCode, retryable: true });
  }
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function describeItemError(code: unknown, message: unknown): string {
  const text = typeof message === 'string' ? message.trim() : '';
  const normalized = String(code ?? '').trim();
  if (/ITEM_NOT_EXISTED/i.test(normalized)) return '商品不存在或已被删除，请先同步闲鱼';
  if (/FAIL_SYS_USER_VALIDATE|RGV587/i.test(text)) return '闲鱼要求安全验证，请先到「账号管理」完成验证后重试';
  if (/FAIL_BIZ_STRONG_VALID_VERIFY_INFO|未签署相关认证协议/.test(text + ' ' + normalized)) return '闲鱼要求先签署认证/服务协议：请用该账号打开闲鱼 App，手动发布一次同类商品并按提示签署协议或完成认证（如实名/人脸），完成后回到这里点「继续发布」重试';
  if (/IDLE_USER_UNAUTHORIZED|PERMISSION_DENIED/i.test(normalized) || /无权限/.test(text)) return '闲鱼拒绝了本次操作（无权限），该账号当前无法在网页端执行此操作';
  if (text) return text.slice(0, 120);
  if (normalized && !/^BATCH_ITEM/i.test(normalized)) return normalized;
  return '';
}

function describeFailure(response: MtopResult): string {
  const message = (response.message ?? '').trim();
  if (/FAIL_SYS_USER_VALIDATE|RGV587/i.test(message)) return '闲鱼要求安全验证，请先到「账号管理」完成验证后重试';
  if (response.errorCode === 'CREDENTIAL_MISSING' || response.errorCode === 'SESSION_EXPIRED' || response.errorCode === 'MTOP_TOKEN_MISSING' || response.errorCode === 'MTOP_TOKEN_EXPIRED') return '闲鱼登录态已失效，请先到「账号管理」重新登录该账号';
  if (/FAIL_BIZ_STRONG_VALID_VERIFY_INFO|未签署相关认证协议/.test(message + ' ' + (response.errorCode ?? ''))) return '闲鱼要求先签署认证/服务协议：请用该账号打开闲鱼 App，手动发布一次同类商品并按提示签署协议或完成认证（如实名/人脸），完成后回到这里点「继续发布」重试';
  if (message) return message.slice(0, 120);
  return response.errorCode ?? '未知错误';
}
