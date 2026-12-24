import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, basename } from 'node:path';
import { createServer as createVite } from 'vite';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { sha256 } from '../src/security.js';
import { ServiceError } from '../src/services.js';
import { passwordTestDatabase } from './password-login-test-database.mjs';

// Real React/API/PostgreSQL; only delays and one failed save are controlled fixtures.
const baseline = Boolean(process.env.PR14_BASELINE_WEB_ROOT);
const output = resolve(process.env.PR14_EVIDENCE_DIR ?? 'docs/evidence/pr14-auto-reply-20261217', baseline ? 'baseline' : 'screenshots');
const temporary = await mkdtemp(join(tmpdir(), 'pr14-ui-'));
const db = await passwordTestDatabase();
const app = createApp(loadConfig({ HOST: '127.0.0.1', PORT: '0', DATABASE_URL: db.url, REDIS_URL: '', ALLOW_IN_MEMORY: 'false', COOKIE_SECURE: 'false', XIANYU_QR_MODE: 'stub', AGENT_RUNTIME: 'in-process', AUTO_REPLY_MODEL_ENABLED: 'false', AUTO_REPLY_AGENT_SEND_DELAY_SECONDS: '0', AUTO_REPLY_OUTCOME_REVIEW_WORKER_ENABLED: 'false' }));
let vite, chrome, socket, held;
const results = [];
const runtimeErrors = [];
const saveResponses = [];
const waitFor = async (read, accept, label) => {
  const end = Date.now() + 20_000;
  while (Date.now() < end) { const value = await read(); if (accept(value)) return value; await new Promise(r => setTimeout(r, 70)); }
  throw new Error(`Timed out: ${label}`);
};
try {
  await mkdir(output, { recursive: true });
  const admin = await app.store.createAdmin({ email: 'pr14-ui@example.test', passwordHash: 'fixture-only', displayName: '截图验收', role: 'admin' });
  const csrf = 'isolated-pr14-ui-csrf';
  const session = await app.store.createSession({ adminId: admin.id, csrfTokenHash: sha256(csrf), expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
  const account = await app.store.createAccount({ adminId: admin.id, platform: 'xianyu', sellerRef: 'pr14-ui-seller', displayName: 'PR14 隔离验收账号' });
  const product = await app.store.createProduct({ adminId: admin.id, accountId: account.id, externalProductRef: 'pr14-demo-01', title: '自动回复展示商品', priceMinor: 1990, status: 'published', knowledgeBase: '仅用于自动回复开关验收的隔离测试商品。' });
  await app.store.createProduct({ adminId: admin.id, accountId: account.id, externalProductRef: 'pr14-demo-02', title: '普通商品 · 默认开启', priceMinor: 3900, status: 'published' });
  // Stable timestamps keep the baseline/final catalog order and visible dates comparable.
  await db.pool.query("UPDATE products.products SET created_at = $1::timestamptz + CASE WHEN external_product_ref = 'pr14-demo-02' THEN interval '1 second' ELSE interval '0 seconds' END, updated_at = $1 WHERE account_id = $2", ['2026-12-17T00:00:00.000Z', account.id]);
  const listProducts = app.products.list.bind(app.products);
  app.products.list = async (...args) => { await new Promise(r => setTimeout(r, 250)); return listProducts(...args); };
  const coupon = await app.store.createCouponBatch({ adminId: admin.id, accountId: account.id, label: '验收卡券 · 可切换', purpose: 'text', metadata: { description: '纯 Switch 双端验收' } });
  const pausedCoupon = await app.store.createCouponBatch({ adminId: admin.id, accountId: account.id, label: '验收卡券 · 暂停', purpose: 'text' });
  const closedCoupon = await app.store.createCouponBatch({ adminId: admin.id, accountId: account.id, label: '验收卡券 · 已关闭', purpose: 'text' });
  await app.store.updateCouponBatch({ adminId: admin.id, batchId: pausedCoupon.id, patch: { status: 'paused' } });
  await app.store.updateCouponBatch({ adminId: admin.id, batchId: closedCoupon.id, patch: { status: 'closed' } });
  const updateProduct = app.products.update.bind(app.products);
  const updateSettings = app.autoReplyAgentSettings.update.bind(app.autoReplyAgentSettings);
  let productDelay, productError = false;
  app.products.update = async input => { if (productDelay) await productDelay; if (productError) throw new ServiceError(503, 'EVIDENCE_SAVE_FAILED', '保存失败，请重试（隔离测试）'); return updateProduct(input); };
  await app.listen();
  const api = `http://127.0.0.1:${app.server.address().port}`;
  process.env.VITE_API_MODE = 'live'; process.env.VITE_API_PROXY_TARGET = api;
  vite = await createVite({ root: process.env.PR14_BASELINE_WEB_ROOT ?? resolve(import.meta.dirname, '../../web'), cacheDir: join(temporary, 'vite-cache'), server: { host: '127.0.0.1', port: 0 } });
  await vite.listen();
  const web = `http://127.0.0.1:${vite.httpServer.address().port}`;
  app.config.webSocketAllowedOrigins.push(web);
  const probe = createServer(); await new Promise(r => probe.listen(0, '127.0.0.1', r)); const port = probe.address().port; await new Promise(r => probe.close(r));
  chrome = spawn(process.env.CHROME_PATH ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe', ['--headless=new', '--disable-gpu', '--no-first-run', `--remote-debugging-port=${port}`, `--user-data-dir=${join(temporary, 'chrome')}`, 'about:blank'], { windowsHide: true, stdio: 'ignore' });
  const target = await waitFor(async () => { try { return (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(t => t.type === 'page'); } catch { return undefined; } }, Boolean, 'Chrome');
  socket = new WebSocket(target.webSocketDebuggerUrl); await new Promise((ok, fail) => { socket.onopen = ok; socket.onerror = fail; });
  let nextId = 0; const pending = new Map();
  socket.onmessage = e => { const reply = JSON.parse(e.data);
    if (reply.method === 'Network.responseReceived' && new URL(reply.params.response.url).pathname === `/api/v1/products/${product.id}`) saveResponses.push({ requestId: reply.params.requestId, status: reply.params.response.status });
    if (reply.method === 'Runtime.consoleAPICalled' && reply.params.type === 'error') runtimeErrors.push(reply.params.args.map(a => a.value ?? a.description ?? '').join(' '));
    if (reply.method === 'Runtime.exceptionThrown') runtimeErrors.push(reply.params.exceptionDetails.exception?.description ?? reply.params.exceptionDetails.text);
    const call = pending.get(reply.id); if (!call) return; pending.delete(reply.id); reply.error ? call.reject(new Error(reply.error.message)) : call.resolve(reply.result); };
  const send = (method, params = {}) => new Promise((resolve, reject) => { const id = ++nextId; pending.set(id, { resolve, reject }); socket.send(JSON.stringify({ id, method, params })); });
  const evaluate = async expression => { const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? 'Page exception'); return r.result?.value; };
  const click = async selector => {
    const point = await evaluate(`(()=>{const b=document.querySelector(${JSON.stringify(selector)});if(!b||b.disabled)return null;b.scrollIntoView({block:'center',inline:'center'});const r=b.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2};})()`);
    assert.ok(point, `clickable ${selector}`);
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
  };
  const pressSpace = async selector => {
    await evaluate(`document.querySelector(${JSON.stringify(selector)}).focus()`);
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 });
  };
  const navigate = async (route, selector) => { await send('Page.navigate', { url: `${web}/${route}` }); await waitFor(() => evaluate(`Boolean(document.querySelector(${JSON.stringify(selector)}))`), Boolean, route); await evaluate('document.fonts.ready.then(()=>true)'); };
  const capture = async (name, focus) => {
    if (focus) await evaluate(`document.querySelector(${JSON.stringify(focus)})?.scrollIntoView({block:'center',inline:'center'})`);
    await evaluate('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
    const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    await writeFile(join(output, `${name}.png`), Buffer.from(shot.data, 'base64'));
  };
  await send('Network.enable');
  await send('Runtime.enable');
  for (const [name, value] of [['session_id', session.id], ['csrf_token', csrf]]) await send('Network.setCookie', { name, value, url: web });
  await send('Page.navigate', { url: web });
  await evaluate(`localStorage.setItem('xianyu.activeAccountId',${JSON.stringify(account.id)})`);
  assert.equal((await app.autoReplyAgentSettings.get(admin.id, account.id)).enabled, true);
  const productSwitch = 'button[role="switch"][aria-label="自动回复展示商品的自动回复"]';
  const couponSwitch = 'button.coupon-status-switch[aria-label^="验收卡券 · 可切换"]';
  const closedCouponSwitch = 'button.coupon-status-switch[aria-label^="验收卡券 · 已关闭"]';
  const accountSwitch = '.auto-reply-agent-editor .settings-checkbox input';
  for (const [label, width, height] of [['desktop', 1440, 900], ['mobile', 390, 844]]) {
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 900 });
    let current = await app.store.getProduct(admin.id, product.id);
    if (current.autoReplyEnabled === false) await updateProduct({ adminId: admin.id, productId: product.id, expectedConfigVersion: current.configVersion, patch: { autoReplyEnabled: true }, requestId: `reset-${label}`, traceId: `reset-${label}` });
    const settings = await app.autoReplyAgentSettings.get(admin.id, account.id);
    if (!settings.enabled) await updateSettings({ adminId: admin.id, accountId: account.id, expectedVersion: settings.configVersion, patch: { enabled: true }, requestId: `reset-agent-${label}`, traceId: `reset-agent-${label}` });
    await navigate('products', '.products-row:not(.products-head)');
    await capture(`products-${label}-overview`);
    if (!baseline) {
      assert.equal(await evaluate(`document.querySelector(${JSON.stringify(productSwitch)}).getAttribute("aria-checked") === "true"`), true);
      await capture(`products-${label}-enabled`, productSwitch);
      productDelay = new Promise(r => { held = r; });
      await click(productSwitch);
      await waitFor(() => evaluate(`document.querySelector(${JSON.stringify(productSwitch)})?.disabled`), Boolean, 'product submitting');
      await capture(`products-${label}-saving`, productSwitch);
      held(); held = undefined; productDelay = undefined;
      await waitFor(() => app.store.getProduct(admin.id, product.id), p => p.autoReplyEnabled === false, 'product PostgreSQL off');
      await navigate('products', productSwitch);
      await waitFor(() => evaluate(`document.querySelector(${JSON.stringify(productSwitch)}).getAttribute("aria-checked") === "true"`), v => v === false, 'product reload off');
      await capture(`products-${label}-disabled`, productSwitch);
      productError = true; await click(productSwitch);
      await waitFor(() => evaluate('document.querySelector(".app-toast-error")?.innerText'), text => text?.includes('保存失败，请重试'), 'shared error toast');
      const response = saveResponses.filter(r => r.status === 503).at(-1);
      assert.ok(response, 'The test fixture must produce a real HTTP 503');
      const failure = JSON.parse((await send('Network.getResponseBody', { requestId: response.requestId })).body);
      assert.equal(failure.error.code, 'EVIDENCE_SAVE_FAILED');
      assert.equal(await evaluate('document.querySelectorAll(".app-toast-error").length'), 1);
      assert.equal(await evaluate('Boolean(document.querySelector(".products-inline-error"))'), false);
      await capture(`products-${label}-error`, productSwitch); productError = false;
      assert.equal((await app.store.getProduct(admin.id, product.id)).autoReplyEnabled, false);
      assert.equal(await evaluate(`document.querySelector(${JSON.stringify(productSwitch)}).getAttribute("aria-checked")`), 'false');
      await click('.app-toast-dismiss');
      await waitFor(() => evaluate('Boolean(document.querySelector(".app-toast-error"))'), v => v === false, 'toast dismissed');
      // A repeated failure must re-open one toast; a successful retry must clear it without dismissal.
      const failuresBeforeRetry = saveResponses.filter(r => r.status === 503).length;
      productError = true;
      await click(productSwitch);
      await waitFor(() => evaluate('document.querySelector(".app-toast-error")?.innerText'), Boolean, 'repeated error toast');
      assert.equal(saveResponses.filter(r => r.status === 503).length, failuresBeforeRetry + 1);
      assert.equal(await evaluate('document.querySelectorAll(".app-toast-error").length'), 1);
      productError = false;
      await pressSpace(productSwitch);
      await waitFor(() => app.store.getProduct(admin.id, product.id), p => p.autoReplyEnabled === true, 'retry PostgreSQL on');
      await navigate('products', productSwitch);
      assert.equal(await evaluate('Boolean(document.querySelector(".app-toast-error"))'), false);
      await capture(`products-${label}-recovered`, productSwitch);
      await click(productSwitch);
      await waitFor(() => app.store.getProduct(admin.id, product.id), p => p.autoReplyEnabled === false, 'reset off after retry');
    }
    await navigate(`settings?accountId=${account.id}&tab=autoReply`, accountSwitch);
    assert.equal(await evaluate(`document.querySelector(${JSON.stringify(accountSwitch)}).checked`), true);
    assert.equal(await evaluate('document.querySelector(".auto-reply-agent-fields").disabled'), false);
    assert.equal(await evaluate('Boolean(document.querySelector(".settings-checkbox-note"))'), false);
    await capture(`settings-${label}-original-enabled`, accountSwitch);
    if (!baseline) {
      // Existing master UI: off disables all products without overwriting their choices.
      await click(accountSwitch);
      await click('.auto-reply-agent-editor button[type="submit"]');
      await waitFor(() => app.autoReplyAgentSettings.get(admin.id, account.id), s => !s.enabled, 'master PostgreSQL off');
      const masterOff = await app.autoReplyAgentSettings.get(admin.id, account.id);
      assert.equal((await app.store.getProduct(admin.id, product.id)).autoReplyEnabled, false);
      await navigate(`settings?accountId=${account.id}&tab=autoReply`, accountSwitch);
      assert.equal(await evaluate(`document.querySelector(${JSON.stringify(accountSwitch)}).checked`), false);
      await capture(`settings-${label}-original-disabled`, accountSwitch);
      await navigate('products', productSwitch);
      await pressSpace(productSwitch);
      await waitFor(() => app.store.getProduct(admin.id, product.id), p => p.autoReplyEnabled === true, 'keyboard product on under master off');
      await navigate('products', productSwitch);
      assert.equal(await evaluate(`document.querySelector(${JSON.stringify(productSwitch)}).getAttribute("aria-checked") === "true"`), true);
      assert.deepEqual(await app.autoReplyAgentSettings.get(admin.id, account.id), masterOff);
      await capture(`products-${label}-master-off-product-on`, productSwitch);
      await navigate(`settings?accountId=${account.id}&tab=autoReply`, accountSwitch);
      await click(accountSwitch);
      await click('.auto-reply-agent-editor button[type="submit"]');
      await waitFor(() => app.autoReplyAgentSettings.get(admin.id, account.id), s => s.enabled, 'master PostgreSQL on');
      assert.equal((await app.store.getProduct(admin.id, product.id)).autoReplyEnabled, true);
      assert.equal('enabledAt' in await app.autoReplyAgentSettings.get(admin.id, account.id), false);
      results.push({ viewport: `${width}x${height}`, productSaveAndReload: true, productKeyboardSpace: true, productErrorPreservesDatabase: true, sharedErrorToast: true, repeatedErrorToast: true, retryClearsErrorToast: true, injectedSaveFailure: { httpStatus: 503, code: 'EVIDENCE_SAVE_FAILED' }, retrySaveAndReload: true, accountSaveAndReload: true, productDoesNotChangeMaster: true, masterDoesNotChangeProduct: true });
    }
    await app.store.updateCouponBatch({ adminId: admin.id, batchId: coupon.id, patch: { status: 'active' } });
    await navigate('coupons', couponSwitch);
    await capture(`coupons-${label}-switches`, couponSwitch);
    if (!baseline) {
      assert.ok(await evaluate('document.querySelector(".coupons-head").innerText.includes("启用状态")'));
      assert.equal(await evaluate(`getComputedStyle(document.querySelector(${JSON.stringify(couponSwitch)})).backgroundColor`), await evaluate('(()=>{const e=document.createElement("span");e.style.color="var(--link)";document.body.append(e);const c=getComputedStyle(e).color;e.remove();return c;})()'));
      assert.equal(await evaluate(`document.querySelector(${JSON.stringify(couponSwitch)}).textContent.trim()`), '');
      assert.equal(await evaluate('document.querySelectorAll(".coupon-status-switch em").length'), 0);
      assert.equal(await evaluate(`document.querySelector(${JSON.stringify(closedCouponSwitch)}).disabled`), true);
      await click(couponSwitch);
      await waitFor(() => app.store.getCouponBatch(admin.id, coupon.id), b => b.status === 'paused', 'coupon PostgreSQL paused');
      await navigate('coupons', couponSwitch);
      assert.equal(await evaluate(`document.querySelector(${JSON.stringify(couponSwitch)}).getAttribute("aria-checked")`), 'false');
      await capture(`coupons-${label}-paused`, couponSwitch);
      await pressSpace(couponSwitch);
      await waitFor(() => app.store.getCouponBatch(admin.id, coupon.id), b => b.status === 'active', 'coupon keyboard PostgreSQL active');
      await navigate('coupons', couponSwitch);
      assert.equal(await evaluate(`document.querySelector(${JSON.stringify(couponSwitch)}).getAttribute("aria-checked")`), 'true');
      Object.assign(results.at(-1), { couponNoVisibleSwitchText: true, couponSaveAndReload: true, couponKeyboardSpace: true, closedCouponDisabled: true });
    }
  }
  if (!baseline) assert.deepEqual(runtimeErrors, [], 'Browser must not report React render loops or uncaught exceptions');
  await writeFile(join(output, 'result.json'), JSON.stringify({ baseline, path: 'Chrome/CDP -> React -> API -> PostgreSQL -> reload DOM', results, productionData: false, runtimeErrors }, null, 2));
  console.log(`PR14 ${baseline ? 'baseline' : 'UI persistence'} screenshots PASS: ${output}`);
} finally {
  held?.(); socket?.close(); chrome?.kill(); await vite?.close(); await app.close(); await db.close();
  if (dirname(temporary) !== resolve(tmpdir()) || !basename(temporary).startsWith('pr14-ui-')) throw new Error('Unexpected fixture directory');
  await rm(temporary, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
