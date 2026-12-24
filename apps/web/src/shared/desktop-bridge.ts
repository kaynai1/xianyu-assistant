export interface RememberedLoginPayload {
  email: string;
  password: string;
}

export interface UpdateCheckResult {
  ok: boolean;
  currentVersion: string;
  latestVersion?: string;
  hasUpdate?: boolean;
  notes?: string;
  publishedAt?: string;
  size?: number;
  sha256?: string;
  fileName?: string;
  source?: string;
  error?: string;
  details?: string[];
}

export interface UpdateDownloadResult {
  ok: boolean;
  message?: string;
  path?: string;
  size?: number;
  source?: string;
  version?: string;
}

export interface UpdateInstallResult {
  ok: boolean;
  message?: string;
}

export interface UpdateProgress {
  phase: 'connecting' | 'downloading' | 'done';
  received: number;
  total: number;
  percent: number;
  source?: string;
  route?: string;
}

export interface DesktopInfo {
  version: string;
  dataDir?: string;
  autoLaunch?: boolean;
}

export interface BackupResult {
  ok: boolean;
  path?: string;
  size?: number;
  message?: string;
  canceled?: boolean;
  started?: boolean;
}

export interface UpdateConfigInfo {
  repo: string;
  branch: string;
  mirrors: string[];
  configured?: boolean;
}

/** API exposed by the 咸鱼助手 Electron preload script (window.fishagentDesktop). */
export interface FishAgentDesktopBridge {
  loadRememberedLogin?: () => Promise<RememberedLoginPayload | null>;
  saveRememberedLogin?: (input: RememberedLoginPayload) => Promise<boolean>;
  clearRememberedLogin?: () => Promise<boolean>;
  minimizeWindow?: () => void;
  toggleMaximizeWindow?: () => void;
  closeWindow?: () => void;
  focusWindow?: () => void;
  showNotification?: (payload: { title: string; body: string; conversationId?: string; silent?: boolean }) => Promise<boolean>;
  subscribeNotificationClick?: (callback: ((payload: { conversationId?: string }) => void) | null) => void;
  checkForUpdates?: () => Promise<UpdateCheckResult>;
  downloadUpdate?: () => Promise<UpdateDownloadResult>;
  installUpdate?: () => Promise<UpdateInstallResult>;
  getAppVersion?: () => Promise<{ version: string; name?: string }>;
  subscribeUpdateProgress?: (callback: ((progress: UpdateProgress) => void) | null) => void;
  getDesktopInfo?: () => Promise<DesktopInfo>;
  setAutoLaunch?: (enabled: boolean) => Promise<{ ok: boolean; message?: string }>;
  backupData?: () => Promise<BackupResult>;
  restoreData?: () => Promise<BackupResult>;
  getDiagnostics?: () => Promise<string>;
  getLogs?: (name: string) => Promise<{ name: string; text: string }>;
  copyText?: (text: string) => Promise<boolean>;
  getUpdateConfig?: () => Promise<UpdateConfigInfo>;
  setUpdateConfig?: (config: { repo?: string; branch?: string; mirrors?: string[] }) => Promise<{ ok: boolean; message?: string }>;
  setTrayStatus?: (payload: { unread?: number }) => void;
}

declare global {
  interface Window {
    fishagentDesktop?: FishAgentDesktopBridge;
  }
}

export function desktopBridge(): FishAgentDesktopBridge | undefined {
  return typeof window !== 'undefined' ? window.fishagentDesktop : undefined;
}
