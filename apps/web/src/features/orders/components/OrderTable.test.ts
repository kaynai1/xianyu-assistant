import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { OrderTable } from './OrderTable';
import type { OrderVM } from '../types';

const order = {
  orderNo: 'O-1', accountId: 'A', buyerId: 'buyer-1', buyerNickname: '买家昵称', buyerName: '买家姓名', buyerAvatarUrl: 'https://img.example/avatar.png', itemId: 'I-1', itemTitle: '测试商品', itemImageUrl: 'https://img.example/product.png', amountMinor: 1990,
  paymentStatus: 'paid', orderStatus: 'open', deliveryStatus: 'delivered', afterSalesStatus: 'none', deliveryType: 'manual', createdAt: '2026-09-20T09:00:00Z', configVersion: 1,
} as OrderVM & { buyerAvatarUrl?: string };

describe('OrderTable', () => {
  it('renders the requested columns while keeping the detail action', () => {
    const html = renderToStaticMarkup(createElement(OrderTable, { orders: [order], page: 1, totalPages: 1, total: 1, onPageChange: vi.fn(), onOpen: vi.fn() }));
    expect(html).toContain('订单号');
    expect(html).toContain('买家昵称');
    expect(html).toContain('商品名称');
    expect(html).toContain('金额');
    expect(html).toContain('下单时间');
    expect(html).toContain('当前状态');
    expect(html).toContain('操作');
    expect(html).toContain('查看详情');
    expect(html).toContain('title="买家姓名：买家姓名"');
    expect(html).toContain('<strong>买家昵称</strong>');
    expect(html).toContain('<span class="orders-product-thumb"><img src="https://img.example/product.png" alt=""/></span><strong>测试商品</strong>');
    expect(html).toContain('<span class="orders-avatar"><img src="https://img.example/avatar.png" alt=""/></span>');
    expect(html).not.toContain('<small>buyer-1</small>');
    expect(html).not.toContain('<small>I-1</small>');
    expect(html).toContain('待收货');
    expect(html).not.toContain('支付状态');
    expect(html).not.toContain('发货状态');
    expect(html).not.toContain('售后');
    expect(html).not.toContain('账号');
  });

  it('does not substitute the buyer name or item id for missing display fields', () => {
    const html = renderToStaticMarkup(createElement(OrderTable, { orders: [{ ...order, buyerNickname: undefined, itemTitle: 'I-1' }], page: 1, totalPages: 1, total: 1, onPageChange: vi.fn(), onOpen: vi.fn() }));
    expect(html).toContain('<strong class="orders-product-missing">商品已删除</strong>');
    expect(html).toContain('title="商品已删除或暂无本地商品信息"');
    expect(html).not.toContain('<strong>买家姓名</strong>');
    expect(html).not.toContain('<strong>I-1</strong>');
    expect(html).not.toContain('<small>buyer-1</small>');
    expect(html).not.toContain('<small>I-1</small>');
  });

  it('keeps an empty avatar circle when no buyer avatar is available', () => {
    const html = renderToStaticMarkup(createElement(OrderTable, { orders: [{ ...order, buyerAvatarUrl: undefined }], page: 1, totalPages: 1, total: 1, onPageChange: vi.fn(), onOpen: vi.fn() }));
    expect(html).toContain('<span class="orders-avatar"></span>');
    expect(html).not.toContain('<span class="orders-avatar">买</span>');
  });

  it('shows coupon delivery mode, completed status, and failed auto-delivery status accurately', () => {
    const html = renderToStaticMarkup(createElement(OrderTable, {
      orders: [
        { ...order, orderNo: 'O-DONE', orderStatus: 'completed', deliveryStatus: 'delivered', deliveryType: 'coupon_only' },
        { ...order, orderNo: 'O-FAIL', orderStatus: 'open', deliveryStatus: 'pending', deliveryType: 'coupon_only', deliveryFailReason: 'DELIVERY_SEND_RESULT_UNKNOWN' },
      ],
      page: 1,
      totalPages: 1,
      total: 2,
      onPageChange: vi.fn(),
      onOpen: vi.fn(),
    }));
    expect(html).toContain('<small>卡券交付</small>');
    expect(html).toContain('已完成');
    expect(html).toContain('发货失败');
    expect(html).not.toContain('待评价');
  });

  it('renders the retry delivery button only for failed orders and shows loading text while retrying', () => {
    const html = renderToStaticMarkup(createElement(OrderTable, {
      orders: [
        { ...order, orderNo: 'O-DONE', orderStatus: 'completed', deliveryStatus: 'delivered', deliveryType: 'coupon_only' },
        { ...order, orderNo: 'O-PENDING', orderStatus: 'open', deliveryStatus: 'pending', deliveryType: 'coupon_only', deliveryFailReason: undefined },
        { ...order, orderNo: 'O-FAIL-REASON', orderStatus: 'open', deliveryStatus: 'pending', deliveryType: 'coupon_only', deliveryFailReason: 'coupon_delivery_item_unavailable' },
        { ...order, orderNo: 'O-FAIL-RETRYING', orderStatus: 'failed', deliveryStatus: 'failed', deliveryType: 'coupon_only', deliveryFailReason: 'XIANYU_IM_NOT_READY' },
      ],
      page: 1,
      totalPages: 1,
      total: 4,
      onPageChange: vi.fn(),
      onOpen: vi.fn(),
      onRetryDelivery: vi.fn(),
      retryingOrderNos: { 'O-FAIL-RETRYING': true },
    }));
    expect(html).not.toContain('data-testid="order-retry-delivery-O-DONE"');
    expect(html).not.toContain('data-testid="order-retry-delivery-O-PENDING"');
    expect(html).toContain('data-testid="order-retry-delivery-O-FAIL-REASON"');
    expect(html).toContain('>重试发货</button>');
    expect(html).toContain('data-testid="order-retry-delivery-O-FAIL-RETRYING"');
    expect(html).toContain('disabled=""');
    expect(html).toContain('>发货中...</button>');
  });
});
