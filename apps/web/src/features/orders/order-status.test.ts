import { describe, expect, it } from 'vitest';
import { filtersForStatus, getOrderDisplayStatus, orderDisplayStatusLabel, statusFilterFromFilters } from './order-status';

describe('order status presentation', () => {
  it('maps the single UI filter to existing canonical status fields', () => {
    expect(filtersForStatus('pending_payment')).toMatchObject({ paymentStatus: 'unpaid', orderStatus: 'all', deliveryStatus: 'all', afterSalesStatus: 'all' });
    expect(filtersForStatus('pending_delivery')).toMatchObject({ paymentStatus: 'paid', orderStatus: 'all', deliveryStatus: 'pending', afterSalesStatus: 'all' });
    expect(filtersForStatus('pending_receipt')).toMatchObject({ paymentStatus: 'paid', orderStatus: 'open', deliveryStatus: 'delivered', afterSalesStatus: 'all' });
    expect(filtersForStatus('completed')).toMatchObject({ paymentStatus: 'paid', orderStatus: 'completed', deliveryStatus: 'delivered', afterSalesStatus: 'none' });
    expect(filtersForStatus('failed')).toMatchObject({ deliveryStatus: 'failed' });
    expect(filtersForStatus('refunding')).toMatchObject({ afterSalesStatus: 'refunding' });
    expect(statusFilterFromFilters({ paymentStatus: 'unpaid', orderStatus: 'all', deliveryStatus: 'all', afterSalesStatus: 'all' })).toBe('pending_payment');
    expect(statusFilterFromFilters({ paymentStatus: 'paid', orderStatus: 'all', deliveryStatus: 'pending', afterSalesStatus: 'all' })).toBe('pending_delivery');
    expect(statusFilterFromFilters({ paymentStatus: 'paid', orderStatus: 'completed', deliveryStatus: 'delivered', afterSalesStatus: 'none' })).toBe('completed');
    expect(statusFilterFromFilters({ paymentStatus: 'all', orderStatus: 'all', deliveryStatus: 'failed', afterSalesStatus: 'all' })).toBe('failed');
  });

  it('derives the current display status without collapsing canonical fields', () => {
    expect(getOrderDisplayStatus({ paymentStatus: 'unpaid', orderStatus: 'open', deliveryStatus: 'pending', afterSalesStatus: 'none' })).toBe('pending_payment');
    expect(getOrderDisplayStatus({ paymentStatus: 'paid', orderStatus: 'open', deliveryStatus: 'pending', afterSalesStatus: 'none' })).toBe('pending_delivery');
    expect(getOrderDisplayStatus({ paymentStatus: 'paid', orderStatus: 'open', deliveryStatus: 'pending', afterSalesStatus: 'none', deliveryFailReason: 'DELIVERY_SEND_RESULT_UNKNOWN' })).toBe('failed');
    expect(getOrderDisplayStatus({ paymentStatus: 'paid', orderStatus: 'open', deliveryStatus: 'delivered', afterSalesStatus: 'none' })).toBe('pending_receipt');
    expect(getOrderDisplayStatus({ paymentStatus: 'paid', orderStatus: 'completed', deliveryStatus: 'delivered', afterSalesStatus: 'none' })).toBe('completed');
    expect(orderDisplayStatusLabel('completed')).toBe('已完成');
    expect(orderDisplayStatusLabel('failed')).toBe('发货失败');
    expect(orderDisplayStatusLabel('refunding')).toBe('退款中');
  });
});
