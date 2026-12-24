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

export const NOTIFY_SOUND_ENABLED_KEY = 'xianyu.notify.soundEnabled';
export const NOTIFY_SOUND_VOLUME_KEY = 'xianyu.notify.soundVolume';

let audioContext: AudioContext | undefined;
let dingAudio: HTMLAudioElement | undefined;

function readSoundSettings(): { enabled: boolean; volume: number } {
  try {
    const enabledRaw = window.localStorage.getItem(NOTIFY_SOUND_ENABLED_KEY);
    const volumeRaw = Number(window.localStorage.getItem(NOTIFY_SOUND_VOLUME_KEY));
    return { enabled: enabledRaw !== '0' && enabledRaw !== 'false', volume: Number.isFinite(volumeRaw) && volumeRaw >= 0 && volumeRaw <= 1 ? volumeRaw : 1 };
  } catch { return { enabled: true, volume: 1 }; }
}

/** Plays the bundled ding-dong chime; falls back to Web Audio synthesis if the file cannot play. */
function playDingDong(volume: number) {
  if (volume <= 0) return;
  try {
    dingAudio ??= new Audio('/sounds/dingdong.wav');
    dingAudio.preload = 'auto';
    dingAudio.volume = Math.max(0, Math.min(1, volume));
    try { dingAudio.currentTime = 0; } catch { /* not loaded yet */ }
    const playback = dingAudio.play();
    if (playback && typeof playback.catch === 'function') playback.catch(() => playSynthDingDong(volume));
  } catch {
    playSynthDingDong(volume);
  }
}

/** Synthesizes a short two-tone "ding-dong" chime with the Web Audio API as a fallback. */
function playSynthDingDong(volume: number) {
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
      gain.gain.exponentialRampToValueAtTime(peak * volume, start + 0.02);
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

function showToast(title: string, body: string, conversationId: string, silent: boolean) {
  const bridge = desktopBridge();
  if (bridge?.showNotification) {
    void bridge.showNotification({ title, body, conversationId, silent });
    return;
  }
  try {
    if (typeof Notification === 'undefined') return;
    if (Notification.permission === 'granted') {
      const notification = new Notification(title, { body, silent });
      notification.onclick = () => { window.focus(); openConversation(conversationId); };
    } else if (Notification.permission !== 'denied') void Notification.requestPermission();
  } catch { /* ignore */ }
}

function openConversation(conversationId?: string) {
  if (!conversationId) return;
  try {
    window.history.pushState({}, '', `/messages?conversationId=${encodeURIComponent(conversationId)}`);
    window.dispatchEvent(new PopStateEvent('popstate'));
  } catch { /* ignore */ }
}

/**
 * Polls the backend for new inbound buyer messages across every bound account and raises a
 * Windows toast (buyer name + preview) with a ding-dong chime. Runs inside the authenticated
 * shell, so it keeps working while the window is hidden in the system tray.
 */
export function MessageNotifier() {
  // Toast click → jump straight to that buyer's conversation.
  useEffect(() => {
    const bridge = desktopBridge();
    if (!bridge?.subscribeNotificationClick) return;
    bridge.subscribeNotificationClick((payload) => {
      if (!payload) return;
      bridge.focusWindow?.();
      openConversation(payload.conversationId);
    });
    return () => { bridge.subscribeNotificationClick?.(null); };
  }, []);

  // Keep the tray tooltip in sync with the total unread buyer conversations.
  useEffect(() => {
    const bridge = desktopBridge();
    if (!bridge?.setTrayStatus) return;
    let cancelled = false;
    const refreshUnread = async () => {
      try {
        const response = await fetch('/api/v1/conversations?limit=100&refreshExternal=false', { credentials: 'include', cache: 'no-store' });
        if (!response.ok) return;
        const payload = await response.json() as { data?: { items?: Array<{ unreadCount?: number }> } };
        if (cancelled) return;
        const unread = (payload?.data?.items ?? []).reduce((sum, item) => sum + (Number(item.unreadCount) || 0), 0);
        bridge.setTrayStatus?.({ unread });
      } catch { /* next cycle retries */ }
    };
    void refreshUnread();
    const timer = window.setInterval(() => { void refreshUnread(); }, 20000);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, []);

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
            const sound = readSoundSettings();
            for (const item of latestByConversation.values()) {
              const buyer = (item.buyerName ?? '').trim() || '闲鱼买家';
              const preview = item.bodyType === 'image' ? '[图片]' : item.bodyType === 'system' ? '[系统消息]' : (item.preview ?? '').trim() || '发来一条新消息';
              showToast(buyer, preview, item.conversationId, !sound.enabled);
            }
            if (sound.enabled) playDingDong(sound.volume);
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
