import { useEffect, useState } from 'react';
import { desktopBridge, type DesktopInfo, type UpdateConfigInfo } from '../shared/desktop-bridge';
import { NOTIFY_SOUND_ENABLED_KEY, NOTIFY_SOUND_VOLUME_KEY } from './MessageNotifier';

function readSound(): { enabled: boolean; volume: number } {
  try {
    const enabled = window.localStorage.getItem(NOTIFY_SOUND_ENABLED_KEY) !== '0' && window.localStorage.getItem(NOTIFY_SOUND_ENABLED_KEY) !== 'false';
    const raw = Number(window.localStorage.getItem(NOTIFY_SOUND_VOLUME_KEY));
    return { enabled, volume: Number.isFinite(raw) && raw >= 0 && raw <= 1 ? raw : 1 };
  } catch { return { enabled: true, volume: 1 }; }
}

function formatSize(bytes?: number): string {
  if (!bytes) return '';
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}


async function apiJson<T = any>(path: string, init: RequestInit = {}): Promise<T> {
  const method = (init.method || 'GET').toUpperCase();
  const csrf = document.cookie.split('; ').find((part) => part.startsWith('csrf_token='))?.split('=')[1];
  const headers: Record<string, string> = { 'Content-Type': 'application/json', ...(init.headers as Record<string, string> | undefined) };
  if (method !== 'GET' && csrf) headers['X-CSRF-Token'] = decodeURIComponent(csrf);
  if (method !== 'GET') headers['Idempotency-Key'] = 'auto-polish-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
  const response = await fetch(path, { credentials: 'include', ...init, headers });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload?.success === false) throw new Error(payload?.message || '请求失败（' + response.status + '）');
  return (payload?.data ?? payload) as T;
}
function formatPolishResult(result: any): string {
  if (!result) return '';
  const when = result.at ? new Date(result.at).toLocaleString() : result.date || '';
  const parts = ['成功 ' + (result.totalOk ?? 0) + ' 件', '失败 ' + (result.totalFailed ?? 0) + ' 件'];
  const notes = (result.accounts || []).filter((item: any) => item.message).map((item: any) => (item.accountName || item.accountId) + '：' + item.message);
  return when + '，' + parts.join('，') + (notes.length ? '（' + notes.join('；') + '）' : '');
}

export function DesktopPreferences() {
  const bridge = desktopBridge();
  const [info, setInfo] = useState<DesktopInfo | null>(null);
  const [autoLaunch, setAutoLaunch] = useState(false);
  const [sound, setSound] = useState(readSound);
  const [updateText, setUpdateText] = useState('');
  const [checking, setChecking] = useState(false);
  const [config, setConfig] = useState<UpdateConfigInfo | null>(null);
  const [repo, setRepo] = useState('');
  const [branch, setBranch] = useState('main');
  const [mirrorsText, setMirrorsText] = useState('');
  const [configMessage, setConfigMessage] = useState('');
  const [backupBusy, setBackupBusy] = useState(false);
  const [backupMessage, setBackupMessage] = useState('');
  const [logName, setLogName] = useState('api');
  const [logText, setLogText] = useState('');
  const [diagMessage, setDiagMessage] = useState('');
  const [polishEnabled, setPolishEnabled] = useState(false);
  const [polishTime, setPolishTime] = useState('09:00');
  const [polishConfig, setPolishConfig] = useState<any | null>(null);
  const [polishBusy, setPolishBusy] = useState(false);
  const [polishMessage, setPolishMessage] = useState('');

  useEffect(() => {
    if (!bridge) return;
    void bridge.getDesktopInfo?.().then((data) => { setInfo(data); setAutoLaunch(Boolean(data.autoLaunch)); }).catch(() => undefined);
    void bridge.getUpdateConfig?.().then((cfg) => { setConfig(cfg); setRepo(cfg.repo || ''); setBranch(cfg.branch || 'main'); setMirrorsText((cfg.mirrors || []).join('\n')); }).catch(() => undefined);
  }, [bridge]);

  async function refreshLog(name = logName) {
    if (!bridge?.getLogs) return;
    try { const result = await bridge.getLogs(name); setLogText(result.text || '（暂无日志）'); } catch { setLogText('读取日志失败'); }
  }

  useEffect(() => { void refreshLog(logName); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [logName, bridge]);
  useEffect(() => {
    void apiJson('/api/v1/auto-polish').then((data) => {
      const config = data?.config;
      if (!config) return;
      setPolishConfig(config);
      setPolishEnabled(Boolean(config.enabled));
      setPolishTime(config.timeOfDay || '09:00');
    }).catch(() => undefined);
  }, []);

  async function saveAutoPolish() {
    setPolishBusy(true); setPolishMessage('');
    try {
      const data = await apiJson('/api/v1/auto-polish', { method: 'PUT', body: JSON.stringify({ enabled: polishEnabled, timeOfDay: polishTime, accountIds: polishConfig?.accountIds ?? [] }) });
      const config = data?.config;
      if (config) { setPolishConfig(config); setPolishEnabled(Boolean(config.enabled)); setPolishTime(config.timeOfDay || '09:00'); }
      setPolishMessage(config?.enabled ? '已开启：每天 ' + config.timeOfDay + ' 自动擦亮所有账号的在售商品（今天该时间已过则从明天开始）' : '已关闭定时自动擦亮');
    } catch (error) { setPolishMessage('保存失败：' + (error instanceof Error ? error.message : '未知错误')); }
    finally { setPolishBusy(false); }
  }

  async function runAutoPolishNow() {
    if (!window.confirm('将立即擦亮所有已登录账号的在售商品，会消耗闲鱼每日擦亮次数，确认继续？')) return;
    setPolishBusy(true); setPolishMessage('正在擦亮，请稍候…');
    try {
      const data = await apiJson('/api/v1/auto-polish/run', { method: 'POST', body: JSON.stringify({}) });
      const result = data?.result;
      setPolishMessage('擦亮完成：成功 ' + (result?.totalOk ?? 0) + ' 件，失败 ' + (result?.totalFailed ?? 0) + ' 件');
      void apiJson('/api/v1/auto-polish').then((fresh) => { if (fresh?.config) setPolishConfig(fresh.config); }).catch(() => undefined);
    } catch (error) { setPolishMessage('擦亮失败：' + (error instanceof Error ? error.message : '未知错误')); }
    finally { setPolishBusy(false); }
  }

  function previewSound() {
    try {
      const audio = new Audio('/sounds/dingdong.wav');
      audio.volume = sound.volume;
      void audio.play().catch(() => undefined);
    } catch { /* ignore */ }
  }

  function updateSound(patch: Partial<{ enabled: boolean; volume: number }>) {
    const next = { ...sound, ...patch };
    setSound(next);
    try {
      window.localStorage.setItem(NOTIFY_SOUND_ENABLED_KEY, next.enabled ? '1' : '0');
      window.localStorage.setItem(NOTIFY_SOUND_VOLUME_KEY, String(next.volume));
    } catch { /* ignore */ }
  }

  async function toggleAutoLaunch(enabled: boolean) {
    setAutoLaunch(enabled);
    const result = await bridge?.setAutoLaunch?.(enabled).catch(() => ({ ok: false, message: '设置失败' })) as { ok: boolean; message?: string } | undefined;
    if (result && !result.ok) setBackupMessage('设置开机自启失败：' + (result.message || '未知错误'));
  }

  async function checkUpdate() {
    if (!bridge?.checkForUpdates) { setUpdateText('更新功能仅在桌面版可用'); return; }
    setChecking(true); setUpdateText('');
    try {
      const result = await bridge.checkForUpdates();
      if (!result.ok) setUpdateText('检查失败：' + (result.error || '网络错误'));
      else if (result.hasUpdate) setUpdateText(`发现新版本 v${result.latestVersion}（当前 v${result.currentVersion}），可点击左侧「检测更新」下载安装。`);
      else setUpdateText(`当前已是最新版本 v${result.currentVersion}。`);
    } catch (e) { setUpdateText('检查失败：' + (e instanceof Error ? e.message : '未知错误')); }
    finally { setChecking(false); }
  }

  async function saveUpdateConfig() {
    const mirrors = mirrorsText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    const result = await bridge?.setUpdateConfig?.({ repo: repo.trim(), branch: branch.trim(), mirrors }).catch(() => ({ ok: false, message: '保存失败' }));
    setConfigMessage(result?.ok ? '更新线路已保存，下次检测更新生效。' : `保存失败：${result?.message || '未知错误'}`);
    void bridge?.getUpdateConfig?.().then((cfg) => setConfig(cfg)).catch(() => undefined);
  }

  async function backupNow() {
    if (!bridge?.backupData) return;
    setBackupBusy(true); setBackupMessage('正在备份数据库与账号数据…');
    try {
      const result = await bridge.backupData();
      setBackupMessage(result.ok ? `备份完成：${result.path}（${formatSize(result.size)}）` : `备份失败：${result.message || '未知错误'}`);
    } catch (e) { setBackupMessage('备份失败：' + (e instanceof Error ? e.message : '未知错误')); }
    finally { setBackupBusy(false); }
  }

  async function restoreNow() {
    if (!bridge?.restoreData) return;
    if (!window.confirm('恢复备份会覆盖当前所有账号、聊天、商品与卡密数据，软件将自动重启。确认继续？')) return;
    const result = await bridge.restoreData().catch(() => ({ ok: false, message: '启动恢复失败' })) as { ok: boolean; canceled?: boolean; message?: string };
    if (result.canceled) return;
    setBackupMessage(result.ok ? '正在关闭软件并恢复备份，完成后会自动重新打开……' : `恢复失败：${result.message || '未知错误'}`);
  }

  async function copyDiagnostics() {
    if (!bridge?.getDiagnostics) return;
    const text = await bridge.getDiagnostics().catch(() => '');
    const ok = await bridge.copyText?.(text).catch(() => false);
    setDiagMessage(ok ? '诊断信息（含最近日志）已复制到剪贴板，可直接粘贴发给开发者。' : '复制失败');
  }

  if (!bridge) return <article className="card panel desktop-prefs"><div className="desktop-prefs-head"><h2>桌面与通知</h2></div><p className="desktop-prefs-note">这些设置仅在 Windows 桌面版咸鱼助手中可用。</p></article>;

  return <article className="card panel desktop-prefs" data-testid="desktop-preferences">
    <div className="desktop-prefs-head"><div><p className="eyebrow">Desktop & Notifications</p><h2>桌面、通知与数据</h2><p>开机自启、提示音、更新线路、数据备份恢复与排错日志都在这里管理。</p></div><span className="settings-scope-chip">v{info?.version ?? '…'}</span></div>
    <div className="desktop-prefs-grid">
      <section className="desktop-prefs-card">
        <h3>启动与更新</h3>
        <label className="desktop-prefs-switch"><input type="checkbox" checked={autoLaunch} onChange={(event) => void toggleAutoLaunch(event.target.checked)} /><span><strong>开机自动启动</strong><small>登录 Windows 后在托盘后台运行，不弹出窗口</small></span></label>
        <div className="desktop-prefs-row"><button className="btn ghost" type="button" disabled={checking} onClick={() => void checkUpdate()}>{checking ? '检查中…' : '检查更新'}</button><button className="btn ghost" type="button" onClick={() => window.dispatchEvent(new CustomEvent('xianyu-open-update'))}>打开更新中心</button></div>
        {updateText && <p className="desktop-prefs-msg">{updateText}</p>}
        <div className="desktop-prefs-subhead">更新线路（留空使用默认：jsDelivr 国内加速 → GitHub 代理 → 直连）</div>
        <div className="desktop-prefs-fields">
          <label>GitHub 仓库<input type="text" value={repo} onChange={(event) => setRepo(event.target.value)} placeholder="owner/repo" /></label>
          <label>分支<input type="text" value={branch} onChange={(event) => setBranch(event.target.value)} placeholder="main" /></label>
        </div>
        <label className="desktop-prefs-multiline">自定义更新镜像（每行一个，支持 {`{file}`} 占位符）<textarea rows={2} value={mirrorsText} onChange={(event) => setMirrorsText(event.target.value)} placeholder="https://your-oss.example.com/updates/{file}" /></label>
        <div className="desktop-prefs-row"><button className="btn primary" type="button" onClick={() => void saveUpdateConfig()}>保存更新线路</button>{configMessage && <span className="desktop-prefs-msg">{configMessage}</span>}</div>
      </section>

      <section className="desktop-prefs-card">
        <h3>新消息提示音</h3>
        <label className="desktop-prefs-switch"><input type="checkbox" checked={sound.enabled} onChange={(event) => updateSound({ enabled: event.target.checked })} /><span><strong>叮咚提示音</strong><small>任意账号收到买家新消息时播放</small></span></label>
        <label className="desktop-prefs-volume">音量 <b>{Math.round(sound.volume * 100)}%</b><input type="range" min={0} max={100} value={Math.round(sound.volume * 100)} disabled={!sound.enabled} onChange={(event) => updateSound({ volume: Number(event.target.value) / 100 })} /></label>
        <div className="desktop-prefs-row"><button className="btn ghost btn-small" type="button" data-testid="preview-sound" disabled={!sound.enabled} onClick={previewSound}>试听提示音</button><span className="desktop-prefs-msg">点击播放一次叮咚声，检查音量是否合适</span></div>
        <p className="desktop-prefs-note">提示音使用内置 dingdong.wav；也可以在 Windows 音量合成器里单独调节「咸鱼助手」的音量。</p>
      </section>

      <section className="desktop-prefs-card" data-testid="auto-polish-card">
        <h3>定时自动擦亮</h3>
        <label className="desktop-prefs-switch"><input type="checkbox" checked={polishEnabled} onChange={(event) => setPolishEnabled(event.target.checked)} /><span><strong>每天定时擦亮在售商品</strong><small>到点后自动对所有已登录账号的在售商品各擦亮一次，已下架商品会跳过</small></span></label>
        <label className="desktop-prefs-volume">擦亮时间 <input type="time" value={polishTime} onChange={(event) => setPolishTime(event.target.value)} /></label>
        <div className="desktop-prefs-row">
          <button className="btn primary" type="button" disabled={polishBusy} onClick={() => void saveAutoPolish()}>{polishBusy ? '处理中…' : '保存擦亮设置'}</button>
          <button className="btn ghost" type="button" disabled={polishBusy} onClick={() => void runAutoPolishNow()}>立即擦亮一次</button>
        </div>
        {polishMessage && <p className="desktop-prefs-msg desktop-prefs-break">{polishMessage}</p>}
        {polishConfig?.lastResult && <p className="desktop-prefs-note desktop-prefs-break">上次执行：{formatPolishResult(polishConfig.lastResult)}</p>}
        <p className="desktop-prefs-note">软件需保持运行（关闭窗口后在托盘后台运行也能生效）；每天只自动执行一次。</p>
      </section>

      <section className="desktop-prefs-card">
        <h3>数据备份与恢复</h3>
        <p className="desktop-prefs-note">备份包含数据库（账号 Cookie、聊天、商品、卡密、订单）、加密密钥与图片附件，不包含浏览器缓存。</p>
        <div className="desktop-prefs-row">
          <button className="btn primary" type="button" disabled={backupBusy} onClick={() => void backupNow()}>{backupBusy ? '备份中…' : '立即备份数据'}</button>
          <button className="btn ghost" type="button" disabled={backupBusy} onClick={() => void restoreNow()}>从备份恢复…</button>
        </div>
        {backupMessage && <p className="desktop-prefs-msg desktop-prefs-break">{backupMessage}</p>}
        <p className="desktop-prefs-note">备份文件保存在软件目录 <code>data\backups\</code>：{info?.dataDir ? `${info.dataDir}\\backups` : 'data\\backups'}</p>
      </section>

      <section className="desktop-prefs-card">
        <h3>运行日志与排错</h3>
        <div className="desktop-prefs-row">
          <select value={logName} onChange={(event) => setLogName(event.target.value)} aria-label="选择日志文件">
            <option value="api">api.log（后端）</option>
            <option value="worker">worker.log（任务）</option>
            <option value="shell">shell.log（桌面壳）</option>
            <option value="updater">updater.log（更新）</option>
          </select>
          <button className="btn ghost" type="button" onClick={() => void refreshLog()}>刷新日志</button>
          <button className="btn ghost" type="button" onClick={() => void copyDiagnostics()}>复制诊断信息</button>
        </div>
        {diagMessage && <p className="desktop-prefs-msg">{diagMessage}</p>}
        <pre className="desktop-prefs-log">{logText || '点击「刷新日志」查看最近日志'}</pre>
      </section>
    </div>
  </article>;
}
