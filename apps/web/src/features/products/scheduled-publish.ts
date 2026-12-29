import type { ProductPublishRequest } from './api';
import type { ProductPublishFormValues } from './product-publish';
import { toProductsMutationError } from './controller';

const DB_NAME = 'xianyu-scheduler';
const STORE = 'publishTasks';
export const SCHEDULED_PUBLISH_EVENT = 'xianyu:scheduled-publish-changed';
export const SCHEDULED_NOTIFY_EVENT = 'xianyu:scheduled-notify';

export interface ScheduledPublishTask {
  id: string;
  scheduledAt: string;
  createdAt: string;
  status: 'pending' | 'failed';
  lastError?: string;
  values: ProductPublishFormValues;
  accountIds: string[];
}

export function notifyScheduled(message: string, tone: 'success' | 'error' = 'success'): void {
  try { window.dispatchEvent(new CustomEvent(SCHEDULED_NOTIFY_EVENT, { detail: { message, tone } })); } catch { /* ignore */ }
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') { reject(new Error('当前环境不支持定时发布')); return; }
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => { const db = request.result; if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'id' }); };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('无法打开本地定时任务存储'));
  });
}

function txDone(tx: IDBTransaction): Promise<void> { return new Promise((resolve, reject) => { tx.oncomplete = () => resolve(); tx.onerror = () => reject(tx.error ?? new Error('本地存储失败')); tx.onabort = () => reject(tx.error ?? new Error('本地存储失败')); }); }

export async function listScheduledPublishes(): Promise<ScheduledPublishTask[]> {
  try {
    const db = await openDb();
    try {
      const tx = db.transaction(STORE, 'readonly');
      const request = tx.objectStore(STORE).getAll();
      const items = await new Promise<ScheduledPublishTask[]>((resolve, reject) => { request.onsuccess = () => resolve((request.result as ScheduledPublishTask[]) ?? []); request.onerror = () => reject(request.error); });
      return items.sort((a, b) => a.scheduledAt.localeCompare(b.scheduledAt));
    } finally { db.close(); }
  } catch { return []; }
}

export async function addScheduledPublish(input: { scheduledAt: string; values: ProductPublishFormValues; accountIds: string[] }): Promise<ScheduledPublishTask> {
  const task: ScheduledPublishTask = {
    id: `sp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    scheduledAt: input.scheduledAt,
    createdAt: new Date().toISOString(),
    status: 'pending',
    values: { ...input.values, attachments: input.values.attachments.filter((attachment) => Boolean(attachment.file)).map((attachment) => ({ ...attachment, file: attachment.file })) },
    accountIds: input.accountIds,
  };
  const db = await openDb();
  try { const tx = db.transaction(STORE, 'readwrite'); tx.objectStore(STORE).put(task); await txDone(tx); } finally { db.close(); }
  try { window.dispatchEvent(new CustomEvent(SCHEDULED_PUBLISH_EVENT)); } catch { /* ignore */ }
  return task;
}

export async function removeScheduledPublish(id: string): Promise<void> {
  const db = await openDb();
  try { const tx = db.transaction(STORE, 'readwrite'); tx.objectStore(STORE).delete(id); await txDone(tx); } finally { db.close(); }
  try { window.dispatchEvent(new CustomEvent(SCHEDULED_PUBLISH_EVENT)); } catch { /* ignore */ }
}

export function buildPublishRequest(accountId: string, primaryAccountId: string, values: ProductPublishFormValues): ProductPublishRequest {
  const yuanToMinor = (value: string): number | undefined => { const n = Number(String(value ?? '').trim()); return Number.isFinite(n) ? Math.round(n * 100) : undefined; };
  return {
    accountId,
    title: values.title.trim(),
    description: values.description.trim(),
    categoryCode: values.categoryCode.trim() || undefined,
    priceMinor: yuanToMinor(values.priceYuan) ?? 0,
    originalPriceMinor: yuanToMinor(values.originalPriceYuan),
    postageMode: values.postageMode,
    postageMinor: yuanToMinor(values.postageYuan),
    location: values.locationAddress ?? (values.location.trim() || undefined),
    specOverrides: accountId === primaryAccountId ? values.specOverrides : undefined,
    attachments: values.attachments,
  };
}

/** Execute every pending task whose scheduled time has passed. Returns number of tasks processed. */
export async function runDueScheduledPublishes(api: { publishProduct: (input: ProductPublishRequest, options?: { idempotencyKey?: string }) => Promise<unknown> }): Promise<number> {
  const tasks = await listScheduledPublishes();
  const now = Date.now();
  let processed = 0;
  for (const task of tasks) {
    if (task.status !== 'pending') continue;
    if (Number.isNaN(Date.parse(task.scheduledAt)) || Date.parse(task.scheduledAt) > now) continue;
    processed += 1;
    // Claim the task first so a reload during publishing does not send it twice.
    const db = await openDb();
    try { const tx = db.transaction(STORE, 'readwrite'); tx.objectStore(STORE).put({ ...task, status: 'failed', lastError: '正在发布…' }); await txDone(tx); } finally { db.close(); }
    const primaryAccountId = task.values.accountId.trim();
    const failures: string[] = [];
    let okCount = 0;
    for (const accountId of task.accountIds) {
      try {
        await api.publishProduct(buildPublishRequest(accountId, primaryAccountId, task.values), { idempotencyKey: `scheduled-publish-${task.id}-${accountId}` });
        okCount += 1;
      } catch (error) {
        const raw = error instanceof Error && error.message ? error.message : toProductsMutationError(error).message;
        failures.push(`${accountId.slice(0, 8)}：${raw}`);
      }
    }
    await removeScheduledPublish(task.id);
    if (failures.length === 0) notifyScheduled(`定时发布完成：${task.values.title.trim().slice(0, 20)} 已发布到 ${okCount} 个账号`, 'success');
    else notifyScheduled(`定时发布：${okCount} 个成功，${failures.length} 个失败（${failures.slice(0, 2).join('；')}）`, 'error');
  }
  return processed;
}
