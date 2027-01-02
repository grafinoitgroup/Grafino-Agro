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
import {
  generateOfflineId,
  idbBulkPut,
  idbClearCollection,
  idbDelete,
  idbGet,
  idbGetByIdempotencyKey,
  idbGetCacheKey,
  idbList,
  idbPut,
  idbSetCacheKey,
  normalizeShopId,
  resolveActiveShopNamespace,
} from './offlineDb.ts';
import {
  cacheAuthenticatedStaffPin,
  clearOfflineAuthSession,
  createOfflineUser,
  deleteOfflineUser,
  getCachedRoleCards,
  listOfflineUsers,
  readOfflineAuthSession,
  resetOfflineUserPin,
  saveOfflineAuthSession,
  syncUsersToOfflineDb,
  toggleOfflineUserActive,
  updateOfflineUser,
  verifyAnyOfflineOwnerPin,
  verifyOfflinePinLogin,
} from './offlineAuth.ts';
import {
  buildClientRetentionBundleFromMirror,
  computeRollingCutoffDate,
  flushSyncOutbox,
  pullAllCollectionsFromCloud,
  readLocalCloudSyncPrefs,
  saveLocalCloudSyncPrefs,
} from './realtimeSync.ts';
import { daysLeft, isExpenseAccount } from './format.ts';
import type {
  Account,
  AccountCategory,
  AccountRole,
  AuditLog,
  Batch,
  BootstrapResponse,
  CreditCheckResponse,
  CreditOverrideLog,
  ExpenseRecord,
  HeldOrder,
  KhataBillRow,
  KhataSettings,
  KhataSummaryRow,
  LedgerRow,
  LicenseState,
  Policy,
  Product,
  PublicCatalogResponse,
  SafeUser,
  SalesHistoryRow,
  ShopSettings,
  StockMovement,
  Store,
  Transaction,
  TransactionItem,
  TransactionType,
  TrialAccountRow,
  UserPermissions,
  UserRole,
} from '../types/domain.ts';

// ---------------------------------------------------------------------------
// Existing Dynamic BYOF Client Firestore Helpers (preserved intact)
// ---------------------------------------------------------------------------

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
  const normalizedShop = session ? normalizeShopId(session.shopId, session.licenseKey) : '';
  if (!session || session.mode !== 'licensed' || !normalizedShop || normalizedShop === 'local_default') {
    return { target: 'local', shopId: null, reason: 'local_only' };
  }
  const lockCheck = evaluateRemoteSessionLock(session);
  if (lockCheck.blocked) {
    return { target: 'local', shopId: normalizedShop, reason: 'license_locked' };
  }
  const syncEnabled = overrideSyncEnabled !== undefined ? overrideSyncEnabled : Boolean(session.cloudSyncEnabled);
  if (!syncEnabled) {
    return { target: 'local', shopId: normalizedShop, reason: 'sync_disabled' };
  }
  if (!isClientFirebaseActive() || !getClientDb()) {
    return { target: 'local', shopId: normalizedShop, reason: 'client_inactive' };
  }
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    return { target: 'local', shopId: normalizedShop, reason: 'offline' };
  }
  return { target: 'cloud', shopId: normalizedShop, reason: 'active' };
}

export interface RoutedWriteResult {
  routedTo: 'cloud' | 'local';
  ok: boolean;
  error?: string;
}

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
      { ...payload, updatedAt: new Date().toISOString() },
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

// ---------------------------------------------------------------------------
// Local Serverless API Router (IndexedDB + Direct Client Firebase Sync)
// ---------------------------------------------------------------------------

export class LocalRouterError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const pkr = (n: unknown): number => {
  const v = Number(n || 0);
  return Number.isFinite(v) ? Math.round(v) : 0;
};

function todayYmd(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function nowIso(): string {
  return new Date().toISOString();
}

function parseBody(options?: RequestInit): Record<string, unknown> {
  if (!options?.body) return {};
  if (typeof options.body === 'string') {
    try {
      const parsed = JSON.parse(options.body);
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  return {};
}

function parseUrl(rawUrl: string): { path: string; params: URLSearchParams } {
  const [pathPart, queryPart] = rawUrl.split('?');
  return { path: pathPart || '/', params: new URLSearchParams(queryPart || '') };
}

function currentActorName(): string {
  const u = readOfflineAuthSession();
  return u?.username || u?.name || 'OWNER';
}

function buildDefaultShopSettings(shopId: string): Omit<ShopSettings, 'seq'> {
  const session = readLicenseSession();
  return {
    name: session?.shopName || 'Khadam Spray Center',
    company: session?.shopName || 'Khadam Spray Center',
    tagline: 'Agricultural Pesticides, Seeds & Fertilizers',
    address: '',
    city: '',
    phone: '',
    ntn: '',
    receiptFooter: 'Thank you for your business!',
    logoDataUrl: '',
    appStatus: 'Active',
    workingDate: todayYmd(),
    receipt: {
      shopBoxTitle: session?.shopName || 'Khadam Spray Center',
      urduTitle: 'کسان شاپ',
      urduAddress: '',
      phonePrimary: '',
      phoneSecondary: '',
      showUrduLabels: true,
      printerName: '',
      paperSize: '80mm',
      autoPrint: false,
      partnerLogos: [],
    },
  };
}

const DEFAULT_CATEGORIES = ['Insecticide', 'Herbicide', 'Fungicide', 'Fertilizer', 'Seed', 'General'];
const DEFAULT_AREAS = ['Main Bazaar', 'City'];
const DEFAULT_POLICIES: Policy[] = [
  { code: 'CASH', name: 'Cash Sale', type: 'Cash', ref: '', disc: 0 },
  { code: 'CRED', name: 'Credit / Khata', type: 'Credit', ref: '', disc: 0 },
  { code: 'WHOL', name: 'Wholesale', type: 'Credit', ref: '', disc: 5 },
];

const DEFAULT_SYSTEM_ACCOUNTS: Account[] = [
  {
    id: 'acc_cash',
    code: 'CASH-001',
    name: 'Cash Drawer',
    category: 'Cash',
    roles: ['Cash'],
    area: '',
    phone: '',
    guarantor: '',
    limitAmount: 0,
    openDr: 0,
    openCr: 0,
    lastTally: '',
    isSystem: false,
  },
  {
    id: 'acc_walkin',
    code: 'CUST-000',
    name: 'Walk-in Customer',
    category: 'Customer',
    roles: ['Customer'],
    area: '',
    phone: '',
    guarantor: '',
    limitAmount: 0,
    openDr: 0,
    openCr: 0,
    lastTally: '',
    isSystem: true,
  },
  {
    id: 'acc_expenses',
    code: 'EXP-001',
    name: 'Shop Expenses',
    category: 'Other',
    roles: ['Other'],
    area: '',
    phone: '',
    guarantor: '',
    limitAmount: 0,
    openDr: 0,
    openCr: 0,
    lastTally: '',
    isSystem: false,
  },
];

const DEFAULT_STORES: Store[] = [
  { id: 'store_shop', name: 'Shop', code: 'SHOP', isActive: true },
  { id: 'store_godown', name: 'Godown', code: 'GDN', isActive: true },
];

let seedPromiseByNs: Record<string, Promise<void>> = {};

async function ensureSeeded(shopId: string): Promise<void> {
  if (shopId in seedPromiseByNs) {
    return seedPromiseByNs[shopId];
  }
  const job = (async () => {
    const [stores, categories, accounts, settingsRows] = await Promise.all([
      idbList<Store>('stores', shopId),
      idbList<{ id: string; name: string }>('categories', shopId),
      idbList<Account>('accounts', shopId),
      idbList<ShopSettings & { id?: string }>('settings', shopId),
    ]);

    if (stores.length === 0) {
      await idbBulkPut(
        'stores',
        DEFAULT_STORES.map((s) => ({ id: s.id, data: { ...s }, idempotencyKey: s.id })),
        { shopId, skipCloudPush: true }
      );
    }
    if (categories.length === 0) {
      await idbBulkPut(
        'categories',
        DEFAULT_CATEGORIES.map((name) => {
          const id = `cat_${name.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`;
          return { id, data: { id, name }, idempotencyKey: id };
        }),
        { shopId, skipCloudPush: true }
      );
    }
    if (accounts.length === 0) {
      await idbBulkPut(
        'accounts',
        DEFAULT_SYSTEM_ACCOUNTS.map((a) => ({ id: a.id, data: { ...a }, idempotencyKey: a.id })),
        { shopId, skipCloudPush: true }
      );
    }
    if (settingsRows.length === 0) {
      const def = buildDefaultShopSettings(shopId);
      await idbPut('settings', 'primary', { ...def, seq: 1 }, { shopId, skipCloudPush: true });
    }
    const areas = await idbGetCacheKey<string[]>('areas', shopId);
    if (!areas) await idbSetCacheKey('areas', DEFAULT_AREAS, shopId);
    const policies = await idbGetCacheKey<Policy[]>('policies', shopId);
    if (!policies) await idbSetCacheKey('policies', DEFAULT_POLICIES, shopId);
    await syncUsersToOfflineDb();
  })();
  seedPromiseByNs[shopId] = job;
  try {
    await job;
  } finally {
    delete seedPromiseByNs[shopId];
  }
}

async function getShopSettingsRecord(shopId: string): Promise<ShopSettings> {
  const row = await idbGet<ShopSettings>('settings', 'primary', shopId);
  if (row) {
    return {
      ...buildDefaultShopSettings(shopId),
      ...row,
      workingDate: row.workingDate || todayYmd(),
      seq: Number(row.seq || 1),
    };
  }
  return { ...buildDefaultShopSettings(shopId), seq: 1 };
}

async function nextVoucherNo(prefix: string, shopId: string): Promise<string> {
  const settings = await getShopSettingsRecord(shopId);
  const seq = Number(settings.seq || 0) + 1;
  await idbPut('settings', 'primary', { ...settings, seq }, { shopId, idempotencyKey: 'primary' });
  return `${prefix}-${String(seq).padStart(4, '0')}`;
}

async function writeAudit(moduleName: string, voucher: string, action: string, details: string, shopId: string): Promise<void> {
  const ts = nowIso();
  const idNum = Date.now() + Math.floor(Math.random() * 100);
  const id = `aud_${idNum}`;
  await idbPut(
    'audit_logs',
    id,
    { id, numId: idNum, ts, userName: currentActorName(), module: moduleName, voucher, action, details },
    { shopId, idempotencyKey: id, updatedAt: ts, skipCloudPush: true }
  );
}

async function getStockMovements(shopId: string): Promise<StockMovement[]> {
  return (await idbGetCacheKey<StockMovement[]>('stock_movements', shopId)) || [];
}

async function appendStockMovement(m: Omit<StockMovement, 'id' | 'createdAt' | 'createdBy'>, shopId: string): Promise<void> {
  const list = await getStockMovements(shopId);
  list.unshift({
    ...m,
    id: generateOfflineId('mov'),
    createdBy: currentActorName(),
    createdAt: nowIso(),
  });
  await idbSetCacheKey('stock_movements', list.slice(0, 1000), shopId);
}

async function getKhataSettings(shopId: string): Promise<KhataSettings> {
  const stored = await idbGetCacheKey<KhataSettings>('khata_settings', shopId);
  return stored || { hardBlockOverdue: false, overdueGraceDays: 0 };
}

function getAccountRoles(a: Account): AccountRole[] {
  if (Array.isArray(a.roles) && a.roles.length > 0) return a.roles;
  if (a.category === 'Bank') return ['Banking'];
  if (a.category === 'Cash') return ['Cash'];
  if (a.category === 'Supplier') return ['Supplier'];
  if (a.category === 'Other') return ['Other'];
  return ['Customer'];
}

function normalizeVoucherRecord(raw: Record<string, unknown>): Transaction {
  return {
    ...(raw as unknown as Transaction),
    id: String(raw.id || ''),
    voucherNo: String(raw.voucherNo ?? raw.voucher_no ?? raw.id ?? ''),
    type: (raw.type || 'Sales') as TransactionType,
    date: String(raw.date || todayYmd()),
    accountId: String(raw.accountId ?? raw.account_id ?? ''),
    counterId: (raw.counterId ?? raw.counter_id ?? null) as string | null,
    policy: String(raw.policy || ''),
    refPolicy: String(raw.refPolicy ?? raw.ref_policy ?? ''),
    prNo: String(raw.prNo ?? raw.pr_no ?? ''),
    remarks: String(raw.remarks || ''),
    cashReceived: pkr(raw.cashReceived ?? raw.cash_received),
    debit: pkr(raw.debit),
    credit: pkr(raw.credit),
    laborCost: pkr(raw.laborCost ?? raw.labor_cost),
    freightCost: pkr(raw.freightCost ?? raw.freight_cost),
    promiseDate: String(raw.promiseDate ?? raw.promise_date ?? ''),
    isLocked: Boolean(raw.isLocked ?? raw.is_locked ?? false),
    refVoucherNo: String(raw.refVoucherNo ?? raw.ref_voucher_no ?? ''),
    createdBy: String(raw.createdBy ?? raw.created_by ?? 'OWNER'),
    items: Array.isArray(raw.items) ? (raw.items as TransactionItem[]) : [],
    createdAt: String(raw.createdAt ?? raw.updatedAt ?? nowIso()),
  };
}

/**
 * Computes canonical running balance for every account:
 *   balance = (openDr - openCr) + sum(tx.debit - tx.credit for account)
 *                                + sum(counter impact for Cash/Bank counterId)
 * Positive balance = Dr (receivable / cash in hand / bank / expense).
 * Negative balance = Cr (payable).
 */
function computeAccountBalances(
  accounts: Account[],
  vouchers: Transaction[],
  expenses: ExpenseRecord[]
): Map<string, number> {
  const balances = new Map<string, number>();
  for (const a of accounts) {
    balances.set(a.id, pkr(a.openDr) - pkr(a.openCr));
  }

  for (const tx of vouchers) {
    if (tx.accountId && balances.has(tx.accountId)) {
      balances.set(tx.accountId, pkr(balances.get(tx.accountId)) + pkr(tx.debit) - pkr(tx.credit));
    }
    if (tx.counterId && tx.counterId !== tx.accountId && balances.has(tx.counterId)) {
      const cashFlow = pkr(tx.cashReceived);
      if (tx.type === 'Sales' || tx.type === 'Cash Receipt' || tx.type === 'Bank Receipt' || tx.type === 'Online Banking') {
        const amt = tx.type === 'Sales' ? cashFlow : Math.max(cashFlow, pkr(tx.credit));
        balances.set(tx.counterId, pkr(balances.get(tx.counterId)) + amt);
      } else if (tx.type === 'Purchase' || tx.type === 'Cash Payment' || tx.type === 'Bank Payment') {
        const amt = tx.type === 'Purchase' ? cashFlow : Math.max(cashFlow, pkr(tx.debit));
        balances.set(tx.counterId, pkr(balances.get(tx.counterId)) - amt);
      } else if (tx.type === 'Sales Return') {
        balances.set(tx.counterId, pkr(balances.get(tx.counterId)) - cashFlow);
      } else if (tx.type === 'Purchase Return') {
        balances.set(tx.counterId, pkr(balances.get(tx.counterId)) + cashFlow);
      }
    }
  }

  // Expenses affect Cash/Bank counter and EXP-001 account if not already posted as a voucher
  const voucherNos = new Set(vouchers.map((v) => v.voucherNo));
  for (const exp of expenses) {
    if (voucherNos.has(exp.voucherNo)) continue;
    const amt = pkr(exp.amount);
    if (exp.counterId && balances.has(exp.counterId)) {
      balances.set(exp.counterId, pkr(balances.get(exp.counterId)) - amt);
    }
    if (balances.has('acc_expenses')) {
      balances.set('acc_expenses', pkr(balances.get('acc_expenses')) + amt);
    }
  }

  return balances;
}

function enrichProductsWithStock(products: Product[], batches: Batch[], workingDate: string): Product[] {
  return products.map((prod) => {
    const storeQtys: Record<string, number> = {};
    let shopQty = 0;
    let godownQty = 0;
    let totalQty = 0;
    for (const b of batches) {
      if (b.productId !== prod.id || b.qty <= 0) continue;
      if (b.expiry && daysLeft(workingDate, b.expiry) < 0) continue;
      const q = pkr(b.qty);
      storeQtys[b.store] = (storeQtys[b.store] || 0) + q;
      if (b.store === 'Shop') shopQty += q;
      else if (b.store === 'Godown') godownQty += q;
      totalQty += q;
    }
    return { ...prod, storeQtys, shopQty, godownQty, totalQty };
  });
}

function enrichAccountsWithBalances(accounts: Account[], vouchers: Transaction[], expenses: ExpenseRecord[]): Account[] {
  const bals = computeAccountBalances(accounts, vouchers, expenses);
  return accounts.map((a) => ({
    ...a,
    roles: getAccountRoles(a),
    balance: pkr(bals.get(a.id)),
  }));
}

async function loadState(shopId: string) {
  await ensureSeeded(shopId);
  const [settings, stores, catRows, productsRaw, batchesRaw, accountsRaw, vouchersRaw, expensesRaw] =
    await Promise.all([
      getShopSettingsRecord(shopId),
      idbList<Store>('stores', shopId),
      idbList<{ id: string; name: string }>('categories', shopId),
      idbList<Product>('products', shopId),
      idbList<Batch>('batches', shopId),
      idbList<Account>('accounts', shopId),
      idbList<Record<string, unknown>>('vouchers', shopId),
      idbList<ExpenseRecord>('expenses', shopId),
    ]);

  const areas = (await idbGetCacheKey<string[]>('areas', shopId)) || DEFAULT_AREAS;
  const policies = (await idbGetCacheKey<Policy[]>('policies', shopId)) || DEFAULT_POLICIES;
  const heldOrders = (await idbGetCacheKey<HeldOrder[]>('held_orders', shopId)) || [];
  const vouchers = vouchersRaw.map(normalizeVoucherRecord).sort((a, b) => (b.date + (b.createdAt || '')).localeCompare(a.date + (a.createdAt || '')));
  const products = enrichProductsWithStock(productsRaw, batchesRaw, settings.workingDate);
  const accounts = enrichAccountsWithBalances(accountsRaw, vouchers, expensesRaw);
  const categories = catRows.map((c) => c.name || String(c.id)).filter(Boolean);

  return {
    settings,
    stores,
    categories: categories.length ? categories : DEFAULT_CATEGORIES,
    areas,
    policies,
    products,
    productsRaw,
    batches: batchesRaw,
    accounts,
    accountsRaw,
    vouchers,
    expenses: expensesRaw,
    heldOrders,
  };
}

function buildPartnerLedger(
  account: Account,
  vouchers: Transaction[],
  expenses: ExpenseRecord[],
  from: string,
  to: string,
  workingDate: string
) {
  const cleanFrom = from || '2000-01-01';
  const cleanTo = to || '2099-12-31';

  const relevant: Array<{
    txId?: string;
    voucherNo: string;
    date: string;
    type: string;
    policy: string;
    refPolicy: string;
    refVoucherNo: string;
    prNo: string;
    remarks: string;
    product: string;
    qty: number;
    rate: number;
    discPct: number;
    discAmount: number;
    debit: number;
    credit: number;
    promiseDate: string;
    cashReceived: number;
    isLocked: boolean;
    createdBy: string;
    entryKind: 'tx' | 'counter';
  }> = [];

  for (const tx of vouchers) {
    if (tx.accountId === account.id) {
      const firstItem = tx.items?.[0];
      relevant.push({
        txId: tx.id,
        voucherNo: tx.voucherNo,
        date: tx.date,
        type: tx.type,
        policy: tx.policy || '',
        refPolicy: tx.refPolicy || '',
        refVoucherNo: tx.refVoucherNo || '',
        prNo: tx.prNo || '',
        remarks: tx.remarks || '',
        product: tx.items && tx.items.length > 0 ? tx.items.map((i) => `${i.name} x${i.qty}`).join(', ') : '',
        qty: firstItem ? Number(firstItem.qty || 0) : 0,
        rate: firstItem ? pkr(firstItem.rate) : 0,
        discPct: firstItem ? Number(firstItem.discPct || 0) : 0,
        discAmount: 0,
        debit: pkr(tx.debit),
        credit: pkr(tx.credit),
        promiseDate: tx.promiseDate || '',
        cashReceived: pkr(tx.cashReceived),
        isLocked: Boolean(tx.isLocked),
        createdBy: tx.createdBy || '',
        entryKind: 'tx',
      });
    } else if (tx.counterId === account.id) {
      const cashFlow = pkr(tx.cashReceived);
      let d = 0;
      let c = 0;
      if (tx.type === 'Sales' || tx.type === 'Cash Receipt' || tx.type === 'Bank Receipt' || tx.type === 'Online Banking') {
        d = tx.type === 'Sales' ? cashFlow : Math.max(cashFlow, pkr(tx.credit));
      } else if (tx.type === 'Purchase' || tx.type === 'Cash Payment' || tx.type === 'Bank Payment') {
        c = tx.type === 'Purchase' ? cashFlow : Math.max(cashFlow, pkr(tx.debit));
      } else if (tx.type === 'Sales Return') {
        c = cashFlow;
      } else if (tx.type === 'Purchase Return') {
        d = cashFlow;
      }
      if (d > 0 || c > 0) {
        relevant.push({
          txId: tx.id,
          voucherNo: tx.voucherNo,
          date: tx.date,
          type: tx.type,
          policy: tx.policy || '',
          refPolicy: tx.refPolicy || '',
          refVoucherNo: tx.refVoucherNo || '',
          prNo: tx.prNo || '',
          remarks: tx.remarks || `${tx.type} counter entry`,
          product: '',
          qty: 0,
          rate: 0,
          discPct: 0,
          discAmount: 0,
          debit: d,
          credit: c,
          promiseDate: '',
          cashReceived: cashFlow,
          isLocked: Boolean(tx.isLocked),
          createdBy: tx.createdBy || '',
          entryKind: 'counter',
        });
      }
    }
  }

  const voucherNos = new Set(vouchers.map((v) => v.voucherNo));
  for (const exp of expenses) {
    if (voucherNos.has(exp.voucherNo)) continue;
    if (exp.counterId === account.id) {
      relevant.push({
        txId: exp.id,
        voucherNo: exp.voucherNo,
        date: exp.date,
        type: 'Cash Payment',
        policy: '',
        refPolicy: '',
        refVoucherNo: '',
        prNo: exp.reference || '',
        remarks: `Expense: ${exp.category}${exp.notes ? ` — ${exp.notes}` : ''}`,
        product: '',
        qty: 0,
        rate: 0,
        discPct: 0,
        discAmount: 0,
        debit: 0,
        credit: pkr(exp.amount),
        promiseDate: '',
        cashReceived: pkr(exp.amount),
        isLocked: false,
        createdBy: exp.createdBy || '',
        entryKind: 'counter',
      });
    } else if (account.id === 'acc_expenses') {
      relevant.push({
        txId: exp.id,
        voucherNo: exp.voucherNo,
        date: exp.date,
        type: 'Manual Entry',
        policy: '',
        refPolicy: '',
        refVoucherNo: '',
        prNo: exp.reference || '',
        remarks: `${exp.category}${exp.notes ? ` — ${exp.notes}` : ''}`,
        product: '',
        qty: 0,
        rate: 0,
        discPct: 0,
        discAmount: 0,
        debit: pkr(exp.amount),
        credit: 0,
        promiseDate: '',
        cashReceived: 0,
        isLocked: false,
        createdBy: exp.createdBy || '',
        entryKind: 'tx',
      });
    }
  }

  relevant.sort((a, b) => a.date.localeCompare(b.date) || a.voucherNo.localeCompare(b.voucherNo));

  let openingBalance = pkr(account.openDr) - pkr(account.openCr);
  let periodDebit = 0;
  let periodCredit = 0;
  const rows: LedgerRow[] = [];
  const bills: KhataBillRow[] = [];
  let running = openingBalance;
  let totalSales = 0;
  let totalCollected = 0;
  let totalPurchases = 0;
  let totalPaid = 0;
  let totalReturns = 0;
  let earliestOverduePromise: string | null = null;
  let overdueDays = 0;

  for (const r of relevant) {
    if (r.date < cleanFrom) {
      openingBalance += r.debit - r.credit;
      running = openingBalance;
      continue;
    }
    if (r.date > cleanTo) continue;
    running += r.debit - r.credit;
    periodDebit += r.debit;
    periodCredit += r.credit;
    rows.push({
      txId: r.txId,
      txItemId: null,
      entryKind: r.entryKind,
      voucherNo: r.voucherNo,
      date: r.date,
      type: r.type,
      policy: r.policy,
      refPolicy: r.refPolicy,
      refVoucherNo: r.refVoucherNo,
      prNo: r.prNo,
      remarks: r.remarks,
      product: r.product,
      qty: r.qty,
      rate: r.rate,
      discPct: r.discPct,
      discAmount: r.discAmount,
      tax: 0,
      debit: r.debit,
      credit: r.credit,
      balance: running,
      isLocked: r.isLocked,
      createdBy: r.createdBy,
    });

    if (r.entryKind === 'tx') {
      if (r.type === 'Sales') {
        totalSales += r.debit;
        totalCollected += r.cashReceived;
      } else if (r.type === 'Purchase') {
        totalPurchases += r.credit;
        totalPaid += r.cashReceived;
      } else if (r.type === 'Sales Return' || r.type === 'Purchase Return') {
        totalReturns += Math.max(r.debit, r.credit);
      } else if (r.type === 'Cash Receipt' || r.type === 'Bank Receipt' || r.type === 'Online Banking') {
        totalCollected += r.credit;
      } else if (r.type === 'Cash Payment' || r.type === 'Bank Payment') {
        totalPaid += r.debit;
      }

      if (r.type === 'Sales' || r.type === 'Purchase') {
        const total = Math.max(r.debit, r.credit);
        const creditAmount = Math.max(0, total - r.cashReceived);
        const dLeft = r.promiseDate ? daysLeft(workingDate, r.promiseDate) : 0;
        const billOverdue = Boolean(creditAmount > 0 && r.promiseDate && dLeft < 0);
        if (billOverdue) {
          const daysPast = Math.abs(dLeft);
          if (daysPast > overdueDays) overdueDays = daysPast;
          if (!earliestOverduePromise || r.promiseDate < earliestOverduePromise) {
            earliestOverduePromise = r.promiseDate;
          }
        }
        bills.push({
          voucherNo: r.voucherNo,
          type: r.type,
          date: r.date,
          promiseDate: r.promiseDate,
          total,
          cashReceived: r.cashReceived,
          creditAmount,
          remarks: r.remarks,
          isOverdue: billOverdue,
          overdueDays: billOverdue ? Math.abs(dLeft) : 0,
        });
      }
    }
  }

  const canonicalBalance = running;
  const side = (b: number) => (b === 0 ? 'Settled' : b > 0 ? 'Dr' : 'Cr');
  const limitAmt = pkr(account.limitAmount);
  const creditUsedPct = limitAmt > 0 ? Math.min(999, Math.round((Math.max(0, canonicalBalance) / limitAmt) * 100)) : 0;

  return {
    account: { ...account, balance: canonicalBalance },
    from: cleanFrom,
    to: cleanTo,
    normalSide: getAccountRoles(account).includes('Supplier') && !getAccountRoles(account).includes('Customer') ? 'Cr' : 'Dr',
    openingBalance,
    openingSide: side(openingBalance),
    periodDebit,
    periodCredit,
    closingBalance: canonicalBalance,
    closingSide: side(canonicalBalance),
    canonicalBalance,
    consistent: true,
    isOverdue: overdueDays > 0 && canonicalBalance > 0,
    overdueDays,
    earliestOverduePromise,
    bills,
    summaryStats: {
      totalSales,
      totalCollected,
      totalPurchases,
      totalPaid,
      totalReturns,
      creditUsedPct,
    },
    rows,
  };
}

function buildPublicCatalog(state: Awaited<ReturnType<typeof loadState>>): PublicCatalogResponse {
  const { seq: _seq, ...shopWithoutSeq } = state.settings;
  const session = readLicenseSession();
  const license: LicenseState | undefined = session
    ? {
        mode: session.mode === 'licensed' ? 'licensed' : 'trial_7d',
        trialStartedAt: session.lastVerifiedAt || nowIso(),
        expiresAt: session.expiresAt,
        lastSeenAt: nowIso(),
        clockTampered: false,
        maintenanceLocked: false,
        blocked: false,
        blockReason: 'none',
        daysRemaining: Math.max(0, daysLeft(todayYmd(), (session.expiresAt || '2099-12-31').slice(0, 10))),
        licenseKey: session.licenseKey,
        shopName: session.shopName,
        remoteStatus: session.status,
      }
    : undefined;

  return {
    shop: shopWithoutSeq,
    stores: state.stores,
    categories: state.categories,
    areas: state.areas,
    policies: state.policies,
    products: state.products,
    batches: state.batches,
    roleCards: getCachedRoleCards(),
    ...(license ? { license } : {}),
  };
}

function buildLicenseState(): LicenseState {
  const session = readLicenseSession();
  const exp = session?.expiresAt || '2099-12-31T23:59:59.000Z';
  return {
    mode: session?.mode === 'licensed' ? 'licensed' : 'trial_7d',
    trialStartedAt: session?.lastVerifiedAt || nowIso(),
    expiresAt: exp,
    lastSeenAt: nowIso(),
    clockTampered: false,
    maintenanceLocked: false,
    blocked: false,
    blockReason: 'none',
    daysRemaining: Math.max(0, daysLeft(todayYmd(), exp.slice(0, 10))),
    licenseKey: session?.licenseKey,
    shopName: session?.shopName,
    remoteStatus: session?.status || 'active',
  };
}

function buildStorageSummary(state: Awaited<ReturnType<typeof loadState>>) {
  let bytes = 0;
  try {
    bytes = JSON.stringify({
      products: state.productsRaw,
      batches: state.batches,
      accounts: state.accountsRaw,
      vouchers: state.vouchers,
      expenses: state.expenses,
    }).length;
  } catch {
    bytes = 0;
  }
  const quotaMb = 50;
  const totalUsedMb = Number((bytes / (1024 * 1024)).toFixed(3));
  return {
    dbBytes: bytes,
    walBytes: 0,
    logoBytes: (state.settings.logoDataUrl || '').length,
    auditBytes: 0,
    txBytes: JSON.stringify(state.vouchers).length,
    totalUsedBytes: bytes,
    totalUsedMb,
    quotaMb,
    percentUsed: Math.min(100, Number(((totalUsedMb / quotaMb) * 100).toFixed(2))),
    enforceHardLimit: false,
    isExceeded: false,
    appStatus: state.settings.appStatus || 'Active',
  };
}

/**
 * Routes any `/api/*` call through local IndexedDB (`offlineDb.ts`) with
 * automatic bidirectional push to Client Firebase when active.
 * Every mutation commits to IndexedDB BEFORE returning a response.
 */
export async function routeLocalApiRequest<T = unknown>(
  rawUrl: string,
  options: RequestInit = {},
  idempotencyKeyHeader?: string
): Promise<T> {
  const shopId = resolveActiveShopNamespace();
  const method = (options.method || 'GET').toUpperCase();
  const { path, params } = parseUrl(rawUrl);
  const body = parseBody(options);
  const idemKey =
    (idempotencyKeyHeader && idempotencyKeyHeader.trim()) ||
    (typeof body.idempotencyKey === 'string' && body.idempotencyKey.trim()) ||
    '';

  await ensureSeeded(shopId);

  // ------------------ AUTH ------------------
  if (path === '/api/auth/login' && method === 'POST') {
    const username = String(body.username || '');
    const pin = String(body.pin || '');
    const session = readLicenseSession();
    const res = await verifyOfflinePinLogin(username, pin, session?.initialOwner);
    if (res.status === 'invalid') {
      throw new LocalRouterError(401, 'Invalid Staff ID / username or PIN.');
    }
    if (res.status === 'no_cache') {
      throw new LocalRouterError(
        401,
        'No offline credentials cached yet. Activate a license with Initial Owner Setup.'
      );
    }
    await cacheAuthenticatedStaffPin(res.user, pin);
    saveOfflineAuthSession(res.user);
    await syncUsersToOfflineDb();
    // Trigger background pull so products/bills from Windows appear immediately on sign-in
    if (session?.cloudSyncEnabled && isClientFirebaseActive()) {
      void pullAllCollectionsFromCloud(session);
      void flushSyncOutbox(session);
    }
    return {
      token: `local_${generateOfflineId('tok')}`,
      user: res.user,
      expiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
    } as T;
  }

  if (path === '/api/auth/me' && method === 'GET') {
    const user = readOfflineAuthSession();
    if (!user) throw new LocalRouterError(401, 'Not signed in.');
    return { user } as T;
  }

  if (path === '/api/auth/logout' && method === 'POST') {
    clearOfflineAuthSession();
    return { ok: true } as T;
  }

  if (path === '/api/auth/verify-owner-pin' && method === 'POST') {
    const res = await verifyAnyOfflineOwnerPin(String(body.pin || ''));
    if (!res.ok) throw new LocalRouterError(403, 'Invalid Owner PIN.');
    return res as T;
  }

  // ------------------ CATALOG & BOOTSTRAP ------------------
  if (path === '/api/catalog/public' && method === 'GET') {
    const state = await loadState(shopId);
    return buildPublicCatalog(state) as T;
  }

  if (path === '/api/bootstrap' && method === 'GET') {
    const user = readOfflineAuthSession();
    if (!user) throw new LocalRouterError(401, 'Authentication required.');
    const state = await loadState(shopId);
    const pub = buildPublicCatalog(state);
    const auditRows = await idbList<AuditLog & { numId?: number }>('audit_logs', shopId);
    const auditLogs: AuditLog[] = auditRows
      .sort((a, b) => (b.ts || '').localeCompare(a.ts || ''))
      .slice(0, 200)
      .map((r, i) => ({
        id: Number(r.numId || i + 1),
        ts: r.ts || '',
        userName: r.userName || '',
        module: r.module || '',
        voucher: r.voucher || '',
        action: r.action || '',
        details: r.details || '',
      }));
    const stockMovements = await getStockMovements(shopId);
    const creditOverrides = (await idbGetCacheKey<CreditOverrideLog[]>('credit_overrides', shopId)) || [];
    const khataSettings = await getKhataSettings(shopId);

    const bootstrap: BootstrapResponse = {
      ...pub,
      user,
      accounts: state.accounts,
      heldOrders: state.heldOrders,
      transactions: state.vouchers,
      auditLogs,
      stockMovements,
      creditOverrides,
      khataSettings,
      canSeeOwnerDashboard: user.role === 'Owner' || Boolean(user.perms.dashboard),
      canSeePurchaseRates: user.role === 'Owner' || Boolean(user.perms.purchaseRate || user.perms.view_purchase_rates),
    };
    return bootstrap as T;
  }

  // ------------------ STORES ------------------
  if (path === '/api/stores' && method === 'POST') {
    const name = String(body.name || '').trim();
    if (!name) throw new LocalRouterError(400, 'Store name is required.');
    const id = generateOfflineId('store');
    const code = String(body.code || name.slice(0, 4)).trim().toUpperCase();
    const store: Store = { id, name, code, isActive: true, createdAt: nowIso() };
    await idbPut('stores', id, store as unknown as Record<string, unknown>, { shopId, idempotencyKey: idemKey || id });
    const stores = await idbList<Store>('stores', shopId);
    return { store, stores } as T;
  }

  const storeToggleMatch = path.match(/^\/api\/stores\/([^/]+)\/toggle-active$/);
  if (storeToggleMatch && method === 'POST') {
    const id = decodeURIComponent(storeToggleMatch[1]);
    const existing = await idbGet<Store>('stores', id, shopId);
    if (!existing) throw new LocalRouterError(404, 'Store not found.');
    const isActive = !existing.isActive;
    await idbPut('stores', id, { ...existing, isActive }, { shopId, idempotencyKey: id });
    const stores = await idbList<Store>('stores', shopId);
    return { ok: true, isActive, stores } as T;
  }

  const storeIdMatch = path.match(/^\/api\/stores\/([^/]+)$/);
  if (storeIdMatch && method === 'PUT') {
    const id = decodeURIComponent(storeIdMatch[1]);
    const existing = await idbGet<Store>('stores', id, shopId);
    if (!existing) throw new LocalRouterError(404, 'Store not found.');
    const updated: Store = {
      ...existing,
      name: String(body.name || existing.name).trim(),
      code: body.code !== undefined ? String(body.code).trim().toUpperCase() : existing.code,
      isActive: body.isActive !== undefined ? Boolean(body.isActive) : existing.isActive,
    };
    await idbPut('stores', id, updated as unknown as Record<string, unknown>, { shopId, idempotencyKey: id });
    const stores = await idbList<Store>('stores', shopId);
    return { stores } as T;
  }

  // ------------------ CATEGORIES ------------------
  if (path === '/api/categories' && method === 'POST') {
    const name = String(body.name || '').trim();
    if (!name) throw new LocalRouterError(400, 'Category name is required.');
    const id = `cat_${name.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`;
    await idbPut('categories', id, { id, name }, { shopId, idempotencyKey: id });
    const rows = await idbList<{ id: string; name: string }>('categories', shopId);
    return { categories: rows.map((r) => r.name) } as T;
  }

  const catDelMatch = path.match(/^\/api\/categories\/([^/]+)$/);
  if (catDelMatch && method === 'DELETE') {
    const name = decodeURIComponent(catDelMatch[1]);
    const rows = await idbList<{ id: string; name: string }>('categories', shopId);
    const match = rows.find((r) => r.name.toLowerCase() === name.toLowerCase() || r.id === name);
    if (match) await idbDelete('categories', match.id, { shopId });
    const next = await idbList<{ id: string; name: string }>('categories', shopId);
    return { categories: next.map((r) => r.name) } as T;
  }

  // ------------------ AREAS / POLICIES ------------------
  if (path === '/api/areas' && method === 'POST') {
    const name = String(body.name || '').trim();
    if (!name) throw new LocalRouterError(400, 'Area name is required.');
    const areas = (await idbGetCacheKey<string[]>('areas', shopId)) || [...DEFAULT_AREAS];
    if (!areas.some((a) => a.toLowerCase() === name.toLowerCase())) areas.push(name);
    await idbSetCacheKey('areas', areas, shopId);
    return { areas } as T;
  }

  const areaDelMatch = path.match(/^\/api\/areas\/([^/]+)$/);
  if (areaDelMatch && method === 'DELETE') {
    const name = decodeURIComponent(areaDelMatch[1]);
    const areas = ((await idbGetCacheKey<string[]>('areas', shopId)) || [...DEFAULT_AREAS]).filter(
      (a) => a.toLowerCase() !== name.toLowerCase()
    );
    await idbSetCacheKey('areas', areas, shopId);
    return { areas } as T;
  }

  if (path === '/api/policies' && method === 'POST') {
    const policies = (await idbGetCacheKey<Policy[]>('policies', shopId)) || [...DEFAULT_POLICIES];
    const code = String(body.code || '').trim().toUpperCase();
    if (!code) throw new LocalRouterError(400, 'Policy code is required.');
    const next: Policy = {
      code,
      name: String(body.name || code).trim(),
      type: String(body.type || 'Cash'),
      ref: String(body.ref || ''),
      disc: Number(body.disc || 0) || 0,
    };
    const idx = policies.findIndex((p) => p.code === code);
    if (idx >= 0) policies[idx] = next;
    else policies.push(next);
    await idbSetCacheKey('policies', policies, shopId);
    return { policies } as T;
  }

  const polIdMatch = path.match(/^\/api\/policies\/([^/]+)$/);
  if (polIdMatch && method === 'PUT') {
    const code = decodeURIComponent(polIdMatch[1]).toUpperCase();
    const policies = (await idbGetCacheKey<Policy[]>('policies', shopId)) || [...DEFAULT_POLICIES];
    const idx = policies.findIndex((p) => p.code === code);
    if (idx < 0) throw new LocalRouterError(404, 'Policy not found.');
    policies[idx] = {
      ...policies[idx],
      ...(body.name !== undefined ? { name: String(body.name) } : {}),
      ...(body.type !== undefined ? { type: String(body.type) } : {}),
      ...(body.ref !== undefined ? { ref: String(body.ref) } : {}),
      ...(body.disc !== undefined ? { disc: Number(body.disc) || 0 } : {}),
    };
    await idbSetCacheKey('policies', policies, shopId);
    return { policies } as T;
  }
  if (polIdMatch && method === 'DELETE') {
    const code = decodeURIComponent(polIdMatch[1]).toUpperCase();
    const policies = ((await idbGetCacheKey<Policy[]>('policies', shopId)) || [...DEFAULT_POLICIES]).filter(
      (p) => p.code !== code
    );
    await idbSetCacheKey('policies', policies, shopId);
    return { policies } as T;
  }

  // ------------------ PRODUCTS & BATCHES ------------------
  if (path === '/api/products' && method === 'POST') {
    if (idemKey) {
      const dup = await idbGetByIdempotencyKey<Product>('products', idemKey, shopId);
      if (dup) return { id: dup.id, name: dup.name } as T;
    }
    const name = String(body.name || '').trim();
    if (!name) throw new LocalRouterError(400, 'Product name is required.');
    const id = generateOfflineId('prd');
    const prod: Product = {
      id,
      name,
      groupName: String(body.groupName || ''),
      category: String(body.category || 'General'),
      company: String(body.company || ''),
      pack: String(body.pack || ''),
      unitsPerCarton: Math.max(1, pkr(body.unitsPerCarton || 1)),
      salePrice: pkr(body.salePrice),
      purchasePrice: pkr(body.purchasePrice),
      minStock: pkr(body.minStock),
      supplierReturnEnabled: body.supplierReturnEnabled !== false,
    };
    await idbPut('products', id, prod as unknown as Record<string, unknown>, { shopId, idempotencyKey: idemKey || id });
    if (body.batchNo && Number(body.qty || 0) > 0) {
      const bId = generateOfflineId('bat');
      const batch: Batch = {
        id: bId,
        productId: id,
        batchNo: String(body.batchNo),
        store: String(body.store || 'Shop'),
        expiry: String(body.expiry || ''),
        qty: pkr(body.qty),
        packType: body.packType === 'Carton' ? 'Carton' : 'Loose',
        parentBatchId: null,
      };
      await idbPut('batches', bId, batch as unknown as Record<string, unknown>, { shopId, idempotencyKey: bId });
    }
    await writeAudit('Inventory', id, 'CreateProduct', `Created ${name}`, shopId);
    return { id, name } as T;
  }

  const prodDelInfoMatch = path.match(/^\/api\/products\/([^/]+)\/delete-info$/);
  if (prodDelInfoMatch && method === 'GET') {
    const id = decodeURIComponent(prodDelInfoMatch[1]);
    const state = await loadState(shopId);
    const prod = state.productsRaw.find((p) => p.id === id);
    if (!prod) throw new LocalRouterError(404, 'Product not found.');
    const batches = state.batches.filter((b) => b.productId === id);
    const voucherLineCount = state.vouchers.reduce(
      (sum, v) => sum + (v.items?.filter((i) => i.productId === id).length || 0),
      0
    );
    return {
      id,
      name: prod.name,
      voucherLineCount,
      batchCount: batches.length,
      stockQty: batches.reduce((s, b) => s + pkr(b.qty), 0),
    } as T;
  }

  const prodIdMatch = path.match(/^\/api\/products\/([^/]+)$/);
  if (prodIdMatch && method === 'PATCH') {
    const id = decodeURIComponent(prodIdMatch[1]);
    const existing = await idbGet<Product>('products', id, shopId);
    if (!existing) throw new LocalRouterError(404, 'Product not found.');
    const updated: Product = {
      ...existing,
      ...(body.name !== undefined ? { name: String(body.name).trim() } : {}),
      ...(body.groupName !== undefined ? { groupName: String(body.groupName) } : {}),
      ...(body.category !== undefined ? { category: String(body.category) } : {}),
      ...(body.company !== undefined ? { company: String(body.company) } : {}),
      ...(body.pack !== undefined ? { pack: String(body.pack) } : {}),
      ...(body.unitsPerCarton !== undefined ? { unitsPerCarton: Math.max(1, pkr(body.unitsPerCarton)) } : {}),
      ...(body.salePrice !== undefined ? { salePrice: pkr(body.salePrice) } : {}),
      ...(body.purchasePrice !== undefined ? { purchasePrice: pkr(body.purchasePrice) } : {}),
      ...(body.minStock !== undefined ? { minStock: pkr(body.minStock) } : {}),
      ...(body.supplierReturnEnabled !== undefined ? { supplierReturnEnabled: Boolean(body.supplierReturnEnabled) } : {}),
    };
    await idbPut('products', id, updated as unknown as Record<string, unknown>, { shopId, idempotencyKey: id });
    await writeAudit('Inventory', id, 'UpdateProduct', `Updated ${updated.name}`, shopId);
    return { ok: true } as T;
  }
  if (prodIdMatch && method === 'DELETE') {
    const id = decodeURIComponent(prodIdMatch[1]);
    await idbDelete('products', id, { shopId });
    await writeAudit('Inventory', id, 'DeleteProduct', `Deleted product ${id}`, shopId);
    return { ok: true } as T;
  }

  if (path === '/api/batches' && method === 'POST') {
    const productId = String(body.productId || '');
    const batchNo = String(body.batchNo || '').trim();
    if (!productId || !batchNo) throw new LocalRouterError(400, 'Product and Batch No are required.');
    const id = generateOfflineId('bat');
    const batch: Batch = {
      id,
      productId,
      batchNo,
      store: String(body.store || 'Shop'),
      expiry: String(body.expiry || ''),
      qty: pkr(body.qty),
      packType: body.packType === 'Carton' ? 'Carton' : 'Loose',
      parentBatchId: null,
    };
    await idbPut('batches', id, batch as unknown as Record<string, unknown>, { shopId, idempotencyKey: idemKey || id });
    await appendStockMovement(
      {
        batchId: id,
        productId,
        movementType: 'OPENING',
        qtyDelta: batch.qty,
        store: batch.store,
        voucherNo: batchNo,
        remarks: 'Added batch stock',
      },
      shopId
    );
    return batch as T;
  }

  if (path === '/api/batches/repack' && method === 'POST') {
    const sourceBatchId = String(body.sourceBatchId || body.batchId || '');
    const cartons = Math.max(1, pkr(body.cartons || body.cartonsToConvert || 1));
    const source = await idbGet<Batch>('batches', sourceBatchId, shopId);
    if (!source) throw new LocalRouterError(404, 'Source batch not found.');
    const prod = await idbGet<Product>('products', source.productId, shopId);
    const unitsPerCarton = Math.max(1, pkr(prod?.unitsPerCarton || 1));
    const unitsMoved = cartons * unitsPerCarton;
    if (pkr(source.qty) < unitsMoved) {
      throw new LocalRouterError(400, 'Insufficient carton batch quantity to repack.');
    }
    const remainingQty = pkr(source.qty) - unitsMoved;
    await idbPut('batches', source.id, { ...source, qty: remainingQty }, { shopId, idempotencyKey: source.id });
    const looseId = generateOfflineId('bat');
    const looseBatch: Batch = {
      id: looseId,
      productId: source.productId,
      batchNo: `${source.batchNo}-L`,
      store: String(body.targetStore || source.store),
      expiry: source.expiry,
      qty: unitsMoved,
      packType: 'Loose',
      parentBatchId: source.id,
    };
    await idbPut('batches', looseId, looseBatch as unknown as Record<string, unknown>, { shopId, idempotencyKey: idemKey || looseId });
    const voucherNo = await nextVoucherNo('RPK', shopId);
    await appendStockMovement({ batchId: source.id, productId: source.productId, movementType: 'REPACK_OUT', qtyDelta: -unitsMoved, store: source.store, voucherNo, remarks: 'Repacked to loose' }, shopId);
    await appendStockMovement({ batchId: looseId, productId: source.productId, movementType: 'REPACK_IN', qtyDelta: unitsMoved, store: looseBatch.store, voucherNo, remarks: 'Repacked from carton' }, shopId);
    return {
      voucherNo,
      productName: prod?.name || source.productId,
      cartonsConverted: cartons,
      unitsMoved,
      sourceBatch: { batchNo: source.batchNo, remainingQty },
      looseBatch: { batchNo: looseBatch.batchNo, qty: looseBatch.qty },
    } as T;
  }

  if (path === '/api/batches/return-supplier' && method === 'POST') {
    const batchId = String(body.batchId || '');
    const qty = Math.max(1, pkr(body.qty));
    const batch = await idbGet<Batch>('batches', batchId, shopId);
    if (!batch) throw new LocalRouterError(404, 'Batch not found.');
    const prod = await idbGet<Product>('products', batch.productId, shopId);
    const nextQty = Math.max(0, pkr(batch.qty) - qty);
    await idbPut('batches', batch.id, { ...batch, qty: nextQty }, { shopId, idempotencyKey: batch.id });
    const voucherNo = await nextVoucherNo('EXR', shopId);
    await appendStockMovement({ batchId: batch.id, productId: batch.productId, movementType: 'EXPIRY_RETURN', qtyDelta: -qty, store: batch.store, voucherNo, remarks: String(body.remarks || 'Returned to supplier') }, shopId);
    return {
      voucherNo,
      batchNo: batch.batchNo,
      productName: prod?.name || batch.productId,
      supplierName: String(body.supplierName || 'Supplier'),
      returnedQty: qty,
      returnValue: qty * pkr(prod?.purchasePrice),
    } as T;
  }

  if (path === '/api/stock-movements' && method === 'GET') {
    return { stockMovements: await getStockMovements(shopId) } as T;
  }

  // ------------------ PURCHASES (Split Receiving + Landed Cost) ------------------
  if (path === '/api/purchases' && method === 'POST') {
    if (idemKey) {
      const dup = await idbGetByIdempotencyKey<Record<string, unknown>>('vouchers', idemKey, shopId);
      if (dup) {
        return {
          voucherNo: String(dup.voucherNo || ''),
          supplierName: String(dup.supplierName || ''),
          goodsSubtotal: pkr(dup.goodsSubtotal),
          laborCost: pkr(dup.laborCost),
          freightCost: pkr(dup.freightCost),
          grandTotal: pkr(dup.credit),
          paidAmount: pkr(dup.cashReceived),
          updatedBalance: pkr(dup.updatedBalance),
        } as T;
      }
    }
    const state = await loadState(shopId);
    const supplierId = String(body.supplierId || body.accountId || '');
    const supplier = state.accounts.find((a) => a.id === supplierId);
    if (!supplier) throw new LocalRouterError(400, 'Supplier account is required.');
    const itemsRaw = Array.isArray(body.items) ? (body.items as Array<Record<string, unknown>>) : [];
    if (itemsRaw.length === 0) throw new LocalRouterError(400, 'At least one purchase item is required.');

    const voucherNo = await nextVoucherNo('PUR', shopId);
    const laborCost = pkr(body.laborCost);
    const freightCost = pkr(body.freightCost);
    const paidAmount = pkr(body.paidAmount ?? body.cashReceived);
    const counterId = (body.counterId as string) || 'acc_cash';
    const date = String(body.date || state.settings.workingDate);
    let goodsSubtotal = 0;
    const txItems: TransactionItem[] = [];

    for (const it of itemsRaw) {
      const qty = Math.max(0, pkr(it.qty));
      const rate = pkr(it.rate ?? it.purchasePrice);
      const lineAmount = pkr(it.amount || qty * rate);
      goodsSubtotal += lineAmount;
      const productId = String(it.productId || '');
      const prod = state.productsRaw.find((p) => p.id === productId);
      const batchNo = String(it.batchNo || `B-${voucherNo}`);
      const expiry = String(it.expiry || '');

      const splits = Array.isArray(it.splits) && it.splits.length > 0
        ? (it.splits as Array<{ store: string; qty: number }>)
        : [{ store: String(it.store || 'Shop'), qty }];

      for (const sp of splits) {
        const spQty = pkr(sp.qty);
        if (spQty <= 0) continue;
        const bId = generateOfflineId('bat');
        const b: Batch = {
          id: bId,
          productId,
          batchNo,
          store: sp.store || 'Shop',
          expiry,
          qty: spQty,
          packType: it.packType === 'Carton' ? 'Carton' : 'Loose',
          parentBatchId: null,
        };
        await idbPut('batches', bId, b as unknown as Record<string, unknown>, { shopId, idempotencyKey: bId });
        await appendStockMovement({ batchId: bId, productId, movementType: 'PURCHASE', qtyDelta: spQty, store: b.store, voucherNo, remarks: `Purchased from ${supplier.name}` }, shopId);
      }

      txItems.push({
        id: generateOfflineId('vln'),
        productId,
        name: prod?.name || String(it.name || productId),
        batchNo,
        expiry,
        qty,
        rate,
        discPct: 0,
        amount: lineAmount,
      });
    }

    const grandTotal = goodsSubtotal + laborCost + freightCost;
    const prevBal = pkr(supplier.balance);
    const updatedBalance = prevBal + paidAmount - grandTotal;
    const txId = generateOfflineId('vch');
    const voucherDoc: Transaction & Record<string, unknown> = {
      id: txId,
      voucherNo,
      type: 'Purchase',
      date,
      accountId: supplier.id,
      counterId: paidAmount > 0 ? counterId : null,
      policy: String(body.policy || ''),
      refPolicy: '',
      prNo: String(body.prNo || ''),
      remarks: String(body.remarks || ''),
      cashReceived: paidAmount,
      debit: paidAmount,
      credit: grandTotal,
      laborCost,
      freightCost,
      promiseDate: String(body.promiseDate || ''),
      isLocked: false,
      refVoucherNo: '',
      createdBy: currentActorName(),
      items: txItems,
      createdAt: nowIso(),
      goodsSubtotal,
      supplierName: supplier.name,
      updatedBalance,
    };

    await idbPut('vouchers', txId, voucherDoc, { shopId, idempotencyKey: idemKey || txId });
    await idbBulkPut(
      'voucher_lines',
      txItems.map((ln) => ({ id: ln.id!, data: { ...ln, transactionId: txId, voucherNo } as Record<string, unknown>, idempotencyKey: ln.id! })),
      { shopId }
    );
    await writeAudit('Purchase', voucherNo, 'Purchase', `${supplier.name} PKR ${grandTotal}`, shopId);

    return { voucherNo, supplierName: supplier.name, goodsSubtotal, laborCost, freightCost, grandTotal, paidAmount, updatedBalance } as T;
  }

  // ------------------ POS INVOICES (FEFO Stock Deduction) ------------------
  if (path === '/api/invoices' && method === 'POST') {
    if (idemKey) {
      const dup = await idbGetByIdempotencyKey<Record<string, unknown>>('vouchers', idemKey, shopId);
      if (dup) {
        return {
          voucherNo: String(dup.voucherNo || ''),
          total: pkr(dup.debit || dup.credit),
          cashReceived: pkr(dup.cashReceived),
          updatedBalance: pkr(dup.updatedBalance),
          accountName: String(dup.accountName || ''),
          accountPhone: String(dup.accountPhone || ''),
          type: String(dup.type || 'Sales'),
        } as T;
      }
    }
    const state = await loadState(shopId);
    const type = (String(body.type || 'Sales') as TransactionType);
    const accountId = String(body.accountId || 'acc_walkin');
    const account = state.accounts.find((a) => a.id === accountId) || state.accounts[0];
    if (!account) throw new LocalRouterError(400, 'Customer/Account not found.');

    const itemsRaw = Array.isArray(body.items) ? (body.items as Array<Record<string, unknown>>) : [];
    if (itemsRaw.length === 0) throw new LocalRouterError(400, 'Cart is empty.');

    const prefix =
      type === 'Sales Return' ? 'SR' : type === 'Purchase Return' ? 'PR' : type === 'Purchase' ? 'PUR' : 'INV';
    const voucherNo = await nextVoucherNo(prefix, shopId);
    const date = String(body.date || state.settings.workingDate);
    const workingDate = state.settings.workingDate;
    const cashReceived = pkr(body.cashReceived);
    const counterId = (body.counterId as string) || 'acc_cash';

    let total = 0;
    const txItems: TransactionItem[] = [];

    for (const raw of itemsRaw) {
      const productId = String(raw.productId || '');
      const qty = Math.max(0, pkr(raw.qty));
      const rate = pkr(raw.rate);
      const discPct = Number(raw.discPct || 0) || 0;
      const amount = pkr(raw.amount !== undefined ? raw.amount : qty * rate * (1 - discPct / 100));
      total += amount;

      const prod = state.productsRaw.find((p) => p.id === productId);
      let usedBatchId = raw.batchId ? String(raw.batchId) : '';
      let usedBatchNo = String(raw.batchNo || '');
      let usedExpiry = String(raw.expiry || '');

      if (type === 'Sales' || type === 'Purchase Return') {
        // Atomic FEFO batch deduction: pick explicit batch if provided, else earliest valid expiry
        let remaining = qty;
        const candidates = state.batches
          .filter(
            (b) =>
              b.productId === productId &&
              pkr(b.qty) > 0 &&
              (type === 'Purchase Return' || !b.expiry || daysLeft(workingDate, b.expiry) >= 0)
          )
          .sort((a, b) => {
            if (usedBatchId && a.id === usedBatchId) return -1;
            if (usedBatchId && b.id === usedBatchId) return 1;
            return (a.expiry || '9999-12-31').localeCompare(b.expiry || '9999-12-31') || a.id.localeCompare(b.id);
          });

        for (const batch of candidates) {
          if (remaining <= 0) break;
          const take = Math.min(remaining, pkr(batch.qty));
          batch.qty = pkr(batch.qty) - take;
          remaining -= take;
          if (!usedBatchId) {
            usedBatchId = batch.id;
            usedBatchNo = batch.batchNo;
            usedExpiry = batch.expiry;
          }
          await idbPut('batches', batch.id, batch as unknown as Record<string, unknown>, { shopId, idempotencyKey: batch.id });
          await appendStockMovement(
            {
              batchId: batch.id,
              productId,
              movementType: type === 'Sales' ? 'SALE' : 'PURCHASE_RETURN',
              qtyDelta: -take,
              store: batch.store,
              voucherNo,
              remarks: `${type} (${account.name})`,
            },
            shopId
          );
        }
      } else if (type === 'Sales Return' || type === 'Purchase') {
        const targetBatch = usedBatchId ? state.batches.find((b) => b.id === usedBatchId) : null;
        if (targetBatch) {
          targetBatch.qty = pkr(targetBatch.qty) + qty;
          await idbPut('batches', targetBatch.id, targetBatch as unknown as Record<string, unknown>, { shopId, idempotencyKey: targetBatch.id });
          await appendStockMovement(
            {
              batchId: targetBatch.id,
              productId,
              movementType: type === 'Sales Return' ? 'SALE_RETURN' : 'PURCHASE',
              qtyDelta: qty,
              store: targetBatch.store,
              voucherNo,
              remarks: `${type} (${account.name})`,
            },
            shopId
          );
        } else {
          const bId = generateOfflineId('bat');
          const b: Batch = {
            id: bId,
            productId,
            batchNo: usedBatchNo || `RET-${voucherNo}`,
            store: 'Shop',
            expiry: usedExpiry,
            qty,
            packType: 'Loose',
            parentBatchId: null,
          };
          usedBatchId = bId;
          usedBatchNo = b.batchNo;
          await idbPut('batches', bId, b as unknown as Record<string, unknown>, { shopId, idempotencyKey: bId });
          await appendStockMovement({ batchId: bId, productId, movementType: type === 'Sales Return' ? 'SALE_RETURN' : 'PURCHASE', qtyDelta: qty, store: b.store, voucherNo, remarks: `${type} (${account.name})` }, shopId);
        }
      }

      txItems.push({
        id: generateOfflineId('vln'),
        productId,
        batchId: usedBatchId || null,
        name: prod?.name || String(raw.name || productId),
        batchNo: usedBatchNo,
        expiry: usedExpiry,
        qty,
        rate,
        discPct,
        amount,
        unitMode: raw.unitMode === 'carton' ? 'carton' : 'unit',
        packQty: Number(raw.packQty || qty),
        unitsPerCarton: Number(raw.unitsPerCarton || prod?.unitsPerCarton || 1),
      });
    }

    let debit = 0;
    let credit = 0;
    if (type === 'Sales') {
      debit = total;
      credit = cashReceived;
    } else if (type === 'Sales Return') {
      debit = cashReceived;
      credit = total;
    } else if (type === 'Purchase') {
      debit = cashReceived;
      credit = total;
    } else if (type === 'Purchase Return') {
      debit = total;
      credit = cashReceived;
    }

    const prevBalance = pkr(account.balance);
    const updatedBalance = prevBalance + debit - credit;
    const txId = generateOfflineId('vch');

    const voucherDoc: Transaction & Record<string, unknown> = {
      id: txId,
      voucherNo,
      type,
      date,
      accountId: account.id,
      counterId: cashReceived > 0 ? counterId : null,
      policy: String(body.policy || ''),
      refPolicy: String(body.refPolicy || ''),
      prNo: String(body.prNo || ''),
      remarks: String(body.remarks || ''),
      cashReceived,
      debit,
      credit,
      promiseDate: String(body.promiseDate || ''),
      isLocked: false,
      refVoucherNo: String(body.refVoucherNo || ''),
      createdBy: currentActorName(),
      items: txItems,
      createdAt: nowIso(),
      accountName: account.name,
      accountPhone: account.phone || '',
      updatedBalance,
    };

    // Commit atomically to IndexedDB BEFORE returning 200 OK
    await idbPut('vouchers', txId, voucherDoc, { shopId, idempotencyKey: idemKey || txId });
    await idbBulkPut(
      'voucher_lines',
      txItems.map((ln) => ({ id: ln.id!, data: { ...ln, transactionId: txId, voucherNo } as Record<string, unknown>, idempotencyKey: ln.id! })),
      { shopId }
    );
    await writeAudit('POS', voucherNo, type, `${account.name} PKR ${total} (Cash: ${cashReceived})`, shopId);

    return {
      voucherNo,
      total,
      cashReceived,
      updatedBalance,
      accountName: account.name,
      accountPhone: account.phone || '',
      type,
    } as T;
  }

  // ------------------ HELD ORDERS ------------------
  if (path === '/api/held-orders' && method === 'POST') {
    const heldOrders = (await idbGetCacheKey<HeldOrder[]>('held_orders', shopId)) || [];
    const id = generateOfflineId('hld');
    const createdAt = nowIso();
    heldOrders.unshift({
      id,
      accountId: String(body.accountId || 'acc_walkin'),
      policy: String(body.policy || ''),
      billMode: (body.billMode as HeldOrder['billMode']) || 'Sales',
      items: (Array.isArray(body.items) ? body.items : []) as HeldOrder['items'],
      note: String(body.note || ''),
      createdBy: currentActorName(),
      createdAt,
    });
    await idbSetCacheKey('held_orders', heldOrders, shopId);
    return { id, createdAt } as T;
  }

  const holdDelMatch = path.match(/^\/api\/held-orders\/([^/]+)$/);
  if (holdDelMatch && method === 'DELETE') {
    const id = decodeURIComponent(holdDelMatch[1]);
    const heldOrders = ((await idbGetCacheKey<HeldOrder[]>('held_orders', shopId)) || []).filter((h) => h.id !== id);
    await idbSetCacheKey('held_orders', heldOrders, shopId);
    return { ok: true } as T;
  }

  // ------------------ ACCOUNTS & KHATA ------------------
  if (path === '/api/accounts' && method === 'POST') {
    if (idemKey) {
      const dup = await idbGetByIdempotencyKey<Account>('accounts', idemKey, shopId);
      if (dup) return { id: dup.id, code: dup.code, name: dup.name } as T;
    }
    const name = String(body.name || '').trim();
    if (!name) throw new LocalRouterError(400, 'Account name is required.');
    const state = await loadState(shopId);
    const id = generateOfflineId('acc');
    const category = String(body.category || 'Customer') as AccountCategory;
    const prefix = category === 'Supplier' ? 'SUP' : category === 'Bank' ? 'BNK' : category === 'Cash' ? 'CSH' : 'CUS';
    const code = String(body.code || `${prefix}-${String(state.accountsRaw.length + 1).padStart(3, '0')}`).trim();
    const account: Account = {
      id,
      code,
      name,
      category,
      roles: Array.isArray(body.roles) ? (body.roles as AccountRole[]) : [category === 'Bank' ? 'Banking' : (category as AccountRole)],
      area: String(body.area || ''),
      phone: String(body.phone || ''),
      guarantor: String(body.guarantor || ''),
      limitAmount: pkr(body.limitAmount),
      openDr: pkr(body.openDr),
      openCr: pkr(body.openCr),
      lastTally: '',
      isSystem: false,
    };
    await idbPut('accounts', id, account as unknown as Record<string, unknown>, { shopId, idempotencyKey: idemKey || id });
    await writeAudit('Accounts', code, 'CreateAccount', `Created ${name}`, shopId);
    return { id, code, name } as T;
  }

  const accLedgerMatch = path.match(/^\/api\/(?:accounts|khata)\/([^/]+)\/ledger$/);
  if (accLedgerMatch && method === 'GET') {
    const accountId = decodeURIComponent(accLedgerMatch[1]);
    const state = await loadState(shopId);
    const acc = state.accounts.find((a) => a.id === accountId);
    if (!acc) throw new LocalRouterError(404, 'Account not found.');
    return buildPartnerLedger(
      acc,
      state.vouchers,
      state.expenses,
      params.get('from') || '2000-01-01',
      params.get('to') || '2099-12-31',
      state.settings.workingDate
    ) as T;
  }

  const accIdMatch = path.match(/^\/api\/accounts\/([^/]+)$/);
  if (accIdMatch && method === 'PUT') {
    const id = decodeURIComponent(accIdMatch[1]);
    const existing = await idbGet<Account>('accounts', id, shopId);
    if (!existing) throw new LocalRouterError(404, 'Account not found.');
    const updated: Account = {
      ...existing,
      ...(body.name !== undefined ? { name: String(body.name).trim() } : {}),
      ...(body.code !== undefined ? { code: String(body.code).trim() } : {}),
      ...(body.category !== undefined ? { category: String(body.category) as AccountCategory } : {}),
      ...(Array.isArray(body.roles) ? { roles: body.roles as AccountRole[] } : {}),
      ...(body.area !== undefined ? { area: String(body.area) } : {}),
      ...(body.phone !== undefined ? { phone: String(body.phone) } : {}),
      ...(body.guarantor !== undefined ? { guarantor: String(body.guarantor) } : {}),
      ...(body.limitAmount !== undefined ? { limitAmount: pkr(body.limitAmount) } : {}),
      ...(body.openDr !== undefined ? { openDr: pkr(body.openDr) } : {}),
      ...(body.openCr !== undefined ? { openCr: pkr(body.openCr) } : {}),
    };
    await idbPut('accounts', id, updated as unknown as Record<string, unknown>, { shopId, idempotencyKey: id });
    return { ok: true } as T;
  }
  if (accIdMatch && method === 'DELETE') {
    const id = decodeURIComponent(accIdMatch[1]);
    await idbDelete('accounts', id, { shopId });
    return { ok: true } as T;
  }

  if (path === '/api/khata/summary' && method === 'GET') {
    const state = await loadState(shopId);
    const partyType = (params.get('partyType') || 'Both') as 'Customer' | 'Supplier' | 'Both';
    const q = (params.get('q') || '').trim().toLowerCase();
    const area = params.get('area') || 'ALL';
    const from = params.get('from') || '2000-01-01';
    const to = params.get('to') || '2099-12-31';
    const overdueOnly = params.get('overdueOnly') === 'true';

    const rows: KhataSummaryRow[] = [];
    let totalReceivable = 0;
    let totalPayable = 0;
    let overdueCount = 0;
    let overdueAmount = 0;
    let periodDebit = 0;
    let periodCredit = 0;

    for (const acc of state.accounts) {
      if (acc.isSystem || isExpenseAccount(acc)) continue;
      const roles = getAccountRoles(acc);
      if (partyType === 'Customer' && !roles.includes('Customer')) continue;
      if (partyType === 'Supplier' && !roles.includes('Supplier')) continue;
      if (partyType === 'Both' && !roles.includes('Customer') && !roles.includes('Supplier')) continue;
      if (area !== 'ALL' && acc.area !== area) continue;
      if (q && !`${acc.name} ${acc.code} ${acc.phone} ${acc.area}`.toLowerCase().includes(q)) continue;

      const led = buildPartnerLedger(acc, state.vouchers, state.expenses, from, to, state.settings.workingDate);
      if (overdueOnly && !led.isOverdue) continue;

      if (led.closingBalance > 0) totalReceivable += led.closingBalance;
      else if (led.closingBalance < 0) totalPayable += Math.abs(led.closingBalance);
      if (led.isOverdue) {
        overdueCount++;
        overdueAmount += Math.max(0, led.closingBalance);
      }
      periodDebit += led.periodDebit;
      periodCredit += led.periodCredit;

      rows.push({
        ...acc,
        openingBalance: led.openingBalance,
        periodDebit: led.periodDebit,
        periodCredit: led.periodCredit,
        closingBalance: led.closingBalance,
        canonicalBalance: led.canonicalBalance,
        consistent: true,
        isOverdue: led.isOverdue,
        overdueDays: led.overdueDays,
        earliestOverduePromise: led.earliestOverduePromise,
        creditUsedPct: led.summaryStats.creditUsedPct,
        txCount: led.rows.length,
      });
    }

    return {
      workingDate: state.settings.workingDate,
      from,
      to,
      partyType,
      settings: await getKhataSettings(shopId),
      rows,
      totals: {
        totalReceivable,
        totalPayable,
        netKhata: totalReceivable - totalPayable,
        overdueCount,
        overdueAmount,
        periodDebit,
        periodCredit,
      },
    } as T;
  }

  if (path === '/api/khata/credit-check' && method === 'POST') {
    const state = await loadState(shopId);
    const acc = state.accounts.find((a) => a.id === String(body.accountId || ''));
    const newCredit = pkr(body.newCredit);
    if (!acc) throw new LocalRouterError(404, 'Account not found.');
    const curBal = pkr(acc.balance);
    const projected = curBal + newCredit;
    const limitAmt = pkr(acc.limitAmount);
    const khataSettings = await getKhataSettings(shopId);
    const limitExceeded = limitAmt > 0 && projected > limitAmt && newCredit > 0;
    const res: CreditCheckResponse = {
      allowed: !limitExceeded,
      requiresOverride: limitExceeded,
      overrideType: limitExceeded ? 'LIMIT_EXCEEDED' : null,
      blockedAnonymous: Boolean(acc.isSystem && newCredit > 0),
      reasons: limitExceeded ? [`Projected balance PKR ${projected} exceeds limit PKR ${limitAmt}`] : [],
      warnings: [],
      currentBalance: curBal,
      newCredit,
      projectedBalance: projected,
      creditLimit: limitAmt,
      isOverdue: false,
      overdueDays: 0,
      earliestOverduePromise: null,
      hardBlockOverdue: khataSettings.hardBlockOverdue,
    };
    return res as T;
  }

  if (path === '/api/khata/settings' && method === 'POST') {
    const prev = await getKhataSettings(shopId);
    const next: KhataSettings = {
      hardBlockOverdue: body.hardBlockOverdue !== undefined ? Boolean(body.hardBlockOverdue) : prev.hardBlockOverdue,
      overdueGraceDays: body.overdueGraceDays !== undefined ? pkr(body.overdueGraceDays) : prev.overdueGraceDays,
    };
    await idbSetCacheKey('khata_settings', next, shopId);
    return next as T;
  }

  // ------------------ VOUCHERS (Payments, Receipts, Reversals) ------------------
  if ((path === '/api/vouchers' || path === '/api/vouchers/payment') && method === 'POST') {
    if (idemKey) {
      const dup = await idbGetByIdempotencyKey<Record<string, unknown>>('vouchers', idemKey, shopId);
      if (dup) {
        return {
          voucherNo: String(dup.voucherNo || ''),
          updatedBalance: pkr(dup.updatedBalance),
          accountName: String(dup.accountName || ''),
        } as T;
      }
    }
    const state = await loadState(shopId);
    const account = state.accounts.find((a) => a.id === String(body.accountId || ''));
    if (!account) throw new LocalRouterError(400, 'Account not found.');
    const type = (String(body.type || 'Cash Receipt') as TransactionType);
    const amount = pkr(body.amount ?? body.debit ?? body.credit ?? body.cashReceived);
    const isReceipt = type === 'Cash Receipt' || type === 'Bank Receipt' || type === 'Online Banking';
    const debit = body.debit !== undefined ? pkr(body.debit) : isReceipt ? 0 : amount;
    const credit = body.credit !== undefined ? pkr(body.credit) : isReceipt ? amount : 0;
    const voucherNo = await nextVoucherNo(isReceipt ? 'RCV' : 'PMT', shopId);
    const txId = generateOfflineId('vch');
    const updatedBalance = pkr(account.balance) + debit - credit;

    const voucherDoc: Transaction & Record<string, unknown> = {
      id: txId,
      voucherNo,
      type,
      date: String(body.date || state.settings.workingDate),
      accountId: account.id,
      counterId: (body.counterId as string) || 'acc_cash',
      policy: String(body.policy || ''),
      refPolicy: String(body.refPolicy || ''),
      prNo: String(body.prNo || ''),
      remarks: String(body.remarks || ''),
      cashReceived: Math.max(debit, credit),
      debit,
      credit,
      promiseDate: '',
      isLocked: false,
      refVoucherNo: String(body.refVoucherNo || ''),
      createdBy: currentActorName(),
      items: [],
      createdAt: nowIso(),
      accountName: account.name,
      updatedBalance,
    };
    await idbPut('vouchers', txId, voucherDoc, { shopId, idempotencyKey: idemKey || txId });
    await writeAudit('Vouchers', voucherNo, type, `${account.name} Dr:${debit} Cr:${credit}`, shopId);
    return { voucherNo, updatedBalance, accountName: account.name } as T;
  }

  if (path === '/api/vouchers/reverse' && method === 'POST') {
    const state = await loadState(shopId);
    const account = state.accounts.find((a) => a.id === String(body.accountId || ''));
    if (!account) throw new LocalRouterError(400, 'Account not found.');
    const amount = pkr(body.amount);
    const isDebit = body.direction === 'debit';
    const debit = isDebit ? amount : 0;
    const credit = isDebit ? 0 : amount;
    const voucherNo = await nextVoucherNo('ADJ', shopId);
    const txId = generateOfflineId('vch');
    const updatedBalance = pkr(account.balance) + debit - credit;

    const voucherDoc: Transaction & Record<string, unknown> = {
      id: txId,
      voucherNo,
      type: 'Policy Adjustment',
      date: String(body.date || state.settings.workingDate),
      accountId: account.id,
      counterId: null,
      policy: String(body.policy || ''),
      refPolicy: '',
      prNo: '',
      remarks: String(body.reason || ''),
      cashReceived: 0,
      debit,
      credit,
      promiseDate: '',
      isLocked: false,
      refVoucherNo: String(body.refVoucherNo || ''),
      createdBy: currentActorName(),
      items: [],
      createdAt: nowIso(),
      accountName: account.name,
      updatedBalance,
    };
    await idbPut('vouchers', txId, voucherDoc, { shopId, idempotencyKey: idemKey || txId });
    return {
      id: txId,
      voucherNo,
      refVoucherNo: voucherDoc.refVoucherNo,
      debit,
      credit,
      updatedBalance,
      accountName: account.name,
    } as T;
  }

  if (path === '/api/ledger/cell-edit' && method === 'POST') {
    const txId = String(body.txId || '');
    const voucherNo = String(body.voucherNo || '');
    const rows = await idbList<Record<string, unknown>>('vouchers', shopId);
    const target = rows.find((r) => (txId && r.id === txId) || (voucherNo && r.voucherNo === voucherNo));
    if (!target) throw new LocalRouterError(404, 'Ledger entry not found.');
    const before = {
      date: String(target.date || ''),
      policy: String(target.policy || ''),
      prNo: String(target.prNo || ''),
      remarks: String(target.remarks || ''),
      debit: pkr(target.debit),
      credit: pkr(target.credit),
    };
    const after = {
      date: body.date !== undefined ? String(body.date) : before.date,
      policy: body.policy !== undefined ? String(body.policy) : before.policy,
      prNo: body.prNo !== undefined ? String(body.prNo) : before.prNo,
      remarks: body.remarks !== undefined ? String(body.remarks) : before.remarks,
      debit: body.debit !== undefined ? pkr(body.debit) : before.debit,
      credit: body.credit !== undefined ? pkr(body.credit) : before.credit,
    };
    await idbPut('vouchers', String(target.id), { ...target, ...after }, { shopId, idempotencyKey: String(target.id) });
    const state = await loadState(shopId);
    const acc = state.accounts.find((a) => a.id === String(body.accountId || target.accountId));
    return {
      ok: true,
      voucherNo: String(target.voucherNo || voucherNo),
      txId: String(target.id),
      txItemId: null,
      entryKind: 'tx',
      before,
      after,
      updatedBalance: pkr(acc?.balance),
      auditDetails: `Updated ${target.voucherNo}`,
    } as T;
  }

  if (path === '/api/ledger/manual-row' && method === 'POST') {
    const state = await loadState(shopId);
    const account = state.accounts.find((a) => a.id === String(body.accountId || ''));
    if (!account) throw new LocalRouterError(404, 'Account not found.');
    const voucherNo = String(body.voucherNo || '').trim() || (await nextVoucherNo('MAN', shopId));
    const txId = generateOfflineId('vch');
    const debit = pkr(body.debit);
    const credit = pkr(body.credit);
    const docData: Transaction & Record<string, unknown> = {
      id: txId,
      voucherNo,
      type: 'Manual Entry',
      date: String(body.date || state.settings.workingDate),
      accountId: account.id,
      counterId: null,
      policy: String(body.policy || ''),
      refPolicy: '',
      prNo: String(body.prNo || ''),
      remarks: String(body.remarks || ''),
      cashReceived: 0,
      debit,
      credit,
      promiseDate: '',
      isLocked: false,
      refVoucherNo: String(body.refVoucherNo || ''),
      createdBy: currentActorName(),
      items: body.product
        ? [{ id: generateOfflineId('vln'), productId: '', name: String(body.product), batchNo: '', qty: Number(body.qty || 0), rate: pkr(body.rate), discPct: 0, amount: Math.max(debit, credit) }]
        : [],
      createdAt: nowIso(),
    };
    await idbPut('vouchers', txId, docData, { shopId, idempotencyKey: idemKey || txId });
    return {
      ok: true,
      txId,
      txItemId: null,
      entryKind: 'tx',
      voucherNo,
      date: docData.date,
      policy: docData.policy,
      refVoucherNo: docData.refVoucherNo || '',
      prNo: docData.prNo,
      remarks: docData.remarks,
      product: String(body.product || ''),
      qty: Number(body.qty || 0),
      rate: pkr(body.rate),
      debit,
      credit,
      updatedBalance: pkr(account.balance) + debit - credit,
      auditDetails: `Added manual row ${voucherNo}`,
    } as T;
  }

  if ((path === '/api/ledger/adj-undo-redo' || path === '/api/ledger/manual-row-undo-redo') && method === 'POST') {
    const voucherNo = String(body.voucherNo || '');
    const rows = await idbList<Record<string, unknown>>('vouchers', shopId);
    if (body.action === 'undo') {
      const target = rows.find((r) => r.voucherNo === voucherNo);
      if (target) await idbDelete('vouchers', String(target.id), { shopId });
    } else if (body.action === 'redo' && body.restoreData) {
      const rd = body.restoreData as Record<string, unknown>;
      const txId = generateOfflineId('vch');
      await idbPut('vouchers', txId, {
        id: txId,
        voucherNo,
        type: path.includes('adj') ? 'Policy Adjustment' : 'Manual Entry',
        date: String(rd.date || todayYmd()),
        accountId: String(body.accountId || rd.accountId || ''),
        debit: pkr(rd.debit ?? (rd.direction === 'debit' ? rd.amount : 0)),
        credit: pkr(rd.credit ?? (rd.direction === 'credit' ? rd.amount : 0)),
        remarks: String(rd.remarks || rd.reason || ''),
        refVoucherNo: String(rd.refVoucherNo || ''),
        policy: String(rd.policy || ''),
        createdBy: currentActorName(),
        createdAt: nowIso(),
      }, { shopId, idempotencyKey: txId });
    }
    const state = await loadState(shopId);
    const acc = state.accounts.find((a) => a.id === String(body.accountId || ''));
    return { ok: true, voucherNo, updatedBalance: pkr(acc?.balance) } as T;
  }

  // ------------------ TRIAL BALANCE & DASHBOARD ------------------
  if (path === '/api/trial' && method === 'GET') {
    const state = await loadState(shopId);
    let totalReceivable = 0;
    let totalPayable = 0;
    let totalCashInHand = 0;
    let totalBankBalance = 0;
    let totalExpenses = 0;
    let totalDebitSide = 0;
    let totalCreditSide = 0;

    const accounts: TrialAccountRow[] = [];
    const cashAndBanks: TrialAccountRow[] = [];
    for (const a of state.accounts) {
      const bal = pkr(a.balance);
      const side = bal === 0 ? 'Settled' : bal > 0 ? 'Dr' : 'Cr';
      const row: TrialAccountRow = {
        ...a,
        balance: bal,
        balanceSide: side,
        closingDr: bal > 0 ? bal : 0,
        closingCr: bal < 0 ? Math.abs(bal) : 0,
        ledgerMatches: true,
      };
      totalDebitSide += row.closingDr;
      totalCreditSide += row.closingCr;
      if (isExpenseAccount(a)) {
        totalExpenses += bal;
      } else if (a.category === 'Cash') {
        totalCashInHand += bal;
        cashAndBanks.push(row);
      } else if (a.category === 'Bank') {
        totalBankBalance += bal;
        cashAndBanks.push(row);
      } else {
        if (bal > 0) totalReceivable += bal;
        else if (bal < 0) totalPayable += Math.abs(bal);
      }
      accounts.push(row);
    }

    return {
      accounts,
      cashAndBanks,
      totals: { totalReceivable, totalPayable, totalCashInHand, totalBankBalance, totalExpenses, totalDebitSide, totalCreditSide },
    } as T;
  }

  if (path === '/api/dashboard/owner' && method === 'GET') {
    const state = await loadState(shopId);
    const wd = state.settings.workingDate;
    let totalSales = 0;
    let totalSalesReturns = 0;
    let todaySales = 0;
    for (const v of state.vouchers) {
      if (v.type === 'Sales') {
        totalSales += pkr(v.debit);
        if (v.date === wd) todaySales += pkr(v.debit);
      } else if (v.type === 'Sales Return') {
        totalSalesReturns += pkr(v.credit);
      }
    }
    let cashInHand = 0;
    let bankBalance = 0;
    let totalUdhar = 0;
    let totalPayable = 0;
    for (const a of state.accounts) {
      const bal = pkr(a.balance);
      if (a.category === 'Cash') cashInHand += bal;
      else if (a.category === 'Bank') bankBalance += bal;
      else if (!isExpenseAccount(a) && !a.isSystem) {
        if (bal > 0) totalUdhar += bal;
        else if (bal < 0) totalPayable += Math.abs(bal);
      }
    }
    const expiryAlerts = state.batches
      .filter((b) => pkr(b.qty) > 0 && b.expiry && daysLeft(wd, b.expiry) <= 90)
      .map((b) => {
        const prod = state.productsRaw.find((p) => p.id === b.productId);
        return {
          batchId: b.id,
          productId: b.productId,
          productName: prod?.name || b.productId,
          category: prod?.category || '',
          company: prod?.company || '',
          batchNo: b.batchNo,
          store: b.store,
          expiry: b.expiry,
          qty: pkr(b.qty),
          daysLeft: daysLeft(wd, b.expiry),
          supplierReturnEnabled: Boolean(prod?.supplierReturnEnabled),
        };
      });
    const lowStockAlerts = state.products
      .filter((p) => pkr(p.minStock) > 0 && pkr(p.totalQty) <= pkr(p.minStock))
      .map((p) => ({
        productId: p.id,
        productName: p.name,
        category: p.category,
        pack: p.pack,
        totalQty: pkr(p.totalQty),
        minStock: pkr(p.minStock),
        storeQtys: p.storeQtys || {},
      }));
    const stockSummary = state.products.map((p) => ({
      id: p.id,
      name: p.name,
      category: p.category,
      shopQty: pkr(p.shopQty),
      godownQty: pkr(p.godownQty),
      totalQty: pkr(p.totalQty),
      purchasePrice: pkr(p.purchasePrice),
      salePrice: pkr(p.salePrice),
      costValue: pkr(p.totalQty) * pkr(p.purchasePrice),
      saleValue: pkr(p.totalQty) * pkr(p.salePrice),
    }));
    const stockUnitsValid = stockSummary.reduce((s, r) => s + r.totalQty, 0);
    const stockCostValue = stockSummary.reduce((s, r) => s + r.costValue, 0);
    const stockSaleValue = stockSummary.reduce((s, r) => s + r.saleValue, 0);
    const auditRows = await idbList<AuditLog & { numId?: number }>('audit_logs', shopId);

    return {
      workingDate: wd,
      totalSales,
      totalSalesReturns,
      netSales: totalSales - totalSalesReturns,
      todaySales,
      cashInHand,
      bankBalance,
      totalUdhar,
      totalPayable,
      estimatedGrossProfit: Math.max(0, stockSaleValue - stockCostValue),
      stockUnitsValid,
      stockCostValue,
      stockSaleValue,
      expiredBatchCount: expiryAlerts.filter((e) => e.daysLeft < 0).length,
      expiringSoonBatchCount: expiryAlerts.filter((e) => e.daysLeft >= 0).length,
      lowStockCount: lowStockAlerts.length,
      expiryAlerts,
      lowStockAlerts,
      stockSummary,
      recentAudit: auditRows.slice(0, 20).map((r, i) => ({ ...r, id: Number(r.numId || i + 1) })),
    } as T;
  }

  if (path === '/api/owner/sales-history' && method === 'GET') {
    const state = await loadState(shopId);
    const sales: SalesHistoryRow[] = state.vouchers
      .filter((v) => v.type === 'Sales' || v.type === 'Sales Return')
      .map((v) => {
        const acc = state.accounts.find((a) => a.id === v.accountId);
        const total = v.type === 'Sales' ? pkr(v.debit) : pkr(v.credit);
        const cash = pkr(v.cashReceived);
        const credit = Math.max(0, total - cash);
        return {
          id: v.id,
          voucherNo: v.voucherNo,
          date: v.date,
          type: v.type,
          accountId: v.accountId,
          customerName: acc?.name || 'Walk-in Customer',
          customerPhone: acc?.phone || '',
          customerArea: acc?.area || '',
          policy: v.policy,
          paymentMode: credit === 0 ? 'Cash' : cash === 0 ? 'Credit' : 'Partial',
          itemCount: v.items?.length || 0,
          itemsSummary: (v.items || []).map((i) => `${i.name} x${i.qty}`).join(', '),
          items: (v.items || []).map((i) => ({
            name: i.name,
            qty: i.qty,
            rate: pkr(i.rate),
            discPct: i.discPct,
            amount: pkr(i.amount),
            batchNo: i.batchNo,
            expiry: i.expiry,
          })),
          subtotal: total,
          discountTotal: 0,
          grandTotal: total,
          cashReceived: cash,
          creditAmount: credit,
          remarks: v.remarks,
          createdBy: v.createdBy,
        };
      });
    return { workingDate: state.settings.workingDate, sales } as T;
  }

  const lastPricesMatch = path.match(/^\/api\/customers\/([^/]+)\/last-prices$/);
  if (lastPricesMatch && method === 'GET') {
    const accountId = decodeURIComponent(lastPricesMatch[1]);
    const state = await loadState(shopId);
    const prices: Record<string, { rate: number; date: string; voucherNo: string; qty: number }> = {};
    for (const v of state.vouchers) {
      if (v.accountId !== accountId || v.type !== 'Sales') continue;
      for (const item of v.items || []) {
        if (!item.productId || prices[item.productId]) continue;
        prices[item.productId] = {
          rate: pkr(item.rate),
          date: v.date,
          voucherNo: v.voucherNo,
          qty: Number(item.qty || 0),
        };
      }
    }
    return { prices } as T;
  }

  // ------------------ EXPENSES ------------------
  if (path === '/api/expenses' && method === 'GET') {
    const all = await idbList<ExpenseRecord>('expenses', shopId);
    const from = params.get('from') || '';
    const to = params.get('to') || '';
    const category = params.get('category') || 'ALL';
    const paymentMode = params.get('paymentMode') || 'ALL';
    const q = (params.get('q') || '').trim().toLowerCase();
    const filtered = all
      .filter((e) => (!from || e.date >= from) && (!to || e.date <= to))
      .filter((e) => category === 'ALL' || e.category === category)
      .filter((e) => paymentMode === 'ALL' || e.paymentMode === paymentMode)
      .filter((e) => !q || `${e.category} ${e.notes} ${e.reference} ${e.voucherNo}`.toLowerCase().includes(q))
      .sort((a, b) => (b.date + (b.createdAt || '')).localeCompare(a.date + (a.createdAt || '')));
    const categories = Array.from(new Set([...['Rent', 'Electricity', 'Salaries', 'Fuel', 'Tea/Food', 'Repair', 'Transport', 'Other'], ...all.map((e) => e.category)]));
    let totalAmount = 0;
    let totalCash = 0;
    let totalBank = 0;
    for (const e of filtered) {
      totalAmount += pkr(e.amount);
      if (e.paymentMode === 'Bank') totalBank += pkr(e.amount);
      else totalCash += pkr(e.amount);
    }
    return {
      expenses: filtered,
      categories,
      totals: { totalAmount, totalCash, totalBank, count: filtered.length },
    } as T;
  }

  if (path === '/api/expenses' && method === 'POST') {
    if (idemKey) {
      const dup = await idbGetByIdempotencyKey<ExpenseRecord>('expenses', idemKey, shopId);
      if (dup) return { expense: dup, categories: ['Rent', 'Electricity', 'Salaries', 'Fuel', 'Tea/Food', 'Repair', 'Transport', 'Other'] } as T;
    }
    const state = await loadState(shopId);
    const id = generateOfflineId('exp');
    const voucherNo = await nextVoucherNo('EXP', shopId);
    const counterId = String(body.counterId || 'acc_cash');
    const counterAcc = state.accounts.find((a) => a.id === counterId);
    const expense: ExpenseRecord = {
      id,
      voucherNo,
      date: String(body.date || state.settings.workingDate),
      category: String(body.category || 'Other').trim(),
      amount: pkr(body.amount),
      paymentMode: body.paymentMode === 'Bank' ? 'Bank' : 'Cash',
      counterId,
      counterName: counterAcc?.name || 'Cash Drawer',
      reference: String(body.reference || ''),
      notes: String(body.notes || ''),
      createdBy: currentActorName(),
      createdAt: nowIso(),
    };
    await idbPut('expenses', id, expense as unknown as Record<string, unknown>, { shopId, idempotencyKey: idemKey || id });
    await writeAudit('Expenses', voucherNo, 'CreateExpense', `${expense.category} PKR ${expense.amount}`, shopId);
    const all = await idbList<ExpenseRecord>('expenses', shopId);
    const categories = Array.from(new Set(['Rent', 'Electricity', 'Salaries', 'Fuel', 'Tea/Food', 'Repair', 'Transport', 'Other', ...all.map((e) => e.category)]));
    return { expense, categories } as T;
  }

  // ------------------ USERS ------------------
  if (path === '/api/users' && method === 'GET') {
    return { users: await listOfflineUsers() } as T;
  }
  if (path === '/api/users' && method === 'POST') {
    const user = await createOfflineUser({
      name: String(body.name || ''),
      username: String(body.username || ''),
      pin: String(body.pin || ''),
      role: (body.role as UserRole) || 'Cashier',
      perms: body.perms as Partial<UserPermissions>,
    });
    return { user } as T;
  }
  const usrPinMatch = path.match(/^\/api\/users\/([^/]+)\/reset-pin$/);
  if (usrPinMatch && method === 'POST') {
    await resetOfflineUserPin(decodeURIComponent(usrPinMatch[1]), String(body.pin || ''));
    return { ok: true } as T;
  }
  const usrToggleMatch = path.match(/^\/api\/users\/([^/]+)\/toggle-active$/);
  if (usrToggleMatch && method === 'POST') {
    return (await toggleOfflineUserActive(decodeURIComponent(usrToggleMatch[1]))) as T;
  }
  const usrIdMatch = path.match(/^\/api\/users\/([^/]+)$/);
  if (usrIdMatch && method === 'PUT') {
    const user = await updateOfflineUser(decodeURIComponent(usrIdMatch[1]), {
      name: body.name !== undefined ? String(body.name) : undefined,
      role: body.role as UserRole | undefined,
      isActive: body.isActive !== undefined ? Boolean(body.isActive) : undefined,
      perms: body.perms as Partial<UserPermissions> | undefined,
    });
    return { user } as T;
  }
  if (usrIdMatch && method === 'DELETE') {
    await deleteOfflineUser(decodeURIComponent(usrIdMatch[1]));
    return { ok: true } as T;
  }

  // ------------------ CASH SHIFT ------------------
  if (path === '/api/cash-shift/status' && method === 'GET') {
    const state = await loadState(shopId);
    const wd = state.settings.workingDate;
    const saved = await idbGet<Record<string, unknown>>('cash_shifts', wd, shopId);
    const cashAcc = state.accounts.find((a) => a.id === 'acc_cash' || a.category === 'Cash');
    const expectedDrawerCash = pkr(cashAcc?.balance);
    if (saved) {
      return { shift: { ...saved, expectedDrawerCash } } as T;
    }
    return {
      shift: {
        workingDate: wd,
        openedDate: null,
        shiftStatus: 'NOT_OPENED',
        drawerAccountId: cashAcc?.id || 'acc_cash',
        drawerAccountName: cashAcc?.name || 'Cash Drawer',
        expectedDrawerCash,
        open: null,
        close: null,
        reopened: null,
        needsOpenPrompt: true,
      },
    } as T;
  }

  if (path === '/api/cash-shift/open' && method === 'POST') {
    const state = await loadState(shopId);
    const wd = state.settings.workingDate;
    const cashAcc = state.accounts.find((a) => a.id === 'acc_cash' || a.category === 'Cash');
    const expected = pkr(cashAcc?.balance);
    const skipped = Boolean(body.skipped);
    const actual = skipped ? null : pkr(body.actualCount);
    const shift = {
      workingDate: wd,
      openedDate: wd,
      shiftStatus: skipped ? 'SKIPPED' : 'OPEN',
      drawerAccountId: cashAcc?.id || 'acc_cash',
      drawerAccountName: cashAcc?.name || 'Cash Drawer',
      expectedDrawerCash: expected,
      open: {
        status: skipped ? 'skipped' : 'opened',
        expectedCash: expected,
        actualCount: actual,
        variance: actual === null ? 0 : actual - expected,
        note: String(body.note || '').trim(),
        at: nowIso(),
        by: currentActorName(),
      },
      close: null,
      reopened: null,
      needsOpenPrompt: false,
    };
    await idbPut('cash_shifts', wd, shift, { shopId, idempotencyKey: `shift_${wd}` });
    return { ok: true, shift } as T;
  }

  if (path === '/api/cash-shift/close' && method === 'POST') {
    const state = await loadState(shopId);
    const wd = state.settings.workingDate;
    const prev = (await idbGet<Record<string, unknown>>('cash_shifts', wd, shopId)) || {};
    const cashAcc = state.accounts.find((a) => a.id === 'acc_cash' || a.category === 'Cash');
    const expected = pkr(cashAcc?.balance);
    const actual = pkr(body.actualDrawerCash);
    const shift = {
      ...prev,
      workingDate: wd,
      openedDate: wd,
      shiftStatus: 'CLOSED',
      drawerAccountId: cashAcc?.id || 'acc_cash',
      drawerAccountName: cashAcc?.name || 'Cash Drawer',
      expectedDrawerCash: expected,
      close: {
        expectedCash: expected,
        actualDrawerCash: actual,
        variance: actual - expected,
        note: String(body.note || '').trim(),
        at: nowIso(),
        by: currentActorName(),
      },
      needsOpenPrompt: false,
    };
    await idbPut('cash_shifts', wd, shift, { shopId, idempotencyKey: `shift_${wd}` });
    return { ok: true, shift } as T;
  }

  if (path === '/api/cash-shift/reopen' && method === 'POST') {
    const check = await verifyAnyOfflineOwnerPin(String(body.pin || ''));
    if (!check.ok) throw new LocalRouterError(403, 'Invalid Owner PIN.');
    const state = await loadState(shopId);
    const wd = state.settings.workingDate;
    const prev = (await idbGet<Record<string, unknown>>('cash_shifts', wd, shopId)) || {};
    const cashAcc = state.accounts.find((a) => a.id === 'acc_cash' || a.category === 'Cash');
    const shift = {
      ...prev,
      workingDate: wd,
      openedDate: wd,
      shiftStatus: 'REOPENED',
      drawerAccountId: cashAcc?.id || 'acc_cash',
      drawerAccountName: cashAcc?.name || 'Cash Drawer',
      expectedDrawerCash: pkr(cashAcc?.balance),
      reopened: {
        at: nowIso(),
        by: currentActorName(),
        approvedBy: check.ownerName,
        note: String(body.note || '').trim(),
      },
      needsOpenPrompt: false,
    };
    await idbPut('cash_shifts', wd, shift, { shopId, idempotencyKey: `shift_${wd}` });
    return { ok: true, shift } as T;
  }

  // ------------------ SETTINGS & STORAGE ------------------
  if (path === '/api/settings' && method === 'GET') {
    const state = await loadState(shopId);
    const { seq: _s, ...shop } = state.settings;
    return { shop, storage: buildStorageSummary(state) } as T;
  }
  if (path === '/api/settings' && method === 'PUT') {
    const current = await getShopSettingsRecord(shopId);
    const updated: ShopSettings = {
      ...current,
      ...(body.name !== undefined ? { name: String(body.name) } : {}),
      ...(body.company !== undefined ? { company: String(body.company) } : {}),
      ...(body.tagline !== undefined ? { tagline: String(body.tagline) } : {}),
      ...(body.address !== undefined ? { address: String(body.address) } : {}),
      ...(body.city !== undefined ? { city: String(body.city) } : {}),
      ...(body.phone !== undefined ? { phone: String(body.phone) } : {}),
      ...(body.ntn !== undefined ? { ntn: String(body.ntn) } : {}),
      ...(body.receiptFooter !== undefined ? { receiptFooter: String(body.receiptFooter) } : {}),
      ...(body.logoDataUrl !== undefined ? { logoDataUrl: String(body.logoDataUrl) } : {}),
      ...(body.receipt && typeof body.receipt === 'object'
        ? { receipt: { ...current.receipt, ...(body.receipt as Partial<ShopSettings['receipt']>) } as ShopSettings['receipt'] }
        : {}),
    };
    await idbPut('settings', 'primary', updated as unknown as Record<string, unknown>, { shopId, idempotencyKey: 'primary' });
    const state = await loadState(shopId);
    const { seq: _s, ...shop } = updated;
    return { shop, storage: buildStorageSummary(state) } as T;
  }

  if (path === '/api/storage/summary' && method === 'GET') {
    return buildStorageSummary(await loadState(shopId)) as T;
  }

  // ------------------ AUDIT & OVERRIDES ------------------
  if (path === '/api/audit-logs' && method === 'GET') {
    const rows = await idbList<AuditLog & { numId?: number }>('audit_logs', shopId);
    return {
      auditLogs: rows
        .sort((a, b) => (b.ts || '').localeCompare(a.ts || ''))
        .slice(0, 300)
        .map((r, i) => ({ ...r, id: Number(r.numId || i + 1) })),
    } as T;
  }
  if (path === '/api/credit-overrides' && method === 'GET') {
    return { creditOverrides: (await idbGetCacheKey<CreditOverrideLog[]>('credit_overrides', shopId)) || [] } as T;
  }

  // ------------------ LICENSE & SYNC ------------------
  if (path === '/api/license' && method === 'GET') {
    return { license: buildLicenseState() } as T;
  }

  if (path === '/api/sync/status' && method === 'GET') {
    const state = await loadState(shopId);
    const prefs = readLocalCloudSyncPrefs();
    const session = readLicenseSession();
    const cutoffDate = prefs.cutoffDate || computeRollingCutoffDate(6);
    const olderTx = state.vouchers.filter((v) => v.date < cutoffDate).length;
    return {
      sync: {
        firebaseEnabled: Boolean(prefs.firebaseEnabled ?? session?.cloudSyncEnabled),
        shopId,
        firebaseQuotaMb: 100,
        firebaseUsedBytes: 0,
        firebaseUsedMb: 0,
        firebasePercentUsed: 0,
        lastFirebaseSyncAt: prefs.lastFirebaseSyncAt || '',
        lastFirebasePruneAt: prefs.lastPrunedAt || '',
        lastPrunedCloudDocs: 0,
        oneDriveBackupDir: '',
        lastOneDriveBackupAt: '',
        lastOneDriveBackupFile: '',
        cutoffDate,
        localTotalTransactions: state.vouchers.length,
        localOlderThanCutoffTransactions: olderTx,
        localTotalExpenses: state.expenses.length,
        localHasLiveData: state.productsRaw.length > 0 || state.vouchers.length > 0,
      },
      storage: buildStorageSummary(state),
    } as T;
  }

  if (path === '/api/sync/config' && method === 'PUT') {
    const prefs = saveLocalCloudSyncPrefs({
      ...(body.firebaseEnabled !== undefined ? { firebaseEnabled: Boolean(body.firebaseEnabled) } : {}),
    });
    const state = await loadState(shopId);
    return {
      ok: true,
      sync: {
        firebaseEnabled: Boolean(prefs.firebaseEnabled),
        shopId,
        firebaseQuotaMb: 100,
        firebaseUsedBytes: 0,
        firebaseUsedMb: 0,
        firebasePercentUsed: 0,
        lastFirebaseSyncAt: prefs.lastFirebaseSyncAt || '',
        lastFirebasePruneAt: prefs.lastPrunedAt || '',
        lastPrunedCloudDocs: 0,
        oneDriveBackupDir: '',
        lastOneDriveBackupAt: '',
        lastOneDriveBackupFile: '',
        cutoffDate: prefs.cutoffDate || computeRollingCutoffDate(6),
        localTotalTransactions: state.vouchers.length,
        localOlderThanCutoffTransactions: 0,
        localTotalExpenses: state.expenses.length,
        localHasLiveData: state.productsRaw.length > 0 || state.vouchers.length > 0,
      },
    } as T;
  }

  if (path === '/api/sync/firebase-bundle' && method === 'GET') {
    return (await buildClientRetentionBundleFromMirror(readLicenseSession())) as T;
  }
  if (path === '/api/sync/firebase-report' && method === 'POST') {
    saveLocalCloudSyncPrefs({ lastFirebaseSyncAt: nowIso(), cutoffDate: String(body.cutoffDate || computeRollingCutoffDate(6)) });
    return routeLocalApiRequest('/api/sync/status', { method: 'GET' });
  }
  if (path === '/api/sync/onedrive-snapshot' && method === 'GET') {
    const state = await loadState(shopId);
    return {
      ok: true,
      hasLiveData: state.productsRaw.length > 0 || state.vouchers.length > 0,
      snapshot: {
        schemaVersion: 2,
        exportedAt: nowIso(),
        shop: state.settings,
        stores: state.stores,
        categories: state.categories,
        policies: state.policies,
        accounts: state.accountsRaw,
        products: state.productsRaw,
        batches: state.batches,
        transactions: state.vouchers,
        expenses: state.expenses,
      },
    } as T;
  }

  // ------------------ BACKUP EXPORT / VALIDATE / IMPORT / RESTORE ------------------
  if (path === '/api/backup/export' && method === 'GET') {
    const snap = await routeLocalApiRequest<{ snapshot: Record<string, unknown> }>('/api/sync/onedrive-snapshot', { method: 'GET' });
    return snap.snapshot as T;
  }

  if (path === '/api/backup/validate' && method === 'POST') {
    const d = body as Record<string, unknown>;
    return {
      valid: true,
      schemaVersion: Number(d.schemaVersion || 2),
      versionLabel: 'v2 (Client IndexedDB)',
      exportedAt: String(d.exportedAt || nowIso()),
      checksumValid: null,
      counts: {
        stores: Array.isArray(d.stores) ? d.stores.length : 0,
        policies: Array.isArray(d.policies) ? d.policies.length : 0,
        accounts: Array.isArray(d.accounts) ? d.accounts.length : 0,
        products: Array.isArray(d.products) ? d.products.length : 0,
        batches: Array.isArray(d.batches) ? d.batches.length : 0,
        transactions: Array.isArray(d.transactions) ? d.transactions.length : 0,
        expenses: Array.isArray(d.expenses) ? d.expenses.length : 0,
        users: Array.isArray(d.users) ? d.users.length : 0,
        auditLogs: Array.isArray(d.auditLogs) ? d.auditLogs.length : 0,
      },
      warnings: [],
    } as T;
  }

  if ((path === '/api/backup/import' || path === '/api/backup/restore') && method === 'POST') {
    const mode: 'replace' | 'merge' = body.mode === 'replace' ? 'replace' : 'merge';
    const d = (body.data && typeof body.data === 'object' ? body.data : body) as Record<string, unknown>;
    if (mode === 'replace') {
      await Promise.all([
        idbClearCollection('products', shopId),
        idbClearCollection('batches', shopId),
        idbClearCollection('accounts', shopId),
        idbClearCollection('vouchers', shopId),
        idbClearCollection('expenses', shopId),
      ]);
    }
    if (Array.isArray(d.accounts)) {
      await idbBulkPut('accounts', (d.accounts as Array<Record<string, unknown>>).map((a) => ({ id: String(a.id || generateOfflineId('acc')), data: a })), { shopId });
    }
    if (Array.isArray(d.products)) {
      await idbBulkPut('products', (d.products as Array<Record<string, unknown>>).map((p) => ({ id: String(p.id || generateOfflineId('prd')), data: p })), { shopId });
    }
    if (Array.isArray(d.batches)) {
      await idbBulkPut('batches', (d.batches as Array<Record<string, unknown>>).map((b) => ({ id: String(b.id || generateOfflineId('bat')), data: b })), { shopId });
    }
    if (Array.isArray(d.transactions)) {
      await idbBulkPut('vouchers', (d.transactions as Array<Record<string, unknown>>).map((v) => ({ id: String(v.id || generateOfflineId('vch')), data: v })), { shopId });
    }
    if (Array.isArray(d.expenses)) {
      await idbBulkPut('expenses', (d.expenses as Array<Record<string, unknown>>).map((e) => ({ id: String(e.id || generateOfflineId('exp')), data: e })), { shopId });
    }
    const preview = await routeLocalApiRequest('/api/backup/validate', { method: 'POST', body: JSON.stringify(d) });
    return { ok: true, mode, preview } as T;
  }

  throw new LocalRouterError(404, `Local serverless route not implemented: ${method} ${path}`);
}
