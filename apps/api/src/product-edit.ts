import type { ProductRecord, Store } from './domain.js';
import { ProductService, ServiceError } from './services.js';
import type { MtopResult, XianyuMtopClient } from './xianyu-mtop.js';

// Personal-account item editing on the goofish.com publish page (the flow the PC web page itself uses).
const EDIT_DETAIL_API = 'mtop.idle.pc.idleitem.editdetail';
const EDIT_API = 'mtop.idle.pc.idleitem.edit';
const EDIT_EXTRA_PARAMS: Record<string, string> = { spm_cnt: 'a21ybx.publish.0.0' };
const TITLE_MAX_LENGTH = 30;

export interface ProductEditFields {
  title: string;
  description: string;
  priceMinor: number;
  /** undefined keeps the original price currently shown on Xianyu. */
  originalPriceMinor?: number;
}

export interface ProductEditItemResult {
  accountId: string;
  productId?: string;
  itemId?: string;
  title?: string;
  ok: boolean;
  message?: string;
}

export interface ProductEditResult {
  results: ProductEditItemResult[];
}

export interface ProductEditSource {
  accountId: string;
  productId: string;
  itemId: string;
  title: string;
  description: string;
  priceMinor: number;
  originalPriceMinor?: number;
  editable: boolean;
  reason?: string;
}

interface EditTarget {
  accountId: string;
  productId: string;
  itemId: string;
  product: ProductRecord;
}

/**
 * Edits existing Xianyu listings (title / description / price / original price) through the
 * personal publish-page edit API and can apply the same change to the same product on other accounts.
 *
 * The edit API replaces the listing with a full payload, so images, category, address, postage,
 * labels, service commitments and stock are carried over from the platform's own editdetail
 * snapshot. Multi-spec items and items with videos are refused until their payloads are preserved.
 */
export class ProductEditService {
  constructor(
    private readonly store: Store,
    private readonly xianyu: XianyuMtopClient,
    private readonly products: ProductService,
    private readonly audit: (input: { actorId: string; action: string; targetRef?: string; requestId: string; traceId: string; payload: unknown; accountId?: string }) => Promise<string>,
  ) {}

  async getSource(input: { adminId: string; accountId: string; productId: string }): Promise<ProductEditSource> {
    const owned = await this.loadOwnedProduct(input.adminId, input.accountId, input.productId);
    const detail = await this.fetchEditDetail(input.adminId, input.accountId, owned.itemId);
    if (!detail.ok) throw new ServiceError(502, 'XIANYU_EDIT_DETAIL_FAILED', `读取闲鱼商品详情失败：${detail.message}`, { retryable: true });
    const snapshot = detail.snapshot;
    const text = recordOf(snapshot.itemTextDTO) ?? {};
    const price = recordOf(snapshot.itemPriceDTO) ?? {};
    const priceMinor = positiveInt(price.priceInCent) ?? owned.product.priceMinor ?? 0;
    const rawOriginal = positiveInt(price.origPriceInCent);
    const originalPriceMinor = rawOriginal !== undefined && rawOriginal > priceMinor ? rawOriginal : undefined;
    const unsupported = unsupportedReason(snapshot);
    return {
      accountId: input.accountId,
      productId: owned.product.id,
      itemId: owned.itemId,
      title: String(text.title ?? owned.product.title ?? ''),
      description: String(text.desc ?? ''),
      priceMinor,
      ...(originalPriceMinor !== undefined ? { originalPriceMinor } : {}),
      editable: !unsupported,
      ...(unsupported ? { reason: unsupported } : {}),
    };
  }

  async edit(input: { adminId: string; accountId: string; productId: string; title: string; description: string; priceMinor: number; originalPriceMinor?: number; syncAccountIds?: string[]; requestId: string; traceId: string }): Promise<ProductEditResult> {
    const fields = validateEditFields(input);
    const primary = await this.loadOwnedProduct(input.adminId, input.accountId, input.productId);
    if (!primary.itemId) throw new ServiceError(422, 'VALIDATION_FAILED', '该商品还没有发布到闲鱼，无法在线编辑');

    const targets: EditTarget[] = [{ accountId: input.accountId, productId: primary.product.id, itemId: primary.itemId, product: primary.product }];
    const preResults = new Map<string, ProductEditItemResult>();
    const syncAccountIds = [...new Set((input.syncAccountIds ?? []).map((id) => String(id ?? '').trim()).filter((id) => id && id !== input.accountId))].slice(0, 20);
    for (const syncAccountId of syncAccountIds) {
      if (!(await this.store.hasAccountScope(input.adminId, syncAccountId))) {
        preResults.set(syncAccountId, { accountId: syncAccountId, ok: false, message: '当前管理员无权操作该账号' });
        continue;
      }
      const match = await this.findSameProduct(input.adminId, syncAccountId, primary.product);
      if (!match.found) {
        preResults.set(syncAccountId, { accountId: syncAccountId, ok: false, message: match.message });
        continue;
      }
      if (targets.some((target) => target.accountId === syncAccountId)) continue;
      targets.push({ accountId: syncAccountId, productId: match.product.id, itemId: String(match.product.externalProductRef).trim(), product: match.product });
    }

    const completed = new Map<string, ProductEditItemResult>();
    for (const target of targets) {
      const outcome = await this.editTarget(input.adminId, target, fields, input.requestId, input.traceId);
      completed.set(target.accountId, { accountId: target.accountId, productId: target.productId, itemId: target.itemId, title: fields.title, ok: outcome.ok, ...(outcome.message ? { message: outcome.message } : {}) });
    }
    const orderedAccounts = [input.accountId, ...syncAccountIds];
    const results = orderedAccounts.map((accountId) => completed.get(accountId) ?? preResults.get(accountId)).filter((item): item is ProductEditItemResult => Boolean(item));
    return { results };
  }

  private async editTarget(adminId: string, target: EditTarget, fields: ProductEditFields, requestId: string, traceId: string): Promise<{ ok: boolean; message?: string }> {
    const detail = await this.fetchEditDetail(adminId, target.accountId, target.itemId);
    if (!detail.ok) return { ok: false, message: `读取闲鱼商品详情失败：${detail.message}` };
    const snapshot = detail.snapshot;
    const unsupported = unsupportedReason(snapshot);
    if (unsupported) return { ok: false, message: unsupported };
    const payload = buildEditPayload(snapshot, target.itemId, fields);
    if (!payload) return { ok: false, message: '闲鱼商品详情里没有可用图片，无法安全编辑' };

    const edited = await this.xianyu.callApi(adminId, target.accountId, EDIT_API, '1.0', payload, EDIT_EXTRA_PARAMS, { referer: editReferer(target.itemId) });
    if (!edited.success) return { ok: false, message: `闲鱼编辑失败：${describeTransportFailure(edited)}` };

    let warning: string | undefined;
    // Read back the platform copy: the edit endpoint may answer SUCCESS while silently truncating the title.
    try {
      await delay(1200);
      const readBack = await this.fetchEditDetail(adminId, target.accountId, target.itemId);
      if (readBack.ok) {
        const text = recordOf(readBack.snapshot.itemTextDTO) ?? {};
        const remoteTitle = String(text.title ?? '');
        const remoteDesc = String(text.desc ?? '');
        if (remoteTitle !== fields.title) warning = `闲鱼已接受编辑，但回读标题为「${remoteTitle.slice(0, 40)}」，可能被平台截断或仍在审核`;
        else if (remoteDesc.trim() !== fields.description.trim()) warning = '闲鱼已接受编辑，但回读描述尚未更新，可能需要等待平台审核';
      }
    } catch { /* read-back is best-effort */ }

    try {
      const publishMeta = recordOf(recordOf(target.product.attributes)?.publish) ?? {};
      const attributes = fields.originalPriceMinor !== undefined
        ? { ...(target.product.attributes ?? {}), publish: { ...publishMeta, originalPriceMinor: fields.originalPriceMinor } }
        : target.product.attributes;
      await this.products.update({
        adminId, productId: target.product.id, accountId: target.accountId, expectedConfigVersion: target.product.configVersion,
        patch: { title: fields.title, description: fields.description, priceMinor: fields.priceMinor, ...(attributes ? { attributes } : {}) },
        requestId, traceId,
      });
    } catch (error) {
      const localWarning = `闲鱼已更新，但本地记录同步失败：${error instanceof Error ? error.message : '未知错误'}`;
      warning = warning ? `${warning}；${localWarning}` : localWarning;
    }
    await this.audit({ actorId: adminId, action: 'product.edited', targetRef: target.productId, requestId, traceId, accountId: target.accountId, payload: { itemId: target.itemId, title: fields.title, priceMinor: fields.priceMinor, originalPriceMinor: fields.originalPriceMinor ?? null } });
    return { ok: true, ...(warning ? { message: warning } : {}) };
  }

  private async loadOwnedProduct(adminId: string, accountId: string, productId: string): Promise<{ product: ProductRecord; itemId: string }> {
    if (!accountId) throw new ServiceError(422, 'VALIDATION_FAILED', 'accountId is required');
    if (!(await this.store.hasAccountScope(adminId, accountId))) throw new ServiceError(403, 'FORBIDDEN', 'account scope required');
    const product = await this.store.getProduct(adminId, productId);
    if (!product) throw new ServiceError(404, 'NOT_FOUND', '商品不存在或已删除，请刷新列表后重试');
    if (product.accountId !== accountId) throw new ServiceError(403, 'FORBIDDEN', '所选商品不属于当前账号');
    return { product, itemId: String(product.externalProductRef ?? '').trim() };
  }

  private async fetchEditDetail(adminId: string, accountId: string, itemId: string): Promise<{ ok: true; snapshot: Record<string, unknown> } | { ok: false; message: string }> {
    let result: MtopResult;
    try {
      result = await this.xianyu.callApi(adminId, accountId, EDIT_DETAIL_API, '1.0', { itemId }, EDIT_EXTRA_PARAMS, { referer: editReferer(itemId) });
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : '网络异常' };
    }
    if (!result.success) return { ok: false, message: describeTransportFailure(result) };
    const snapshot = recordOf(recordOf(result.response)?.data);
    if (!snapshot || !String(snapshot.itemId ?? '').trim()) return { ok: false, message: '闲鱼未返回可编辑的商品详情' };
    return { ok: true, snapshot };
  }

  /** Locate the same product on another account by matching the original title. */
  private async findSameProduct(adminId: string, accountId: string, primary: ProductRecord): Promise<{ found: true; product: ProductRecord } | { found: false; message: string }> {
    // A manual same-product group takes precedence over title matching.
    const grouped = await this.store.findGroupedProductForAccount(adminId, primary.id, accountId);
    if (grouped) return { found: true, product: grouped };
    const products: ProductRecord[] = [];
    let page = 1;
    for (;;) {
      const result = await this.store.listProducts(adminId, { accountId, page, pageSize: 100 });
      products.push(...result.items.filter((item) => item.status === 'published' && String(item.externalProductRef ?? '').trim()));
      if (page >= result.totalPages || page >= 20) break;
      page += 1;
    }
    const normalizedOriginal = normalizeTitle(primary.title);
    if (!normalizedOriginal) return { found: false, message: '当前商品标题为空，无法按标题匹配其他账号的同款商品' };
    const exact = products.filter((item) => normalizeTitle(item.title) === normalizedOriginal);
    if (exact.length === 1) return { found: true, product: exact[0]! };
    if (exact.length > 1) {
      const samePrice = exact.filter((item) => item.priceMinor === primary.priceMinor);
      if (samePrice.length === 1) return { found: true, product: samePrice[0]! };
      return { found: false, message: '该账号有多件同名商品，无法确定要更新哪一件，请先到闲鱼区分标题' };
    }
    const partial = products.filter((item) => {
      const candidate = normalizeTitle(item.title);
      if (candidate.length < 4) return false;
      return candidate.includes(normalizedOriginal) || normalizedOriginal.includes(candidate);
    });
    if (partial.length === 1) return { found: true, product: partial[0]! };
    if (partial.length > 1) return { found: false, message: '该账号存在多件名称相近的商品，无法确定同款，请先到闲鱼区分标题' };
    return { found: false, message: '该账号没有找到同款商品（按原标题匹配），请确认该账号已发布同款或先在闲鱼发布' };
  }
}

function editReferer(itemId: string): string { return `https://www.goofish.com/publish?itemId=${encodeURIComponent(itemId)}`; }

function delay(ms: number): Promise<void> { return new Promise((resolve) => setTimeout(resolve, ms)); }

function unsupportedReason(snapshot: Record<string, unknown>): string | undefined {
  if (Array.isArray(snapshot.itemSkuList) && snapshot.itemSkuList.length > 0) return '该商品是多规格商品，暂不支持在线编辑，请到闲鱼 App 修改';
  const entries = Array.isArray(snapshot.imageInfoDOList) ? snapshot.imageInfoDOList.map(recordOf).filter((item): item is Record<string, unknown> => Boolean(item)) : [];
  if (entries.some((entry) => Number(entry.type ?? 0) !== 0)) return '该商品包含视频，暂不支持在线编辑，请到闲鱼 App 修改';
  if (entries.length === 0) return '闲鱼商品详情里没有可用图片，无法安全编辑';
  return undefined;
}

function validateEditFields(input: { title: string; description: string; priceMinor: number; originalPriceMinor?: number }): ProductEditFields {
  const title = String(input.title ?? '').trim();
  const description = String(input.description ?? '').trim();
  if (!title) throw new ServiceError(422, 'VALIDATION_FAILED', '商品标题不能为空');
  if (title.length > TITLE_MAX_LENGTH) throw new ServiceError(422, 'VALIDATION_FAILED', `闲鱼网页端编辑的商品标题最多 ${TITLE_MAX_LENGTH} 个字，超出会被平台截断`);
  if (!description) throw new ServiceError(422, 'VALIDATION_FAILED', '商品描述不能为空');
  if (description.length > 2000) throw new ServiceError(422, 'VALIDATION_FAILED', '商品描述不能超过 2000 个字');
  const priceMinor = Number(input.priceMinor);
  if (!Number.isSafeInteger(priceMinor) || priceMinor <= 0) throw new ServiceError(422, 'VALIDATION_FAILED', '售价必须大于 0');
  let originalPriceMinor: number | undefined;
  if (input.originalPriceMinor !== undefined && input.originalPriceMinor !== null) {
    originalPriceMinor = Number(input.originalPriceMinor);
    if (!Number.isSafeInteger(originalPriceMinor) || originalPriceMinor <= 0) throw new ServiceError(422, 'VALIDATION_FAILED', '原价格式不正确');
    if (originalPriceMinor <= priceMinor) throw new ServiceError(422, 'VALIDATION_FAILED', '原价需要高于售价（不想改原价请留空）');
  }
  return { title, description, priceMinor, ...(originalPriceMinor !== undefined ? { originalPriceMinor } : {}) };
}

/**
 * Builds the personal publish-page edit payload. Shaped like the payload the goofish.com
 * publish/edit page submits: carried-over snapshot fields keep their platform values, only
 * title / description / price are replaced. Returns undefined when there are no usable images.
 */
export function buildEditPayload(snapshot: Record<string, unknown>, itemId: string, fields: ProductEditFields): Record<string, unknown> | undefined {
  const entries = Array.isArray(snapshot.imageInfoDOList) ? snapshot.imageInfoDOList.map(recordOf).filter((item): item is Record<string, unknown> => Boolean(item)) : [];
  const toImage = (entry: Record<string, unknown>, major: boolean) => ({
    extraInfo: recordOf(entry.extraInfo) ?? { isH: 'false', isT: 'false', raw: 'false' },
    isQrCode: asBool(entry.isQrCode),
    url: String(entry.url ?? '').trim(),
    heightSize: String(entry.heightSize ?? 800),
    widthSize: String(entry.widthSize ?? 800),
    major: major ? 'true' : 'false',
    type: '0',
    status: 'done',
  });
  const valid = entries.filter((entry) => String(entry.url ?? '').trim());
  if (valid.length === 0) return undefined;
  const majors = valid.filter((entry) => asBool(entry.major));
  const others = valid.filter((entry) => !asBool(entry.major));
  const imageInfoDOList = [...(majors.length > 0 ? majors : [valid[0]!]).map((entry) => toImage(entry, true)), ...(majors.length > 0 ? others : valid.slice(1)).map((entry) => toImage(entry, false))];

  const snapshotPrice = recordOf(snapshot.itemPriceDTO) ?? {};
  const snapshotOrig = positiveInt(snapshotPrice.origPriceInCent);
  const originalPriceMinor = fields.originalPriceMinor !== undefined ? fields.originalPriceMinor : snapshotOrig !== undefined ? snapshotOrig : fields.priceMinor;
  const itemPriceDTO: Record<string, unknown> = { ...snapshotPrice, priceInCent: String(fields.priceMinor), origPriceInCent: String(originalPriceMinor) };

  const data: Record<string, unknown> = {
    itemId: String(itemId),
    freebies: false,
    itemTypeStr: String(snapshot.itemTypeStr ?? 'b') || 'b',
    quantity: String(snapshot.quantity ?? '9999'),
    simpleItem: String(snapshot.simpleItem ?? 'true') || 'true',
    imageInfoDOList,
    itemTextDTO: { desc: fields.description, title: fields.title, titleDescSeparate: false },
    itemPriceDTO,
    defaultPrice: false,
    itemCatDTO: snapshot.itemCatDTO,
    uniqueCode: `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`,
    sourceId: 'pcMainPublish',
    bizcode: 'pcMainPublish',
    publishScene: 'pcMainPublish',
  };
  for (const key of ['itemLabelExtList', 'itemPostFeeDTO', 'userRightsProtocols', 'properties', 'itemAddrDTO'] as const) {
    if (snapshot[key] !== undefined && snapshot[key] !== null) data[key] = snapshot[key];
  }
  return data;
}

function describeTransportFailure(result: MtopResult): string {
  const message = (result.message ?? '').trim();
  if (/FAIL_SYS_USER_VALIDATE|RGV587/i.test(message)) return '闲鱼要求安全验证，请先到「账号管理」完成验证后重试';
  if (result.errorCode === 'CREDENTIAL_MISSING' || result.errorCode === 'SESSION_EXPIRED' || result.errorCode === 'MTOP_TOKEN_MISSING' || result.errorCode === 'MTOP_TOKEN_EXPIRED') return '闲鱼登录态已失效，请先到「账号管理」重新登录该账号';
  if (/FAIL_BIZ_STRONG_VALID_VERIFY_INFO|未签署相关认证协议/.test(message + ' ' + (result.errorCode ?? ''))) return '闲鱼要求先签署认证/服务协议：请用该账号打开闲鱼 App，手动发布一次同类商品并按提示签署协议或完成认证（如实名/人脸），完成后回到这里点「继续发布」重试';
  if (/NOT_SUPPORT_PUBLISH_OR_EDIT|暂不支持网页/.test(message)) return '闲鱼不允许在网页端编辑该商品（请到闲鱼 App 修改）';
  if (/USER_WAS_FORBIDDEN|发布权限被限制/i.test(message)) return '该闲鱼账号的发布/编辑权限被限制，请到闲鱼 App 查看';
  if (message) return message.slice(0, 140);
  return result.errorCode ?? '未知错误';
}

function normalizeTitle(value: unknown): string {
  return String(value ?? '').normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function asBool(value: unknown): boolean {
  return value === true || /^(true|1|yes)$/i.test(String(value ?? '').trim());
}

function positiveInt(value: unknown): number | undefined {
  const parsed = Number.parseInt(String(value ?? '').trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}
