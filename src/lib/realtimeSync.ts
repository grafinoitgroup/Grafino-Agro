import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  onSnapshot,
  setDoc,
  type Unsubscribe,
} from 'firebase/firestore';
import {
  ensureClientAuthSignedIn,
  getActiveClientProjectId,
  getClientAuthUid,
  getClientDb,
  isClientFirebaseActive,
  reportClientPermissionError,
  type CarryoverCheckpoint,
  type CloudRetentionBundle,
} from './firebase.ts';
import {
  enqueueOutboxItem,
  idbBulkPut,
  idbList,
  listOutboxItems,
  markOutboxItemFailed,
  normalizeShopId,
  registerOfflineDbWriteListener,
  removeOutboxItem,
  type OfflineCollectionName,
  type OfflineWriteEvent,
} from './offlineDb.ts';
import type { Account, Batch, LicenseSession, Product, ShopSettings, Transaction } from '../types/domain.ts';

export const REALTIME_COLLECTIONS = [
  'accounts',
  'products',
  'batches',
  'transactions',
  'expenses',
  'shop_settings',
] as const;

export const BIDIRECTIONAL_COLLECTIONS = [
  'stores',
  'categories',
  'products',
  'batches',
  'accounts',
  'vouchers',
  'expenses',
  'cash_shifts',
  'settings',
] as const;

export type RealtimeCollectionName = (typeof REALTIME_COLLECTIONS)[number];
export type BidirectionalCollectionName = (typeof BIDIRECTIONAL_COLLECTIONS)[number];

export interface LastSyncErrorInfo {
  op: 'push' | 'pull' | 'listener' | 'auth';
  collection: string;
  code: string;
  shopId: string;
  uid: string | null;
  message: string;
  ts: string;
}

let lastSyncError: LastSyncErrorInfo | null = null;

export function getLastSyncError(): LastSyncErrorInfo | null {
  return lastSyncError;
}

export function clearLastSyncError(): void {
  if (!lastSyncError) return;
  lastSyncError = null;
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('grafino:sync-error', { detail: null }));
  }
}

function recordSyncError(
  op: LastSyncErrorInfo['op'],
  collectionName: string,
  shopId: string,
  err: unknown
): LastSyncErrorInfo {
  const code =
    typeof (err as { code?: unknown })?.code === 'string'
      ? (err as { code: string }).code
      : 'SYNC_ERROR';
  const rawMessage = err instanceof Error ? err.message : String(err);
  const info: LastSyncErrorInfo = {
    op,
    collection: collectionName,
    code,
    shopId,
    uid: getClientAuthUid(),
    message: rawMessage,
    ts: new Date().toISOString(),
  };
  lastSyncError = info;
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('grafino:sync-error', { detail: info }));
  }
  return info;
}

/**
 * Always resolves the canonical normalized Firestore shop path segment
 * (`licenseKey.trim().toLowerCase()`, e.g. `agri-6kb4-hzqa`).
 */
export function resolveCanonicalSyncShopId(session: LicenseSession | null | undefined): string {
  if (!session) return '';
  const norm = normalizeShopId(session.shopId, session.licenseKey);
  return norm === 'local_default' ? '' : norm;
}

/** Maps local offlineDb collection names to legacy realtime mirror collection names. */
function mapToRealtimeEventCollection(col: string): RealtimeCollectionName | null {
  if (col === 'accounts' || col === 'products' || col === 'batches' || col === 'expenses') {
    return col;
  }
  if (col === 'vouchers' || col === 'transactions') return 'transactions';
  if (col === 'settings' || col === 'shop_settings') return 'shop_settings';
  return null;
}

/** Maps cloud collection names into offlineDb collection names. */
function mapToOfflineCollection(col: string): OfflineCollectionName | null {
  switch (col) {
    case 'stores':
    case 'categories':
    case 'products':
    case 'batches':
    case 'accounts':
    case 'vouchers':
    case 'voucher_lines':
    case 'expenses':
    case 'cash_shifts':
    case 'settings':
    case 'users':
    case 'audit_logs':
      return col;
    case 'transactions':
      return 'vouchers';
    case 'shop_settings':
      return 'settings';
    default:
      return null;
  }
}

export interface RealtimeMergedEvent {
  collection: RealtimeCollectionName;
  mergedCount: number;
  updatedAt: string;
  shopId?: string;
  records?: Array<{ id: string; data: Record<string, unknown> }>;
}

export interface RealtimeSyncStatus {
  live: boolean;
  modeLabel: 'LIVE (Client Firebase)' | 'LOCAL-ONLY';
  projectId: string | null;
  collections: readonly RealtimeCollectionName[];
  retentionNote: string;
}

const LICENSE_SESSION_KEY = 'agriledger_license_session_v2';

function readActiveLicenseSession(): LicenseSession | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    const raw = window.localStorage.getItem(LICENSE_SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as LicenseSession;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function isCloudSyncSessionActive(session: LicenseSession | null | undefined): boolean {
  return Boolean(
    session &&
      session.mode === 'licensed' &&
      session.cloudSyncEnabled &&
      resolveCanonicalSyncShopId(session) &&
      isClientFirebaseActive()
  );
}

export function getRealtimeSyncStatus(session: LicenseSession | null): RealtimeSyncStatus {
  const activeProjectId = getActiveClientProjectId() || session?.clientConfig?.projectId || null;
  const live = isCloudSyncSessionActive(session);
  return {
    live,
    modeLabel: live ? 'LIVE (Client Firebase)' : 'LOCAL-ONLY',
    projectId: live ? activeProjectId : null,
    collections: REALTIME_COLLECTIONS,
    retentionNote: live
      ? 'Shared Client Firebase realtime sync active (idempotency_key deduplication; 6-month cloud retention never deletes local DB).'
      : 'Local-only on this device. Connect the same active Client Firebase project on both devices for realtime sync.',
  };
}

const SYNC_DB_NAME = 'grafino_realtime_mirror_v1';
const SYNC_DB_VERSION = 1;

function openMirrorDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(SYNC_DB_NAME, SYNC_DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const name of REALTIME_COLLECTIONS) {
        if (!db.objectStoreNames.contains(name)) {
          db.createObjectStore(name, { keyPath: '_mergeKey' });
        }
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Failed to open realtime mirror DB'));
  });
}

function resolveMergeKey(docId: string, data: Record<string, unknown>): string {
  const idem =
    (typeof data.idempotency_key === 'string' && data.idempotency_key.trim()) ||
    (typeof data.idempotencyKey === 'string' && data.idempotencyKey.trim()) ||
    '';
  return idem || docId;
}

function getRecordStamp(data: Record<string, unknown>): number {
  const raw =
    (typeof data.updatedAt === 'string' && data.updatedAt) ||
    (typeof data.syncedAt === 'string' && data.syncedAt) ||
    (typeof data.createdAt === 'string' && data.createdAt) ||
    '';
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Non-destructive upsert merge into local IndexedDB mirror keyed by idempotency_key.
 * Also mirrors into the multi-tenant `offlineDb` store so local API routing sees
 * cloud records immediately after refresh or live sync.
 * Intentionally NEVER deletes local records even when cloud retention prunes older docs.
 */
async function mergeDocsLocally(
  storeName: RealtimeCollectionName | OfflineCollectionName,
  incoming: Array<{ id: string; data: Record<string, unknown> }>,
  shopId?: string
): Promise<number> {
  if (incoming.length === 0) return 0;
  const cleanShopId = shopId?.trim() ? normalizeShopId(shopId) : undefined;
  let merged = 0;

  // 1. Write into primary multi-tenant offlineDb (skipCloudPush to avoid echo loop)
  const offlineTarget = mapToOfflineCollection(storeName);
  if (offlineTarget) {
    try {
      merged = await idbBulkPut(
        offlineTarget,
        incoming.map((item) => ({
          id: String(item.data.id || item.id),
          data: {
            ...item.data,
            id: String(item.data.id || item.id),
          },
          idempotencyKey: resolveMergeKey(item.id, item.data),
          updatedAt:
            typeof item.data.updatedAt === 'string' && item.data.updatedAt
              ? item.data.updatedAt
              : undefined,
        })),
        { shopId: cleanShopId, skipCloudPush: true, onlyIfNewer: true }
      );
    } catch {
      // Non-fatal
    }
  }

  // 2. Also update legacy realtime mirror DB for existing readers
  const mirrorTarget = mapToRealtimeEventCollection(storeName);
  if (mirrorTarget) {
    try {
      const db = await openMirrorDb();
      let mirrorMerged = 0;
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(mirrorTarget, 'readwrite');
        const store = tx.objectStore(mirrorTarget);

        for (const item of incoming) {
          const mergeKey = resolveMergeKey(item.id, item.data);
          const scopedKey = cleanShopId ? `${cleanShopId}::${mergeKey}` : mergeKey;
          const getReq = store.get(scopedKey);
          getReq.onsuccess = () => {
            const existing = getReq.result as (Record<string, unknown> & { _mergeKey: string }) | undefined;
            if (!existing) {
              store.put({
                ...item.data,
                id: item.data.id || item.id,
                _mergeKey: scopedKey,
                ...(cleanShopId ? { _shopId: cleanShopId } : {}),
              });
              mirrorMerged++;
            } else {
              const incomingStamp = getRecordStamp(item.data);
              const existingStamp = getRecordStamp(existing);
              if (incomingStamp >= existingStamp) {
                store.put({
                  ...existing,
                  ...item.data,
                  id: item.data.id || existing.id || item.id,
                  _mergeKey: scopedKey,
                  ...(cleanShopId ? { _shopId: cleanShopId } : {}),
                });
                mirrorMerged++;
              }
            }
          };
        }

        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      db.close();
      if (mirrorMerged > merged) merged = mirrorMerged;
    } catch {
      // Non-fatal
    }
  }

  return merged;
}

export async function readRealtimeCollection<T = Record<string, unknown>>(
  storeName: RealtimeCollectionName,
  shopId?: string
): Promise<T[]> {
  const cleanShopId = shopId?.trim() ? normalizeShopId(shopId) : undefined;
  const map = new Map<string, Record<string, unknown>>();

  // Read from legacy mirror DB first
  try {
    const db = await openMirrorDb();
    const rows = await new Promise<Array<Record<string, unknown>>>((resolve, reject) => {
      const tx = db.transaction(storeName, 'readonly');
      const req = tx.objectStore(storeName).getAll();
      req.onsuccess = () => resolve((req.result as Array<Record<string, unknown>>) || []);
      req.onerror = () => reject(req.error);
    });
    db.close();
    const filtered = cleanShopId
      ? rows.filter((r) => !r._shopId || r._shopId === cleanShopId)
      : rows;
    for (const r of filtered) {
      const k = resolveMergeKey(String(r.id || r._mergeKey || ''), r);
      if (k) map.set(k, r);
    }
  } catch {
    // Non-fatal
  }

  // Merge fresher records from offlineDb
  const offlineTarget = mapToOfflineCollection(storeName);
  if (offlineTarget) {
    try {
      const offlineRows = await idbList<Record<string, unknown>>(offlineTarget, cleanShopId);
      for (const r of offlineRows) {
        const k = resolveMergeKey(String(r.id || ''), r);
        if (!k) continue;
        const prev = map.get(k);
        if (!prev || getRecordStamp(r) >= getRecordStamp(prev)) {
          map.set(k, r);
        }
      }
    } catch {
      // Non-fatal
    }
  }

  return Array.from(map.values()) as T[];
}

export async function readAllRealtimeCollections(shopId?: string): Promise<
  Record<RealtimeCollectionName, Array<Record<string, unknown>>>
> {
  const [accounts, products, batches, transactions, expenses, shop_settings] = await Promise.all([
    readRealtimeCollection<Record<string, unknown>>('accounts', shopId),
    readRealtimeCollection<Record<string, unknown>>('products', shopId),
    readRealtimeCollection<Record<string, unknown>>('batches', shopId),
    readRealtimeCollection<Record<string, unknown>>('transactions', shopId),
    readRealtimeCollection<Record<string, unknown>>('expenses', shopId),
    readRealtimeCollection<Record<string, unknown>>('shop_settings', shopId),
  ]);
  return { accounts, products, batches, transactions, expenses, shop_settings };
}

export async function mirrorLocalSnapshotToRealtime(
  shopId: string,
  payload: Partial<Record<RealtimeCollectionName, Array<{ id: string; data: Record<string, unknown> }>>>
): Promise<void> {
  const jobs: Array<Promise<number>> = [];
  for (const colName of REALTIME_COLLECTIONS) {
    const rows = payload[colName];
    if (rows && rows.length > 0) {
      jobs.push(mergeDocsLocally(colName, rows, shopId));
    }
  }
  await Promise.all(jobs);
}

export function normalizeSyncedProduct(raw: Record<string, unknown>): Product | null {
  const id = String(raw.id || raw._mergeKey || '').trim();
  const name = String(raw.name || '').trim();
  if (!id || !name) return null;
  const unitsPerCarton = Number(raw.unitsPerCarton ?? raw.units_per_carton ?? 1) || 1;
  const salePrice = Number(raw.salePrice ?? raw.sale_price ?? 0) || 0;
  const minStock = Number(raw.minStock ?? raw.min_stock ?? 0) || 0;
  const purchaseRaw = raw.purchasePrice ?? raw.purchase_price;
  return {
    id,
    name,
    groupName: String(raw.groupName ?? raw.group_name ?? ''),
    category: String(raw.category || 'General'),
    company: String(raw.company || ''),
    pack: String(raw.pack || ''),
    unitsPerCarton,
    salePrice,
    ...(purchaseRaw !== undefined && purchaseRaw !== null ? { purchasePrice: Number(purchaseRaw) || 0 } : {}),
    minStock,
    ...(raw.supplierReturnEnabled !== undefined ? { supplierReturnEnabled: Boolean(raw.supplierReturnEnabled) } : {}),
    ...(raw.storeQtys && typeof raw.storeQtys === 'object' ? { storeQtys: raw.storeQtys as Record<string, number> } : {}),
    ...(raw.shopQty !== undefined ? { shopQty: Number(raw.shopQty) || 0 } : {}),
    ...(raw.godownQty !== undefined ? { godownQty: Number(raw.godownQty) || 0 } : {}),
    ...(raw.totalQty !== undefined ? { totalQty: Number(raw.totalQty) || 0 } : {}),
  };
}

export function normalizeSyncedBatch(raw: Record<string, unknown>): Batch | null {
  const id = String(raw.id || raw._mergeKey || '').trim();
  const productId = String(raw.productId ?? raw.product_id ?? '').trim();
  if (!id || !productId) return null;
  return {
    id,
    productId,
    batchNo: String(raw.batchNo ?? raw.batch_no ?? id),
    store: (String(raw.store || 'Shop') as Batch['store']),
    expiry: String(raw.expiry || ''),
    qty: Number(raw.qty ?? 0) || 0,
    packType: (raw.packType ?? raw.pack_type ?? 'Loose') === 'Carton' ? 'Carton' : 'Loose',
    parentBatchId: (raw.parentBatchId ?? raw.parent_batch_id ?? null) as string | null,
  };
}

export function normalizeSyncedAccount(raw: Record<string, unknown>): Account | null {
  const id = String(raw.id || raw._mergeKey || '').trim();
  const name = String(raw.name || '').trim();
  if (!id || !name) return null;
  let roles: Account['roles'] | undefined;
  if (Array.isArray(raw.roles)) {
    roles = raw.roles as Account['roles'];
  } else if (typeof raw.roles_json === 'string' && raw.roles_json.trim()) {
    try {
      const parsed = JSON.parse(raw.roles_json);
      if (Array.isArray(parsed)) roles = parsed as Account['roles'];
    } catch {
      // ignore malformed roles_json
    }
  }
  return {
    id,
    code: String(raw.code || ''),
    name,
    category: (String(raw.category || 'Customer') as Account['category']),
    ...(roles ? { roles } : {}),
    area: String(raw.area || ''),
    phone: String(raw.phone || ''),
    guarantor: String(raw.guarantor || ''),
    limitAmount: Number(raw.limitAmount ?? raw.limit_amount ?? 0) || 0,
    openDr: Number(raw.openDr ?? raw.open_dr ?? 0) || 0,
    openCr: Number(raw.openCr ?? raw.open_cr ?? 0) || 0,
    lastTally: String(raw.lastTally ?? raw.last_tally ?? ''),
    isSystem: Boolean(raw.isSystem ?? raw.is_system ?? false),
    ...(raw.balance !== undefined ? { balance: Number(raw.balance) || 0 } : {}),
  };
}

export function normalizeSyncedTransaction(raw: Record<string, unknown>): Transaction | null {
  const id = String(raw.id || raw._mergeKey || '').trim();
  if (!id) return null;
  return {
    ...(raw as unknown as Transaction),
    id,
    voucherNo: String(raw.voucherNo ?? raw.voucher_no ?? id),
    date: String(raw.date || ''),
    accountId: String(raw.accountId ?? raw.account_id ?? ''),
    counterId: (raw.counterId ?? raw.counter_id ?? null) as string | null,
    cashReceived: Number(raw.cashReceived ?? raw.cash_received ?? 0) || 0,
    debit: Number(raw.debit ?? 0) || 0,
    credit: Number(raw.credit ?? 0) || 0,
    laborCost: Number(raw.laborCost ?? raw.labor_cost ?? 0) || 0,
    freightCost: Number(raw.freightCost ?? raw.freight_cost ?? 0) || 0,
    refVoucherNo: String(raw.refVoucherNo ?? raw.ref_voucher_no ?? ''),
    remarks: String(raw.remarks || ''),
    policy: String(raw.policy || ''),
  };
}

// ---------------------------------------------------------------------------
// Bidirectional Auto-Push Hook & `sync_outbox` Retry Engine
// ---------------------------------------------------------------------------

let outboxHookInstalled = false;
let flushingOutbox = false;

function sanitizeForFirestore(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    if (k === '_storageKey' || k === '_mergeKey' || v === undefined) continue;
    out[k] = v;
  }
  return out;
}

async function pushWriteEventToCloud(event: OfflineWriteEvent, session: LicenseSession | null): Promise<boolean> {
  const shopId = resolveCanonicalSyncShopId(session);
  if (!isCloudSyncSessionActive(session) || !shopId || !session) return false;
  if (typeof navigator !== 'undefined' && !navigator.onLine) return false;
  const db = getClientDb();
  if (!db) return false;

  const authCheck = await ensureClientAuthSignedIn({ shopId, licenseKey: session.licenseKey });
  if (!authCheck.ok) {
    recordSyncError('auth', event.collection, shopId, authCheck.error || 'Client Firebase Auth required');
    return false;
  }

  const safeDocId = (event.docId || event.idempotencyKey).replace(/\//g, '_');
  const colName = event.collection;
  const docPath = `shops/${shopId}`;

  try {
    if (event.operation === 'delete') {
      await deleteDoc(doc(db, docPath, colName, safeDocId));
      // Mirror delete for legacy collection names only when explicitly requested
      if (colName === 'vouchers') {
        await deleteDoc(doc(db, docPath, 'transactions', safeDocId)).catch(() => {});
      }
      clearLastSyncError();
      return true;
    }

    const body = sanitizeForFirestore({
      ...(event.record || {}),
      id: event.docId,
      shopId,
      idempotencyKey: event.idempotencyKey,
      idempotency_key: event.idempotencyKey,
      updatedAt: event.updatedAt,
      sourceDeviceId: session.deviceId,
    });

    await setDoc(doc(db, docPath, colName, safeDocId), body, { merge: true });

    // Dual-write compatibility so legacy Windows/desktop listeners see vouchers & settings immediately
    if (colName === 'vouchers') {
      await setDoc(doc(db, docPath, 'transactions', safeDocId), body, { merge: true }).catch(() => {});
    } else if (colName === 'settings' && safeDocId === 'primary') {
      await setDoc(doc(db, docPath, 'shop_settings', 'primary'), body, { merge: true }).catch(() => {});
    }

    clearLastSyncError();
    return true;
  } catch (err) {
    reportClientPermissionError(err, shopId);
    recordSyncError('push', colName, shopId, err);
    return false;
  }
}

export function initRealtimeOutboxHook(): void {
  if (outboxHookInstalled) return;
  outboxHookInstalled = true;

  registerOfflineDbWriteListener((event) => {
    const session = readActiveLicenseSession();
    const shopId = resolveCanonicalSyncShopId(session);
    // Skip pushing local-only sessions if cloud sync is disabled
    if (!session || session.mode !== 'licensed' || !session.cloudSyncEnabled || !shopId) {
      return;
    }
    const payload = event.record ? sanitizeForFirestore(event.record) : {};

    // Push asynchronously without blocking local IndexedDB commit
    void pushWriteEventToCloud(event, session).then((ok) => {
      if (!ok) {
        void enqueueOutboxItem({
          shopId,
          collection: event.collection,
          docId: event.docId,
          operation: event.operation,
          payload,
          idempotencyKey: event.idempotencyKey,
          lastError: typeof navigator !== 'undefined' && !navigator.onLine ? 'OFFLINE' : 'DEFERRED',
        });
      }
    });
  });

  if (typeof window !== 'undefined') {
    window.addEventListener('online', () => {
      const session = readActiveLicenseSession();
      if (isCloudSyncSessionActive(session)) {
        void flushSyncOutbox(session);
        void pullAllCollectionsFromCloud(session);
      }
    });
    window.addEventListener('grafino:client-firebase-ready', () => {
      const session = readActiveLicenseSession();
      if (isCloudSyncSessionActive(session)) {
        void flushSyncOutbox(session);
        void pullAllCollectionsFromCloud(session);
      }
    });
  }
}

// Install automatically when module loads so every offlineDb write is queued/pushed
initRealtimeOutboxHook();

/**
 * Drains pending `sync_outbox` items to Client Firebase `shops/{shopId}/{collection}/{id}`.
 */
export async function flushSyncOutbox(sessionOverride?: LicenseSession | null): Promise<{
  pushed: number;
  failed: number;
  remaining: number;
}> {
  const session = sessionOverride ?? readActiveLicenseSession();
  const shopId = resolveCanonicalSyncShopId(session);
  if (flushingOutbox || !isCloudSyncSessionActive(session) || !shopId) {
    const pending = await listOutboxItems(shopId || undefined);
    return { pushed: 0, failed: 0, remaining: pending.length };
  }
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    const pending = await listOutboxItems(shopId);
    return { pushed: 0, failed: 0, remaining: pending.length };
  }

  flushingOutbox = true;
  let pushed = 0;
  let failed = 0;
  try {
    const items = await listOutboxItems(shopId);
    for (const item of items) {
      const ok = await pushWriteEventToCloud(
        {
          shopId,
          collection: item.collection,
          docId: item.docId,
          operation: item.operation,
          record:
            item.operation === 'upsert'
              ? {
                  ...item.payload,
                  id: item.docId,
                  shopId,
                  updatedAt: item.updatedAt,
                  idempotencyKey: item.idempotencyKey,
                  _storageKey: `${shopId}::${item.docId}`,
                }
              : undefined,
          idempotencyKey: item.idempotencyKey,
          updatedAt: item.updatedAt,
        },
        session
      );
      if (ok) {
        await removeOutboxItem(item.id, shopId);
        pushed++;
      } else {
        await markOutboxItemFailed(item.id, lastSyncError?.message || 'Sync deferred', shopId);
        failed++;
      }
    }
    const remaining = (await listOutboxItems(shopId)).length;
    return { pushed, failed, remaining };
  } finally {
    flushingOutbox = false;
  }
}

/**
 * Full pull/hydration from Client Firebase `shops/{shopId}` into `offlineDb`.
 * Pulls stores, categories, products, batches, accounts, vouchers, expenses, settings
 * (plus legacy `transactions`, `shop_settings`, and `snapshots/master`).
 * Strictly non-destructive: merges by `updatedAt`/`idempotencyKey` and never deletes local data.
 */
export async function pullAllCollectionsFromCloud(
  sessionOverride?: LicenseSession | null
): Promise<{ ok: boolean; mergedTotal: number; collections: Record<string, number> }> {
  const session = sessionOverride ?? readActiveLicenseSession();
  const shopId = resolveCanonicalSyncShopId(session);
  const counts: Record<string, number> = {};
  if (!isCloudSyncSessionActive(session) || !shopId || !session) {
    return { ok: false, mergedTotal: 0, collections: counts };
  }
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    return { ok: false, mergedTotal: 0, collections: counts };
  }

  const db = getClientDb();
  if (!db) return { ok: false, mergedTotal: 0, collections: counts };

  const authCheck = await ensureClientAuthSignedIn({ shopId, licenseKey: session.licenseKey });
  if (!authCheck.ok) {
    recordSyncError('auth', 'members', shopId, authCheck.error || 'Client Firebase Auth required');
    return { ok: false, mergedTotal: 0, collections: counts };
  }

  const shopPath = `shops/${shopId}`;
  let mergedTotal = 0;

  const emitMerged = (
    colName: RealtimeCollectionName,
    records: Array<{ id: string; data: Record<string, unknown> }>,
    mergedCount: number
  ) => {
    if (typeof window !== 'undefined' && records.length > 0) {
      const evt: RealtimeMergedEvent = {
        collection: colName,
        mergedCount,
        updatedAt: new Date().toISOString(),
        shopId,
        records,
      };
      window.dispatchEvent(new CustomEvent('grafino:realtime-sync', { detail: evt }));
      window.dispatchEvent(new CustomEvent('grafino:data-synced', { detail: evt }));
    }
  };

  // Fallback hydration from snapshots/master for legacy desktop backups
  try {
    const snap = await getDoc(doc(db, shopPath, 'snapshots', 'master'));
    if (snap.exists()) {
      const data = snap.data() as Record<string, unknown>;
      const pairs: Array<[OfflineCollectionName, unknown]> = [
        ['accounts', data.accounts],
        ['products', data.products],
        ['stores', data.stores],
        ['categories', data.categories],
        ['batches', data.batches],
      ];
      for (const [col, arr] of pairs) {
        if (!Array.isArray(arr) || arr.length === 0) continue;
        const items = (arr as Array<Record<string, unknown>>)
          .map((row) => ({ id: String(row.id || row.name || ''), data: row }))
          .filter((x) => x.id.length > 0);
        if (items.length > 0) {
          const m = await mergeDocsLocally(col, items, shopId);
          counts[col] = (counts[col] || 0) + m;
          mergedTotal += m;
          const rtCol = mapToRealtimeEventCollection(col);
          if (rtCol) emitMerged(rtCol, items, m);
        }
      }
    }
  } catch (err) {
    reportClientPermissionError(err, shopId);
    recordSyncError('pull', 'snapshots', shopId, err);
  }

  // Pull all 9 canonical collections + legacy aliases (`transactions`, `shop_settings`)
  const colsToPull: string[] = Array.from(
    new Set<string>([...BIDIRECTIONAL_COLLECTIONS, 'transactions', 'shop_settings'])
  );
  await Promise.all(
    colsToPull.map(async (colName) => {
      try {
        const snap = await getDocs(collection(db, shopPath, colName));
        if (snap.empty) return;
        const items = snap.docs.map((d) => ({
          id: d.id,
          data: d.data() as Record<string, unknown>,
        }));
        const offlineTarget = mapToOfflineCollection(colName);
        if (!offlineTarget) return;
        const m = await mergeDocsLocally(offlineTarget, items, shopId);
        counts[offlineTarget] = (counts[offlineTarget] || 0) + m;
        mergedTotal += m;
        const rtCol = mapToRealtimeEventCollection(colName);
        if (rtCol && m > 0) {
          emitMerged(rtCol, items, m);
        }
      } catch (err) {
        reportClientPermissionError(err, shopId);
        recordSyncError('pull', colName, shopId, err);
      }
    })
  );

  if (mergedTotal > 0 && typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent('grafino:data-synced', {
        detail: { shopId, mergedTotal, collections: counts, updatedAt: new Date().toISOString() },
      })
    );
  }

  saveLocalCloudSyncPrefs({
    firebaseEnabled: true,
    lastFirebaseSyncAt: new Date().toISOString(),
  });

  return { ok: true, mergedTotal, collections: counts };
}

/**
 * Starts realtime Firestore onSnapshot listeners across devices sharing the
 * same Client BYOF Firebase project (`shops/{shopId}/{collection}`).
 *
 * SAFETY GUARANTEES:
 *  - Strictly ignores `removed` snapshot events so rolling 6-month cloud pruning
 *    NEVER deletes local SQLite or IndexedDB history on either device.
 *  - Non-blocking: offline or permission failures never halt POS/Khata.
 */
export function startRealtimeClientSync(
  session: LicenseSession | null,
  onMerged?: (evt: RealtimeMergedEvent) => void
): () => void {
  const shopId = resolveCanonicalSyncShopId(session);
  if (!isCloudSyncSessionActive(session) || !shopId || !session) {
    return () => {};
  }

  const db = getClientDb();
  if (!db) return () => {};

  const shopPath = `shops/${shopId}`;
  const unsubs: Unsubscribe[] = [];
  let cancelled = false;

  const emitMerged = (
    colName: RealtimeCollectionName,
    records: Array<{ id: string; data: Record<string, unknown> }>,
    mergedCount: number
  ) => {
    const evt: RealtimeMergedEvent = {
      collection: colName,
      mergedCount,
      updatedAt: new Date().toISOString(),
      shopId,
      records,
    };
    onMerged?.(evt);
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('grafino:realtime-sync', { detail: evt }));
      window.dispatchEvent(new CustomEvent('grafino:data-synced', { detail: evt }));
    }
  };

  void ensureClientAuthSignedIn({ shopId, licenseKey: session.licenseKey }).then((authCheck) => {
    if (cancelled || !authCheck.ok) {
      if (!cancelled && !authCheck.ok) {
        recordSyncError('auth', 'members', shopId, authCheck.error || 'Client Firebase Auth required');
      }
      return;
    }

    // Drain any offline writes queued before reconnection & pull latest cloud records
    void flushSyncOutbox(session);
    void pullAllCollectionsFromCloud(session);

    const watchCols = Array.from(
      new Set<string>([...BIDIRECTIONAL_COLLECTIONS, ...REALTIME_COLLECTIONS])
    );

    for (const colName of watchCols) {
      try {
        const colRef = collection(db, shopPath, colName);
        const unsub = onSnapshot(
          colRef,
          { includeMetadataChanges: false },
          (snapshot) => {
            if (cancelled) return;
            const addedOrModified: Array<{ id: string; data: Record<string, unknown> }> = [];
            for (const change of snapshot.docChanges()) {
              // NEVER propagate cloud deletions/prunes locally
              if (change.type === 'added' || change.type === 'modified') {
                addedOrModified.push({
                  id: change.doc.id,
                  data: change.doc.data() as Record<string, unknown>,
                });
              }
            }
            if (addedOrModified.length === 0) return;

            const offlineTarget = mapToOfflineCollection(colName) || (colName as RealtimeCollectionName);
            void mergeDocsLocally(offlineTarget, addedOrModified, shopId).then((mergedCount) => {
              if (!cancelled) {
                const rtCol = mapToRealtimeEventCollection(colName);
                if (rtCol) {
                  emitMerged(rtCol, addedOrModified, mergedCount);
                } else if (typeof window !== 'undefined') {
                  window.dispatchEvent(
                    new CustomEvent('grafino:data-synced', {
                      detail: { shopId, collection: offlineTarget, mergedCount, updatedAt: new Date().toISOString() },
                    })
                  );
                }
              }
            });
          },
          (err) => {
            // Surface permission UID/path & exact sync error in Settings without interrupting offline POS
            reportClientPermissionError(err, shopId);
            recordSyncError('listener', colName, shopId, err);
          }
        );
        unsubs.push(unsub);
      } catch {
        // Non-fatal: skip listener if collection cannot be attached
      }
    }
  });

  return () => {
    cancelled = true;
    for (const unsub of unsubs) {
      try {
        unsub();
      } catch {
        // ignore unsubscribe errors
      }
    }
  };
}

/**
 * Non-blocking push of a single operational record to the active Client BYOF Firebase
 * with idempotency_key metadata so the second device merges cleanly via onSnapshot.
 */
export async function pushRealtimeDoc(
  session: LicenseSession | null,
  colName: RealtimeCollectionName | BidirectionalCollectionName,
  docId: string,
  payload: Record<string, unknown>,
  idempotencyKey?: string
): Promise<boolean> {
  const shopId = resolveCanonicalSyncShopId(session);
  if (!isCloudSyncSessionActive(session) || !shopId || !session) {
    return false;
  }
  const db = getClientDb();
  if (!db) return false;
  if (typeof navigator !== 'undefined' && !navigator.onLine) return false;

  const authCheck = await ensureClientAuthSignedIn({ shopId, licenseKey: session.licenseKey });
  if (!authCheck.ok) {
    recordSyncError('auth', colName, shopId, authCheck.error || 'Client Firebase Auth required');
    return false;
  }

  const key = (idempotencyKey || (payload.idempotencyKey as string) || (payload.idempotency_key as string) || docId)
    .trim()
    .replace(/\//g, '_');
  const nowIso = new Date().toISOString();
  try {
    await setDoc(
      doc(db, `shops/${shopId}`, colName, key),
      sanitizeForFirestore({
        ...payload,
        id: payload.id || docId,
        shopId,
        idempotency_key: key,
        idempotencyKey: key,
        updatedAt: nowIso,
        sourceDeviceId: session.deviceId,
      }),
      { merge: true }
    );
    clearLastSyncError();
    return true;
  } catch (err) {
    reportClientPermissionError(err, shopId);
    recordSyncError('push', colName, shopId, err);
    return false;
  }
}

// ---------------------------------------------------------------------------
// Static / Capacitor Local Fallbacks (no Node/SQLite backend required)
// ---------------------------------------------------------------------------

const LOCAL_SHOP_PROFILE_KEY = 'grafino_local_shop_settings_v1';
const LOCAL_CLOUD_PREFS_KEY = 'grafino_local_cloud_sync_prefs_v1';

export interface LocalCloudSyncPrefs {
  firebaseEnabled?: boolean;
  cutoffDate?: string;
  lastFirebaseSyncAt?: string;
  lastPrunedAt?: string;
}

export function computeRollingCutoffDate(months = 6): string {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setMonth(d.getMonth() - months);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

export function readLocalShopProfile(): Omit<ShopSettings, 'seq'> | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(LOCAL_SHOP_PROFILE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Omit<ShopSettings, 'seq'>;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function saveLocalShopProfile(shop: Omit<ShopSettings, 'seq'>): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(LOCAL_SHOP_PROFILE_KEY, JSON.stringify(shop));
    }
  } catch {
    // Ignore storage quota errors
  }
  const session = readActiveLicenseSession();
  void mergeDocsLocally(
    'shop_settings',
    [
      {
        id: 'primary',
        data: {
          ...shop,
          id: 'primary',
          idempotency_key: 'primary',
          updatedAt: new Date().toISOString(),
        },
      },
    ],
    resolveCanonicalSyncShopId(session) || undefined
  );
}

export function readLocalCloudSyncPrefs(): LocalCloudSyncPrefs {
  try {
    if (typeof localStorage === 'undefined') return {};
    const raw = localStorage.getItem(LOCAL_CLOUD_PREFS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as LocalCloudSyncPrefs;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function saveLocalCloudSyncPrefs(patch: Partial<LocalCloudSyncPrefs>): LocalCloudSyncPrefs {
  const next: LocalCloudSyncPrefs = {
    ...readLocalCloudSyncPrefs(),
    ...patch,
  };
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(LOCAL_CLOUD_PREFS_KEY, JSON.stringify(next));
    }
  } catch {
    // Ignore storage quota errors
  }
  return next;
}

/**
 * Builds a rolling 6-month CloudRetentionBundle purely on the client side
 * from the local IndexedDB store when no live Node/SQLite API is present.
 * Strictly non-destructive: never deletes local records.
 */
export async function buildClientRetentionBundleFromMirror(
  session: LicenseSession | null,
  cutoffDateOverride?: string
): Promise<CloudRetentionBundle> {
  const shopId = resolveCanonicalSyncShopId(session) || 'local_default';
  const nowIso = new Date().toISOString();
  const cutoffDate =
    cutoffDateOverride && /^\d{4}-\d{2}-\d{2}$/.test(cutoffDateOverride.trim())
      ? cutoffDateOverride.trim()
      : computeRollingCutoffDate(6);

  const [accounts, products, batches, transactions, expenses, shopSettingsRows, stores, categories, vouchers, cashShifts] =
    await Promise.all([
      readRealtimeCollection<Record<string, unknown>>('accounts', shopId),
      readRealtimeCollection<Record<string, unknown>>('products', shopId),
      readRealtimeCollection<Record<string, unknown>>('batches', shopId),
      readRealtimeCollection<Record<string, unknown>>('transactions', shopId),
      readRealtimeCollection<Record<string, unknown>>('expenses', shopId),
      readRealtimeCollection<Record<string, unknown>>('shop_settings', shopId),
      idbList<Record<string, unknown>>('stores', shopId),
      idbList<Record<string, unknown>>('categories', shopId),
      idbList<Record<string, unknown>>('vouchers', shopId),
      idbList<Record<string, unknown>>('cash_shifts', shopId),
    ]);

  const recentTransactions: CloudRetentionBundle['recentTransactions'] = [];
  const seenTxKeys = new Set<string>();
  let olderTxCount = 0;
  for (const rawTx of transactions) {
    const id = String(rawTx.id || rawTx._mergeKey || `tx_${Date.now()}`);
    const date = typeof rawTx.date === 'string' && rawTx.date ? rawTx.date : nowIso.slice(0, 10);
    const idempotencyKey =
      (typeof rawTx.idempotency_key === 'string' && rawTx.idempotency_key.trim()) ||
      (typeof rawTx.idempotencyKey === 'string' && rawTx.idempotencyKey.trim()) ||
      id;
    if (seenTxKeys.has(idempotencyKey)) continue;
    seenTxKeys.add(idempotencyKey);
    if (date >= cutoffDate) {
      recentTransactions.push({
        ...rawTx,
        id,
        date,
        idempotencyKey,
        idempotency_key: idempotencyKey,
      });
    } else {
      olderTxCount++;
    }
  }

  const recentExpenses: CloudRetentionBundle['recentExpenses'] = [];
  const seenExpKeys = new Set<string>();
  for (const rawExp of expenses) {
    const id = String(rawExp.id || rawExp._mergeKey || `exp_${Date.now()}`);
    const date = typeof rawExp.date === 'string' && rawExp.date ? rawExp.date : nowIso.slice(0, 10);
    const idempotencyKey =
      (typeof rawExp.idempotency_key === 'string' && rawExp.idempotency_key.trim()) ||
      (typeof rawExp.idempotencyKey === 'string' && rawExp.idempotencyKey.trim()) ||
      id;
    if (seenExpKeys.has(idempotencyKey)) continue;
    seenExpKeys.add(idempotencyKey);
    if (date >= cutoffDate) {
      recentExpenses.push({
        ...rawExp,
        id,
        date,
        idempotencyKey,
        idempotency_key: idempotencyKey,
      });
    }
  }

  const carryoverCheckpoints: CarryoverCheckpoint[] = accounts
    .map((acc) => {
      const bal = typeof acc.balance === 'number' ? acc.balance : 0;
      const side: 'Dr' | 'Cr' | 'Settled' = bal > 0 ? 'Dr' : bal < 0 ? 'Cr' : 'Settled';
      return {
        accountId: String(acc.id || acc._mergeKey || ''),
        name: String(acc.name || ''),
        category: String(acc.category || 'general'),
        cutoffDate,
        balance: Math.abs(bal),
        side,
        updatedAt: nowIso,
      };
    })
    .filter((cp) => cp.accountId.length > 0);

  const payloadPreview = {
    carryoverCheckpoints,
    recentTransactions,
    recentExpenses,
    accounts,
    products,
  };
  let estimatedBytes = 0;
  try {
    estimatedBytes = JSON.stringify(payloadPreview).length;
  } catch {
    estimatedBytes = 0;
  }

  const shopSettings =
    (shopSettingsRows.length > 0 ? shopSettingsRows[0] : null) ||
    (readLocalShopProfile() as Record<string, unknown> | null) ||
    undefined;

  return {
    shopId,
    generatedAt: nowIso,
    cutoffDate,
    pruneBeforeDate: cutoffDate,
    estimatedBytes,
    carryoverCheckpoints,
    recentTransactions,
    recentExpenses,
    masterSnapshot: {
      accounts,
      products,
      stores,
      policies: [],
      updatedAt: nowIso,
    },
    batches,
    categories,
    vouchers,
    cashShifts,
    shopSettings,
    localStats: {
      totalLocalTransactions: transactions.length,
      olderThanCutoffLocalTransactions: olderTxCount,
      totalLocalExpenses: expenses.length,
    },
  };
}
