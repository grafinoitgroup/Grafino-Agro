import {
  collection,
  doc,
  getDoc,
  onSnapshot,
  setDoc,
  type Unsubscribe,
} from 'firebase/firestore';
import {
  ensureClientAuthSignedIn,
  getActiveClientProjectId,
  getClientDb,
  isClientFirebaseActive,
  reportClientPermissionError,
  type CarryoverCheckpoint,
  type CloudRetentionBundle,
} from './firebase.ts';
import type { Account, Batch, LicenseSession, Product, ShopSettings, Transaction } from '../types/domain.ts';

export const REALTIME_COLLECTIONS = [
  'accounts',
  'products',
  'batches',
  'transactions',
  'expenses',
  'shop_settings',
] as const;

export type RealtimeCollectionName = (typeof REALTIME_COLLECTIONS)[number];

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

export function getRealtimeSyncStatus(session: LicenseSession | null): RealtimeSyncStatus {
  const activeProjectId = getActiveClientProjectId() || session?.clientConfig?.projectId || null;
  const live = Boolean(
    session &&
      session.mode === 'licensed' &&
      session.cloudSyncEnabled &&
      session.shopId &&
      isClientFirebaseActive()
  );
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
 * Intentionally NEVER deletes local records even when cloud retention prunes older docs.
 */
async function mergeDocsLocally(
  storeName: RealtimeCollectionName,
  incoming: Array<{ id: string; data: Record<string, unknown> }>,
  shopId?: string
): Promise<number> {
  if (incoming.length === 0) return 0;
  const cleanShopId = shopId?.trim() || undefined;
  try {
    const db = await openMirrorDb();
    let merged = 0;
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(storeName, 'readwrite');
      const store = tx.objectStore(storeName);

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
            merged++;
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
              merged++;
            }
          }
        };
      }

      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
    return merged;
  } catch {
    return 0;
  }
}

export async function readRealtimeCollection<T = Record<string, unknown>>(
  storeName: RealtimeCollectionName,
  shopId?: string
): Promise<T[]> {
  const cleanShopId = shopId?.trim() || undefined;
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
    return filtered as T[];
  } catch {
    return [];
  }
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

/**
 * Starts realtime Firestore onSnapshot listeners across 2 devices sharing the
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
  if (
    !session ||
    session.mode !== 'licensed' ||
    !session.cloudSyncEnabled ||
    !session.shopId ||
    !isClientFirebaseActive()
  ) {
    return () => {};
  }

  const db = getClientDb();
  if (!db) return () => {};

  const shopPath = `shops/${session.shopId}`;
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
      shopId: session.shopId,
      records,
    };
    onMerged?.(evt);
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('grafino:realtime-sync', { detail: evt }));
    }
  };

  void ensureClientAuthSignedIn({ shopId: session.shopId }).then((authCheck) => {
    if (cancelled || !authCheck.ok) return;

    // Fallback hydration from snapshots/master so older backups written before
    // direct operational collection upserts still hydrate accounts & products.
    void getDoc(doc(db, shopPath, 'snapshots', 'master'))
      .then((snap) => {
        if (cancelled || !snap.exists()) return;
        const data = snap.data() as Record<string, unknown>;
        const snapAccounts = Array.isArray(data.accounts) ? (data.accounts as Array<Record<string, unknown>>) : [];
        const snapProducts = Array.isArray(data.products) ? (data.products as Array<Record<string, unknown>>) : [];
        if (snapAccounts.length > 0) {
          const items = snapAccounts
            .map((a) => ({ id: String(a.id || ''), data: a }))
            .filter((x) => x.id.length > 0);
          if (items.length > 0) {
            void mergeDocsLocally('accounts', items, session.shopId).then((m) => {
              if (!cancelled) emitMerged('accounts', items, m);
            });
          }
        }
        if (snapProducts.length > 0) {
          const items = snapProducts
            .map((p) => ({ id: String(p.id || ''), data: p }))
            .filter((x) => x.id.length > 0);
          if (items.length > 0) {
            void mergeDocsLocally('products', items, session.shopId).then((m) => {
              if (!cancelled) emitMerged('products', items, m);
            });
          }
        }
      })
      .catch((err) => {
        reportClientPermissionError(err, session.shopId);
      });

    for (const colName of REALTIME_COLLECTIONS) {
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

            void mergeDocsLocally(colName, addedOrModified, session.shopId).then((mergedCount) => {
              if (!cancelled) {
                emitMerged(colName, addedOrModified, mergedCount);
              }
            });
          },
          (err) => {
            // Surface permission UID/path in Settings without interrupting offline POS
            reportClientPermissionError(err, session.shopId);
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
  colName: RealtimeCollectionName,
  docId: string,
  payload: Record<string, unknown>,
  idempotencyKey?: string
): Promise<boolean> {
  if (
    !session ||
    session.mode !== 'licensed' ||
    !session.cloudSyncEnabled ||
    !session.shopId ||
    !isClientFirebaseActive()
  ) {
    return false;
  }
  const db = getClientDb();
  if (!db) return false;
  if (typeof navigator !== 'undefined' && !navigator.onLine) return false;

  const authCheck = await ensureClientAuthSignedIn({ shopId: session.shopId });
  if (!authCheck.ok) return false;

  const key = (idempotencyKey || (payload.idempotencyKey as string) || (payload.idempotency_key as string) || docId).trim();
  const nowIso = new Date().toISOString();
  try {
    await setDoc(
      doc(db, `shops/${session.shopId}`, colName, key),
      {
        ...payload,
        id: payload.id || docId,
        idempotency_key: key,
        updatedAt: nowIso,
        sourceDeviceId: session.deviceId,
      },
      { merge: true }
    );
    return true;
  } catch {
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
  void mergeDocsLocally('shop_settings', [
    {
      id: 'primary',
      data: {
        ...shop,
        id: 'primary',
        idempotency_key: 'primary',
        updatedAt: new Date().toISOString(),
      },
    },
  ]);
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
 * from the local IndexedDB mirror when no live Node/SQLite API is present.
 * Strictly non-destructive: never deletes local records.
 */
export async function buildClientRetentionBundleFromMirror(
  session: LicenseSession | null,
  cutoffDateOverride?: string
): Promise<CloudRetentionBundle> {
  const shopId = session?.shopId?.trim() || 'default';
  const nowIso = new Date().toISOString();
  const cutoffDate =
    cutoffDateOverride && /^\d{4}-\d{2}-\d{2}$/.test(cutoffDateOverride.trim())
      ? cutoffDateOverride.trim()
      : computeRollingCutoffDate(6);

  const [accounts, products, batches, transactions, expenses, shopSettingsRows] = await Promise.all([
    readRealtimeCollection<Record<string, unknown>>('accounts', shopId),
    readRealtimeCollection<Record<string, unknown>>('products', shopId),
    readRealtimeCollection<Record<string, unknown>>('batches', shopId),
    readRealtimeCollection<Record<string, unknown>>('transactions', shopId),
    readRealtimeCollection<Record<string, unknown>>('expenses', shopId),
    readRealtimeCollection<Record<string, unknown>>('shop_settings', shopId),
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

  const carryoverCheckpoints: CarryoverCheckpoint[] = accounts.map((acc) => {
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
  }).filter((cp) => cp.accountId.length > 0);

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
      stores: [],
      policies: [],
      updatedAt: nowIso,
    },
    batches,
    shopSettings,
    localStats: {
      totalLocalTransactions: transactions.length,
      olderThanCutoffLocalTransactions: olderTxCount,
      totalLocalExpenses: expenses.length,
    },
  };
}

