import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../../../shared/ui/ToastProvider';
import { AccountProxyPanel } from './AccountProxyPanel';
import type { AccountProxySettingsController } from '../proxy-controller';

function makeController(overrides: Partial<AccountProxySettingsController> = {}): AccountProxySettingsController {
  return {
    state: {
      phase: 'success',
      error: null,
      data: {
        accountId: 'acc-1',
        mode: 'proxy',
        protocol: 'socks5h',
        host: '100.64.0.11',
        port: 10808,
        username: 'xyproxy',
        hasPassword: true,
        passwordFingerprint: 'abcd1234',
        failClosed: true,
        configVersion: 3,
        sharedEndpointAccountCount: 2,
        lastCheckStatus: 'ok',
        lastExitIp: '198.51.100.9',
        lastLatencyMs: 38,
        lastCheckedAt: '2026-12-16T00:00:00.000Z',
      },
    },
    testState: { phase: 'idle', result: null, error: null },
    tailscaleState: { phase: 'idle', status: null, error: null },
    reload: vi.fn(async () => undefined),
    save: vi.fn(async () => undefined),
    test: vi.fn(async () => null),
    clearTest: vi.fn(),
    refreshTailscaleStatus: vi.fn(async () => null),
    connectTailscale: vi.fn(async () => null),
    disconnectTailscale: vi.fn(async () => undefined),
    ...overrides,
  };
}

function renderPanel(props: Parameters<typeof AccountProxyPanel>[0]): string {
  return renderToStaticMarkup(createElement(ToastProvider, null, createElement(AccountProxyPanel, props)));
}

describe('AccountProxyPanel', () => {
  it('renders empty scope message when no account is selected', () => {
    const html = renderPanel({ controller: makeController(), accountId: undefined });
    expect(html).toContain('请先在账号管理中选择闲鱼账号');
  });

  it('renders loading state when fetching config', () => {
    const html = renderPanel({
      controller: makeController({ state: { phase: 'loading', data: null, error: null } }),
      accountId: 'acc-1',
    });
    expect(html).toContain('正在读取账号代理配置');
  });

  it('renders error state with retry action when initial load fails', () => {
    const html = renderPanel({
      controller: makeController({ state: { phase: 'error', data: null, error: 'NETWORK_ERROR' } }),
      accountId: 'acc-1',
    });
    expect(html).toContain('代理配置读取失败：NETWORK_ERROR');
    expect(html).toContain('重试');
  });
});
