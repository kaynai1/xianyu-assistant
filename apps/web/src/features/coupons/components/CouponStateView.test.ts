import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { CouponListStateView } from './CouponStateView';

describe('CouponListStateView', () => {
  it('renders the unified centered spinner loading state instead of skeletons', () => {
    const html = renderToStaticMarkup(createElement(CouponListStateView, { phase: 'loading', error: null, onRetry: vi.fn() }));

    expect(html).toContain('table-loading-state');
    expect(html).toContain('coupons-state-loading');
    expect(html).toContain('table-loading-spinner');
    expect(html).toContain('正在加载卡券列表…');
    expect(html).not.toContain('coupons-skeleton');
  });

  it('keeps the empty-state guidance together and centered by the page state container', () => {
    const html = renderToStaticMarkup(createElement(CouponListStateView, { phase: 'empty', error: null, onRetry: vi.fn() }));

    expect(html).toContain('class="coupons-state"');
    expect(html).toContain('<strong>暂无卡券批次</strong>');
    expect(html).toContain('<span>当前账号范围内没有匹配的批次，可调整筛选或创建新批次。</span>');
  });
});
