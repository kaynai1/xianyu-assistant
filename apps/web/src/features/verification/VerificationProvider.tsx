import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ApiError } from '../../api/http';
import { createVerificationApi, verificationSocketUrl, type VerificationApi, type VerificationTransport } from './api';
import { controlledVerificationSession, mergeSession, pendingVerificationSelection, projectVerificationSelection, sameVerificationSubject,
  terminal, type PendingVerificationSelection, type VerificationSession } from './model';
import { VerificationPanel } from './VerificationPanel';
import './verification.css';
import { acquireVerificationClient } from './client-identity';
import { VerificationDialog } from './VerificationDialog';
import { Button } from '../../shared/ui/Button';

interface VerificationContextValue {
  enabled: boolean; api: VerificationApi; clientId: string; baseUrl: string; sessions: VerificationSession[];
  update(session: VerificationSession): void; open(id?: string): void;
  retry(subject: VerificationSession['subject']): Promise<void>;
  embedded(loginId: string, mounted: boolean): void; nextSequence(id: string): number;
  registerRelease(id: string, handler?: () => Promise<void>): void;
  releaseSession(id: string): Promise<void>;
}
const Context = createContext<VerificationContextValue | null>(null);
export const useVerification = () => useContext(Context);

export function VerificationProvider({ transport, baseUrl = '', accountLabels = {}, children }: { transport: VerificationTransport; baseUrl?: string; accountLabels?: Record<string, string>; children: ReactNode }) {
  const api = useMemo(() => createVerificationApi(transport), [transport]);
  const [enabled, setEnabled] = useState(false), [sessions, setSessions] = useState<VerificationSession[]>([]);
  const [selected, setSelected] = useState<string>(), [opened, setOpened] = useState(true);
  const [embedded, setEmbedded] = useState<Map<string, number>>(new Map());
  const [notice, setNotice] = useState('');
  const [dismissedEntry, setDismissedEntry] = useState<string>(), [connecting, setConnecting] = useState(false);
  const [connectionRevision, setConnectionRevision] = useState(0);
  const [confirmClose, setConfirmClose] = useState(false), [closeBusy, setCloseBusy] = useState(false);
  const releases = useRef(new Map<string, () => Promise<void>>());
  const sequence = useRef(new Map<string, number>());
  const [clientId, setClientId] = useState('');
  const rowsRef = useRef(sessions); rowsRef.current = sessions;
  const selectedRef = useRef(selected); selectedRef.current = selected;
  const clientIdRef = useRef(clientId); clientIdRef.current = clientId;
  const pendingSelection = useRef<PendingVerificationSelection | undefined>(undefined);
  const retainedSelection = useRef<string | undefined>(undefined);
  const select = useCallback((id?: string) => { selectedRef.current = id; setSelected(id); }, []);
  const applySessions = useCallback((rows: VerificationSession[]) => {
    rowsRef.current = rows; setSessions(rows);
    const next = projectVerificationSelection(rows, selectedRef.current, clientIdRef.current, pendingSelection.current, retainedSelection.current);
    pendingSelection.current = next.pending; retainedSelection.current = next.retainedSelection; select(next.selected);
  }, [select]);
  useEffect(() => { let closed = false; let identity: Awaited<ReturnType<typeof acquireVerificationClient>> | undefined;
    void acquireVerificationClient().then(result => { identity = result; if (closed) result.close(); else setClientId(result.id); });
    return () => { closed = true; identity?.close(); };
  }, []);
  const update = useCallback((session: VerificationSession) => {
    const isNew = !rowsRef.current.some(row => row.id === session.id);
    const targeted = pendingSelection.current && sameVerificationSubject(pendingSelection.current.subject, session.subject)
      && !pendingSelection.current.knownTerminalIds.includes(session.id);
    applySessions(mergeSession(rowsRef.current, session));
    if (!terminal(session)) {
      setNotice('');
    }
    if ((isNew && !terminal(session)) || targeted) setOpened(true);
  }, [applySessions]);
  useEffect(() => {
    if (!clientId) return;
    setConnecting(true);
    let stopped = false, socket: WebSocket | undefined, reconnect: ReturnType<typeof setTimeout> | undefined;
    let focused = document.hasFocus();
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    const presence = () => { if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'presence', clientInstanceId: clientId, visible: focused && document.visibilityState === 'visible' && document.hasFocus() })); };
    const blur = () => { focused = false; presence(); };
    const focus = () => { focused = true; presence(); };
    const connect = () => {
      if (stopped) return;
      socket = new WebSocket(verificationSocketUrl(`/api/v1/verification-events?clientInstanceId=${encodeURIComponent(clientId)}`, baseUrl));
      socket.onopen = () => { presence(); if (heartbeat) clearInterval(heartbeat); heartbeat = setInterval(presence, 2_000); };
      socket.onmessage = event => {
        if (typeof event.data !== 'string') return;
        try {
          const payload = JSON.parse(event.data);
          if (Array.isArray(payload.sessions)) {
            applySessions([...rowsRef.current.filter(terminal), ...payload.sessions.filter((s: VerificationSession) => !terminal(s))]);
          }
          if (payload.session) {
            const next = payload.session as VerificationSession;
            const previous = rowsRef.current.find(row => row.id === next.id);
            if (previous && next.eventSequence > previous.eventSequence + 1) void api.get(next.id).then(update).catch(() => undefined);
            else update(next);
          }
        } catch { /* Malformed frames do not grant control. */ }
      };
      socket.onclose = event => {
        if (heartbeat) clearInterval(heartbeat);
        if (!stopped && event.code === 1008) void api.list().catch(() => { if (!stopped) { setSessions([]); setEnabled(false); } });
        if (!stopped) reconnect = setTimeout(connect, 1_000);
      };
    };
    void api.list().then(result => {
      if (stopped) return;
      setEnabled(true); setNotice(''); applySessions(result.sessions); connect();
    }).catch(error => {
      if (stopped) return;
      const payload = error instanceof ApiError ? error.payload as { error?: { code?: string } } | undefined : undefined;
      if (error instanceof ApiError && (error.status === 404 || error.status === 503 && payload?.error?.code === 'VERIFICATION_DISABLED')) {
        setEnabled(false); applySessions([]); setNotice(''); return;
      }
      setNotice('验证状态暂不可用，请刷新后重试。');
    }).finally(() => { if (!stopped) setConnecting(false); });
    document.addEventListener('visibilitychange', presence);
    window.addEventListener('blur', blur); window.addEventListener('focus', focus);
    return () => { stopped = true; socket?.close(); if (reconnect) clearTimeout(reconnect); if (heartbeat) clearInterval(heartbeat); document.removeEventListener('visibilitychange', presence); window.removeEventListener('blur', blur); window.removeEventListener('focus', focus); };
  }, [api, baseUrl, clientId, update, applySessions, connectionRevision]);
  const open = useCallback((id?: string) => {
    const controlled = controlledVerificationSession(rowsRef.current, clientId);
    if (controlled && id && controlled.id !== id) {
      select(controlled.id); setOpened(true); setNotice('请先交接当前人工验证，再切换其他账号。'); return;
    }
    pendingSelection.current = undefined;
    retainedSelection.current = id;
    if (id) select(id); setOpened(true); setNotice('');
  }, [clientId, select]);
  const retry = useCallback(async (subject: VerificationSession['subject']) => {
    const controlled = controlledVerificationSession(rowsRef.current, clientId);
    if (controlled && !sameVerificationSubject(controlled.subject, subject)) {
      select(controlled.id); setOpened(true); setNotice('请先交接当前人工验证，再切换其他账号。'); return;
    }
    const requested = pendingVerificationSelection(rowsRef.current, subject);
    pendingSelection.current = requested;
    setNotice('正在获取新的验证画面…'); setOpened(true);
    try { const result = await api.retry(subject); if (result.session) update(result.session); }
    catch (error) {
      if (pendingSelection.current === requested) pendingSelection.current = undefined;
      setNotice(error instanceof Error ? error.message : '无法发起验证，请重试。'); throw error;
    }
  }, [api, clientId, select, update]);
  const registerEmbedded = useCallback((id: string, mounted: boolean) => setEmbedded(previous => {
    const next = new Map(previous), count = (next.get(id) ?? 0) + (mounted ? 1 : -1);
    if (count > 0) next.set(id, count); else next.delete(id); return next;
  }), []);
  const nextSequence = useCallback((id: string) => {
    let last = sequence.current.get(id);
    try { last ??= Number(sessionStorage.getItem(`verification-sequence:${id}`)) || 0; } catch { last ??= 0; }
    const next = last + 1; sequence.current.set(id, next);
    try { sessionStorage.setItem(`verification-sequence:${id}`, String(next)); } catch { /* Current page still preserves ordering. */ }
    return next;
  }, []);
  const registerRelease = useCallback((id: string, handler?: () => Promise<void>) => { if (handler) releases.current.set(id, handler); else releases.current.delete(id); }, []);
  const releaseSession = useCallback(async (id: string) => { const release = releases.current.get(id); if (!release) throw new Error('验证连接正在恢复'); await release(); }, []);
  const value = useMemo(() => ({ enabled, api, clientId, baseUrl, sessions, update, open, retry, embedded: registerEmbedded, nextSequence, registerRelease, releaseSession }), [enabled, api, clientId, baseUrl, sessions, update, open, retry, registerEmbedded, nextSequence, registerRelease, releaseSession]);
  const active = sessions.filter(row => !terminal(row));
  const entryKey = JSON.stringify([notice, active.map(row => row.id)]);
  const current = sessions.find(row => row.id === selected) ?? active[0];
  const isEmbedded = Boolean(current?.subject.loginSessionId && embedded.has(current.subject.loginSessionId));
  const closeHandsToSystem = current?.autoAllowed === true && current.presentationKind !== 'native_iframe';
  const label = (row: VerificationSession) => row.subject.accountId ? accountLabels[row.subject.accountId] || '闲鱼账号' : '扫码登录的闲鱼账号';
  return <Context.Provider value={value}>{children}
    {(enabled && active.length > 0 || notice) && dismissedEntry !== entryKey && <div className="verification-entry card" role="status">
      <span>{notice || `${active.length} 个验证处理中`}</span>
      <Button type="button" disabled={connecting} onClick={() => { if (enabled) open(active[0]?.id); else { setConnecting(true); setConnectionRevision(value => value + 1); } }}>{enabled ? '查看验证' : connecting ? '连接中…' : '重试连接'}</Button>
      <button type="button" className="icon-button" aria-label="关闭验证提示" onClick={() => setDismissedEntry(entryKey)}>×</button>
    </div>}
    {enabled && opened && current && !isEmbedded && <VerificationDialog title={label(current)} onClose={() => current.state === 'human_active' && current.controller?.clientId === clientId ? setConfirmClose(true) : setOpened(false)}>
      {confirmClose && <div className="verification-close-confirm" role="alertdialog" aria-label="交接人工验证"><p>{closeHandsToSystem ? '交给系统后再关闭验证窗口？' : '结束本次人工验证并关闭窗口？本轮将停止。'}</p><div className="modal-actions verification-actions"><Button variant="ghost" type="button" disabled={closeBusy} onClick={() => setConfirmClose(false)}>继续人工操作</Button><Button variant="primary" type="button" disabled={closeBusy} onClick={() => {
        const release = releases.current.get(current.id); if (!release) { setNotice('正在重连，请等待控制状态更新后再交接。'); return; }
        setCloseBusy(true); void release().then(() => { setConfirmClose(false); setOpened(false); }).catch(() => setNotice('交接未完成，请等待状态更新。')).finally(() => setCloseBusy(false));
      }}>{closeBusy ? '正在结束…' : closeHandsToSystem ? '交给系统并关闭' : '结束人工并关闭'}</Button></div></div>}
      {active.some(row => row.id !== current.id) && <nav className="verification-queue" aria-label="待验证账号">{active.map(row => <Button type="button" key={row.id} disabled={row.id !== current.id && current.state === 'human_active'} aria-current={row.id === current.id ? 'true' : undefined} onClick={() => open(row.id)}>{label(row)}</Button>)}</nav>}
      <VerificationPanel key={current.id} session={current} onDismiss={() => setOpened(false)} />
    </VerificationDialog>}
  </Context.Provider>;
}

export function VerificationAccountActions({ accountId }: { accountId: string }) {
  const verification = useVerification(); const [busy, setBusy] = useState(false), [error, setError] = useState(''); const [guideOpen, setGuideOpen] = useState(false);
  if (!verification?.enabled) return null;
  const active = verification.sessions.find(row => row.subject.accountId === accountId && !terminal(row));
  return <><button type="button" className="btn ghost" disabled={busy} onClick={() => {
    if (active) { verification.open(active.id); return; }
    setBusy(true); setError(''); void verification.retry({ accountId }).catch(() => setError('验证发起失败，请重试。')).finally(() => setBusy(false));
  }}>{busy ? '准备中…' : active ? '查看验证' : '重试'}</button><button type="button" className="btn ghost btn-small" data-testid="verify-guide-open" onClick={() => setGuideOpen(true)}>验证引导</button>{error && <small role="alert">{error}</small>}
  {guideOpen && <div className="modal-backdrop" role="presentation" onClick={(event) => { if (event.target === event.currentTarget) setGuideOpen(false); }}><div className="card modal-card verify-guide-modal" role="dialog" aria-modal="true" aria-label="安全验证引导" data-testid="verify-guide-modal">
    <div className="modal-head"><div><p className="eyebrow">Verification Guide</p><h3>怎么完成闲鱼安全验证</h3></div><button type="button" className="icon-button" aria-label="关闭验证引导" onClick={() => setGuideOpen(false)}>×</button></div>
    <ol className="verify-guide-steps">
      <li><strong>保持手机闲鱼已登录同一账号</strong><span>闲鱼验证通常需要在手机闲鱼 App 里确认，请确保手机和电脑登录的是同一个闲鱼账号。</span></li>
      <li><strong>点击「重试」发起新的验证</strong><span>系统会在内置浏览器打开安全验证页面；如果之前已经发起过，按钮会显示「查看验证」，直接点它继续即可。</span></li>
      <li><strong>在弹出的验证画面里按提示操作</strong><span>可能是拖动滑块、点选文字或手机扫码确认，请按页面提示完成，不要关闭验证窗口。</span></li>
      <li><strong>等待自动恢复</strong><span>验证通过后窗口会自动关闭，账号状态变为「在线」，无需重新登录；若仍提示验证，请隔 10 分钟再试，避免频繁触发风控。</span></li>
      <li><strong>仍然失败怎么办</strong><span>可以在「账号管理」对该账号重新「授权」登录，或到设置页复制诊断信息发给开发者排查。</span></li>
    </ol>
    <div className="modal-actions"><Button variant="primary" type="button" onClick={() => { setGuideOpen(false); if (active) verification.open(active.id); else { setBusy(true); setError(''); void verification.retry({ accountId }).catch(() => setError('验证发起失败，请重试。')).finally(() => setBusy(false)); } }}>{active ? '查看验证' : '开始验证'}</Button><Button variant="ghost" type="button" onClick={() => setGuideOpen(false)}>我知道了</Button></div>
  </div></div>}
  </>;
}
export function VerificationQrPanel({ loginSessionId }: { loginSessionId: string }) {
  const verification = useVerification();
  const register = verification?.embedded;
  useEffect(() => { register?.(loginSessionId, true); return () => register?.(loginSessionId, false); }, [loginSessionId, register]);
  const session = verification?.sessions.find(row => row.subject.loginSessionId === loginSessionId && !terminal(row))
    ?? verification?.sessions.filter(row => row.subject.loginSessionId === loginSessionId).at(-1);
  return session ? <VerificationPanel key={session.id} session={session} /> : <p role="status">正在准备验证画面，登录流程会在后台继续。</p>;
}

export function useVerificationQrHost(loginSessionId?: string) {
  const register = useVerification()?.embedded;
  useEffect(() => {
    if (!loginSessionId) return;
    register?.(loginSessionId, true);
    return () => register?.(loginSessionId, false);
  }, [loginSessionId, register]);
}
