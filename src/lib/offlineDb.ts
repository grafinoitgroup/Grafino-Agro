import type { PublicCatalogResponse, SyncQueueItem } from '../types/domain.ts';

const DB_NAME = 'agriledger_offline_v1';
const DB_VERSION = 1;
const STORE_CACHE = 'cache';
const STORE_QUEUE = 'sync_queue';

function openOfflineDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_CACHE)) {
        db.createObjectStore(STORE_CACHE);
      }
      if (!db.objectStoreNames.contains(STORE_QUEUE)) {
        db.createObjectStore(STORE_QUEUE, { keyPath: 'idempotencyKey' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Failed to open IndexedDB'));
  });
}

export async function cachePublicCatalog(data: PublicCatalogResponse): Promise<void> {
  try {
    const db = await openOfflineDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_CACHE, 'readwrite');
      tx.objectStore(STORE_CACHE).put(data, 'public_catalog');
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // non-fatal if browser blocks IndexedDB
  }
}

export async function readCachedPublicCatalog(): Promise<PublicCatalogResponse | null> {
  try {
    const db = await openOfflineDb();
    const res = await new Promise<PublicCatalogResponse | null>((resolve, reject) => {
      const tx = db.transaction(STORE_CACHE, 'readonly');
      const req = tx.objectStore(STORE_CACHE).get('public_catalog');
      req.onsuccess = () => resolve((req.result as PublicCatalogResponse) || null);
      req.onerror = () => reject(req.error);
    });
    db.close();
    return res;
  } catch {
    return null;
  }
}

export async function enqueueSyncItem(_item: SyncQueueItem): Promise<void> {
  // 100% local-only offline mode: background sync queueing is disabled.
  return;
}

export async function listSyncQueue(): Promise<SyncQueueItem[]> {
  // 100% local-only offline mode: no queued background jobs are surfaced.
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
    db.close();
  } catch {
    // non-fatal if IndexedDB is unavailable
  }
}

export async function clearOfflineDb(): Promise<void> {
  try {
    const db = await openOfflineDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([STORE_CACHE, STORE_QUEUE], 'readwrite');
      tx.objectStore(STORE_CACHE).clear();
      tx.objectStore(STORE_QUEUE).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // fallback: delete database entirely if open failed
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

