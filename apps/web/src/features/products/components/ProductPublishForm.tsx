import { useEffect, useId, useState } from 'react';
import type { ProductFormErrors } from '../validation';
import { inferProductCategory, inferProductSpecs, type ProductPublishFormValues, type ProductPublishSpecOption, type ProductPublishSpecPreview } from '../product-publish';
import type { ProductPublishLocation, ProductPublishPreviewVM } from '../api';
import type { PublishAttachment } from '../product-publish';
import { ProductPublishComposer } from './ProductPublishComposer';
import { InputField } from '../../../shared/ui/InputField';
import { SelectField } from '../../../shared/ui/SelectField';

type FieldKey = keyof ProductPublishFormValues;

type PoiAddress = ProductPublishLocation & { label: string };
const PROVINCES = ['北京市', '天津市', '河北省', '山西省', '内蒙古自治区', '辽宁省', '吉林省', '黑龙江省', '上海市', '江苏省', '浙江省', '安徽省', '福建省', '江西省', '山东省', '河南省', '湖北省', '湖南省', '广东省', '广西壮族自治区', '海南省', '重庆市', '四川省', '贵州省', '云南省', '西藏自治区', '陕西省', '甘肃省', '青海省', '宁夏回族自治区', '新疆维吾尔自治区', '香港特别行政区', '澳门特别行政区', '台湾省'];

export function ProductPublishForm({ values, errors, disabled, optimizing, officialPreview, previewState, onSpecOverrideChange, onChange, onSelectAddress, onAttachmentsChange, onOptimize }: {
  values: ProductPublishFormValues;
  errors: ProductFormErrors;
  disabled?: boolean;
  optimizing?: boolean;
  officialPreview?: ProductPublishPreviewVM | null;
  previewState?: 'idle' | 'loading' | 'success' | 'error';
  onSpecOverrideChange?: (property: ProductPublishSpecPreview, option: ProductPublishSpecOption) => void;
  onChange: (field: FieldKey, value: string) => void;
  onSelectAddress?: (address: ProductPublishLocation, label: string) => void;
  onAttachmentsChange: (attachments: PublishAttachment[]) => void;
  onOptimize: () => void;
}) {
  const [locBusy, setLocBusy] = useState(false);
  const [locMessage, setLocMessage] = useState('');
  const [poiAddresses, setPoiAddresses] = useState<PoiAddress[]>([]);
  const [poiLoading, setPoiLoading] = useState(false);
  const selectedProvince = PROVINCES.includes(values.location.trim().split(/\s+/)[0] ?? '') ? values.location.trim().split(/\s+/)[0]! : '';
  async function detectLocation() {
    setLocBusy(true); setLocMessage('');
    try {
      const response = await fetch('/api/v1/system/ip-location', { credentials: 'include' });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok || payload?.success === false) throw new Error(payload?.message || '自动识别失败');
      const address = String(payload?.data?.address || '').trim();
      if (!address) throw new Error('自动识别失败');
      const matched = poiAddresses.find((item) => (item.province && address.includes(item.province.replace(/省|市|壮族自治区|回族自治区|维吾尔自治区|自治区/g, ''))) || (item.province && address.startsWith(item.province)));
      const picked = matched ?? poiAddresses[0];
      if (picked) {
        onSelectAddress?.(picked, picked.label);
        setLocMessage('已识别并选择闲鱼地址：' + picked.label + '（可在下方切换其他常用地址）');
      } else {
        onChange('location', address);
        setLocMessage('已识别当前位置：' + address + '；未匹配到闲鱼常用地址，发布前请确认闲鱼 App 中的所在位置。');
      }
    } catch (error) {
      setLocMessage('自动识别地址失败，请在下方选择省份并补充城市/区县，或直接手动填写。');
    } finally { setLocBusy(false); }
  }
  useEffect(() => {
    if (disabled || !values.accountId) return;
    let cancelled = false;
    setPoiLoading(true);
    fetch('/api/v1/products/publish/locations?accountId=' + encodeURIComponent(values.accountId), { credentials: 'include' })
      .then(async (response) => { const payload = await response.json().catch(() => ({})); if (!response.ok || payload?.success === false) throw new Error(payload?.message || '读取地址失败'); return payload?.data?.addresses || []; })
      .then((list: PoiAddress[]) => {
        if (cancelled) return;
        setPoiAddresses(list);
        if (list.length > 0 && !values.locationAddress) {
          onSelectAddress?.(list[0]!, list[0]!.label);
          setLocMessage('已选择闲鱼常用地址：' + list[0]!.label + '（可在下方切换）');
        } else if (list.length === 0) {
          setLocMessage('未读取到该账号的闲鱼常用地址，请到闲鱼 App 发布页确认所在位置后重试，或检查账号登录状态。');
        }
      })
      .catch(() => { if (!cancelled) { setPoiAddresses([]); setLocMessage('读取闲鱼常用地址失败，可点「自动识别地址」或到闲鱼 App 确认所在位置。'); } })
      .finally(() => { if (!cancelled) setPoiLoading(false); });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [disabled, values.accountId]);
  const errorPrefix = useId();
  const errorId = (key: string) => `${errorPrefix}-${key}-error`;
  const category = inferProductCategory(values.title, values.description);
  const specs = inferProductSpecs(values.title, values.description, values.attachments);
  const postageHint = values.postageMode === 'free' ? '按官方包邮模式发布' : values.postageMode === 'distance' ? '按官方距离计费模板发布' : values.postageMode === 'fixed' ? '买家承担固定邮费，金额必填' : '无需邮寄，仅支持自提类商品';
  const field = (key: FieldKey) => errors[key as keyof typeof errors];
  const optionKey = (option: ProductPublishSpecOption) => [option.valueId, option.valueName, option.channelCatId, option.catId, option.text].map((value) => value ?? '').join('|');
  const selectedOption = (property: ProductPublishSpecPreview) => values.specOverrides?.find((item) => item.propertyId === property.propertyId) ?? property.selected;
  const previewHint = previewState === 'loading' ? '正在同步闲鱼官方识别结果…' : previewState === 'error' ? '官方规格预览暂时失败，发布时会再次校验。' : previewState === 'success' ? '已同步官方规格：分类可在下拉框中手动切换，其他规格也可以修改。' : '上传图片并填写标题、描述后会自动识别分类与规格，识别完成后可在下拉框手动选择分类。';
  return <div className="product-publish-form">
    <section className="product-publish-card">
      <div className="product-publish-section-head"><h3>商品信息</h3></div>
      <div className="product-publish-fields">
        <label className="product-publish-field product-publish-field-wide"><span>商品标题 <em>*</em></span><InputField aria-invalid={Boolean(field("title"))} aria-describedby={field("title") ? errorId("title") : undefined} value={values.title} maxLength={60} disabled={disabled} placeholder="输入清晰、可检索的商品标题" onChange={(event) => onChange('title', event.target.value)} />{field('title') ? <small id={errorId("title")} className="product-publish-error ui-field-error">{field('title')}</small> : <small>建议包含品类、核心卖点和使用场景，最多 60 字。</small>}</label>
        <div className="product-publish-field product-publish-field-wide"><span>商品分类与规格</span>{officialPreview ? <div className="product-publish-official-specs" aria-label="闲鱼官方规格预览">{officialPreview.specs.map((property) => { const selected = selectedOption(property); return <div className="product-publish-official-spec" key={property.propertyId}><b>{property.propertyName}</b>{property.options.length > 1 ? <SelectField aria-label={property.propertyName} value={selected ? optionKey(selected) : ''} disabled={disabled} options={property.options.map((option) => ({ value: optionKey(option), label: option.text }))} onChange={(event) => { const option = property.options.find((candidate) => optionKey(candidate) === event.target.value); if (option) onSpecOverrideChange?.(property, option); }} /> : <span className="product-publish-spec-value">{selected?.text ?? property.options[0]?.text ?? '待识别'}</span>}</div>; })}</div> : <div className="product-publish-auto-category"><div><strong>{category.label}</strong><span>{category.hint}</span></div><div className="product-publish-spec-list" aria-label="自动识别规格">{specs.map((spec) => <span className={`product-publish-spec product-publish-spec-${spec.source}`} key={`${spec.label}-${spec.value}`}><b>{spec.label}</b>{spec.value}</span>)}</div></div>}<small>{previewHint}</small></div>
        <label className="product-publish-field product-publish-field-wide"><span>商品描述 <em>*</em></span><ProductPublishComposer invalid={Boolean(field("description"))} errorId={field("description") ? errorId("description") : undefined} description={values.description} attachments={values.attachments} disabled={disabled} optimizing={optimizing} onDescriptionChange={(value) => onChange('description', value)} onAttachmentsChange={onAttachmentsChange} onOptimize={onOptimize} />{field('description') && <small id={errorId("description")} className="product-publish-error ui-field-error">{field('description')}</small>}</label>
      </div>
      <div className="product-publish-divider" />
      <div className="product-publish-subhead"><h4>价格与物流</h4></div>
      <div className="product-publish-official-note">库存按闲鱼官方逻辑处理。</div>
      <div className="product-publish-fields">
        <label className="product-publish-field"><span>售价 <em>*</em></span><span className="product-publish-money-input"><b>¥</b><InputField aria-invalid={Boolean(field("priceYuan"))} aria-describedby={field("priceYuan") ? errorId("priceYuan") : undefined} aria-label="售价" inputMode="decimal" value={values.priceYuan} disabled={disabled} placeholder="0.00" onChange={(event) => onChange('priceYuan', event.target.value)} /></span>{field('priceYuan') && <small id={errorId("priceYuan")} className="product-publish-error ui-field-error">{field('priceYuan')}</small>}</label>
        <label className="product-publish-field"><span>原价</span><span className="product-publish-money-input"><b>¥</b><InputField aria-invalid={Boolean(field("originalPriceYuan"))} aria-describedby={field("originalPriceYuan") ? errorId("originalPriceYuan") : undefined} aria-label="原价" inputMode="decimal" value={values.originalPriceYuan} disabled={disabled} placeholder="可选" onChange={(event) => onChange('originalPriceYuan', event.target.value)} /></span>{field('originalPriceYuan') && <small id={errorId("originalPriceYuan")} className="product-publish-error ui-field-error">{field('originalPriceYuan')}</small>}</label>
        <label className="product-publish-field"><span>发货设置 <em>*</em></span><SelectField aria-label="发货设置" value={values.postageMode} disabled={disabled} options={[{ value: 'free', label: '包邮' }, { value: 'distance', label: '按距离计费' }, { value: 'fixed', label: '一口价' }, { value: 'none', label: '无需邮寄' }]} onChange={(event) => onChange('postageMode', event.target.value)} /><small>{postageHint}</small></label>
        <label className="product-publish-field"><span>邮费{values.postageMode === 'fixed' ? <em> *</em> : null}</span><span className="product-publish-money-input"><b>¥</b><InputField aria-invalid={Boolean(field("postageYuan"))} aria-describedby={field("postageYuan") ? errorId("postageYuan") : undefined} aria-label="邮费" inputMode="decimal" value={values.postageYuan} disabled={disabled || values.postageMode !== 'fixed'} placeholder={values.postageMode === 'fixed' ? '必填' : '按官方模式处理'} onChange={(event) => onChange('postageYuan', event.target.value)} /></span>{field('postageYuan') && <small id={errorId("postageYuan")} className="product-publish-error ui-field-error">{field('postageYuan')}</small>}</label>
        <div className="product-publish-field product-publish-field-wide product-publish-location-field">
          <span>宝贝所在地</span>
          <div className="product-publish-location-row">
            <InputField aria-label="宝贝所在地" value={values.location} disabled={disabled} placeholder="例如：广东省 深圳市 南山区 深圳湾公园" onChange={(event) => onChange('location', event.target.value)} />
            <button type="button" className="btn ghost btn-small" data-testid="detect-location" disabled={disabled || locBusy} onClick={() => void detectLocation()}>{locBusy ? '识别中…' : '自动识别地址'}</button>
          </div>
          <SelectField aria-label="选择闲鱼常用地址" data-testid="poi-address-select" value={values.locationAddress?.divisionId ? String(values.locationAddress.divisionId) : ''} disabled={disabled || poiLoading || poiAddresses.length === 0} options={poiAddresses.length === 0 ? [{ value: '', label: poiLoading ? '正在读取闲鱼常用地址…' : '未读取到闲鱼常用地址' }] : [{ value: '', label: '选择闲鱼常用地址（发布必选）' }, ...poiAddresses.map((item) => ({ value: String(item.divisionId ?? item.label), label: item.label }))]} onChange={(event) => { const picked = poiAddresses.find((item) => String(item.divisionId ?? item.label) === event.target.value); if (picked) { onSelectAddress?.(picked, picked.label); setLocMessage('已选择闲鱼地址：' + picked.label); } }} />
          <small>{locMessage || '可点「自动识别地址」按当前网络 IP 填入所在省市，也可以自己选择省份后补充城市、区县或地标；提交时同步到闲鱼的所在地字段。'}</small>
        </div>
      </div>
    </section>
  </div>;
}
