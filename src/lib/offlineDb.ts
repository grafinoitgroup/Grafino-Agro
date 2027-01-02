import type { PublicCatalogResponse, SyncQueueItem } from '../types/domain.ts';

const DB_NAME = 'agriledger_offline_v1';
// Bump version to 2 to add full multi-tenant CRUD collections + sync_outbox
// while preserving legacy `cache` and `sync_queue` object stores.
const DB_VERSION = 2;
const STORE_CACHE = 'cache';
const STORE_QUEUE = 'sync_queue';

export const OFFLINE_COLLECTIONS = [
  'stores',
  'categories',
  'products',
  'batches',
  'accounts',
  'vouchers',
  'voucher_lines',
  'expenses',
  'cash_shifts',
  'settings',
  'users',
  'audit_logs',
  'sync_outbox',
] as const;

export type OfflineCollectionName = (typeof OFFLINE_COLLECTIONS)[number];

/** Extra internal collections used for held orders, policies, areas, stock movements, and credit overrides. */
export const OFFLINE_META_KEY_PREFIX = 'meta::';

export interface OfflineRecordEnvelope {
  id: string;
  shopId: string;
  updatedAt: string;
  idempotencyKey: string;
  _storageKey: string;
  [key: string]: unknown;
}

export interface SyncOutboxItem {
  id: string;
  shopId: string;
  collection: OfflineCollectionName;
  docId: string;
  operation: 'upsert' | 'delete';
  payload: Record<string, unknown>;
  idempotencyKey: string;
  updatedAt: string;
  attempts: number;
  lastError?: string;
  _storageKey: string;
}

export interface OfflineWriteEvent {
  shopId: string;
  collection: OfflineCollectionName;
  docId: string;
  operation: 'upsert' | 'delete';
  record?: OfflineRecordEnvelope;
  idempotencyKey: string;
  updatedAt: string;
}

type OfflineWriteListener = (event: OfflineWriteEvent) => void;
const writeListeners = new Set<OfflineWriteListener>();

export function registerOfflineDbWriteListener(listener: OfflineWriteListener): () => void {
  writeListeners.add(listener);
  return () => {
    writeListeners.delete(listener);
  };
}

function emitWriteEvent(event: OfflineWriteEvent): void {
  for (const listener of writeListeners) {
    try {
      listener(event);
    } catch {
      // Never let a sync listener break local IndexedDB persistence
    }
  }
}

const LICENSE_SESSION_KEY = 'agriledger_license_session_v2';

/**
 * Canonical normalized tenant path segment used across Windows, Web, and APK.
 * Always prefers `licenseKey.trim().toLowerCase()` (e.g. `agri-6kb4-hzqa`),
 * falling back to `shopId.trim().toLowerCase()` so there is never a case or
 * prefix mismatch between devices.
 */
export function normalizeShopId(rawShopId?: string | null, licenseKey?: string | null): string {
  const cleanKey = (licenseKey || '').trim().toLowerCase();
  if (cleanKey) return cleanKey.replace(/[^a-z0-9_-]/g, '-');
  const cleanShop = (rawShopId || '').trim().toLowerCase();
  if (cleanShop) {
    const stripped = cleanShop.startsWith('lic_') ? cleanShop.slice(4) : cleanShop;
    if (stripped) return stripped.replace(/[^a-z0-9_-]/g, '-');
  }
  return 'local_default';
}

/**
 * Resolves the active canonical tenant namespace without importing license.ts
 * (prevents circular dependencies).
 */
export function resolveActiveShopNamespace(overrideShopId?: string | null): string {
  if (overrideShopId && overrideShopId.trim()) {
    return normalizeShopId(overrideShopId);
  }
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const raw = window.localStorage.getItem(LICENSE_SESSION_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as { shopId?: string; licenseKey?: string };
        return normalizeShopId(parsed?.shopId, parsed?.licenseKey);
      }
    }
  } catch {
    // Ignore storage read errors
  }
  return 'local_default';
}

function makeStorageKey(shopId: string, id: string): string {
  return `${shopId}::${id}`;
}

export function generateOfflineId(prefix = 'rec'): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}_${rand}`;
}

let openDbPromise: Promise<IDBDatabase> | null = null;

function openOfflineDb(): Promise<IDBDatabase> {
  if (typeof indexedDB === 'undefined') {
    return Promise.reject(new Error('IndexedDB unavailable'));
  }
  if (openDbPromise) {
    return openDbPromise;
  }
  openDbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_CACHE)) {
        db.createObjectStore(STORE_CACHE);
      }
      if (!db.objectStoreNames.contains(STORE_QUEUE)) {
        db.createObjectStore(STORE_QUEUE, { keyPath: 'idempotencyKey' });
      }
      for (const name of OFFLINE_COLLECTIONS) {
        if (!db.objectStoreNames.contains(name)) {
          const os = db.createObjectStore(name, { keyPath: '_storageKey' });
          os.createIndex('by_shopId', 'shopId', { unique: false });
          os.createIndex('by_idempotencyKey', 'idempotencyKey', { unique: false });
          os.createIndex('by_updatedAt', 'updatedAt', { unique: false });
        }
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        db.close();
        openDbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      openDbPromise = null;
      reject(req.error || new Error('Failed to open IndexedDB'));
    };
    req.onblocked = () => {
      openDbPromise = null;
    };
  });
  return openDbPromise;
}

function normalizeRecordForWrite<T extends Record<string, unknown>>(
  shopId: string,
  docId: string,
  data: T,
  idempotencyKey?: string,
  updatedAt?: string
): OfflineRecordEnvelope {
  const cleanId = String(docId || data.id || generateOfflineId('rec')).trim();
  const cleanUpdatedAt =
    (updatedAt && updatedAt.trim()) ||
    (typeof data.updatedAt === 'string' && data.updatedAt.trim()) ||
    new Date().toISOString();
  const cleanIdem =
    (idempotencyKey && idempotencyKey.trim()) ||
    (typeof data.idempotencyKey === 'string' && data.idempotencyKey.trim()) ||
    (typeof data.idempotency_key === 'string' && data.idempotency_key.trim()) ||
    cleanId;

  return {
    ...data,
    id: cleanId,
    shopId,
    updatedAt: cleanUpdatedAt,
    idempotencyKey: cleanIdem,
    idempotency_key: cleanIdem,
    _storageKey: makeStorageKey(shopId, cleanId),
  };
}

function getRecordStamp(rec: Record<string, unknown> | undefined | null): number {
  if (!rec) return 0;
  const raw =
    (typeof rec.updatedAt === 'string' && rec.updatedAt) ||
    (typeof rec.syncedAt === 'string' && rec.syncedAt) ||
    (typeof rec.createdAt === 'string' && rec.createdAt) ||
    '';
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

function stripEnvelope(rec: OfflineRecordEnvelope): Record<string, unknown> {
  const { _storageKey: _ignored, ...rest } = rec;
  return rest;
}

// ---------------------------------------------------------------------------
// Generic Multi-Tenant CRUD API (namespaced by shopId / license key)
// ---------------------------------------------------------------------------

export async function idbList<T = Record<string, unknown>>(
  collection: OfflineCollectionName,
  shopId?: string
): Promise<Array<T & { id: string; updatedAt: string; idempotencyKey: string }>> {
  const ns = resolveActiveShopNamespace(shopId);
  try {
    const db = await openOfflineDb();
    const rows = await new Promise<OfflineRecordEnvelope[]>((resolve, reject) => {
      const tx = db.transaction(collection, 'readonly');
      const store = tx.objectStore(collection);
      const idx = store.indexNames.contains('by_shopId') ? store.index('by_shopId') : null;
      const req = idx ? idx.getAll(ns) : store.getAll();
      req.onsuccess = () => resolve((req.result as OfflineRecordEnvelope[]) || []);
      req.onerror = () => reject(req.error);
    });
    return rows
      .filter((r) => r && r.shopId === ns)
      .map((r) => stripEnvelope(r) as T & { id: string; updatedAt: string; idempotencyKey: string });
  } catch {
    return [];
  }
}

export async function idbGet<T = Record<string, unknown>>(
  collection: OfflineCollectionName,
  id: string,
  shopId?: string
): Promise<(T & { id: string; updatedAt: string; idempotencyKey: string }) | null> {
  const ns = resolveActiveShopNamespace(shopId);
  try {
    const db = await openOfflineDb();
    const row = await new Promise<OfflineRecordEnvelope | undefined>((resolve, reject) => {
      const tx = db.transaction(collection, 'readonly');
      const req = tx.objectStore(collection).get(makeStorageKey(ns, id));
      req.onsuccess = () => resolve(req.result as OfflineRecordEnvelope | undefined);
      req.onerror = () => reject(req.error);
    });
    return row
      ? (stripEnvelope(row) as T & { id: string; updatedAt: string; idempotencyKey: string })
      : null;
  } catch {
    return null;
  }
}

export async function idbGetByIdempotencyKey<T = Record<string, unknown>>(
  collection: OfflineCollectionName,
  idempotencyKey: string,
  shopId?: string
): Promise<(T & { id: string; updatedAt: string; idempotencyKey: string }) | null> {
  const ns = resolveActiveShopNamespace(shopId);
  const key = idempotencyKey.trim();
  if (!key) return null;
  try {
    const db = await openOfflineDb();
    const rows = await new Promise<OfflineRecordEnvelope[]>((resolve, reject) => {
      const tx = db.transaction(collection, 'readonly');
      const store = tx.objectStore(collection);
      if (store.indexNames.contains('by_idempotencyKey')) {
        const req = store.index('by_idempotencyKey').getAll(key);
        req.onsuccess = () => resolve((req.result as OfflineRecordEnvelope[]) || []);
        req.onerror = () => reject(req.error);
      } else {
        const req = store.getAll();
        req.onsuccess = () => resolve((req.result as OfflineRecordEnvelope[]) || []);
        req.onerror = () => reject(req.error);
      }
    });
    const match = rows.find((r) => r && r.shopId === ns && r.idempotencyKey === key);
    return match
      ? (stripEnvelope(match) as T & { id: string; updatedAt: string; idempotencyKey: string })
      : null;
  } catch {
    return null;
  }
}

export interface IdbWriteOptions {
  shopId?: string;
  idempotencyKey?: string;
  updatedAt?: string;
  /** Set true when writing data pulled FROM cloud so it won't echo back to Firestore. */
  skipCloudPush?: boolean;
  /** When merging from cloud, skip overwriting a newer local document. */
  onlyIfNewer?: boolean;
}

export async function idbPut<T extends Record<string, unknown>>(
  collection: OfflineCollectionName,
  id: string,
  data: T,
  options: IdbWriteOptions = {}
): Promise<OfflineRecordEnvelope> {
  const ns = resolveActiveShopNamespace(options.shopId);
  const envelope = normalizeRecordForWrite(ns, id, data, options.idempotencyKey, options.updatedAt);

  const db = await openOfflineDb();
  const wrote = await new Promise<boolean>((resolve, reject) => {
    const tx = db.transaction(collection, 'readwrite');
    const store = tx.objectStore(collection);
    let didWrite = false;
    if (options.onlyIfNewer) {
      const getReq = store.get(envelope._storageKey);
      getReq.onsuccess = () => {
        const existing = getReq.result as OfflineRecordEnvelope | undefined;
        if (!existing || getRecordStamp(envelope) >= getRecordStamp(existing)) {
          store.put(envelope);
          didWrite = true;
        }
      };
    } else {
      store.put(envelope);
      didWrite = true;
    }
    tx.oncomplete = () => resolve(didWrite);
    tx.onerror = () => reject(tx.error);
  });

  if (wrote && !options.skipCloudPush && collection !== 'sync_outbox') {
    emitWriteEvent({
      shopId: ns,
      collection,
      docId: envelope.id,
      operation: 'upsert',
      record: envelope,
      idempotencyKey: envelope.idempotencyKey,
      updatedAt: envelope.updatedAt,
    });
  }
  return envelope;
}

export async function idbBulkPut<T extends Record<string, unknown>>(
  collection: OfflineCollectionName,
  items: Array<{ id: string; data: T; idempotencyKey?: string; updatedAt?: string }>,
  options: IdbWriteOptions = {}
): Promise<number> {
  if (items.length === 0) return 0;
  const ns = resolveActiveShopNamespace(options.shopId);
  const envelopes = items.map((item) =>
    normalizeRecordForWrite(
      ns,
      item.id,
      item.data,
      item.idempotencyKey || options.idempotencyKey,
      item.updatedAt || options.updatedAt
    )
  );

  const db = await openOfflineDb();
  const written: OfflineRecordEnvelope[] = [];
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(collection, 'readwrite');
    const store = tx.objectStore(collection);

    for (const env of envelopes) {
      if (options.onlyIfNewer) {
        const getReq = store.get(env._storageKey);
        getReq.onsuccess = () => {
          const existing = getReq.result as OfflineRecordEnvelope | undefined;
          if (!existing || getRecordStamp(env) >= getRecordStamp(existing)) {
            const merged = existing ? { ...existing, ...env } : env;
            store.put(merged);
            written.push(merged);
          }
        };
      } else {
        store.put(env);
        written.push(env);
      }
    }

    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });

  if (!options.skipCloudPush && collection !== 'sync_outbox') {
    for (const env of written) {
      emitWriteEvent({
        shopId: ns,
        collection,
        docId: env.id,
        operation: 'upsert',
        record: env,
        idempotencyKey: env.idempotencyKey,
        updatedAt: env.updatedAt,
      });
    }
  }

  return written.length;
}

export async function idbDelete(
  collection: OfflineCollectionName,
  id: string,
  options: { shopId?: string; skipCloudPush?: boolean } = {}
): Promise<void> {
  const ns = resolveActiveShopNamespace(options.shopId);
  const storageKey = makeStorageKey(ns, id);
  const nowIso = new Date().toISOString();

  const db = await openOfflineDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(collection, 'readwrite');
    tx.objectStore(collection).delete(storageKey);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });

  if (!options.skipCloudPush && collection !== 'sync_outbox') {
    emitWriteEvent({
      shopId: ns,
      collection,
      docId: id,
      operation: 'delete',
      idempotencyKey: id,
      updatedAt: nowIso,
    });
  }
}

export async function idbClearCollection(
  collection: OfflineCollectionName,
  shopId?: string
): Promise<void> {
  const ns = resolveActiveShopNamespace(shopId);
  const db = await openOfflineDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(collection, 'readwrite');
    const store = tx.objectStore(collection);
    const req = store.getAll();
    req.onsuccess = () => {
      const rows = (req.result as OfflineRecordEnvelope[]) || [];
      for (const r of rows) {
        if (r && r.shopId === ns) {
          store.delete(r._storageKey);
        }
      }
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

// ---------------------------------------------------------------------------
// Key/Value cache helpers namespaced by shopId (for held orders, policies, etc.)
// ---------------------------------------------------------------------------

export async function idbGetCacheKey<T = unknown>(key: string, shopId?: string): Promise<T | null> {
  const ns = resolveActiveShopNamespace(shopId);
  try {
    const db = await openOfflineDb();
    const res = await new Promise<T | null>((resolve, reject) => {
      const tx = db.transaction(STORE_CACHE, 'readonly');
      const req = tx.objectStore(STORE_CACHE).get(`${OFFLINE_META_KEY_PREFIX}${ns}::${key}`);
      req.onsuccess = () => resolve((req.result as T) ?? null);
      req.onerror = () => reject(req.error);
    });
    return res;
  } catch {
    return null;
  }
}

export async function idbSetCacheKey<T = unknown>(key: string, value: T, shopId?: string): Promise<void> {
  const ns = resolveActiveShopNamespace(shopId);
  try {
    const db = await openOfflineDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_CACHE, 'readwrite');
      tx.objectStore(STORE_CACHE).put(value, `${OFFLINE_META_KEY_PREFIX}${ns}::${key}`);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // non-fatal if browser blocks IndexedDB
  }
}

// ---------------------------------------------------------------------------
// sync_outbox helpers for automatic retry when Client Firebase reconnects
// ---------------------------------------------------------------------------

export async function enqueueOutboxItem(input: {
  shopId?: string;
  collection: OfflineCollectionName;
  docId: string;
  operation: 'upsert' | 'delete';
  payload: Record<string, unknown>;
  idempotencyKey?: string;
  lastError?: string;
}): Promise<void> {
  const ns = resolveActiveShopNamespace(input.shopId);
  const idem = (input.idempotencyKey || input.docId).trim();
  const outboxId = `${input.collection}::${idem}`;
  const nowIso = new Date().toISOString();
  const storageKey = makeStorageKey(ns, outboxId);

  try {
    const db = await openOfflineDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('sync_outbox', 'readwrite');
      const store = tx.objectStore('sync_outbox');
      const getReq = store.get(storageKey);
      getReq.onsuccess = () => {
        const existing = getReq.result as SyncOutboxItem | undefined;
        const item: SyncOutboxItem = {
          id: outboxId,
          shopId: ns,
          collection: input.collection,
          docId: input.docId,
          operation: input.operation,
          payload: input.payload,
          idempotencyKey: idem,
          updatedAt: nowIso,
          attempts: (existing?.attempts || 0) + (input.lastError ? 1 : 0),
          ...(input.lastError ? { lastError: input.lastError } : {}),
          _storageKey: storageKey,
        };
        store.put(item);
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // non-fatal
  }
}

export async function listOutboxItems(shopId?: string): Promise<SyncOutboxItem[]> {
  const rows = await idbList<Omit<SyncOutboxItem, '_storageKey'>>('sync_outbox', shopId);
  return rows.map((r) => ({
    ...(r as unknown as SyncOutboxItem),
    _storageKey: makeStorageKey(r.shopId, r.id),
  }));
}

export async function removeOutboxItem(outboxId: string, shopId?: string): Promise<void> {
  await idbDelete('sync_outbox', outboxId, { shopId, skipCloudPush: true });
}

export async function markOutboxItemFailed(outboxId: string, errorMessage: string, shopId?: string): Promise<void> {
  const ns = resolveActiveShopNamespace(shopId);
  const storageKey = makeStorageKey(ns, outboxId);
  try {
    const db = await openOfflineDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('sync_outbox', 'readwrite');
      const store = tx.objectStore('sync_outbox');
      const getReq = store.get(storageKey);
      getReq.onsuccess = () => {
        const existing = getReq.result as SyncOutboxItem | undefined;
        if (!existing) return;
        store.put({
          ...existing,
          attempts: (existing.attempts || 0) + 1,
          lastError: errorMessage,
          updatedAt: new Date().toISOString(),
        });
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // non-fatal
  }
}

// ---------------------------------------------------------------------------
// Legacy public catalog cache & queue APIs (preserved for full compatibility)
// ---------------------------------------------------------------------------

export async function cachePublicCatalog(data: PublicCatalogResponse): Promise<void> {
  try {
    const db = await openOfflineDb();
    const ns = resolveActiveShopNamespace();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_CACHE, 'readwrite');
      tx.objectStore(STORE_CACHE).put(data, 'public_catalog');
      tx.objectStore(STORE_CACHE).put(data, `public_catalog::${ns}`);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // non-fatal if browser blocks IndexedDB
  }
}

export async function readCachedPublicCatalog(): Promise<PublicCatalogResponse | null> {
  try {
    const db = await openOfflineDb();
    const ns = resolveActiveShopNamespace();
    const res = await new Promise<PublicCatalogResponse | null>((resolve, reject) => {
      const tx = db.transaction(STORE_CACHE, 'readonly');
      const store = tx.objectStore(STORE_CACHE);
      const nsReq = store.get(`public_catalog::${ns}`);
      nsReq.onsuccess = () => {
        if (nsReq.result) {
          resolve(nsReq.result as PublicCatalogResponse);
          return;
        }
        const fallbackReq = store.get('public_catalog');
        fallbackReq.onsuccess = () => resolve((fallbackReq.result as PublicCatalogResponse) || null);
        fallbackReq.onerror = () => reject(fallbackReq.error);
      };
      nsReq.onerror = () => reject(nsReq.error);
    });
    return res;
  } catch {
    return null;
  }
}

export async function enqueueSyncItem(_item: SyncQueueItem): Promise<void> {
  // Legacy queue superseded by `sync_outbox`; kept as a safe no-op for old callers.
  return;
}

export async function listSyncQueue(): Promise<SyncQueueItem[]> {
  return [];
}

export async function removeSyncItem(_idempotencyKey: string): Promise<void> {
  return;
}

export async function markSyncItemFailed(_idempotencyKey: string, _lastError: string): Promise<void> {
  return;
}

export async function clearSyncQueue(): Promise<void> {
  try {
    const db = await openOfflineDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_QUEUE, 'readwrite');
      tx.objectStore(STORE_QUEUE).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // non-fatal if IndexedDB is unavailable
  }
}

export async function clearOfflineDb(): Promise<void> {
  try {
    const db = await openOfflineDb();
    const storeNames = Array.from(db.objectStoreNames);
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(storeNames, 'readwrite');
      for (const s of storeNames) {
        tx.objectStore(s).clear();
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
    openDbPromise = null;
  } catch {
    openDbPromise = null;
  }
  try {
    if (typeof indexedDB !== 'undefined') {
      await new Promise<void>((resolve) => {
        const req = indexedDB.deleteDatabase(DB_NAME);
        req.onsuccess = () => resolve();
        req.onerror = () => resolve();
        req.onblocked = () => resolve();
      });
    }
  } catch {
    // ignore if browser blocks deleteDatabase
  }
}

/**
 * Clears stale Service Workers, browser Cache Storage, sessionStorage, and the
 * browser IndexedDB catalog cache, then reloads the page.
 * When `resetLicenseAuth` is true (or explicitly passed on Android/Capacitor),
 * also clears stale cached license session/state keys so re-activation starts clean.
 * Never touches `agriledger_device_id`, desktop `userData`/SQLite, or OneDrive snapshots.
 */
export async function clearClientCacheAndReload(options?: {
  resetLicenseAuth?: boolean;
}): Promise<void> {
  if (typeof window === 'undefined') return;
  try {
    if ('serviceWorker' in navigator && typeof navigator.serviceWorker.getRegistrations === 'function') {
      const registrations = await navigator.serviceWorker.getRegistrations();
      await Promise.all(registrations.map((reg) => reg.unregister().catch(() => false)));
    }
  } catch {
    // ignore if SW API is restricted
  }
  try {
    if ('caches' in window && typeof window.caches.keys === 'function') {
      const keys = await window.caches.keys();
      await Promise.all(keys.map((key) => window.caches.delete(key).catch(() => false)));
    }
  } catch {
    // ignore if Cache Storage is unavailable
  }
  try {
    window.sessionStorage.clear();
  } catch {
    // ignore if sessionStorage is restricted
  }
  if (options?.resetLicenseAuth) {
    try {
      window.localStorage.removeItem('agriledger_license_session_v2');
      window.localStorage.removeItem('agriledger_license_state');
      window.localStorage.removeItem('grafino_local_cloud_sync_prefs_v1');
      window.localStorage.removeItem('grafino_offline_auth_user_v1');
    } catch {
      // ignore if localStorage is restricted
    }
  }
  await clearOfflineDb();
  window.location.reload();
}
