import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { PostgresStore } from '../src/store-postgres.js';
import { AccountProxyService } from '../src/account-proxy-service.js';

const databaseUrl = process.env.DATABASE_URL ?? 'postgres://xianyu:xianyu_dev_only@127.0.0.1:5432/xianyu_agent';

test('PostgresStore persists encrypted account proxy config (078), enforces optimistic version lock, counts shared endpoints, and purges on account hard delete', async () => {
  const store = new PostgresStore(databaseUrl);
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  let adminId: string | undefined;
  let accAId: string | undefined;
  let accBId: string | undefined;

  try {
    const admin = await store.createAdmin({
      email: `proxy-pg-${suffix}@example.com`,
      passwordHash: randomUUID(),
      displayName: 'PG Proxy Test',
    });
    adminId = admin.id;
    const accA = await store.createAccount({ adminId: admin.id, platform: 'xianyu', sellerRef: `pg-seller-a-${suffix}`, displayName: 'PG 账号 A' });
    const accB = await store.createAccount({ adminId: admin.id, platform: 'xianyu', sellerRef: `pg-seller-b-${suffix}`, displayName: 'PG 账号 B' });
    accAId = accA.id;
    accBId = accB.id;

    const service = new AccountProxyService(store, {
      encryptionKey: 'pg-test-encryption-key-0123456789',
    });

    // Save proxy for Account A
    const savedA = await service.update({
      adminId: admin.id,
      accountId: accA.id,
      config: {
        mode: 'proxy',
        protocol: 'socks5',
        host: '100.115.48.3',
        port: 10808,
        username: 'xyproxy',
        password: 'pg-secret-password',
      },
    });
    assert.equal(savedA.mode, 'proxy');
    assert.equal(savedA.protocol, 'socks5h');
    assert.equal(savedA.hasPassword, true);
    assert.equal(savedA.configVersion, 2);

    // Inspect raw PostgreSQL row to prove ciphertext is stored, never plaintext
    const raw = await pool.query('select mode, protocol, host, port, password_ciphertext, config_version from accounts.account_proxy_configs where account_id=$1', [accA.id]);
    assert.equal(raw.rowCount, 1);
    assert.equal(raw.rows[0].mode, 'proxy');
    assert.equal(raw.rows[0].protocol, 'socks5h');
    assert.equal(raw.rows[0].host, '100.115.48.3');
    assert.equal(raw.rows[0].port, 10808);
    assert.ok(String(raw.rows[0].password_ciphertext).startsWith('v1.'));
    assert.equal(String(raw.rows[0].password_ciphertext).includes('pg-secret-password'), false);

    // Save same endpoint on Account B and verify sharedEndpointAccountCount === 1
    await service.update({
      adminId: admin.id,
      accountId: accB.id,
      config: { mode: 'proxy', protocol: 'socks5h', host: '100.115.48.3', port: 10808 },
    });
    const viewA = await service.get(admin.id, accA.id);
    assert.equal(viewA.sharedEndpointAccountCount, 1);

    // Stale expectedConfigVersion fails atomically
    await assert.rejects(
      () => service.update({ adminId: admin.id, accountId: accA.id, config: { mode: 'direct', expectedConfigVersion: 1 } }),
      /ACCOUNT_PROXY_VERSION_CONFLICT/,
    );

    // Hard delete Account A must purge accounts.account_proxy_configs automatically
    await store.deleteAccount(admin.id, accA.id);
    accAId = undefined;
    const afterDelete = await pool.query('select 1 from accounts.account_proxy_configs where account_id=$1', [accA.id]);
    assert.equal(afterDelete.rowCount, 0);

    await service.close();
  } finally {
    if (adminId && accAId) await store.deleteAccount(adminId, accAId).catch(() => undefined);
    if (adminId && accBId) await store.deleteAccount(adminId, accBId).catch(() => undefined);
    if (adminId) await pool.query('delete from auth.admins where id=$1', [adminId]).catch(() => undefined);
    await store.close();
    await pool.end();
  }
});
