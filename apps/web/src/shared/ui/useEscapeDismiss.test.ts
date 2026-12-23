import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const hookSource = readFileSync(fileURLToPath(new URL('./useEscapeDismiss.ts', import.meta.url)), 'utf8');

describe('useEscapeDismiss contract', () => {
  it('skips IME composition and already-prevented events before preventing default and dismissing', () => {
    expect(hookSource).toContain("event.key !== 'Escape' || event.defaultPrevented || event.isComposing");
    expect(hookSource).toContain('event.preventDefault();');
    expect(hookSource).toContain("window.addEventListener('keydown', handleKeyDown, capture)");
  });

  it('supports capture-phase dismissal for inner overlays nested inside drawers', () => {
    const composer = readFileSync(fileURLToPath(new URL('../../features/products/components/ProductPublishComposer.tsx', import.meta.url)), 'utf8');
    const drawer = readFileSync(fileURLToPath(new URL('../../features/products/components/ProductDrawer.tsx', import.meta.url)), 'utf8');
    const kbModal = readFileSync(fileURLToPath(new URL('../../features/products/components/ProductKnowledgeBaseModal.tsx', import.meta.url)), 'utf8');
    const automation = readFileSync(fileURLToPath(new URL('../../features/product-automation/components/AutomationDrawer.tsx', import.meta.url)), 'utf8');
    const app = readFileSync(fileURLToPath(new URL('../../app/App.tsx', import.meta.url)), 'utf8');

    expect(composer).toContain('{ capture: true }');
    expect(drawer).toContain('if (confirmationOpen) setConfirmationOpen(false)');
    expect(kbModal).toContain('if (confirmClose) setConfirmClose(false)');
    expect(automation).toContain('if (couponTarget) setCouponTarget(null)');
    expect(app).toContain("document.addEventListener('pointerdown', handlePointerDown)");
  });
});
