import { useState } from 'react';
import type { ProductGroupVM } from '../api';
import { InputField } from '../../../shared/ui/InputField';
import { useEscapeDismiss } from '../../../shared/ui/useEscapeDismiss';

export function ProductGroupsDialog({ groups, selectedCount = 0, accountNames, busy, message, onClose, onCreate, onDelete }: {
  groups: ProductGroupVM[];
  selectedCount?: number;
  accountNames: Record<string, string>;
  busy: boolean;
  message?: string;
  onClose: () => void;
  onCreate: (name: string) => Promise<void>;
  onDelete: (groupId: string) => Promise<void>;
}) {
  const [name, setName] = useState('');
  useEscapeDismiss(!busy, onClose);
  const canCreate = Boolean(name.trim()) && selectedCount > 0 && !busy;
  return <div className="products-confirm-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) onClose(); }}>
    <div className="products-confirm-dialog product-groups-dialog" role="dialog" aria-modal="true" aria-label="同款分组">
      <div className="product-groups-head">
        <div><p className="eyebrow">Same Product Groups</p><h3>同款分组</h3></div>
        <button className="icon-button" type="button" aria-label="关闭同款分组" onClick={onClose} disabled={busy}>×</button>
      </div>
      <p className="product-groups-hint">把不同账号上架的同一款商品分到一组。之后在「编辑」或「重发更新」里勾选其他账号同步时，会<strong>优先按分组</strong>找到对应账号上的同款商品，找不到再按原标题匹配。</p>
      <div className="product-groups-create">
        <InputField fieldClassName="product-groups-name-field" type="text" value={name} maxLength={50} onChange={(event) => setName(event.target.value)} placeholder="输入分组名称，例如：飞牛NAS永久域名" aria-label="分组名称" />
        <button className="btn primary" type="button" disabled={!canCreate} onClick={async () => { await onCreate(name.trim()); setName(''); }}>{busy ? '保存中…' : `用已勾选的 ${selectedCount} 件商品新建分组`}</button>
      </div>
      {selectedCount === 0 && <p className="product-groups-tip">先在商品列表左侧勾选同款的几件商品（可切到「全部账号」视图），再回到这里命名并创建分组。</p>}
      {message && <p className="product-groups-msg">{message}</p>}
      <div className="product-groups-list">
        {groups.length === 0 && <div className="product-groups-empty">还没有同款分组。</div>}
        {groups.map((group) => <div className="product-group-card" key={group.id}>
          <div className="product-group-card-head">
            <strong>{group.name}</strong>
            <span>{group.items.length} 件商品</span>
            <button className="btn danger btn-small" type="button" disabled={busy} onClick={() => { if (window.confirm(`删除分组「${group.name}」？不会删除商品。`)) void onDelete(group.id); }}>删除分组</button>
          </div>
          <ul>
            {group.items.map((item) => <li key={item.productId}>
              <span className="messages-account-tag">{accountNames[item.accountId] ?? '未知账号'}</span>
              <span className="product-group-item-title" title={item.title}>{item.title}</span>
              <small>{item.externalProductRef ?? item.productId}{item.status === 'archived' ? ' · 已下架' : ''}</small>
            </li>)}
          </ul>
        </div>)}
      </div>
    </div>
  </div>;
}
