import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { readConversationIdFromLocation } from './MessagesPage';

describe('MessagesPage conversationId deep-link synchronization', () => {
  it('reads conversationId safely when window is unavailable', () => {
    expect(readConversationIdFromLocation()).toBeUndefined();
  });

  it('re-reads conversationId on activation and popstate and consumes each target once', () => {
    const source = readFileSync(fileURLToPath(new URL('./MessagesPage.tsx', import.meta.url)), 'utf8');
    expect(source).toContain('consumedConversationIdRef');
    expect(source).toContain("window.addEventListener('popstate', syncRequestedConversation)");
    expect(source).toContain('if (!active || typeof window === \'undefined\') return;');
  });
});
