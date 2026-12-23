import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { OpenAIRoutingConfirmModal } from './OpenAIRoutingConfirmModal';

describe('OpenAIRoutingConfirmModal', () => {
  it('renders an accessible project dialog for switching to an OPEN primary provider', () => {
    const html = renderToStaticMarkup(createElement(OpenAIRoutingConfirmModal, {
      role: 'primary',
      onCancel: vi.fn(),
      onConfirm: vi.fn(),
    }));
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('确认切换至主 Provider');
    expect(html).toContain('OPEN 熔断状态');
    expect(html).toContain('data-routing-confirm-cancel="true"');
    expect(html).toContain('data-testid="openai-routing-confirm-submit"');
  });

  it('renders backup role copy and disables actions while submitting', () => {
    const html = renderToStaticMarkup(createElement(OpenAIRoutingConfirmModal, {
      role: 'backup',
      busy: true,
      onCancel: vi.fn(),
      onConfirm: vi.fn(),
    }));
    expect(html).toContain('确认切换至备 Provider');
    expect((html.match(/disabled=""/g) ?? []).length).toBeGreaterThanOrEqual(3);
  });
});
