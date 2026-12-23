export interface RememberedLogin {
  email: string;
  password: string;
}

export interface RememberedLoginStore {
  load(): Promise<RememberedLogin | null>;
  save(input: RememberedLogin): Promise<void>;
  clear(): Promise<void>;
}

const FALLBACK_KEY = 'fishagent.remembered-login.v1';

/** Browser fallback when the page is not hosted inside the desktop shell. */
function fallbackStore(): RememberedLoginStore {
  return {
    async load() {
      try {
        const raw = window.localStorage.getItem(FALLBACK_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw) as Partial<RememberedLogin>;
        return typeof parsed.email === 'string' && parsed.email && typeof parsed.password === 'string'
          ? { email: parsed.email, password: parsed.password }
          : null;
      } catch { return null; }
    },
    async save(input) {
      try { window.localStorage.setItem(FALLBACK_KEY, JSON.stringify(input)); } catch { /* storage may be unavailable */ }
    },
    async clear() {
      try { window.localStorage.removeItem(FALLBACK_KEY); } catch { /* storage may be unavailable */ }
    },
  };
}

/** Uses the desktop shell's OS-encrypted store when present; otherwise falls back to localStorage. */
export function rememberedLoginStore(): RememberedLoginStore {
  const bridge = typeof window !== 'undefined' ? window.fishagentDesktop : undefined;
  if (bridge?.loadRememberedLogin && bridge.saveRememberedLogin && bridge.clearRememberedLogin) {
    return {
      async load() { try { return await bridge.loadRememberedLogin!(); } catch { return null; } },
      async save(input) { try { await bridge.saveRememberedLogin!(input); } catch { /* ignore */ } },
      async clear() { try { await bridge.clearRememberedLogin!(); } catch { /* ignore */ } },
    };
  }
  return fallbackStore();
}
