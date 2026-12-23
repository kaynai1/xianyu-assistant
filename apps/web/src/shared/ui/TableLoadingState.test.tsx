import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { TableLoadingState } from './TableLoadingState';

describe('TableLoadingState', () => {
  it('renders a centered spinner and status message with shared and domain classes', () => {
    const html = renderToStaticMarkup(createElement(TableLoadingState, {
      label: '正在加载商品列表…',
      className: 'products-state products-state-loading',
      spinnerClassName: 'products-spinner',
    }));

    expect(html).toContain('class="table-loading-state products-state products-state-loading"');
    expect(html).toContain('class="table-loading-spinner products-spinner"');
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain('正在加载商品列表…');
  });
});
