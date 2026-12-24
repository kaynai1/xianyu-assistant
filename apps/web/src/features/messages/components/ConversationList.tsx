import type { ConversationMeta } from '../conversation-meta';
import { useEffect, useState, type ReactNode } from 'react';
import type { ConversationTradeRole, ConversationVM } from '../types';

export function conversationPeerRoleBadge(tradeRole?: ConversationTradeRole): { label: string; className: string } | undefined {
  if (tradeRole === 'seller') return { label: '买家', className: 'seller' };
  if (tradeRole === 'buyer') return { label: '卖家', className: 'buyer' };
  if (tradeRole === 'unknown') return { label: '待确认', className: 'unknown' };
  return undefined;
}

export function conversationDisplayName(conversation: Pick<ConversationVM, 'buyerDisplayName' | 'buyerRef' | 'tradeRole'>): string {
  const rawName = conversation.buyerDisplayName?.trim() || '';
  const ref = conversation.buyerRef?.trim() || '';
  // Xianyu sometimes stores a system event line (e.g. "买家已拍下，待付款") as the display name.
  // Treat those as missing names and show the buyer id instead so the peer stays identifiable.
  const placeholder = !rawName || /^(买家|卖家|对方|系统|用户)(已|申请|发起|确认|取消|修改|提醒|拍下|等待|待)|拍下|待付款|已付款|等待你发货|发起退款|申请退款|确认收货/.test(rawName);
  if (rawName && !placeholder) return rawName;
  if (ref) { const role = conversation.tradeRole === 'buyer' ? '卖家' : conversation.tradeRole === 'unknown' ? '对方' : '买家'; return role + ' ' + ref; }
  if (conversation.tradeRole === 'buyer') return '未知卖家';
  if (conversation.tradeRole === 'unknown') return '未知对方';
  return '未知买家';
}

export function conversationInitial(conversation: Pick<ConversationVM, 'buyerDisplayName' | 'buyerRef' | 'tradeRole'>): string {
  const rawName = conversation.buyerDisplayName?.trim() || '';
  const placeholder = !rawName || /^(买家|卖家|对方|系统|用户)(已|申请|发起|确认|取消|修改|提醒|拍下|等待|待)|拍下|待付款|已付款|等待你发货|发起退款|申请退款|确认收货/.test(rawName);
  if (rawName && !placeholder) return rawName.slice(0, 1).toUpperCase();
  const ref = conversation.buyerRef?.trim() || '';
  if (ref) return ref.slice(0, 1).toUpperCase();
  return conversationDisplayName(conversation).slice(0, 1).toUpperCase();
}

export function ConversationListState({ children, error = false, role }: { children: ReactNode; error?: boolean; role?: 'alert' }) {
  return <div className={`messages-state messages-sidebar-state${error ? ' messages-error' : ''}`} role={role}>{children}</div>;
}

function ConversationAvatar({ conversation }: { conversation: ConversationVM }) {
  const [imageFailed, setImageFailed] = useState(false);
  const displayName = conversationDisplayName(conversation);
  useEffect(() => setImageFailed(false), [conversation.buyerAvatarUrl]);
  const avatarUrl = normalizeAvatarUrl(conversation.buyerAvatarUrl);
  return <span className="messages-conversation-avatar" aria-hidden="true">
    {avatarUrl && !imageFailed
      ? <img src={avatarUrl} alt="" onError={() => setImageFailed(true)} />
      : <span>{conversationInitial(conversation)}</span>}
  </span>;
}

function normalizeAvatarUrl(value?: string): string | undefined {
  const normalized = value?.trim();
  if (!normalized) return undefined;
  return normalized.startsWith('//') ? `https:${normalized}` : normalized;
}

export function ConversationList({ conversations, activeConversationId, onSelect, hasMore, loadingMore, onLoadMore, accountNames, metaMap }: {
  conversations: ConversationVM[];
  accountNames?: Record<string, string>;
  metaMap?: Record<string, ConversationMeta>;
  activeConversationId?: string;
  onSelect: (conversationId: string) => void;
  hasMore?: boolean;
  loadingMore?: boolean;
  onLoadMore?: () => void;
}) {
  return <div className="messages-conversation-scroll" aria-label="会话列表">
    <div className="messages-conversation-list">
      {conversations.map((conversation) => { const meta = metaMap?.[conversation.conversationId]; return <button key={conversation.conversationId} type="button" data-conversation-id={conversation.conversationId} className={conversation.conversationId === activeConversationId ? 'active' : ''} onClick={() => onSelect(conversation.conversationId)}>
        <ConversationAvatar conversation={conversation} />
        <span className="messages-conversation-copy">
          <span className="messages-conversation-title-row">
            <strong>{conversationDisplayName(conversation)}</strong>
            {(() => {
              const badge = conversationPeerRoleBadge(conversation.tradeRole);
              return badge ? <span className={`messages-role-badge ${badge.className}`}>{badge.label}</span> : null;
            })()}
            {accountNames?.[conversation.accountId] ? <span className="messages-account-tag">{accountNames[conversation.accountId]}</span> : null}
            {meta?.pinned ? <span className="messages-pin-tag">置顶</span> : null}
          </span>
          <small>{conversation.lastMessagePreview || '暂无消息'}</small>
          <em>{conversation.itemTitle || '未关联商品'}</em>
          {(meta?.tags?.length || meta?.note) ? <span className="messages-user-meta">{meta.tags?.map((tag) => <i className="messages-user-tag" key={tag}>{tag}</i>)}{meta.note ? <i className="messages-user-note">备注：{meta.note}</i> : null}</span> : null}
        </span>
        <span className="messages-conversation-meta">
          <small>{formatTime(conversation.lastMessageAt)}</small>
          {conversation.unreadCount > 0 && <b aria-label={`${conversation.unreadCount} 条未读`}>{conversation.unreadCount > 99 ? '99+' : conversation.unreadCount}</b>}
          {conversation.itemImageUrl && <img className="messages-conversation-item" src={conversation.itemImageUrl} alt={conversation.itemTitle || '商品缩略图'} />}
        </span>
      </button>; })}
    </div>
    {hasMore && <button className="messages-load-more" type="button" onClick={onLoadMore} disabled={loadingMore} aria-label={loadingMore ? '正在加载更多会话' : '加载更多会话'}>{loadingMore ? <><span className="messages-inline-spinner" aria-hidden="true" /><span>加载中</span></> : '加载更多会话'}</button>}
  </div>;
}

function formatTime(value?: string): string {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const now = new Date();
  if (date.toDateString() === now.toDateString()) return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return date.toLocaleDateString([], { month: 'numeric', day: 'numeric' });
}
