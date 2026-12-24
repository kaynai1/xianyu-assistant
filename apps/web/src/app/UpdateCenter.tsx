import { useEffect, useState } from 'react';
import { desktopBridge, type UpdateCheckResult, type UpdateProgress } from '../shared/desktop-bridge';

type UpdatePhase = 'idle' | 'checking' | 'result' | 'downloading' | 'downloaded' | 'installing' | 'error';

function formatSize(bytes?: number): string {
  if (!bytes || bytes <= 0) return '';
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function UpdateCenter() {
  const bridge = desktopBridge();
  const [open, setOpen] = useState(false);
  const [phase, setPhase] = useState<UpdatePhase>('idle');
  const [info, setInfo] = useState<UpdateCheckResult | null>(null);
  const [progress, setProgress] = useState<UpdateProgress | null>(null);
  const [error, setError] = useState('');
  const [currentVersion, setCurrentVersion] = useState('');
  const [hasUpdate, setHasUpdate] = useState(false);

  useEffect(() => {
    if (!bridge?.getAppVersion) return;
    void bridge.getAppVersion().then((result) => setCurrentVersion(result.version)).catch(() => undefined);
  }, [bridge]);

  useEffect(() => {
    if (!bridge?.checkForUpdates) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void bridge.checkForUpdates!().then((result) => { if (!cancelled && result.ok && result.hasUpdate) { setHasUpdate(true); if (result.currentVersion) setCurrentVersion(result.currentVersion); } }).catch(() => undefined);
    }, 2500);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [bridge]);

  useEffect(() => {
    const handler = () => openDialog();
    window.addEventListener('xianyu-open-update', handler);
    return () => window.removeEventListener('xianyu-open-update', handler);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!bridge?.subscribeUpdateProgress) return;
    bridge.subscribeUpdateProgress((next) => setProgress(next));
    return () => { bridge.subscribeUpdateProgress?.(null); };
  }, [bridge]);

  async function check() {
    if (!bridge?.checkForUpdates) { setError('更新功能仅在 Windows 桌面版咸鱼助手中可用'); setPhase('error'); return; }
    setPhase('checking');
    setError('');
    setInfo(null);
    setProgress(null);
    try {
      const result = await bridge.checkForUpdates();
      if (!result.ok) { setError(result.error || '检查更新失败'); setPhase('error'); return; }
      setInfo(result);
      if (result.currentVersion) setCurrentVersion(result.currentVersion);
      setHasUpdate(Boolean(result.hasUpdate));
      setPhase('result');
    } catch (e) {
      setError(e instanceof Error ? e.message : '检查更新失败');
      setPhase('error');
    }
  }

  async function download() {
    if (!bridge?.downloadUpdate) return;
    setPhase('downloading');
    setError('');
    setProgress(null);
    try {
      const result = await bridge.downloadUpdate();
      if (!result.ok) { setError(result.message || '下载更新失败'); setPhase('error'); return; }
      setPhase('downloaded');
    } catch (e) {
      setError(e instanceof Error ? e.message : '下载更新失败');
      setPhase('error');
    }
  }

  async function install() {
    if (!bridge?.installUpdate) return;
    setPhase('installing');
    setError('');
    try {
      const result = await bridge.installUpdate();
      if (!result.ok) { setError(result.message || '安装更新失败'); setPhase('error'); }
    } catch (e) {
      setError(e instanceof Error ? e.message : '安装更新失败');
      setPhase('error');
    }
  }

  function openDialog() {
    setOpen(true);
    setPhase('idle');
    setError('');
    setInfo(null);
    setProgress(null);
    void check();
  }

  const busy = phase === 'checking' || phase === 'downloading' || phase === 'installing';
  const close = () => { if (!busy) setOpen(false); };

  return <>
    <button type="button" className="sidebar-update-button" data-testid="check-update-button" title="检测更新，从国内加速线路下载新版本" onClick={openDialog}>
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v4m0 10v4M3 12h4m10 0h4M5.6 5.6l2.8 2.8m7.2 7.2 2.8 2.8m0-12.8-2.8 2.8m-7.2 7.2-2.8 2.8" /><circle cx="12" cy="12" r="3.2" /></svg>
      <span>检测更新</span>
      {hasUpdate && <i className="update-button-dot" title="有新版本可用" />}
      {currentVersion ? <small>v{currentVersion}</small> : null}
    </button>
    {open && <div className="update-modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) close(); }}>
      <div className="update-modal" role="dialog" aria-modal="true" aria-label="检测更新">
        <div className="update-modal-head">
          <div><p className="eyebrow">更新中心</p><h3>检测更新</h3></div>
          <button className="icon-button" type="button" aria-label="关闭更新窗口" onClick={close} disabled={busy}>×</button>
        </div>
        <div className="update-modal-body">
          {!bridge?.checkForUpdates && <p className="update-text">更新功能仅在 Windows 桌面版咸鱼助手中可用。</p>}
          {phase === 'checking' && <div className="update-loading"><span className="update-spinner" aria-hidden="true" /><span>正在检测更新，自动尝试国内加速线路…</span></div>}
          {phase === 'error' && <div className="update-error" role="alert">
            <strong>更新失败</strong>
            <p>{error}</p>
            {bridge?.checkForUpdates && <button className="btn ghost" type="button" onClick={() => void check()}>重试</button>}
          </div>}
          {phase === 'result' && info && (info.hasUpdate ? <div className="update-result">
            <div className="update-version-row"><span>当前版本 <b>v{info.currentVersion}</b></span><span className="update-arrow">→</span><span>最新版本 <b className="update-new-version">v{info.latestVersion}</b></span></div>
            <div className="update-meta">更新包大小 {formatSize(info.size) || '未知'}{info.source ? ` · 更新源 ${(() => { try { return new URL(info.source!).host; } catch { return info.source; } })()}` : ''}</div>
            {info.notes && <pre className="update-notes">{info.notes}</pre>}
            <div className="update-actions">
              <button className="btn ghost" type="button" onClick={close}>稍后再说</button>
              <button className="btn primary" type="button" data-testid="download-update-button" onClick={() => void download()}>立即下载更新</button>
            </div>
          </div> : <div className="update-uptodate">
            <strong>当前已是最新版本</strong>
            <p>版本 v{info.currentVersion}，无需更新。</p>
            <button className="btn ghost" type="button" onClick={close}>关闭</button>
          </div>)}
          {phase === 'downloading' && <div className="update-downloading">
            <div className="update-progress-head"><span>正在下载更新包…</span><b>{progress?.percent ?? 0}%</b></div>
            <div className="update-progress-track" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress?.percent ?? 0}><div className="update-progress-bar" style={{ width: `${progress?.percent ?? 0}%` }} /></div>
            <div className="update-progress-meta">
              <span>{progress ? `${formatSize(progress.received)} / ${formatSize(progress.total)}` : '正在连接线路…'}</span>
              {progress?.route && <span>线路 {progress.route}</span>}
            </div>
            <p className="update-hint">优先使用 jsDelivr 国内加速节点；某条线路慢或不通时会自动切换下一条。</p>
          </div>}
          {phase === 'downloaded' && <div className="update-downloaded">
            <strong>更新包已下载并通过校验</strong>
            <p>点击「重启并安装更新」，软件会自动关闭、替换程序文件并重新打开（期间约 10~20 秒）。</p>
            <div className="update-actions">
              <button className="btn ghost" type="button" onClick={close}>稍后再说</button>
              <button className="btn primary" type="button" data-testid="install-update-button" onClick={() => void install()}>重启并安装更新</button>
            </div>
          </div>}
          {phase === 'installing' && <div className="update-loading"><span className="update-spinner" aria-hidden="true" /><span>正在重启并安装更新，软件会自动重新打开，请稍候…</span></div>}
        </div>
      </div>
    </div>}
  </>;
}
