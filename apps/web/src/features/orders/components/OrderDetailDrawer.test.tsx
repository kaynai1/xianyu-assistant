import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { OrderDetailDrawer } from './OrderDetailDrawer';
import type { OrderVM } from '../types';

const baseOrder: OrderVM = {
  orderNo: 'O-SKU-1',
  accountId: 'A',
  accountName: '测试账号',
  buyerId: 'buyer-1',
  buyerName: '买家姓名',
  itemId: 'item-1',
  itemTitle: '测试商品',
  amountMinor: 1990,
  paymentStatus: 'paid',
  orderStatus: 'open',
  deliveryStatus: 'pending',
  afterSalesStatus: 'none',
  deliveryType: 'coupon_only',
  createdAt: '2026-09-20T09:00:00Z',
  conversationId: 'cid/123 456',
  configVersion: 1,
};

describe('OrderDetailDrawer', () => {
  it('renders order skuSpec when present', () => {
    const html = renderToStaticMarkup(createElement(OrderDetailDrawer, {
      order: { ...baseOrder, skuSpec: '规格:120 点' },
      phase: 'success',
      error: null,
      onClose: vi.fn(),
      onRetry: vi.fn(),
    }));
    expect(html).toContain('<dt>商品规格</dt><dd>规格:120 点</dd>');
  });

  it('renders a clear fallback when order skuSpec is missing', () => {
    const html = renderToStaticMarkup(createElement(OrderDetailDrawer, {
      order: baseOrder,
      phase: 'success',
      error: null,
      onClose: vi.fn(),
      onRetry: vi.fn(),
    }));
    expect(html).toContain('<dt>商品规格</dt><dd>暂无规格信息</dd>');
  });

  it('keeps an accessible href for middle-click and new-tab navigation', () => {
    const html = renderToStaticMarkup(createElement(OrderDetailDrawer, {
      order: baseOrder,
      phase: 'success',
      error: null,
      onClose: vi.fn(),
      onRetry: vi.fn(),
      onOpenConversation: vi.fn(),
    }));
    expect(html).toContain('href="/messages?conversationId=cid%2F123%20456"');
    expect(html).toContain('打开聊天会话');
  });

  it('renders fallback text when the order has no linked conversation', () => {
    const html = renderToStaticMarkup(createElement(OrderDetailDrawer, {
      order: { ...baseOrder, conversationId: undefined },
      phase: 'success',
      error: null,
      onClose: vi.fn(),
      onRetry: vi.fn(),
    }));
    expect(html).toContain('暂无关联会话');
  });
});
