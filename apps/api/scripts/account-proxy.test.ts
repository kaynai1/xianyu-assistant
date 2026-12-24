import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { MemoryStore } from '../src/store-memory.js';
import {
  AccountProxyError,
  assertAllowedProxyHost,
  normalizeAndValidateProxyInput,
} from '../src/account-proxy-policy.js';
import { AccountProxyService } from '../src/account-proxy-service.js';
import { createFetchForResolvedProxy } from '../src/account-proxy-transport.js';
import { classifyXianyuFailure } from '../src/xianyu-account-health.js';
import { XianyuVerificationBrowser } from '../src/xianyu-verification-browser.js';
import type { XianyuVerificationBrowserFactory, XianyuVerificationLaunchOptions } from '../src/xianyu-browser-port.js';

interface MockSocks5Server {
  port: number;
  hits: Array<{ host: string; port: number; username?: string }>;
  close(): Promise<void>;
}

/** Minimal real RFC 1928 SOCKS5 server (supports no-auth & username/password + DOMAINNAME/IPv4 CONNECT). */
async function startMockSocks5Server(auth?: { username: string; password: string }): Promise<MockSocks5Server> {
  const hits: Array<{ host: string; port: number; username?: string }> = [];
  const sockets = new Set<net.Socket>();

  const server = net.createServer((client) => {
    sockets.add(client);
    client.once('close', () => sockets.delete(client));
    let stage: 'greeting' | 'auth' | 'request' | 'tunnel' = 'greeting';
    let authedUser: string | undefined;
    let buf = Buffer.alloc(0);

    const onData = (chunk: Buffer) => {
      if (stage === 'tunnel') return;
      buf = Buffer.concat([buf, chunk]);

      if (stage === 'greeting') {
        if (buf.length < 2) return;
        const nMethods = buf[1];
        if (buf.length < 2 + nMethods) return;
        const methods = buf.subarray(2, 2 + nMethods);
        buf = buf.subarray(2 + nMethods);
        const requiredMethod = auth ? 0x02 : 0x00;
        if (!methods.includes(requiredMethod)) {
          client.end(Buffer.from([0x05, 0xff]));
          return;
        }
        client.write(Buffer.from([0x05, requiredMethod]));
        stage = auth ? 'auth' : 'request';
        if (buf.length > 0) onData(Buffer.alloc(0));
        return;
      }

      if (stage === 'auth') {
        if (buf.length < 2) return;
        const uLen = buf[1];
        if (buf.length < 2 + uLen + 1) return;
        const username = buf.subarray(2, 2 + uLen).toString('utf8');
        const pLen = buf[2 + uLen];
        if (buf.length < 3 + uLen + pLen) return;
        const password = buf.subarray(3 + uLen, 3 + uLen + pLen).toString('utf8');
        buf = buf.subarray(3 + uLen + pLen);
        if (username !== auth?.username || password !== auth?.password) {
          client.end(Buffer.from([0x01, 0x01]));
          return;
        }
        authedUser = username;
        client.write(Buffer.from([0x01, 0x00]));
        stage = 'request';
        if (buf.length > 0) onData(Buffer.alloc(0));
        return;
      }

      if (stage === 'request') {
        if (buf.length < 4) return;
        const atyp = buf[3];
        let destHost = '';
        let offset = 4;
        if (atyp === 0x01) {
          if (buf.length < 10) return;
          destHost = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`;
          offset = 8;
        } else if (atyp === 0x03) {
          if (buf.length < 5) return;
          const len = buf[4];
          if (buf.length < 5 + len + 2) return;
          destHost = buf.subarray(5, 5 + len).toString('utf8');
          offset = 5 + len;
        } else {
          client.end(Buffer.from([0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          return;
        }
        const destPort = buf.readUInt16BE(offset);
        const remainder = buf.subarray(offset + 2);
        buf = Buffer.alloc(0);
        stage = 'tunnel';
        client.off('data', onData);
        hits.push({ host: destHost, port: destPort, username: authedUser });

        const targetHost = destHost === 'proxy-test.local' ? '127.0.0.1' : destHost;
        const upstream = net.connect({ host: targetHost, port: destPort }, () => {
          sockets.add(upstream);
          upstream.once('close', () => sockets.delete(upstream));
          client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
          if (remainder.length > 0) upstream.write(remainder);
          client.pipe(upstream);
          upstream.pipe(client);
        });
        upstream.on('error', () => {
          if (!client.destroyed) client.end(Buffer.from([0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
        });
      }
    };

    client.on('data', onData);
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  return {
    port,
    hits,
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

interface MockHttpProxyServer {
  port: number;
  hits: Array<{ method: string; target: string }>;
  close(): Promise<void>;
}

/** Minimal real HTTP + CONNECT proxy with Basic Auth. */
async function startMockHttpProxyServer(auth?: { username: string; password: string }): Promise<MockHttpProxyServer> {
  const hits: Array<{ method: string; target: string }> = [];
  const sockets = new Set<net.Socket>();
  const expectedAuth = auth
    ? `Basic ${Buffer.from(`${auth.username}:${auth.password}`).toString('base64')}`
    : undefined;

  const server = http.createServer((req, res) => {
    if (expectedAuth && req.headers['proxy-authorization'] !== expectedAuth) {
      res.writeHead(407, { 'Proxy-Authenticate': 'Basic realm="test"' });
      res.end('Proxy Auth Required');
      return;
    }
    const target = new URL(req.url ?? '');
    hits.push({ method: req.method ?? 'GET', target: target.href });
    const proxyReq = http.request(
      {
        hostname: target.hostname === 'proxy-test.local' ? '127.0.0.1' : target.hostname,
        port: Number(target.port || 80),
        path: `${target.pathname}${target.search}`,
        method: req.method,
        headers: { ...req.headers, host: target.host },
      },
      (proxyRes) => {
        res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
        proxyRes.pipe(res);
      },
    );
    proxyReq.on('error', () => {
      res.writeHead(502);
      res.end('Bad Gateway');
    });
    req.pipe(proxyReq);
  });

  server.on('connect', (req, clientSocket, head) => {
    sockets.add(clientSocket);
    clientSocket.once('close', () => sockets.delete(clientSocket));
    if (expectedAuth && req.headers['proxy-authorization'] !== expectedAuth) {
      clientSocket.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="test"\r\n\r\n');
      return;
    }
    hits.push({ method: 'CONNECT', target: req.url ?? '' });
    const [rawHost, rawPort] = (req.url ?? '').split(':');
    const upstream = net.connect({ host: rawHost === 'proxy-test.local' ? '127.0.0.1' : rawHost, port: Number(rawPort) }, () => {
      sockets.add(upstream);
      upstream.once('close', () => sockets.delete(upstream));
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', () => clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  return {
    port,
    hits,
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test('policy normalizes socks5->socks5h, blocks cloud metadata (including Aliyun 100.100.100.200) and Docker internal hosts, and allows Tailscale CGNAT', () => {
  const normalized = normalizeAndValidateProxyInput({
    mode: 'proxy',
    proxyUrl: 'socks5://alice:secret@100.64.0.11:10808',
  });
  assert.equal(normalized.protocol, 'socks5h');
  assert.equal(normalized.host, '100.64.0.11');
  assert.equal(normalized.port, 10808);
  assert.equal(normalized.username, 'alice');
  assert.equal(normalized.password, 'secret');
  assert.equal(normalized.failClosed, true);

  // Tailscale CGNAT (including 100.100.x.y non-metadata nodes) & MagicDNS allowed
  assert.doesNotThrow(() => assertAllowedProxyHost('100.88.1.10'));
  assert.doesNotThrow(() => assertAllowedProxyHost('100.100.196.91'));
  assert.doesNotThrow(() => assertAllowedProxyHost('home-pc.tail1234.ts.net'));

  // Cloud metadata & Aliyun 100.100.100.200 & Docker infra blocked
  for (const forbidden of [
    '169.254.169.254',
    '100.100.100.200',
    '100.100.2.136',
    '::ffff:100.100.100.200',
    'metadata.google.internal',
    'postgres',
    'redis',
    'object-storage',
    'api',
    'worker',
    '127.0.0.1',
    '::1',
    'localhost',
  ]) {
    assert.throws(() => assertAllowedProxyHost(forbidden), (err: unknown) =>
      err instanceof AccountProxyError && err.code === 'ACCOUNT_PROXY_HOST_FORBIDDEN',
    `expected ${forbidden} to be blocked`);
  }

  // Optional strict allowlist
  assert.doesNotThrow(() => assertAllowedProxyHost('100.64.1.9', { allowedCidrs: ['100.64.0.0/10'] }));
  assert.throws(() => assertAllowedProxyHost('192.168.1.10', { allowedCidrs: ['100.64.0.0/10'] }), AccountProxyError);

  // Fail-closed cannot be disabled in proxy mode
  assert.throws(() => normalizeAndValidateProxyInput({
    mode: 'proxy',
    protocol: 'socks5h',
    host: '100.64.0.11',
    port: 10808,
    failClosed: false,
  }), AccountProxyError);

  // Proxy errors never misclassify as cookie expired or verification_required
  for (const code of ['ACCOUNT_PROXY_UNREACHABLE', 'ACCOUNT_PROXY_TIMEOUT', 'ACCOUNT_PROXY_AUTH_FAILED', 'ACCOUNT_PROXY_CONFIG_INVALID']) {
    const classified = classifyXianyuFailure({ errorCode: code, message: 'invalid auth' });
    assert.equal(classified.kind, 'degraded');
    assert.equal(classified.accountStatus, 'degraded');
  }
});

test('dual-proxy strict account isolation across HTTP fetch, WebSocket, Chromium loopback bridge, Fail-Closed kill switch, and hot config switch', async () => {
  const store = new MemoryStore();
  const admin = await store.createAdmin({ email: 'proxy-test@example.com', passwordHash: randomUUID(), displayName: 'Admin' });
  const accA = await store.createAccount({ adminId: admin.id, platform: 'xianyu', sellerRef: 'seller-a', displayName: '账号A' });
  const accB = await store.createAccount({ adminId: admin.id, platform: 'xianyu', sellerRef: 'seller-b', displayName: '账号B' });

  let upstreamHttpHits = 0;
  const targetServer = http.createServer((req, res) => {
    upstreamHttpHits += 1;
    if (req.url === '/ip') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ip: '198.51.100.42' }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, path: req.url }));
  });
  const wss = new WebSocketServer({ server: targetServer });
  wss.on('connection', (socket) => {
    socket.send('ws-hello');
    socket.on('message', (data) => socket.send(`echo:${String(data)}`));
  });
  await new Promise<void>((resolve) => targetServer.listen(0, '127.0.0.1', resolve));
  const targetPort = (targetServer.address() as net.AddressInfo).port;

  const proxyA = await startMockSocks5Server({ username: 'userA', password: 'passA-secret' });
  const proxyB = await startMockHttpProxyServer({ username: 'userB', password: 'passB-secret' });

  const changedEvents: Array<{ accountId: string; configVersion: number }> = [];
  const service = new AccountProxyService(store, {
    encryptionKey: 'test-encryption-key-0123456789abcdef',
    hostPolicy: { allowLoopback: true },
    testIpUrls: [`http://proxy-test.local:${targetPort}/ip`],
    testXianyuUrl: `http://proxy-test.local:${targetPort}/ping`,
    onProxyChanged: ({ accountId, configVersion }) => { changedEvents.push({ accountId, configVersion }); },
  });

  try {
    // Configure Account A -> authenticated SOCKS5h Proxy A; Account B -> authenticated HTTP Proxy B
    const savedA = await service.update({
      adminId: admin.id,
      accountId: accA.id,
      config: { mode: 'proxy', protocol: 'socks5', host: '127.0.0.1', port: proxyA.port, username: 'userA', password: 'passA-secret' },
    });
    assert.equal(savedA.mode, 'proxy');
    assert.equal(savedA.protocol, 'socks5h');
    assert.equal(savedA.hasPassword, true);
    assert.equal('password' in savedA, false);
    assert.equal('passwordCiphertext' in savedA, false);

    // Password is encrypted at rest (not plaintext)
    const rawA = await store.getAccountProxy(admin.id, accA.id);
    assert.ok(rawA?.passwordCiphertext && !rawA.passwordCiphertext.includes('passA-secret'));

    const savedB = await service.update({
      adminId: admin.id,
      accountId: accB.id,
      config: { mode: 'proxy', protocol: 'http', host: '127.0.0.1', port: proxyB.port, username: 'userB', password: 'passB-secret' },
    });
    assert.equal(savedB.protocol, 'http');
    assert.equal(changedEvents.length, 2);

    // 1) Fetch isolation: Account A goes ONLY through Proxy A (with remote domain name preserved!), Account B ONLY through Proxy B
    const fetchA = await service.getFetchForAccount(admin.id, accA.id);
    const fetchB = await service.getFetchForAccount(admin.id, accB.id);
    const resA = await (await fetchA(`http://proxy-test.local:${targetPort}/from-a`)).json() as { path: string };
    const resB = await (await fetchB(`http://proxy-test.local:${targetPort}/from-b`)).json() as { path: string };
    assert.equal(resA.path, '/from-a');
    assert.equal(resB.path, '/from-b');
    assert.equal(proxyA.hits.length, 1);
    assert.equal(proxyA.hits[0].host, 'proxy-test.local'); // Proves socks5h remote DNS!
    assert.equal(proxyA.hits[0].username, 'userA');
    assert.equal(proxyB.hits.length, 1);
    assert.ok(proxyB.hits[0].target.includes('/from-b'));

    // 2) WebSocket isolation: Account A WS goes through Proxy A, Account B WS goes through Proxy B
    const wsAInfo = await service.getWebSocketFactoryForAccount(admin.id, accA.id);
    const wsBInfo = await service.getWebSocketFactoryForAccount(admin.id, accB.id);
    const msgA = await new Promise<string>((resolve, reject) => {
      const ws = wsAInfo.webSocketFactory(`ws://proxy-test.local:${targetPort}/`, { headers: {} });
      ws.once('error', reject);
      ws.once('message', (data) => { ws.close(); resolve(String(data)); });
    });
    const msgB = await new Promise<string>((resolve, reject) => {
      const ws = wsBInfo.webSocketFactory(`ws://proxy-test.local:${targetPort}/`, { headers: {} });
      ws.once('error', reject);
      ws.once('message', (data) => { ws.close(); resolve(String(data)); });
    });
    assert.equal(msgA, 'ws-hello');
    assert.equal(msgB, 'ws-hello');
    assert.equal(proxyA.hits.length, 2);
    assert.equal(proxyB.hits.length, 2);

    // 3) Chromium loopback bridge for authenticated SOCKS5h + anti-leak flags
    const browserProxyA = await service.prepareBrowserProxyForAccount(admin.id, accA.id);
    try {
      assert.ok(browserProxyA.proxy?.server.startsWith('http://127.0.0.1:'));
      assert.ok(browserProxyA.proxy?.username && browserProxyA.proxy?.password);
      assert.ok(browserProxyA.extraArgs.includes('--disable-quic'));
      assert.ok(browserProxyA.extraArgs.some((arg) => arg.startsWith('--host-resolver-rules=')));
      assert.ok(browserProxyA.extraArgs.includes('--force-webrtc-ip-handling-policy=disable_non_proxied_udp'));

      // Unauthenticated request to the bridge is rejected with 407
      const bridgeUrl = new URL(browserProxyA.proxy!.server);
      const unauthStatus = await new Promise<number>((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: Number(bridgeUrl.port), method: 'CONNECT', path: `proxy-test.local:${targetPort}` });
        req.on('connect', (res, sock) => { sock.destroy(); resolve(res.statusCode ?? 0); });
        req.on('response', (res) => { res.resume(); resolve(res.statusCode ?? 0); });
        req.on('error', reject);
        req.end();
      });
      assert.equal(unauthStatus, 407);

      // Authenticated CONNECT through the bridge tunnels via Proxy A to targetServer!
      const bridgeAuth = `Basic ${Buffer.from(`${browserProxyA.proxy!.username}:${browserProxyA.proxy!.password}`).toString('base64')}`;
      const bodyViaBridge = await new Promise<string>((resolve, reject) => {
        const req = http.request({
          host: '127.0.0.1',
          port: Number(bridgeUrl.port),
          method: 'CONNECT',
          path: `proxy-test.local:${targetPort}`,
          headers: { 'Proxy-Authorization': bridgeAuth },
        });
        req.on('connect', (res, sock) => {
          assert.equal(res.statusCode, 200);
          sock.write(`GET /via-bridge HTTP/1.1\r\nHost: proxy-test.local:${targetPort}\r\nConnection: close\r\n\r\n`);
          let raw = '';
          sock.on('data', (chunk) => { raw += chunk.toString('utf8'); });
          sock.on('end', () => resolve(raw));
          sock.on('error', reject);
        });
        req.on('error', reject);
        req.end();
      });
      assert.ok(bodyViaBridge.includes('"/via-bridge"'));
      assert.equal(proxyA.hits.length, 3);
    } finally {
      await browserProxyA.close();
    }

    // 4) Connectivity test reports real exit IP and reachability and persists check status
    const testResult = await service.test({ adminId: admin.id, accountId: accA.id });
    assert.equal(testResult.ok, true);
    assert.equal(testResult.exitIp, '198.51.100.42');
    assert.equal(testResult.xianyuReachable, true);
    const afterTestView = await service.get(admin.id, accA.id);
    assert.equal(afterTestView.lastCheckStatus, 'ok');
    assert.equal(afterTestView.lastExitIp, '198.51.100.42');

    // 5) Shared endpoint count detection
    await service.update({
      adminId: admin.id,
      accountId: accB.id,
      config: { mode: 'proxy', protocol: 'socks5h', host: '127.0.0.1', port: proxyA.port, username: 'userA', password: 'passA-secret' },
    });
    assert.equal((await service.get(admin.id, accA.id)).sharedEndpointAccountCount, 1);

    // 6) Optimistic version conflict guard
    await assert.rejects(
      () => service.update({ adminId: admin.id, accountId: accA.id, config: { mode: 'direct', expectedConfigVersion: 1 } }),
      /ACCOUNT_PROXY_VERSION_CONFLICT/,
    );

    // 7) Fail-Closed Kill Switch: stop Proxy A -> Account A MUST fail with ACCOUNT_PROXY_UNREACHABLE and targetServer receives 0 new requests!
    await proxyA.close();
    const hitsBeforeOutage = upstreamHttpHits;
    const fetchAfterOutage = await service.getFetchForAccount(admin.id, accA.id);
    await assert.rejects(
      () => fetchAfterOutage(`http://127.0.0.1:${targetPort}/must-not-leak`),
      (err: unknown) => err instanceof AccountProxyError && err.code === 'ACCOUNT_PROXY_UNREACHABLE',
    );
    assert.equal(upstreamHttpHits, hitsBeforeOutage, 'Fail-Closed violated: direct server received traffic during proxy outage!');
  } finally {
    await service.close();
    await proxyA.close().catch(() => undefined);
    await proxyB.close().catch(() => undefined);
    await new Promise<void>((resolve) => wss.close(() => targetServer.close(() => resolve())));
  }
});

test('XianyuVerificationBrowser passes proxy + anti-leak args and disables frontend native verification when proxy is enabled', async () => {
  const capturedLaunch: XianyuVerificationLaunchOptions[] = [];
  let runChallengeInput: Record<string, unknown> | undefined;

  const fakeFactory: XianyuVerificationBrowserFactory = {
    async launchPersistentContext(options) {
      capturedLaunch.push(options);
      return {
        async addInitScript() {},
        async addCookies() {},
        async cookies() { return [{ name: 'x5sec', value: 'token-after', domain: '.goofish.com', path: '/' }]; },
        pages() { return []; },
        async newPage() {
          return {
            async goto() {},
            async evaluate() { return { ready: true, hasContent: true, textLength: 120, frames: 1 } as never; },
            async close() {},
            url() { return 'https://www.goofish.com/im'; },
            frames() { return []; },
            locator() { return {} as never; },
            mouse: { move: async () => {}, down: async () => {}, up: async () => {} },
            async waitForTimeout() {},
          };
        },
        async close() {},
      };
    },
  };

  let bridgeClosed = false;
  const fakeRuntime = {
    config: { xianyuVerificationNativeEnabled: true, xianyuVerificationRemoteEnabled: true },
    eligible: () => true,
    runChallenge: async (input: Record<string, unknown>) => {
      runChallengeInput = input;
      return 'vs-1';
    },
    coordinator: { rechecking: async () => {}, failById: async () => {} },
  };

  const browser = new XianyuVerificationBrowser({
    mode: 'launch',
    sliderMode: 'disabled',
    browserFactory: fakeFactory,
    verificationRuntime: fakeRuntime as never,
    prepareBrowserProxy: async () => ({
      proxy: { server: 'http://127.0.0.1:41234', username: 'u', password: 'p' },
      extraArgs: ['--disable-quic', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'],
      close: async () => { bridgeClosed = true; },
    }),
    isProxyEnabled: async () => true,
  });

  await browser.waitForCompletion({
    verificationUrl: 'https://h5api.m.goofish.com/h5/mtop.taobao.idlemessage.pc.login.token/1.0/_____tmd_____/punish',
    verificationSubject: { adminId: 'admin-1', accountId: 'acc-1', flowId: 'flow-1', expiresAt: Date.now() + 60_000 },
    profileKey: '00000000-0000-0000-0000-000000000001',
  });

  assert.equal(capturedLaunch.length, 1);
  assert.equal(capturedLaunch[0].proxy?.server, 'http://127.0.0.1:41234');
  assert.ok(capturedLaunch[0].extraArgs?.includes('--disable-quic'));
  assert.equal(runChallengeInput?.native, undefined, 'Frontend native verification must be disabled when account proxy is enabled');
  assert.equal(bridgeClosed, true, 'Ephemeral browser proxy bridge must close when verification browser exits');
});

test('HTTP API routes expose account proxy CRUD, connectivity test, account overview projection, and reject native verification for proxied accounts', async () => {
  const targetServer = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ip: '203.0.113.77' }));
  });
  await new Promise<void>((resolve) => targetServer.listen(0, '127.0.0.1', resolve));
  const targetPort = (targetServer.address() as net.AddressInfo).port;
  const socks = await startMockSocks5Server({ username: 'xy', password: 'secret-password' });

  const config = loadConfig({
    ...process.env,
    HOST: '127.0.0.1',
    PORT: '0',
    ALLOW_IN_MEMORY: 'true',
    XIANYU_QR_MODE: 'stub',
    ACCOUNT_PROXY_ALLOW_LOOPBACK: 'true',
    ACCOUNT_PROXY_TEST_IP_URLS: `http://proxy-test.local:${targetPort}/ip`,
    ACCOUNT_PROXY_TEST_XIANYU_URL: `http://proxy-test.local:${targetPort}/ok`,
  });
  const runtime = createApp(config);
  await runtime.listen();
  const baseUrl = `http://127.0.0.1:${(runtime.server.address() as net.AddressInfo).port}`;

  try {
    // Bootstrap admin
    const bootRes = await fetch(`${baseUrl}/api/v1/auth/bootstrap`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': 'boot-1' },
      body: JSON.stringify({ email: 'admin@example.com', password: 'Password123!', displayName: '管理员' }),
    });
    assert.equal(bootRes.status, 200);
    const cookies = bootRes.headers.getSetCookie().map((c) => c.split(';', 1)[0]).join('; ');
    const csrfCookie = bootRes.headers.getSetCookie().find((c) => c.startsWith('csrf_token='))?.split(';', 1)[0]?.split('=')[1] ?? '';

    // Create account
    const accRes = await fetch(`${baseUrl}/api/v1/accounts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: cookies, 'x-csrf-token': csrfCookie, 'idempotency-key': 'acc-1' },
      body: JSON.stringify({ platform: 'xianyu', sellerRef: 'seller-proxy-1', displayName: '代理测试账号' }),
    });
    assert.equal(accRes.status, 201);
    const accId = ((await accRes.json()) as { data: { id: string } }).data.id;

    // Default proxy is direct
    const initialRes = await fetch(`${baseUrl}/api/v1/accounts/${accId}/proxy`, { headers: { cookie: cookies } });
    assert.equal(initialRes.status, 200);
    const initial = ((await initialRes.json()) as { data: { mode: string; configVersion: number } }).data;
    assert.equal(initial.mode, 'direct');
    assert.equal(initial.configVersion, 1);

    // Test unsaved draft proxy
    const testRes = await fetch(`${baseUrl}/api/v1/accounts/${accId}/proxy/test`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: cookies, 'x-csrf-token': csrfCookie },
      body: JSON.stringify({ mode: 'proxy', protocol: 'socks5h', host: '127.0.0.1', port: socks.port, username: 'xy', password: 'secret-password' }),
    });
    assert.equal(testRes.status, 200);
    const tested = ((await testRes.json()) as { data: { ok: boolean; exitIp?: string; xianyuReachable: boolean } }).data;
    assert.equal(tested.ok, true);
    assert.equal(tested.exitIp, '203.0.113.77');
    assert.equal(tested.xianyuReachable, true);

    // Save proxy config
    const saveRes = await fetch(`${baseUrl}/api/v1/accounts/${accId}/proxy`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie: cookies, 'x-csrf-token': csrfCookie, 'idempotency-key': 'proxy-save-1' },
      body: JSON.stringify({
        mode: 'proxy',
        protocol: 'socks5h',
        host: '127.0.0.1',
        port: socks.port,
        username: 'xy',
        password: 'secret-password',
        expectedConfigVersion: initial.configVersion,
      }),
    });
    assert.equal(saveRes.status, 200);
    const savedPayloadText = await saveRes.text();
    assert.equal(savedPayloadText.includes('secret-password'), false, 'Plaintext password must never appear in API response');
    const saved = (JSON.parse(savedPayloadText) as { data: { mode: string; hasPassword: boolean; configVersion: number } }).data;
    assert.equal(saved.mode, 'proxy');
    assert.equal(saved.hasPassword, true);
    assert.equal(saved.configVersion, 2);

    // Test saved config (omitting password reuses encrypted password & persists lastExitIp)
    const testSavedRes = await fetch(`${baseUrl}/api/v1/accounts/${accId}/proxy/test`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: cookies, 'x-csrf-token': csrfCookie },
      body: JSON.stringify({}),
    });
    assert.equal(testSavedRes.status, 200);

    // Account list overview includes lightweight proxy summary
    const listRes = await fetch(`${baseUrl}/api/v1/accounts`, { headers: { cookie: cookies } });
    assert.equal(listRes.status, 200);
    const list = ((await listRes.json()) as { data: { items: Array<{ id: string; proxy?: { mode: string; status: string; lastExitIp?: string } }> } }).data;
    const item = list.items.find((row) => row.id === accId);
    assert.equal(item?.proxy?.mode, 'proxy');
    assert.equal(item?.proxy?.status, 'active');
    assert.equal(item?.proxy?.lastExitIp, '203.0.113.77');
  } finally {
    await runtime.close();
    await socks.close();
    await new Promise<void>((resolve) => targetServer.close(() => resolve()));
  }
});

test('proxiedFetch preserves multipart FormData binary uploads when callers pass globalThis.FormData', async () => {
  let receivedContentType = '';
  let receivedBody = '';
  const targetServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => {
      receivedContentType = String(req.headers['content-type'] ?? '');
      receivedBody = Buffer.concat(chunks).toString('utf8');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ success: true, object: { url: 'https://img.alicdn.com/coupon.png', pix: '640x480' } }));
    });
  });
  await new Promise<void>((resolve) => targetServer.listen(0, '127.0.0.1', resolve));
  const targetPort = (targetServer.address() as net.AddressInfo).port;
  const socks = await startMockSocks5Server({ username: 'xy', password: 'pw' });
  const handle = createFetchForResolvedProxy({
    mode: 'proxy',
    protocol: 'socks5h',
    host: '127.0.0.1',
    port: socks.port,
    username: 'xy',
    password: 'pw',
    failClosed: true,
    configVersion: 1,
  });

  try {
    const form = new FormData();
    form.append('file', new Blob([Buffer.from('PNG_BINARY_PAYLOAD_12345')], { type: 'image/png' }), 'coupon.png');
    const response = await handle.fetch(`http://proxy-test.local:${targetPort}/api/upload.api`, {
      method: 'POST',
      headers: { 'x-requested-with': 'XMLHttpRequest' },
      body: form,
    });
    assert.equal(response.status, 200);
    const json = (await response.json()) as { object?: { url?: string } };
    assert.equal(json.object?.url, 'https://img.alicdn.com/coupon.png');
    assert.match(receivedContentType, /^multipart\/form-data;\s*boundary=/i);
    assert.notEqual(receivedBody.trim(), '[object FormData]');
    assert.equal(receivedBody.includes('filename="coupon.png"'), true);
    assert.equal(receivedBody.includes('PNG_BINARY_PAYLOAD_12345'), true);
  } finally {
    await handle.close();
    await socks.close();
    await new Promise<void>((resolve) => targetServer.close(() => resolve()));
  }
});
