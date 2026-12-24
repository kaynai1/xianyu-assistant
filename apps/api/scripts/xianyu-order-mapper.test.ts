import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { mapXianyuOrder, mapXianyuOrderPage } from '../src/xianyu-order-mapper.js';
import { parseSkuSpec } from '../src/coupon-delivery.js';
import { MemoryStore } from '../src/store-memory.js';

test('keeps paired specName/specValue priority over itemInfoLines', () => {
  const mapped = mapXianyuOrder({
    commonData: {
      orderId: 'X-PAIRED',
      itemId: 'item-1',
      itemInfo: { itemName: '测试商品', specName: '颜色', specValue: '红色' },
      orderStatus: '待发货',
    },
    itemVO: {
      itemInfoLines: [{ key: '规格', value: '120 点' }],
    },
  });
  assert.equal(mapped?.skuSpec, '颜色:红色');
});

test('falls back to itemVO.itemInfoLines for sold-orders responses and stays compatible with parseSkuSpec', () => {
  const page = mapXianyuOrderPage({
    ret: ['SUCCESS::调用成功'],
    data: {
      module: {
        items: [{
          commonData: { orderId: 'X-LINES', itemId: 'item-2', orderStatus: '待发货' },
          buyerInfoVO: { buyerId: 'buyer-2', nick: '买家' },
          itemVO: {
            itemInfoLines: [{ key: '规格', value: '120 点' }],
          },
          priceVO: { totalPrice: '1.00', buyNum: '1' },
        }],
      },
    },
  });
  assert.equal(page.items[0]?.skuSpec, '规格:120 点');
  assert.deepEqual(parseSkuSpec(page.items[0]?.skuSpec), { specName: '规格', specValue: '120 点' });
});

test('prefers 规格 or 款式 among multiple itemInfoLines and ignores invalid entries', () => {
  const preferredStyle = mapXianyuOrder({
    orderNo: 'X-STYLE',
    itemInfo: {
      itemVO: {
        itemInfoLines: [
          null,
          { key: '   ', value: '空键' },
          { key: '成色', value: '全新' },
          { key: '款式：', value: '年卡' },
        ],
      },
    },
  });
  assert.equal(preferredStyle?.skuSpec, '款式:年卡');

  const fallbackFirst = mapXianyuOrder({
    orderNo: 'X-FALLBACK',
    item: {
      itemInfoLines: [
        { key: '数量', value: '2 件' },
        { key: '备注', value: '速发' },
      ],
    },
  });
  assert.equal(fallbackFirst?.skuSpec, '数量:2 件');
});

test('reads commonData.itemVO.itemInfoLines even when commonData.itemInfo also exists', () => {
  const mapped = mapXianyuOrder({
    commonData: {
      orderId: 'X-COMMON-VO',
      itemId: 'item-3',
      itemInfo: { title: '多规格商品' },
      itemVO: {
        itemInfoLines: [{ key: '规格', value: '750 点' }],
      },
      orderStatus: '待发货',
    },
    buyerInfoVO: { buyerId: 'buyer-3' },
  });
  assert.equal(mapped?.skuSpec, '规格:750 点');
});

test('preserves existing skuSpec on empty sync update in memory and postgres upsert SQL', async () => {
  const store = new MemoryStore();
  const admin = await store.createAdmin({ email: 'sku-spec@example.com', passwordHash: 'hash', displayName: 'SKU Admin' });
  const account = await store.createAccount({ adminId: admin.id, sellerRef: 'seller-sku', displayName: 'SKU 账号', status: 'connected' });
  const syncedAt = '2026-12-21T00:00:00.000Z';

  await store.upsertExternalOrder({
    adminId: admin.id,
    accountId: account.id,
    syncedAt,
    item: {
      orderNo: 'X-PRESERVE',
      buyerId: 'buyer-1',
      buyerName: '买家',
      itemId: 'item-1',
      itemTitle: '商品',
      skuSpec: '规格:120 点',
      amountMinor: 100,
      paymentStatus: 'paid',
      orderStatus: 'open',
      deliveryStatus: 'pending',
      afterSalesStatus: 'none',
      deliveryType: 'manual',
      createdAt: syncedAt,
      updatedAt: syncedAt,
      sourcePayloadDigest: 'digest-1',
    },
  });

  const afterEmptySync = await store.upsertExternalOrder({
    adminId: admin.id,
    accountId: account.id,
    syncedAt: '2026-12-21T00:05:00.000Z',
    item: {
      orderNo: 'X-PRESERVE',
      buyerId: 'buyer-1',
      buyerName: '买家',
      itemId: 'item-1',
      itemTitle: '商品',
      skuSpec: undefined,
      amountMinor: 100,
      paymentStatus: 'paid',
      orderStatus: 'open',
      deliveryStatus: 'pending',
      afterSalesStatus: 'none',
      deliveryType: 'manual',
      createdAt: syncedAt,
      updatedAt: '2026-12-21T00:05:00.000Z',
      sourcePayloadDigest: 'digest-2',
    },
  });
  assert.equal(afterEmptySync.order.skuSpec, '规格:120 点');

  const postgresStoreSource = readFileSync(fileURLToPath(new URL('../src/store-postgres.ts', import.meta.url)), 'utf8');
  assert.match(postgresStoreSource, /sku_spec=coalesce\(excluded\.sku_spec,orders\.orders\.sku_spec\)/);
});
