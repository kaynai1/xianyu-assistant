export interface ConversationMeta {
  pinned?: boolean;
  tags?: string[];
  note?: string;
}

const STORAGE_KEY = 'xianyu.conversationMeta.v1';
const CHANGE_EVENT = 'xianyu:conversation-meta-changed';

export function readAllConversationMeta(): Record<string, ConversationMeta> {
  try {
    if (typeof window === 'undefined') return {};
    const raw = window.localStorage.getItem(STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, ConversationMeta> : {};
  } catch { return {}; }
}

export function updateConversationMeta(conversationId: string, patch: Partial<ConversationMeta>): Record<string, ConversationMeta> {
  const all = readAllConversationMeta();
  const current = all[conversationId] ?? {};
  const next: ConversationMeta = {
    pinned: patch.pinned ?? current.pinned,
    tags: patch.tags ?? current.tags,
    note: patch.note ?? current.note,
  };
  if (!next.pinned && !(next.tags && next.tags.length) && !next.note) delete all[conversationId];
  else all[conversationId] = { ...(next.pinned ? { pinned: true } : {}), ...(next.tags && next.tags.length ? { tags: next.tags } : {}), ...(next.note ? { note: next.note } : {}) };
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(all));
    window.dispatchEvent(new CustomEvent(CHANGE_EVENT));
  } catch { /* ignore quota errors */ }
  return all;
}

export function subscribeConversationMeta(listener: () => void): () => void {
  window.addEventListener(CHANGE_EVENT, listener);
  window.addEventListener('storage', listener);
  return () => { window.removeEventListener(CHANGE_EVENT, listener); window.removeEventListener('storage', listener); };
}
