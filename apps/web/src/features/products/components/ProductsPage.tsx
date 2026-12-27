import { AccountContextState } from '../../../app/AccountContextState';
import { useEffect, useMemo, useState, useRef } from 'react';
import type { AccountsApi } from '../../accounts/api';
import { useAccountContext } from '../../../app/account-context';
import { createMockProductsApi, type ProductsApi } from '../api';
import { resolveRuntimeApi } from '../../../api/runtime';
import { useProductsController } from '../controller';
import { ProductDetailPanel } from './ProductDetailPanel';
import { ProductDrawer } from './ProductDrawer';
import { ProductEditSyncDialog } from './ProductEditSyncDialog';
import { ProductGroupsDialog } from './ProductGroupsDialog';
import { ScheduledTasksDialog } from './ScheduledTasksDialog';
import { listScheduledPublishes, removeScheduledPublish, SCHEDULED_PUBLISH_EVENT, type ScheduledPublishTask } from '../scheduled-publish';
import type { ProductGroupVM } from '../api';
import { ProductListStateView } from './ProductStateView';
import type { ProductVM } from '../types';
import { ProductTable } from './ProductTable';
import { ProductToolbar } from './ProductToolbar';
import { ProductKnowledgeBaseModal } from './ProductKnowledgeBaseModal';
import { XianyuDetailDrawer } from './XianyuDetailDrawer';
import { buildAccountsReauthorizePath } from '../../accounts/reauthorize-intent';
import { createMockProductAutomationApi, type ProductAutomationApi } from '../../product-automation/api';
import { useProductAutomationController } from '../../product-automation/controller';
import { AutomationDrawer } from '../../product-automation/components/AutomationDrawer';
import { BatchAutomationDialog } from '../../product-automation/components/BatchAutomationDialog';
import type { ProductAutomationConfig } from '../../product-automation/types';
import { Toast } from '../../../shared/ui/Toast';
import { useErrorToast } from '../../../shared/ui/useErrorToast';
import './products.css';
import '../../coupons/components/coupons.css';
import '../../product-automation/product-automation.css';

export interface ProductsPageProps { api?: ProductsApi; accountsApi?: AccountsApi; automationApi?: ProductAutomationApi; }

export function ProductsPage(props: ProductsPageProps) {
  const { currentAccountId, accountsLoading, accountsError } = useAccountContext();
  if (accountsLoading || accountsError || !currentAccountId) return <AccountContextState />;
  return <AccountProductsPage key={currentAccountId} {...props} accountId={currentAccountId} />;
}

function AccountProductsPage({ api: providedApi, automationApi: providedAutomationApi, accountId }: ProductsPageProps & { accountId: string }) {
  const api = useMemo(() => resolveRuntimeApi(providedApi, createMockProductsApi, 'PRODUCTS_API_NOT_PROVIDED'), [providedApi]);
  const automationApi = useMemo(() => resolveRuntimeApi(providedAutomationApi, createMockProductAutomationApi, 'PRODUCT_AUTOMATION_API_NOT_PROVIDED'), [providedAutomationApi]);
  const { currentAccount, accounts, accountsLoading, accountsError } = useAccountContext();
  const currentAccountId = accountId;
  const scopedAccountId = accountId;
  const publishAccounts = useMemo(() => accounts.filter((account) => account.enabled !== false && account.status !== 'disabled').map((account) => ({
    id: account.id,
    displayName: account.displayName || account.sellerRef || account.id,
    hint: account.status === 'connected' ? '在线'
      : account.status === 'degraded' ? '连接不稳定'
      : account.status === 'expired' ? '登录已过期，需重新登录'
      : account.status === 'verification_required' ? '需要完成验证'
      : account.status === 'pending' ? '待登录'
      : account.status === 'disconnected' ? '离线' : '',
  })), [accounts]);
  const controller = useProductsController({ api, initialFilters: { accountId: scopedAccountId, sortBy: 'xianyuOrder', sortOrder: 'asc' } });
  const [listAccountId, setListAccountId] = useState<string | undefined>(scopedAccountId);
  const scopeInitializedRef = useRef(false);
  // With several bound accounts, show all accounts' products by default instead of only the current account.
  useEffect(() => {
    if (scopeInitializedRef.current || accountsLoading) return;
    scopeInitializedRef.current = true;
    if (accounts.length > 1) {
      setListAccountId(undefined);
      controller.setFilters((previous) => ({ ...previous, accountId: undefined, page: 1 }));
    }
  }, [accountsLoading, accounts.length, controller]);
  const accountNames = useMemo(() => Object.fromEntries(accounts.map((account) => [account.id, account.displayName || account.sellerRef || account.id])), [accounts]);
  function changeAccountScope(value: string) {
    const next = value === '__all__' ? undefined : value;
    scopeInitializedRef.current = true;
    setListAccountId(next);
    setSelectedProductIds([]);
    closeSecondaryOverlays();
    controller.closeProduct();
    controller.closeXianyuDetail();
    controller.setFilters((previous) => ({ ...previous, accountId: next, page: 1 }));
    // Switching to another account auto-syncs its listings so its products appear without a manual sync click.
    const targetAccount = next ? accounts.find((account) => account.id === next) : undefined;
    if (targetAccount && targetAccount.enabled !== false && targetAccount.status !== 'disabled' && targetAccount.status !== 'expired') {
      void controller.syncFromXianyu(next as string).then((ok) => { if (!ok) setSyncToast('该账号同步闲鱼失败，请检查登录状态后重试'); });
    }
  }
  const [drawer, setDrawer] = useState<{ mode: 'create' | 'edit'; product?: NonNullable<typeof controller.detail.data> } | null>(null);
  const [selectedProductIds, setSelectedProductIds] = useState<string[]>([]);
  const [automationProductId, setAutomationProductId] = useState<string | undefined>();
  const [knowledgeBaseProductId, setKnowledgeBaseProductId] = useState<string | undefined>();
  const [automationDrafts, setAutomationDrafts] = useState<Record<string, ProductAutomationConfig>>({});
  const [batchOpen, setBatchOpen] = useState(false);
  const [automationNotice, setAutomationNotice] = useState<string | null>(null);
  const [automationErrorToast, setAutomationErrorToast] = useState<string | null>(null);
  const [syncToast, setSyncToast] = useState<string | null>(null);
  const [lifecycleConfirm, setLifecycleConfirm] = useState<{ action: 'offline' | 'delete'; product: ProductVM } | null>(null);
  const [lifecycleToast, setLifecycleToast] = useState<{ message: string; tone: 'success' | 'error' } | null>(null);
  const [editSyncProduct, setEditSyncProduct] = useState<ProductVM | null>(null);
  const [groupsOpen, setGroupsOpen] = useState(false);
  const [scheduledOpen, setScheduledOpen] = useState(false);
  const [polishAllConfirm, setPolishAllConfirm] = useState(false);
  const [polishAllBusy, setPolishAllBusy] = useState(false);
  async function confirmPolishAll() { setPolishAllBusy(true); try { const outcome = await controller.polishAllProducts(); setLifecycleToast({ message: outcome.message, tone: outcome.ok ? 'success' : 'error' }); setPolishAllConfirm(false); } finally { setPolishAllBusy(false); } }
  const [scheduledTasks, setScheduledTasks] = useState<ScheduledPublishTask[]>([]);
  const refreshScheduledTasks = () => { void listScheduledPublishes().then(setScheduledTasks).catch(() => setScheduledTasks([])); };
  useEffect(() => {
    const open = () => { refreshScheduledTasks(); setScheduledOpen(true); };
    const changed = () => refreshScheduledTasks();
    window.addEventListener('xianyu-open-scheduled-tasks', open);
    window.addEventListener(SCHEDULED_PUBLISH_EVENT, changed);
    return () => { window.removeEventListener('xianyu-open-scheduled-tasks', open); window.removeEventListener(SCHEDULED_PUBLISH_EVENT, changed); };
  }, []);
  async function cancelScheduledTask(id: string) { await removeScheduledPublish(id).catch(() => undefined); refreshScheduledTasks(); }
  const [productGroups, setProductGroups] = useState<ProductGroupVM[]>([]);
  const [groupBusy, setGroupBusy] = useState(false);
  const [groupMessage, setGroupMessage] = useState('');
  const [republishProduct, setRepublishProduct] = useState<ProductVM | null>(null);
  const [autoReplyPendingId, setAutoReplyPendingId] = useState<string | undefined>();
  const [automationSummaries, setAutomationSummaries] = useState<Record<string, { label: string; detail: string; tone: 'ok' | 'warn' | 'muted' }>>({});
  useErrorToast(controller.mutation.error?.message ?? null, `products-mutation-${accountId}`);
  const { setFilters } = controller;
  const automationController = useProductAutomationController({ api: automationApi, accountId: currentAccountId ?? undefined, productId: automationProductId });

  useEffect(() => {
    if (!lifecycleToast) return;
    const timeout = window.setTimeout(() => setLifecycleToast(null), 6000);
    return () => window.clearTimeout(timeout);
  }, [lifecycleToast]);

  async function loadGroups() {
    try { setProductGroups(await api.listProductGroups()); } catch { setGroupMessage('读取同款分组失败，请稍后重试'); }
  }
  async function createGroup(name: string) {
    if (selectedProductIds.length === 0) { setGroupMessage('请先勾选要加入分组的商品'); return; }
    setGroupBusy(true); setGroupMessage('');
    try { await api.createProductGroup({ name, productIds: selectedProductIds }); setGroupMessage(`已创建分组「${name}」（${selectedProductIds.length} 件商品）`); await loadGroups(); }
    catch (error) { setGroupMessage('创建分组失败：' + (error instanceof Error ? error.message : '未知错误')); }
    finally { setGroupBusy(false); }
  }
  async function deleteGroup(groupId: string) {
    setGroupBusy(true); setGroupMessage('');
    try { await api.deleteProductGroup(groupId); setGroupMessage('分组已删除'); await loadGroups(); }
    catch (error) { setGroupMessage('删除分组失败：' + (error instanceof Error ? error.message : '未知错误')); }
    finally { setGroupBusy(false); }
  }
  function openGroups() { setGroupsOpen(true); setGroupMessage(''); void loadGroups(); }

  async function confirmLifecycleAction() {
    if (!lifecycleConfirm) return;
    const { action, product } = lifecycleConfirm;
    setLifecycleConfirm(null);
    const outcome = action === 'offline' ? await controller.offlineProducts(product.accountId, [product.id]) : await controller.deleteProducts(product.accountId, [product.id]);
    setLifecycleToast({ message: outcome.message, tone: outcome.ok ? 'success' : 'error' });
    if (outcome.ok) setSelectedProductIds((previous) => previous.filter((id) => id !== product.id));
  }

  useEffect(() => {
    if (!controller.syncError) return;
    setSyncToast(controller.syncError.message);
    const timeout = window.setTimeout(() => setSyncToast(null), 5000);
    return () => window.clearTimeout(timeout);
  }, [controller.syncError]);

  useEffect(() => {
    if (!automationController.error) {
      setAutomationErrorToast(null);
      return;
    }
    setAutomationErrorToast(automationController.error);
    const timeout = window.setTimeout(() => setAutomationErrorToast(null), 5000);
    return () => window.clearTimeout(timeout);
  }, [automationController.error]);

  useEffect(() => {
    setFilters((previous) => previous.accountId === scopedAccountId ? previous : { ...previous, accountId: scopedAccountId, page: 1 });
    setListAccountId(scopedAccountId);
    setDrawer(null);
    setAutomationProductId(undefined);
    setKnowledgeBaseProductId(undefined);
    setAutomationDrafts({});
    setSelectedProductIds([]);
  }, [scopedAccountId, setFilters]);

  const products = useMemo(() => controller.state.data?.items ?? [], [controller.state.data?.items]);
  const pageData = controller.state.data;
  const contextMissing = !accountsLoading && !accountsError && !currentAccountId;

  useEffect(() => {
    let cancelled = false;
    if (!currentAccountId || products.length === 0) {
      setAutomationSummaries({});
      return () => { cancelled = true; };
    }
    void Promise.all(products.map(async (product) => {
      try {
        const config = await automationApi.getConfig(product.id);
        const enabled = [config.delivery, config.reprice, config.gift, config.review].filter((rule) => rule.enabled).length;
        const detail = enabled ? `${config.delivery.enabled ? '发货 ✓' : '发货 —'}　${config.reprice.enabled ? '改价 ✓' : '改价 —'}　${config.gift.enabled ? '赠品 ✓' : '赠品 —'}　${config.review.enabled ? `求评 ${config.review.reviewInitialMinutes ?? 72 * 60}分钟/${config.review.reviewMaxCount ?? 1}次` : '求评 —'}` : '';
        return [product.id, { label: enabled ? `${enabled}/4 已启用` : '未配置', detail, tone: enabled > 0 ? 'ok' : 'muted' }] as const;
      } catch {
        return [product.id, { label: '读取失败', detail: '自动化配置暂不可用', tone: 'warn' }] as const;
      }
    })).then((entries) => { if (!cancelled) setAutomationSummaries(Object.fromEntries(entries)); });
    return () => { cancelled = true; };
  }, [automationApi, currentAccountId, products]);

  const closeSecondaryOverlays = () => {
    setDrawer(null);
    setAutomationProductId(undefined);
    setKnowledgeBaseProductId(undefined);
    setBatchOpen(false);
  };
  const openProduct = (productId: string) => {
    closeSecondaryOverlays();
    controller.closeXianyuDetail();
    void controller.openProduct(productId);
  };
  const openXianyuDetail = (productId: string) => {
    closeSecondaryOverlays();
    controller.closeProduct();
    void controller.openXianyuDetail(productId);
  };
  const openKnowledgeBase = (productId: string) => {
    closeSecondaryOverlays();
    controller.closeProduct();
    controller.closeXianyuDetail();
    controller.clearMutation();
    setKnowledgeBaseProductId(productId);
  };
  const openProductEditor = (nextDrawer: { mode: 'create' | 'edit'; product?: NonNullable<typeof controller.detail.data> }) => {
    closeSecondaryOverlays();
    controller.closeProduct();
    controller.closeXianyuDetail();
    controller.clearMutation();
    setDrawer(nextDrawer);
  };
  const openAutomation = (productId: string) => {
    closeSecondaryOverlays();
    controller.closeProduct();
    controller.closeXianyuDetail();
    setAutomationProductId(productId);
  };
  const openBatchAutomation = () => {
    closeSecondaryOverlays();
    controller.closeProduct();
    controller.closeXianyuDetail();
    setBatchOpen(true);
  };

  return (
    <section className="page-stack products-domain" data-products-domain>
      <article className="card panel products-panel">
        <ProductToolbar currentAccount={currentAccount} accounts={accounts} accountScope={listAccountId ?? '__all__'} onAccountScopeChange={changeAccountScope} onOpenGroups={openGroups} onPolishAll={() => setPolishAllConfirm(true)} polishingAll={polishAllBusy} contextLoading={accountsLoading} contextError={accountsError} contextMissing={contextMissing} filters={controller.filters} phase={controller.state.phase} syncing={controller.mutation.phase === 'saving'} selectedCount={selectedProductIds.length} onKeywordChange={controller.setKeyword} onStatusChange={(status) => controller.setFilters((previous) => ({ ...previous, status, page: 1 }))} onRefresh={controller.reload} onSync={() => {
            const eligibleAccounts = accounts.filter((account) => account.enabled !== false && account.status !== 'disabled' && account.status !== 'expired');
            const targets = listAccountId ? [listAccountId] : eligibleAccounts.map((account) => account.id);
            if (targets.length === 0 && currentAccountId) targets.push(currentAccountId);
            void controller.syncFromXianyuAccounts(targets).then((ok) => { if (!ok) setSyncToast('部分账号同步闲鱼失败，请检查账号登录状态后重试'); });
          }} onCreate={() => { if (!currentAccountId) return; openProductEditor({ mode: 'create' }); }} onChooseAccount={() => { window.history.pushState({}, '', buildAccountsReauthorizePath()); window.dispatchEvent(new PopStateEvent('popstate')); }} onBatchConfigure={listAccountId ? openBatchAutomation : undefined} />
        {controller.state.phase === 'success' && pageData && <ProductTable products={products} page={pageData.page} totalPages={pageData.totalPages} total={pageData.total} sortBy={controller.filters.sortBy ?? 'xianyuOrder'} sortOrder={controller.filters.sortOrder ?? 'asc'} onSortChange={(sortBy, sortOrder) => controller.setFilters((previous) => ({ ...previous, sortBy, sortOrder, page: 1 }))} onPageChange={(page) => controller.setFilters((previous) => ({ ...previous, page }))} onOpen={openProduct} onOpenXianyuDetail={openXianyuDetail} onOpenKnowledgeBase={openKnowledgeBase} selectedIds={selectedProductIds} onToggleSelected={(productId) => setSelectedProductIds((previous) => previous.includes(productId) ? previous.filter((id) => id !== productId) : [...previous, productId])} onToggleAll={(checked) => setSelectedProductIds(checked ? products.map((product) => product.id) : [])} onOpenAutomation={(productId) => { setAutomationNotice(null); openAutomation(productId); }} automationSummary={(product) => automationSummaries[product.id] ?? { label: '读取中...', detail: '正在读取规则', tone: 'muted' }} onToggleAutoReply={(product, enabled) => { setAutoReplyPendingId(product.id); void controller.setAutoReplyEnabled(product, enabled).finally(() => setAutoReplyPendingId((current) => current === product.id ? undefined : current)); }} autoReplyPendingId={autoReplyPendingId} onOfflineProduct={(product) => setLifecycleConfirm({ action: 'offline', product })} onDeleteProduct={(product) => setLifecycleConfirm({ action: 'delete', product })} onEditProduct={(product) => { controller.clearMutation(); setEditSyncProduct(product); }} onRepublishProduct={(product) => { controller.clearMutation(); setRepublishProduct(product); }} onPolishProduct={(product) => { void controller.polishProducts(product.accountId, [product.id]).then((outcome) => setLifecycleToast({ message: outcome.message, tone: outcome.ok ? 'success' : 'error' })); }} accountNames={listAccountId ? undefined : accountNames} />}
        <ProductListStateView phase={controller.state.phase} error={controller.state.error} onRetry={controller.reload} accountSelectionRequired={contextMissing} />
      </article>
      <ProductDetailPanel state={controller.detail} onClose={controller.closeProduct} onRetry={() => controller.detail.productId && controller.openProduct(controller.detail.productId)} onEdit={(product) => { controller.closeProduct(); openProductEditor({ mode: 'edit', product }); }} />
      {knowledgeBaseProductId && products.find((product) => product.id === knowledgeBaseProductId) && <ProductKnowledgeBaseModal product={products.find((product) => product.id === knowledgeBaseProductId)!} saving={controller.mutation.phase === 'saving'} error={controller.mutation.error} onClose={() => { setKnowledgeBaseProductId(undefined); controller.clearMutation(); }} onSave={async (knowledgeBase) => Boolean(await controller.updateKnowledgeBase(products.find((product) => product.id === knowledgeBaseProductId)!, knowledgeBase))} onGenerateFromConversations={(product) => controller.generateKnowledgeBaseFromConversations(product)} onOptimizeKnowledgeBase={(product) => controller.optimizeKnowledgeBase(product)} />}
      <XianyuDetailDrawer state={controller.xianyuDetail} onClose={controller.closeXianyuDetail} onRetry={() => controller.xianyuDetail.productId && controller.openXianyuDetail(controller.xianyuDetail.productId)} onSync={() => controller.xianyuDetail.productId && controller.syncXianyuDetail(controller.xianyuDetail.productId)} onChooseAccount={() => { window.history.pushState({}, '', buildAccountsReauthorizePath(currentAccountId)); window.dispatchEvent(new PopStateEvent('popstate')); }} />
      {drawer && <ProductDrawer mode={drawer.mode} accountId={currentAccountId} publishAccounts={publishAccounts} product={drawer.product} error={controller.mutation.error} saving={controller.mutation.phase === 'saving'} onClose={() => setDrawer(null)} onCreate={async (values) => Boolean(await controller.createDraft(values))} onUpdate={async (productId, patch, configVersion) => Boolean(await controller.updateDraft(productId, patch, configVersion))} onPublish={controller.publishProduct} previewProduct={controller.previewProduct} optimizeDescription={async (input) => controller.optimizeDescription({ accountId: currentAccountId ?? '', ...input })} />}
      {automationNotice && <Toast message={automationNotice} tone="success" onDismiss={() => setAutomationNotice(null)} />}
      {automationErrorToast && <Toast message={automationErrorToast} tone="error" onDismiss={() => setAutomationErrorToast(null)} />}
      {syncToast && <Toast message={syncToast} tone="error" onDismiss={() => setSyncToast(null)} />}
      {lifecycleToast && <Toast message={lifecycleToast.message} tone={lifecycleToast.tone} onDismiss={() => setLifecycleToast(null)} />}
      {polishAllConfirm && <div className="products-confirm-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && !polishAllBusy) setPolishAllConfirm(false); }}>
        <div className="products-confirm-dialog" role="alertdialog" aria-modal="true" aria-label="确认一键擦亮" data-testid="polish-all-dialog">
          <h3>一键擦亮所有在售商品？</h3>
          <p>将依次擦亮所有已登录闲鱼账号上的全部在售商品（已下架、未发布的商品会跳过），每次之间间隔约 0.3 秒。擦亮会消耗闲鱼每日擦亮次数，确认继续？</p>
          <div className="products-confirm-actions">
            <button className="btn ghost" type="button" disabled={polishAllBusy} data-testid="polish-all-cancel" onClick={() => setPolishAllConfirm(false)}>取消</button>
            <button className="btn primary" type="button" disabled={polishAllBusy} data-testid="polish-all-confirm" onClick={() => void confirmPolishAll()}>{polishAllBusy ? '擦亮中，请稍候…' : '确认一键擦亮'}</button>
          </div>
        </div>
      </div>}
      {scheduledOpen && <ScheduledTasksDialog tasks={scheduledTasks} accountNames={accountNames} onClose={() => { setScheduledOpen(false); refreshScheduledTasks(); }} onCancel={cancelScheduledTask} />}
      {groupsOpen && <ProductGroupsDialog groups={productGroups} selectedCount={selectedProductIds.length} accountNames={accountNames} busy={groupBusy} message={groupMessage} onClose={() => setGroupsOpen(false)} onCreate={createGroup} onDelete={deleteGroup} />}
      {editSyncProduct && <ProductEditSyncDialog product={editSyncProduct} accounts={accounts} accountNames={accountNames} saving={controller.mutation.phase === 'saving'} onClose={() => setEditSyncProduct(null)} onSubmit={(input) => controller.editProduct(editSyncProduct, input)} loadSource={() => controller.prepareEditProduct(editSyncProduct)} />}
      {republishProduct && <ProductEditSyncDialog mode="republish" product={republishProduct} accounts={accounts} accountNames={accountNames} saving={controller.mutation.phase === 'saving'} onClose={() => setRepublishProduct(null)} onSubmit={(input) => controller.republishProduct(republishProduct, input)} loadSource={() => controller.prepareEditProduct(republishProduct)} />}
      {lifecycleConfirm && <div className="products-confirm-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setLifecycleConfirm(null); }}>
        <div className="products-confirm-dialog" role="alertdialog" aria-modal="true" aria-label={lifecycleConfirm.action === 'offline' ? '确认下架商品' : '确认删除商品'}>
          <h3>{lifecycleConfirm.action === 'offline' ? '确认下架这个商品？' : '确认删除这个商品？'}</h3>
          <p className="products-confirm-title">{lifecycleConfirm.product.title}</p>
          <p>{lifecycleConfirm.action === 'offline'
            ? '下架后该商品会从闲鱼的在售列表中移除，本地标记为「已下架」。'
            : '删除后该商品会从闲鱼永久删除且无法恢复，本地记录也会一并移除。'}</p>
          <div className="products-confirm-actions">
            <button className="btn ghost" type="button" disabled={controller.mutation.phase === 'saving'} onClick={() => setLifecycleConfirm(null)}>取消</button>
            <button className={lifecycleConfirm.action === 'delete' ? 'btn danger' : 'btn primary'} type="button" disabled={controller.mutation.phase === 'saving'} data-testid="product-lifecycle-confirm" onClick={() => void confirmLifecycleAction()}>{controller.mutation.phase === 'saving' ? '处理中…' : lifecycleConfirm.action === 'offline' ? '确认下架' : '确认删除'}</button>
          </div>
        </div>
      </div>}
      <AutomationDrawer open={Boolean(automationProductId)} product={products.find((product) => product.id === automationProductId) ?? null} accountLabel={currentAccount?.displayName ?? '当前账号'} config={automationController.config} coupons={automationController.coupons} loadPhase={automationController.loadPhase} savePhase={automationController.savePhase} error={automationController.error} draft={automationProductId ? automationDrafts[`${currentAccountId ?? 'unknown'}:${automationProductId}`] ?? null : null} onClose={(draft) => { if (automationProductId && draft) setAutomationDrafts((previous) => ({ ...previous, [`${currentAccountId ?? 'unknown'}:${automationProductId}`]: draft })); setAutomationProductId(undefined); }} onSave={async (input) => { const savingProductId = automationProductId; const result = await automationController.save(input); if (result) { if (savingProductId) setAutomationDrafts((previous) => { const next = { ...previous }; delete next[`${currentAccountId ?? 'unknown'}:${savingProductId}`]; return next; }); setAutomationProductId(undefined); setAutomationNotice('商品自动化配置已保存'); void controller.reload(); } return result; }} />
      <BatchAutomationDialog open={batchOpen} productIds={selectedProductIds} error={automationController.error} onCancel={() => setBatchOpen(false)} onSave={async (input) => { const result = await automationController.saveBatch(input); if (result) { setAutomationNotice(`已保存 ${result.updatedCount} 件商品的自动化规则`); setBatchOpen(false); setSelectedProductIds([]); } return result; }} />
      {accountsError && <div className="products-inline-error" role="alert">账号上下文加载失败：{accountsError}</div>}
    </section>
  );
}
