import assert from 'node:assert/strict';
import test from 'node:test';
import { autoReplyAdmissionCode } from '../src/auto-reply-enqueue-gate.js';
import { MemoryStore } from '../src/store-memory.js';
import { ProductService } from '../src/services.js';
import { AutoReplyAgentSettingsService, DEFAULT_AUTO_REPLY_AGENT_CONFIG } from '../src/auto-reply-agent-settings.js';

const productEnabledAt = '2026-12-13T02:00:00.000Z';

test('master and product switches require both enabled without adding an account enable-time gate', () => {
  for (const enabled of [false, true]) for (const productAutoReplyEnabled of [false, true]) {
    assert.equal(autoReplyAdmissionCode({ enabled, productAutoReplyEnabled, messageAt: '2020-01-01T00:00:00.000Z' }), !enabled ? 'AUTO_REPLY_DISABLED' : !productAutoReplyEnabled ? 'PRODUCT_AUTO_REPLY_DISABLED' : undefined);
  }
  assert.equal(autoReplyAdmissionCode({ enabled: true, messageAt: '2026-12-13T01:59:59.999Z', productAutoReplyEnabledAt: productEnabledAt }), 'PRODUCT_AUTO_REPLY_BEFORE_ENABLE');
  assert.equal(autoReplyAdmissionCode({ enabled: true, messageAt: productEnabledAt, productAutoReplyEnabledAt: productEnabledAt }), undefined);
});

test('product toggles leave master settings intact and master toggles retain product choices', async () => {
  const store = new MemoryStore();
  const admin = await store.createAdmin({ email: 'switch-linkage@example.test', passwordHash: 'fixture', displayName: 'Switch linkage' });
  const account = await store.createAccount({ adminId: admin.id, platform: 'xianyu', sellerRef: 'switch-linkage' });
  const settings = new AutoReplyAgentSettingsService(store, DEFAULT_AUTO_REPLY_AGENT_CONFIG, async () => 'audit');
  const products = new ProductService(store, async () => 'audit');
  let product = await store.createProduct({ adminId: admin.id, accountId: account.id, externalProductRef: 'linked-product', title: 'Switch linkage', status: 'published' });
  const original = await settings.get(admin.id, account.id);
  assert.equal(original.enabled, true);
  assert.equal('enabledAt' in original, false);
  assert.equal(product.autoReplyEnabled, true);
  const off = await settings.update({ adminId: admin.id, accountId: account.id, expectedVersion: original.configVersion, patch: { enabled: false }, requestId: 'master-off', traceId: 'master-off' });
  const toggle = async (enabled: boolean) => {
    product = await products.update({ adminId: admin.id, productId: product.id, expectedConfigVersion: product.configVersion, patch: { autoReplyEnabled: enabled }, requestId: 'product-toggle', traceId: 'product-toggle' });
  };
  await toggle(false); await toggle(true);
  assert.deepEqual(await settings.get(admin.id, account.id), off);
  assert.equal(autoReplyAdmissionCode({ enabled: off.enabled, messageAt: new Date().toISOString(), productAutoReplyEnabled: product.autoReplyEnabled }), 'AUTO_REPLY_DISABLED');
  await toggle(false);
  const on = await settings.update({ adminId: admin.id, accountId: account.id, expectedVersion: off.configVersion, patch: { enabled: true }, requestId: 'master-on', traceId: 'master-on' });
  assert.equal('enabledAt' in on, false);
  assert.equal((await store.getProduct(admin.id, product.id))?.autoReplyEnabled, false);
  assert.equal(autoReplyAdmissionCode({ enabled: on.enabled, messageAt: new Date().toISOString(), productAutoReplyEnabled: product.autoReplyEnabled }), 'PRODUCT_AUTO_REPLY_DISABLED');
  await toggle(true);
  assert.deepEqual(await settings.get(admin.id, account.id), on);
  assert.equal(autoReplyAdmissionCode({ enabled: on.enabled, messageAt: new Date().toISOString(), productAutoReplyEnabled: product.autoReplyEnabled, productAutoReplyEnabledAt: product.autoReplyEnabledAt }), undefined);
});

test('product auto reply switch records its own enable time and survives catalog sync', async () => {
  const store = new MemoryStore();
  const admin = await store.createAdmin({ email: 'product-auto-reply@example.com', passwordHash: 'hash', displayName: 'Product Auto Reply' });
  const account = await store.createAccount({ adminId: admin.id, platform: 'xianyu', sellerRef: 'product-auto-reply-seller' });
  const products = new ProductService(store, async () => 'audit');
  const created = await store.upsertExternalProduct({
    adminId: admin.id,
    accountId: account.id,
    syncedAt: '2026-12-13T01:00:00.000Z',
    item: { externalProductRef: 'item-idle', title: '闲置相机', imageUrls: [], attributes: {}, sourcePayloadDigest: 'digest' },
  });
  assert.equal(created.product.autoReplyEnabled, true);
  assert.equal(created.product.autoReplyEnabledAt, '2026-12-13T01:00:00.000Z');
  const disabled = await products.update({ adminId: admin.id, productId: created.product.id, accountId: account.id, expectedConfigVersion: created.product.configVersion, patch: { autoReplyEnabled: false, autoReplyEnabledAt: '2000-01-01T00:00:00.000Z' }, requestId: 'req-off', traceId: 'trace-off' });
  assert.equal(disabled.autoReplyEnabled, false);
  assert.equal(disabled.autoReplyEnabledAt, undefined);
  const syncedOff = await store.upsertExternalProduct({
    adminId: admin.id,
    accountId: account.id,
    syncedAt: '2026-12-13T01:30:00.000Z',
    item: { externalProductRef: 'item-idle', title: '闲置相机', imageUrls: [], attributes: {}, sourcePayloadDigest: 'digest-2' },
  });
  assert.equal(syncedOff.action, 'updated');
  assert.equal(syncedOff.product.autoReplyEnabled, false);
  assert.equal(syncedOff.product.autoReplyEnabledAt, undefined);
  assert.deepEqual(await store.findProductAutoReplyEnabled(admin.id, account.id, 'item-idle'), { enabled: false });
  assert.deepEqual(await store.findProductAutoReplyEnabled(admin.id, account.id, 'missing-item'), { enabled: true });
  const enabled = await products.update({ adminId: admin.id, productId: created.product.id, accountId: account.id, expectedConfigVersion: syncedOff.product.configVersion, patch: { autoReplyEnabled: true, autoReplyEnabledAt: '2000-01-01T00:00:00.000Z' }, requestId: 'req-on', traceId: 'trace-on' });
  assert.equal(enabled.autoReplyEnabled, true);
  assert.notEqual(enabled.autoReplyEnabledAt, '2000-01-01T00:00:00.000Z');
  assert.notEqual(enabled.autoReplyEnabledAt, created.product.autoReplyEnabledAt);
  assert.ok(enabled.autoReplyEnabledAt && Math.abs(Date.parse(enabled.autoReplyEnabledAt) - Date.now()) < 60_000);
  const syncedOn = await store.upsertExternalProduct({
    adminId: admin.id,
    accountId: account.id,
    syncedAt: '2026-12-13T03:00:00.000Z',
    item: { externalProductRef: 'item-idle', title: '闲置相机', imageUrls: [], attributes: {}, sourcePayloadDigest: 'digest-3' },
  });
  assert.equal(syncedOn.product.autoReplyEnabledAt, enabled.autoReplyEnabledAt);
  assert.deepEqual(await store.findProductAutoReplyEnabled(admin.id, account.id, 'item-idle'), { enabled: true, enabledAt: enabled.autoReplyEnabledAt });
});
