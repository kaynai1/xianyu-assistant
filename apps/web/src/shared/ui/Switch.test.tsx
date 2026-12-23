import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { Switch } from './Switch';

describe('Switch', () => {
  it.each([true, false])('exposes the controlled %s state without visible status text', (checked) => {
    const html = renderToStaticMarkup(createElement(Switch, { checked, onCheckedChange: vi.fn(), 'aria-label': '商品自动回复' }));
    expect(html).toContain('role="switch"');
    expect(html).toContain(`aria-checked="${checked}"`);
    expect(html).toContain('aria-label="商品自动回复"');
    expect(html).toContain('type="button"');
    expect(html).not.toContain('<em>');
    expect(html).not.toContain('type="checkbox"');
  });

  it('keeps native disabled and submitting semantics', () => {
    const html = renderToStaticMarkup(createElement(Switch, { checked: true, onCheckedChange: vi.fn(), disabled: true, 'aria-busy': true, 'aria-label': '卡券启用状态' }));
    expect(html).toContain('disabled=""');
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain('aria-checked="true"');
  });
});
