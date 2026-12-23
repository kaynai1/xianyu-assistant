import { useEffect, useRef } from 'react';

/**
 * Invokes `onDismiss` when the user presses Escape while `enabled` is true.
 * Skips IME composition and events already prevented by an inner layer.
 */
export function useEscapeDismiss(enabled: boolean, onDismiss: () => void, options?: { capture?: boolean }) {
  const onDismissRef = useRef(onDismiss);
  useEffect(() => {
    onDismissRef.current = onDismiss;
  }, [onDismiss]);

  const capture = options?.capture ?? false;
  useEffect(() => {
    if (!enabled || typeof window === 'undefined') return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      event.preventDefault();
      onDismissRef.current();
    };
    window.addEventListener('keydown', handleKeyDown, capture);
    return () => window.removeEventListener('keydown', handleKeyDown, capture);
  }, [capture, enabled]);
}
