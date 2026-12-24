import { AccountContextState } from '../../../app/AccountContextState';
import { Form } from '../../../shared/ui/Form';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useAccountContext } from '../../../app/account-context';
import { createMessagesApi, type MessagesApi } from '../api';
import { appendImageAttachments, clipboardImageFiles, type PendingImageAttachment } from '../attachments';
import { canSubmitComposer, insertXianyuEmojiMarker, MESSAGES_COMPOSER_PLACEHOLDER, moveXianyuEmojiCursor, removeXianyuEmojiMarkerAtCursor } from '../composer';
import { useMessagesController } from '../controller';
import { filterConversations } from '../model';
import { emojiURL, renderXianyuTextWithCaret, xianyuEmojis } from '../xianyu-emojis';
import { ConnectionBanner } from './ConnectionBanner';
import { ConversationList, ConversationListState, conversationDisplayName, conversationPeerRoleBadge } from './ConversationList';
import type { ConversationTradeRole } from '../types';
import { MessageTimeline } from './MessageTimeline';
import { ConversationListSkeleton, TimelineSkeleton } from './MessagesSkeletons';
import { SearchField } from '../../../shared/ui/SearchField';
import { SelectField } from '../../../shared/ui/SelectField';
import { InputField } from '../../../shared/ui/InputField';
import { Button } from '../../../shared/ui/Button';
import { useEscapeDismiss } from '../../../shared/ui/useEscapeDismiss';
import { TextAreaField } from '../../../shared/ui/TextAreaField';
import { readAllConversationMeta, subscribeConversationMeta, updateConversationMeta, type ConversationMeta } from '../conversation-meta';
import './messages.css';

export function readConversationIdFromLocation(): string | undefined {
  return typeof window === 'undefined' ? undefined : new URLSearchParams(window.location.search).get('conversationId') ?? undefined;
}

export function MessagesPage({ api: providedApi, active = true }: { api?: MessagesApi; active?: boolean }) {
  const { accounts, currentAccountId, currentAccount, accountsLoading, accountsError } = useAccountContext();
  const api = useMemo(() => providedApi ?? createMessagesApi({ get: async () => { throw new Error('messages api unavailable'); } }), [providedApi]);
  const [listAccountId, setListAccountId] = useState<string | undefined>(undefined);
  const accountNames = useMemo(() => Object.fromEntries(accounts.map((account) => [account.id, account.displayName || account.sellerRef || account.id])), [accounts]);
  const showAccountTags = listAccountId === undefined && accounts.length > 1;
  const controller = useMessagesController({ api, accountId: listAccountId, enabled: active });
  const [requestedConversationId, setRequestedConversationId] = useState<string | undefined>(readConversationIdFromLocation);
  const consumedConversationIdRef = useRef<string | undefined>(undefined);
  const [draft, setDraft] = useState('');
  const [search, setSearch] = useState('');
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [roleFilter, setRoleFilter] = useState<'all' | ConversationTradeRole>('all');
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [quickOpen, setQuickOpen] = useState(false);
  const [metaMap, setMetaMap] = useState<Record<string, ConversationMeta>>(() => readAllConversationMeta());
  const [noteOpen, setNoteOpen] = useState(false);
  const [broadcastOpen, setBroadcastOpen] = useState(false);
  const [broadcastIds, setBroadcastIds] = useState<string[]>([]);
  const [broadcastText, setBroadcastText] = useState('');
  const [broadcastBusy, setBroadcastBusy] = useState(false);
  useEscapeDismiss(broadcastOpen && !broadcastBusy, () => setBroadcastOpen(false));
  const [broadcastMessage, setBroadcastMessage] = useState('');
  async function submitBroadcast() { if (!api.broadcastMessages || broadcastBusy) return; const text = broadcastText.trim(); if (!text) { setBroadcastMessage('请输入要发送的内容'); return; } if (broadcastIds.length === 0) { setBroadcastMessage('请先勾选要发送的会话'); return; } if (!window.confirm(`将向选中的 ${broadcastIds.length} 个会话各发送一条消息，会话之间间隔约 1.5 秒。确认发送？`)) return; setBroadcastBusy(true); setBroadcastMessage('正在逐个发送，请勿关闭…'); try { const result = await api.broadcastMessages({ conversationIds: broadcastIds, text, idempotencyKey: 'broadcast-' + Date.now() }); const failed = result.results.filter((item) => !item.ok); setBroadcastMessage(`发送完成：成功 ${result.sent} 个，失败 ${result.failed} 个` + (failed.length ? '（' + failed.slice(0, 3).map((item) => item.message || '发送失败').join('；') + '）' : '')); } catch (error) { setBroadcastMessage('群发失败：' + (error instanceof Error ? error.message : '未知错误')); } finally { setBroadcastBusy(false); } }
  const [tagInput, setTagInput] = useState('');
  const [noteInput, setNoteInput] = useState('');
  useEffect(() => subscribeConversationMeta(() => setMetaMap(readAllConversationMeta())), []);
  useEffect(() => { setNoteOpen(false); }, [controller.state.activeConversationId]);
  function openNotePanel() { const id = controller.state.activeConversationId; const meta = id ? metaMap[id] : undefined; setTagInput((meta?.tags ?? []).join('，')); setNoteInput(meta?.note ?? ''); setNoteOpen((open) => !open); }
  function saveNotePanel() { const id = controller.state.activeConversationId; if (!id) return; const tags = tagInput.split(/[,，\s]+/).map((tag) => tag.trim()).filter(Boolean).slice(0, 8); updateConversationMeta(id, { tags, note: noteInput.trim().slice(0, 300) }); setNoteOpen(false); }
  function togglePin() { const id = controller.state.activeConversationId; if (!id) return; updateConversationMeta(id, { pinned: !metaMap[id]?.pinned }); }
  const [quickInput, setQuickInput] = useState('');
  const [quickReplies, setQuickReplies] = useState<string[]>(() => {
    try { const raw = window.localStorage.getItem('xianyu.quickReplies.v1'); const parsed = raw ? JSON.parse(raw) : []; return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : []; } catch { return []; }
  });
  function updateQuickReplies(next: string[]) { setQuickReplies(next); try { window.localStorage.setItem('xianyu.quickReplies.v1', JSON.stringify(next)); } catch { /* ignore */ } }
  function addQuickReply() { const text = quickInput.trim(); if (!text) return; updateQuickReplies([...new Set([...quickReplies, text])]); setQuickInput(''); }
  function insertQuickReply(text: string) { setDraft((previous) => previous ? previous + text : text); setQuickOpen(false); textareaRef.current?.focus(); }
  const [pendingImages, setPendingImages] = useState<PendingImageAttachment[]>([]);
  const [attachmentPreviewUrl, setAttachmentPreviewUrl] = useState<string | null>(null);
  const [chatImagePreviewUrl, setChatImagePreviewUrl] = useState<string | null>(null);
  const [composerSelection, setComposerSelection] = useState({ start: 0, end: 0 });
  const [composerFocused, setComposerFocused] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const composerToolsRef = useRef<HTMLDivElement>(null);
  const pendingImagesRef = useRef<PendingImageAttachment[]>([]);
  const activeConversation = controller.state.conversations.find((conversation) => conversation.conversationId === controller.state.activeConversationId);
  const visibleConversations = useMemo(() => {
    const filtered = filterConversations(controller.state.conversations, search, unreadOnly);
    const scoped = roleFilter === 'all' ? filtered : filtered.filter((conversation) => (conversation.tradeRole ?? 'unknown') === roleFilter);
    return [...scoped].sort((a, b) => Number(Boolean(metaMap[b.conversationId]?.pinned)) - Number(Boolean(metaMap[a.conversationId]?.pinned)));
  }, [controller.state.conversations, search, unreadOnly, roleFilter]);
  const conversationsLoading = controller.state.listPhase === 'loading';

  useEffect(() => { pendingImagesRef.current = pendingImages; }, [pendingImages]);

  useEffect(() => {
    if (!active || typeof window === 'undefined') return;
    const syncRequestedConversation = () => {
      consumedConversationIdRef.current = undefined;
      setRequestedConversationId(readConversationIdFromLocation());
    };
    syncRequestedConversation();
    window.addEventListener('popstate', syncRequestedConversation);
    return () => window.removeEventListener('popstate', syncRequestedConversation);
  }, [active]);

  useEffect(() => {
    if (!requestedConversationId || consumedConversationIdRef.current === requestedConversationId || controller.state.listPhase !== 'success') return;
    if (!controller.state.conversations.some((conversation) => conversation.conversationId === requestedConversationId)) return;
    consumedConversationIdRef.current = requestedConversationId;
    if (controller.state.activeConversationId !== requestedConversationId) controller.setActiveConversation(requestedConversationId);
  }, [controller, requestedConversationId, controller.state.activeConversationId, controller.state.conversations, controller.state.listPhase]);

  useEffect(() => () => {
    pendingImagesRef.current.forEach((item) => URL.revokeObjectURL(item.url));
  }, []);

  useEffect(() => {
    setDraft('');
    setComposerSelection({ start: 0, end: 0 });
    setComposerFocused(false);
    setEmojiOpen(false);
    setPendingImages((previous) => {
      previous.forEach((item) => URL.revokeObjectURL(item.url));
      return [];
    });
    setAttachmentPreviewUrl(null);
    setChatImagePreviewUrl(null);
  }, [controller.state.activeConversationId, currentAccountId]);

  useEffect(() => {
    if (!attachmentPreviewUrl && !chatImagePreviewUrl) return;
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === 'Escape') { setAttachmentPreviewUrl(null); setChatImagePreviewUrl(null); } };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [attachmentPreviewUrl, chatImagePreviewUrl]);

  const addImageFiles = (files: readonly (File | null | undefined)[]) => {
    setPendingImages((previous) => appendImageAttachments(previous, files));
    setAttachmentPreviewUrl(null);
  };

  const removePendingImage = (attachmentId: string) => {
    setPendingImages((previous) => {
      const removed = previous.find((item) => item.id === attachmentId);
      if (removed) URL.revokeObjectURL(removed.url);
      if (attachmentPreviewUrl === removed?.url) setAttachmentPreviewUrl(null);
      return previous.filter((item) => item.id !== attachmentId);
    });
  };

  const resizeComposer = () => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.style.height = 'auto';
    textarea.style.height = `${Math.min(textarea.scrollHeight, 128)}px`;
  };

  useEffect(() => { requestAnimationFrame(resizeComposer); }, [draft]);

  const insertEmoji = (name: string) => {
    const textarea = textareaRef.current;
    const start = textarea?.selectionStart ?? draft.length;
    const end = textarea?.selectionEnd ?? draft.length;
    const result = insertXianyuEmojiMarker(draft, start, end, name);
    setDraft(result.value);
    setComposerSelection({ start: result.cursor, end: result.cursor });
    setComposerFocused(true);
    setEmojiOpen(false);
    requestAnimationFrame(() => {
      textarea?.focus();
      textarea?.setSelectionRange(result.cursor, result.cursor);
      resizeComposer();
    });
  };

  const syncComposerSelection = (textarea: HTMLTextAreaElement) => {
    setComposerSelection({ start: textarea.selectionStart ?? 0, end: textarea.selectionEnd ?? 0 });
  };

  const normalizeComposerSelection = (textarea: HTMLTextAreaElement) => {
    const start = textarea.selectionStart ?? 0;
    const end = textarea.selectionEnd ?? start;
    if (start === end) {
      const snapped = moveXianyuEmojiCursor(textarea.value, start, 'ArrowRight');
      if (snapped !== start) textarea.setSelectionRange(snapped, snapped);
    }
    syncComposerSelection(textarea);
  };

  useEffect(() => {
    if (!emojiOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (composerToolsRef.current?.contains(event.target as Node)) return;
      setEmojiOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [emojiOpen]);

  const handleComposerSubmit = async () => {
    if (controller.state.sendPhase === 'submitting') return;
    const text = draft.trim();
    if (!canSubmitComposer(text, pendingImages.length > 0)) return;
    if (text) {
      try {
        await controller.sendMessage(text);
        setDraft('');
      } catch {
        return;
      }
    }
    for (const image of pendingImages) {
      try {
        await controller.sendImage(image.file);
        removePendingImage(image.id);
      } catch {
        return;
      }
    }
    setEmojiOpen(false);
  };

  if (accountsLoading || accountsError || !currentAccountId || !currentAccount) return <AccountContextState />;
  const activeAccount = accounts.find((account) => account.id === activeConversation?.accountId) ?? currentAccount;

  return <section className="page-stack messages-domain" data-messages-domain>
    <div className="messages-layout card panel">
      <h1 className="messages-visually-hidden">在线聊天</h1>
      {broadcastOpen && <div className="modal-backdrop" role="presentation" onClick={(event) => { if (event.target === event.currentTarget && !broadcastBusy) setBroadcastOpen(false); }}><div className="card modal-card broadcast-modal" role="dialog" aria-modal="true" aria-label="批量群发" data-testid="broadcast-modal">
        <div className="modal-head"><div><p className="eyebrow">Broadcast</p><h3>批量群发</h3></div><button type="button" className="icon-button" aria-label="关闭群发" disabled={broadcastBusy} onClick={() => setBroadcastOpen(false)}>×</button></div>
        <p className="broadcast-hint">从当前已加载的会话里勾选收件人（最多 20 个），每个会话发送同一段文字，发送间隔约 1.5 秒以降低风控风险。</p>
        <div className="broadcast-list">{controller.state.conversations.length === 0 && <span className="messages-quick-empty">暂无可选会话</span>}{controller.state.conversations.map((conversation) => <label key={conversation.conversationId} className="broadcast-item"><input type="checkbox" checked={broadcastIds.includes(conversation.conversationId)} disabled={broadcastBusy || (!broadcastIds.includes(conversation.conversationId) && broadcastIds.length >= 20)} onChange={(event) => setBroadcastIds((previous) => event.target.checked ? [...previous, conversation.conversationId] : previous.filter((id) => id !== conversation.conversationId))} /><span><strong>{conversationDisplayName(conversation)}</strong><small>{conversation.lastMessagePreview || '暂无消息'}</small></span></label>)}</div>
        <TextAreaField label="群发内容" rows={4} value={broadcastText} onChange={(event) => setBroadcastText(event.target.value)} maxLength={500} placeholder="输入要发送给所有选中会话的消息" />
        {broadcastMessage && <p className="broadcast-msg" role="status">{broadcastMessage}</p>}
        <div className="modal-actions"><span className="broadcast-count">已选 {broadcastIds.length} / 20 个会话</span><Button variant="ghost" type="button" disabled={broadcastBusy} onClick={() => setBroadcastOpen(false)}>关闭</Button><Button variant="primary" type="button" disabled={broadcastBusy} onClick={() => void submitBroadcast()}>{broadcastBusy ? '发送中…' : '开始群发'}</Button></div>
      </div></div>}
      {noteOpen && activeConversation && <div className="messages-note-panel" role="dialog" aria-label="会话标签与备注" data-testid="conversation-note-panel">
        <div className="messages-quick-head"><strong>标签与备注</strong><span>仅本机保存，用于整理会话</span></div>
        <InputField type="text" label="标签（逗号或空格分隔，最多 8 个）" value={tagInput} onChange={(event) => setTagInput(event.target.value)} placeholder="例如：意向高，待付款" />
        <TextAreaField label="备注" rows={3} value={noteInput} onChange={(event) => setNoteInput(event.target.value)} placeholder="记录买家需求、约定价格、发货信息等" />
        <div className="messages-quick-add"><button className="btn primary" type="button" data-testid="conversation-note-save" onClick={saveNotePanel}>保存</button><button className="btn ghost" type="button" onClick={() => setNoteOpen(false)}>取消</button></div>
      </div>}
      <aside className="messages-sidebar">
        <div className="messages-sidebar-header"><div><strong>会话</strong>{conversationsLoading ? <small className="messages-header-loading" role="status" aria-label="正在加载会话"><span className="messages-header-loading-line" aria-hidden="true" /></small> : <small>{controller.state.conversations.length} 个已加载{controller.state.hasMore ? '，还有更多' : ''}</small>}</div><button className="btn ghost btn-small" type="button" data-testid="broadcast-open" onClick={() => { setBroadcastOpen(true); setBroadcastMessage(''); }}>群发</button><button className="icon-button messages-refresh-button" type="button" onClick={() => void controller.reload()} aria-label="刷新会话" title="刷新会话"><svg className="messages-refresh-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11a8 8 0 0 0-14.7-3L4 10" /><path d="M4 5v5h5" /><path d="M4 13a8 8 0 0 0 14.7 3L20 14" /><path d="M20 19v-5h-5" /></svg></button></div>
        <div className="messages-sidebar-tools">
          <div className="messages-account-scope">
            <SelectField aria-label="显示账号" className="messages-account-select" value={listAccountId ?? '__all__'} onChange={(event) => setListAccountId(event.target.value === '__all__' ? undefined : event.target.value)} options={[{ value: '__all__', label: accounts.length > 1 ? `全部账号（${accounts.length}）` : '全部账号' }, ...accounts.map((account) => ({ value: account.id, label: account.displayName || account.sellerRef || account.id }))]} />
          </div>
          <SearchField className="messages-search" aria-label="搜索会话" placeholder="搜索用户、商品或消息" value={search} onChange={(event) => setSearch(event.target.value)} onClear={() => setSearch('')} clearable />
          <div className="messages-filter-tabs" aria-label="会话筛选"><button type="button" aria-pressed={!unreadOnly} className={!unreadOnly ? 'active' : ''} onClick={() => setUnreadOnly(false)}>全部会话</button><button type="button" aria-pressed={unreadOnly} className={unreadOnly ? 'active' : ''} onClick={() => setUnreadOnly(true)}>未读{controller.state.conversations.filter((item) => item.unreadCount > 0).length ? ` (${controller.state.conversations.filter((item) => item.unreadCount > 0).length})` : ''}</button></div>
          <div className="messages-role-filter-tabs" aria-label="身份筛选">
            <button type="button" aria-pressed={roleFilter === 'all'} className={roleFilter === 'all' ? 'active' : ''} onClick={() => setRoleFilter('all')}>全部</button>
            <button type="button" aria-pressed={roleFilter === 'seller'} className={roleFilter === 'seller' ? 'active' : ''} onClick={() => setRoleFilter('seller')}>我卖东西</button>
            <button type="button" aria-pressed={roleFilter === 'buyer'} className={roleFilter === 'buyer' ? 'active' : ''} onClick={() => setRoleFilter('buyer')}>我买东西</button>
            <button type="button" aria-pressed={roleFilter === 'unknown'} className={roleFilter === 'unknown' ? 'active' : ''} onClick={() => setRoleFilter('unknown')}>待确认</button>
          </div>
        </div>
        {controller.state.listPhase === 'loading' && <ConversationListSkeleton />}
        {controller.state.listPhase === 'empty' && <ConversationListState>{listAccountId ? '当前账号暂无会话。' : '暂无会话。'}</ConversationListState>}
        {controller.state.listPhase === 'forbidden' && <ConversationListState error role="alert">无权读取该账号会话。</ConversationListState>}
        {controller.state.listPhase === 'error' && <ConversationListState error role="alert">{controller.state.error?.message}<button className="btn ghost" type="button" onClick={() => void controller.reload()}>重试</button></ConversationListState>}
        {controller.state.listPhase === 'success' && visibleConversations.length === 0 && <ConversationListState><strong>没有匹配的会话</strong><span>试试用户昵称、商品标题或最后一条消息。</span></ConversationListState>}
        {controller.state.listPhase === 'success' && visibleConversations.length > 0 && <ConversationList conversations={visibleConversations} metaMap={metaMap} accountNames={showAccountTags ? accountNames : undefined} activeConversationId={controller.state.activeConversationId} onSelect={controller.setActiveConversation} hasMore={Boolean(search.trim() === '' && !unreadOnly && roleFilter === 'all' && controller.state.hasMore)} loadingMore={controller.state.loadingMore} onLoadMore={() => void controller.loadMoreConversations()} />}
      </aside>
      <main className="messages-main">
        <header className="messages-main-header">
          <div className="messages-main-identity">
            <span className="messages-main-avatar">{activeConversation?.buyerAvatarUrl ? <img src={activeConversation.buyerAvatarUrl} alt="" /> : (activeConversation ? conversationDisplayName(activeConversation) : '会').slice(0, 1)}</span>
            <div>
              <span className="messages-main-title-row">
                <strong>{activeConversation ? conversationDisplayName(activeConversation) : '选择会话'}</strong>
                {(() => {
                  const badge = conversationPeerRoleBadge(activeConversation?.tradeRole);
                  return badge ? <span className={`messages-role-badge ${badge.className}`}>对方：{badge.label}</span> : null;
                })()}
                {showAccountTags && activeConversation ? <span className="messages-account-tag">{accountNames[activeConversation.accountId]}</span> : null}
              </span>
              <small>{activeConversation ? `${conversationDisplayName(activeConversation).includes(activeConversation.buyerRef) ? '对方昵称未同步，已用用户 ID 显示' : '用户 ID：' + activeConversation.buyerRef}${activeConversation.tradeRole === 'buyer' ? ' · 当前账号为买家（不自动回复）' : activeConversation.tradeRole === 'unknown' ? ' · 买卖角色待确认（暂不自动回复）' : ''}` : '从左侧选择一个会话'}</small>
            </div>
          </div>
          {activeConversation && <span className="messages-meta-actions"><button className="btn ghost btn-small" type="button" data-testid="conversation-pin" aria-pressed={Boolean(metaMap[activeConversation.conversationId]?.pinned)} onClick={togglePin}>{metaMap[activeConversation.conversationId]?.pinned ? '取消置顶' : '置顶'}</button><button className="btn ghost btn-small" type="button" data-testid="conversation-note-toggle" aria-expanded={noteOpen} onClick={openNotePanel}>标签/备注</button></span>}
          <div className="messages-main-header-meta"><span>{activeConversation?.itemTitle || '未关联商品'}</span><span className="messages-live-badge">真实连接</span><span className={`messages-connection-dot ${controller.state.realtimePhase}`} aria-hidden="true" /><ConnectionBanner phase={controller.state.realtimePhase} onRetry={controller.retryRealtime} /></div>
        </header>
        {controller.state.activeConversationId ? <>
          <MessageTimeline
            messages={controller.state.messages}
            phase={controller.state.timelinePhase}
            hasMoreHistory={controller.state.hasMoreHistory}
            loadingMoreHistory={controller.state.loadingMoreHistory}
            onLoadMore={() => void controller.loadMoreMessages()}
            onOpenImage={setChatImagePreviewUrl}
            inboundParticipant={{ displayName: activeConversation ? conversationDisplayName(activeConversation) : '对方', avatarUrl: activeConversation?.buyerAvatarUrl }}
            outboundParticipant={{ displayName: activeAccount.displayName || activeAccount.sellerRef || '我', avatarUrl: activeAccount.avatarUrl }}
          />
          <Form className="messages-composer" onSubmit={(event) => { event.preventDefault(); void handleComposerSubmit(); }}>
            <div className="messages-composer-inner">
              <div className="messages-composer-shell">
                {pendingImages.length > 0 && <div className="messages-inline-attachments" aria-label="待发送附件">
                  {pendingImages.map((pendingImage, index) => <div key={pendingImage.id} className="messages-inline-attachment">
                    <button className="messages-inline-attachment-trigger" type="button" aria-label={`预览待发送图片 ${index + 1}`} onClick={() => setAttachmentPreviewUrl(pendingImage.url)}>
                      <img src={pendingImage.url} alt="待发送图片缩略图" />
                    </button>
                    <button className="messages-attachment-remove" type="button" aria-label={`移除附件 ${index + 1}`} onClick={() => removePendingImage(pendingImage.id)}>×</button>
                  </div>)}
                </div>}
                <div className="messages-composer-assist-row">
                  <div ref={composerToolsRef} className="messages-composer-tools">
                    <button className="messages-tool-button" type="button" aria-label="添加图片附件" onClick={() => { setEmojiOpen(false); imageInputRef.current?.click(); }}>+</button>
                    <button className="messages-tool-button messages-emoji-button" type="button" aria-label="插入闲鱼表情" aria-expanded={emojiOpen} onClick={() => { setQuickOpen(false); setEmojiOpen((open) => !open); }}>☺</button>
                    <button className="messages-tool-button messages-quick-button" type="button" aria-label="快捷话术" title="快捷话术" aria-expanded={quickOpen} onClick={() => { setEmojiOpen(false); setQuickOpen((open) => !open); }}>话术</button>
                    <span className="messages-ai-assist-label">
                      {activeConversation?.tradeRole === 'buyer'
                        ? '买方会话 · 已拦截卖家自动回复'
                        : activeConversation?.tradeRole === 'unknown'
                          ? '角色待确认 · 已暂停卖家自动回复'
                          : 'AI 建议回复已开启'}
                    </span>
                    {activeConversation?.tradeRole === 'unknown' && <span className="messages-role-confirm">
                      <button className="btn ghost btn-small" type="button" data-testid="mark-seller-conversation" onClick={() => void controller.setTradeRole('seller')}>标记为卖家会话</button>
                      <button className="btn ghost btn-small" type="button" data-testid="mark-buyer-conversation" onClick={() => void controller.setTradeRole('buyer')}>标记为买家会话</button>
                    </span>}
                    <input ref={imageInputRef} className="messages-file-input" type="file" accept="image/*" multiple onChange={(event) => { addImageFiles(Array.from(event.target.files ?? [])); event.currentTarget.value = ''; }} />
                    {emojiOpen && <div className="messages-emoji-picker" role="dialog" aria-label="闲鱼表情选择器">{xianyuEmojis.map(([name, url], index) => <button key={`${name}-${index}`} type="button" aria-label={`插入${name}`} title={name} onClick={() => insertEmoji(name)}><img src={emojiURL(url)} alt={name} /></button>)}</div>}
                    {quickOpen && <div className="messages-quick-panel" role="dialog" aria-label="快捷话术">
                      <div className="messages-quick-head"><strong>快捷话术</strong><span>点击插入输入框，本机保存</span></div>
                      <div className="messages-quick-list">
                        {quickReplies.length === 0 && <span className="messages-quick-empty">还没有话术，在下方输入常用回复后点「添加」。</span>}
                        {quickReplies.map((text, index) => <div className="messages-quick-item" key={text}>
                          <button type="button" className="messages-quick-use" onClick={() => insertQuickReply(text)}>{text}</button>
                          <button type="button" className="messages-quick-del" aria-label="删除话术" onClick={() => updateQuickReplies(quickReplies.filter((_, i) => i !== index))}>×</button>
                        </div>)}
                      </div>
                      <div className="messages-quick-add">
                        <InputField type="text" value={quickInput} onChange={(event) => setQuickInput(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); addQuickReply(); } }} placeholder="输入常用话术，例如：在的，请问需要哪款？" aria-label="新增话术" />
                        <button type="button" className="btn primary" onClick={addQuickReply} disabled={!quickInput.trim()}>添加</button>
                      </div>
                    </div>}
                  </div>
                </div>
                <div className="messages-composer-editor">
                  {draft && <div className="messages-composer-visual" aria-hidden="true">{renderXianyuTextWithCaret(draft, composerFocused && composerSelection.start === composerSelection.end ? composerSelection.start : undefined)}</div>}
                  <textarea ref={textareaRef} className={draft ? 'messages-composer-input messages-composer-input--masked' : 'messages-composer-input'} aria-label="消息内容" value={draft} maxLength={2000} rows={1} onFocus={(event) => { setComposerFocused(true); normalizeComposerSelection(event.currentTarget); }} onBlur={() => setComposerFocused(false)} onSelect={(event) => syncComposerSelection(event.currentTarget)} onMouseUp={(event) => { const textarea = event.currentTarget; requestAnimationFrame(() => normalizeComposerSelection(textarea)); }} onChange={(event) => { setDraft(event.target.value); syncComposerSelection(event.currentTarget); }} onPaste={(event) => { const images = clipboardImageFiles(event.clipboardData); if (images.length === 0) return; event.preventDefault(); addImageFiles(images); }} onKeyDown={(event) => { if (event.nativeEvent.isComposing) return; const hasModifier = event.shiftKey || event.metaKey || event.ctrlKey || event.altKey; if ((event.key === 'ArrowLeft' || event.key === 'ArrowRight') && !hasModifier) { const cursor = event.currentTarget.selectionStart ?? 0; const end = event.currentTarget.selectionEnd ?? cursor; if (cursor === end) { const nextCursor = moveXianyuEmojiCursor(event.currentTarget.value, cursor, event.key); if (nextCursor !== cursor) { event.preventDefault(); event.currentTarget.setSelectionRange(nextCursor, nextCursor); syncComposerSelection(event.currentTarget); return; } } } if ((event.key === 'Backspace' || event.key === 'Delete') && !hasModifier) { const result = removeXianyuEmojiMarkerAtCursor(event.currentTarget.value, event.currentTarget.selectionStart ?? 0, event.currentTarget.selectionEnd ?? 0, event.key); if (result.handled) { event.preventDefault(); setDraft(result.value); setComposerSelection({ start: result.cursor, end: result.cursor }); requestAnimationFrame(() => { textareaRef.current?.focus(); textareaRef.current?.setSelectionRange(result.cursor, result.cursor); resizeComposer(); }); return; } } if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); event.currentTarget.form?.requestSubmit(); } }} placeholder={MESSAGES_COMPOSER_PLACEHOLDER} />
                </div>
                <div className="messages-composer-footer">
                  <div className="messages-composer-shortcuts">
                    <span>按 Enter 发送 · Shift + Enter 换行</span>
                    <span className={controller.state.sendPhase === 'error' ? 'messages-send-error' : 'messages-send-status'} role={controller.state.sendPhase === 'error' ? 'alert' : undefined}>{controller.state.sendPhase === 'submitting' ? '正在发送…' : controller.state.sendPhase === 'sent' ? '已发送' : controller.state.sendError ?? ''}</span>
                  </div>
                  <button className="messages-send-button" type="submit" disabled={!canSubmitComposer(draft, pendingImages.length > 0) || controller.state.sendPhase === 'submitting'}>
                    <svg className="messages-send-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m4 4 16 8-16 8 3.5-8L4 4Z" /><path d="M7.5 12H20" /></svg>
                    <span>发送</span>
                  </button>
                </div>
              </div>
            </div>
          </Form>
          {(chatImagePreviewUrl || attachmentPreviewUrl) && <div className="messages-image-lightbox" role="dialog" aria-modal="true" aria-label="图片预览" onClick={() => { setAttachmentPreviewUrl(null); setChatImagePreviewUrl(null); }}>
            <div className="messages-lightbox-content" onClick={(event) => event.stopPropagation()}>
              <button className="messages-lightbox-close" type="button" aria-label="关闭图片预览" onClick={() => { setAttachmentPreviewUrl(null); setChatImagePreviewUrl(null); }}>×</button>
              <img src={chatImagePreviewUrl ?? attachmentPreviewUrl ?? ''} alt={chatImagePreviewUrl ? '聊天图片大图预览' : '待发送图片大图预览'} />
            </div>
          </div>}
        </> : controller.state.listPhase === 'loading' ? <TimelineSkeleton /> : <div className="messages-state messages-empty-main"><strong>选择一个会话开始查看</strong><span>左侧可以搜索、筛选并选择全部会话。</span></div>}
      </main>
    </div>
  </section>;
}
