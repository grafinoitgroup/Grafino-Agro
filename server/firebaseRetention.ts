import type { DatabaseSync } from 'node:sqlite';
import { dbAll, dbGet, getShopSettings, writeAuditLog } from './db.ts';
import { getAccountBalance } from './accounting.ts';
import { balanceSide } from '../src/lib/format.ts';

export interface SyncStatus {
  firebaseEnabled: boolean;
  shopId: string;
  firebaseQuotaMb: number;
  firebaseUsedBytes: number;
  firebaseUsedMb: number;
  firebasePercentUsed: number;
  lastFirebaseSyncAt: string;
  lastFirebasePruneAt: string;
  lastPrunedCloudDocs: number;
  oneDriveBackupDir: string;
  lastOneDriveBackupAt: string;
  lastOneDriveBackupFile: string;
  cutoffDate: string;
  localTotalTransactions: number;
  localOlderThanCutoffTransactions: number;
  localTotalExpenses: number;
  localHasLiveData: boolean;
}

function getSetting(db: DatabaseSync, key: string, fallback = ''): string {
  const row = dbGet<{ value: string }>(db, 'SELECT value FROM settings WHERE key = ?', key);
  return row ? row.value : fallback;
}

function setSetting(db: DatabaseSync, key: string, value: string): void {
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(key, value);
}

/**
 * Compute cutoffDate = today (workingDate or UTC today) minus 6 calendar months (YYYY-MM-DD).
 */
export function computeSixMonthCutoff(baseDate?: string): string {
  const ref = baseDate && /^\d{4}-\d{2}-\d{2}$/.test(baseDate)
    ? new Date(`${baseDate}T00:00:00Z`)
    : new Date();
  const y = ref.getUTCFullYear();
  const m = ref.getUTCMonth();
  const d = ref.getUTCDate();
  const target = new Date(Date.UTC(y, m - 6, 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(d, lastDay));
  return target.toISOString().slice(0, 10);
}

export function getSyncStatus(db: DatabaseSync): SyncStatus {
  const shop = getShopSettings(db);
  const cutoffDate = computeSixMonthCutoff(shop.workingDate);
  const firebaseEnabled = getSetting(db, 'firebase_enabled', '0') === '1';
  const shopId = getSetting(db, 'firebase_shop_id', 'kisan-shop-hnd');
  const firebaseQuotaMb = Math.max(10, Math.min(1024, Number(getSetting(db, 'firebase_quota_mb', '900')) || 900));
  const firebaseUsedBytes = Math.max(0, Number(getSetting(db, 'firebase_used_bytes', '0')) || 0);
  const firebaseUsedMb = Math.round((firebaseUsedBytes / (1024 * 1024)) * 100) / 100;
  const firebasePercentUsed = Math.min(100, Math.round((firebaseUsedMb / firebaseQuotaMb) * 1000) / 10);

  const localTotalTransactions =
    dbGet<{ cnt: number }>(db, 'SELECT COUNT(*) as cnt FROM transactions')?.cnt || 0;
  const localOlderThanCutoffTransactions =
    dbGet<{ cnt: number }>(db, 'SELECT COUNT(*) as cnt FROM transactions WHERE date < ?', cutoffDate)?.cnt || 0;
  const localTotalExpenses =
    dbGet<{ cnt: number }>(db, 'SELECT COUNT(*) as cnt FROM expenses')?.cnt || 0;
  const nonSysAccounts =
    dbGet<{ cnt: number }>(db, 'SELECT COUNT(*) as cnt FROM accounts WHERE is_system = 0')?.cnt || 0;
  const productsCnt =
    dbGet<{ cnt: number }>(db, 'SELECT COUNT(*) as cnt FROM products')?.cnt || 0;

  return {
    firebaseEnabled,
    shopId,
    firebaseQuotaMb,
    firebaseUsedBytes,
    firebaseUsedMb,
    firebasePercentUsed,
    lastFirebaseSyncAt: getSetting(db, 'firebase_last_sync_at', ''),
    lastFirebasePruneAt: getSetting(db, 'firebase_last_prune_at', ''),
    lastPrunedCloudDocs: Math.max(0, Number(getSetting(db, 'firebase_last_pruned_docs', '0')) || 0),
    oneDriveBackupDir: getSetting(db, 'onedrive_backup_dir', ''),
    lastOneDriveBackupAt: getSetting(db, 'onedrive_last_backup_at', ''),
    lastOneDriveBackupFile: getSetting(db, 'onedrive_last_backup_file', ''),
    cutoffDate,
    localTotalTransactions,
    localOlderThanCutoffTransactions,
    localTotalExpenses,
    localHasLiveData: localTotalTransactions > 0 || localTotalExpenses > 0 || nonSysAccounts > 2 || productsCnt > 0,
  };
}

export function updateSyncConfig(
  db: DatabaseSync,
  actorName: string,
  input: {
    firebaseEnabled?: boolean;
    shopId?: string;
    firebaseQuotaMb?: number;
    oneDriveBackupDir?: string;
  }
): SyncStatus {
  if (input.firebaseEnabled !== undefined) {
    setSetting(db, 'firebase_enabled', input.firebaseEnabled ? '1' : '0');
  }
  if (input.shopId !== undefined && input.shopId.trim()) {
    setSetting(db, 'firebase_shop_id', input.shopId.trim().replace(/[^a-zA-Z0-9_-]/g, '-'));
  }
  if (input.firebaseQuotaMb !== undefined && Number.isFinite(input.firebaseQuotaMb)) {
    const clamped = Math.max(10, Math.min(1024, Math.round(input.firebaseQuotaMb)));
    setSetting(db, 'firebase_quota_mb', String(clamped));
  }
  if (input.oneDriveBackupDir !== undefined) {
    setSetting(db, 'onedrive_backup_dir', input.oneDriveBackupDir.trim());
  }
  writeAuditLog(
    db,
    actorName,
    'Settings',
    'sync',
    'UpdateSyncConfig',
    `Updated backup & sync preferences (cloud sync: ${getSetting(db, 'firebase_enabled', '0') === '1' ? 'enabled' : 'off'})`
  );
  return getSyncStatus(db);
}

/**
 * Builds the read-only rolling 6-month cloud retention bundle + carryover checkpoints.
 * STRICT GUARANTEE: Never deletes or modifies any local SQLite row.
 */
export function buildFirebaseRetentionBundle(db: DatabaseSync) {
  const shop = getShopSettings(db);
  const cutoffDate = computeSixMonthCutoff(shop.workingDate);
  const status = getSyncStatus(db);
  const nowIso = new Date().toISOString();

  const accounts = dbAll<{
    id: string;
    code: string;
    name: string;
    category: string;
    roles_json: string;
    area: string;
    phone: string;
    limit_amount: number;
    open_dr: number;
    open_cr: number;
    is_system: number;
  }>(db, 'SELECT id, code, name, category, roles_json, area, phone, limit_amount, open_dr, open_cr, is_system FROM accounts');

  // Compact carryover balance per account using canonical accounting engine (single source of truth)
  const carryoverCheckpoints = accounts
    .filter((a) => !a.is_system)
    .map((a) => {
      const bal = Math.round(getAccountBalance(db, a.id));
      return {
        accountId: a.id,
        name: a.name,
        category: a.category,
        cutoffDate,
        balance: bal,
        side: balanceSide(bal),
        updatedAt: nowIso,
      };
    });

  // Only push essential records inside [cutoffDate, today]
  const recentTransactions = dbAll<{
    id: string;
    voucher_no: string;
    type: string;
    date: string;
    account_id: string;
    counter_id: string | null;
    policy: string;
    ref_voucher_no: string;
    remarks: string;
    cash_received: number;
    debit: number;
    credit: number;
    labor_cost: number;
    freight_cost: number;
    idempotency_key: string | null;
  }>(
    db,
    `SELECT id, voucher_no, type, date, account_id, counter_id, policy, ref_voucher_no,
            remarks, cash_received, debit, credit, labor_cost, freight_cost, idempotency_key
     FROM transactions
     WHERE date >= ?
     ORDER BY date ASC, rowid ASC`,
    cutoffDate
  ).map((t) => ({
    id: t.id,
    voucherNo: t.voucher_no,
    type: t.type,
    date: t.date,
    accountId: t.account_id,
    counterId: t.counter_id,
    policy: t.policy,
    refVoucherNo: t.ref_voucher_no,
    remarks: t.remarks,
    cashReceived: Math.round(Number(t.cash_received || 0)),
    debit: Math.round(Number(t.debit || 0)),
    credit: Math.round(Number(t.credit || 0)),
    laborCost: Math.round(Number(t.labor_cost || 0)),
    freightCost: Math.round(Number(t.freight_cost || 0)),
    idempotencyKey: t.idempotency_key || undefined,
  }));

  const recentExpenses = dbAll<{
    id: string;
    voucher_no: string;
    date: string;
    category: string;
    amount: number;
    payment_mode: string;
    counter_id: string;
    reference: string;
    notes: string;
    idempotency_key: string | null;
  }>(
    db,
    `SELECT id, voucher_no, date, category, amount, payment_mode, counter_id, reference, notes, idempotency_key
     FROM expenses
     WHERE date >= ?
     ORDER BY date ASC, rowid ASC`,
    cutoffDate
  ).map((e) => ({
    id: e.id,
    voucherNo: e.voucher_no,
    date: e.date,
    category: e.category,
    amount: Math.round(Number(e.amount || 0)),
    paymentMode: e.payment_mode,
    counterId: e.counter_id,
    reference: e.reference,
    notes: e.notes,
    idempotencyKey: e.idempotency_key || undefined,
  }));

  const products = dbAll<{
    id: string;
    name: string;
    category: string;
    company: string;
    pack: string;
    units_per_carton: number;
    sale_price: number;
    min_stock: number;
  }>(db, 'SELECT id, name, category, company, pack, units_per_carton, sale_price, min_stock FROM products');

  const stores = dbAll<{ id: string; name: string; code: string; is_active: number }>(
    db,
    'SELECT id, name, code, is_active FROM stores'
  );

  const policies = dbAll<{ code: string; name: string; type: string; ref_code: string; disc: number }>(
    db,
    'SELECT code, name, type, ref_code, disc FROM policies'
  );

  const bundleBase = {
    shopId: status.shopId,
    generatedAt: nowIso,
    cutoffDate,
    pruneBeforeDate: cutoffDate,
    carryoverCheckpoints,
    recentTransactions,
    recentExpenses,
    masterSnapshot: {
      accounts: accounts.map((a) => ({
        id: a.id,
        code: a.code,
        name: a.name,
        category: a.category,
        area: a.area,
        phone: a.phone,
        limitAmount: Math.round(Number(a.limit_amount || 0)),
        openDr: Math.round(Number(a.open_dr || 0)),
        openCr: Math.round(Number(a.open_cr || 0)),
      })),
      products,
      stores,
      policies,
      updatedAt: nowIso,
    },
    localStats: {
      totalLocalTransactions: status.localTotalTransactions,
      olderThanCutoffLocalTransactions: status.localOlderThanCutoffTransactions,
      totalLocalExpenses: status.localTotalExpenses,
    },
  };

  const estimatedBytes = Buffer.byteLength(JSON.stringify(bundleBase), 'utf8');
  return { ...bundleBase, estimatedBytes };
}

export function recordFirebaseSyncReport(
  db: DatabaseSync,
  actorName: string,
  report: {
    pushedTransactions: number;
    pushedExpenses: number;
    pushedCheckpoints: number;
    prunedCloudTransactions: number;
    prunedCloudExpenses: number;
    estimatedCloudBytes: number;
    cutoffDate: string;
  }
): SyncStatus {
  const nowIso = new Date().toISOString();
  const prunedTotal =
    Math.max(0, Math.floor(Number(report.prunedCloudTransactions || 0))) +
    Math.max(0, Math.floor(Number(report.prunedCloudExpenses || 0)));

  setSetting(db, 'firebase_last_sync_at', nowIso);
  setSetting(db, 'firebase_last_prune_at', nowIso);
  setSetting(db, 'firebase_last_pruned_docs', String(prunedTotal));
  setSetting(db, 'firebase_used_bytes', String(Math.max(0, Math.floor(Number(report.estimatedCloudBytes || 0)))));

  writeAuditLog(
    db,
    actorName,
    'CloudRetention',
    report.cutoffDate,
    'FIREBASE_RETENTION_PRUNE',
    `Cloud synced ${report.pushedTransactions} tx, ${report.pushedExpenses} exp, ${report.pushedCheckpoints} checkpoints; pruned ${prunedTotal} cloud docs older than ${report.cutoffDate} (local history 100% intact)`
  );
  return getSyncStatus(db);
}

export function recordOneDriveBackupEvent(
  db: DatabaseSync,
  actorName: string,
  fileName: string,
  folderPath: string
): SyncStatus {
  const nowIso = new Date().toISOString();
  setSetting(db, 'onedrive_backup_dir', folderPath.trim());
  setSetting(db, 'onedrive_last_backup_at', nowIso);
  setSetting(db, 'onedrive_last_backup_file', fileName.trim());
  writeAuditLog(
    db,
    actorName,
    'Backup',
    fileName.trim(),
    'ONEDRIVE_BACKUP',
    `Atomic snapshot saved to OneDrive folder (${fileName.trim()})`
  );
  return getSyncStatus(db);
}
