import { useEffect, useState } from 'react';
import { desktopBridge } from '../shared/desktop-bridge';

/** Floating window controls (settings + minimize / maximize / close) for the frameless rounded window. */
export function DesktopTitleBar() {
  const bridge = desktopBridge();
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    if (!bridge) return;
    const update = () => setMaximized(window.innerWidth >= window.screen.availWidth - 2 && window.innerHeight >= window.screen.availHeight - 2);
    update();
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, [bridge]);

  if (!bridge) return null;
  const openSettings = () => {
    try {
      window.history.pushState({}, '', '/settings');
      window.dispatchEvent(new PopStateEvent('popstate'));
    } catch { /* ignore */ }
  };
  return <div className="desktop-titlebar" data-testid="desktop-titlebar">
    <div className="desktop-titlebar-drag" />
    <div className="desktop-titlebar-actions">
      <button type="button" className="is-gear" aria-label="设置" title="设置" onClick={openSettings}>
        <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="3.2" /><path d="M12 2.8v2.4m0 13.6v2.4M4.5 7.2l2 1.2m11 7.2 2 1.2m0-9.6-2 1.2m-11 7.2-2 1.2" /></svg>
      </button>
      <span className="desktop-titlebar-divider" aria-hidden="true" />
      <button type="button" aria-label="最小化" title="最小化" onClick={() => bridge.minimizeWindow?.()}>
        <svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2 6h8" /></svg>
      </button>
      <button type="button" aria-label={maximized ? '向下还原' : '最大化'} title={maximized ? '向下还原' : '最大化'} onClick={() => bridge.toggleMaximizeWindow?.()}>
        <svg viewBox="0 0 12 12" aria-hidden="true">{maximized
          ? <><rect x="2.2" y="3.8" width="6" height="6" rx="1" /><path d="M4.2 3.8V3a1 1 0 0 1 1-1h3.6a1 1 0 0 1 1 1v3.6a1 1 0 0 1-1 1h-.8" /></>
          : <rect x="2.4" y="2.4" width="7.2" height="7.2" rx="1.2" />}</svg>
      </button>
      <button type="button" className="is-close" aria-label="关闭到托盘" title="关闭（最小化到托盘，右键托盘图标退出）" onClick={() => bridge.closeWindow?.()}>
        <svg viewBox="0 0 12 12" aria-hidden="true"><path d="m2.6 2.6 6.8 6.8m0-6.8-6.8 6.8" /></svg>
      </button>
    </div>
  </div>;
}
