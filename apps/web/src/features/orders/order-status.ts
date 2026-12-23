import type { OrderFilters, OrderVM } from './types';

export type OrderListStatusFilter = 'all' | 'pending_payment' | 'pending_delivery' | 'pending_receipt' | 'completed' | 'failed' | 'refunding';
export type OrderDisplayStatus = OrderListStatusFilter | 'pending_review' | 'processing' | 'closed';

export const orderListStatusOptions: Array<{ value: OrderListStatusFilter; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'pending_payment', label: '待付款' },
  { value: 'pending_delivery', label: '待发货' },
  { value: 'pending_receipt', label: '待收货' },
  { value: 'completed', label: '已完成' },
  { value: 'failed', label: '发货失败' },
  { value: 'refunding', label: '退款中' },
];

export function filtersForStatus(value: OrderListStatusFilter): Partial<OrderFilters> {
  const base: Partial<OrderFilters> = {
    paymentStatus: 'all',
    orderStatus: 'all',
    deliveryStatus: 'all',
    afterSalesStatus: 'all',
  };
  if (value === 'pending_payment') return { ...base, paymentStatus: 'unpaid' };
  if (value === 'pending_delivery') return { ...base, paymentStatus: 'paid', deliveryStatus: 'pending' };
  if (value === 'pending_receipt') return { ...base, paymentStatus: 'paid', orderStatus: 'open', deliveryStatus: 'delivered' };
  if (value === 'completed') return { ...base, paymentStatus: 'paid', orderStatus: 'completed', deliveryStatus: 'delivered', afterSalesStatus: 'none' };
  if (value === 'failed') return { ...base, deliveryStatus: 'failed' };
  if (value === 'refunding') return { ...base, afterSalesStatus: 'refunding' };
  return base;
}

export function statusFilterFromFilters(filters: Pick<OrderFilters, 'paymentStatus' | 'orderStatus' | 'deliveryStatus' | 'afterSalesStatus'>): OrderListStatusFilter {
  if (filters.paymentStatus === 'unpaid') return 'pending_payment';
  if (filters.afterSalesStatus === 'refunding') return 'refunding';
  if (filters.deliveryStatus === 'failed') return 'failed';
  if (filters.paymentStatus === 'paid' && filters.deliveryStatus === 'pending') return 'pending_delivery';
  if (filters.paymentStatus === 'paid' && filters.deliveryStatus === 'delivered' && filters.orderStatus === 'open') return 'pending_receipt';
  if (filters.paymentStatus === 'paid' && filters.orderStatus === 'completed' && filters.deliveryStatus === 'delivered' && filters.afterSalesStatus === 'none') return 'completed';
  return 'all';
}

export function getOrderDisplayStatus(order: Pick<OrderVM, 'paymentStatus' | 'orderStatus' | 'deliveryStatus' | 'afterSalesStatus'> & Partial<Pick<OrderVM, 'deliveryFailReason' | 'reviewedAt'>>): OrderDisplayStatus {
  if (order.paymentStatus === 'unpaid') return 'pending_payment';
  if (order.afterSalesStatus === 'refunding') return 'refunding';
  if (order.deliveryStatus === 'failed' || order.orderStatus === 'failed' || (order.paymentStatus === 'paid' && order.deliveryStatus === 'pending' && Boolean(order.deliveryFailReason?.trim()))) return 'failed';
  if (order.paymentStatus === 'paid' && order.deliveryStatus === 'pending') return 'pending_delivery';
  if (order.paymentStatus === 'paid' && order.deliveryStatus === 'delivered' && order.orderStatus === 'open') return 'pending_receipt';
  if (order.orderStatus === 'completed') return 'completed';
  if (order.orderStatus === 'closed' || order.orderStatus === 'cancelled') return 'closed';
  return 'processing';
}

export function orderDisplayStatusLabel(status: OrderDisplayStatus): string {
  const labels: Record<OrderDisplayStatus, string> = {
    all: '全部', pending_payment: '待付款', pending_delivery: '待发货', pending_receipt: '待收货', pending_review: '待评价', refunding: '退款中',
    processing: '处理中', failed: '发货失败', completed: '已完成', closed: '已关闭',
  };
  return labels[status];
}

export function orderDisplayStatusTone(status: OrderDisplayStatus): 'success' | 'warn' | 'danger' | 'neutral' | 'info' {
  if (status === 'pending_payment' || status === 'pending_delivery' || status === 'pending_receipt' || status === 'pending_review' || status === 'refunding') return 'warn';
  if (status === 'failed') return 'danger';
  if (status === 'completed') return 'success';
  if (status === 'closed') return 'neutral';
  return 'info';
}
