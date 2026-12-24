import { useEffect } from 'react';
import { desktopBridge } from '../shared/desktop-bridge';

interface InboundMessageNotice {
  id: string;
  conversationId: string;
  accountId: string;
  buyerName?: string;
  preview?: string;
  bodyType?: string;
  createdAt: string;
}

let audioContext: AudioContext | undefined;

let dingAudio: HTMLAudioElement | undefined;

/** Plays the bundled ding-dong chime; falls back to Web Audio synthesis if the file cannot play. */
function playDingDong() {
  try {
    dingAudio ??= new Audio('/sounds/dingdong.wav');
    dingAudio.preload = 'auto';
    dingAudio.volume = 1;
    try { dingAudio.currentTime = 0; } catch { /* not loaded yet */ }
    const playback = dingAudio.play();
    if (playback && typeof playback.catch === 'function') playback.catch(() => playSynthDingDong());
  } catch {
    playSynthDingDong();
  }
}

/** Synthesizes a short two-tone "ding-dong" chime with the Web Audio API as a fallback. */
function playSynthDingDong() {
  try {
    const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return;
    audioContext ??= new Ctor();
    const ctx = audioContext;
    if (ctx.state === 'suspended') void ctx.resume();
    const now = ctx.currentTime + 0.02;
    const tone = (frequency: number, start: number, duration: number, peak: number) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(frequency, start);
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(peak, start + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + duration);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(start);
      osc.stop(start + duration + 0.03);
    };
    tone(987.77, now, 0.26, 0.2);        // 叮 (B5)
    tone(783.99, now + 0.2, 0.42, 0.18); // 咚 (G5)
  } catch { /* audio unavailable */ }
}

function showToast(title: string, body: string) {
  const bridge = desktopBridge();
  if (bridge?.showNotification) {
    void bridge.showNotification({ title, body });
    return;
  }
  try {
    if (typeof Notification === 'undefined') return;
    if (Notification.permission === 'granted') new Notification(title, { body });
    else if (Notification.permission !== 'denied') void Notification.requestPermission();
  } catch { /* ignore */ }
}

/**
 * Polls the backend for new inbound buyer messages across every bound account and raises a
 * Windows toast (buyer name + preview) with a ding-dong chime. Runs inside the authenticated
 * shell, so it keeps working while the window is hidden in the system tray.
 */
export function MessageNotifier() {
  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;
    let since: string | undefined;

    const poll = async () => {
      try {
        const url = `/api/v1/notifications/inbound-messages${since ? `?since=${encodeURIComponent(since)}` : ''}`;
        const response = await fetch(url, { credentials: 'include', cache: 'no-store' });
        if (!response.ok) return;
        const payload = await response.json() as { data?: { items?: InboundMessageNotice[]; serverTime?: string } };
        const data = payload?.data;
        if (!data || typeof data.serverTime !== 'string') return;
        const items = Array.isArray(data.items) ? data.items : [];
        if (since && items.length > 0) {
          const latestByConversation = new Map<string, InboundMessageNotice>();
          for (const item of items) latestByConversation.set(item.conversationId, item);
          const viewingMessages = document.visibilityState === 'visible' && document.hasFocus() && window.location.pathname.startsWith('/messages');
          if (!viewingMessages) {
            for (const item of latestByConversation.values()) {
              const buyer = (item.buyerName ?? '').trim() || '闲鱼买家';
              const preview = item.bodyType === 'image' ? '[图片]' : item.bodyType === 'system' ? '[系统消息]' : (item.preview ?? '').trim() || '发来一条新消息';
              showToast(buyer, preview);
            }
            playDingDong();
          }
        }
        since = data.serverTime;
      } catch { /* network hiccup: retry on next tick */ } finally {
        if (!cancelled) timer = window.setTimeout(() => { void poll(); }, 5000);
      }
    };

    void poll();
    return () => { cancelled = true; if (timer) window.clearTimeout(timer); };
  }, []);
  return null;
}
