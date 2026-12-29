import { useEffect, useMemo, useRef, useState } from 'react';
import type { ProductMutationError, ProductVM } from '../types';
import type { ProductPublishPreviewVM } from '../api';
import { toDraftInput, toDraftPatch, type ProductFormErrors } from '../validation';
import { createInitialProductPublishValues, inferProductCategory, serializeAttachments, shouldPreviewOfficialSpecifications, type ProductPublishAccountOutcome, type ProductPublishFormValues, type ProductPublishTargetAccount } from '../product-publish';
import { ProductPublishForm } from './ProductPublishForm';
import { useEscapeDismiss } from '../../../shared/ui/useEscapeDismiss';
import { ProductFormStateBoundary } from './ProductFormStateBoundary';
import { InputField } from '../../../shared/ui/InputField';
import { addScheduledPublish } from '../scheduled-publish';

export function ProductDrawer({ mode, accountId, publishAccounts, product, error, saving, onClose, onCreate, onUpdate, onPublish, previewProduct, optimizeDescription }: { mode: 'create' | 'edit'; accountId?: string; publishAccounts?: ProductPublishTargetAccount[]; product?: ProductVM | null; error: ProductMutationError | null; saving: boolean; onClose: () => void; onCreate: (values: ReturnType<typeof toDraftInput>) => Promise<boolean>; onUpdate: (productId: string, patch: ReturnType<typeof toDraftPatch>, version: number) => Promise<boolean>; onPublish: (values: ProductPublishFormValues, accountIds?: string[]) => Promise<ProductPublishAccountOutcome[]>; previewProduct: (values: Pick<ProductPublishFormValues, 'accountId' | 'title' | 'description' | 'attachments'>) => Promise<ProductPublishPreviewVM>; optimizeDescription: (input: { title: string; description: string }) => Promise<string> }) {
  const initialValues = useMemo<ProductPublishFormValues>(() => createInitialProductPublishValues(accountId, product), [accountId, product]);
  const [values, setValues] = useState<ProductPublishFormValues>(initialValues);
  const [errors, setErrors] = useState<ProductFormErrors>({});
  const [confirmationOpen, setConfirmationOpen] = useState(false);
  const [queueState, setQueueState] = useState<'draft' | 'publishing'>('draft');
  const [optimizing, setOptimizing] = useState(false);
  const [officialPreview, setOfficialPreview] = useState<ProductPublishPreviewVM | null>(null);
  const [previewState, setPreviewState] = useState<'idle' | 'loading' | 'success' | 'error'>('idle');
  const [extraAccountIds, setExtraAccountIds] = useState<string[]>([]);
  const [outcomes, setOutcomes] = useState<ProductPublishAccountOutcome[]>([]);
  const [scheduleAt, setScheduleAt] = useState('');
  const [scheduleMessage, setScheduleMessage] = useState('');
  const previewRequestId = useRef(0);
  useEscapeDismiss(!saving, () => {
    if (confirmationOpen) setConfirmationOpen(false);
    else onClose();
  });

  useEffect(() => { setValues(initialValues); setErrors({}); setConfirmationOpen(false); setQueueState('draft'); setOfficialPreview(null); setPreviewState('idle'); setExtraAccountIds([]); setOutcomes([]); previewRequestId.current += 1; }, [initialValues]);

  useEffect(() => {
    const imageAttachments = values.attachments.filter((attachment) => Boolean(attachment.file));
    if (!shouldPreviewOfficialSpecifications({ accountId: values.accountId, title: values.title, description: values.description, attachments: imageAttachments })) {
      setOfficialPreview(null);
      setPreviewState('idle');
      return;
    }
    const requestId = ++previewRequestId.current;
    setPreviewState('loading');
    const timer = window.setTimeout(() => {
      void previewProduct({ accountId: values.accountId, title: values.title, description: values.description, attachments: imageAttachments }).then((preview) => {
        if (requestId !== previewRequestId.current) return;
        setOfficialPreview(preview);
        setValues((previous) => {
          const selectedByProperty = new Map((previous.specOverrides ?? []).map((item) => [item.propertyId, item]));
          const nextOverrides = preview.specs.map((spec) => selectedByProperty.get(spec.propertyId) ?? (spec.selected ? { ...spec.selected, propertyId: spec.propertyId, propertyName: spec.propertyName } : undefined)).filter((item): item is NonNullable<typeof item> => Boolean(item));
          return { ...previous, specOverrides: nextOverrides };
        });
        setPreviewState('success');
      }).catch(() => {
        if (requestId !== previewRequestId.current) return;
        setOfficialPreview(null);
        setPreviewState('error');
      });
    }, 450);
    return () => window.clearTimeout(timer);
  }, [previewProduct, values.accountId, values.title, values.description, values.attachments]);

  const allAccounts = publishAccounts ?? [];
  const otherAccounts = useMemo(() => allAccounts.filter((account) => account.id !== values.accountId), [publishAccounts, values.accountId]);
  const currentAccountEntry = useMemo<ProductPublishTargetAccount>(() => allAccounts.find((account) => account.id === values.accountId) ?? { id: values.accountId, displayName: '当前账号' }, [publishAccounts, values.accountId]);
  const outcomeByAccount = useMemo(() => {
    const map = new Map<string, ProductPublishAccountOutcome>();
    for (const outcome of outcomes) map.set(outcome.accountId, outcome);
    return map;
  }, [outcomes]);
  const succeededAccountIds = useMemo(() => new Set(outcomes.filter((outcome) => outcome.ok).map((outcome) => outcome.accountId)), [outcomes]);
  const failedOutcomes = outcomes.filter((outcome) => !outcome.ok);
  const selectedExtraIds = extraAccountIds.filter((id) => otherAccounts.some((account) => account.id === id));
  const pendingExtraCount = selectedExtraIds.filter((id) => !succeededAccountIds.has(id)).length;
  const primaryAccountId = values.accountId.trim();
  const pendingTargetCount = (primaryAccountId && !succeededAccountIds.has(primaryAccountId) ? 1 : 0) + pendingExtraCount;
  const selectableOtherIds = otherAccounts.filter((account) => !succeededAccountIds.has(account.id)).map((account) => account.id);
  const allSelected = selectableOtherIds.length > 0 && selectableOtherIds.every((id) => extraAccountIds.includes(id));

  function accountLabel(id: string) {
    if (id === primaryAccountId) return publishAccounts?.find((account) => account.id === id)?.displayName || '当前账号';
    return publishAccounts?.find((account) => account.id === id)?.displayName || id;
  }

  function toggleExtraAccount(id: string) {
    setExtraAccountIds((previous) => previous.includes(id) ? previous.filter((item) => item !== id) : [...previous, id]);
  }

  function update(field: keyof ProductPublishFormValues, value: string) {
    setValues((previous) => {
      const next = { ...previous, [field]: value } as ProductPublishFormValues;
      if (field === 'location') next.locationAddress = undefined;
      if (field === 'title' || field === 'description') next.categoryCode = inferProductCategory(next.title, next.description).code;
      return next;
    });
    if (errors[field as keyof ProductFormErrors]) setErrors((previous) => ({ ...previous, [field]: undefined }));
  }

  function draftInput() {
    return toDraftInput({ ...values, publishImages: serializeAttachments(values.attachments) });
  }

  function draftPatch() {
    return toDraftPatch({ ...values, publishImages: serializeAttachments(values.attachments) });
  }

  function validate(requirePublish = false): boolean {
    const nextErrors: ProductFormErrors = {};
    if (!values.accountId.trim()) nextErrors.accountId = '缺少账号上下文，请先在账号管理选择当前账号。';
    if (!values.title.trim()) nextErrors.title = '商品标题不能为空。';
    if (values.description.length > 2000) nextErrors.description = '商品描述不能超过 2000 个字符。';
    if (requirePublish && values.attachments.filter((attachment) => Boolean(attachment.file)).length < 1) nextErrors.description = '发布到闲鱼前至少上传 1 张商品图片。';
    if (!values.priceYuan.trim() || !/^\d+(?:\.\d{1,2})?$/.test(values.priceYuan.trim())) nextErrors.priceYuan = '请填写有效售价。';
    if (values.postageMode === 'fixed' && (!values.postageYuan.trim() || !/^\d+(?:\.\d{1,2})?$/.test(values.postageYuan.trim()))) nextErrors.postageYuan = '选择一口价时必须填写合法邮费。';
    setErrors(nextErrors);
    return Object.keys(nextErrors).length === 0;
  }

  async function saveDraft(closeAfterSave: boolean) {
    if (!validate(false) || saving) return false;
    const ok = mode === 'create' ? await onCreate(draftInput()) : await onUpdate(product!.id, draftPatch(), product!.configVersion);
    if (ok && closeAfterSave) onClose();
    return ok;
  }

  async function confirmPublish() {
    setConfirmationOpen(false);
    const pending = [primaryAccountId, ...selectedExtraIds].filter((id, index, list) => Boolean(id) && list.indexOf(id) === index && !succeededAccountIds.has(id));
    if (pending.length === 0) { onClose(); return; }
    setQueueState('publishing');
    let nextOutcomes: ProductPublishAccountOutcome[] = [];
    try {
      nextOutcomes = await onPublish(values, pending);
    } catch (publishError) {
      nextOutcomes = pending.map((id) => ({ accountId: id, ok: false, message: publishError instanceof Error ? publishError.message : '发布失败' }));
    }
    setOutcomes((previous) => {
      const merged = new Map(previous.map((outcome) => [outcome.accountId, outcome]));
      for (const outcome of nextOutcomes) merged.set(outcome.accountId, outcome);
      return [...merged.values()];
    });
    if (nextOutcomes.every((outcome) => outcome.ok)) onClose();
    else setQueueState('draft');
  }

  async function schedulePublish() {
    if (saving || queueState === 'publishing' || !validate(true)) return;
    const when = new Date(scheduleAt);
    if (!scheduleAt || Number.isNaN(when.getTime())) { setScheduleMessage('请先选择定时发布的日期和时间'); return; }
    if (when.getTime() <= Date.now() + 60_000) { setScheduleMessage('定时发布时间需要晚于当前时间至少 1 分钟'); return; }
    const pending = [primaryAccountId, ...selectedExtraIds].filter((id, index, list) => Boolean(id) && list.indexOf(id) === index && !succeededAccountIds.has(id));
    if (pending.length === 0) { setScheduleMessage('没有可定时发布的账号'); return; }
    try {
      await addScheduledPublish({ scheduledAt: when.toISOString(), values, accountIds: pending });
      setScheduleMessage(`已加入定时发布：${when.toLocaleString()} 将发布到 ${pending.length} 个账号（保持软件运行即可按时发布）`);
    } catch (scheduleError) { setScheduleMessage('定时发布设置失败：' + (scheduleError instanceof Error ? scheduleError.message : '未知错误')); }
  }

  async function optimizeDescriptionFromProvider() {
    setOptimizing(true);
    try {
      const description = await optimizeDescription({ title: values.title, description: values.description });
      setValues((previous) => ({ ...previous, description }));
    } finally {
      setOptimizing(false);
    }
  }

  const targetHint = (account: ProductPublishTargetAccount) => {
    const outcome = outcomeByAccount.get(account.id);
    if (succeededAccountIds.has(account.id)) return '已发布';
    if (outcome && !outcome.ok) return '发布失败，可重试';
    return account.hint ?? '';
  };
  const publishButtonLabel = queueState === 'publishing' ? '发布中…' : outcomes.length > 0 ? '继续发布' : '发布到闲鱼';

  return <div className="products-detail-backdrop product-publish-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}><aside className="products-detail-panel product-publish-drawer" role="dialog" aria-modal="true" aria-label={mode === 'create' ? '发布商品' : '编辑商品'}>
    <header className="product-publish-header"><div><p className="eyebrow">商品发布 / Draft</p><h2>{mode === 'create' ? '发布商品' : '编辑商品'}</h2><p>填写商品信息后，检查附件与物流并提交到闲鱼账号{mode === 'create' ? '；可勾选其他账号一起同步发布' : ''}。</p></div><div className="product-publish-header-actions"><span className={`products-status products-status-${queueState === 'publishing' ? 'publishing' : 'draft'}`}>{queueState === 'publishing' ? '发布队列中' : '草稿 · 未发布'}</span><button className="icon-button" type="button" aria-label="关闭发布商品" onClick={onClose} disabled={saving}>×</button></div></header>
    <div className="product-publish-body">
      {mode === 'create' && <section className="product-publish-targets" aria-label="发布账号">
        <div className="product-publish-targets-head">
          <div>
            <strong>发布账号</strong>
            <span>当前账号默认发布，勾选其他账号后，同一商品会依次发布到这些账号（本次共 {1 + pendingExtraCount} 个账号）</span>
          </div>
          {selectableOtherIds.length > 0 && <button type="button" className="product-publish-targets-toggle" disabled={saving || queueState === 'publishing'} onClick={() => setExtraAccountIds(allSelected ? extraAccountIds.filter((id) => !selectableOtherIds.includes(id)) : [...new Set([...extraAccountIds, ...selectableOtherIds])])}>{allSelected ? '取消全选' : '全选其他账号'}</button>}
        </div>
        <div className="product-publish-targets-list">
          <label className="product-publish-target product-publish-target-current" title="当前账号默认发布">
            <input type="checkbox" checked readOnly disabled />
            <span className="product-publish-target-name">{currentAccountEntry.displayName}</span>
            <span className="product-publish-target-badge">当前账号</span>
            <span className="product-publish-target-hint">{currentAccountEntry.hint || '默认发布'}</span>
          </label>
          {otherAccounts.map((account) => {
            const published = succeededAccountIds.has(account.id);
            const outcome = outcomeByAccount.get(account.id);
            const failed = Boolean(outcome && !outcome.ok);
            return <label key={account.id} className={`product-publish-target${published ? ' is-published' : ''}${failed ? ' is-failed' : ''}`}>
              <input type="checkbox" checked={published || extraAccountIds.includes(account.id)} disabled={saving || queueState === 'publishing' || published} onChange={() => toggleExtraAccount(account.id)} />
              <span className="product-publish-target-name">{account.displayName}</span>
              <span className="product-publish-target-hint">{targetHint(account)}</span>
            </label>;
          })}
        </div>
        {otherAccounts.length === 0 && <p className="product-publish-targets-empty">暂无其他已绑定账号。到「账号管理」添加更多闲鱼账号后，就可以在这里勾选它们，用同一份内容一键同步发布。</p>}
      </section>}
      <ProductFormStateBoundary error={error}><ProductPublishForm values={values} errors={errors} disabled={saving} optimizing={optimizing} officialPreview={officialPreview} previewState={previewState} onSpecOverrideChange={(property, option) => setValues((previous) => ({ ...previous, specOverrides: [...(previous.specOverrides ?? []).filter((item) => item.propertyId !== property.propertyId), { ...option, propertyId: property.propertyId, propertyName: property.propertyName }] }))} onChange={update} onSelectAddress={(address, label) => setValues((previous) => ({ ...previous, location: label, locationAddress: address }))} onAttachmentsChange={(attachments) => setValues((previous) => ({ ...previous, attachments }))} onOptimize={() => { void optimizeDescriptionFromProvider(); }} /></ProductFormStateBoundary>
    </div>
    <footer className="product-publish-footer"><div className="product-publish-footer-hint"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3 4 6v5c0 5 3.4 8.7 8 10 4.6-1.3 8-5 8-10V6Z" /><path d="M12 8v4m0 3h.01" /></svg><span>发布后会立即同步到闲鱼，建议先检查图片、价格、描述与物流模式。</span></div><div className="product-publish-footer-actions"><div className="product-publish-schedule"><InputField type="datetime-local" label="定时发布" value={scheduleAt} onChange={(event) => setScheduleAt(event.target.value)} aria-label="定时发布时间" /><button className="btn ghost" type="button" data-testid="schedule-publish" onClick={() => void schedulePublish()} disabled={saving || queueState === 'publishing'}>定时发布</button><button className="btn ghost" type="button" data-testid="open-scheduled-tasks" onClick={() => window.dispatchEvent(new CustomEvent('xianyu-open-scheduled-tasks'))}>定时任务</button>{scheduleMessage && <strong className="product-schedule-msg" role="status" data-testid="schedule-message">{scheduleMessage}</strong>}</div><button className="btn ghost" type="button" onClick={() => void saveDraft(true)} disabled={saving}>{saving ? '保存中…' : '保存草稿'}</button><button className="btn primary" type="button" onClick={() => { if (validate(true)) setConfirmationOpen(true); }} disabled={saving || queueState === 'publishing'}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 4 4L19 6" /></svg>{publishButtonLabel}</button></div></footer>
    {outcomes.length > 0 && <div className="product-publish-results" role="status" aria-label="发布结果">
      <div className="product-publish-results-head"><h3>发布结果</h3><button type="button" className="icon-button" aria-label="关闭发布结果" data-testid="publish-results-close" onClick={() => setOutcomes([])}>×</button></div>
      <ul>
        {outcomes.map((outcome) => <li key={outcome.accountId} className={outcome.ok ? 'is-ok' : 'is-failed'}><span>{accountLabel(outcome.accountId)}</span><strong>{outcome.ok ? '已发布' : `失败：${outcome.message || '未知错误'}`}</strong></li>)}
      </ul>
      {failedOutcomes.length > 0 && <p>如果失败原因是登录失效或需要验证，请先到「账号管理」处理对应账号，再点「继续发布」重试；已成功的账号不会重复发布。</p>}
    </div>}
    {confirmationOpen && <div className="product-publish-confirmation"><h3>确认发布到闲鱼？</h3><p>{pendingTargetCount > 1 ? `将依次发布到 ${pendingTargetCount} 个账号（当前账号 + 已选 ${pendingExtraCount} 个其他账号），其他账号使用各自账号的默认规格；` : '将使用当前账号发布 1 个商品，'}价格 ¥{values.priceYuan || '0'}，库存按闲鱼官方逻辑处理，所在地 {values.location.trim() || '未设置'}。{pendingTargetCount > 1 ? '图片、文案和价格与当前填写的一致。' : '确认后会进入服务端发布队列。'}</p><div className="product-publish-confirmation-actions"><button className="btn ghost" type="button" onClick={() => setConfirmationOpen(false)}>返回修改</button><button className="btn warning" type="button" onClick={() => void confirmPublish()}>确认发布</button></div></div>}
  </aside></div>;
}
