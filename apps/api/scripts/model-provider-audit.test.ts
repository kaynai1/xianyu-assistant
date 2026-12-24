import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import type { AuditEventRecord } from '../src/domain.js';
import type { OpenAIResolvedConfig } from '../src/openai-settings.js';
import { PiModelClientError, type ModelClient, type ModelProbeResult } from '../src/pi-runtime.js';
import { PostgresStore } from '../src/store-postgres.js';
import { Redis } from 'ioredis';

const databaseUrl = process.env.MODEL_PROVIDER_AUDIT_TEST_DATABASE_URL;
if (databaseUrl) assert.match(new URL(databaseUrl).pathname, /^\/xianyu_provider_audit_test[_a-z0-9]*$/, 'use an isolated provider audit test database');

test('application audits provider events once per affected role, never healthy scans or successful traffic', async () => {
  const runtime = createApp(loadConfig({ NODE_ENV: 'test', ALLOW_IN_MEMORY: databaseUrl ? 'false' : 'true', DATABASE_URL: databaseUrl, REDIS_URL: process.env.MODEL_PROVIDER_AUDIT_TEST_REDIS_URL ?? '', XIANYU_QR_MODE: 'stub', AGENT_RUNTIME: 'in-process', PORT: '0' }));
  runtime.modelProviderRuntime.stopScheduler();
  const audits: AuditEventRecord[] = [];
  const recordAudit = runtime.store.recordAudit.bind(runtime.store);
  runtime.store.recordAudit = async (event) => { await recordAudit(event); audits.push(event); };
  let failPrimary = false;
  let probeResult: ModelProbeResult = { ok: true, latencyMs: 1 };
  let probes = 0;
  const clients: Record<string, ModelClient> = {
    primary: {
      complete: async () => { if (failPrimary) throw new PiModelClientError('MODEL_TIMEOUT', 'synthetic failure'); return { content: 'ok', model: 'test' }; },
      safeProbe: async () => { probes++; return probeResult; },
    },
    backup: { complete: async () => ({ content: 'backup', model: 'test' }) },
  };
  runtime.openaiSettings.createRuntimeClient = async (config) => clients[config.role]!;
  try {
    const admin = await runtime.store.createAdmin({ email: `audit-test-${crypto.randomUUID()}@example.com`, displayName: 'Audit test', passwordHash: 'synthetic' });
    const account = await runtime.store.createAccount({ adminId: admin.id, platform: 'xianyu', sellerRef: `audit-test-${crypto.randomUUID()}` });
    const configs = (['primary', 'backup'] as const).map((role): OpenAIResolvedConfig => ({ id: role, accountId: account.id, role, provider: role, alias: role, baseUrl: 'https://unused.invalid/v1', model: 'test', wireApi: 'responses', timeoutMs: 1000, status: 'active', version: 1, apiKeyConfigured: true, apiKey: 'synthetic', canReveal: false }));
    const service = await runtime.modelProviderRuntime.resolve({ adminId: admin.id, accountId: account.id, configs, mode: 'auto', routingVersion: 0 });
    const events = () => audits.filter(event => /^model_provider\.(circuit_|probe_)/.test(event.action));
    for (let i = 0; i < 120; i++) await runtime.modelProviderRuntime.probeDue();
    for (let i = 0; i < 5; i++) await service.complete({ messages: [{ role: 'user', content: 'test' }] });
    await service.stream({ messages: [{ role: 'user', content: 'stream test' }] });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(events().length, 0, 'healthy scans and successful complete/stream calls must not emit circuit audits');
    assert.equal(probes, 0, 'healthy scans must not call a provider');

    failPrimary = true;
    assert.equal((await service.complete({ messages: [{ role: 'user', content: 'fail over' }] })).content, 'backup');
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(events().map(event => event.action), ['model_provider.circuit_open']);
    assert.equal(events()[0]!.targetRef, `${account.id}:primary`);
    for (let i = 0; i < 3; i++) await runtime.modelProviderRuntime.probeDue();
    assert.equal(events().length, 1, 'a pending cooldown must not replay the open event');

    await runtime.modelProviderRuntime.forceProbe({ adminId: admin.id, accountId: account.id, role: 'primary' });
    assert.deepEqual(events().map(event => event.action), ['model_provider.circuit_open', 'model_provider.circuit_half_open', 'model_provider.circuit_closed']);
    for (const code of ['PROBE_TIMEOUT', 'PROBE_UNSUPPORTED'] as const) {
      probeResult = { ok: false, code, latencyMs: 1 };
      await runtime.modelProviderRuntime.forceProbe({ adminId: admin.id, accountId: account.id, role: 'primary' });
    }
    assert.deepEqual(events().slice(3).map(event => event.action), ['model_provider.circuit_half_open', 'model_provider.probe_failed', 'model_provider.circuit_half_open', 'model_provider.probe_unsupported']);
    assert.ok(events().every(event => event.targetRef === `${account.id}:primary`), 'unchanged backup must not emit events');
    for (let i = 0; i < 3; i++) await runtime.modelProviderRuntime.probeDue();
    assert.equal(events().length, 7, 'snapshot flushes must not replay probe outcomes');
    if (runtime.store instanceof PostgresStore) {
      const stored = await runtime.store.pool.query("select action,target_ref,occurrence_count from observability.audit_events where account_id=$1 and action ~ '^model_provider\\.(circuit_|probe_)' order by created_at,id", [account.id]);
      assert.equal(stored.rows.length, 7, 'the real audit table must contain only the seven actual events');
      assert.ok(stored.rows.every(row => row.target_ref === `${account.id}:primary` && Number(row.occurrence_count) === 1));
      assert.deepEqual(stored.rows.map(row => row.action).sort(), events().map(event => event.action).sort());
    }
    if (databaseUrl && process.env.MODEL_PROVIDER_AUDIT_TEST_REDIS_URL) {
      const redis = new Redis(process.env.MODEL_PROVIDER_AUDIT_TEST_REDIS_URL);
      try {
        const persisted = JSON.parse((await redis.get(`model:provider:state:v2:${account.id}:1`))!);
        assert.equal(persisted.providerStates.primary.state, 'OPEN');
        assert.equal(persisted.providerStates.primary.lastTransitionReason, 'PROBE_UNSUPPORTED');
        assert.equal(persisted.stateRevision, service.getRuntimeSnapshot().stateRevision);
        assert.ok(await redis.zscore('model:probe:due:v2', `${admin.id}:${account.id}:1:primary`), 'due probe recovery must stay scheduled');
      } finally { await redis.quit(); }
    }
  } finally { await runtime.close(); }
});
