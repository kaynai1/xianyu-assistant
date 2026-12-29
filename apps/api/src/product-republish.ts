import type { ProductRecord, Store } from './domain.js';
import { ProductService, ServiceError } from './services.js';
import type { ProductPostageMode, ProductPublishImageInput, ProductPublishLocationInput, ProductPublishResult, ProductPublishService } from './product-publish.js';
import type { MtopResult, XianyuMtopClient } from './xianyu-mtop.js';

const EDIT_DETAIL_API = 'mtop.idle.pc.idleitem.editdetail';
const EDIT_EXTRA_PARAMS: Record<string, string> = { spm_cnt: 'a21ybx.publish.0.0' };
const TITLE_MAX_LENGTH = 30;
const MAX_IMAGES = 9;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

export interface ProductRepublishFields {
  title: string;
  description: string;
  priceMinor: number;
  originalPriceMinor?: number;
}

export interface ProductRepublishItemResult {
  accountId: string;
  productId: string;
  itemId: string;
  title: string;
  ok: boolean;
  message?: string;
  newProductId?: string;
  newItemId?: string;
  newItemUrl?: string;
}

export interface ProductRepublishResult {
  results: ProductRepublishItemResult[];
}

interface RepublishTarget {
  accountId: string;
  productId: string;
  itemId: string;
  product: ProductRecord;
}

/**
 * "下架旧品 + 重新发布" content update: Xianyu's web edit API rejects some categories, so this
 * service publishes a new listing with the updated title / description / price using the existing
 * publish pipeline, then takes the old listing offline. The old local record is archived; the new
 * listing becomes a new product record with its own item id.
 */
export class ProductRepublishService {
  constructor(
    private readonly store: Store,
    private readonly xianyu: XianyuMtopClient,
    private readonly products: ProductService,
    private readonly publisher: ProductPublishService,
    private readonly audit: (input: { actorId: string; action: string; targetRef?: string; requestId: string; traceId: string; payload: unknown; accountId?: string }) => Promise<string>,
  ) {}

  async republish(input: { adminId: string; accountId: string; productId: string; title: string; description: string; priceMinor: number; originalPriceMinor?: number; syncAccountIds?: string[]; replacementImages?: ProductPublishImageInput[]; requestId: string; traceId: string }): Promise<ProductRepublishResult> {
    const fields = validateFields(input);
    if (input.replacementImages && input.replacementImages.length > MAX_IMAGES) throw new ServiceError(422, 'VALIDATION_FAILED', `替换图片最多 ${MAX_IMAGES} 张`);
    const primary = await this.loadOwnedProduct(input.adminId, input.accountId, input.productId);
    if (!primary.itemId) throw new ServiceError(422, 'VALIDATION_FAILED', '该商品还没有发布到闲鱼，无需重新发布');

    const targets: RepublishTarget[] = [{ accountId: input.accountId, productId: primary.product.id, itemId: primary.itemId, product: primary.product }];
    const preResults = new Map<string, ProductRepublishItemResult>();
    const syncAccountIds = [...new Set((input.syncAccountIds ?? []).map((id) => String(id ?? '').trim()).filter((id) => id && id !== input.accountId))].slice(0, 20);
    for (const syncAccountId of syncAccountIds) {
      if (!(await this.store.hasAccountScope(input.adminId, syncAccountId))) {
        preResults.set(syncAccountId, { accountId: syncAccountId, productId: '', itemId: '', title: fields.title, ok: false, message: '当前管理员无权操作该账号' });
        continue;
      }
      const match = await this.findSameProduct(input.adminId, syncAccountId, primary.product);
      if (!match.found) {
        preResults.set(syncAccountId, { accountId: syncAccountId, productId: '', itemId: '', title: fields.title, ok: false, message: match.message });
        continue;
      }
      if (targets.some((target) => target.accountId === syncAccountId)) continue;
      targets.push({ accountId: syncAccountId, productId: match.product.id, itemId: String(match.product.externalProductRef).trim(), product: match.product });
    }

    const completed = new Map<string, ProductRepublishItemResult>();
    for (const target of targets) completed.set(target.accountId, await this.republishTarget(input.adminId, target, fields, input.requestId, input.traceId, input.replacementImages));
    const orderedAccounts = [input.accountId, ...syncAccountIds];
    const results = orderedAccounts.map((accountId) => completed.get(accountId) ?? preResults.get(accountId)).filter((item): item is ProductRepublishItemResult => Boolean(item));
    return { results };
  }

  private async republishTarget(adminId: string, target: RepublishTarget, fields: ProductRepublishFields, requestId: string, traceId: string, replacementImages?: ProductPublishImageInput[]): Promise<ProductRepublishItemResult> {
    const base = { accountId: target.accountId, productId: target.productId, itemId: target.itemId, title: fields.title };
    try {
      const detail = await this.xianyu.callApi(adminId, target.accountId, EDIT_DETAIL_API, '1.0', { itemId: target.itemId }, EDIT_EXTRA_PARAMS, { referer: `https://www.goofish.com/publish?itemId=${encodeURIComponent(target.itemId)}` });
      if (!detail.success) throw new ServiceError(502, 'XIANYU_DETAIL_FAILED', `读取旧商品详情失败：${describeFailure(detail)}`);
      const snapshot = recordOf(recordOf(detail.response)?.data);
      if (!snapshot) throw new ServiceError(502, 'XIANYU_DETAIL_FAILED', '闲鱼未返回旧商品详情，无法重新发布');
      const hasReplacement = Boolean(replacementImages && replacementImages.length > 0);
      const images = hasReplacement ? replacementImages! : await downloadListingImages(snapshot);
      if (images.length === 0 && !hasReplacement) throw new ServiceError(422, 'VALIDATION_FAILED', '旧商品详情里没有可用图片，无法重新发布');
      const postage = mapPostage(snapshot.itemPostFeeDTO);
      const location = mapLocation(snapshot.itemAddrDTO);
      const snapshotOrig = positiveInt(recordOf(snapshot.itemPriceDTO)?.origPriceInCent);
      const originalPriceMinor = fields.originalPriceMinor !== undefined ? fields.originalPriceMinor : snapshotOrig !== undefined && snapshotOrig > fields.priceMinor ? snapshotOrig : undefined;
      const catId = String(recordOf(snapshot.itemCatDTO)?.catId ?? '').trim();

      const published: ProductPublishResult = await this.publisher.publish({
        adminId, accountId: target.accountId, title: fields.title, description: fields.description,
        categoryCode: /^\d+$/.test(catId) ? catId : undefined,
        priceMinor: fields.priceMinor, originalPriceMinor,
        postageMode: postage.mode, postageMinor: postage.minor,
        location, images, requestId, traceId,
      });

      let warning: string | undefined;
      try {
        const offline = await this.xianyu.offlineItems(adminId, target.accountId, [target.itemId]);
        const outcome = evaluateOffline(offline, target.itemId);
        if (!outcome.ok) warning = `新商品已发布，但旧商品下架未成功：${outcome.message ?? '未知原因'}`;
        else await this.store.setProductStatus({ adminId, productId: target.productId, status: 'archived' });
      } catch (error) {
        warning = `新商品已发布，但旧商品下架请求失败：${error instanceof Error ? error.message : '未知错误'}`;
      }

      await this.audit({ actorId: adminId, action: 'product.republished', targetRef: target.productId, requestId, traceId, accountId: target.accountId, payload: { oldItemId: target.itemId, newItemId: published.itemId, newProductId: published.product.id, title: fields.title, priceMinor: fields.priceMinor } });
      return { ...base, ok: true, ...(warning ? { message: warning } : {}), newProductId: published.product.id, newItemId: published.itemId, newItemUrl: published.itemUrl };
    } catch (error) {
      const message = error instanceof ServiceError ? error.message : error instanceof Error ? error.message : '重新发布失败';
      return { ...base, ok: false, message };
    }
  }

  private async loadOwnedProduct(adminId: string, accountId: string, productId: string): Promise<{ product: ProductRecord; itemId: string }> {
    if (!accountId) throw new ServiceError(422, 'VALIDATION_FAILED', 'accountId is required');
    if (!(await this.store.hasAccountScope(adminId, accountId))) throw new ServiceError(403, 'FORBIDDEN', 'account scope required');
    const product = await this.store.getProduct(adminId, productId);
    if (!product) throw new ServiceError(404, 'NOT_FOUND', '商品不存在或已删除，请刷新列表后重试');
    if (product.accountId !== accountId) throw new ServiceError(403, 'FORBIDDEN', '所选商品不属于当前账号');
    return { product, itemId: String(product.externalProductRef ?? '').trim() };
  }

  private async findSameProduct(adminId: string, accountId: string, primary: ProductRecord): Promise<{ found: true; product: ProductRecord } | { found: false; message: string }> {
    // A manual same-product group takes precedence over title matching.
    const grouped = await this.store.findGroupedProductForAccount(adminId, primary.id, accountId);
    if (grouped) return { found: true, product: grouped };
    const candidates: ProductRecord[] = [];
    let page = 1;
    for (;;) {
      const result = await this.store.listProducts(adminId, { accountId, page, pageSize: 100 });
      candidates.push(...result.items.filter((item) => item.status === 'published' && String(item.externalProductRef ?? '').trim()));
      if (page >= result.totalPages || page >= 20) break;
      page += 1;
    }
    const normalizedOriginal = normalizeTitle(primary.title);
    if (!normalizedOriginal) return { found: false, message: '当前商品标题为空，无法按标题匹配其他账号的同款商品' };
    const exact = candidates.filter((item) => normalizeTitle(item.title) === normalizedOriginal);
    if (exact.length === 1) return { found: true, product: exact[0]! };
    if (exact.length > 1) {
      const samePrice = exact.filter((item) => item.priceMinor === primary.priceMinor);
      if (samePrice.length === 1) return { found: true, product: samePrice[0]! };
      return { found: false, message: '该账号有多件同名商品，无法确定要重新发布哪一件，请先到闲鱼区分标题' };
    }
    const partial = candidates.filter((item) => {
      const candidate = normalizeTitle(item.title);
      if (candidate.length < 4) return false;
      return candidate.includes(normalizedOriginal) || normalizedOriginal.includes(candidate);
    });
    if (partial.length === 1) return { found: true, product: partial[0]! };
    if (partial.length > 1) return { found: false, message: '该账号存在多件名称相近的商品，无法确定同款，请先到闲鱼区分标题' };
    return { found: false, message: '该账号没有找到同款商品（按原标题匹配），请确认该账号已发布同款' };
  }
}

function validateFields(input: { title: string; description: string; priceMinor: number; originalPriceMinor?: number }): ProductRepublishFields {
  const title = String(input.title ?? '').trim();
  const description = String(input.description ?? '').trim();
  if (!title) throw new ServiceError(422, 'VALIDATION_FAILED', '商品标题不能为空');
  if (title.length > TITLE_MAX_LENGTH) throw new ServiceError(422, 'VALIDATION_FAILED', `商品标题最多 ${TITLE_MAX_LENGTH} 个字`);
  if (!description) throw new ServiceError(422, 'VALIDATION_FAILED', '商品描述不能为空');
  if (description.length > 2000) throw new ServiceError(422, 'VALIDATION_FAILED', '商品描述不能超过 2000 个字');
  const priceMinor = Number(input.priceMinor);
  if (!Number.isSafeInteger(priceMinor) || priceMinor <= 0) throw new ServiceError(422, 'VALIDATION_FAILED', '售价必须大于 0');
  let originalPriceMinor: number | undefined;
  if (input.originalPriceMinor !== undefined && input.originalPriceMinor !== null) {
    originalPriceMinor = Number(input.originalPriceMinor);
    if (!Number.isSafeInteger(originalPriceMinor) || originalPriceMinor <= 0) throw new ServiceError(422, 'VALIDATION_FAILED', '原价格式不正确');
    if (originalPriceMinor <= priceMinor) throw new ServiceError(422, 'VALIDATION_FAILED', '原价需要高于售价（不想填原价请留空）');
  }
  return { title, description, priceMinor, ...(originalPriceMinor !== undefined ? { originalPriceMinor } : {}) };
}

async function downloadListingImages(snapshot: Record<string, unknown>): Promise<ProductPublishImageInput[]> {
  const entries = Array.isArray(snapshot.imageInfoDOList) ? snapshot.imageInfoDOList.map(recordOf).filter((item): item is Record<string, unknown> => Boolean(item)) : [];
  const images = entries.filter((entry) => Number(entry.type ?? 0) === 0 && String(entry.url ?? '').trim());
  const ordered = [...images.filter((entry) => asBool(entry.major)), ...images.filter((entry) => !asBool(entry.major))].slice(0, MAX_IMAGES);
  const result: ProductPublishImageInput[] = [];
  for (let index = 0; index < ordered.length; index += 1) {
    const url = String(ordered[index]!.url).trim().replace(/^http:/i, 'https:');
    let response: Response;
    try {
      response = await fetch(url, { signal: AbortSignal.timeout(15000), headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36', referer: 'https://www.goofish.com/' } });
    } catch (error) {
      throw new ServiceError(502, 'XIANYU_IMAGE_DOWNLOAD_FAILED', `下载旧商品第 ${index + 1} 张图片失败：${error instanceof Error ? error.message : '网络错误'}`);
    }
    if (!response.ok) throw new ServiceError(502, 'XIANYU_IMAGE_DOWNLOAD_FAILED', `下载旧商品第 ${index + 1} 张图片失败（HTTP ${response.status}）`);
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length === 0 || buffer.length > MAX_IMAGE_BYTES) throw new ServiceError(502, 'XIANYU_IMAGE_DOWNLOAD_FAILED', `旧商品第 ${index + 1} 张图片大小异常`);
    const headerType = (response.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
    const contentType = headerType.startsWith('image/') ? headerType : 'image/jpeg';
    const ext = contentType === 'image/png' ? 'png' : contentType === 'image/webp' ? 'webp' : contentType === 'image/gif' ? 'gif' : 'jpg';
    result.push({ filename: `xianyu-republish-${index + 1}.${ext}`, contentType, data: buffer });
  }
  return result;
}

function mapPostage(value: unknown): { mode: ProductPostageMode; minor?: number } {
  const fee = recordOf(value) ?? {};
  const postPrice = Math.max(0, Math.trunc(Number(fee.postPriceInCent ?? 0) || 0));
  if (asBool(fee.onlyTakeSelf)) return { mode: 'none' };
  if (asBool(fee.supportFreight) && asBool(fee.canFreeShipping)) return { mode: 'free' };
  if (asBool(fee.supportFreight) && String(fee.templateId ?? '').trim() === '-100') return { mode: 'distance' };
  if (asBool(fee.supportFreight) && postPrice > 0) return { mode: 'fixed', minor: postPrice };
  return { mode: 'none' };
}

function mapLocation(value: unknown): ProductPublishLocationInput | undefined {
  const addr = recordOf(value);
  if (!addr) return undefined;
  const location: ProductPublishLocationInput = {};
  const text = (key: string) => { const v = String(addr[key] ?? '').trim(); return v || undefined; };
  const province = text('prov'); if (province) location.province = province;
  const city = text('city'); if (city) location.city = city;
  const area = text('area'); if (area) location.area = area;
  const divisionId = text('divisionId'); if (divisionId) location.divisionId = divisionId;
  const poiId = text('poiId'); if (poiId) location.poiId = poiId;
  const poiName = text('poiName'); if (poiName) location.poiName = poiName;
  const aoiId = text('aoiId'); if (aoiId) location.aoiId = aoiId;
  const aoiName = text('aoiName'); if (aoiName) location.aoiName = aoiName;
  const addressType = Number(addr.addressType);
  if (Number.isFinite(addressType) && String(addr.addressType ?? '').trim() !== '') location.addressType = Math.trunc(addressType);
  const gps = text('gps');
  if (gps) {
    const [lat, lng] = gps.split(',').map((part) => Number(part.trim()));
    if (Number.isFinite(lat) && Number.isFinite(lng)) { location.latitude = lat; location.longitude = lng; }
  }
  return Object.keys(location).length > 0 ? location : undefined;
}

function evaluateOffline(response: MtopResult, itemId: string): { ok: boolean; message?: string } {
  if (!response.success) return { ok: false, message: describeFailure(response) };
  const root = recordOf(recordOf(response.response)?.data);
  const inner = recordOf(root?.data);
  const codeOk = String(root?.code ?? '').toLowerCase() === 'success';
  const list = Array.isArray(inner?.itemProcessResultList) ? inner.itemProcessResultList : [];
  for (const raw of list) {
    const item = recordOf(raw);
    if (String(item?.itemId ?? '').trim() !== itemId) continue;
    return item?.success ? { ok: true } : { ok: false, message: String(item?.errorMsg ?? item?.errorCode ?? '下架失败') };
  }
  if (codeOk) return { ok: true };
  return { ok: false, message: String(root?.msg ?? root?.code ?? '下架失败') };
}

function describeFailure(result: MtopResult): string {
  const message = (result.message ?? '').trim();
  if (/FAIL_SYS_USER_VALIDATE|RGV587/i.test(message)) return '闲鱼要求安全验证，请先到「账号管理」完成验证后重试';
  if (result.errorCode === 'CREDENTIAL_MISSING' || result.errorCode === 'SESSION_EXPIRED' || result.errorCode === 'MTOP_TOKEN_MISSING' || result.errorCode === 'MTOP_TOKEN_EXPIRED') return '闲鱼登录态已失效，请先到「账号管理」重新登录该账号';
  if (/FAIL_BIZ_BOOK_BARCODE_NOT_NULL|图书类宝贝必填ISBN码/.test(message + ' ' + (result.errorCode ?? ''))) return '闲鱼要求图书类商品必须填写 ISBN 码：系统可能把该商品识别成了图书分类，请更换标题/分类后重试，或先到闲鱼 App 发布时补填 ISBN 码';
  if (/FAIL_BIZ_STRONG_VALID_VERIFY_INFO|未签署相关认证协议/.test(message + ' ' + (result.errorCode ?? ''))) return '闲鱼要求先签署认证/服务协议：请用该账号打开闲鱼 App，手动发布一次同类商品并按提示签署协议或完成认证（如实名/人脸），完成后回到这里点「继续发布」重试';
  if (/无权限|USER_UNAUTHORIZED/i.test(message)) return '闲鱼拒绝了本次下架（无权限）';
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
