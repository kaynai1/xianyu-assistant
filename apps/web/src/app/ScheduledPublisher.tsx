import { useEffect, useState } from 'react';
import type { ProductsApi } from '../features/products/api';
import { listScheduledPublishes, runDueScheduledPublishes, SCHEDULED_NOTIFY_EVENT, SCHEDULED_PUBLISH_EVENT } from '../features/products/scheduled-publish';

/** Background worker for 定时发布: checks IndexedDB tasks every 15 seconds and publishes when due. */
export function ScheduledPublisher({ api }: { api: ProductsApi }) {
  const [toast, setToast] = useState<{ message: string; tone: 'success' | 'error' } | null>(null);
  useEffect(() => {
    let stopped = false;
    let running = false;
    const tick = async () => {
      if (running || stopped) return;
      running = true;
      try { await runDueScheduledPublishes(api); } catch { /* ignore transient errors */ } finally { running = false; }
    };
    // Ask for notification permission is handled by main-process Notification bridge elsewhere; web Notification fallback:
    const notify = (message: string, tone: 'success' | 'error') => {
      setToast({ message, tone });
      try {
        const bridge = (window as unknown as { fishagentDesktop?: { showNotification?: (payload: { title: string; body: string; silent?: boolean }) => Promise<unknown> } }).fishagentDesktop;
        if (bridge?.showNotification) void bridge.showNotification({ title: '咸鱼助手 · 定时发布', body: message, silent: false });
        else if (typeof Notification !== 'undefined' && Notification.permission === 'granted') new Notification('咸鱼助手 · 定时发布', { body: message });
      } catch { /* ignore */ }
      window.setTimeout(() => { if (!stopped) setToast(null); }, 9000);
    };
    const onNotify = (event: Event) => { const detail = (event as CustomEvent<{ message: string; tone?: 'success' | 'error' }>).detail; if (detail?.message) notify(detail.message, detail.tone ?? 'success'); };
    const onChanged = () => { void tick(); };
    window.addEventListener(SCHEDULED_NOTIFY_EVENT, onNotify);
    window.addEventListener(SCHEDULED_PUBLISH_EVENT, onChanged);
    void tick();
    const timer = window.setInterval(() => void tick(), 15_000);
    return () => { stopped = true; window.clearInterval(timer); window.removeEventListener(SCHEDULED_NOTIFY_EVENT, onNotify); window.removeEventListener(SCHEDULED_PUBLISH_EVENT, onChanged); };
  }, [api]);
  if (!toast) return null;
  return <div className={`scheduled-publish-toast ${toast.tone}`} role="status" data-testid="scheduled-publish-toast"><strong>定时发布</strong><span>{toast.message}</span><button type="button" aria-label="关闭提示" onClick={() => setToast(null)}>×</button></div>;
}

export async function scheduledPublishCount(): Promise<number> {
  return (await listScheduledPublishes()).filter((task) => task.status === 'pending').length;
}
