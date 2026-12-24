import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import pg from 'pg';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..', '..', '..');
const chromePath = process.env.CHROME_PATH ?? join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe');
const chromeProfile = join(tmpdir(), `xianyu-agent-proxy-chrome-${process.pid}`);
const children = [];
const evidenceDir = join(root, 'artifacts', 'proxy-finish', 'screenshots');
const databaseName = `proxy_e2e_${process.pid}_${Date.now()}`;
const databaseUrl = new URL(process.env.DATABASE_URL ?? 'postgres://xianyu:xianyu_dev_only@127.0.0.1:5432/xianyu_agent');
const databaseAdmin = new pg.Pool({ connectionString: databaseUrl.toString() });
let databaseCreated = false;

async function freePort() {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

async function startLocalSocks5(username, password) {
  const sockets = new Set();
  const server = net.createServer((client) => {
    sockets.add(client);
    client.once('close', () => sockets.delete(client));
    let stage = 'greeting';
    let buf = Buffer.alloc(0);
    const onData = (chunk) => {
      if (stage === 'tunnel') return;
      buf = Buffer.concat([buf, chunk]);
      if (stage === 'greeting') {
        if (buf.length < 2) return;
        const n = buf[1];
        if (buf.length < 2 + n) return;
        buf = buf.subarray(2 + n);
        client.write(Buffer.from([0x05, 0x02]));
        stage = 'auth';
        if (buf.length > 0) onData(Buffer.alloc(0));
        return;
      }
      if (stage === 'auth') {
        if (buf.length < 2) return;
        const uLen = buf[1];
        if (buf.length < 3 + uLen) return;
        const u = buf.subarray(2, 2 + uLen).toString('utf8');
        const pLen = buf[2 + uLen];
        if (buf.length < 3 + uLen + pLen) return;
        const p = buf.subarray(3 + uLen, 3 + uLen + pLen).toString('utf8');
        buf = buf.subarray(3 + uLen + pLen);
        if (u !== username || p !== password) { client.end(Buffer.from([0x01, 0x01])); return; }
        client.write(Buffer.from([0x01, 0x00]));
        stage = 'request';
        if (buf.length > 0) onData(Buffer.alloc(0));
        return;
      }
      if (stage === 'request') {
        if (buf.length < 4) return;
        const atyp = buf[3];
        let host = '';
        let offset = 4;
        if (atyp === 0x01) {
          if (buf.length < 10) return;
          host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`;
          offset = 8;
        } else if (atyp === 0x03) {
          if (buf.length < 5) return;
          const len = buf[4];
          if (buf.length < 5 + len + 2) return;
          host = buf.subarray(5, 5 + len).toString('utf8');
          offset = 5 + len;
        } else {
          client.end();
          return;
        }
        const port = buf.readUInt16BE(offset);
        const rem = buf.subarray(offset + 2);
        buf = Buffer.alloc(0);
        stage = 'tunnel';
        client.off('data', onData);
        const targetHost = host === 'proxy-e2e.local' ? '127.0.0.1' : host;
        const upstream = net.connect({ host: targetHost, port }, () => {
          sockets.add(upstream);
          upstream.once('close', () => sockets.delete(upstream));
          client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
          if (rem.length > 0) upstream.write(rem);
          client.pipe(upstream);
          upstream.pipe(client);
        });
        upstream.on('error', () => client.end());
      }
    };
    client.on('data', onData);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return {
    port,
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

function spawnProcess(command, args, options = {}) {
  const child = spawn(command, args, { cwd: root, env: process.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, shell: command.endsWith('.cmd'), ...options });
  child.stdout.on('data', (chunk) => process.stdout.write(`[proxy-e2e:${command}] ${chunk}`));
  child.stderr.on('data', (chunk) => process.stderr.write(`[proxy-e2e:${command}] ${chunk}`));
  children.push(child);
  return child;
}

async function waitFor(check, label, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const result = await check();
      if (result) return result;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`${label} did not become ready${lastError ? `: ${lastError.message}` : ''}`);
}

async function createCdpClient(debugPort) {
  const target = await waitFor(async () => {
    const response = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
    if (!response.ok) return false;
    const pages = await response.json();
    return pages.find((item) => item.type === 'page' && item.webSocketDebuggerUrl) ?? false;
  }, 'Chrome DevTools Protocol');
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  let nextId = 0;
  const pending = new Map();
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (!message.id || !pending.has(message.id)) return;
    const entry = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) entry.reject(new Error(message.error.message));
    else entry.resolve(message.result);
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });
  return { socket, send };
}

async function evaluate(cdp, expression) {
  const result = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? 'browser script failed');
  return result.result?.value;
}

async function setControlValue(cdp, selector, value) {
  return evaluate(cdp, `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) throw new Error('missing control: ' + ${JSON.stringify(selector)});
    const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
}

async function run() {
  await databaseAdmin.query(`CREATE DATABASE "${databaseName}"`);
  databaseCreated = true;
  databaseUrl.pathname = `/${databaseName}`;
  const migrate = spawnProcess(process.execPath, ['apps/api/scripts/migrate.mjs'], {
    env: { ...process.env, DATABASE_URL: databaseUrl.toString() },
  });
  if (await new Promise((resolve) => migrate.once('exit', resolve)) !== 0) throw new Error('test database migration failed');
  const probeServer = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ip: '203.0.113.88' }));
  });
  await new Promise((resolve) => probeServer.listen(0, '127.0.0.1', resolve));
  const probePort = probeServer.address().port;
  const socks = await startLocalSocks5('xyproxy', 'super-secret-pass');

  const apiPort = await freePort();
  const webPort = await freePort();
  const debugPort = await freePort();
  const apiUrl = `http://127.0.0.1:${apiPort}`;
  const webUrl = `http://127.0.0.1:${webPort}`;
  mkdirSync(chromeProfile, { recursive: true });

  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const apiBuild = spawnProcess(npm, ['--workspace', 'apps/api', 'run', 'build']);
  const buildExit = await new Promise((resolve) => apiBuild.once('exit', resolve));
  if (buildExit !== 0) throw new Error(`API build failed with ${buildExit}`);

  const { createApp } = await import('../../api/dist/app.js');
  const { loadConfig } = await import('../../api/dist/config.js');
  const runtime = createApp(loadConfig({
    ...process.env,
    PORT: String(apiPort),
    HOST: '127.0.0.1',
    COOKIE_SECURE: 'false',
    DATABASE_URL: databaseUrl.toString(),
    ALLOW_IN_MEMORY: 'false',
    XIANYU_QR_MODE: 'stub',
    CREDENTIAL_ENCRYPTION_KEY: 'proxy-e2e-encryption-key-0123456789',
    ACCOUNT_PROXY_ALLOW_LOOPBACK: 'true',
    ACCOUNT_PROXY_TEST_IP_URLS: `http://proxy-e2e.local:${probePort}/ip`,
    ACCOUNT_PROXY_TEST_XIANYU_URL: `http://proxy-e2e.local:${probePort}/ok`,
  }));
  await runtime.listen();
  await waitFor(async () => (await fetch(`${apiUrl}/healthz`)).ok, 'API');

  const email = `proxy-e2e-${process.pid}@example.com`;
  const password = 'Password123!';
  const boot = await fetch(`${apiUrl}/api/v1/auth/bootstrap`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'Idempotency-Key': `proxy-boot-${process.pid}` },
    body: JSON.stringify({ email, password, displayName: 'Proxy E2E' }),
  });
  if (!boot.ok) throw new Error(`bootstrap failed: ${boot.status}`);
  const cookie = (boot.headers.getSetCookie?.() ?? []).map((v) => v.split(';', 1)[0]).join('; ');
  const csrf = decodeURIComponent(cookie.match(/(?:^|; )csrf_token=([^;]+)/)?.[1] ?? '');

  const seedAccount = async (sellerRef, displayName, key) => {
    const res = await fetch(`${apiUrl}/api/v1/accounts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie, 'X-CSRF-Token': csrf, 'Idempotency-Key': key },
      body: JSON.stringify({ platform: 'xianyu', sellerRef, displayName }),
    });
    const body = await res.json();
    if (!res.ok || !body.data?.id) throw new Error(`seed account failed: ${res.status} ${JSON.stringify(body)}`);
    return body.data.id;
  };
  await seedAccount(`seller-one-${process.pid}`, '一号直连账号', `acc-1-${process.pid}`);
  const acc2Id = await seedAccount(`seller-two-${process.pid}`, '二号代理账号', `acc-2-${process.pid}`);

  spawnProcess(npm, ['--workspace', 'apps/web', 'exec', '--', 'vite', '--host', '127.0.0.1', '--port', String(webPort), '--strictPort'], {
    env: { ...process.env, VITE_API_MODE: 'live', VITE_API_BASE_URL: '', VITE_API_PROXY_TARGET: apiUrl },
  });
  await waitFor(async () => (await fetch(webUrl)).ok, 'Vite dev server');

  spawnProcess(chromePath, [
    `--remote-debugging-port=${debugPort}`,
    `--user-data-dir=${chromeProfile}`,
    '--headless=new',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--window-size=1440,900',
    `${webUrl}/accounts`,
  ]);

  const cdp = await createCdpClient(debugPort);
  try {
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

    // Log in via UI
    await waitFor(() => evaluate(cdp, `Boolean(document.querySelector('input[type="email"]'))`), 'login form');
    await setControlValue(cdp, 'input[type="email"]', email);
    await setControlValue(cdp, 'input[type="password"]', password);
    await evaluate(cdp, `(() => { document.querySelector('button[type="submit"]')?.click(); return true; })()`);

    // Wait for Accounts table with both accounts
    await waitFor(() => evaluate(cdp, `document.body.innerText.includes('二号代理账号') && document.querySelectorAll('[data-testid="account-proxy"]').length >= 2`), 'accounts list');

    // Click "代理" button specifically on 二号代理账号
    await evaluate(cdp, `(() => {
      const row = Array.from(document.querySelectorAll('.accounts-domain-row')).find((r) => r.textContent?.includes('二号代理账号'));
      const btn = row?.querySelector('[data-testid="account-proxy"]');
      if (!btn) throw new Error('missing account-proxy button on 二号代理账号');
      btn.click();
      return true;
    })()`);

    // Verify we landed directly on Settings -> 网络代理 tab scoped to 二号代理账号
    await waitFor(() => evaluate(cdp, `window.location.pathname === '/settings' && Boolean(document.querySelector('[data-account-proxy-panel]')) && document.body.innerText.includes('二号代理账号')`), 'settings proxy panel');

    // Configure SOCKS5h proxy
    await setControlValue(cdp, '[data-testid="proxy-mode-select"]', 'proxy');
    await waitFor(() => evaluate(cdp, `Boolean(document.querySelector('[data-testid="proxy-host-input"]'))`), 'proxy host input');
    await setControlValue(cdp, '[data-testid="proxy-host-input"]', '127.0.0.1');
    await setControlValue(cdp, '[data-testid="proxy-port-input"]', String(socks.port));
    await setControlValue(cdp, '[data-testid="proxy-username-input"]', 'xyproxy');
    await setControlValue(cdp, '[data-testid="proxy-password-input"]', 'super-secret-pass');

    // Click "测试连通性并查看出口 IP"
    await evaluate(cdp, `(() => { document.querySelector('[data-testid="proxy-test-button"]')?.click(); return true; })()`);
    await waitFor(() => evaluate(cdp, `document.querySelector('[data-testid="proxy-test-result"]')?.textContent?.includes('203.0.113.88') ?? false`), 'proxy connectivity test result');

    // Click "保存代理配置"
    await evaluate(cdp, `(() => { document.querySelector('[data-testid="proxy-save-button"]')?.click(); return true; })()`);
    await waitFor(() => evaluate(cdp, `document.body.innerText.includes('v2') && document.querySelector('[data-testid="proxy-status-pill"]')?.textContent?.includes('代理已启用')`), 'proxy saved v2');

    // Reload page and confirm persistence & zero password plaintext leak
    await cdp.send('Page.navigate', { url: `${webUrl}/settings?tab=proxy&accountId=${encodeURIComponent(acc2Id)}` });
    await waitFor(() => evaluate(cdp, `Boolean(document.querySelector('[data-testid="proxy-host-input"]')) && document.querySelector('[data-testid="proxy-host-input"]').value === '127.0.0.1'`), 'reloaded persisted proxy');
    const leaked = await evaluate(cdp, `document.body.innerHTML.includes('super-secret-pass') || document.querySelector('[data-testid="proxy-password-input"]').value !== ''`);
    if (leaked) throw new Error('SECURITY VIOLATION: proxy password plaintext leaked in DOM after reload');
    const database = new pg.Pool({ connectionString: databaseUrl.toString() });
    try {
      const rows = await database.query('select mode, host, password_ciphertext from accounts.account_proxy_configs where account_id=$1', [acc2Id]);
      if (rows.rowCount !== 1 || rows.rows[0].mode !== 'proxy' || rows.rows[0].host !== '127.0.0.1'
        || !rows.rows[0].password_ciphertext?.startsWith('v1.') || rows.rows[0].password_ciphertext.includes('super-secret-pass')) {
        throw new Error('PostgreSQL proxy persistence/encryption assertion failed');
      }
    } finally { await database.end(); }
    mkdirSync(evidenceDir, { recursive: true });
    for (const [name, width, height] of [['desktop', 1440, 900], ['mobile', 390, 844]]) {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: name === 'mobile' });
      const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
      writeFileSync(join(evidenceDir, `${name}.png`), Buffer.from(shot.data, 'base64'));
    }
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

    // Re-run test on saved config (without re-typing password) so lastExitIp persists
    await evaluate(cdp, `(() => { document.querySelector('[data-testid="proxy-test-button"]')?.click(); return true; })()`);
    await waitFor(() => evaluate(cdp, `document.querySelector('[data-testid="proxy-test-result"]')?.textContent?.includes('203.0.113.88') ?? false`), 'saved proxy re-test');
    await setControlValue(cdp, '[data-testid="proxy-mode-select"]', 'tailscale_exit_node');
    await waitFor(() => evaluate(cdp, `document.body.innerText.includes('Auth Key')`), 'Tailscale controls');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const tailscaleShot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(join(evidenceDir, 'tailscale-desktop.png'), Buffer.from(tailscaleShot.data, 'base64'));

    // Return to /accounts and verify proxy badge renders on 二号代理账号 only
    await cdp.send('Page.navigate', { url: `${webUrl}/accounts` });
    await waitFor(() => evaluate(cdp, `(() => {
      const row2 = Array.from(document.querySelectorAll('.accounts-domain-row')).find((r) => r.textContent?.includes('二号代理账号'));
      const row1 = Array.from(document.querySelectorAll('.accounts-domain-row')).find((r) => r.textContent?.includes('一号直连账号'));
      return Boolean(row2?.querySelector('[data-testid="account-proxy-badge"]')?.textContent?.includes('203.0.113.88'))
        && !row1?.querySelector('[data-testid="account-proxy-badge"]');
    })()`), 'accounts list proxy badge');
    const accountsShot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(join(evidenceDir, 'accounts-desktop.png'), Buffer.from(accountsShot.data, 'base64'));

    console.log('E2E account-proxy Chrome verification PASSED');
  } finally {
    cdp.socket.close();
    await runtime.close().catch(() => undefined);
    await socks.close().catch(() => undefined);
    probeServer.closeAllConnections?.();
    await new Promise((resolve) => probeServer.close(() => resolve()));
  }
}

let exitCode = 0;
try {
  await run();
} catch (error) {
  exitCode = 1;
  console.error(error);
} finally {
  for (const child of children) {
    try {
      if (process.platform === 'win32' && child.pid) {
        spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      } else {
        child.kill();
      }
    } catch {}
  }
  await new Promise((resolve) => setTimeout(resolve, 300));
  try { rmSync(chromeProfile, { recursive: true, force: true }); } catch {}
  if (databaseCreated) await databaseAdmin.query(`DROP DATABASE "${databaseName}" WITH (FORCE)`);
  await databaseAdmin.end();
  process.exit(exitCode);
}
