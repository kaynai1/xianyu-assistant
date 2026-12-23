import { randomBytes, timingSafeEqual } from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import net from 'node:net';
import tls from 'node:tls';
import { SocksClient } from 'socks';
import {
  AccountProxyError,
  classifyProxyTransportError,
  formatProxyEndpointLabel,
  type ResolvedAccountProxy,
} from './account-proxy-policy.js';

export interface ChromiumProxyLaunchConfig {
  proxy?: {
    server: string;
    username?: string;
    password?: string;
    bypass?: string;
  };
  extraArgs: string[];
  close: () => Promise<void>;
}

/**
 * Chromium natively supports HTTP proxy authentication and unauthenticated SOCKS5,
 * but cannot authenticate to SOCKS5 proxies with username/password.
 *
 * When an account configures authenticated SOCKS5h (or an HTTPS upstream proxy),
 * we spawn an ephemeral, single-account loopback HTTP CONNECT bridge bound strictly
 * to 127.0.0.1:<random> with a per-launch random Proxy-Authorization token.
 * Credentials never appear in Chromium CLI arguments or profile files, and the
 * bridge closes immediately when the BrowserContext closes.
 */
export async function startChromiumProxyBridge(
  upstream: ResolvedAccountProxy,
  timeoutMs = 20_000,
): Promise<ChromiumProxyLaunchConfig> {
  if (upstream.mode !== 'proxy' || !upstream.protocol || !upstream.host || !upstream.port) {
    throw new AccountProxyError('ACCOUNT_PROXY_CONFIG_INVALID', '无效的上游代理配置');
  }

  const localUser = `xyb-${randomBytes(8).toString('hex')}`;
  const localPass = randomBytes(16).toString('base64url');
  const expectedAuth = Buffer.from(`Basic ${Buffer.from(`${localUser}:${localPass}`).toString('base64')}`);
  const activeSockets = new Set<net.Socket>();
  const endpointLabel = formatProxyEndpointLabel(upstream);

  const trackSocket = (socket: net.Socket) => {
    activeSockets.add(socket);
    socket.once('close', () => { activeSockets.delete(socket); });
  };

  const verifyProxyAuth = (headers: http.IncomingHttpHeaders): boolean => {
    const raw = headers['proxy-authorization'];
    if (typeof raw !== 'string') return false;
    const supplied = Buffer.from(raw);
    if (supplied.length !== expectedAuth.length) return false;
    return timingSafeEqual(supplied, expectedAuth);
  };

  const server = http.createServer((req: IncomingMessage, res: ServerResponse) => {
    if (!verifyProxyAuth(req.headers)) {
      res.writeHead(407, { 'Proxy-Authenticate': 'Basic realm="xianyu-proxy-bridge"' });
      res.end('Proxy Authentication Required');
      return;
    }
    let target: URL;
    try {
      target = new URL(req.url ?? '');
    } catch {
      res.writeHead(400);
      res.end('Bad Request');
      return;
    }
    const destHost = target.hostname;
    const destPort = Number(target.port || (target.protocol === 'https:' ? 443 : 80));
    void dialUpstreamTunnel(upstream, destHost, destPort, timeoutMs)
      .then((upstreamSocket) => {
        trackSocket(upstreamSocket);
        const targetSocket = target.protocol === 'https:'
          ? tls.connect({ socket: upstreamSocket, servername: destHost })
          : upstreamSocket;
        const headers: Record<string, string | string[]> = {};
        for (const [k, v] of Object.entries(req.headers)) {
          if (v === undefined) continue;
          const lower = k.toLowerCase();
          if (lower === 'proxy-authorization' || lower === 'proxy-connection') continue;
          headers[k] = v;
        }
        headers.host = target.host;
        const path = `${target.pathname}${target.search}`;
        const proxyReq = http.request(
          {
            method: req.method,
            host: destHost,
            port: destPort,
            path,
            headers,
            createConnection: () => targetSocket,
          },
          (proxyRes) => {
            res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
            proxyRes.pipe(res);
          },
        );
        proxyReq.on('error', () => {
          if (!res.headersSent) res.writeHead(502);
          res.end('Bad Gateway');
          upstreamSocket.destroy();
        });
        req.pipe(proxyReq);
      })
      .catch(() => {
        if (!res.headersSent) res.writeHead(502);
        res.end(`Upstream proxy unreachable (${endpointLabel ?? 'proxy'})`);
      });
  });

  server.on('connect', (req: IncomingMessage, clientSocket: net.Socket, head: Buffer) => {
    trackSocket(clientSocket);
    if (!verifyProxyAuth(req.headers)) {
      clientSocket.write('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="xianyu-proxy-bridge"\r\nConnection: close\r\n\r\n');
      clientSocket.destroy();
      return;
    }
    const authority = parseConnectAuthority(req.url ?? '');
    if (!authority) {
      clientSocket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      clientSocket.destroy();
      return;
    }
    void dialUpstreamTunnel(upstream, authority.host, authority.port, timeoutMs)
      .then((upstreamSocket) => {
        trackSocket(upstreamSocket);
        if (clientSocket.destroyed) {
          upstreamSocket.destroy();
          return;
        }
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length > 0) upstreamSocket.write(head);
        upstreamSocket.pipe(clientSocket);
        clientSocket.pipe(upstreamSocket);
        const teardown = () => {
          clientSocket.destroy();
          upstreamSocket.destroy();
        };
        clientSocket.once('error', teardown);
        upstreamSocket.once('error', teardown);
        clientSocket.once('close', () => upstreamSocket.destroy());
        upstreamSocket.once('close', () => clientSocket.destroy());
      })
      .catch(() => {
        if (!clientSocket.destroyed) {
          clientSocket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
          clientSocket.destroy();
        }
      });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address() as AddressInfo | null;
  if (!address || typeof address.port !== 'number') {
    server.close();
    throw new AccountProxyError('ACCOUNT_PROXY_UNREACHABLE', '无法启动本地浏览器代理桥接端口');
  }

  let closed = false;
  return {
    proxy: {
      server: `http://127.0.0.1:${address.port}`,
      username: localUser,
      password: localPass,
    },
    extraArgs: buildChromiumAntiLeakArgs(),
    close: async () => {
      if (closed) return;
      closed = true;
      for (const socket of activeSockets) socket.destroy();
      activeSockets.clear();
      await new Promise<void>((resolve) => { server.close(() => resolve()); });
    },
  };
}

export function buildChromiumAntiLeakArgs(): string[] {
  return [
    '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1',
    '--disable-quic',
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    '--enforce-webrtc-ip-permission-check',
  ];
}

export async function dialUpstreamTunnel(
  upstream: ResolvedAccountProxy,
  destHost: string,
  destPort: number,
  timeoutMs = 20_000,
): Promise<net.Socket> {
  const endpointLabel = formatProxyEndpointLabel(upstream);
  if (!upstream.protocol || !upstream.host || !upstream.port) {
    throw new AccountProxyError('ACCOUNT_PROXY_CONFIG_INVALID', '代理配置不完整');
  }
  if (upstream.protocol === 'socks5h') {
    try {
      const { socket } = await SocksClient.createConnection({
        proxy: {
          host: upstream.host,
          port: upstream.port,
          type: 5,
          ...(upstream.username !== undefined ? { userId: upstream.username } : {}),
          ...(upstream.password !== undefined ? { password: upstream.password } : {}),
        },
        command: 'connect',
        destination: {
          // Always pass hostname string so DNS resolves remotely on the proxy (socks5h).
          host: destHost,
          port: destPort,
        },
        timeout: timeoutMs,
      });
      return socket;
    } catch (error) {
      throw classifyProxyTransportError(error, endpointLabel);
    }
  }

  // Upstream HTTP or HTTPS CONNECT proxy
  return new Promise<net.Socket>((resolve, reject) => {
    const isHttpsProxy = upstream.protocol === 'https';
    const socket = isHttpsProxy
      ? tls.connect({ host: upstream.host!, port: upstream.port!, servername: net.isIP(upstream.host!) ? undefined : upstream.host! })
      : net.connect({ host: upstream.host!, port: upstream.port! });

    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new AccountProxyError('ACCOUNT_PROXY_TIMEOUT', `代理隧道握手超时 (${endpointLabel})`));
    }, timeoutMs);

    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      reject(classifyProxyTransportError(err, endpointLabel));
    };

    socket.once('error', fail);
    socket.once('close', () => { if (!settled) fail(new Error('PROXY_SOCKET_CLOSED')); });

    const onConnected = () => {
      const authority = net.isIP(destHost) === 6 ? `[${destHost}]:${destPort}` : `${destHost}:${destPort}`;
      const lines = [
        `CONNECT ${authority} HTTP/1.1`,
        `Host: ${authority}`,
      ];
      if (upstream.username || upstream.password) {
        const token = Buffer.from(`${upstream.username ?? ''}:${upstream.password ?? ''}`).toString('base64');
        lines.push(`Proxy-Authorization: Basic ${token}`);
      }
      lines.push('', '');
      socket.write(lines.join('\r\n'));

      let buffer = Buffer.alloc(0);
      const onData = (chunk: Buffer) => {
        buffer = Buffer.concat([buffer, chunk]);
        const headerEnd = buffer.indexOf('\r\n\r\n');
        if (headerEnd === -1) {
          if (buffer.length > 16_384) fail(new Error('PROXY_CONNECT_HEADER_TOO_LARGE'));
          return;
        }
        socket.off('data', onData);
        const headerText = buffer.subarray(0, headerEnd).toString('latin1');
        const statusLine = headerText.split('\r\n', 1)[0] ?? '';
        const statusMatch = statusLine.match(/^HTTP\/\d+\.\d+\s+(\d{3})/u);
        const status = statusMatch ? Number(statusMatch[1]) : 0;
        if (status === 407) {
          fail(new Error('407 Proxy Authentication Required'));
          return;
        }
        if (status < 200 || status >= 300) {
          fail(new Error(`PROXY_CONNECT_FAILED_${status}`));
          return;
        }
        settled = true;
        clearTimeout(timer);
        socket.off('error', fail);
        const remainder = buffer.subarray(headerEnd + 4);
        if (remainder.length > 0) socket.unshift(remainder);
        resolve(socket);
      };
      socket.on('data', onData);
    };

    if (isHttpsProxy) socket.once('secureConnect', onConnected);
    else socket.once('connect', onConnected);
  });
}

function parseConnectAuthority(raw: string): { host: string; port: number } | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('[')) {
    const match = trimmed.match(/^\[([^\]]+)\]:(\d+)$/u);
    if (!match) return undefined;
    const port = Number(match[2]);
    return Number.isInteger(port) && port >= 1 && port <= 65535 ? { host: match[1], port } : undefined;
  }
  const idx = trimmed.lastIndexOf(':');
  if (idx <= 0) return undefined;
  const host = trimmed.slice(0, idx);
  const port = Number(trimmed.slice(idx + 1));
  return host && Number.isInteger(port) && port >= 1 && port <= 65535 ? { host, port } : undefined;
}
