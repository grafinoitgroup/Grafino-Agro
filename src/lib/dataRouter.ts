import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  query,
  setDoc,
  where,
  type WhereFilterOp,
} from 'firebase/firestore';
import {
  getClientAuth,
  getClientDb,
  handleFirestoreError,
  isClientFirebaseActive,
  OperationType,
} from './firebase.ts';
import { evaluateRemoteSessionLock, readLicenseSession } from './license.ts';

/**
 * Operational collections eligible for dynamic BYOF Client Firestore routing.
 * Routed ONLY when clientApp is active AND cloud sync is enabled;
 * otherwise all reads/writes remain strictly on local SQLite / server API.
 */
export const OPERATIONAL_COLLECTIONS = [
  'users',
  'roles_permissions',
  'accounts',
  'policies',
  'stores',
  'categories',
  'products',
  'batches',
  'stock_movements',
  'transactions',
  'transaction_items',
  'journal_lines',
  'expenses',
  'cash_shifts',
  'held_orders',
  'audit_logs',
  'shop_settings',
] as const;

export type OperationalCollection = (typeof OPERATIONAL_COLLECTIONS)[number];

export interface RouteContext {
  target: 'cloud' | 'local';
  shopId: string | null;
  reason: 'active' | 'local_only' | 'sync_disabled' | 'client_inactive' | 'license_locked' | 'offline';
}

export function resolveDataRoute(overrideSyncEnabled?: boolean): RouteContext {
  const session = readLicenseSession();
  if (!session || session.mode !== 'licensed' || !session.shopId) {
    return { target: 'local', shopId: null, reason: 'local_only' };
  }
  const lockCheck = evaluateRemoteSessionLock(session);
  if (lockCheck.blocked) {
    return { target: 'local', shopId: session.shopId, reason: 'license_locked' };
  }
  const syncEnabled = overrideSyncEnabled !== undefined ? overrideSyncEnabled : Boolean(session.cloudSyncEnabled);
  if (!syncEnabled) {
    return { target: 'local', shopId: session.shopId, reason: 'sync_disabled' };
  }
  if (!isClientFirebaseActive() || !getClientDb()) {
    return { target: 'local', shopId: session.shopId, reason: 'client_inactive' };
  }
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    return { target: 'local', shopId: session.shopId, reason: 'offline' };
  }
  return { target: 'cloud', shopId: session.shopId, reason: 'active' };
}

export interface RoutedWriteResult {
  routedTo: 'cloud' | 'local';
  ok: boolean;
  error?: string;
}

/**
 * Mirrors an operational document write to clientDb ONLY when clientApp is active
 * and sync is enabled. Never throws or blocks local POS/SQLite writes.
 */
export async function routeUpsert<T extends Record<string, unknown>>(
  collectionName: OperationalCollection,
  docId: string,
  payload: T,
  overrideSyncEnabled?: boolean
): Promise<RoutedWriteResult> {
  const ctx = resolveDataRoute(overrideSyncEnabled);
  if (ctx.target !== 'cloud' || !ctx.shopId) {
    return { routedTo: 'local', ok: true };
  }
  const db = getClientDb();
  if (!db) return { routedTo: 'local', ok: true };

  const docPath = `shops/${ctx.shopId}/${collectionName}/${docId}`;
  try {
    await setDoc(
      doc(db, 'shops', ctx.shopId, collectionName, docId),
      {
        ...payload,
        updatedAt: new Date().toISOString(),
      },
      { merge: true }
    );
    return { routedTo: 'cloud', ok: true };
  } catch (err) {
    const info = handleFirestoreError(err, OperationType.WRITE, docPath, getClientAuth());
    return { routedTo: 'cloud', ok: false, error: info.error };
  }
}

export async function routeGet<T extends Record<string, unknown>>(
  collectionName: OperationalCollection,
  docId: string,
  overrideSyncEnabled?: boolean
): Promise<{ routedTo: 'cloud' | 'local'; data: T | null; error?: string }> {
  const ctx = resolveDataRoute(overrideSyncEnabled);
  if (ctx.target !== 'cloud' || !ctx.shopId) {
    return { routedTo: 'local', data: null };
  }
  const db = getClientDb();
  if (!db) return { routedTo: 'local', data: null };

  const docPath = `shops/${ctx.shopId}/${collectionName}/${docId}`;
  try {
    const snap = await getDoc(doc(db, 'shops', ctx.shopId, collectionName, docId));
    return {
      routedTo: 'cloud',
      data: snap.exists() ? ({ id: snap.id, ...snap.data() } as unknown as T) : null,
    };
  } catch (err) {
    const info = handleFirestoreError(err, OperationType.GET, docPath, getClientAuth());
    return { routedTo: 'cloud', data: null, error: info.error };
  }
}

export async function routeList<T extends Record<string, unknown>>(
  collectionName: OperationalCollection,
  options?: {
    whereClause?: [string, WhereFilterOp, unknown];
    maxDocs?: number;
    syncEnabled?: boolean;
  }
): Promise<{ routedTo: 'cloud' | 'local'; items: T[]; error?: string }> {
  const ctx = resolveDataRoute(options?.syncEnabled);
  if (ctx.target !== 'cloud' || !ctx.shopId) {
    return { routedTo: 'local', items: [] };
  }
  const db = getClientDb();
  if (!db) return { routedTo: 'local', items: [] };

  const colPath = `shops/${ctx.shopId}/${collectionName}`;
  try {
    const colRef = collection(db, 'shops', ctx.shopId, collectionName);
    const maxDocs = Math.min(500, Math.max(1, options?.maxDocs || 100));
    const q = options?.whereClause
      ? query(colRef, where(options.whereClause[0], options.whereClause[1], options.whereClause[2]), limit(maxDocs))
      : query(colRef, limit(maxDocs));
    const snap = await getDocs(q);
    return {
      routedTo: 'cloud',
      items: snap.docs.map((d) => ({ id: d.id, ...d.data() } as unknown as T)),
    };
  } catch (err) {
    const info = handleFirestoreError(err, OperationType.LIST, colPath, getClientAuth());
    return { routedTo: 'cloud', items: [], error: info.error };
  }
}

export async function routeDelete(
  collectionName: OperationalCollection,
  docId: string,
  overrideSyncEnabled?: boolean
): Promise<RoutedWriteResult> {
  const ctx = resolveDataRoute(overrideSyncEnabled);
  if (ctx.target !== 'cloud' || !ctx.shopId) {
    return { routedTo: 'local', ok: true };
  }
  const db = getClientDb();
  if (!db) return { routedTo: 'local', ok: true };

  const docPath = `shops/${ctx.shopId}/${collectionName}/${docId}`;
  try {
    await deleteDoc(doc(db, 'shops', ctx.shopId, collectionName, docId));
    return { routedTo: 'cloud', ok: true };
  } catch (err) {
    const info = handleFirestoreError(err, OperationType.DELETE, docPath, getClientAuth());
    return { routedTo: 'cloud', ok: false, error: info.error };
  }
}
