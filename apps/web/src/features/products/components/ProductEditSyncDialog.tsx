import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import type { AccountVM } from '../../accounts/types';
import type { ProductEditSourceVM } from '../api';
import type { ProductVM } from '../types';
import type { ProductEditOutcome } from '../controller';
import { formatYuan, yuanToMinor } from '../product-publish';
import { InputField } from '../../../shared/ui/InputField';
import { TextAreaField } from '../../../shared/ui/TextAreaField';
import { useEscapeDismiss } from '../../../shared/ui/useEscapeDismiss';

interface EditFormErrors {
  title?: string;
  description?: string;
  price?: string;
  originalPrice?: string;
}

const TITLE_MAX_LENGTH = 30;

export function ProductEditSyncDialog({ mode = 'edit', product, accounts, accountNames, saving, onClose, onSubmit, loadSource }: {
  mode?: 'edit' | 'republish';
  product: ProductVM;
  accounts: AccountVM[];
  accountNames: Record<string, string>;
  saving: boolean;
  onClose: () => void;
  onSubmit: (input: { title: string; description: string; priceMinor: number; originalPriceMinor?: number; syncAccountIds: string[]; images?: File[] }) => Promise<ProductEditOutcome>;
  loadSource: () => Promise<{ ok: boolean; source?: ProductEditSourceVM; message?: string }>;
}) {
  const isRepublish = mode === 'republish';
  useEscapeDismiss(!saving, onClose);
  const [replacementImages, setReplacementImages] = useState<File[]>([]);
  const replacementInputRef = useRef<HTMLInputElement>(null);
  function addReplacementImages(files: File[]) { const images = files.filter((file) => /^image\//.test(file.type)); if (images.length === 0) return; setReplacementImages((previous) => [...previous, ...images].slice(0, 9)); }
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [priceYuan, setPriceYuan] = useState('');
  const [originalPriceYuan, setOriginalPriceYuan] = useState('');
  const [syncAccountIds, setSyncAccountIds] = useState<string[]>([]);
  const [confirmed, setConfirmed] = useState(false);
  const [errors, setErrors] = useState<EditFormErrors>({});
  const [outcome, setOutcome] = useState<ProductEditOutcome | null>(null);
  const [loadPhase, setLoadPhase] = useState<'loading' | 'ready' | 'error'>('loading');
  const [loadError, setLoadError] = useState('');
  const [blockReason, setBlockReason] = useState('');
  const [sourceNotice, setSourceNotice] = useState('');
  const [reloadToken, setReloadToken] = useState(0);
  const loadAttempt = useRef(0);
  const loadSourceRef = useRef(loadSource);
  loadSourceRef.current = loadSource;
  const otherAccounts = useMemo(() => accounts.filter((account) => account.id !== product.accountId && account.enabled !== false && account.status !== 'disabled'), [accounts, product.accountId]);

  useEffect(() => {
    const attempt = ++loadAttempt.current;
    setLoadPhase('loading');
    setLoadError('');
    void loadSourceRef.current().then((result) => {
      if (attempt !== loadAttempt.current) return;
      if (!result.ok || !result.source) {
        setLoadError(result.message || '读取闲鱼商品内容失败');
        setLoadPhase('error');
        return;
      }
      const source = result.source;
      setTitle(source.title);
      setDescription(source.description);
      setPriceYuan(source.priceMinor > 0 ? formatYuan(source.priceMinor) : '');
      const orig = source.originalPriceMinor;
      setOriginalPriceYuan(typeof orig === 'number' && orig > source.priceMinor ? formatYuan(orig) : '');
      setBlockReason('');
      setSourceNotice('');
      if (!source.editable) {
        const reason = source.reason || '该商品暂不支持网页端操作';
        if (isRepublish) {
          if (/图片/.test(reason)) setBlockReason(reason);
          else setSourceNotice('原商品是多规格或包含视频：重新发布后的新商品为单规格（一口价），视频不会保留，售价以下方填写的为准。');
        } else {
          setBlockReason(reason);
        }
      }
      setLoadPhase('ready');
    });
  }, [product.id, reloadToken, isRepublish]);

  function toggleAccount(accountId: string) {
    setSyncAccountIds((previous) => previous.includes(accountId) ? previous.filter((id) => id !== accountId) : [...previous, accountId]);
  }

  function validate(): { priceMinor: number; originalPriceMinor?: number } | null {
    const nextErrors: EditFormErrors = {};
    const trimmedTitle = title.trim();
    const trimmedDescription = description.trim();
    if (!trimmedTitle) nextErrors.title = '商品标题不能为空。';
    else if (trimmedTitle.length > TITLE_MAX_LENGTH) nextErrors.title = `商品标题最多 ${TITLE_MAX_LENGTH} 个字（超出会被平台截断）。`;
    if (!trimmedDescription) nextErrors.description = '商品描述不能为空。';
    else if (trimmedDescription.length > 2000) nextErrors.description = '商品描述不能超过 2000 个字。';
    const priceMinor = /^\d+(?:\.\d{1,2})?$/.test(priceYuan.trim()) ? yuanToMinor(priceYuan) : undefined;
    if (priceMinor === undefined || priceMinor <= 0) nextErrors.price = '请填写大于 0 的售价。';
    let originalPriceMinor: number | undefined;
    if (originalPriceYuan.trim()) {
      const parsed = /^\d+(?:\.\d{1,2})?$/.test(originalPriceYuan.trim()) ? yuanToMinor(originalPriceYuan) : undefined;
      if (parsed === undefined || parsed <= 0) nextErrors.originalPrice = '原价格式不正确，不想修改请留空。';
      else if (priceMinor !== undefined && parsed <= priceMinor) nextErrors.originalPrice = '原价需要高于售价，不想修改请留空。';
      else originalPriceMinor = parsed;
    }
    setErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0 || priceMinor === undefined) return null;
    return { priceMinor, ...(originalPriceMinor !== undefined ? { originalPriceMinor } : {}) };
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving || loadPhase !== 'ready' || blockReason || (isRepublish && !confirmed)) return;
    const parsed = validate();
    if (!parsed) return;
    const next = await onSubmit({ title: title.trim(), description: description.trim(), priceMinor: parsed.priceMinor, ...(parsed.originalPriceMinor !== undefined ? { originalPriceMinor: parsed.originalPriceMinor } : {}), syncAccountIds, ...(isRepublish && replacementImages.length > 0 ? { images: replacementImages } : {}) });
    setOutcome(next);
  }

  const succeeded = Boolean(outcome?.ok);
  const failedCount = outcome ? outcome.results.filter((result) => !result.ok).length : 0;
  const submitDisabled = saving || loadPhase !== 'ready' || Boolean(blockReason) || (isRepublish && !confirmed);

  return <div className="products-confirm-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && !saving) onClose(); }}>
    <form className="products-confirm-dialog products-edit-dialog" role="dialog" aria-modal="true" aria-label={isRepublish ? '下架旧品并重新发布' : '编辑商品并同步到其他账号'} onSubmit={submit}>
      <h3>{isRepublish ? '下架旧品并重新发布' : '编辑商品并同步'}</h3>
      <p className="products-edit-target">正在操作：<strong>{product.title}</strong>（{accountNames[product.accountId] ?? '当前账号'} · 商品编号 {product.externalProductRef ?? '未发布'}）</p>
      <p className="products-edit-note">{isRepublish
        ? '将先按下面填写的新内容用发布接口发一个新商品，发布成功后再自动下架旧商品；新商品的图片取自旧商品，分类、所在地、运费按旧商品设置还原。'
        : '标题、描述、价格会通过闲鱼网页端编辑接口提交；图片、分类、所在地、运费、属性、库存等未修改的内容按闲鱼上的原值原样回填。'}</p>
      {isRepublish && <div className="products-edit-warning" role="note">重新发布后新商品会有<strong>新的商品编号</strong>，旧链接的浏览量、想要、成交记录不会继承；旧商品会被自动下架并显示为「已下架」，新商品需要重新过审（通常几十分钟）。</div>}

      {loadPhase === 'loading' && <div className="products-edit-loading" role="status">正在读取闲鱼上的当前内容…</div>}
      {loadPhase === 'error' && <div className="products-edit-loading is-error" role="alert">
        <span>{loadError}</span>
        <button className="btn ghost btn-small" type="button" onClick={() => setReloadToken((value) => value + 1)}>重试读取</button>
      </div>}
      {loadPhase === 'ready' && blockReason && <div className="products-edit-loading is-error" role="alert">{blockReason}</div>}
      {loadPhase === 'ready' && sourceNotice && <div className="products-edit-warning" role="note">{sourceNotice}</div>}
      {outcome?.ok && <div className="products-edit-loading is-success" role="status">{isRepublish ? '重新发布完成，请查看下方各账号结果。' : '已提交更新，请查看下方各账号结果。'}</div>}

      {loadPhase === 'ready' && <>
        <div className="products-edit-fields">
          <InputField label="商品标题" value={title} maxLength={TITLE_MAX_LENGTH} disabled={saving || succeeded} error={errors.title} hint={`最多 ${TITLE_MAX_LENGTH} 个字（${title.length}/${TITLE_MAX_LENGTH}）`} onChange={(event) => setTitle(event.target.value)} placeholder="输入商品标题" />
          <TextAreaField label="商品描述" id="products-edit-description" className="products-edit-textarea" value={description} maxLength={2000} disabled={saving || succeeded} error={errors.description} hint={`${description.length} / 2000`} onChange={(event) => setDescription(event.target.value)} rows={6} placeholder="输入商品描述" />
          <div className="products-edit-price-row">
            <InputField label="售价（元）" value={priceYuan} disabled={saving || succeeded} error={errors.price} onChange={(event) => setPriceYuan(event.target.value)} placeholder="0.00" />
            <InputField label="原价（元，可选）" value={originalPriceYuan} disabled={saving || succeeded} error={errors.originalPrice} onChange={(event) => setOriginalPriceYuan(event.target.value)} placeholder={isRepublish ? '留空则不填原价' : '留空则保持闲鱼原价不变'} />
          </div>
        </div>

        <section className="products-edit-sync" aria-label="同步到其他账号">
          <strong>{isRepublish ? '同时重新发布到其他账号的同款商品' : '同步更新到其他账号的同款商品'}</strong>
          <span>{otherAccounts.length === 0 ? '暂无其他已绑定账号。到「账号管理」添加账号并发布同款商品后，可以在这里勾选一起操作。' : '优先按「同款分组」匹配其他账号上的同款商品，没有分组时按原标题匹配；勾选后每个账号都会发布新商品并下架它的旧商品。'}</span>
          {otherAccounts.length > 0 && <div className="products-edit-sync-list">
            {otherAccounts.map((account) => <label key={account.id} className="product-publish-target">
              <input type="checkbox" checked={syncAccountIds.includes(account.id)} disabled={saving || succeeded} onChange={() => toggleAccount(account.id)} />
              <span className="product-publish-target-name">{account.displayName || account.sellerRef || account.id}</span>
            </label>)}
          </div>}
        </section>

        {isRepublish && <section className="products-edit-images" aria-label="替换商品图片">
          <strong>替换商品图片（可选，最多 9 张）</strong>
          <span>不选图片时沿用旧商品的原图；选择后会按下面顺序用新图片重新发布（第一张为封面）。原商品含视频时视频不会保留。</span>
          <div className="products-edit-images-row">
            <input ref={replacementInputRef} className="product-publish-file-input" type="file" accept="image/*" multiple data-testid="republish-image-input" onChange={(event) => { addReplacementImages(Array.from(event.target.files ?? [])); event.currentTarget.value = ''; }} />
            <button className="btn ghost btn-small" type="button" disabled={saving || succeeded} onClick={() => replacementInputRef.current?.click()}>选择新图片</button>
            {replacementImages.length > 0 && <button className="btn ghost btn-small" type="button" disabled={saving || succeeded} onClick={() => setReplacementImages([])}>清空</button>}
            <small>已选 {replacementImages.length} / 9 张</small>
          </div>
          {replacementImages.length > 0 && <div className="products-edit-images-list">{replacementImages.map((file, index) => <span key={file.name + '-' + index}><em>{index === 0 ? '封面' : index + 1}</em>{file.name}<button type="button" aria-label={'移除图片 ' + file.name} onClick={() => setReplacementImages((previous) => previous.filter((_, i) => i !== index))}>×</button></span>)}</div>}
        </section>}
        {isRepublish && <label className="products-edit-confirm">
          <input type="checkbox" checked={confirmed} disabled={saving || succeeded} onChange={(event) => setConfirmed(event.target.checked)} />
          <span>我已知晓：新商品编号会变化，旧链接的浏览/想要/成交记录不会保留，旧商品会被下架</span>
        </label>}

        {outcome && <div className="products-edit-results" role="status" aria-label="操作结果">
          <strong>{outcome.ok ? (isRepublish ? '重新发布完成' : '更新完成') : '部分账号未完成'}</strong>
          <ul>
            {outcome.results.map((result) => <li key={result.accountId} className={result.ok ? 'is-ok' : 'is-failed'}>
              <span>{accountNames[result.accountId] ?? result.accountId}</span>
              <strong>{result.ok
                ? isRepublish
                  ? `已重新发布${result.newItemId ? `（新编号 ${result.newItemId}）` : ''}${result.message ? `；${result.message}` : ''}`
                  : result.message ? `已更新（${result.message}）` : '已更新'
                : `失败：${result.message || '未知原因'}`}</strong>
            </li>)}
          </ul>
          {failedCount > 0 && <p>{isRepublish ? '失败表示该账号的新商品没有发布成功，旧商品保持原样在线；如提示登录失效或安全验证，请先到「账号管理」处理后再重试。' : '失败原因如为登录失效或安全验证，请先到「账号管理」处理对应账号后再试；如果提示闲鱼不允许网页端编辑，只能到闲鱼 App 里修改该商品。'}</p>}
        </div>}
      </>}

      <div className="products-confirm-actions">
        {succeeded ? <button className="btn primary" type="button" onClick={onClose}>完成</button> : <>
          <button className="btn ghost" type="button" disabled={saving} onClick={onClose}>取消</button>
          <button className="btn primary" type="submit" disabled={submitDisabled} data-testid="product-edit-submit">{saving ? (isRepublish ? '发布中…' : '更新中…') : failedCount > 0 ? '重试' : isRepublish ? '下架旧品并重新发布' : '保存并更新'}</button>
        </>}
      </div>
    </form>
  </div>;
}
