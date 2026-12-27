// FishAgent portable Windows desktop shell.
// Starts bundled PostgreSQL, Redis, local S3/gateway (Go), API and Worker, then shows the console window.
const { app, BrowserWindow, dialog, shell, Menu, ipcMain, safeStorage, Tray, Notification, nativeImage, clipboard } = require('electron');
const { spawn, execFile, execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');

// Display name "咸鱼助手" for Windows notifications / toast identity, while keeping the
// Electron session/localStorage directory on the original path so logins are preserved.
try {
  const stableUserData = path.join(app.getPath('appData'), 'FishAgent');
  app.setName('咸鱼助手');
  app.setPath('userData', stableUserData);
} catch { /* ignore */ }

const PORTS = { web: 28765, api: 28766, s3: 28767, pg: 55432, redis: 56379 };
const CHROME_VERSION = '159.0.8154.112';
const PG_USER = 'xianyu';
const PG_DB = 'xianyu_agent';

const isDev = !app.isPackaged;
const runtimeDir = isDev ? 'D:\\fa_tmp\\rt' : (fs.existsSync(path.join(process.resourcesPath, 'runtime')) ? path.join(process.resourcesPath, 'runtime') : path.join(process.resourcesPath, 'rt'));
const dataDir = isDev ? 'D:\\fa_tmp\\data' : path.join(path.dirname(process.execPath), 'data');
const logsDir = path.join(dataDir, 'logs');

// "Remember password" for the local admin console. Stored encrypted with the OS
// credential store (DPAPI on Windows) in the app's own data directory.
function rememberedLoginFile() { return path.join(dataDir, 'remembered-login.json'); }
function registerRememberedLoginIpc() {
  ipcMain.handle('fishagent:remembered-login:save', (_event, input) => {
    try {
      const email = String(input && input.email ? input.email : '').trim();
      const password = String(input && input.password ? input.password : '');
      if (!email || !password) return false;
      const payload = JSON.stringify({ email, password });
      fs.mkdirSync(dataDir, { recursive: true });
      let record;
      if (safeStorage.isEncryptionAvailable()) {
        record = { version: 1, encrypted: true, data: safeStorage.encryptString(payload).toString('base64') };
      } else {
        record = { version: 1, encrypted: false, data: Buffer.from(payload, 'utf8').toString('base64') };
      }
      fs.writeFileSync(rememberedLoginFile(), JSON.stringify(record), { encoding: 'utf8', mode: 0o600 });
      return true;
    } catch (error) {
      log('shell', `remembered-login save failed: ${error && error.message || error}\n`);
      return false;
    }
  });
  ipcMain.handle('fishagent:remembered-login:load', () => {
    try {
      if (!fs.existsSync(rememberedLoginFile())) return null;
      const record = JSON.parse(fs.readFileSync(rememberedLoginFile(), 'utf8'));
      if (!record || record.version !== 1 || typeof record.data !== 'string') return null;
      const raw = record.encrypted
        ? safeStorage.decryptString(Buffer.from(record.data, 'base64'))
        : Buffer.from(record.data, 'base64').toString('utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed.email !== 'string' || typeof parsed.password !== 'string' || !parsed.email) return null;
      return { email: parsed.email, password: parsed.password };
    } catch (error) {
      log('shell', `remembered-login load failed: ${error && error.message || error}\n`);
      return null;
    }
  });
  ipcMain.handle('fishagent:remembered-login:clear', () => {
    try { fs.rmSync(rememberedLoginFile(), { force: true }); return true; } catch { return false; }
  });
}

const children = new Map(); // name -> ChildProcess
let mainWindow = null;
let quitting = false;
let startupFailed = false;
let quitRequested = false;
let tray = null;
let trayHintShown = false;

app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

function log(name, chunk) {
  try {
    fs.mkdirSync(logsDir, { recursive: true });
    fs.appendFileSync(path.join(logsDir, name + '.log'), chunk);
  } catch { /* ignore logging failures */ }
}

function findExe(rel) {
  const p = path.join(runtimeDir, rel);
  if (!fs.existsSync(p)) throw new Error(`缺少运行文件: ${p}`);
  return p;
}

function ensureEncryptionKey() {
  const keyFile = path.join(dataDir, 'secret.key');
  if (fs.existsSync(keyFile)) {
    const v = fs.readFileSync(keyFile, 'utf8').trim();
    if (v.length >= 16) return v;
  }
  const key = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(keyFile, key, 'utf8');
  return key;
}

function buildChildEnv() {
  const key = ensureEncryptionKey();
  const chrome = findExe(path.join('chrome', 'chrome.exe'));
  return {
    ...process.env,
    NODE_ENV: 'production',
    PORT: String(PORTS.api),
    HOST: '127.0.0.1',
    DATABASE_URL: `postgres://${PG_USER}@127.0.0.1:${PORTS.pg}/${PG_DB}`,
    REDIS_URL: `redis://127.0.0.1:${PORTS.redis}`,
    COOKIE_SECURE: 'false',
    ALLOW_IN_MEMORY: 'false',
    CREDENTIAL_ENCRYPTION_KEY: key,
    OBJECT_STORAGE_ENDPOINT: `http://127.0.0.1:${PORTS.s3}`,
    OBJECT_STORAGE_PUBLIC_ENDPOINT: `http://127.0.0.1:${PORTS.s3}`,
    OBJECT_STORAGE_ACCESS_KEY: 'xianyu',
    OBJECT_STORAGE_SECRET_KEY: 'xianyu_local_store',
    OBJECT_STORAGE_BUCKET: 'xianyu-assets',
    OBJECT_STORAGE_REGION: 'us-east-1',
    XIANYU_QR_MODE: 'real',
    XIANYU_PASSWORD_LOGIN_ENABLED: 'true',
    XIANYU_SYSTEM_USERS_FILE: path.join(dataDir, 'runtime-config', 'xianyu-system-users.json'),
    XIANYU_VERIFICATION_BROWSER_MODE: 'launch',
    XIANYU_VERIFICATION_SLIDER_MODE: 'auto',
    XIANYU_VERIFICATION_BROWSER_EXECUTABLE: chrome,
    XIANYU_BROWSER_CHROME_VERSION: CHROME_VERSION,
    XIANYU_VERIFICATION_BROWSER_HEADLESS: 'false',
    XIANYU_VERIFICATION_BROWSER_USER_DATA_DIR: path.join(dataDir, 'browser_data', 'xianyu-verification'),
    XIANYU_VERIFICATION_BROWSER_MAX_WAIT_MS: '180000',
    XIANYU_VERIFICATION_REMOTE_ENABLED: 'true',
    XIANYU_VERIFICATION_NATIVE_ENABLED: 'true',
    PI_SKILL_ROOT: path.join(dataDir, 'pi_skills'),
    AUTO_REPLY_REPAIR_MODE: 'enforce',
    AUTO_REPLY_POLICY_BOOTSTRAP_DEFAULT: 'true',
    AUTO_REPLY_OUTCOME_REVIEW_WORKER_ENABLED: 'true',
    AUTO_REPLY_SEND_MODE: 'live',
    AUTOMATION_BUYER_ALLOWLIST: '[]',
    PRODUCT_AUTOMATION_EXECUTION_MODE: 'live',
    PRODUCT_AUTOMATION_LIVE_CONFIRMED: 'true',
    PRODUCT_AUTOMATION_ORDER_REFRESH_WORKER_ENABLED: 'true',
    PRODUCT_AUTOMATION_REVIEW_REMINDER_WORKER_ENABLED: 'true',
    WS_ALLOWED_ORIGINS: `http://127.0.0.1:${PORTS.web},http://localhost:${PORTS.web}`,
    XIANYU_IM_OWNER_URL: `http://127.0.0.1:${PORTS.api}`,
    TZ: 'Asia/Shanghai',
    TMPDIR: path.join(dataDir, 'tmp'),
  };
}

function startChild(name, exe, args, opts = {}) {
  const child = spawn(exe, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, ...opts });
  children.set(name, child);
  child.stdout.on('data', (d) => log(name, d));
  child.stderr.on('data', (d) => log(name, d));
  child.on('exit', (code) => {
    log(name, `\n[${name}] exited code=${code}\n`);
    children.delete(name);
    if (!quitting && !startupFailed) {
      log('shell', `service ${name} exited unexpectedly code=${code}\n`);
    }
  });
  child.on('error', (err) => {
    log(name, `\n[${name}] spawn error ${err.message}\n`);
  });
  return child;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function waitPort(port, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const socket = net.connect({ host: '127.0.0.1', port });
      socket.once('connect', () => { socket.destroy(); resolve(); });
      socket.once('error', () => {
        socket.destroy();
        if (Date.now() > deadline) reject(new Error(`等待端口 ${port} 超时`));
        else setTimeout(attempt, 250);
      });
    };
    attempt();
  });
}

async function waitHttp(url, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = '';
  while (Date.now() < deadline) {
    try {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), 2000);
      const res = await fetch(url, { signal: ctl.signal });
      clearTimeout(t);
      if (res.ok) return;
      lastErr = `HTTP ${res.status}`;
    } catch (e) { lastErr = String(e && e.message || e); }
    await sleep(400);
  }
  throw new Error(`等待 ${url} 超时 (${lastErr})`);
}

function runOnce(exe, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(exe, args, { windowsHide: true, timeout: 120000, ...opts }, (err, stdout, stderr) => {
      resolve({ code: err ? (err.code ?? 1) : 0, stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

async function waitPostgresReady(pgBin, env, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await runOnce(path.join(pgBin, 'psql.exe'), ['-h', '127.0.0.1', '-p', String(PORTS.pg), '-U', PG_USER, '-d', 'postgres', '-tAc', 'select 1'], { env, timeout: 10000 });
    if (r.code === 0 && r.stdout.trim() === '1') return;
    await sleep(500);
  }
  let detail = '';
  try { detail = fs.readFileSync(path.join(logsDir, 'postgres.log'), 'utf8').slice(-800).trim(); } catch { /* ignore */ }
  const adminRefused = /administrative permissions|不能以管理员|管理员身份|admin/i.test(detail);
  let hint = '';
  if (adminRefused) hint = '\n\n原因：PostgreSQL 不能以管理员身份运行。请右键「咸鱼助手.exe」→ 属性 → 兼容性，取消勾选「以管理员身份运行此程序」，或改用普通 Windows 账户启动。';
  else if (isProcessElevated()) hint = '\n\n提示：检测到软件正以管理员权限运行，PostgreSQL 数据库通常不允许在管理员权限下启动，建议以普通权限运行。';
  throw new Error('PostgreSQL 启动超时' + (detail ? '\n\nPostgreSQL 日志：\n' + detail + hint : hint));
}

let postgresStartedDeElevated = false;

function isProcessElevated() {
  try {
    const out = execFileSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'whoami.exe'), ['/groups'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    return /S-1-16-(12288|16384)/.test(out);
  } catch { return false; }
}

/** PostgreSQL refuses to run under an elevated (administrator) token on Windows. When the whole app was started elevated, launch only postgres.exe through a restricted (standard-user) token — hidden via a VBScript launcher so no cmd window stays open. */
function startPostgresDeElevated(pgBin, pgData, env) {
  const vbsPath = path.join(dataDir, 'start-postgres.vbs');
  const pgExe = path.join(pgBin, 'postgres.exe');
  const logFile = path.join(logsDir, 'postgres.log');
  const inner = `cmd.exe /c ""${pgExe}" -D "${pgData}" -p ${PORTS.pg} -h 127.0.0.1 >> "${logFile}" 2>&1"`;
  const vbsQuote = (value) => '"' + String(value).replaceAll('"', '""') + '"';
  fs.writeFileSync(vbsPath, `Set sh = CreateObject("WScript.Shell")\r\nsh.Run ${vbsQuote(inner)}, 0, False\r\n`, 'utf8');
  try { fs.rmSync(path.join(dataDir, 'start-postgres.cmd'), { force: true }); } catch { /* ignore */ }
  const runas = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'runas.exe');
  log('shell', 'app is elevated; launching PostgreSQL hidden with restricted non-admin token...\n');
  const child = spawn(runas, ['/trustlevel:0x20000', `wscript.exe "${vbsPath}"`], { windowsHide: true, stdio: 'ignore', env });
  child.on('error', (err) => log('shell', `postgres runas spawn error: ${err.message}\n`));
  child.on('exit', (code) => log('shell', `postgres runas launcher exited code=${code}\n`));
  postgresStartedDeElevated = true;
}

async function startServices() {
  fs.mkdirSync(logsDir, { recursive: true });
  for (const d of ['redis', 'objects', 'pi_skills', 'tmp', 'browser_data', 'runtime-config']) {
    fs.mkdirSync(path.join(dataDir, d), { recursive: true });
  }
  const systemUsersFile = path.join(dataDir, 'runtime-config', 'xianyu-system-users.json');
  if (!fs.existsSync(systemUsersFile)) fs.writeFileSync(systemUsersFile, '{"version":1,"userIds":[]}', 'utf8');

  const env = buildChildEnv();
  const nodeExe = findExe(path.join('node', 'node.exe'));
  const apiDir = path.join(runtimeDir, 'api');
  const pgBin = path.join(runtimeDir, 'pgsql', 'bin');
  const pgData = path.join(dataDir, 'pgdata');

  // 1) PostgreSQL
  if (!fs.existsSync(path.join(pgData, 'PG_VERSION'))) {
    log('shell', 'initializing PostgreSQL data directory...\n');
    const init = await runOnce(path.join(pgBin, 'initdb.exe'), ['-D', pgData, '-U', PG_USER, '-A', 'trust', '-E', 'UTF8', '--locale=C']);
    log('shell', init.stdout + init.stderr + '\n');
    if (init.code !== 0) throw new Error('初始化 PostgreSQL 失败：' + (init.stderr || init.stdout).slice(-500));
  }
  if (isProcessElevated()) {
    startPostgresDeElevated(pgBin, pgData, env);
  } else {
    startChild('postgres', path.join(pgBin, 'postgres.exe'), ['-D', pgData, '-p', String(PORTS.pg), '-h', '127.0.0.1'], { env });
  }
  await waitPostgresReady(pgBin, env, 60000);

  // ensure database exists
  const checkDb = await runOnce(path.join(pgBin, 'psql.exe'), ['-h', '127.0.0.1', '-p', String(PORTS.pg), '-U', PG_USER, '-d', 'postgres', '-tAc', `select 1 from pg_database where datname='${PG_DB}'`], { env });
  if (!checkDb.stdout.trim()) {
    const created = await runOnce(path.join(pgBin, 'createdb.exe'), ['-h', '127.0.0.1', '-p', String(PORTS.pg), '-U', PG_USER, PG_DB], { env });
    if (created.code !== 0) throw new Error('创建数据库失败：' + created.stderr);
  }

  // 2) Redis
  startChild('redis', findExe(path.join('redis', 'redis-server.exe')), ['--port', String(PORTS.redis), '--bind', '127.0.0.1', '--dir', path.join(dataDir, 'redis'), '--save', '', '--appendonly', 'no'], { env });
  await waitPort(PORTS.redis, 15000);

  // 3) Gateway (static web + API reverse proxy + local S3 object storage)
  startChild('gateway', findExe('gateway\\gateway.exe'), [], {
    env: {
      ...env,
      GATEWAY_WEB_PORT: String(PORTS.web),
      GATEWAY_WEB_ROOT: path.join(runtimeDir, 'web'),
      GATEWAY_API_TARGET: `http://127.0.0.1:${PORTS.api}`,
      GATEWAY_S3_PORT: String(PORTS.s3),
      GATEWAY_S3_ROOT: path.join(dataDir, 'objects'),
    },
  });
  await waitPort(PORTS.web, 15000);

  // 4) Migrations (idempotent)
  log('shell', 'running database migrations...\n');
  const mig = await runOnce(nodeExe, ['scripts/migrate.mjs'], { cwd: apiDir, env });
  log('migrate', mig.stdout + mig.stderr + '\n');
  if (mig.code !== 0) throw new Error('数据库迁移失败：' + (mig.stderr || mig.stdout).slice(-500));

  // 5) API + Worker
  startChild('api', nodeExe, ['dist/index.js'], { cwd: apiDir, env });
  await waitHttp(`http://127.0.0.1:${PORTS.api}/healthz`, 60000);
  startChild('worker', nodeExe, ['dist/worker.js'], { cwd: apiDir, env });

  log('shell', `services ready at ${new Date().toISOString()}\n`);
  return `http://127.0.0.1:${PORTS.web}`;
}

function killTree(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null || !child.pid) return resolve();
    try {
      execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () => resolve());
    } catch { resolve(); }
  });
}

async function stopServices() {
  const pg = children.get('postgres');
  if (pg || postgresStartedDeElevated) {
    const pgData = path.join(dataDir, 'pgdata');
    const pgCtl = path.join(runtimeDir, 'pgsql', 'bin', 'pg_ctl.exe');
    await runOnce(pgCtl, ['-D', pgData, '-m', 'fast', 'stop'], { timeout: 15000 });
    if (postgresStartedDeElevated) {
      try {
        const pidFile = path.join(pgData, 'postmaster.pid');
        if (fs.existsSync(pidFile)) {
          const pid = parseInt(fs.readFileSync(pidFile, 'utf8').split(/\r?\n/)[0], 10);
          if (Number.isFinite(pid) && pid > 0) await new Promise((resolve) => execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, () => resolve()));
        }
      } catch { /* ignore */ }
      postgresStartedDeElevated = false;
    }
  }
  const list = [...children.entries()];
  children.clear();
  await Promise.all(list.map(([, c]) => killTree(c)));
  await sleep(300);
}

function appIconPath() {
  try {
    const ico = path.join(runtimeDir, 'icon.ico');
    if (fs.existsSync(ico)) return ico;
  } catch { /* ignore */ }
  return path.join(runtimeDir, 'icon.png');
}

function showMainWindow() {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function createTray() {
  if (tray) return;
  try {
    const icon = nativeImage.createFromPath(appIconPath());
    tray = new Tray(icon.isEmpty() ? nativeImage.createEmpty() : icon);
    tray.setToolTip('咸鱼助手');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: '打开咸鱼助手', click: () => showMainWindow() },
      { type: 'separator' },
      { label: '退出咸鱼助手', click: () => { quitRequested = true; app.quit(); } },
    ]));
    tray.on('click', () => showMainWindow());
    tray.on('double-click', () => showMainWindow());
    log('shell', 'tray created\n');
  } catch (error) {
    log('shell', `tray creation failed: ${error && error.message || error}\n`);
  }
}

function registerWindowIpc() {
  ipcMain.on('fishagent:window:minimize', () => { if (mainWindow) mainWindow.minimize(); });
  ipcMain.on('fishagent:window:toggle-maximize', () => {
    if (!mainWindow) return;
    if (mainWindow.isMaximized()) mainWindow.unmaximize(); else mainWindow.maximize();
  });
  ipcMain.on('fishagent:window:close', () => { if (mainWindow) mainWindow.close(); });
  ipcMain.on('fishagent:window:focus', () => showMainWindow());
  ipcMain.handle('fishagent:notify', (_event, payload) => {
    try {
      if (!Notification.isSupported()) return false;
      try { app.setName('咸鱼助手'); } catch { /* ignore */ }
      const title = String(payload && payload.title ? payload.title : '咸鱼助手').slice(0, 80);
      const body = String(payload && payload.body ? payload.body : '').slice(0, 240);
      const notification = new Notification({ title, body, icon: appIconPath(), silent: Boolean(payload && payload.silent) });
      notification.on('click', () => { showMainWindow(); try { if (mainWindow) mainWindow.webContents.send('fishagent:notify-clicked', { conversationId: payload && payload.conversationId ? String(payload.conversationId) : undefined }); } catch { /* ignore */ } });
      notification.show();
      return true;
    } catch (error) {
      log('shell', `notification failed: ${error && error.message || error}\n`);
      return false;
    }
  });
}

// ── In-app updater (multi-route: jsDelivr CDN → GitHub proxies → GitHub direct) ──
const UPDATE_REPO_DEFAULT = 'kaynai1/xianyu-assistant';
const UPDATE_BRANCH_DEFAULT = 'main';
const APP_VERSION = (() => { try { return String(require('./package.json').version || '0.0.0'); } catch { return '0.0.0'; } })();
let latestManifest = null;

function updateConfig() {
  let cfg = {};
  try {
    const file = path.join(dataDir, 'update-config.json');
    if (fs.existsSync(file)) cfg = JSON.parse(fs.readFileSync(file, 'utf8')) || {};
  } catch { /* ignore bad config */ }
  const repo = String(cfg.repo || UPDATE_REPO_DEFAULT).trim();
  const branch = String(cfg.branch || UPDATE_BRANCH_DEFAULT).trim();
  const rawBase = `https://raw.githubusercontent.com/${repo}/${branch}/updates/`;
  const jsd = (host) => `https://${host}/gh/${repo}@${branch}/updates/`;
  const manifestUrls = Array.isArray(cfg.manifestUrls) && cfg.manifestUrls.length ? cfg.manifestUrls.map(String) : [
    `${jsd('fastly.jsdelivr.net')}update.json`,
    `https://gh-proxy.com/${rawBase}update.json`,
    `https://ghproxy.net/${rawBase}update.json`,
    `${jsd('gcore.jsdelivr.net')}update.json`,
    `${jsd('cdn.jsdelivr.net')}update.json`,
    `https://ghfast.top/${rawBase}update.json`,
    `${rawBase}update.json`,
  ];
  return { repo, branch, rawBase, manifestUrls, mirrors: Array.isArray(cfg.mirrors) ? cfg.mirrors.map(String) : [] };
}

function compareVersions(a, b) {
  const pa = String(a || '0').replace(/^v/i, '').split('.').map((n) => Number.parseInt(n, 10) || 0);
  const pb = String(b || '0').replace(/^v/i, '').split('.').map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const x = pa[i] || 0; const y = pb[i] || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

async function fetchWithTimeout(url, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { signal: controller.signal, cache: 'no-store', headers: { 'User-Agent': 'xianyu-assistant-updater' } });
  } finally { clearTimeout(timer); }
}

async function checkForUpdates() {
  const cfg = updateConfig();
  const errors = [];
  // CDN nodes cache independently: jsDelivr may still serve an older manifest for
  // hours after a release. Ask every route in parallel and keep the newest manifest
  // instead of trusting whichever node answers first.
  const results = await Promise.all(cfg.manifestUrls.map(async (url, order) => {
    try {
      const response = await fetchWithTimeout(url, 8000);
      if (!response.ok) { errors.push(`${url} -> HTTP ${response.status}`); return null; }
      const manifest = JSON.parse(await response.text());
      if (!manifest || typeof manifest.version !== 'string' || !manifest.bundle || typeof manifest.bundle.sha256 !== 'string' || typeof manifest.bundle.fileName !== 'string') {
        throw new Error('更新清单格式不正确');
      }
      return { url, order, manifest };
    } catch (error) { errors.push(`${url} -> ${error && error.message || error}`); return null; }
  }));
  const valid = results.filter(Boolean).sort((a, b) => compareVersions(b.manifest.version, a.manifest.version) || a.order - b.order);
  const best = valid[0];
  if (best) {
    const manifest = best.manifest;
    latestManifest = manifest;
    const hasUpdate = compareVersions(manifest.version, APP_VERSION) > 0;
    log('updater', `check ok via ${best.url} latest=${manifest.version} current=${APP_VERSION} hasUpdate=${hasUpdate} (${valid.length}/${cfg.manifestUrls.length} routes answered)\n`);
    return {
      ok: true, currentVersion: APP_VERSION, latestVersion: manifest.version, hasUpdate,
      notes: String(manifest.notes || ''), publishedAt: manifest.publishedAt || '', size: Number(manifest.bundle.size) || 0,
      sha256: manifest.bundle.sha256, fileName: manifest.bundle.fileName, source: best.url,
    };
  }
  log('updater', `check failed: ${errors.join(' | ')}\n`);
  return { ok: false, currentVersion: APP_VERSION, error: '连接更新服务器失败，请检查网络后重试', details: errors };
}

function updateDownloadUrls(manifest) {
  const cfg = updateConfig();
  const fileName = path.basename(String(manifest.bundle.fileName));
  const urls = [];
  const push = (value) => { if (value && !urls.includes(value)) urls.push(value); };
  for (const mirror of cfg.mirrors) push(mirror.includes('{file}') ? mirror.replace('{file}', fileName) : `${mirror.replace(/\/$/, '')}/${fileName}`);
  // jsDelivr China-friendly nodes first (the update zip is also committed under updates/ in the repo).
  push(`https://fastly.jsdelivr.net/gh/${cfg.repo}@${cfg.branch}/updates/${fileName}`);
  push(`https://gcore.jsdelivr.net/gh/${cfg.repo}@${cfg.branch}/updates/${fileName}`);
  push(`https://cdn.jsdelivr.net/gh/${cfg.repo}@${cfg.branch}/updates/${fileName}`);
  push(`https://gh-proxy.com/${cfg.rawBase}${fileName}`);
  push(`https://ghproxy.net/${cfg.rawBase}${fileName}`);
  push(`https://ghfast.top/${cfg.rawBase}${fileName}`);
  if (manifest.bundle && typeof manifest.bundle.url === 'string') {
    push(`https://gh-proxy.com/${manifest.bundle.url}`);
    push(`https://ghproxy.net/${manifest.bundle.url}`);
    push(`https://ghfast.top/${manifest.bundle.url}`);
  }
  push(`${cfg.rawBase}${fileName}`);
  if (manifest.bundle && typeof manifest.bundle.url === 'string') push(manifest.bundle.url);
  return urls;
}

async function probeDownloadUrl(url) {
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4500);
  try {
    const response = await fetch(url, { signal: controller.signal, cache: 'no-store', headers: { 'User-Agent': 'xianyu-assistant-updater', Range: 'bytes=0-1023' } });
    const elapsed = Date.now() - started;
    const ok = response.ok || response.status === 206;
    try { await response.body?.cancel(); } catch { /* ignore */ }
    return { url, ok, ms: ok ? elapsed : 999999 };
  } catch { return { url, ok: false, ms: 999999 }; } finally { clearTimeout(timer); }
}

/** Probe all download routes in parallel and try the fastest responding ones first. */
async function rankDownloadUrls(urls) {
  if (!Array.isArray(urls) || urls.length <= 1) return urls || [];
  const results = await Promise.all(urls.map((url, index) => probeDownloadUrl(url).then((result) => ({ ...result, index }))));
  results.sort((a, b) => (a.ok === b.ok ? a.ms - b.ms : (a.ok ? -1 : 1)) || a.index - b.index);
  log('updater', `route probe: ${results.map((r) => { try { return `${new URL(r.url).host}=${r.ok ? r.ms + 'ms' : 'fail'}`; } catch { return '?'; } }).join(', ')}\n`);
  return results.map((r) => r.url);
}

async function downloadUpdate() {
  if (!latestManifest) {
    const checked = await checkForUpdates();
    if (!checked.ok) return { ok: false, message: checked.error || '检查更新失败' };
    if (!checked.hasUpdate) return { ok: false, message: '当前已是最新版本' };
  }
  const manifest = latestManifest;
  const expectedSha = String(manifest.bundle.sha256).toLowerCase();
  const expectedSize = Number(manifest.bundle.size) || 0;
  const updatesDir = path.join(dataDir, 'updates');
  fs.mkdirSync(updatesDir, { recursive: true });
  const finalPath = path.join(updatesDir, 'pending-update.zip');
  const errors = [];
  if (mainWindow) mainWindow.webContents.send('fishagent:updater:progress', { phase: 'connecting', received: 0, total: expectedSize, percent: 0, source: '', route: '测速选择线路…' });
  const urls = await rankDownloadUrls(updateDownloadUrls(manifest));
  for (let index = 0; index < urls.length; index += 1) {
    const url = urls[index];
    const tmpPath = `${finalPath}.part`;
    try {
      log('updater', `download attempt ${index + 1}/${urls.length}: ${url}\n`);
      if (mainWindow) mainWindow.webContents.send('fishagent:updater:progress', { phase: 'connecting', received: 0, total: expectedSize, percent: 0, source: url, route: `${index + 1}/${urls.length}` });
      const response = await fetchWithTimeout(url, 12000);
      if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
      const total = Number(response.headers.get('content-length')) || expectedSize;
      const hash = crypto.createHash('sha256');
      const stream = fs.createWriteStream(tmpPath);
      const reader = response.body.getReader();
      let received = 0; let lastSent = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = Buffer.from(value);
        received += chunk.length;
        if (received > 200 * 1024 * 1024) throw new Error('更新包过大');
        hash.update(chunk);
        if (!stream.write(chunk)) await new Promise((resolve) => stream.once('drain', resolve));
        const now = Date.now();
        if (now - lastSent > 160) {
          lastSent = now;
          if (mainWindow) mainWindow.webContents.send('fishagent:updater:progress', { phase: 'downloading', received, total, percent: total > 0 ? Math.min(99, Math.round((received / total) * 100)) : 0, source: url, route: `${index + 1}/${urls.length}` });
        }
      }
      await new Promise((resolve, reject) => { stream.end(() => resolve()); stream.once('error', reject); });
      const digest = hash.digest('hex').toLowerCase();
      if (digest !== expectedSha) throw new Error('文件校验失败（sha256 不一致）');
      if (expectedSize > 0 && received !== expectedSize) throw new Error(`文件大小不符（${received}/${expectedSize}）`);
      fs.rmSync(finalPath, { force: true });
      fs.renameSync(tmpPath, finalPath);
      if (mainWindow) mainWindow.webContents.send('fishagent:updater:progress', { phase: 'done', received, total, percent: 100, source: url, route: `${index + 1}/${urls.length}` });
      log('updater', `download ok ${received} bytes via ${url}\n`);
      return { ok: true, path: finalPath, size: received, source: url, version: manifest.version };
    } catch (error) {
      try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
      const message = error && error.name === 'AbortError' ? '连接超时' : (error && error.message || String(error));
      errors.push(`${new URL(url).host} -> ${message}`);
      log('updater', `download attempt failed: ${url} -> ${message}\n`);
    }
  }
  return { ok: false, message: `所有更新线路均下载失败：${errors.join('；')}`, details: errors };
}

function installUpdate() {
  if (!app.isPackaged) return { ok: false, message: '开发模式下不支持自动安装更新' };
  const zipPath = path.join(dataDir, 'updates', 'pending-update.zip');
  if (!fs.existsSync(zipPath)) return { ok: false, message: '还没有下载好的更新包，请先下载更新' };
  const scriptPath = path.join(runtimeDir, 'updater', 'apply-update.mjs');
  const nodeExe = path.join(runtimeDir, 'node', 'node.exe');
  if (!fs.existsSync(scriptPath) || !fs.existsSync(nodeExe)) return { ok: false, message: '缺少更新安装脚本，请重新安装完整版' };
  try {
    const child = spawn(nodeExe, [scriptPath, String(process.pid), zipPath, path.dirname(process.execPath), process.resourcesPath, runtimeDir, process.execPath], { detached: true, stdio: 'ignore', windowsHide: true, cwd: dataDir });
    child.unref();
    log('updater', `apply script spawned pid=${child.pid}\n`);
  } catch (error) {
    return { ok: false, message: `启动更新脚本失败：${error && error.message || error}` };
  }
  setTimeout(() => { quitRequested = true; app.quit(); }, 300);
  return { ok: true };
}

function registerUpdaterIpc() {
  ipcMain.handle('fishagent:updater:check', () => checkForUpdates());
  ipcMain.handle('fishagent:updater:download', () => downloadUpdate());
  ipcMain.handle('fishagent:updater:install', () => installUpdate());
  ipcMain.handle('fishagent:updater:version', () => ({ version: APP_VERSION, name: app.getName() }));
}

// ── Desktop preferences, backup/restore, diagnostics ──
function desktopSettingsFile() { return path.join(dataDir, 'desktop-settings.json'); }
function readDesktopSettings() { try { return JSON.parse(fs.readFileSync(desktopSettingsFile(), 'utf8')) || {}; } catch { return {}; } }
function windowStateFile() { return path.join(dataDir, 'window-state.json'); }
function loadWindowState() { try { const value = JSON.parse(fs.readFileSync(windowStateFile(), 'utf8')); if (value && Number.isFinite(value.width) && Number.isFinite(value.height) && value.width >= 800 && value.height >= 600) return value; } catch { /* ignore */ } return null; }
function saveWindowState() { if (!mainWindow || mainWindow.isDestroyed()) return; try { const bounds = mainWindow.getNormalBounds(); fs.writeFileSync(windowStateFile(), JSON.stringify({ width: bounds.width, height: bounds.height, x: bounds.x, y: bounds.y, maximized: mainWindow.isMaximized() })); } catch { /* ignore */ } }
function tailLogFile(name, lines = 120) { try { const text = fs.readFileSync(path.join(logsDir, name + '.log'), 'utf8'); return text.split(/\r?\n/).slice(-lines).join('\n'); } catch { return ''; } }
function rawUpdateConfig() { try { return JSON.parse(fs.readFileSync(path.join(dataDir, 'update-config.json'), 'utf8')) || {}; } catch { return {}; } }
function backupData() {
  try {
    const backupsDir = path.join(dataDir, 'backups');
    fs.mkdirSync(backupsDir, { recursive: true });
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
    const zipPath = path.join(backupsDir, `咸鱼助手备份-${stamp}.zip`);
    const stage = fs.mkdtempSync(path.join(dataDir, '.backup-stage-'));
    try {
      const sqlPath = path.join(stage, 'db.sql');
      const dump = spawnSync(path.join(runtimeDir, 'pgsql', 'bin', 'pg_dump.exe'), ['-h', '127.0.0.1', '-p', String(PORTS.pg), '-U', PG_USER, '-d', PG_DB, '--no-owner', '--no-privileges', '-f', sqlPath], { windowsHide: true, timeout: 120000, encoding: 'utf8' });
      if (dump.status !== 0) throw new Error('pg_dump 失败: ' + String(dump.stderr || dump.status).slice(0, 200));
      for (const name of ['secret.key', 'remembered-login.json']) { const src = path.join(dataDir, name); if (fs.existsSync(src)) fs.copyFileSync(src, path.join(stage, name)); }
      for (const dir of ['runtime-config', 'objects']) { const src = path.join(dataDir, dir); if (fs.existsSync(src)) fs.cpSync(src, path.join(stage, dir), { recursive: true }); }
      const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
      const pack = spawnSync(tar, ['-a', '-c', '-f', zipPath, '-C', stage, '.'], { windowsHide: true, timeout: 120000 });
      if (pack.status !== 0) throw new Error('打包失败: ' + String(pack.stderr || pack.status).slice(0, 200));
    } finally { try { fs.rmSync(stage, { recursive: true, force: true }); } catch { /* ignore */ } }
    const size = fs.statSync(zipPath).size;
    log('desktop', `backup ok ${zipPath} ${size}\n`);
    return { ok: true, path: zipPath, size };
  } catch (error) { log('desktop', `backup failed ${error && error.stack || error}\n`); return { ok: false, message: error && error.message || String(error) }; }
}
function restoreData() {
  try {
    const files = dialog.showOpenDialogSync(mainWindow, { title: '选择咸鱼助手备份文件', properties: ['openFile'], filters: [{ name: '咸鱼助手备份', extensions: ['zip'] }] });
    if (!files || !files[0]) return { ok: false, canceled: true };
    const scriptPath = path.join(runtimeDir, 'updater', 'restore-backup.mjs');
    const nodeExe = path.join(runtimeDir, 'node', 'node.exe');
    if (!fs.existsSync(scriptPath)) return { ok: false, message: '缺少恢复脚本 restore-backup.mjs' };
    const child = spawn(nodeExe, [scriptPath, String(process.pid), files[0], path.dirname(process.execPath), process.resourcesPath, runtimeDir, process.execPath], { detached: true, stdio: 'ignore', windowsHide: true, cwd: dataDir });
    child.unref();
    log('desktop', `restore script spawned pid=${child.pid} zip=${files[0]}\n`);
    setTimeout(() => { quitRequested = true; app.quit(); }, 300);
    return { ok: true, started: true };
  } catch (error) { return { ok: false, message: error && error.message || String(error) }; }
}
function collectDiagnostics() {
  let autoLaunch = null;
  try { autoLaunch = app.getLoginItemSettings().openAtLogin; } catch { /* ignore */ }
  return JSON.stringify({
    app: '咸鱼助手', version: APP_VERSION, exe: process.execPath, dataDir, runtimeDir, time: new Date().toISOString(), autoLaunch,
    settings: readDesktopSettings(), updateConfig: updateConfig(),
    logs: { shell: tailLogFile('shell', 30), updater: tailLogFile('updater', 50), api: tailLogFile('api', 80), worker: tailLogFile('worker', 50) },
  }, null, 2);
}
function registerDesktopIpc() {
  ipcMain.handle('fishagent:desktop:info', () => ({ version: APP_VERSION, dataDir, autoLaunch: (() => { try { return app.getLoginItemSettings().openAtLogin; } catch { return false; } })() }));
  ipcMain.handle('fishagent:desktop:set-auto-launch', (_event, enabled) => {
    try {
      app.setLoginItemSettings({ openAtLogin: Boolean(enabled), path: process.execPath, args: ['--hidden'] });
      return { ok: true, enabled: Boolean(enabled) };
    } catch (error) { return { ok: false, message: error && error.message || String(error) }; }
  });
  ipcMain.handle('fishagent:desktop:backup', () => backupData());
  ipcMain.handle('fishagent:desktop:restore', () => restoreData());
  ipcMain.handle('fishagent:desktop:diagnostics', () => collectDiagnostics());
  ipcMain.handle('fishagent:desktop:logs', (_event, payload) => { const name = ['api', 'worker', 'shell', 'updater'].includes(payload && payload.name) ? payload.name : 'api'; return { name, text: tailLogFile(name, 200) }; });
  ipcMain.handle('fishagent:desktop:copy-text', (_event, text) => { try { clipboard.writeText(String(text ?? '')); return true; } catch { return false; } });
  ipcMain.handle('fishagent:desktop:update-config:get', () => { const cfg = rawUpdateConfig(); const c = updateConfig(); return { repo: c.repo, branch: c.branch, mirrors: Array.isArray(cfg.mirrors) ? cfg.mirrors : [], configured: fs.existsSync(path.join(dataDir, 'update-config.json')) }; });
  ipcMain.handle('fishagent:desktop:update-config:set', (_event, payload) => {
    try {
      const cfg = {};
      const repo = String(payload && payload.repo || '').trim();
      const branch = String(payload && payload.branch || '').trim();
      const mirrors = Array.isArray(payload && payload.mirrors) ? payload.mirrors.map((item) => String(item || '').trim()).filter(Boolean) : [];
      if (repo) cfg.repo = repo;
      if (branch) cfg.branch = branch;
      if (mirrors.length) cfg.mirrors = mirrors;
      const file = path.join(dataDir, 'update-config.json');
      if (Object.keys(cfg).length === 0) fs.rmSync(file, { force: true }); else fs.writeFileSync(file, JSON.stringify(cfg, null, 2));
      return { ok: true };
    } catch (error) { return { ok: false, message: error && error.message || String(error) }; }
  });
  ipcMain.on('fishagent:tray:status', (_event, payload) => { try { if (tray) { const unread = Number(payload && payload.unread) || 0; tray.setToolTip('咸鱼助手' + (unread > 0 ? ` · ${unread} 条未读` : '')); } } catch { /* ignore */ } });
}

// Legacy builds shipped as FishAgent.exe. If that binary is launched (or an old shortcut
// still points at it), transparently copy/relaunch as 咸鱼助手.exe so users keep the new
// name, icon and toast identity without reinstalling.
function migrateLegacyExeIfNeeded() {
  if (isDev) return false;
  try {
    if (path.basename(process.execPath).toLowerCase() !== 'fishagent.exe') return false;
    const dir = path.dirname(process.execPath);
    const target = path.join(dir, '咸鱼助手.exe');
    if (!fs.existsSync(target)) fs.copyFileSync(process.execPath, target);
    spawn(target, process.argv.slice(1), { detached: true, stdio: 'ignore', cwd: dir }).unref();
    app.quit();
    return true;
  } catch { return false; }
}

function createWindow() {
  const savedWindow = loadWindowState();
  mainWindow = new BrowserWindow({
    width: savedWindow ? savedWindow.width : 1440,
    height: savedWindow ? savedWindow.height : 900,
    ...(savedWindow && Number.isFinite(savedWindow.x) && Number.isFinite(savedWindow.y) ? { x: savedWindow.x, y: savedWindow.y } : {}),
    minWidth: 1100,
    minHeight: 700,
    title: '咸鱼助手',
    icon: appIconPath(),
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
      preload: path.join(__dirname, 'preload.js'),
    },
  });
  Menu.setApplicationMenu(null);
  const startHidden = process.argv.includes('--hidden');
  if (savedWindow && savedWindow.maximized) mainWindow.maximize();
  let saveWindowTimer;
  const scheduleSaveWindow = () => { clearTimeout(saveWindowTimer); saveWindowTimer = setTimeout(saveWindowState, 400); };
  mainWindow.on('resize', scheduleSaveWindow);
  mainWindow.on('move', scheduleSaveWindow);
  mainWindow.once('ready-to-show', () => { if (!startHidden) mainWindow.show(); });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url) && !url.startsWith(`http://127.0.0.1:${PORTS.web}`)) {
      shell.openExternal(url);
      return { action: 'deny' };
    }
    return { action: 'allow' };
  });
  mainWindow.on('close', (event) => {
    // Closing the window keeps 咸鱼助手 running in the tray so message notifications keep working.
    saveWindowState();
    if (!quitRequested && !quitting) {
      event.preventDefault();
      mainWindow.hide();
      if (!trayHintShown && tray) {
        trayHintShown = true;
        try { tray.displayBalloon({ title: '咸鱼助手仍在后台运行', content: '点击右下角托盘图标可重新打开，右键托盘图标可退出。', iconType: 'info' }); } catch { /* ignore */ }
      }
    }
  });
  mainWindow.on('closed', () => { mainWindow = null; });
  const splash = `data:text/html;charset=utf-8,${encodeURIComponent(`
    <html><body style="-webkit-app-region:drag;margin:0;background:linear-gradient(135deg,#eef1fb 0%,#e8e4fb 100%);color:#262a4d;font-family:'Microsoft YaHei',sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;flex-direction:column;user-select:none">
      <div style="width:76px;height:76px;border-radius:20px;background:linear-gradient(135deg,#607CFA,#9E74FF);display:flex;align-items:center;justify-content:center;box-shadow:0 12px 30px rgba(110,110,240,.35)"><div style="width:46px;height:30px;border-radius:50%;background:#fff;position:relative"><span style="position:absolute;left:11px;top:10px;width:6px;height:6px;border-radius:50%;background:#5458E6"></span><span style="position:absolute;left:22px;top:12px;width:4px;height:4px;border-radius:50%;background:#5458E6"></span><span style="position:absolute;left:30px;top:12px;width:4px;height:4px;border-radius:50%;background:#5458E6"></span></div></div>
      <div style="margin-top:22px;font-size:28px;font-weight:700;letter-spacing:2px;color:#2b2f5c">咸鱼助手</div>
      <div style="margin-top:14px;font-size:14px;opacity:.78">正在启动本地服务，请稍候…</div>
      <div style="margin-top:8px;font-size:12px;opacity:.5">首次启动会初始化数据库，可能需要十几秒</div>
    </body></html>`)}`;
  mainWindow.loadURL(splash);
  return mainWindow;
}

async function boot() {
  createWindow();
  try {
    const url = await startServices();
    if (mainWindow) await mainWindow.loadURL(url);
  } catch (err) {
    startupFailed = true;
    log('shell', `startup failed: ${err && err.stack || err}\n`);
    if (!quitting) {
      dialog.showErrorBox('咸鱼助手 启动失败', `${err && err.message || err}\n\n日志目录：${logsDir}`);
      quitting = true;
      await stopServices();
      app.quit();
    }
  }
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    showMainWindow();
  });
  app.on('before-quit', (e) => {
    if (quitting) return;
    e.preventDefault();
    quitting = true;
    stopServices().finally(() => app.exit(0));
  });
  app.whenReady().then(() => { if (migrateLegacyExeIfNeeded()) return; try { app.setName('咸鱼助手'); app.setPath('userData', path.join(app.getPath('appData'), 'FishAgent')); app.setAppUserModelId('XianyuAssistant.Desktop'); } catch { /* ignore */ } registerRememberedLoginIpc(); registerWindowIpc(); registerUpdaterIpc(); registerDesktopIpc(); createTray(); return boot(); });
  // Keep running in the system tray when the window is closed; quitting goes through the tray menu.
  app.on('window-all-closed', () => { /* stay alive in tray */ });
}
