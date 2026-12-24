import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ConversationList, ConversationListState, conversationDisplayName, conversationInitial, conversationPeerRoleBadge } from './components/ConversationList';

describe('conversation identity fallbacks', () => {
  it('distinguishes peer role badges and fallback labels for seller, buyer, and unknown conversations', () => {
    expect(conversationPeerRoleBadge('seller')).toEqual({ label: '买家', className: 'seller' });
    expect(conversationPeerRoleBadge('buyer')).toEqual({ label: '卖家', className: 'buyer' });
    expect(conversationPeerRoleBadge('unknown')).toEqual({ label: '待确认', className: 'unknown' });
    expect(conversationDisplayName({ buyerDisplayName: undefined, buyerRef: '', tradeRole: 'buyer' })).toBe('未知卖家');
    expect(conversationDisplayName({ buyerDisplayName: undefined, buyerRef: '', tradeRole: 'unknown' })).toBe('未知对方');

    const html = renderToStaticMarkup(createElement(ConversationList, {
      conversations: [
        { conversationId: 'c-buy', accountId: 'a1', buyerRef: '2000020002', buyerDisplayName: '店铺卖家', tradeRole: 'buyer', unreadCount: 0, handlingMode: 'ai', version: 1, createdAt: '2026-12-09T00:00:00Z', updatedAt: '2026-12-09T00:00:00Z' },
        { conversationId: 'c-unk', accountId: 'a1', buyerRef: '3000030003', buyerDisplayName: '未知商品用户', tradeRole: 'unknown', unreadCount: 0, handlingMode: 'ai', version: 1, createdAt: '2026-12-09T00:00:00Z', updatedAt: '2026-12-09T00:00:00Z' },
      ],
      onSelect: () => undefined,
    }));
    expect(html).toContain('messages-role-badge buyer');
    expect(html).toContain('>卖家<');
    expect(html).toContain('messages-role-badge unknown');
    expect(html).toContain('>待确认<');
  });
  it('trims a loaded nickname before rendering it', () => {
    expect(conversationDisplayName({ buyerDisplayName: '  买家昵称  ', buyerRef: 'buyer-1' })).toBe('买家昵称');
  });

  it('falls back to the buyer reference when nickname is missing', () => {
    expect(conversationDisplayName({ buyerDisplayName: '  ', buyerRef: 'buyer-42' })).toBe('买家 buyer-42');
    expect(conversationDisplayName({ buyerDisplayName: '买家已拍下，待付款', buyerRef: '3857761250' })).toBe('买家 3857761250');
    expect(conversationInitial({ buyerDisplayName: undefined, buyerRef: 'buyer-42' })).toBe('B');
  });

  it('uses an explicit placeholder when both identity fields are absent', () => {
    expect(conversationDisplayName({ buyerDisplayName: undefined, buyerRef: '' })).toBe('未知买家');
    expect(conversationInitial({ buyerDisplayName: undefined, buyerRef: '' })).toBe('未');
  });

  it('renders sidebar empty states with the shared centered state class', () => {
    const html = renderToStaticMarkup(createElement(ConversationListState, {
      children: createElement('span', null, '试试用户昵称、商品标题或最后一条消息。'),
    }));

    expect(html).toContain('class="messages-state messages-sidebar-state"');
    expect(html).toContain('试试用户昵称、商品标题或最后一条消息。');
  });
});
