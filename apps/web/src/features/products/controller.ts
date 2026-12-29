import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createMockProductsApi, type ProductsApi } from './api';
import type { ProductDetailState, ProductDraftInput, ProductDraftPatch, ProductFilters, ProductMutationError, ProductsLoadError, ProductsQueryState, ProductVM, XianyuDetailState } from './types';
import type { ProductPublishFormValues, ProductPublishAccountOutcome } from './product-publish';
import type { ProductPublishPreviewVM } from './api';
import type { ProductEditSourceVM } from './api';
import { yuanToMinor } from './product-publish';

const defaultProductsApi = createMockProductsApi();

export function toProductsLoadError(error: unknown): ProductsLoadError {
  const status = typeof error === 'object' && error && 'status' in error ? Number((error as { status?: unknown }).status) : undefined;
  const payload = typeof error === 'object' && error && 'payload' in error ? (error as { payload?: unknown }).payload : undefined;
  const payloadError = payload && typeof payload === 'object' && 'error' in payload && (payload as { error?: unknown }).error && typeof (payload as { error?: unknown }).error === 'object'
    ? (payload as { error: { code?: unknown; details?: unknown } }).error
    : undefined;
  const remoteMessage = error instanceof Error ? error.message : '';
  const remoteCode = typeof payloadError?.code === 'string' ? payloadError.code : '';
  const detailCode = payloadError?.details && typeof payloadError.details === 'object' && !Array.isArray(payloadError.details) && typeof (payloadError.details as { errorCode?: unknown }).errorCode === 'string'
    ? String((payloadError.details as { errorCode: string }).errorCode)
    : '';
  const sliderValidation = detailCode === 'ACCOUNT_VALIDATION_REQUIRED' || remoteCode === 'ACCOUNT_VALIDATION_REQUIRED' || /FAIL_SYS_USER_VALIDATE|RGV587|X5SEC|CAPTCHA/i.test(remoteMessage);
  if (sliderValidation) {
    return { code: 'ACCOUNT_REAUTH_REQUIRED', reason: 'SLIDER_VALIDATION', message: '请先在闲鱼商品详情页完成滑块验证，再到账号管理回写验证后的最新完整 Cookie，最后重新同步详情。', retryable: false };
  }
  if (remoteCode === 'ACCOUNT_REAUTH_REQUIRED') {
    return { code: 'ACCOUNT_REAUTH_REQUIRED', reason: 'REAUTH', message: '闲鱼账号登录态已失效，请先到账号管理重新登录后再同步商品详情。', retryable: false };
  }
  if (status === 403) return { code: 'FORBIDDEN', message: '当前管理员没有读取商品的权限。', retryable: false };
  if (status === 404) return { code: 'NOT_FOUND', message: '商品接口暂不可用，请确认后端商品切片已部署。', retryable: false };
  if (error instanceof TypeError) return { code: 'NETWORK_ERROR', message: '商品服务暂时不可用，请检查连接后重试。', retryable: true };
  return { code: 'UNKNOWN', message: error instanceof Error ? error.message : '商品列表加载失败，请重试。', retryable: true };
}

export function toProductsMutationError(error: unknown): ProductMutationError {
  const status = typeof error === 'object' && error && 'status' in error ? Number((error as { status?: unknown }).status) : undefined;
  const payload = typeof error === 'object' && error && 'payload' in error ? (error as { payload?: unknown }).payload : undefined;
  const payloadError = typeof payload === 'object' && payload && 'error' in payload && typeof (payload as { error?: unknown }).error === 'object'
    ? (payload as { error: { code?: unknown; details?: unknown } }).error
    : undefined;
  const code = typeof payloadError?.code === 'string' ? payloadError.code : '';
  const detailCode = payloadError?.details && typeof payloadError.details === 'object' && !Array.isArray(payloadError.details) && typeof (payloadError.details as { errorCode?: unknown }).errorCode === 'string'
    ? String((payloadError.details as { errorCode: string }).errorCode)
    : '';
  if (status === 409 && code === 'ACCOUNT_REAUTH_REQUIRED' && detailCode === 'ACCOUNT_VALIDATION_REQUIRED') return { code: 'ACCOUNT_REAUTH_REQUIRED', reason: 'SLIDER_VALIDATION', message: '请先在闲鱼商品详情页完成滑块验证，再到账号管理回写验证后的最新完整 Cookie，最后重新同步详情。', retryable: false };
  if (status === 409 && code === 'ACCOUNT_REAUTH_REQUIRED') return { code: 'ACCOUNT_REAUTH_REQUIRED', reason: 'REAUTH', message: '闲鱼账号登录态已失效，请先重新登录账号。', retryable: false };
  if (status === 502 || code === 'XIANYU_SYNC_FAILED') return { code: 'SYNC_FAILED', message: '闲鱼商品同步失败，请稍后重试。', retryable: true };
  if (status === 403) return { code: 'FORBIDDEN', message: '当前管理员没有写入商品的权限。', retryable: false };
  if (status === 409 || code === 'PRODUCT_VERSION_CONFLICT') return { code: 'VERSION_CONFLICT', message: '商品已被其他操作更新，请保留本地草稿后重新加载。', retryable: false };
  if (status === 422) return { code: 'VALIDATION_FAILED', message: '商品字段校验失败，请检查输入。', retryable: false };
  if (error instanceof TypeError) return { code: 'NETWORK_ERROR', message: '商品服务暂时不可用，请检查连接后重试。', retryable: true };
  return { code: 'UNKNOWN', message: error instanceof Error ? error.message : '商品保存失败，请重试。', retryable: true };
}

export interface ProductsMutationState {
  phase: 'idle' | 'saving' | 'success' | 'error';
  error: ProductMutationError | null;
}

export interface ProductLifecycleOutcome {
  ok: boolean;
  okCount: number;
  failed: Array<{ productId: string; message: string }>;
  message: string;
}

export interface ProductEditOutcome {
  ok: boolean;
  okCount: number;
  results: Array<{ accountId: string; productId?: string; title?: string; ok: boolean; message?: string; newItemId?: string; newItemUrl?: string; newProductId?: string }>;
  message: string;
}

export interface ProductsController {
  filters: ProductFilters;
  setFilters: (filters: ProductFilters | ((previous: ProductFilters) => ProductFilters)) => void;
  setKeyword: (keyword: string) => void;
  reload: () => Promise<void>;
  openProduct: (productId: string) => Promise<void>;
  closeProduct: () => void;
  openXianyuDetail: (productId: string) => Promise<void>;
  syncXianyuDetail: (productId: string) => Promise<void>;
  closeXianyuDetail: () => void;
  createDraft: (input: ProductDraftInput) => Promise<ProductVM | null>;
  updateDraft: (productId: string, patch: ProductDraftPatch, configVersion: number) => Promise<ProductVM | null>;
  updateKnowledgeBase: (product: ProductVM, knowledgeBase: string) => Promise<ProductVM | null>;
  setAutoReplyEnabled: (product: ProductVM, autoReplyEnabled: boolean) => Promise<ProductVM | null>;
  generateKnowledgeBaseFromConversations: (product: ProductVM) => Promise<import('./api').ProductKnowledgeBaseActionVM | null>;
  optimizeKnowledgeBase: (product: ProductVM) => Promise<import('./api').ProductKnowledgeBaseActionVM | null>;
  publishProduct: (values: ProductPublishFormValues, accountIds?: string[]) => Promise<ProductPublishAccountOutcome[]>;
  offlineProducts: (accountId: string, productIds: string[]) => Promise<ProductLifecycleOutcome>;
  deleteProducts: (accountId: string, productIds: string[]) => Promise<ProductLifecycleOutcome>;
  polishProducts: (accountId: string, productIds: string[]) => Promise<ProductLifecycleOutcome>;
  polishAllProducts: () => Promise<ProductLifecycleOutcome>;
  editProduct: (product: ProductVM, input: { title: string; description: string; priceMinor: number; originalPriceMinor?: number; syncAccountIds: string[] }) => Promise<ProductEditOutcome>;
  republishProduct: (product: ProductVM, input: { title: string; description: string; priceMinor: number; originalPriceMinor?: number; syncAccountIds: string[]; images?: File[] }) => Promise<ProductEditOutcome>;
  prepareEditProduct: (product: ProductVM) => Promise<{ ok: boolean; source?: ProductEditSourceVM; message?: string }>;
  previewProduct: (values: Pick<ProductPublishFormValues, 'accountId' | 'title' | 'description' | 'attachments'>) => Promise<ProductPublishPreviewVM>;
  optimizeDescription: (input: { accountId: string; title: string; description: string }) => Promise<string>;
  syncFromXianyu: (accountId: string) => Promise<boolean>;
  syncFromXianyuAccounts: (accountIds: string[]) => Promise<boolean>;
  syncError: ProductMutationError | null;
  clearMutation: () => void;
  state: ProductsQueryState;
  detail: ProductDetailState;
  xianyuDetail: XianyuDetailState;
  mutation: ProductsMutationState;
}

export function useProductsController(options: { api?: ProductsApi; initialFilters?: ProductFilters } = {}): ProductsController {
  const productsApi = options.api ?? defaultProductsApi;
  const [filters, setFilters] = useState<ProductFilters>({ page: 1, pageSize: 20, sortBy: 'xianyuOrder', sortOrder: 'asc', ...options.initialFilters });
  const [state, setState] = useState<ProductsQueryState>({ phase: 'idle', data: null, error: null });
  const [detail, setDetail] = useState<ProductDetailState>({ phase: 'idle', data: null, error: null });
  const [xianyuDetail, setXianyuDetail] = useState<XianyuDetailState>({ phase: 'idle', data: null, error: null });
  const [mutation, setMutation] = useState<ProductsMutationState>({ phase: 'idle', error: null });
  const [syncError, setSyncError] = useState<ProductMutationError | null>(null);
  const requestId = useRef(0);
  const detailRequestId = useRef(0);
  const xianyuDetailRequestId = useRef(0);
  const filtersKey = useMemo(() => JSON.stringify(filters), [filters]);

  const reload = useCallback(async () => {
    const currentRequest = ++requestId.current;
    setState((previous) => ({ ...previous, phase: 'loading', error: null }));
    try {
      const data = await productsApi.list(filters);
      if (currentRequest !== requestId.current) return;
      setState({ phase: data.items.length === 0 ? 'empty' : 'success', data, error: null });
    } catch (error) {
      if (currentRequest !== requestId.current) return;
      const normalized = toProductsLoadError(error);
      setState({ phase: normalized.code === 'FORBIDDEN' ? 'forbidden' : 'error', data: null, error: normalized });
    }
  }, [filters, productsApi]);

  useEffect(() => { void reload(); }, [filtersKey, reload]);

  const openProduct = useCallback(async (productId: string) => {
    const currentRequest = ++detailRequestId.current;
    setDetail({ phase: 'loading', productId, data: null, error: null });
    try {
      const data = await productsApi.getDetail(productId);
      if (currentRequest !== detailRequestId.current) return;
      setDetail({ phase: 'success', productId, data, error: null });
    } catch (error) {
      if (currentRequest !== detailRequestId.current) return;
      const normalized = toProductsLoadError(error);
      setDetail({ phase: normalized.code === 'FORBIDDEN' ? 'forbidden' : 'error', productId, data: null, error: normalized });
    }
  }, [productsApi]);

  const closeProduct = useCallback(() => { detailRequestId.current += 1; setDetail({ phase: 'idle', data: null, error: null }); }, []);
  const openXianyuDetail = useCallback(async (productId: string) => {
    const currentRequest = ++xianyuDetailRequestId.current;
    setXianyuDetail({ phase: 'loading', loadingMode: 'read', productId, data: null, error: null });
    try {
      // GET reads the persisted snapshot; the backend only fetches live data when
      // no snapshot exists yet.
      const data = await productsApi.getXianyuDetail(productId);
      if (currentRequest !== xianyuDetailRequestId.current) return;
      setXianyuDetail({ phase: 'success', productId, data, error: null });
    } catch (error) {
      if (currentRequest !== xianyuDetailRequestId.current) return;
      const normalized = toProductsLoadError(error);
      setXianyuDetail({ phase: normalized.code === 'FORBIDDEN' ? 'forbidden' : 'error', productId, data: null, error: normalized });
    }
  }, [productsApi]);
  const syncXianyuDetail = useCallback(async (productId: string) => {
    const currentRequest = ++xianyuDetailRequestId.current;
    setXianyuDetail({ phase: 'loading', loadingMode: 'sync', productId, data: null, error: null });
    try {
      const data = await productsApi.syncXianyuDetail(productId);
      if (currentRequest !== xianyuDetailRequestId.current) return;
      setXianyuDetail({ phase: 'success', productId, data, error: null });
    } catch (error) {
      if (currentRequest !== xianyuDetailRequestId.current) return;
      const normalized = toProductsLoadError(error);
      setXianyuDetail({ phase: normalized.code === 'FORBIDDEN' ? 'forbidden' : 'error', productId, data: null, error: normalized });
    }
  }, [productsApi]);
  const closeXianyuDetail = useCallback(() => { xianyuDetailRequestId.current += 1; setXianyuDetail({ phase: 'idle', data: null, error: null }); }, []);
  const setKeyword = useCallback((keyword: string) => { setFilters((previous) => ({ ...previous, keyword, page: 1 })); }, []);

  const createDraft = useCallback(async (input: ProductDraftInput) => {
    setMutation({ phase: 'saving', error: null });
    try {
      const product = await productsApi.createDraft(input);
      setMutation({ phase: 'success', error: null });
      await reload();
      return product;
    } catch (error) {
      setMutation({ phase: 'error', error: toProductsMutationError(error) });
      return null;
    }
  }, [productsApi, reload]);
  const publishProduct = useCallback(async (values: ProductPublishFormValues, accountIds?: string[]): Promise<ProductPublishAccountOutcome[]> => {
    setMutation({ phase: 'saving', error: null });
    const primaryAccountId = values.accountId.trim();
    const requested = (accountIds && accountIds.length ? accountIds : [primaryAccountId]).map((id) => id.trim()).filter(Boolean);
    const targets = [...new Set(requested)];
    const outcomes: ProductPublishAccountOutcome[] = [];
    for (const accountId of targets) {
      try {
        const result = await productsApi.publishProduct({
          accountId,
          title: values.title.trim(),
          description: values.description.trim(),
          categoryCode: values.categoryCode.trim() || undefined,
          priceMinor: yuanToMinor(values.priceYuan) ?? 0,
          originalPriceMinor: yuanToMinor(values.originalPriceYuan),
          postageMode: values.postageMode,
          postageMinor: yuanToMinor(values.postageYuan),
          location: values.locationAddress ?? (values.location.trim() || undefined),
          // Official spec overrides were picked from the current account's preview; other accounts use their own recommendation.
          specOverrides: accountId === primaryAccountId ? values.specOverrides : undefined,
          attachments: values.attachments,
        });
        const ok = Boolean(result.product.externalProductRef || result.itemId);
        outcomes.push({ accountId, ok, message: ok ? undefined : '闲鱼未返回商品 ID' });
      } catch (error) {
        const rawMessage = error instanceof Error && error.message ? error.message : toProductsMutationError(error).message;
        outcomes.push({ accountId, ok: false, message: /account scope required/i.test(rawMessage) ? '当前管理员无权操作该账号' : rawMessage });
      }
    }
    const failed = outcomes.filter((outcome) => !outcome.ok);
    if (failed.length === 0) setMutation({ phase: 'success', error: null });
    else setMutation({ phase: 'error', error: { code: 'UNKNOWN', message: failed[0]?.message || '发布失败', retryable: true } });
    await reload();
    return outcomes;
  }, [productsApi, reload]);
  const runProductLifecycle = useCallback(async (action: 'offline' | 'delete' | 'polish', accountIdInput: string, productIds: string[]): Promise<ProductLifecycleOutcome> => {
    const accountId = (accountIdInput || filters.accountId || '').trim();
    const verb = action === 'offline' ? '下架' : action === 'delete' ? '删除' : '擦亮';
    if (!accountId) {
      const message = '缺少当前账号上下文，请先选择账号。';
      setMutation({ phase: 'error', error: { code: 'VALIDATION_FAILED', message, retryable: false } });
      return { ok: false, okCount: 0, failed: productIds.map((productId) => ({ productId, message })), message };
    }
    if (productIds.length === 0) return { ok: false, okCount: 0, failed: [], message: '请先选择要操作的商品。' };
    setMutation({ phase: 'saving', error: null });
    try {
      const request = { accountId, productIds };
      const result = action === 'offline' ? await productsApi.offlineProducts(request) : action === 'delete' ? await productsApi.deleteProducts(request) : await productsApi.polishProducts(request);
      const failed = result.results.filter((item) => !item.ok);
      const okCount = result.results.length - failed.length;
      await reload();
      if (failed.length > 0) {
        const message = `${failed.map((item) => item.message || '未知原因').join('；')}${okCount > 0 ? `（已成功${verb} ${okCount} 件）` : ''}`;
        setMutation({ phase: 'error', error: { code: 'UNKNOWN', message, retryable: true } });
        return { ok: false, okCount, failed: failed.map((item) => ({ productId: item.productId, message: item.message || '未知原因' })), message };
      }
      setMutation({ phase: 'success', error: null });
      return { ok: true, okCount, failed: [], message: action === 'polish' && okCount > 1 ? `已擦亮 ${okCount} 件商品（含其他账号同款）` : `已${verb} ${okCount} 件商品` };
    } catch (error) {
      const rawMessage = error instanceof Error && error.message ? error.message : toProductsMutationError(error).message;
      const message = `${verb}失败：${rawMessage}`;
      setMutation({ phase: 'error', error: { code: 'UNKNOWN', message: rawMessage, retryable: true } });
      return { ok: false, okCount: 0, failed: productIds.map((productId) => ({ productId, message: rawMessage })), message };
    }
  }, [productsApi, reload, filters.accountId]);
  const offlineProducts = useCallback((accountId: string, productIds: string[]) => runProductLifecycle('offline', accountId, productIds), [runProductLifecycle]);
  const deleteProducts = useCallback((accountId: string, productIds: string[]) => runProductLifecycle('delete', accountId, productIds), [runProductLifecycle]);
  const polishProducts = useCallback((accountId: string, productIds: string[]) => runProductLifecycle('polish', accountId, productIds), [runProductLifecycle]);
  const polishAllProducts = useCallback(async (): Promise<ProductLifecycleOutcome> => {
    setMutation({ phase: 'saving', error: null });
    try {
      const result = await productsApi.polishAllProducts();
      const failed = result.results.filter((item) => !item.ok);
      const okCount = result.results.length - failed.length;
      await reload();
      if (result.results.length === 0) { setMutation({ phase: 'success', error: null }); return { ok: true, okCount: 0, failed: [], message: '没有可擦亮的在售商品' }; }
      if (failed.length > 0) {
        const reasons = failed.slice(0, 5).map((item) => item.message || '未知原因').join('；');
        const message = `已擦亮 ${okCount} 件，失败 ${failed.length} 件：${reasons}${failed.length > 5 ? ' …' : ''}`;
        setMutation({ phase: 'error', error: { code: 'UNKNOWN', message, retryable: true } });
        return { ok: false, okCount, failed: failed.map((item) => ({ productId: item.productId, message: item.message || '未知原因' })), message };
      }
      setMutation({ phase: 'success', error: null });
      return { ok: true, okCount, failed: [], message: `已一键擦亮 ${okCount} 件在售商品` };
    } catch (error) {
      const rawMessage = error instanceof Error && error.message ? error.message : toProductsMutationError(error).message;
      const message = `一键擦亮失败：${rawMessage}`;
      setMutation({ phase: 'error', error: { code: 'UNKNOWN', message: rawMessage, retryable: true } });
      return { ok: false, okCount: 0, failed: [], message };
    }
  }, [productsApi, reload]);
  const editProduct = useCallback(async (product: ProductVM, input: { title: string; description: string; priceMinor: number; originalPriceMinor?: number; syncAccountIds: string[] }): Promise<ProductEditOutcome> => {
    setMutation({ phase: 'saving', error: null });
    try {
      const result = await productsApi.editProduct({
        accountId: product.accountId, productId: product.id, title: input.title, description: input.description,
        priceMinor: input.priceMinor, originalPriceMinor: input.originalPriceMinor, syncAccountIds: input.syncAccountIds,
      });
      const failed = result.results.filter((item) => !item.ok);
      const okCount = result.results.length - failed.length;
      await reload();
      if (failed.length > 0) {
        const message = `${failed.map((item) => item.message || '未知原因').join('；')}${okCount > 0 ? `（已更新 ${okCount} 个账号）` : ''}`;
        setMutation({ phase: 'error', error: { code: 'UNKNOWN', message, retryable: true } });
        return { ok: false, okCount, results: result.results, message };
      }
      setMutation({ phase: 'success', error: null });
      return { ok: true, okCount, results: result.results, message: `已更新 ${okCount} 个账号的商品` };
    } catch (error) {
      const rawMessage = error instanceof Error && error.message ? error.message : toProductsMutationError(error).message;
      const message = `更新失败：${rawMessage}`;
      setMutation({ phase: 'error', error: { code: 'UNKNOWN', message: rawMessage, retryable: true } });
      return { ok: false, okCount: 0, results: [{ accountId: product.accountId, productId: product.id, ok: false, message: rawMessage }], message };
    }
  }, [productsApi, reload]);
  const republishProduct = useCallback(async (product: ProductVM, input: { title: string; description: string; priceMinor: number; originalPriceMinor?: number; syncAccountIds: string[]; images?: File[] }): Promise<ProductEditOutcome> => {
    setMutation({ phase: 'saving', error: null });
    try {
      const result = await productsApi.republishProduct({
        accountId: product.accountId, productId: product.id, title: input.title, description: input.description,
        priceMinor: input.priceMinor, originalPriceMinor: input.originalPriceMinor, syncAccountIds: input.syncAccountIds, images: input.images,
      });
      const failed = result.results.filter((item) => !item.ok);
      const okCount = result.results.length - failed.length;
      await reload();
      if (failed.length > 0) {
        const message = `${failed.map((item) => item.message || '未知原因').join('；')}${okCount > 0 ? `（已重新发布 ${okCount} 个账号）` : ''}`;
        setMutation({ phase: 'error', error: { code: 'UNKNOWN', message, retryable: true } });
        return { ok: false, okCount, results: result.results, message };
      }
      setMutation({ phase: 'success', error: null });
      return { ok: true, okCount, results: result.results, message: `已在 ${okCount} 个账号重新发布` };
    } catch (error) {
      const rawMessage = error instanceof Error && error.message ? error.message : toProductsMutationError(error).message;
      const message = `重新发布失败：${rawMessage}`;
      setMutation({ phase: 'error', error: { code: 'UNKNOWN', message: rawMessage, retryable: true } });
      return { ok: false, okCount: 0, results: [{ accountId: product.accountId, productId: product.id, ok: false, message: rawMessage }], message };
    }
  }, [productsApi, reload]);
  const prepareEditProduct = useCallback(async (product: ProductVM): Promise<{ ok: boolean; source?: ProductEditSourceVM; message?: string }> => {
    try {
      const source = await productsApi.prepareEdit({ accountId: product.accountId, productId: product.id });
      return { ok: true, source };
    } catch (error) {
      const message = error instanceof Error && error.message ? error.message : toProductsMutationError(error).message;
      return { ok: false, message };
    }
  }, [productsApi]);
  const previewProduct = useCallback(async (values: Pick<ProductPublishFormValues, 'accountId' | 'title' | 'description' | 'attachments'>) => productsApi.previewProduct({ accountId: values.accountId.trim(), title: values.title.trim(), description: values.description.trim(), attachments: values.attachments }), [productsApi]);
  const optimizeDescription = useCallback(async (input: { accountId: string; title: string; description: string }) => {
    try {
      const result = await productsApi.optimizeDescription(input);
      setMutation({ phase: 'idle', error: null });
      return result.description;
    } catch (error) {
      setMutation({ phase: 'error', error: toProductsMutationError(error) });
      return input.description;
    }
  }, [productsApi]);

  const updateDraft = useCallback(async (productId: string, patch: ProductDraftPatch, configVersion: number) => {
    setMutation({ phase: 'saving', error: null });
    try {
      const product = await productsApi.updateDraft(productId, patch, { configVersion });
      setMutation({ phase: 'success', error: null });
      await reload();
      setDetail({ phase: 'success', productId, data: product, error: null });
      return product;
    } catch (error) {
      const normalized = toProductsMutationError(error);
      if (normalized.code === 'VERSION_CONFLICT') {
        try { normalized.conflict = { server: await productsApi.getDetail(productId), local: patch }; } catch { normalized.conflict = { local: patch }; }
      }
      setMutation({ phase: 'error', error: normalized });
      return null;
    }
  }, [productsApi, reload]);
  const updateKnowledgeBase = useCallback(async (product: NonNullable<ProductDetailState['data']>, knowledgeBase: string) => {
    setMutation({ phase: 'saving', error: null });
    try {
      const updated = await productsApi.updateKnowledgeBase(product.id, {
        accountId: product.accountId,
        knowledgeBase: knowledgeBase.trim() || null,
        configVersion: product.configVersion,
      });
      setMutation({ phase: 'success', error: null });
      await reload();
      return updated;
    } catch (error) {
      const normalized = toProductsMutationError(error);
      if (normalized.code === 'VERSION_CONFLICT') {
        try { normalized.conflict = { server: await productsApi.getDetail(product.id), local: { knowledgeBase } }; } catch { normalized.conflict = { local: { knowledgeBase } }; }
      }
      setMutation({ phase: 'error', error: normalized });
      return null;
    }
  }, [productsApi, reload]);
  const setAutoReplyEnabled = useCallback(async (product: ProductVM, autoReplyEnabled: boolean) => {
    setMutation({ phase: 'saving', error: null });
    try {
      const updated = await productsApi.setAutoReplyEnabled(product.id, {
        accountId: product.accountId,
        autoReplyEnabled,
        configVersion: product.configVersion,
      });
      setMutation({ phase: 'success', error: null });
      setState((previous) => previous.data ? { ...previous, data: { ...previous.data, items: previous.data.items.map((item) => item.id === updated.id ? updated : item) } } : previous);
      setDetail((previous) => previous.data?.id === updated.id ? { ...previous, data: updated } : previous);
      return updated;
    } catch (error) {
      const normalized = toProductsMutationError(error);
      if (normalized.code === 'VERSION_CONFLICT') {
        try { normalized.conflict = { server: await productsApi.getDetail(product.id), local: { autoReplyEnabled } }; } catch { normalized.conflict = { local: { autoReplyEnabled } }; }
      }
      setMutation({ phase: 'error', error: normalized });
      return null;
    }
  }, [productsApi]);
  const generateKnowledgeBaseFromConversations = useCallback(async (product: ProductVM) => {
    setMutation({ phase: 'saving', error: null });
    try {
      const result = await productsApi.generateKnowledgeBaseFromConversations(product.id, { accountId: product.accountId, configVersion: product.configVersion });
      setMutation({ phase: 'success', error: null });
      await reload();
      return result;
    } catch (error) {
      const normalized = toProductsMutationError(error);
      if (normalized.code === 'VERSION_CONFLICT') {
        try { normalized.conflict = { server: await productsApi.getDetail(product.id), local: { knowledgeBase: product.knowledgeBase ?? '' } }; } catch { normalized.conflict = { local: { knowledgeBase: product.knowledgeBase ?? '' } }; }
      }
      setMutation({ phase: 'error', error: normalized });
      return null;
    }
  }, [productsApi, reload]);
  const optimizeKnowledgeBase = useCallback(async (product: ProductVM) => {
    setMutation({ phase: 'saving', error: null });
    try {
      const result = await productsApi.optimizeKnowledgeBase(product.id, { accountId: product.accountId, configVersion: product.configVersion });
      setMutation({ phase: 'success', error: null });
      await reload();
      return result;
    } catch (error) {
      const normalized = toProductsMutationError(error);
      if (normalized.code === 'VERSION_CONFLICT') {
        try { normalized.conflict = { server: await productsApi.getDetail(product.id), local: { knowledgeBase: product.knowledgeBase ?? '' } }; } catch { normalized.conflict = { local: { knowledgeBase: product.knowledgeBase ?? '' } }; }
      }
      setMutation({ phase: 'error', error: normalized });
      return null;
    }
  }, [productsApi, reload]);
  const syncFromXianyuAccounts = useCallback(async (accountIds: string[]) => {
    const ids = [...new Set((accountIds || []).map((id) => String(id ?? '').trim()).filter(Boolean))];
    if (ids.length === 0) return false;
    setSyncError(null);
    setMutation({ phase: 'saving', error: null });
    const failures: Array<{ accountId: string; message: string }> = [];
    for (const accountId of ids) {
      try { await productsApi.syncFromXianyu(accountId); } catch (error) { const normalized = toProductsMutationError(error); failures.push({ accountId, message: normalized.message }); }
    }
    await reload();
    if (failures.length > 0) {
      const message = `${failures.length} 个账号同步失败：${failures.slice(0, 3).map((item) => item.message).join('；')}`;
      const normalized = { code: 'UNKNOWN' as const, message, retryable: true };
      setSyncError(normalized);
      setMutation({ phase: 'error', error: normalized });
      return false;
    }
    setMutation({ phase: 'success', error: null });
    return true;
  }, [productsApi, reload]);
  const syncFromXianyu = useCallback(async (accountId: string) => syncFromXianyuAccounts([accountId]), [syncFromXianyuAccounts]);
  const clearMutation = useCallback(() => setMutation({ phase: 'idle', error: null }), []);

  return { filters, setFilters, setKeyword, reload, openProduct, closeProduct, openXianyuDetail, syncXianyuDetail, closeXianyuDetail, createDraft, updateDraft, updateKnowledgeBase, setAutoReplyEnabled, generateKnowledgeBaseFromConversations, optimizeKnowledgeBase, publishProduct, offlineProducts, deleteProducts, polishProducts, polishAllProducts, editProduct, republishProduct, prepareEditProduct, previewProduct, optimizeDescription, syncFromXianyu, syncFromXianyuAccounts, syncError, clearMutation, state, detail, xianyuDetail, mutation };
}
