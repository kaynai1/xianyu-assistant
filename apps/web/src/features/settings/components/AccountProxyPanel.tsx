import { useEffect, useState, type FormEvent } from 'react';
import { Button } from '../../../shared/ui/Button';
import { Form } from '../../../shared/ui/Form';
import { InputField } from '../../../shared/ui/InputField';
import { SelectField } from '../../../shared/ui/SelectField';
import { Toast } from '../../../shared/ui/Toast';
import { useErrorToast } from '../../../shared/ui/useErrorToast';
import type { AccountProxySettingsController } from '../proxy-controller';
import type { AccountProxyMode, AccountProxyProtocol } from '../types';

interface ProxyDraft {
  mode: AccountProxyMode;
  protocol: AccountProxyProtocol;
  host: string;
  port: string;
  username: string;
  password: string;
  clearPassword: boolean;
  exitNodeIp: string;
  exitNodeName: string;
  tailscaleAuthKey: string;
}

const MODE_OPTIONS = [
  { value: 'direct', label: '服务器直连（未启用代理）' },
  { value: 'tailscale_exit_node', label: 'Tailscale 手机出口节点（推荐 · 手机免装代理 App）' },
  { value: 'proxy', label: '自定义 SOCKS5 / HTTP(S) 代理' },
] as const;

const PROTOCOL_OPTIONS = [
  { value: 'socks5h', label: 'SOCKS5（远程 DNS · 推荐）' },
  { value: 'http', label: 'HTTP 代理' },
  { value: 'https', label: 'HTTPS 代理' },
] as const;

export function AccountProxyPanel({
  controller,
  accountName,
  accountId,
  onSaved,
}: {
  controller: AccountProxySettingsController;
  accountName?: string;
  accountId?: string;
  onSaved?: () => void;
}) {
  const { state, testState, tailscaleState } = controller;
  useErrorToast(state.error, `account-proxy-${accountId ?? 'none'}`);
  const [draft, setDraft] = useState<ProxyDraft | null>(null);
  const [saveToastVisible, setSaveToastVisible] = useState(false);

  useEffect(() => {
    if (!state.data || state.data.accountId !== accountId) return;
    setDraft({
      mode: state.data.mode,
      protocol: state.data.protocol ?? 'socks5h',
      host: state.data.host ?? '',
      port: state.data.port ? String(state.data.port) : '10808',
      username: state.data.username ?? '',
      password: '',
      clearPassword: false,
      exitNodeIp: state.data.exitNodeIp ?? '',
      exitNodeName: state.data.exitNodeName ?? '',
      tailscaleAuthKey: '',
    });
  }, [accountId, state.data?.accountId, state.data?.configVersion]);

  useEffect(() => {
    if (!accountId || draft?.mode !== 'tailscale_exit_node') return;
    void controller.refreshTailscaleStatus();
  }, [accountId, draft?.mode]);

  // Auto-poll while waiting for interactive Tailscale web authorization.
  useEffect(() => {
    const status = tailscaleState.status;
    if (draft?.mode !== 'tailscale_exit_node' || !status?.gatewayReachable || status.running || !status.authUrl) {
      return;
    }
    const timer = window.setInterval(() => {
      void controller.refreshTailscaleStatus();
    }, 2_500);
    return () => window.clearInterval(timer);
  }, [draft?.mode, tailscaleState.status?.gatewayReachable, tailscaleState.status?.running, tailscaleState.status?.authUrl]);

  // Auto-select first online exit node if none chosen yet.
  useEffect(() => {
    const nodes = tailscaleState.status?.exitNodes ?? [];
    if (!draft || draft.mode !== 'tailscale_exit_node' || draft.exitNodeIp.trim() || nodes.length === 0) return;
    const preferred = nodes.find((node) => node.online) ?? nodes[0];
    if (!preferred) return;
    setDraft((current) => current && !current.exitNodeIp.trim()
      ? { ...current, exitNodeIp: preferred.ip, exitNodeName: preferred.hostName }
      : current);
  }, [draft?.mode, draft?.exitNodeIp, tailscaleState.status?.exitNodes]);

  useEffect(() => {
    if (state.phase !== 'saved') {
      setSaveToastVisible(false);
      return;
    }
    setSaveToastVisible(true);
    const timer = window.setTimeout(() => setSaveToastVisible(false), 5000);
    return () => window.clearTimeout(timer);
  }, [state.phase, state.data?.configVersion]);

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (!draft || !state.data || state.data.accountId !== accountId) return;
    try {
      await controller.save({
        mode: draft.mode,
        ...(draft.mode === 'proxy' ? {
          protocol: draft.protocol,
          host: draft.host.trim(),
          port: Number(draft.port),
          username: draft.username.trim() || undefined,
          password: draft.password.trim() || undefined,
          clearPassword: draft.clearPassword,
          failClosed: true,
        } : {}),
        ...(draft.mode === 'tailscale_exit_node' ? {
          exitNodeIp: draft.exitNodeIp.trim(),
          exitNodeName: draft.exitNodeName.trim() || undefined,
          failClosed: true,
        } : {}),
        expectedConfigVersion: state.data.configVersion,
      });
      onSaved?.();
    } catch {
      /* Error toast handled by controller state. */
    }
  }

  async function handleTest() {
    if (!draft || !accountId) return;
    await controller.test({
      mode: draft.mode,
      ...(draft.mode === 'proxy' ? {
        protocol: draft.protocol,
        host: draft.host.trim(),
        port: Number(draft.port),
        username: draft.username.trim() || undefined,
        password: draft.password.trim() || undefined,
        clearPassword: draft.clearPassword,
        failClosed: true,
      } : {}),
      ...(draft.mode === 'tailscale_exit_node' ? {
        exitNodeIp: draft.exitNodeIp.trim(),
        exitNodeName: draft.exitNodeName.trim() || undefined,
        failClosed: true,
      } : {}),
    });
  }

  async function handleConnectTailscale(useAuthKey: boolean) {
    if (!draft || !accountId) return;
    const authKey = useAuthKey ? draft.tailscaleAuthKey.trim() : undefined;
    const status = await controller.connectTailscale({
      authKey: authKey || undefined,
      exitNodeIp: draft.exitNodeIp.trim() || undefined,
      exitNodeName: draft.exitNodeName.trim() || undefined,
    });
    if (status?.running) {
      setDraft((current) => current ? { ...current, tailscaleAuthKey: '' } : current);
    }
  }

  if (!accountId) {
    return (
      <div className="settings-state empty">
        <strong>请先在账号管理中选择闲鱼账号</strong>
        <span>网络代理配置按闲鱼账号严格隔离，未选择账号时不会读取或修改任何代理。</span>
      </div>
    );
  }
  if ((state.phase === 'loading' || state.phase === 'idle') && !state.data) {
    return <div className="settings-state loading"><span className="settings-spinner" />正在读取账号代理配置…</div>;
  }
  if (state.phase === 'error' && !state.data) {
    return (
      <div className="settings-state error" role="alert">
        <strong>代理配置读取失败：{state.error}</strong>
        <Button variant="ghost" type="button" onClick={() => void controller.reload()}>重试</Button>
      </div>
    );
  }
  if (!draft || !state.data || state.data.accountId !== accountId) return null;

  const isCustomProxy = draft.mode === 'proxy';
  const isTailscaleMode = draft.mode === 'tailscale_exit_node';
  const saved = state.data;
  const savedProxyEnabled = saved.mode === 'proxy' || saved.mode === 'tailscale_exit_node';
  const activeStatusTone = !savedProxyEnabled
    ? 'info'
    : saved.lastCheckStatus === 'failed' || saved.lastErrorCode
      ? 'danger'
      : 'ok';
  const activeStatusLabel = !savedProxyEnabled
    ? '直连模式'
    : saved.lastCheckStatus === 'failed' || saved.lastErrorCode
      ? '代理异常（已拦截直连）'
      : saved.lastExitIp
        ? `代理已启用 · 出口 ${saved.lastExitIp}`
        : saved.mode === 'tailscale_exit_node' && saved.exitNodeName
          ? `Tailscale · ${saved.exitNodeName}`
          : '代理已启用';

  const tsStatus = tailscaleState.status;
  const tsNodes = tsStatus?.exitNodes ?? [];
  const exitNodeOptions = [
    ...tsNodes.map((node) => ({
      value: node.ip,
      label: `${node.hostName}（${node.ip} · ${node.os} · ${node.online ? '在线' : '离线'}）`,
    })),
    ...(draft.exitNodeIp.trim() && !tsNodes.some((node) => node.ip === draft.exitNodeIp.trim())
      ? [{ value: draft.exitNodeIp.trim(), label: `${draft.exitNodeName || draft.exitNodeIp.trim()}（${draft.exitNodeIp.trim()}）` }]
      : []),
  ];

  const canTestOrSave = isCustomProxy
    ? Boolean(draft.host.trim() && draft.port.trim())
    : isTailscaleMode
      ? Boolean(tsStatus?.running && draft.exitNodeIp.trim())
      : true;

  const sharedEndpointLabel = saved.mode === 'tailscale_exit_node'
    ? (saved.exitNodeName ? `${saved.exitNodeName} (${saved.exitNodeIp})` : saved.exitNodeIp)
    : `${saved.host}:${saved.port}`;

  return (
    <>
      {saveToastVisible && (
        <Toast
          message="账号代理配置已保存并生效，旧 IM 连接已自动重置为新出口。"
          tone="success"
          onDismiss={() => setSaveToastVisible(false)}
        />
      )}
      <div className="settings-content" data-account-proxy-panel>
        <article className="card panel settings-hero">
          <div>
            <p className="eyebrow">网络代理</p>
            <h2>账号网络代理</h2>
            <p>配置后，该账号在服务器侧的全部闲鱼流量（MTOP、IM 长连接、扫码/账密登录、验证浏览器与图片抓取）将强制且仅走此代理，并自动禁用前端原生验证以防混入本地 IP。</p>
          </div>
          <div className="account-proxy-hero-meta">
            <span className={`status-pill ${activeStatusTone}`} data-testid="proxy-status-pill">{activeStatusLabel}</span>
            <span className="settings-scope-chip">{accountName ?? accountId} · v{saved.configVersion}</span>
          </div>
        </article>

        {savedProxyEnabled && saved.sharedEndpointAccountCount > 0 && (
          <div className="account-proxy-notice warn" role="status" data-testid="proxy-shared-warning">
            <strong>多账号共享出口提示</strong>
            <span>当前另有 {saved.sharedEndpointAccountCount} 个闲鱼账号配置了相同的出口（{sharedEndpointLabel}），它们将共享同一公网出口 IP。若需不同账号彻底隔离出口 IP，请分别绑定不同的 Tailscale 出口设备。</span>
          </div>
        )}

        <Form className="card panel settings-editor account-proxy-editor" onSubmit={(event) => void handleSubmit(event)}>
          <div className="settings-form-grid">
            <SelectField
              fieldClassName="full"
              label="代理模式"
              data-testid="proxy-mode-select"
              value={draft.mode}
              options={MODE_OPTIONS}
              onChange={(event) => {
                controller.clearTest();
                setDraft((current) => current ? { ...current, mode: event.target.value as AccountProxyMode } : current);
              }}
            />

            {isTailscaleMode && (
              <>
                <div className="account-proxy-tailscale-bar full" data-testid="tailscale-status-bar">
                  <div className="account-proxy-tailscale-status">
                    <span className={`status-pill ${tsStatus?.running ? 'ok' : tsStatus?.gatewayReachable ? 'warn' : 'danger'}`}>
                      {tailscaleState.phase === 'connecting'
                        ? '正在接入 Tailnet…'
                        : tsStatus?.running
                          ? `已接入 Tailnet${tsStatus.selfIp ? ` · ${tsStatus.selfIp}` : ''}`
                          : tsStatus?.authUrl
                            ? '等待浏览器确认授权'
                            : tsStatus && !tsStatus.gatewayReachable
                              ? '托管网关未连通'
                              : '未接入 Tailnet'}
                    </span>
                    <small>
                      {tsStatus?.running
                        ? `已发现 ${tsNodes.filter((n) => n.online).length} 台在线出口设备`
                        : tailscaleState.error || '在下方填入 Tailscale Auth Key 自动接入，手机端仅需在 Tailscale App 开启 Exit Node。'}
                    </small>
                  </div>
                  <div className="account-proxy-tailscale-actions">
                    <Button
                      variant="ghost"
                      type="button"
                      data-testid="tailscale-refresh-button"
                      disabled={tailscaleState.phase === 'loading' || tailscaleState.phase === 'connecting'}
                      onClick={() => void controller.refreshTailscaleStatus()}
                    >
                      刷新状态
                    </Button>
                    {tsStatus?.running && (
                      <Button
                        variant="ghost"
                        type="button"
                        data-testid="tailscale-disconnect-button"
                        disabled={tailscaleState.phase === 'connecting'}
                        onClick={() => void controller.disconnectTailscale(true)}
                      >
                        重新授权
                      </Button>
                    )}
                  </div>
                </div>

                {!tsStatus?.running && (
                  <>
                    <InputField
                      fieldClassName="full"
                      label="Tailscale Auth Key"
                      data-testid="tailscale-authkey-input"
                      type="password"
                      autoComplete="off"
                      placeholder="输入 tskey-auth-...（在 Tailscale 控制台 Settings → Keys 生成，勾选 Reusable 可多账号复用）"
                      value={draft.tailscaleAuthKey}
                      onChange={(event) => {
                        setDraft((current) => current ? { ...current, tailscaleAuthKey: event.target.value } : current);
                      }}
                    />
                    <div className="account-proxy-tailscale-connect-row full">
                      <Button
                        variant="primary"
                        type="button"
                        data-testid="tailscale-connect-key-button"
                        disabled={tailscaleState.phase === 'connecting' || !draft.tailscaleAuthKey.trim()}
                        onClick={() => void handleConnectTailscale(true)}
                      >
                        {tailscaleState.phase === 'connecting' ? '接入中…' : '使用 Auth Key 自动接入'}
                      </Button>
                      <Button
                        variant="ghost"
                        type="button"
                        data-testid="tailscale-connect-web-button"
                        disabled={tailscaleState.phase === 'connecting'}
                        onClick={() => void handleConnectTailscale(false)}
                      >
                        无 Key 时使用网页授权链接
                      </Button>
                    </div>
                    {tsStatus?.authUrl && (
                      <div className="account-proxy-auth-url full" role="status" data-testid="tailscale-auth-url-box">
                        <span>请在新标签页打开下方链接完成一次 Tailscale 设备授权，授权后本页面会自动刷新设备列表：</span>
                        <a href={tsStatus.authUrl} target="_blank" rel="noreferrer">{tsStatus.authUrl}</a>
                      </div>
                    )}
                  </>
                )}

                {tsStatus?.running && (
                  <>
                    {exitNodeOptions.length > 0 ? (
                      <SelectField
                        label="选择出口设备"
                        data-testid="tailscale-exit-node-select"
                        value={draft.exitNodeIp}
                        options={exitNodeOptions}
                        onChange={(event) => {
                          controller.clearTest();
                          const ip = event.target.value;
                          const matched = tsNodes.find((n) => n.ip === ip);
                          setDraft((current) => current ? { ...current, exitNodeIp: ip, exitNodeName: matched?.hostName ?? current.exitNodeName } : current);
                        }}
                      />
                    ) : (
                      <div className="account-proxy-notice warn full" role="status">
                        <strong>暂未发现可用的 Tailscale 出口设备</strong>
                        <span>请在手机 Tailscale App 中开启「Run as exit node」，并在 Tailscale 控制台允许该设备作为出口节点后点击「刷新状态」。</span>
                      </div>
                    )}
                    <InputField
                      label="出口节点 IP"
                      data-testid="tailscale-exit-node-ip-input"
                      placeholder="例如 100.115.48.3"
                      value={draft.exitNodeIp}
                      onChange={(event) => {
                        controller.clearTest();
                        const ip = event.target.value;
                        const matched = tsNodes.find((n) => n.ip === ip.trim());
                        setDraft((current) => current ? { ...current, exitNodeIp: ip, exitNodeName: matched?.hostName ?? '' } : current);
                      }}
                      required
                    />
                  </>
                )}
              </>
            )}

            {isCustomProxy && (
              <>
                <SelectField
                  label="代理协议"
                  data-testid="proxy-protocol-select"
                  value={draft.protocol}
                  options={PROTOCOL_OPTIONS}
                  onChange={(event) => {
                    controller.clearTest();
                    setDraft((current) => current ? { ...current, protocol: event.target.value as AccountProxyProtocol } : current);
                  }}
                />
                <InputField
                  label="代理主机"
                  data-testid="proxy-host-input"
                  placeholder="Tailscale IP 或域名，如 100.64.0.11"
                  value={draft.host}
                  onChange={(event) => {
                    controller.clearTest();
                    setDraft((current) => current ? { ...current, host: event.target.value } : current);
                  }}
                  required
                />
                <InputField
                  label="端口"
                  data-testid="proxy-port-input"
                  type="number"
                  min={1}
                  max={65535}
                  placeholder="例如 10808"
                  value={draft.port}
                  onChange={(event) => {
                    controller.clearTest();
                    setDraft((current) => current ? { ...current, port: event.target.value } : current);
                  }}
                  required
                />
                <InputField
                  label="用户名（可选）"
                  data-testid="proxy-username-input"
                  placeholder="无认证可留空"
                  value={draft.username}
                  onChange={(event) => {
                    controller.clearTest();
                    setDraft((current) => current ? { ...current, username: event.target.value } : current);
                  }}
                />
                <InputField
                  fieldClassName="full"
                  label={saved.hasPassword ? '密码（已加密保存，留空保持不变）' : '密码（可选）'}
                  data-testid="proxy-password-input"
                  type="password"
                  autoComplete="new-password"
                  placeholder={saved.hasPassword ? '••••••••（留空不修改）' : '无认证可留空'}
                  value={draft.password}
                  disabled={draft.clearPassword}
                  onChange={(event) => {
                    controller.clearTest();
                    setDraft((current) => current ? { ...current, password: event.target.value } : current);
                  }}
                />
                {saved.hasPassword && (
                  <label className="settings-checkbox full">
                    <input
                      type="checkbox"
                      data-testid="proxy-clear-password"
                      checked={draft.clearPassword}
                      onChange={(event) => {
                        const checked = event.target.checked;
                        setDraft((current) => current ? { ...current, clearPassword: checked, password: checked ? '' : current.password } : current);
                      }}
                    />
                    清除已保存的代理密码（改为无密码认证）
                  </label>
                )}
              </>
            )}
          </div>

          <div className="account-proxy-note" data-testid="account-proxy-note">
            <strong>强隔离（Fail-Closed）与安全说明</strong>
            <span>1. 开启代理后，如手机/常开电脑离线或代理不可达，本账号请求将直接报错暂停，绝不回退到云服务器直连 IP，且不会误判为 Cookie 过期。</span>
            <span>2. 开启代理后，自动禁用「前端原生验证」，所有滑块/人工安全验证均在服务器代理内的远程浏览器完成。</span>
            <span>3. 代理密码与 Tailscale 节点状态仅存于服务端受保护区域；AI 大模型、对象存储与内部服务不走此代理。</span>
          </div>

          {(testState.phase === 'done' && testState.result) && (
            <div
              className={`account-proxy-test-result ${testState.result.ok ? 'ok' : 'error'}`}
              role="status"
              data-testid="proxy-test-result"
            >
              <strong>{testState.result.ok ? '连通性测试通过' : '连通性测试失败'}</strong>
              <div className="account-proxy-test-meta">
                {testState.result.exitIp && <span>当前出口 IP：{testState.result.exitIp}</span>}
                <span>耗时：{testState.result.latencyMs} ms</span>
                <span>闲鱼可达性：{testState.result.xianyuReachable ? '可达' : '不可达'}</span>
                {testState.result.errorMessage && <span>原因：{testState.result.errorMessage}</span>}
              </div>
            </div>
          )}

          {testState.phase === 'error' && testState.error && (
            <div className="account-proxy-test-result error" role="alert" data-testid="proxy-test-result">
              <strong>测试请求失败</strong>
              <div className="account-proxy-test-meta"><span>{testState.error}</span></div>
            </div>
          )}

          {testState.phase === 'idle' && saved.lastCheckedAt && (
            <div className={`account-proxy-test-result ${saved.lastCheckStatus === 'ok' ? 'ok' : 'error'}`} data-testid="proxy-last-check">
              <strong>最近一次连通检查（{formatTime(saved.lastCheckedAt)}）</strong>
              <div className="account-proxy-test-meta">
                {saved.lastExitIp && <span>出口 IP：{saved.lastExitIp}</span>}
                {saved.lastLatencyMs !== undefined && <span>耗时：{saved.lastLatencyMs} ms</span>}
                {saved.lastErrorMessage && <span>异常：{saved.lastErrorMessage}</span>}
              </div>
            </div>
          )}

          <div className="modal-actions account-proxy-actions">
            <Button
              variant="ghost"
              type="button"
              data-testid="proxy-test-button"
              disabled={testState.phase === 'testing' || state.phase === 'submitting' || !canTestOrSave}
              onClick={() => void handleTest()}
            >
              {testState.phase === 'testing' ? '测试中…' : '测试连通性并查看出口 IP'}
            </Button>
            <Button
              variant="primary"
              type="submit"
              data-testid="proxy-save-button"
              disabled={state.phase === 'submitting' || !canTestOrSave}
            >
              {state.phase === 'submitting' ? '保存中…' : '保存代理配置'}
            </Button>
          </div>
        </Form>
      </div>
    </>
  );
}

function formatTime(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString('zh-CN', { hour12: false });
}
