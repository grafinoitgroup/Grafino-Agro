import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express, { type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import { fmtPKR } from './src/lib/format.ts';
import {
  buildPartnerLedger,
  checkCreditSafety,
  daysLeft,
  getAccountBalance,
  getCustomerLastPrices,
  getKhataSummary,
  getOwnerDashboard,
  getReconciliationReport,
  getTrialBalance,
  mapAccount,
  round2,
} from './server/accounting.ts';
import {
  type AuthenticatedRequest,
  clearSessionCookie,
  createSession,
  deleteSession,
  deleteUserSessions,
  hashPin,
  normalizePermissions,
  requireAuth,
  requireOwner,
  requirePermission,
  requireUsersAdmin,
  resolveSessionUser,
  setSessionCookie,
  verifyPin,
} from './server/auth.ts';
import {
  computeStorageMetrics,
  dbAll,
  dbGet,
  ensureExpenseAccountId,
  getAiQuotaConfig,
  getAppStatus,
  getAreas,
  getCategories,
  getDb,
  getDbPathInfo,
  getDefaultBankAccountId,
  getDefaultCashAccountId,
  getExpenseCategories,
  getGeminiApiKeyStatus,
  getKhataSettings,
  getLicenseState,
  getShopSettings,
  getStorageUsageHistory,
  getStores,
  nextVoucherSeq,
  recordStorageSnapshot,
  resetDatabaseToDemo,
  resetLicenseClockTamper,
  runInTransaction,
  saveAreas,
  saveCategories,
  saveExpenseCategories,
  saveShopProfile,
  setAiQuotaConfig,
  setAppStatus,
  setGeminiApiKey,
  setKhataSettings,
  setStorageConfig,
  updateLicenseState,
  writeAuditLog,
} from './server/db.ts';
import {
  runGrafinoChat,
  runGrafinoProductImport,
  testGeminiApiKey,
} from './server/grafinoAi.ts';
import {
  clearDevSessionCookie,
  createDevSession,
  deleteDevSession,
  type DevRequest,
  requireDevAuth,
  setDevSessionCookie,
  verifyDeveloperCredentials,
} from './server/devAuth.ts';
import {
  ApiError,
  executeAddManualLedgerRow,
  executeCreateAccount,
  executeCreateProduct,
  executeInvoice,
  executeLedgerCellEdit,
  executePurchase,
  executeRepack,
  executeReturnSupplier,
  executeReverseVoucher,
  executeUndoAdjVoucher,
  executeUndoManualLedgerRow,
  executeVoucher,
} from './server/operations.ts';
import {
  buildFirebaseRetentionBundle,
  getSyncStatus,
  recordFirebaseSyncReport,
  recordOneDriveBackupEvent,
  updateSyncConfig,
} from './server/firebaseRetention.ts';
import {
  getCashShiftStatus,
  recordDayClose,
  recordDayOpen,
  reopenDay,
} from './server/cashShift.ts';
import type { AccountCategory, AccountRole, Batch, CreditOverrideLog, HeldOrder, Policy, Product, SafeUser, StockMovement, Transaction, TransactionItem } from './src/types/domain.ts';

const PORT = Number(process.env.PORT || 3000);
const isProd = process.env.NODE_ENV === 'production';

const db = getDb();

// Validation Schemas
const loginSchema = z.object({
  username: z.string().min(1).max(32),
  pin: z.string().min(4).max(16),
});

const invoiceSchema = z.object({
  idempotencyKey: z.string().min(4).max(120).optional(),
  type: z.enum(['Sales', 'Sales Return', 'Purchase', 'Purchase Return']),
  accountId: z.string().min(1),
  policy: z.string().max(64).optional(),
  refPolicy: z.string().max(64).optional(),
  prNo: z.string().max(64).optional(),
  remarks: z.string().max(240).optional(),
  mode: z.enum(['Cash', 'Online Banking', 'Partial', 'Udhar']).optional(),
  counterId: z.string().nullable().optional(),
  cashReceived: z.number().min(0).optional(),
  promiseDate: z.string().max(20).optional(),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  override: z
    .object({
      supervisorUsername: z.string().min(1).max(32),
      supervisorPin: z.string().min(4).max(16),
      reason: z.string().min(3).max(240),
    })
    .optional(),
  items: z
    .array(
      z.object({
        productId: z.string().min(1),
        batchId: z.string().nullable().optional(),
        batchNo: z.string().max(40).optional(),
        expiry: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        store: z.string().min(1).max(60).optional(),
        qty: z.number().positive(),
        rate: z.number().min(0),
        discPct: z.number().min(0).max(100).optional(),
        discAmount: z.number().min(0).optional(),
        unitMode: z.enum(['unit', 'carton']).optional(),
        packQty: z.number().positive().optional(),
      })
    )
    .min(1),
});

const purchaseSplitSchema = z.object({
  idempotencyKey: z.string().min(4).max(120).optional(),
  supplierId: z.string().min(1),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  laborCost: z.number().min(0).optional(),
  freightCost: z.number().min(0).optional(),
  driverRef: z.string().max(120).optional(),
  remarks: z.string().max(240).optional(),
  paidAmount: z.number().min(0).optional(),
  paymentMode: z.enum(['Credit', 'Cash', 'Online Banking']).optional(),
  counterId: z.string().nullable().optional(),
  items: z
    .array(
      z.object({
        productId: z.string().min(1),
        batchNo: z.string().min(1).max(40),
        expiry: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        purchaseRate: z.number().finite().min(0),
        unitMode: z.enum(['unit', 'carton']).optional(),
        rateMode: z.enum(['unit', 'carton']).optional(),
        splits: z
          .array(
            z.object({
              store: z.string().min(1).max(60),
              qty: z.number().finite().min(0),
              packQty: z.number().finite().min(0).optional(),
            })
          )
          .min(1),
      })
    )
    .min(1),
});

const voucherSchema = z.object({
  idempotencyKey: z.string().min(4).max(120).optional(),
  type: z.enum([
    'Cash Receipt',
    'Cash Payment',
    'Online Banking',
    'Bank Receipt',
    'Bank Payment',
    'Policy Adjustment',
  ]),
  accountId: z.string().min(1),
  counterId: z.string().nullable().optional(),
  policy: z.string().max(64).optional(),
  prNo: z.string().max(64).optional(),
  remarks: z.string().max(240).optional(),
  amount: z.number().positive(),
  direction: z.enum(['debit', 'credit']).optional(),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

const repackSchema = z.object({
  idempotencyKey: z.string().min(4).max(120).optional(),
  productId: z.string().min(1),
  store: z.string().min(1).max(60),
  cartons: z.number().int().min(1).max(5000),
  batchId: z.string().optional(),
});

const returnSupplierSchema = z.object({
  idempotencyKey: z.string().min(4).max(120).optional(),
  batchId: z.string().min(1),
  supplierId: z.string().optional(),
  remarks: z.string().max(240).optional(),
});

const accountRoleEnum = z.enum(['Customer', 'Supplier', 'Banking', 'Cash', 'Other']);

const createAccountSchema = z.object({
  idempotencyKey: z.string().min(4).max(120).optional(),
  name: z.string().min(2).max(100),
  category: z.enum(['Customer', 'Supplier', 'Bank', 'Cash', 'Other']).optional(),
  roles: z.array(accountRoleEnum).min(1).optional(),
  area: z.string().min(1).max(80),
  phone: z.string().max(32).optional(),
  guarantor: z.string().max(100).optional(),
  limitAmount: z.number().finite().min(0).optional(),
  openDr: z.number().finite().min(0).optional(),
  openCr: z.number().finite().min(0).optional(),
  openingBalance: z.number().finite().min(0).optional(),
  openingSide: z.enum(['DR', 'CR']).optional(),
  secondaryOpeningBalance: z.number().finite().min(0).optional(),
  secondaryOpeningSide: z.enum(['DR', 'CR']).optional(),
});

const updateAccountSchema = z.object({
  name: z.string().min(2).max(100).optional(),
  category: z.enum(['Customer', 'Supplier', 'Bank', 'Cash', 'Other']).optional(),
  roles: z.array(accountRoleEnum).min(1).optional(),
  area: z.string().min(1).max(80).optional(),
  phone: z.string().max(32).optional(),
  guarantor: z.string().max(100).optional(),
  limitAmount: z.number().min(0).optional(),
  openDr: z.number().min(0).optional(),
  openCr: z.number().min(0).optional(),
});

const policySchema = z.object({
  code: z.string().min(1).max(40),
  name: z.string().min(1).max(80),
  type: z.string().min(1).max(40),
  ref: z.string().max(40).optional(),
  disc: z.number().min(0).max(100).optional(),
});

const storeSchema = z.object({
  name: z.string().min(1).max(60),
  code: z.string().min(1).max(16).optional(),
  isActive: z.boolean().optional(),
});

const createProductSchema = z.object({
  idempotencyKey: z.string().min(4).max(120).optional(),
  name: z.string().min(2).max(120),
  groupName: z.string().max(60).optional(),
  category: z.string().min(1).max(50),
  company: z.string().max(80).optional(),
  pack: z.string().max(40).optional(),
  unitsPerCarton: z.number().int().min(1).max(500).optional(),
  salePrice: z.number().min(0),
  purchasePrice: z.number().min(0).optional(),
  minStock: z.number().int().min(0).optional(),
  supplierReturnEnabled: z.boolean().optional(),
  openingQty: z.number().min(0).optional(),
  openingStore: z.string().min(1).max(60).optional(),
  openingBatchNo: z.string().max(40).optional(),
  openingExpiry: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

const updateProductSchema = z.object({
  salePrice: z.number().min(0).optional(),
  purchasePrice: z.number().min(0).optional(),
  minStock: z.number().int().min(0).optional(),
  name: z.string().min(2).max(120).optional(),
  category: z.string().min(1).max(50).optional(),
  company: z.string().max(80).optional(),
  pack: z.string().max(40).optional(),
  unitsPerCarton: z.number().int().min(1).max(500).optional(),
  supplierReturnEnabled: z.boolean().optional(),
});

const addBatchSchema = z.object({
  productId: z.string().min(1),
  batchNo: z.string().min(1).max(40),
  store: z.string().min(1).max(60),
  expiry: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  qty: z.number().positive(),
  packType: z.enum(['Carton', 'Loose']).optional(),
});

const heldOrderSchema = z.object({
  accountId: z.string().min(1),
  policy: z.string().min(1),
  billMode: z.enum(['Sales', 'Sales Return', 'Purchase Return']).default('Sales'),
  items: z.array(z.any()).min(1),
  note: z.string().max(120).optional(),
});

const creditCheckSchema = z.object({
  accountId: z.string().min(1),
  newCredit: z.number().min(0),
  type: z.enum(['Sales', 'Sales Return', 'Purchase', 'Purchase Return']).optional(),
});

const khataSettingsSchema = z.object({
  hardBlockOverdue: z.boolean().optional(),
  overdueGraceDays: z.number().int().min(0).max(365).optional(),
});

const reverseVoucherSchema = z.object({
  idempotencyKey: z.string().min(4).max(120).optional(),
  refVoucherNo: z.string().min(1).max(64),
  accountId: z.string().min(1),
  amount: z.number().positive(),
  direction: z.enum(['debit', 'credit']),
  reason: z.string().min(3).max(240),
  policy: z.string().max(64).optional(),
  adjustmentType: z.enum(['standard', 'discount']).optional(),
  discountMode: z.enum(['fixed', 'percent']).optional(),
  discountValue: z.number().min(0).optional(),
  baseAmount: z.number().min(0).optional(),
});

const ledgerCellEditSchema = z.object({
  accountId: z.string().min(1),
  voucherNo: z.string().min(1).max(64),
  txId: z.string().min(1).optional(),
  txItemId: z.string().nullable().optional(),
  entryKind: z.enum(['tx', 'item', 'counter']).optional(),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  policy: z.string().max(64).optional(),
  prNo: z.string().max(64).optional(),
  remarks: z.string().max(240).optional(),
  debit: z.number().min(0).optional(),
  credit: z.number().min(0).optional(),
  reason: z.string().max(240).optional(),
  auditAction: z.enum(['LedgerCellEdit', 'LedgerCellEditUndo', 'LedgerCellEditRedo']).optional(),
});

const undoAdjVoucherSchema = z.object({
  voucherNo: z.string().min(1).max(64),
  accountId: z.string().min(1),
  action: z.enum(['undo', 'redo']),
  restoreData: z
    .object({
      refVoucherNo: z.string().min(1).max(64),
      amount: z.number().positive(),
      direction: z.enum(['debit', 'credit']),
      reason: z.string().min(1).max(240),
      policy: z.string().max(64).optional(),
      adjustmentType: z.enum(['standard', 'discount']).optional(),
      discountMode: z.enum(['fixed', 'percent']).optional(),
      discountValue: z.number().min(0).optional(),
      baseAmount: z.number().min(0).optional(),
    })
    .optional(),
});

const manualLedgerRowSchema = z.object({
  accountId: z.string().min(1),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  voucherNo: z.string().max(64).optional(),
  refVoucherNo: z.string().max(64).optional(),
  policy: z.string().max(64).optional(),
  prNo: z.string().max(64).optional(),
  remarks: z.string().max(240).optional(),
  product: z.string().max(120).optional(),
  qty: z.number().min(0).optional(),
  rate: z.number().min(0).optional(),
  debit: z.number().min(0),
  credit: z.number().min(0),
  reason: z.string().max(240).optional(),
});

const undoManualLedgerRowSchema = z.object({
  voucherNo: z.string().min(1).max(64),
  accountId: z.string().min(1),
  action: z.enum(['undo', 'redo']),
  restoreData: manualLedgerRowSchema.optional(),
});

const licenseUnlockSchema = z.object({
  pin: z.string().min(1).max(32),
  mode: z.enum(['trial_7d', 'licensed', 'expired']),
  expiresAt: z.string().max(40).optional(),
  clearMaintenance: z.boolean().optional(),
});

const syncPushSchema = z.object({
  items: z
    .array(
      z.object({
        idempotencyKey: z.string().min(4).max(120),
        action: z.enum(['INVOICE', 'PURCHASE', 'VOUCHER', 'REPACK', 'RETURN_SUPPLIER', 'CREATE_ACCOUNT', 'CREATE_PRODUCT', 'REVERSE_VOUCHER']),
        payload: z.record(z.string(), z.unknown()),
      })
    )
    .max(50),
});

function loadProducts(includePurchaseRate: boolean): Product[] {
  const shop = getShopSettings(db);
  const rows = dbAll<{
    id: string;
    name: string;
    group_name: string;
    category: string;
    company: string;
    pack: string;
    units_per_carton: number;
    sale_price: number;
    purchase_price: number;
    min_stock: number;
    supplier_return_enabled?: number;
  }>(db, 'SELECT * FROM products ORDER BY name ASC');
  const batches = dbAll<{
    product_id: string;
    store: string;
    expiry: string;
    qty: number;
  }>(db, 'SELECT product_id, store, expiry, qty FROM batches WHERE qty > 0');

  const qtyMap = new Map<string, { shop: number; godown: number; byStore: Record<string, number> }>();
  for (const b of batches) {
    if (daysLeft(shop.workingDate, b.expiry) < 0) continue;
    const entry = qtyMap.get(b.product_id) || { shop: 0, godown: 0, byStore: {} };
    entry.byStore[b.store] = round2((entry.byStore[b.store] || 0) + Number(b.qty));
    if (b.store === 'Shop') entry.shop += Number(b.qty);
    else entry.godown += Number(b.qty);
    qtyMap.set(b.product_id, entry);
  }

  return rows.map((p) => {
    const q = qtyMap.get(p.id) || { shop: 0, godown: 0, byStore: {} };
    const total = round2(Object.values(q.byStore).reduce((s, v) => s + v, 0));
    const base: Product = {
      id: p.id,
      name: p.name,
      groupName: p.group_name,
      category: p.category,
      company: p.company,
      pack: p.pack,
      unitsPerCarton: Number(p.units_per_carton || 1),
      salePrice: round2(p.sale_price),
      minStock: Number(p.min_stock || 0),
      supplierReturnEnabled: p.supplier_return_enabled === 1,
      storeQtys: q.byStore,
      shopQty: round2(q.shop),
      godownQty: round2(q.godown),
      totalQty: total,
    };
    // Strictly omit purchasePrice unless user is authorized
    if (includePurchaseRate) {
      base.purchasePrice = round2(p.purchase_price);
    }
    return base;
  });
}

function loadBatches(): Batch[] {
  return dbAll<Batch>(
    db,
    `SELECT id, product_id as productId, batch_no as batchNo, store, expiry, qty, pack_type as packType, parent_batch_id as parentBatchId
     FROM batches
     ORDER BY expiry ASC, batch_no ASC`
  );
}

function loadPolicies(): Policy[] {
  return dbAll<Policy>(
    db,
    'SELECT code, name, type, ref_code as ref, disc FROM policies ORDER BY code ASC'
  );
}

function loadRoleCards() {
  return dbAll<{ id: string; username: string; name: string; role: string }>(
    db,
    "SELECT id, username, name, role FROM users WHERE COALESCE(is_active, 1) = 1 ORDER BY CASE role WHEN 'Owner' THEN 1 WHEN 'Manager' THEN 2 WHEN 'Cashier' THEN 3 ELSE 4 END"
  );
}

function loadTransactionsWithItems(limit = 100): Transaction[] {
  const rows = dbAll<{
    id: string;
    voucher_no: string;
    type: string;
    date: string;
    account_id: string;
    counter_id: string | null;
    policy: string;
    ref_policy: string;
    pr_no: string;
    remarks: string;
    cash_received: number;
    debit: number;
    credit: number;
    promise_date: string;
    is_locked: number;
    created_by: string;
    created_at: string;
  }>(db, 'SELECT * FROM transactions ORDER BY date DESC, created_at DESC, id DESC LIMIT ?', limit);
  if (!rows.length) return [];

  const placeholders = rows.map(() => '?').join(',');
  const itemRows = dbAll<{
    id: string;
    transaction_id: string;
    product_id: string;
    batch_id: string | null;
    name: string;
    batch_no: string;
    expiry: string;
    qty: number;
    rate: number;
    disc_pct: number;
    amount: number;
    unit_mode: string;
    pack_qty: number;
    units_per_carton: number;
  }>(
    db,
    `SELECT * FROM transaction_items WHERE transaction_id IN (${placeholders})`,
    ...rows.map((r) => r.id)
  );

  const map = new Map<string, TransactionItem[]>();
  for (const it of itemRows) {
    const list = map.get(it.transaction_id) || [];
    list.push({
      id: it.id,
      transactionId: it.transaction_id,
      productId: it.product_id,
      batchId: it.batch_id,
      name: it.name,
      batchNo: it.batch_no,
      expiry: it.expiry,
      qty: Number(it.qty),
      rate: Number(it.rate),
      discPct: Number(it.disc_pct),
      amount: Number(it.amount),
      unitMode: (it.unit_mode as 'unit' | 'carton') || 'unit',
      packQty: Number(it.pack_qty),
      unitsPerCarton: Number(it.units_per_carton),
    });
    map.set(it.transaction_id, list);
  }

  return rows.map((t) => ({
    id: t.id,
    voucherNo: t.voucher_no,
    type: t.type as Transaction['type'],
    date: t.date,
    accountId: t.account_id,
    counterId: t.counter_id,
    policy: t.policy,
    refPolicy: t.ref_policy,
    prNo: t.pr_no,
    remarks: t.remarks,
    cashReceived: Number(t.cash_received || 0),
    debit: Number(t.debit || 0),
    credit: Number(t.credit || 0),
    promiseDate: t.promise_date,
    isLocked: t.is_locked === 1,
    createdBy: t.created_by,
    createdAt: t.created_at,
    items: map.get(t.id) || [],
  }));
}

function getIdempotencyKey(req: Request, bodyKey?: string): string | undefined {
  const header = req.headers['idempotency-key'];
  if (typeof header === 'string' && header.trim().length >= 4) return header.trim();
  return bodyKey;
}

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '15mb' }));

// Security headers (no X-Frame-Options because AI Studio runs inside an iframe)
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

// Health endpoint
app.get('/api/health', (_req, res) => {
  try {
    db.prepare('SELECT 1').get();
    res.json({ ok: true, service: 'AgriLedger Pro API', workingDate: getShopSettings(db).workingDate });
  } catch (err) {
    console.error('Health check DB error:', err);
    res.status(503).json({ ok: false, error: 'Database is initializing or temporarily busy. Please retry.' });
  }
});

// App Status Enforcement Middleware (protects data during Read-Only / Maintenance modes)
app.use('/api', (req, res, next) => {
  const isMutation = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method.toUpperCase());
  if (!isMutation) {
    next();
    return;
  }
  const p = req.path;
  if (p.startsWith('/dev') || p === '/auth/login' || p === '/auth/logout' || p === '/license/unlock') {
    next();
    return;
  }
  const license = getLicenseState(db, false);
  if (license.blocked) {
    const msg =
      license.blockReason === 'trial_expired'
        ? 'Your 7-day trial has expired. Please contact the administrator at 03336305066.'
        : 'Software need maintenance, kindly contact team 03336305066';
    res.status(403).json({ error: msg, license });
    return;
  }
  const status = getAppStatus(db);
  if (status === 'Read-Only') {
    res.status(423).json({ error: 'System is currently in Read-Only mode. Changes are temporarily paused.' });
    return;
  }
  if (status === 'Maintenance') {
    res.status(503).json({ error: 'Software need maintenance, kindly contact team 03336305066' });
    return;
  }
  next();
});

// Public read-only software trial / license status (no secrets)
app.get('/api/license', (_req, res) => {
  res.json({ license: getLicenseState(db, true) });
});

// PIN-guarded Owner/Admin license unlock / extend endpoint
app.post('/api/license/unlock', (req, res, next) => {
  try {
    const parsed = licenseUnlockSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new ApiError(400, parsed.error.issues[0]?.message || 'Invalid license unlock payload.');
    }
    const owners = dbAll<{ id: string; name: string; username: string; pin_hash: string }>(
      db,
      "SELECT id, name, username, pin_hash FROM users WHERE role = 'Owner' AND is_active = 1"
    );
    const matchedOwner = owners.find((o) => verifyPin(parsed.data.pin.trim(), o.pin_hash));
    if (!matchedOwner) {
      throw new ApiError(401, 'Invalid Owner/Admin PIN.');
    }
    const license = updateLicenseState(db, {
      mode: parsed.data.mode,
      expiresAt: parsed.data.expiresAt,
      clearMaintenance: parsed.data.clearMaintenance ?? true,
    });
    writeAuditLog(
      db,
      matchedOwner.name,
      'License',
      license.mode.toUpperCase(),
      'LICENSE_UPDATED',
      `License mode set to ${license.mode}, expires ${license.expiresAt.slice(0, 10)}`
    );
    res.json({ ok: true, license });
  } catch (err) {
    next(err);
  }
});

// Public read-only POS catalog (STRICTLY NO purchasePrice, NO customer phones, NO balances, NO owner KPIs)
app.get('/api/catalog/public', (_req, res) => {
  const shop = getShopSettings(db);
  res.json({
    shop: {
      name: shop.name,
      company: shop.company,
      tagline: shop.tagline,
      address: shop.address,
      city: shop.city,
      phone: shop.phone,
      ntn: shop.ntn,
      receiptFooter: shop.receiptFooter,
      logoDataUrl: shop.logoDataUrl,
      receipt: shop.receipt,
      appStatus: shop.appStatus,
      workingDate: shop.workingDate,
    },
    stores: getStores(db),
    categories: getCategories(db),
    areas: getAreas(db),
    policies: loadPolicies(),
    products: loadProducts(false),
    batches: loadBatches(),
    roleCards: loadRoleCards(),
    license: getLicenseState(db, true),
  });
});

// Auth routes
app.post('/api/auth/login', (req, res) => {
  try {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Provide both username/Staff ID and PIN.' });
      return;
    }
    const username = parsed.data.username.trim().toUpperCase();
    const row = dbGet<{
      id: string;
      name: string;
      username: string;
      pin_hash: string;
      role: SafeUser['role'];
      perms_json: string;
      is_active: number;
    }>(
      db,
      'SELECT id, name, username, pin_hash, role, perms_json, COALESCE(is_active, 1) as is_active FROM users WHERE UPPER(username) = ?',
      username
    );

    if (!row || !verifyPin(parsed.data.pin.trim(), row.pin_hash)) {
      res.status(401).json({ error: 'Invalid username or PIN.' });
      return;
    }
    if (row.is_active !== 1) {
      res.status(403).json({ error: 'This user account is disabled. Contact the Owner.' });
      return;
    }

    const { token, expiresAt } = createSession(db, row.id);
    setSessionCookie(res, token, expiresAt);

    let parsedPerms = {};
    try {
      parsedPerms = JSON.parse(row.perms_json);
    } catch {
      parsedPerms = {};
    }
    const user: SafeUser = {
      id: row.id,
      name: row.name,
      username: row.username,
      role: row.role,
      isActive: true,
      perms: normalizePermissions(parsedPerms, row.role),
    };

    writeAuditLog(db, user.name, 'Auth', '-', 'Login', `${user.name} (${user.role}) signed in`);
    res.json({ token, expiresAt, user });
  } catch (err) {
    console.error('Login error:', err);
    res.status(503).json({ error: 'Local database is temporarily unavailable. Please retry sign in.' });
  }
});

app.post('/api/auth/logout', (req: AuthenticatedRequest, res) => {
  const resolved = resolveSessionUser(db, req);
  if (resolved) {
    deleteSession(db, resolved.tokenHash);
    writeAuditLog(db, resolved.user.name, 'Auth', '-', 'Logout', `${resolved.user.name} signed out`);
  }
  clearSessionCookie(res);
  res.json({ ok: true });
});

app.get('/api/auth/me', requireAuth(db), (req: AuthenticatedRequest, res) => {
  res.json({ user: req.user });
});

// User Management APIs (Owner / users_admin only; strictly protects last active Owner)
const createUserSchema = z.object({
  name: z.string().min(2).max(80),
  username: z.string().min(2).max(32).regex(/^[A-Za-z0-9._-]+$/, 'Username may contain letters, numbers, dot, dash, or underscore.'),
  pin: z.string().min(4).max(16),
  role: z.enum(['Owner', 'Manager', 'Cashier', 'Storekeeper']),
  perms: z.record(z.string(), z.boolean()).optional(),
});

const updateUserSchema = z.object({
  name: z.string().min(2).max(80).optional(),
  role: z.enum(['Owner', 'Manager', 'Cashier', 'Storekeeper']).optional(),
  isActive: z.boolean().optional(),
  perms: z.record(z.string(), z.boolean()).optional(),
});

const resetPinSchema = z.object({
  pin: z.string().min(4).max(16),
});

function countActiveOwners(): number {
  const row = dbGet<{ cnt: number }>(
    db,
    "SELECT COUNT(*) as cnt FROM users WHERE role = 'Owner' AND COALESCE(is_active, 1) = 1"
  );
  return row?.cnt || 0;
}

app.get('/api/users', requireAuth(db), requireUsersAdmin, (_req, res) => {
  const rows = dbAll<{
    id: string;
    name: string;
    username: string;
    role: SafeUser['role'];
    perms_json: string;
    is_active: number;
    created_at: string;
    updated_at: string | null;
  }>(
    db,
    `SELECT id, name, username, role, perms_json, COALESCE(is_active, 1) as is_active, created_at, updated_at
     FROM users
     ORDER BY CASE role WHEN 'Owner' THEN 1 WHEN 'Manager' THEN 2 WHEN 'Cashier' THEN 3 ELSE 4 END, name ASC`
  );
  res.json({
    users: rows.map((r) => ({
      id: r.id,
      name: r.name,
      username: r.username,
      role: r.role,
      isActive: r.is_active === 1,
      createdAt: r.created_at,
      updatedAt: r.updated_at || r.created_at,
      perms: normalizePermissions(JSON.parse(r.perms_json || '{}'), r.role),
    })),
  });
});

app.post('/api/users', requireAuth(db), requireUsersAdmin, (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = createUserSchema.safeParse(req.body);
    if (!parsed.success) throw new ApiError(400, parsed.error.issues[0]?.message || 'Invalid user data.');
    const username = parsed.data.username.trim().toUpperCase();
    const exists = dbGet<{ id: string }>(db, 'SELECT id FROM users WHERE UPPER(username) = ?', username);
    if (exists) throw new ApiError(409, `Username '${username}' is already taken.`);

    const id = `u_${crypto.randomUUID().slice(0, 10)}`;
    const perms = normalizePermissions(parsed.data.perms, parsed.data.role);
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO users (id, name, username, pin_hash, role, perms_json, is_active, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, ?)`
    ).run(id, parsed.data.name.trim(), username, hashPin(parsed.data.pin.trim()), parsed.data.role, JSON.stringify(perms), now);

    writeAuditLog(db, req.user!.name, 'Users', username, 'Create User', `Created ${parsed.data.role} account for ${parsed.data.name.trim()}`);
    res.status(201).json({
      user: { id, name: parsed.data.name.trim(), username, role: parsed.data.role, isActive: true, perms, createdAt: now, updatedAt: now },
    });
  } catch (err) {
    next(err);
  }
});

app.put('/api/users/:id', requireAuth(db), requireUsersAdmin, (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = updateUserSchema.safeParse(req.body);
    if (!parsed.success) throw new ApiError(400, parsed.error.issues[0]?.message || 'Invalid update payload.');
    const existing = dbGet<{
      id: string;
      name: string;
      username: string;
      role: SafeUser['role'];
      perms_json: string;
      is_active: number;
    }>(db, 'SELECT id, name, username, role, perms_json, COALESCE(is_active, 1) as is_active FROM users WHERE id = ?', String(req.params.id));
    if (!existing) throw new ApiError(404, 'User not found.');

    const nextRole = parsed.data.role ?? existing.role;
    const nextActive = parsed.data.isActive !== undefined ? parsed.data.isActive : existing.is_active === 1;
    if (existing.role === 'Owner' && existing.is_active === 1 && (!nextActive || nextRole !== 'Owner')) {
      if (countActiveOwners() <= 1) {
        throw new ApiError(400, 'Cannot disable or demote the last active Owner account.');
      }
    }

    const nextName = parsed.data.name?.trim() || existing.name;
    const currentPerms = JSON.parse(existing.perms_json || '{}');
    const nextPerms = normalizePermissions(parsed.data.perms ?? currentPerms, nextRole);
    const now = new Date().toISOString();

    db.prepare(
      `UPDATE users SET name = ?, role = ?, perms_json = ?, is_active = ?, updated_at = ? WHERE id = ?`
    ).run(nextName, nextRole, JSON.stringify(nextPerms), nextActive ? 1 : 0, now, existing.id);

    if (!nextActive) {
      deleteUserSessions(db, existing.id);
    }

    writeAuditLog(
      db,
      req.user!.name,
      'Users',
      existing.username,
      'Update User',
      `Updated ${nextName} (${nextRole}) · Active: ${nextActive ? 'Yes' : 'No'}`
    );
    res.json({
      user: { id: existing.id, name: nextName, username: existing.username, role: nextRole, isActive: nextActive, perms: nextPerms, updatedAt: now },
    });
  } catch (err) {
    next(err);
  }
});

app.post('/api/users/:id/reset-pin', requireAuth(db), requireUsersAdmin, (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = resetPinSchema.safeParse(req.body);
    if (!parsed.success) throw new ApiError(400, 'New PIN must be 4–16 characters.');
    const existing = dbGet<{ id: string; username: string; name: string }>(
      db,
      'SELECT id, username, name FROM users WHERE id = ?',
      String(req.params.id)
    );
    if (!existing) throw new ApiError(404, 'User not found.');
    const now = new Date().toISOString();
    db.prepare('UPDATE users SET pin_hash = ?, updated_at = ? WHERE id = ?').run(
      hashPin(parsed.data.pin.trim()),
      now,
      existing.id
    );
    // Revoke other user's active sessions on PIN reset
    if (existing.id !== req.user!.id) {
      deleteUserSessions(db, existing.id);
    }
    writeAuditLog(db, req.user!.name, 'Users', existing.username, 'Reset PIN', `PIN reset for ${existing.name}`);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

app.post('/api/users/:id/toggle-active', requireAuth(db), requireUsersAdmin, (req: AuthenticatedRequest, res, next) => {
  try {
    const existing = dbGet<{ id: string; username: string; name: string; role: SafeUser['role']; is_active: number }>(
      db,
      'SELECT id, username, name, role, COALESCE(is_active, 1) as is_active FROM users WHERE id = ?',
      String(req.params.id)
    );
    if (!existing) throw new ApiError(404, 'User not found.');
    const nextActive = existing.is_active !== 1;
    if (!nextActive && existing.role === 'Owner' && countActiveOwners() <= 1) {
      throw new ApiError(400, 'Cannot disable the last active Owner account.');
    }
    const now = new Date().toISOString();
    db.prepare('UPDATE users SET is_active = ?, updated_at = ? WHERE id = ?').run(nextActive ? 1 : 0, now, existing.id);
    if (!nextActive) {
      deleteUserSessions(db, existing.id);
    }
    writeAuditLog(
      db,
      req.user!.name,
      'Users',
      existing.username,
      nextActive ? 'Activate User' : 'Disable User',
      `${existing.name} set to ${nextActive ? 'Active' : 'Disabled'}`
    );
    res.json({ ok: true, isActive: nextActive });
  } catch (err) {
    next(err);
  }
});

app.delete('/api/users/:id', requireAuth(db), requireUsersAdmin, (req: AuthenticatedRequest, res, next) => {
  try {
    const existing = dbGet<{ id: string; username: string; name: string; role: SafeUser['role']; is_active: number }>(
      db,
      'SELECT id, username, name, role, COALESCE(is_active, 1) as is_active FROM users WHERE id = ?',
      String(req.params.id)
    );
    if (!existing) throw new ApiError(404, 'User not found.');
    if (existing.id === req.user!.id) {
      throw new ApiError(400, 'You cannot delete the currently signed-in user.');
    }
    if (existing.role === 'Owner' && existing.is_active === 1 && countActiveOwners() <= 1) {
      throw new ApiError(400, 'Cannot delete the last active Owner account.');
    }
    deleteUserSessions(db, existing.id);
    db.prepare('DELETE FROM users WHERE id = ?').run(existing.id);
    writeAuditLog(db, req.user!.name, 'Users', existing.username, 'Delete User', `Deleted user ${existing.name}`);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// Dynamic Stores CRUD (Shop, Godown, or any custom store)
app.get('/api/stores', requireAuth(db), (_req, res) => {
  res.json({ stores: getStores(db) });
});

app.post('/api/stores', requireAuth(db), requirePermission('inventory'), (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = storeSchema.safeParse(req.body);
    if (!parsed.success) throw new ApiError(400, parsed.error.issues[0]?.message || 'Invalid store payload.');
    const name = parsed.data.name.trim();
    const code = (parsed.data.code?.trim() || name.slice(0, 6)).toUpperCase().replace(/[^A-Z0-9]/g, '') || 'STR';
    const dup = dbGet<{ id: string }>(db, 'SELECT id FROM stores WHERE LOWER(name) = LOWER(?)', name);
    if (dup) throw new ApiError(409, `Store '${name}' already exists.`);
    const id = `st_${crypto.randomUUID().slice(0, 8)}`;
    const uniqueCode = `${code}${dbGet<{ id: string }>(db, 'SELECT id FROM stores WHERE code = ?', code) ? Math.floor(Math.random() * 90 + 10) : ''}`;
    db.prepare('INSERT INTO stores (id, name, code, is_active) VALUES (?, ?, ?, 1)').run(id, name, uniqueCode);
    writeAuditLog(db, req.user!.name, 'Stores', uniqueCode, 'Create Store', `Added store: ${name}`);
    res.status(201).json({ store: { id, name, code: uniqueCode, isActive: true }, stores: getStores(db) });
  } catch (err) {
    next(err);
  }
});

app.put('/api/stores/:id', requireAuth(db), requirePermission('inventory'), (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = storeSchema.safeParse(req.body);
    if (!parsed.success) throw new ApiError(400, parsed.error.issues[0]?.message || 'Invalid store update.');
    const existing = dbGet<{ id: string; name: string; code: string; is_active: number }>(
      db,
      'SELECT id, name, code, is_active FROM stores WHERE id = ?',
      String(req.params.id)
    );
    if (!existing) throw new ApiError(404, 'Store not found.');
    const nextName = parsed.data.name.trim();
    const nextCode = parsed.data.code?.trim().toUpperCase() || existing.code;
    const nextActive = parsed.data.isActive !== undefined ? parsed.data.isActive : existing.is_active === 1;
    if (!nextActive) {
      const activeCount = dbGet<{ cnt: number }>(db, 'SELECT COUNT(*) as cnt FROM stores WHERE is_active = 1')?.cnt || 0;
      if (existing.is_active === 1 && activeCount <= 1) {
        throw new ApiError(400, 'At least one store must remain active.');
      }
    }
    runInTransaction(db, () => {
      db.prepare('UPDATE stores SET name = ?, code = ?, is_active = ? WHERE id = ?').run(
        nextName,
        nextCode,
        nextActive ? 1 : 0,
        existing.id
      );
      // Keep existing batch & movement store labels synchronized when a store is renamed
      if (nextName !== existing.name) {
        db.prepare('UPDATE batches SET store = ? WHERE store = ?').run(nextName, existing.name);
        db.prepare('UPDATE stock_movements SET store = ? WHERE store = ?').run(nextName, existing.name);
      }
    });
    writeAuditLog(db, req.user!.name, 'Stores', nextCode, 'Update Store', `Updated store ${existing.name} -> ${nextName}`);
    res.json({ stores: getStores(db) });
  } catch (err) {
    next(err);
  }
});

app.post('/api/stores/:id/toggle-active', requireAuth(db), requirePermission('inventory'), (req: AuthenticatedRequest, res, next) => {
  try {
    const existing = dbGet<{ id: string; name: string; code: string; is_active: number }>(
      db,
      'SELECT id, name, code, is_active FROM stores WHERE id = ?',
      String(req.params.id)
    );
    if (!existing) throw new ApiError(404, 'Store not found.');
    const nextActive = existing.is_active !== 1;
    if (!nextActive) {
      const activeCount = dbGet<{ cnt: number }>(db, 'SELECT COUNT(*) as cnt FROM stores WHERE is_active = 1')?.cnt || 0;
      if (activeCount <= 1) {
        throw new ApiError(400, 'At least one store must remain active.');
      }
    }
    db.prepare('UPDATE stores SET is_active = ? WHERE id = ?').run(nextActive ? 1 : 0, existing.id);
    writeAuditLog(db, req.user!.name, 'Stores', existing.code, nextActive ? 'Activate Store' : 'Deactivate Store', `${existing.name} -> ${nextActive ? 'Active' : 'Inactive'}`);
    res.json({ ok: true, isActive: nextActive, stores: getStores(db) });
  } catch (err) {
    next(err);
  }
});

// Dynamic Categories CRUD
app.post('/api/categories', requireAuth(db), requirePermission('inventory'), (req: AuthenticatedRequest, res, next) => {
  try {
    const name = String(req.body?.name || '').trim();
    if (name.length < 2 || name.length > 40) throw new ApiError(400, 'Category name must be 2–40 characters.');
    const list = getCategories(db);
    if (list.some((c) => c.toLowerCase() === name.toLowerCase())) {
      throw new ApiError(409, `Category '${name}' already exists.`);
    }
    const updated = saveCategories(db, [...list, name]);
    writeAuditLog(db, req.user!.name, 'Inventory', name, 'Create Category', `Added category ${name}`);
    res.status(201).json({ categories: updated });
  } catch (err) {
    next(err);
  }
});

app.delete('/api/categories/:name', requireAuth(db), requirePermission('inventory'), (req: AuthenticatedRequest, res, next) => {
  try {
    const target = decodeURIComponent(String(req.params.name || '')).trim();
    const inUse = dbGet<{ cnt: number }>(db, 'SELECT COUNT(*) as cnt FROM products WHERE LOWER(category) = LOWER(?)', target)?.cnt || 0;
    if (inUse > 0) {
      throw new ApiError(400, `Cannot delete '${target}': ${inUse} product(s) still use this category.`);
    }
    const updated = saveCategories(db, getCategories(db).filter((c) => c.toLowerCase() !== target.toLowerCase()));
    writeAuditLog(db, req.user!.name, 'Inventory', target, 'Delete Category', `Deleted category ${target}`);
    res.json({ categories: updated });
  } catch (err) {
    next(err);
  }
});

// Dynamic Cities / Areas CRUD
app.post('/api/areas', requireAuth(db), requirePermission('accounts'), (req: AuthenticatedRequest, res, next) => {
  try {
    const name = String(req.body?.name || '').trim();
    if (name.length < 2 || name.length > 60) throw new ApiError(400, 'City / area name must be 2–60 characters.');
    const list = getAreas(db);
    if (list.some((a) => a.toLowerCase() === name.toLowerCase())) {
      throw new ApiError(409, `City / area '${name}' already exists.`);
    }
    const updated = saveAreas(db, [...list, name]);
    writeAuditLog(db, req.user!.name, 'Accounts', name, 'Create Area', `Added city/area ${name}`);
    res.status(201).json({ areas: updated });
  } catch (err) {
    next(err);
  }
});

app.delete('/api/areas/:name', requireAuth(db), requirePermission('accounts'), (req: AuthenticatedRequest, res, next) => {
  try {
    const target = decodeURIComponent(String(req.params.name || '')).trim();
    const list = getAreas(db);
    if (list.length <= 1) throw new ApiError(400, 'At least one city/area must remain.');
    const updated = saveAreas(db, list.filter((a) => a.toLowerCase() !== target.toLowerCase()));
    writeAuditLog(db, req.user!.name, 'Accounts', target, 'Delete Area', `Removed city/area ${target}`);
    res.json({ areas: updated });
  } catch (err) {
    next(err);
  }
});

// Dynamic Policies CRUD
app.post('/api/policies', requireAuth(db), requirePermission('accounts'), (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = policySchema.safeParse(req.body);
    if (!parsed.success) throw new ApiError(400, parsed.error.issues[0]?.message || 'Invalid policy payload.');
    const code = parsed.data.code.trim();
    const exists = dbGet<{ code: string }>(db, 'SELECT code FROM policies WHERE code = ?', code);
    if (exists) throw new ApiError(409, `Policy '${code}' already exists.`);
    db.prepare('INSERT INTO policies (code, name, type, ref_code, disc) VALUES (?, ?, ?, ?, ?)').run(
      code,
      parsed.data.name.trim(),
      parsed.data.type.trim(),
      (parsed.data.ref || '').trim(),
      round2(Number(parsed.data.disc || 0))
    );
    writeAuditLog(db, req.user!.name, 'Policies', code, 'Create Policy', `Added policy ${code} (${parsed.data.disc || 0}%)`);
    res.status(201).json({ policies: loadPolicies() });
  } catch (err) {
    next(err);
  }
});

app.put('/api/policies/:code', requireAuth(db), requirePermission('accounts'), (req: AuthenticatedRequest, res, next) => {
  try {
    const targetCode = decodeURIComponent(String(req.params.code));
    const parsed = policySchema.partial().safeParse(req.body);
    if (!parsed.success) throw new ApiError(400, parsed.error.issues[0]?.message || 'Invalid policy update.');
    const existing = dbGet<{ code: string; name: string; type: string; ref_code: string; disc: number }>(
      db,
      'SELECT * FROM policies WHERE code = ?',
      targetCode
    );
    if (!existing) throw new ApiError(404, 'Policy not found.');
    db.prepare('UPDATE policies SET name = ?, type = ?, ref_code = ?, disc = ? WHERE code = ?').run(
      parsed.data.name?.trim() ?? existing.name,
      parsed.data.type?.trim() ?? existing.type,
      parsed.data.ref !== undefined ? parsed.data.ref.trim() : existing.ref_code,
      parsed.data.disc !== undefined ? round2(parsed.data.disc) : existing.disc,
      targetCode
    );
    writeAuditLog(db, req.user!.name, 'Policies', targetCode, 'Update Policy', `Updated policy ${targetCode}`);
    res.json({ policies: loadPolicies() });
  } catch (err) {
    next(err);
  }
});

app.delete('/api/policies/:code', requireAuth(db), requirePermission('accounts'), (req: AuthenticatedRequest, res, next) => {
  try {
    const targetCode = decodeURIComponent(String(req.params.code));
    const count = dbGet<{ cnt: number }>(db, 'SELECT COUNT(*) as cnt FROM policies')?.cnt || 0;
    if (count <= 1) throw new ApiError(400, 'At least one policy must remain.');
    db.prepare('DELETE FROM policies WHERE code = ?').run(targetCode);
    writeAuditLog(db, req.user!.name, 'Policies', targetCode, 'Delete Policy', `Deleted policy ${targetCode}`);
    res.json({ policies: loadPolicies() });
  } catch (err) {
    next(err);
  }
});

// Full role-scoped bootstrap for authenticated users
app.get('/api/bootstrap', requireAuth(db), (req: AuthenticatedRequest, res) => {
  const user = req.user!;
  const shop = getShopSettings(db);
  const canSeePurchaseRates = user.perms.purchaseRate;
  const canSeeOwnerDashboard = user.role === 'Owner' && user.perms.dashboard;

  const accountsRaw = dbAll<{
    id: string;
    code: string;
    name: string;
    category: AccountCategory;
    roles_json?: string;
    area: string;
    phone: string;
    guarantor: string;
    limit_amount: number;
    open_dr: number;
    open_cr: number;
    last_tally: string;
    is_system: number;
  }>(db, 'SELECT * FROM accounts ORDER BY is_system DESC, category ASC, name ASC');

  const accounts = accountsRaw.map((row) => {
    const acc = mapAccount(row);
    // Cash/Bank balances are restricted to users with dashboard, ledger, payments, or trial access
    const showBalance =
      acc.category === 'Customer' ||
      acc.category === 'Supplier' ||
      acc.category === 'Other' ||
      user.perms.ledger ||
      user.perms.payments ||
      user.perms.trial ||
      canSeeOwnerDashboard;
    return {
      ...acc,
      balance: acc.isSystem ? 0 : showBalance ? getAccountBalance(db, acc.id) : undefined,
    };
  });

  const heldOrders = dbAll<{
    id: string;
    account_id: string;
    policy: string;
    bill_mode: string;
    items_json: string;
    note: string;
    created_by: string;
    created_at: string;
  }>(db, 'SELECT id, account_id, policy, bill_mode, items_json, note, created_by, created_at FROM held_orders ORDER BY created_at DESC').map<HeldOrder>((h) => ({
    id: h.id,
    accountId: h.account_id,
    policy: h.policy,
    billMode: (h.bill_mode as HeldOrder['billMode']) || 'Sales',
    items: JSON.parse(h.items_json),
    note: h.note,
    createdBy: h.created_by,
    createdAt: h.created_at,
  }));

  const auditLogs = user.perms.audit
    ? db
        .prepare(
          'SELECT id, ts, user_name as userName, module, voucher, action, details FROM audit_logs ORDER BY id DESC LIMIT 100'
        )
        .all()
    : [];

  const stockMovements = user.perms.inventory
    ? dbAll<StockMovement>(
        db,
        `SELECT id, batch_id as batchId, product_id as productId, movement_type as movementType,
                qty_delta as qtyDelta, store, voucher_no as voucherNo, remarks, created_by as createdBy, created_at as createdAt
         FROM stock_movements ORDER BY created_at DESC, id DESC LIMIT 100`
      )
    : [];

  const creditOverrides =
    user.perms.audit || user.perms.ledger
      ? dbAll<CreditOverrideLog>(
          db,
          `SELECT o.id, o.voucher_no as voucherNo, o.account_id as accountId, a.name as accountName,
                  o.requested_by as requestedBy, o.approved_by as approvedBy, o.approved_role as approvedRole,
                  o.override_type as overrideType, o.previous_balance as previousBalance, o.new_credit as newCredit,
                  o.projected_balance as projectedBalance, o.credit_limit as creditLimit, o.reason, o.created_at as createdAt
           FROM credit_overrides o
           JOIN accounts a ON a.id = o.account_id
           ORDER BY o.created_at DESC LIMIT 100`
        )
      : [];

  res.json({
    shop: {
      name: shop.name,
      company: shop.company,
      tagline: shop.tagline,
      address: shop.address,
      city: shop.city,
      phone: shop.phone,
      ntn: shop.ntn,
      receiptFooter: shop.receiptFooter,
      logoDataUrl: shop.logoDataUrl,
      receipt: shop.receipt,
      appStatus: shop.appStatus,
      workingDate: shop.workingDate,
    },
    user,
    stores: getStores(db),
    categories: getCategories(db),
    areas: getAreas(db),
    policies: loadPolicies(),
    products: loadProducts(canSeePurchaseRates),
    batches: loadBatches(),
    accounts,
    heldOrders,
    transactions: user.perms.ledger || user.perms.payments || canSeeOwnerDashboard ? loadTransactionsWithItems(80) : [],
    auditLogs,
    stockMovements,
    creditOverrides,
    khataSettings: getKhataSettings(db),
    roleCards: loadRoleCards(),
    license: getLicenseState(db, true),
    canSeeOwnerDashboard,
    canSeePurchaseRates,
  });
});

// Products (purchasePrice strictly stripped unless caller has purchaseRate permission!)
app.get('/api/products', (req, res) => {
  const resolved = resolveSessionUser(db, req);
  const includePurchase = Boolean(resolved?.user.perms.purchaseRate);
  res.json({ products: loadProducts(includePurchase), purchaseRateVisible: includePurchase });
});

app.post('/api/products', requireAuth(db), requirePermission('inventory'), (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = createProductSchema.safeParse(req.body);
    if (!parsed.success) throw new ApiError(400, parsed.error.issues[0]?.message || 'Invalid product payload.');
    const result = executeCreateProduct(db, req.user!, {
      ...parsed.data,
      idempotencyKey: getIdempotencyKey(req, parsed.data.idempotencyKey),
    });
    res.status(201).json(result);
  } catch (err) {
    next(err);
  }
});

app.patch('/api/products/:id', requireAuth(db), requirePermission('inventory'), (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = updateProductSchema.safeParse(req.body);
    if (!parsed.success) throw new ApiError(400, parsed.error.issues[0]?.message || 'Invalid update payload.');
    const existing = dbGet<{
      id: string;
      name: string;
      category: string;
      company: string;
      pack: string;
      units_per_carton: number;
      sale_price: number;
      purchase_price: number;
      min_stock: number;
      supplier_return_enabled: number;
    }>(db, 'SELECT id, name, category, company, pack, units_per_carton, sale_price, purchase_price, min_stock, COALESCE(supplier_return_enabled, 0) as supplier_return_enabled FROM products WHERE id = ?', String(req.params.id));
    if (!existing) throw new ApiError(404, 'Product not found.');

    if (parsed.data.purchasePrice !== undefined && !req.user!.perms.purchaseRate) {
      throw new ApiError(403, 'Only the Owner can modify purchase rates.');
    }

    db.prepare(
      `UPDATE products
       SET name = ?, category = ?, company = ?, pack = ?, units_per_carton = ?,
           sale_price = ?, purchase_price = ?, min_stock = ?, supplier_return_enabled = ?
       WHERE id = ?`
    ).run(
      parsed.data.name ?? existing.name,
      parsed.data.category ?? existing.category,
      parsed.data.company ?? existing.company,
      parsed.data.pack ?? existing.pack,
      parsed.data.unitsPerCarton ?? existing.units_per_carton,
      parsed.data.salePrice ?? existing.sale_price,
      parsed.data.purchasePrice ?? existing.purchase_price,
      parsed.data.minStock ?? existing.min_stock,
      parsed.data.supplierReturnEnabled !== undefined
        ? parsed.data.supplierReturnEnabled
          ? 1
          : 0
        : existing.supplier_return_enabled,
      existing.id
    );
    writeAuditLog(db, req.user!.name, 'Inventory', existing.id, 'UpdateProduct', `Updated ${parsed.data.name ?? existing.name}`);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

function verifyOwnerPinOrThrow(rawPin: unknown): { id: string; name: string } {
  const pin = String(rawPin ?? '').trim();
  if (pin.length < 4) {
    throw new ApiError(403, 'Owner PIN is required.');
  }
  const owners = dbAll<{ id: string; name: string; pin_hash: string }>(
    db,
    "SELECT id, name, pin_hash FROM users WHERE role = 'Owner' AND is_active = 1"
  );
  const matched = owners.find((o) => verifyPin(pin, o.pin_hash));
  if (!matched) {
    throw new ApiError(403, 'Invalid Owner PIN.');
  }
  return { id: matched.id, name: matched.name };
}

function readOwnerPinFromRequest(req: Request): string {
  const headerPin = req.headers['x-owner-pin'];
  if (typeof headerPin === 'string' && headerPin.trim()) return headerPin.trim();
  const body = req.body as { ownerPin?: unknown } | undefined;
  if (body && typeof body.ownerPin === 'string' && body.ownerPin.trim()) return body.ownerPin.trim();
  return '';
}

const verifyOwnerPinSchema = z.object({
  pin: z.string().min(4).max(32),
});

app.post('/api/auth/verify-owner-pin', requireAuth(db), (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = verifyOwnerPinSchema.safeParse(req.body);
    if (!parsed.success) throw new ApiError(400, 'Enter a valid Owner PIN / password.');
    const owner = verifyOwnerPinOrThrow(parsed.data.pin);
    writeAuditLog(
      db,
      req.user!.name,
      'Security',
      '-',
      'OWNER_PIN_VERIFIED',
      `Owner PIN verified (${owner.name})`
    );
    res.json({ ok: true, ownerName: owner.name });
  } catch (err) {
    next(err);
  }
});

app.get('/api/products/:id/delete-info', requireAuth(db), requirePermission('inventory'), (req, res, next) => {
  try {
    const productId = String(req.params.id);
    const existing = dbGet<{ id: string; name: string }>(db, 'SELECT id, name FROM products WHERE id = ?', productId);
    if (!existing) throw new ApiError(404, 'Product not found.');
    const voucherLineCount =
      dbGet<{ cnt: number }>(db, 'SELECT COUNT(*) as cnt FROM transaction_items WHERE product_id = ?', productId)?.cnt || 0;
    const batchStats = dbGet<{ cnt: number; qty: number }>(
      db,
      'SELECT COUNT(*) as cnt, COALESCE(SUM(qty), 0) as qty FROM batches WHERE product_id = ?',
      productId
    );
    res.json({
      id: existing.id,
      name: existing.name,
      voucherLineCount: Number(voucherLineCount),
      batchCount: Number(batchStats?.cnt || 0),
      stockQty: round2(Number(batchStats?.qty || 0)),
    });
  } catch (err) {
    next(err);
  }
});

app.delete('/api/products/:id', requireAuth(db), requirePermission('inventory'), (req: AuthenticatedRequest, res, next) => {
  try {
    const productId = String(req.params.id);
    const existing = dbGet<{ id: string; name: string }>(db, 'SELECT id, name FROM products WHERE id = ?', productId);
    if (!existing) throw new ApiError(404, 'Product not found.');
    const txRefs =
      dbGet<{ cnt: number }>(db, 'SELECT COUNT(*) as cnt FROM transaction_items WHERE product_id = ?', productId)?.cnt || 0;
    const batchStats = dbGet<{ cnt: number; qty: number }>(
      db,
      'SELECT COUNT(*) as cnt, COALESCE(SUM(qty), 0) as qty FROM batches WHERE product_id = ?',
      productId
    );
    const stockQty = round2(Number(batchStats?.qty || 0));
    const batchCount = Number(batchStats?.cnt || 0);
    const ownerPin = readOwnerPinFromRequest(req);

    let ownerName = '';
    if (txRefs > 0 || stockQty > 0 || batchCount > 0 || ownerPin) {
      if (!ownerPin) {
        res.status(403).json({
          error: `Owner PIN required to delete '${existing.name}' (${txRefs} voucher line(s), ${stockQty} units in stock).`,
          requiresOwnerPin: true,
          voucherLineCount: txRefs,
          batchCount,
          stockQty,
        });
        return;
      }
      ownerName = verifyOwnerPinOrThrow(ownerPin).name;
    }

    runInTransaction(db, () => {
      db.prepare('DELETE FROM batches WHERE product_id = ?').run(productId);
      db.prepare('DELETE FROM products WHERE id = ?').run(productId);
    });
    writeAuditLog(
      db,
      req.user!.name,
      'Inventory',
      productId,
      'PRODUCT_DELETED',
      `Deleted product '${existing.name}' (voucherLines=${txRefs}, batchesRemoved=${batchCount}, stockCleared=${stockQty}${ownerName ? `, ownerApprovedBy=${ownerName}` : ''})`
    );
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// Batches & Stock-In
app.get('/api/batches', requireAuth(db), (_req, res) => {
  res.json({ batches: loadBatches() });
});

app.post('/api/batches', requireAuth(db), requirePermission('inventory'), (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = addBatchSchema.safeParse(req.body);
    if (!parsed.success) throw new ApiError(400, parsed.error.issues[0]?.message || 'Invalid batch payload.');
    const result = runInTransaction(db, () => {
      const prod = dbGet<{
        id: string;
        name: string;
        units_per_carton: number;
      }>(db, 'SELECT id, name, units_per_carton FROM products WHERE id = ?', parsed.data.productId);
      if (!prod) throw new ApiError(404, 'Product not found.');
      const id = `b_${crypto.randomUUID().slice(0, 10)}`;
      const packType =
        parsed.data.packType || (prod.units_per_carton > 1 && parsed.data.qty >= prod.units_per_carton ? 'Carton' : 'Loose');
      db.prepare(
        `INSERT INTO batches (id, product_id, batch_no, store, expiry, qty, pack_type, parent_batch_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`
      ).run(id, prod.id, parsed.data.batchNo.trim(), parsed.data.store, parsed.data.expiry, parsed.data.qty, packType);

      const shop = getShopSettings(db);
      db.prepare(
        `INSERT INTO stock_movements (id, batch_id, product_id, movement_type, qty_delta, store, voucher_no, remarks, created_by, created_at)
         VALUES (?, ?, ?, 'PURCHASE', ?, ?, ?, ?, ?, ?)`
      ).run(
        `mv_${crypto.randomUUID().slice(0, 12)}`,
        id,
        prod.id,
        parsed.data.qty,
        parsed.data.store,
        `STK-${parsed.data.batchNo.trim()}`,
        `Manual stock-in batch ${parsed.data.batchNo}`,
        req.user!.username,
        `${shop.workingDate} ${new Date().toTimeString().slice(0, 5)}`
      );
      writeAuditLog(db, req.user!.name, 'Inventory', parsed.data.batchNo, 'StockIn', `Added ${parsed.data.qty} u of ${prod.name} (${parsed.data.store})`);
      return { id, batchNo: parsed.data.batchNo.trim(), qty: parsed.data.qty };
    });
    res.status(201).json(result);
  } catch (err) {
    next(err);
  }
});

// Atomic Carton-to-Bottle Repack
app.post('/api/batches/repack', requireAuth(db), requirePermission('inventory'), (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = repackSchema.safeParse(req.body);
    if (!parsed.success) throw new ApiError(400, parsed.error.issues[0]?.message || 'Invalid repack payload.');
    const result = executeRepack(db, req.user!, {
      ...parsed.data,
      idempotencyKey: getIdempotencyKey(req, parsed.data.idempotencyKey),
    });
    res.json(result);
  } catch (err) {
    next(err);
  }
});

// Atomic Return Expired/Expiring Batch to Supplier
app.post(
  '/api/batches/return-supplier',
  requireAuth(db),
  requirePermission('inventory'),
  (req: AuthenticatedRequest, res, next) => {
    try {
      const parsed = returnSupplierSchema.safeParse(req.body);
      if (!parsed.success) throw new ApiError(400, parsed.error.issues[0]?.message || 'Invalid supplier return payload.');
      const result = executeReturnSupplier(db, req.user!, {
        ...parsed.data,
        idempotencyKey: getIdempotencyKey(req, parsed.data.idempotencyKey),
      });
      res.json(result);
    } catch (err) {
      next(err);
    }
  }
);

// Atomic Purchase Entry with Landed Cost + Split Receiving across dynamic stores
app.post('/api/purchases', requireAuth(db), requirePermission('inventory'), (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = purchaseSplitSchema.safeParse(req.body);
    if (!parsed.success) throw new ApiError(400, parsed.error.issues[0]?.message || 'Invalid purchase payload.');
    const result = executePurchase(db, req.user!, {
      ...parsed.data,
      idempotencyKey: getIdempotencyKey(req, parsed.data.idempotencyKey),
    });
    res.status(201).json(result);
  } catch (err) {
    next(err);
  }
});

// Invoices (POS Sales, Sales Return, Purchase, Purchase Return)
app.post('/api/invoices', requireAuth(db), requirePermission('pos'), (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = invoiceSchema.safeParse(req.body);
    if (!parsed.success) throw new ApiError(400, parsed.error.issues[0]?.message || 'Invalid invoice payload.');
    const result = executeInvoice(db, req.user!, {
      ...parsed.data,
      idempotencyKey: getIdempotencyKey(req, parsed.data.idempotencyKey),
    });
    res.status(201).json(result);
  } catch (err) {
    next(err);
  }
});

// Last sale price hint per product for a specific customer (read-only hint in POS)
app.get('/api/customers/:accountId/last-prices', requireAuth(db), (req: AuthenticatedRequest, res) => {
  const prices = getCustomerLastPrices(db, String(req.params.accountId));
  res.json({ prices });
});

// Payments, Banking & Policy Adjustment Vouchers
const handleVoucherPost = (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const parsed = voucherSchema.safeParse(req.body);
    if (!parsed.success) throw new ApiError(400, parsed.error.issues[0]?.message || 'Invalid voucher payload.');
    const result = executeVoucher(db, req.user!, {
      ...parsed.data,
      idempotencyKey: getIdempotencyKey(req, parsed.data.idempotencyKey),
    });
    res.status(201).json(result);
  } catch (err) {
    next(err);
  }
};
app.post('/api/vouchers', requireAuth(db), requirePermission('payments'), handleVoucherPost);
app.post('/api/vouchers/payment', requireAuth(db), requirePermission('payments'), handleVoucherPost);

// Immutable Voucher Reversal / Adjustment (never mutates/deletes original posted row)
app.post('/api/vouchers/reverse', requireAuth(db), requirePermission('ledger'), (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = reverseVoucherSchema.safeParse(req.body);
    if (!parsed.success) throw new ApiError(400, parsed.error.issues[0]?.message || 'Invalid reversal payload.');
    const result = executeReverseVoucher(db, req.user!, {
      ...parsed.data,
      idempotencyKey: getIdempotencyKey(req, parsed.data.idempotencyKey),
    });
    res.status(201).json(result);
  } catch (err) {
    next(err);
  }
});

// Audited manual ledger cell edit (Debit, Credit, Date, Policy, PR, Remarks) + Undo/Redo
app.post('/api/ledger/cell-edit', requireAuth(db), requirePermission('ledger'), (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = ledgerCellEditSchema.safeParse(req.body);
    if (!parsed.success) throw new ApiError(400, parsed.error.issues[0]?.message || 'Invalid cell edit payload.');
    const result = executeLedgerCellEdit(db, req.user!, parsed.data);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

app.post('/api/ledger/adj-undo-redo', requireAuth(db), requirePermission('ledger'), (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = undoAdjVoucherSchema.safeParse(req.body);
    if (!parsed.success) throw new ApiError(400, parsed.error.issues[0]?.message || 'Invalid adjustment undo/redo payload.');
    const result = executeUndoAdjVoucher(db, req.user!, parsed.data);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

// Audited manual ledger row add + Undo/Redo
app.post('/api/ledger/manual-row', requireAuth(db), requirePermission('ledger'), (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = manualLedgerRowSchema.safeParse(req.body);
    if (!parsed.success) throw new ApiError(400, parsed.error.issues[0]?.message || 'Invalid manual ledger row payload.');
    const result = executeAddManualLedgerRow(db, req.user!, parsed.data);
    res.status(201).json(result);
  } catch (err) {
    next(err);
  }
});

app.post('/api/ledger/manual-row-undo-redo', requireAuth(db), requirePermission('ledger'), (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = undoManualLedgerRowSchema.safeParse(req.body);
    if (!parsed.success) throw new ApiError(400, parsed.error.issues[0]?.message || 'Invalid manual row undo/redo payload.');
    const result = executeUndoManualLedgerRow(db, req.user!, parsed.data);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

// Unified Khata APIs (same ledger engine for Customer & Supplier Khata)
app.get('/api/khata/summary', requireAuth(db), (req: AuthenticatedRequest, res, next) => {
  try {
    if (!req.user!.perms.trial && !req.user!.perms.ledger && req.user!.role !== 'Owner') {
      throw new ApiError(403, 'Khata / Trial permission required.');
    }
    const partyParam = String(req.query.partyType || 'Both');
    const partyType: 'Customer' | 'Supplier' | 'Both' =
      partyParam === 'Customer' || partyParam === 'Supplier' ? partyParam : 'Both';
    const from =
      typeof req.query.from === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.from)
        ? req.query.from
        : '2026-01-01';
    const to =
      typeof req.query.to === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.to)
        ? req.query.to
        : '2026-12-31';
    const area = typeof req.query.area === 'string' ? req.query.area : 'ALL';
    const q = typeof req.query.q === 'string' ? req.query.q : '';
    const overdueOnly = req.query.overdueOnly === '1' || req.query.overdueOnly === 'true';

    res.json(getKhataSummary(db, { partyType, q, area, from, to, overdueOnly }));
  } catch (err) {
    next(err);
  }
});

app.get('/api/khata/:accountId/ledger', requireAuth(db), (req: AuthenticatedRequest, res, next) => {
  try {
    if (!req.user!.perms.ledger && !req.user!.perms.trial && req.user!.role !== 'Owner') {
      throw new ApiError(403, 'Ledger permission required.');
    }
    const from =
      typeof req.query.from === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.from)
        ? req.query.from
        : '2026-01-01';
    const to =
      typeof req.query.to === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.to)
        ? req.query.to
        : '2026-12-31';
    const ledger = buildPartnerLedger(db, req.params.accountId, from, to);
    if (!ledger) throw new ApiError(404, 'Account not found.');
    res.json(ledger);
  } catch (err) {
    next(err);
  }
});

app.post('/api/khata/credit-check', requireAuth(db), requirePermission('pos'), (req, res, next) => {
  try {
    const parsed = creditCheckSchema.safeParse(req.body);
    if (!parsed.success) throw new ApiError(400, parsed.error.issues[0]?.message || 'Invalid credit-check payload.');
    res.json(checkCreditSafety(db, parsed.data.accountId, parsed.data.newCredit, parsed.data.type || 'Sales'));
  } catch (err) {
    next(err);
  }
});

app.post('/api/khata/settings', requireAuth(db), (req: AuthenticatedRequest, res, next) => {
  try {
    if (req.user!.role !== 'Owner' && req.user!.role !== 'Manager') {
      throw new ApiError(403, 'Only Owner or Manager can update Khata credit controls.');
    }
    const parsed = khataSettingsSchema.safeParse(req.body);
    if (!parsed.success) throw new ApiError(400, 'Invalid Khata settings.');
    const updated = setKhataSettings(db, parsed.data);
    writeAuditLog(
      db,
      req.user!.name,
      'Khata Settings',
      '-',
      'Update',
      `Hard Block on Overdue: ${updated.hardBlockOverdue ? 'ON' : 'OFF'} · Grace Days: ${updated.overdueGraceDays}`
    );
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

app.get('/api/credit-overrides', requireAuth(db), (req: AuthenticatedRequest, res, next) => {
  try {
    if (!req.user!.perms.audit && req.user!.role !== 'Owner' && req.user!.role !== 'Manager') {
      throw new ApiError(403, 'Audit or Supervisor permission required.');
    }
    const overrides = dbAll<CreditOverrideLog>(
      db,
      `SELECT o.id, o.voucher_no as voucherNo, o.account_id as accountId, a.name as accountName,
              o.requested_by as requestedBy, o.approved_by as approvedBy, o.approved_role as approvedRole,
              o.override_type as overrideType, o.previous_balance as previousBalance, o.new_credit as newCredit,
              o.projected_balance as projectedBalance, o.credit_limit as creditLimit, o.reason, o.created_at as createdAt
       FROM credit_overrides o
       JOIN accounts a ON a.id = o.account_id
       ORDER BY o.created_at DESC LIMIT 200`
    );
    res.json({ creditOverrides: overrides });
  } catch (err) {
    next(err);
  }
});

// Accounts (multi-role entities + dynamic Banks)
app.get('/api/accounts', requireAuth(db), (_req, res) => {
  const rows = dbAll<{
    id: string;
    code: string;
    name: string;
    category: AccountCategory;
    roles_json?: string;
    area: string;
    phone: string;
    guarantor: string;
    limit_amount: number;
    open_dr: number;
    open_cr: number;
    last_tally: string;
    is_system: number;
  }>(db, 'SELECT * FROM accounts ORDER BY is_system DESC, category ASC, name ASC');
  const accounts = rows.map((r) => {
    const acc = mapAccount(r);
    return { ...acc, balance: acc.isSystem ? 0 : getAccountBalance(db, acc.id) };
  });
  res.json({ accounts });
});

app.post('/api/accounts', requireAuth(db), (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = createAccountSchema.safeParse(req.body);
    if (!parsed.success) throw new ApiError(400, parsed.error.issues[0]?.message || 'Invalid account payload.');
    const roles: AccountRole[] =
      parsed.data.roles && parsed.data.roles.length > 0
        ? parsed.data.roles
        : parsed.data.category === 'Bank'
        ? ['Banking']
        : parsed.data.category === 'Cash'
        ? ['Cash']
        : parsed.data.category === 'Supplier'
        ? ['Supplier']
        : parsed.data.category === 'Other'
        ? ['Other']
        : ['Customer'];
    const hasOpeningBalance =
      Number(parsed.data.openingBalance || 0) > 0 ||
      Number(parsed.data.secondaryOpeningBalance || 0) > 0 ||
      Number(parsed.data.openDr || 0) > 0 ||
      Number(parsed.data.openCr || 0) > 0;
    const isQuickParty =
      !hasOpeningBalance &&
      ((req.user!.perms.pos && roles.length === 1 && roles[0] === 'Customer' && Number(parsed.data.limitAmount || 0) === 0) ||
        (req.user!.perms.inventory && roles.length === 1 && roles[0] === 'Supplier'));
    if (!req.user!.perms.accounts && !isQuickParty && req.user!.role !== 'Owner') {
      throw new ApiError(
        403,
        hasOpeningBalance
          ? 'Accounts or Owner permission required to set an opening balance.'
          : 'Accounts permission required to create this entity.'
      );
    }
    const primaryCat: AccountCategory =
      parsed.data.category ||
      (roles.includes('Customer')
        ? 'Customer'
        : roles.includes('Supplier')
        ? 'Supplier'
        : roles.includes('Banking')
        ? 'Bank'
        : roles.includes('Cash')
        ? 'Cash'
        : 'Other');
    const result = executeCreateAccount(db, req.user!, {
      ...parsed.data,
      category: primaryCat,
      roles,
      idempotencyKey: getIdempotencyKey(req, parsed.data.idempotencyKey),
    });
    res.status(201).json(result);
  } catch (err) {
    next(err);
  }
});

app.put('/api/accounts/:id', requireAuth(db), requirePermission('accounts'), (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = updateAccountSchema.safeParse(req.body);
    if (!parsed.success) throw new ApiError(400, parsed.error.issues[0]?.message || 'Invalid account update.');
    const accId = String(req.params.id);
    const existing = dbGet<{
      id: string;
      code: string;
      name: string;
      category: AccountCategory;
      roles_json: string;
      area: string;
      phone: string;
      guarantor: string;
      limit_amount: number;
      open_dr: number;
      open_cr: number;
      is_system: number;
    }>(db, 'SELECT * FROM accounts WHERE id = ?', accId);
    if (!existing) throw new ApiError(404, 'Account not found.');
    if (existing.is_system === 1) throw new ApiError(400, 'System Walk-in account cannot be modified.');

    const nextRoles: AccountRole[] = parsed.data.roles?.length
      ? Array.from(new Set(parsed.data.roles))
      : JSON.parse(existing.roles_json || '[]');
    const nextCat: AccountCategory =
      parsed.data.category ??
      (nextRoles.includes('Customer')
        ? 'Customer'
        : nextRoles.includes('Supplier')
        ? 'Supplier'
        : nextRoles.includes('Banking')
        ? 'Bank'
        : nextRoles.includes('Cash')
        ? 'Cash'
        : nextRoles.length > 0
        ? 'Other'
        : existing.category);

    db.prepare(
      `UPDATE accounts
       SET name = ?, category = ?, roles_json = ?, area = ?, phone = ?, guarantor = ?,
           limit_amount = ?, open_dr = ?, open_cr = ?
       WHERE id = ?`
    ).run(
      parsed.data.name?.trim() ?? existing.name,
      nextCat,
      JSON.stringify(nextRoles.length ? nextRoles : [nextCat === 'Bank' ? 'Banking' : nextCat]),
      parsed.data.area?.trim() ?? existing.area,
      parsed.data.phone !== undefined ? parsed.data.phone.trim() : existing.phone,
      parsed.data.guarantor !== undefined ? parsed.data.guarantor.trim() : existing.guarantor,
      parsed.data.limitAmount !== undefined ? round2(parsed.data.limitAmount) : existing.limit_amount,
      parsed.data.openDr !== undefined ? round2(parsed.data.openDr) : existing.open_dr,
      parsed.data.openCr !== undefined ? round2(parsed.data.openCr) : existing.open_cr,
      accId
    );
    writeAuditLog(db, req.user!.name, 'Accounts', existing.code, 'Update Account', `Updated ${parsed.data.name ?? existing.name}`);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

app.delete('/api/accounts/:id', requireAuth(db), (req: AuthenticatedRequest, res, next) => {
  try {
    const isKhataDelete = req.query.khata === '1';
    const user = req.user!;
    const hasPerm =
      user.role === 'Owner' ||
      user.perms.accounts ||
      (isKhataDelete && (user.perms.customer_khata || user.perms.supplier_khata || user.perms.ledger));
    if (!hasPerm) {
      throw new ApiError(403, 'Permission denied.');
    }

    const accId = String(req.params.id);
    const existing = dbGet<{ id: string; code: string; name: string; is_system: number; category: string }>(
      db,
      'SELECT id, code, name, is_system, category FROM accounts WHERE id = ?',
      accId
    );
    if (!existing) throw new ApiError(404, 'Account not found.');
    if (existing.is_system === 1) throw new ApiError(400, 'System Walk-in account cannot be deleted.');
    if (existing.category === 'Cash') {
      const cashCnt = dbGet<{ cnt: number }>(db, "SELECT COUNT(*) as cnt FROM accounts WHERE category = 'Cash'")?.cnt || 0;
      if (cashCnt <= 1) throw new ApiError(400, 'At least one Cash account must remain.');
    }
    const txCnt =
      dbGet<{ cnt: number }>(
        db,
        'SELECT COUNT(*) as cnt FROM transactions WHERE account_id = ? OR counter_id = ?',
        accId,
        accId
      )?.cnt || 0;
    const ownerPin = readOwnerPinFromRequest(req);

    let ownerName = '';
    if (isKhataDelete || txCnt > 0 || ownerPin) {
      if (!ownerPin) {
        res.status(403).json({
          error: `Owner PIN required to delete '${existing.name}' (${txCnt} linked transaction(s)).`,
          requiresOwnerPin: true,
          txCount: txCnt,
        });
        return;
      }
      ownerName = verifyOwnerPinOrThrow(ownerPin).name;
    }

    runInTransaction(db, () => {
      db.prepare('DELETE FROM credit_overrides WHERE account_id = ?').run(accId);
      db.prepare('DELETE FROM held_orders WHERE account_id = ?').run(accId);
      db.prepare('DELETE FROM transactions WHERE account_id = ?').run(accId);
      db.prepare('UPDATE transactions SET counter_id = NULL WHERE counter_id = ?').run(accId);
      db.prepare('DELETE FROM accounts WHERE id = ?').run(accId);
    });

    const auditAction = isKhataDelete ? 'KHATA_DELETED' : 'Delete Account';
    writeAuditLog(
      db,
      req.user!.name,
      isKhataDelete ? 'Khata' : 'Accounts',
      existing.code,
      auditAction,
      `Deleted ${existing.name} (linkedTx=${txCnt}${ownerName ? `, ownerApprovedBy=${ownerName}` : ''})`
    );
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// 15-Column Partner Ledger (alias to exact same unified engine)
app.get('/api/accounts/:id/ledger', requireAuth(db), requirePermission('ledger'), (req, res, next) => {
  try {
    const from = typeof req.query.from === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.from) ? req.query.from : '2026-01-01';
    const to = typeof req.query.to === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.to) ? req.query.to : '2026-12-31';
    const ledger = buildPartnerLedger(db, req.params.id, from, to);
    if (!ledger) throw new ApiError(404, 'Account not found.');
    res.json(ledger);
  } catch (err) {
    next(err);
  }
});

// Trial Balance & Udhar Recovery
app.get('/api/trial', requireAuth(db), requirePermission('trial'), (_req, res) => {
  res.json(getTrialBalance(db));
});

app.get('/api/accounting/reconciliation', requireAuth(db), requirePermission('ledger'), (_req, res) => {
  res.json(getReconciliationReport(db));
});

// STRICTLY OWNER-ONLY Dashboard
app.get('/api/dashboard/owner', requireAuth(db), requireOwner, (_req, res) => {
  res.json(getOwnerDashboard(db));
});

// STRICTLY OWNER-ONLY Full Sales History Table
app.get('/api/owner/sales-history', requireAuth(db), requireOwner, (_req, res) => {
  const txs = dbAll<{
    id: string;
    voucher_no: string;
    type: string;
    date: string;
    account_id: string;
    policy: string;
    remarks: string;
    cash_received: number;
    debit: number;
    credit: number;
    created_by: string;
    customer_name: string | null;
    customer_phone: string | null;
    customer_area: string | null;
  }>(
    db,
    `SELECT t.id, t.voucher_no, t.type, t.date, t.account_id, t.policy, t.remarks,
            t.cash_received, t.debit, t.credit, t.created_by,
            a.name as customer_name, a.phone as customer_phone, a.area as customer_area
     FROM transactions t
     LEFT JOIN accounts a ON a.id = t.account_id
     WHERE t.type = 'Sales'
     ORDER BY t.date DESC, t.created_at DESC, t.voucher_no DESC`
  );

  const txIds = txs.map((t) => t.id);
  const itemsByTx = new Map<
    string,
    Array<{
      name: string;
      qty: number;
      rate: number;
      disc_pct: number;
      amount: number;
      batch_no: string;
      expiry: string;
    }>
  >();

  if (txIds.length > 0) {
    const chunkSize = 400;
    for (let i = 0; i < txIds.length; i += chunkSize) {
      const slice = txIds.slice(i, i + chunkSize);
      const placeholders = slice.map(() => '?').join(',');
      const rows = dbAll<{
        transaction_id: string;
        name: string;
        qty: number;
        rate: number;
        disc_pct: number;
        amount: number;
        batch_no: string;
        expiry: string;
      }>(
        db,
        `SELECT transaction_id, name, qty, rate, disc_pct, amount, batch_no, expiry
         FROM transaction_items
         WHERE transaction_id IN (${placeholders})`,
        ...slice
      );
      for (const r of rows) {
        const list = itemsByTx.get(r.transaction_id) || [];
        list.push(r);
        itemsByTx.set(r.transaction_id, list);
      }
    }
  }

  const sales = txs.map((tx) => {
    const rawItems = itemsByTx.get(tx.id) || [];
    let subtotal = 0;
    let discountTotal = 0;
    let grandTotal = 0;
    const items = rawItems.map((it) => {
      const qty = Number(it.qty || 0);
      const rate = Number(it.rate || 0);
      const gross = round2(qty * rate);
      const amt = round2(Number(it.amount || 0));
      const discAmt =
        gross >= amt ? round2(gross - amt) : round2((gross * Number(it.disc_pct || 0)) / 100);
      subtotal += gross;
      discountTotal += discAmt;
      grandTotal += amt;
      return {
        name: it.name,
        qty,
        rate,
        discPct: Number(it.disc_pct || 0),
        amount: amt,
        batchNo: it.batch_no || '',
        expiry: it.expiry || '',
      };
    });

    if (items.length === 0) {
      const fallbackTotal = round2(Number(tx.debit || 0));
      subtotal = fallbackTotal;
      grandTotal = fallbackTotal;
    } else {
      subtotal = round2(subtotal);
      discountTotal = round2(discountTotal);
      grandTotal = round2(grandTotal);
    }

    const cashReceived = round2(Math.max(0, Number(tx.cash_received || 0)));
    const creditAmount = round2(Math.max(0, grandTotal - cashReceived));
    const paymentMode: 'Cash' | 'Credit' | 'Partial' =
      grandTotal <= 0.01
        ? 'Cash'
        : cashReceived >= grandTotal - 0.01
        ? 'Cash'
        : cashReceived > 0.01
        ? 'Partial'
        : 'Credit';

    const itemsSummary = items.length
      ? items
          .slice(0, 3)
          .map((i) => `${i.name} (${i.qty})`)
          .join(', ') + (items.length > 3 ? ` +${items.length - 3} more` : '')
      : tx.remarks || 'Sales Entry';

    return {
      id: tx.id,
      voucherNo: tx.voucher_no,
      date: tx.date,
      type: tx.type,
      accountId: tx.account_id,
      customerName: tx.customer_name || 'Walk-in Customer',
      customerPhone: tx.customer_phone || '',
      customerArea: tx.customer_area || '',
      policy: tx.policy || '',
      paymentMode,
      itemCount: items.length,
      itemsSummary,
      items,
      subtotal,
      discountTotal,
      grandTotal,
      cashReceived,
      creditAmount,
      remarks: tx.remarks || '',
      createdBy: tx.created_by || '',
    };
  });

  res.json({
    workingDate: getShopSettings(db).workingDate,
    sales,
  });
});

// Held Orders
app.get('/api/held-orders', requireAuth(db), (_req, res) => {
  const rows = dbAll<{
    id: string;
    account_id: string;
    policy: string;
    bill_mode: string;
    items_json: string;
    note: string;
    created_by: string;
    created_at: string;
  }>(db, 'SELECT id, account_id, policy, bill_mode, items_json, note, created_by, created_at FROM held_orders ORDER BY created_at DESC');
  res.json({
    heldOrders: rows.map((h) => ({
      id: h.id,
      accountId: h.account_id,
      policy: h.policy,
      billMode: h.bill_mode,
      items: JSON.parse(h.items_json),
      note: h.note,
      createdBy: h.created_by,
      createdAt: h.created_at,
    })),
  });
});

app.post('/api/held-orders', requireAuth(db), requirePermission('pos'), (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = heldOrderSchema.safeParse(req.body);
    if (!parsed.success) throw new ApiError(400, 'Invalid held order.');
    const id = `h_${crypto.randomUUID().slice(0, 10)}`;
    const now = `${getShopSettings(db).workingDate} ${new Date().toTimeString().slice(0, 5)}`;
    db.prepare(
      'INSERT INTO held_orders (id, account_id, policy, bill_mode, items_json, note, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(id, parsed.data.accountId, parsed.data.policy, parsed.data.billMode, JSON.stringify(parsed.data.items), parsed.data.note || '', req.user!.username, now);
    res.status(201).json({ id, createdAt: now });
  } catch (err) {
    next(err);
  }
});

app.delete('/api/held-orders/:id', requireAuth(db), requirePermission('pos'), (req, res) => {
  db.prepare('DELETE FROM held_orders WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

// Audit Logs & Stock Movements
app.get('/api/audit-logs', requireAuth(db), requirePermission('audit'), (_req, res) => {
  const logs = db
    .prepare('SELECT id, ts, user_name as userName, module, voucher, action, details FROM audit_logs ORDER BY id DESC LIMIT 200')
    .all();
  res.json({ auditLogs: logs });
});

app.get('/api/stock-movements', requireAuth(db), requirePermission('inventory'), (_req, res) => {
  const moves = db
    .prepare(
      `SELECT id, batch_id as batchId, product_id as productId, movement_type as movementType,
              qty_delta as qtyDelta, store, voucher_no as voucherNo, remarks, created_by as createdBy, created_at as createdAt
       FROM stock_movements ORDER BY created_at DESC, id DESC LIMIT 200`
    )
    .all();
  res.json({ stockMovements: moves });
});

// Offline Sync Queue Push (idempotent batch replay)
app.post('/api/sync/push', requireAuth(db), (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = syncPushSchema.safeParse(req.body);
    if (!parsed.success) throw new ApiError(400, 'Invalid sync queue payload.');
    const user = req.user!;
    const results: Array<{ idempotencyKey: string; ok: boolean; result?: unknown; error?: string }> = [];

    for (const item of parsed.data.items) {
      try {
        const key = item.idempotencyKey;
        if (item.action === 'INVOICE') {
          if (!user.perms.pos) throw new ApiError(403, 'POS permission required.');
          const p = invoiceSchema.parse({ ...item.payload, idempotencyKey: key });
          results.push({ idempotencyKey: key, ok: true, result: executeInvoice(db, user, p) });
        } else if (item.action === 'PURCHASE') {
          if (!user.perms.inventory) throw new ApiError(403, 'Inventory permission required.');
          const p = purchaseSplitSchema.parse({ ...item.payload, idempotencyKey: key });
          results.push({ idempotencyKey: key, ok: true, result: executePurchase(db, user, p) });
        } else if (item.action === 'VOUCHER') {
          if (!user.perms.payments) throw new ApiError(403, 'Payments permission required.');
          const p = voucherSchema.parse({ ...item.payload, idempotencyKey: key });
          results.push({ idempotencyKey: key, ok: true, result: executeVoucher(db, user, p) });
        } else if (item.action === 'REPACK') {
          if (!user.perms.inventory) throw new ApiError(403, 'Inventory permission required.');
          const p = repackSchema.parse({ ...item.payload, idempotencyKey: key });
          results.push({ idempotencyKey: key, ok: true, result: executeRepack(db, user, p) });
        } else if (item.action === 'RETURN_SUPPLIER') {
          if (!user.perms.inventory) throw new ApiError(403, 'Inventory permission required.');
          const p = returnSupplierSchema.parse({ ...item.payload, idempotencyKey: key });
          results.push({ idempotencyKey: key, ok: true, result: executeReturnSupplier(db, user, p) });
        } else if (item.action === 'CREATE_ACCOUNT') {
          if (!user.perms.accounts) throw new ApiError(403, 'Accounts permission required.');
          const p = createAccountSchema.parse({ ...item.payload, idempotencyKey: key });
          const resolvedCategory =
            p.category ||
            (p.roles?.includes('Customer')
              ? 'Customer'
              : p.roles?.includes('Supplier')
              ? 'Supplier'
              : p.roles?.includes('Banking')
              ? 'Bank'
              : p.roles?.includes('Cash')
              ? 'Cash'
              : 'Other');
          results.push({ idempotencyKey: key, ok: true, result: executeCreateAccount(db, user, { ...p, category: resolvedCategory }) });
        } else if (item.action === 'CREATE_PRODUCT') {
          if (!user.perms.inventory) throw new ApiError(403, 'Inventory permission required.');
          const p = createProductSchema.parse({ ...item.payload, idempotencyKey: key });
          results.push({ idempotencyKey: key, ok: true, result: executeCreateProduct(db, user, p) });
        } else if (item.action === 'REVERSE_VOUCHER') {
          if (!user.perms.ledger) throw new ApiError(403, 'Ledger permission required.');
          const p = reverseVoucherSchema.parse({ ...item.payload, idempotencyKey: key });
          results.push({ idempotencyKey: key, ok: true, result: executeReverseVoucher(db, user, p) });
        }
      } catch (e) {
        results.push({
          idempotencyKey: item.idempotencyKey,
          ok: false,
          error: e instanceof Error ? e.message : 'Sync failed',
        });
      }
    }

    res.json({ results });
  } catch (err) {
    next(err);
  }
});

// Shop Settings & Storage Summary APIs
const receiptPartnerLogoSchema = z.object({
  name: z.string().min(1).max(60),
  dataUrl: z.string().max(500_000).optional(),
});

const updateShopSettingsSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  company: z.string().max(120).optional(),
  tagline: z.string().max(160).optional(),
  address: z.string().max(240).optional(),
  city: z.string().max(80).optional(),
  phone: z.string().max(40).optional(),
  ntn: z.string().max(60).optional(),
  receiptFooter: z.string().max(240).optional(),
  logoDataUrl: z.string().max(2_800_000).optional(),
  receipt: z
    .object({
      shopBoxTitle: z.string().max(60).optional(),
      urduTitle: z.string().max(80).optional(),
      urduAddress: z.string().max(160).optional(),
      phonePrimary: z.string().max(40).optional(),
      phoneSecondary: z.string().max(40).optional(),
      showUrduLabels: z.boolean().optional(),
      printerName: z.string().max(200).optional(),
      paperSize: z.enum(['80mm', '58mm', 'A5', 'A4']).optional(),
      autoPrint: z.boolean().optional(),
      partnerLogos: z.array(receiptPartnerLogoSchema).max(8).optional(),
    })
    .optional(),
});

app.get('/api/settings', requireAuth(db), (_req, res) => {
  const shop = getShopSettings(db);
  const storage = computeStorageMetrics(db);
  res.json({
    shop: {
      name: shop.name,
      company: shop.company,
      tagline: shop.tagline,
      address: shop.address,
      city: shop.city,
      phone: shop.phone,
      ntn: shop.ntn,
      receiptFooter: shop.receiptFooter,
      logoDataUrl: shop.logoDataUrl,
      receipt: shop.receipt,
      appStatus: shop.appStatus,
      workingDate: shop.workingDate,
    },
    storage,
  });
});

app.get('/api/storage/summary', requireAuth(db), (_req, res) => {
  res.json(computeStorageMetrics(db));
});

app.put('/api/settings', requireAuth(db), (req: AuthenticatedRequest, res, next) => {
  try {
    const user = req.user!;
    if (user.role !== 'Owner' && !user.perms.accounts && !user.perms.users_admin) {
      throw new ApiError(403, 'Owner or Manager permission required to update shop settings.');
    }
    const parsed = updateShopSettingsSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new ApiError(400, parsed.error.issues[0]?.message || 'Invalid settings data.');
    }

    const patch = parsed.data;
    if (patch.logoDataUrl !== undefined && patch.logoDataUrl !== '') {
      const validMime = /^data:image\/(png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$/.test(patch.logoDataUrl);
      if (!validMime) {
        throw new ApiError(400, 'Logo must be a valid PNG, JPEG, or WebP image.');
      }
      const approxBytes = Buffer.byteLength(patch.logoDataUrl, 'utf8');
      if (approxBytes > 2 * 1024 * 1024) {
        throw new ApiError(413, 'Logo image exceeds 2 MB limit. Please upload a smaller image.');
      }
      const currentStorage = computeStorageMetrics(db);
      const projectedBytes = currentStorage.totalUsedBytes - currentStorage.logoBytes + approxBytes;
      if (currentStorage.enforceHardLimit && projectedBytes > currentStorage.quotaMb * 1024 * 1024) {
        throw new ApiError(
          413,
          'Storage limit exceeded. Please contact support (03336305066) to increase your storage allocation.'
        );
      }
    }

    if (patch.receipt?.partnerLogos) {
      for (const pl of patch.receipt.partnerLogos) {
        if (pl.dataUrl && !/^data:image\/(png|jpeg|jpg|webp|svg\+xml);base64,[A-Za-z0-9+/=]+$/.test(pl.dataUrl)) {
          throw new ApiError(400, `Partner logo for ${pl.name} must be a valid PNG, JPEG, WebP, or SVG image.`);
        }
      }
    }

    const updated = saveShopProfile(db, patch);
    writeAuditLog(db, user.name, 'Settings', '-', 'UpdateProfile', `Updated shop profile (${updated.name})`);
    recordStorageSnapshot(db, 'Shop profile updated');
    res.json({
      shop: {
        name: updated.name,
        company: updated.company,
        tagline: updated.tagline,
        address: updated.address,
        city: updated.city,
        phone: updated.phone,
        ntn: updated.ntn,
        receiptFooter: updated.receiptFooter,
        logoDataUrl: updated.logoDataUrl,
        receipt: updated.receipt,
        appStatus: updated.appStatus,
        workingDate: updated.workingDate,
      },
      storage: computeStorageMetrics(db),
    });
  } catch (err) {
    next(err);
  }
});

// Helper: Atomic Expense Creation (writes expenses row + immutable Expense transaction affecting Cash/Bank & General Ledger)
function executeCreateExpense(
  dbRef: ReturnType<typeof getDb>,
  input: {
    date?: string;
    category: string;
    amount: number;
    paymentMode: 'Cash' | 'Bank';
    counterId?: string | null;
    reference?: string;
    notes?: string;
    idempotencyKey?: string;
  },
  userName: string
) {
  const shop = getShopSettings(dbRef);
  const date = input.date || shop.workingDate;
  const amount = round2(Number(input.amount));
  if (amount <= 0) throw new ApiError(400, 'Expense amount must be greater than 0.');
  const category = input.category.trim();
  if (!category) throw new ApiError(400, 'Expense category is required.');

  const paymentMode = input.paymentMode === 'Bank' ? 'Bank' : 'Cash';
  let counterId = input.counterId || null;
  if (!counterId) {
    counterId = paymentMode === 'Bank' ? getDefaultBankAccountId(dbRef) : getDefaultCashAccountId(dbRef);
  }
  if (!counterId) {
    throw new ApiError(400, `No ${paymentMode} account found. Add one under Accounts & Policies first.`);
  }
  const counterAcc = dbGet<{ id: string; name: string }>(dbRef, 'SELECT id, name FROM accounts WHERE id = ?', counterId);
  if (!counterAcc) throw new ApiError(400, 'Selected payment account not found.');

  if (input.idempotencyKey) {
    const existing = dbGet<{
      id: string;
      voucher_no: string;
      date: string;
      category: string;
      amount: number;
      payment_mode: 'Cash' | 'Bank';
      counter_id: string;
      reference: string;
      notes: string;
      created_by: string;
      created_at: string;
    }>(dbRef, 'SELECT * FROM expenses WHERE idempotency_key = ?', input.idempotencyKey);
    if (existing) {
      return {
        id: existing.id,
        voucherNo: existing.voucher_no,
        date: existing.date,
        category: existing.category,
        amount: existing.amount,
        paymentMode: existing.payment_mode,
        counterId: existing.counter_id,
        counterName: counterAcc.name,
        reference: existing.reference,
        notes: existing.notes,
        createdBy: existing.created_by,
        createdAt: existing.created_at,
        replayed: true,
      };
    }
  }

  return runInTransaction(dbRef, () => {
    if (input.idempotencyKey) {
      const existingInside = dbGet<{
        id: string;
        voucher_no: string;
        date: string;
        category: string;
        amount: number;
        payment_mode: 'Cash' | 'Bank';
        counter_id: string;
        reference: string;
        notes: string;
        created_by: string;
        created_at: string;
      }>(dbRef, 'SELECT * FROM expenses WHERE idempotency_key = ?', input.idempotencyKey);
      if (existingInside) {
        return {
          id: existingInside.id,
          voucherNo: existingInside.voucher_no,
          date: existingInside.date,
          category: existingInside.category,
          amount: existingInside.amount,
          paymentMode: existingInside.payment_mode,
          counterId: existingInside.counter_id,
          counterName: counterAcc.name,
          reference: existingInside.reference,
          notes: existingInside.notes,
          createdBy: existingInside.created_by,
          createdAt: existingInside.created_at,
          replayed: true,
        };
      }
    }
    const cats = getExpenseCategories(dbRef);
    if (!cats.some((c) => c.toLowerCase() === category.toLowerCase())) {
      saveExpenseCategories(dbRef, [...cats, category]);
    }
    const expAccId = ensureExpenseAccountId(dbRef);
    const seq = nextVoucherSeq(dbRef);
    const voucherNo = `EXP/${date.slice(0, 4)}/${String(seq).padStart(5, '0')}`;
    const expId = `exp_${crypto.randomUUID().slice(0, 12)}`;
    const txId = `tx_${crypto.randomUUID().slice(0, 12)}`;
    const nowIso = new Date().toISOString().replace('T', ' ').slice(0, 16);
    const remarks = `${category}${input.notes ? `: ${input.notes.trim()}` : ''}${input.reference ? ` [Ref: ${input.reference.trim()}]` : ''}`;

    dbRef.prepare(
      `INSERT INTO expenses (id, voucher_no, date, category, amount, payment_mode, counter_id, reference, notes, created_by, idempotency_key, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      expId,
      voucherNo,
      date,
      category,
      amount,
      paymentMode,
      counterAcc.id,
      input.reference?.trim() || '',
      input.notes?.trim() || '',
      userName,
      input.idempotencyKey || null,
      nowIso
    );

    dbRef.prepare(
      `INSERT INTO transactions (id, voucher_no, type, date, account_id, counter_id, policy, ref_policy, ref_voucher_no, pr_no, remarks, cash_received, debit, credit, promise_date, is_locked, locked_at, created_by, idempotency_key)
       VALUES (?, ?, 'Expense', ?, ?, ?, '', '', '', ?, ?, 0, ?, 0, '', 1, ?, ?, ?)`
    ).run(
      txId,
      voucherNo,
      date,
      expAccId,
      counterAcc.id,
      input.reference?.trim() || '',
      remarks,
      amount,
      nowIso,
      userName,
      input.idempotencyKey ? `${input.idempotencyKey}_tx` : null
    );

    writeAuditLog(
      dbRef,
      userName,
      'Expense',
      voucherNo,
      'Create',
      `${category}: Rs. ${fmtPKR(amount)} via ${paymentMode} (${counterAcc.name})`
    );

    return {
      id: expId,
      voucherNo,
      date,
      category,
      amount,
      paymentMode,
      counterId: counterAcc.id,
      counterName: counterAcc.name,
      reference: input.reference?.trim() || '',
      notes: input.notes?.trim() || '',
      createdBy: userName,
      createdAt: nowIso,
      replayed: false,
    };
  });
}

// ---------------- Expenses Module ----------------
const createExpenseSchema = z.object({
  idempotencyKey: z.string().min(4).max(120).optional(),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  category: z.string().min(1).max(60),
  amount: z.number().positive(),
  paymentMode: z.enum(['Cash', 'Bank']),
  counterId: z.string().nullable().optional(),
  reference: z.string().max(120).optional(),
  notes: z.string().max(240).optional(),
});

app.get('/api/expenses', requireAuth(db), (req: AuthenticatedRequest, res, next) => {
  try {
    const user = req.user!;
    if (user.role !== 'Owner' && !user.perms.expenses && !user.perms.ledger) {
      throw new ApiError(403, 'Expense access permission required.');
    }
    const from = typeof req.query.from === 'string' && req.query.from ? req.query.from : '0000-01-01';
    const to = typeof req.query.to === 'string' && req.query.to ? req.query.to : '9999-12-31';
    const category = typeof req.query.category === 'string' ? req.query.category.trim() : '';
    const paymentMode = typeof req.query.paymentMode === 'string' ? req.query.paymentMode.trim() : '';
    const q = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';

    let sql = `
      SELECT e.id, e.voucher_no as voucherNo, e.date, e.category, e.amount,
             e.payment_mode as paymentMode, e.counter_id as counterId,
             COALESCE(a.name, e.counter_id) as counterName,
             e.reference, e.notes, e.created_by as createdBy, e.created_at as createdAt
      FROM expenses e
      LEFT JOIN accounts a ON a.id = e.counter_id
      WHERE e.date >= ? AND e.date <= ?`;
    const params: Array<string> = [from, to];
    if (category && category !== 'ALL') {
      sql += ' AND e.category = ?';
      params.push(category);
    }
    if (paymentMode === 'Cash' || paymentMode === 'Bank') {
      sql += ' AND e.payment_mode = ?';
      params.push(paymentMode);
    }
    sql += ' ORDER BY e.date DESC, e.created_at DESC';

    const rows = dbAll<{
      id: string;
      voucherNo: string;
      date: string;
      category: string;
      amount: number;
      paymentMode: 'Cash' | 'Bank';
      counterId: string;
      counterName: string;
      reference: string;
      notes: string;
      createdBy: string;
      createdAt: string;
    }>(db, sql, ...params).filter(
      (r) => !q || `${r.voucherNo} ${r.category} ${r.reference} ${r.notes} ${r.counterName}`.toLowerCase().includes(q)
    );

    const totalCash = round2(rows.filter((r) => r.paymentMode === 'Cash').reduce((s, r) => s + Number(r.amount), 0));
    const totalBank = round2(rows.filter((r) => r.paymentMode === 'Bank').reduce((s, r) => s + Number(r.amount), 0));
    res.json({
      expenses: rows,
      categories: getExpenseCategories(db),
      totals: {
        totalAmount: round2(totalCash + totalBank),
        totalCash,
        totalBank,
        count: rows.length,
      },
    });
  } catch (err) {
    next(err);
  }
});

app.post('/api/expenses', requireAuth(db), (req: AuthenticatedRequest, res, next) => {
  try {
    const user = req.user!;
    if (user.role !== 'Owner' && !user.perms.expenses) {
      throw new ApiError(403, 'Permission required to add expenses.');
    }
    const parsed = createExpenseSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new ApiError(400, parsed.error.issues[0]?.message || 'Invalid expense data.');
    }
    const headerKey = typeof req.headers['idempotency-key'] === 'string' ? req.headers['idempotency-key'] : undefined;
    const record = executeCreateExpense(
      db,
      { ...parsed.data, idempotencyKey: parsed.data.idempotencyKey || headerKey },
      user.name
    );
    res.status(record.replayed ? 200 : 201).json({
      expense: record,
      categories: getExpenseCategories(db),
    });
  } catch (err) {
    next(err);
  }
});

// ---------------- Grafino 2.0 AI (Gemini Low-Credit Metered Advisor & Action) ----------------
const aiChatSchema = z.object({
  message: z.string().min(1).max(2000),
  idempotencyKey: z.string().min(4).max(120).optional(),
});

const aiImportSchema = z.object({
  text: z.string().max(15000).optional(),
  attachmentDataUrl: z.string().max(12_000_000).optional(),
  attachmentMimeType: z.string().max(80).optional(),
  idempotencyKey: z.string().min(4).max(120).optional(),
});

const aiConfirmImportSchema = z.object({
  items: z
    .array(
      z.object({
        name: z.string().min(2).max(120),
        category: z.string().min(1).max(50),
        company: z.string().max(80).optional(),
        pack: z.string().max(40).optional(),
        unitsPerCarton: z.number().int().min(1).max(500).optional(),
        batchNo: z.string().min(1).max(40),
        expiry: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        purchasePrice: z.number().min(0),
        salePrice: z.number().min(0),
        shopQty: z.number().min(0),
        godownQty: z.number().min(0),
      })
    )
    .min(1),
});

app.get('/api/ai/status', requireAuth(db), (req: AuthenticatedRequest, res) => {
  const user = req.user!;
  const quota = getAiQuotaConfig(db);
  res.json({
    enabled: Boolean(user.role === 'Owner' || user.perms.grafino_ai),
    configured: getGeminiApiKeyStatus(db).configured,
    ...quota,
  });
});

app.post('/api/ai/chat', requireAuth(db), async (req: AuthenticatedRequest, res, next) => {
  try {
    const user = req.user!;
    if (user.role !== 'Owner' && !user.perms.grafino_ai) {
      throw new ApiError(403, 'Grafino 2.0 AI access is disabled for this role.');
    }
    const parsed = aiChatSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new ApiError(400, parsed.error.issues[0]?.message || 'Enter a valid message.');
    }
    const headerKey = typeof req.headers['idempotency-key'] === 'string' ? req.headers['idempotency-key'] : undefined;
    const idempotencyKey = parsed.data.idempotencyKey || headerKey || `chat_${crypto.randomUUID()}`;
    const result = await runGrafinoChat(db, user, parsed.data.message.trim(), idempotencyKey);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

app.post('/api/ai/import-products', requireAuth(db), async (req: AuthenticatedRequest, res, next) => {
  try {
    const user = req.user!;
    if (user.role !== 'Owner' && !user.perms.grafino_ai && !user.perms.inventory) {
      throw new ApiError(403, 'Permission required for AI Product/Stock Import.');
    }
    const parsed = aiImportSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new ApiError(400, parsed.error.issues[0]?.message || 'Invalid import request.');
    }
    if (!parsed.data.text?.trim() && !parsed.data.attachmentDataUrl) {
      throw new ApiError(400, 'Paste text or upload an invoice image/PDF to import.');
    }
    const headerKey = typeof req.headers['idempotency-key'] === 'string' ? req.headers['idempotency-key'] : undefined;
    const idempotencyKey = parsed.data.idempotencyKey || headerKey || `imp_${crypto.randomUUID()}`;
    const result = await runGrafinoProductImport(db, user, parsed.data, idempotencyKey);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

app.post('/api/ai/apply-action', requireAuth(db), (req: AuthenticatedRequest, res, next) => {
  try {
    const user = req.user!;
    const body = req.body as {
      kind?: string;
      expense?: {
        category?: string;
        amount?: number;
        paymentMode?: 'Cash' | 'Bank';
        date?: string;
        reference?: string;
        notes?: string;
      };
      idempotencyKey?: string;
    };
    if (body.kind === 'CREATE_EXPENSE' && body.expense) {
      if (user.role !== 'Owner' && !user.perms.expenses) {
        throw new ApiError(403, 'Expense permission required to apply this action.');
      }
      const parsed = createExpenseSchema.safeParse({
        ...body.expense,
        idempotencyKey: body.idempotencyKey,
      });
      if (!parsed.success) {
        throw new ApiError(400, parsed.error.issues[0]?.message || 'Invalid expense action.');
      }
      const exp = executeCreateExpense(db, parsed.data, user.name);
      writeAuditLog(db, user.name, 'GrafinoAI', exp.voucherNo, 'AIApplyExpense', `AI-drafted expense applied: ${exp.category} Rs. ${exp.amount}`);
      res.status(201).json({ ok: true, expense: exp });
      return;
    }
    throw new ApiError(400, 'Unsupported AI action type.');
  } catch (err) {
    next(err);
  }
});

app.post('/api/ai/confirm-import', requireAuth(db), (req: AuthenticatedRequest, res, next) => {
  try {
    const user = req.user!;
    if (user.role !== 'Owner' && !user.perms.inventory) {
      throw new ApiError(403, 'Inventory permission required to save imported products.');
    }
    const parsed = aiConfirmImportSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new ApiError(400, parsed.error.issues[0]?.message || 'Invalid imported product rows.');
    }

    const activeStores = getStores(db).filter((s) => s.isActive);
    const shopStoreName = activeStores.find((s) => s.name.toLowerCase() === 'shop')?.name || activeStores[0]?.name || 'Shop';
    const godownStoreName =
      activeStores.find((s) => s.name.toLowerCase() === 'godown')?.name || activeStores[1]?.name || shopStoreName;
    const nowIso = new Date().toISOString().replace('T', ' ').slice(0, 16);

    const summary = runInTransaction(db, () => {
      let productsCreated = 0;
      let productsMatched = 0;
      let batchesAdded = 0;
      let totalUnits = 0;

      const cats = new Set(getCategories(db));

      for (const it of parsed.data.items) {
        if (!cats.has(it.category)) cats.add(it.category);

        let prod = dbGet<{ id: string; name: string }>(
          db,
          'SELECT id, name FROM products WHERE LOWER(name) = LOWER(?) LIMIT 1',
          it.name.trim()
        );
        if (!prod) {
          const prodId = `p_${crypto.randomUUID().slice(0, 8)}`;
          db.prepare(
            `INSERT INTO products (id, name, group_name, category, company, pack, units_per_carton, sale_price, purchase_price, min_stock, supplier_return_enabled)
             VALUES (?, ?, 'General', ?, ?, ?, ?, ?, ?, 10, 0)`
          ).run(
            prodId,
            it.name.trim(),
            it.category.trim(),
            it.company?.trim() || 'Greenlet International',
            it.pack?.trim() || 'Unit',
            it.unitsPerCarton || 1,
            it.salePrice,
            it.purchasePrice
          );
          prod = { id: prodId, name: it.name.trim() };
          productsCreated++;
        } else {
          productsMatched++;
        }

        const addBatch = (storeName: string, qty: number) => {
          if (qty <= 0) return;
          const bId = `b_${crypto.randomUUID().slice(0, 10)}`;
          db.prepare(
            `INSERT INTO batches (id, product_id, batch_no, store, expiry, qty, pack_type, parent_batch_id)
             VALUES (?, ?, ?, ?, ?, ?, 'Carton', NULL)`
          ).run(bId, prod!.id, it.batchNo, storeName, it.expiry, qty);
          db.prepare(
            `INSERT INTO stock_movements (id, batch_id, product_id, movement_type, qty_delta, store, voucher_no, remarks, created_by, created_at)
             VALUES (?, ?, ?, 'PURCHASE', ?, ?, 'AI-IMPORT', ?, ?, ?)`
          ).run(
            `mv_${crypto.randomUUID().slice(0, 10)}`,
            bId,
            prod!.id,
            qty,
            storeName,
            `Grafino 2.0 confirmed import (${it.batchNo})`,
            user.username,
            nowIso
          );
          batchesAdded++;
          totalUnits += qty;
        };

        addBatch(shopStoreName, it.shopQty);
        addBatch(godownStoreName, it.godownQty);
      }

      saveCategories(db, Array.from(cats));
      writeAuditLog(
        db,
        user.name,
        'GrafinoAI',
        'AI-IMPORT',
        'ConfirmImport',
        `Imported ${parsed.data.items.length} item(s): ${productsCreated} new, ${productsMatched} matched, ${batchesAdded} batches (${totalUnits} u)`
      );

      return { productsCreated, productsMatched, batchesAdded, totalUnits };
    });

    res.status(201).json({ ok: true, ...summary });
  } catch (err) {
    next(err);
  }
});

// Dedicated isolated support verification, storage quota, AI quota & reset-demo endpoints
const devVerifySchema = z.object({
  email: z.string().min(1).max(160),
  password: z.string().min(1).max(160),
});

const devQuotaSchema = z.object({
  quotaMb: z.number().min(1).max(102400),
  enforceHardLimit: z.boolean(),
});

const devStatusSchema = z.object({
  appStatus: z.enum(['Active', 'Read-Only', 'Maintenance']),
});

const devAiQuotaSchema = z.object({
  creditsRemaining: z.number().int().min(0).max(1_000_000).optional(),
  monthlyAllowance: z.number().int().min(0).max(1_000_000).optional(),
  costChat: z.number().int().min(0).max(1000).optional(),
  costImport: z.number().int().min(0).max(1000).optional(),
  resetDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  autoReset: z.boolean().optional(),
});

app.post('/api/dev/auth/verify', (req, res) => {
  const parsed = devVerifySchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid credentials.' });
    return;
  }
  if (!verifyDeveloperCredentials(parsed.data.email, parsed.data.password)) {
    res.status(401).json({ error: 'Invalid credentials.' });
    return;
  }
  const { token, expiresAt } = createDevSession(db);
  setDevSessionCookie(res, token, expiresAt);
  res.json({ ok: true });
});

app.get('/api/dev/auth/me', requireDevAuth(db), (_req, res) => {
  res.json({ authenticated: true });
});

app.post('/api/dev/auth/logout', (req: DevRequest, res) => {
  const cookieHeader = req.headers.cookie || '';
  const match = cookieHeader.split(';').map((s) => s.trim()).find((s) => s.startsWith('agriledger_dev_sid='));
  if (match) {
    const rawTok = decodeURIComponent(match.slice('agriledger_dev_sid='.length));
    if (rawTok) {
      deleteDevSession(db, crypto.createHash('sha256').update(rawTok).digest('hex'));
    }
  }
  clearDevSessionCookie(res);
  res.json({ ok: true });
});

app.get('/api/dev/storage', requireDevAuth(db), (_req, res) => {
  const metrics = computeStorageMetrics(db);
  const usageHistory = getStorageUsageHistory(db, 30);
  res.json({ ...metrics, usageHistory });
});

app.put('/api/dev/quota', requireDevAuth(db), (req, res, next) => {
  try {
    const parsed = devQuotaSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new ApiError(400, parsed.error.issues[0]?.message || 'Invalid quota values.');
    }
    setStorageConfig(db, parsed.data.quotaMb, parsed.data.enforceHardLimit);
    recordStorageSnapshot(db, `Quota updated to ${parsed.data.quotaMb} MB (Hard Limit: ${parsed.data.enforceHardLimit ? 'ON' : 'OFF'})`);
    res.json({ ...computeStorageMetrics(db), usageHistory: getStorageUsageHistory(db, 30) });
  } catch (err) {
    next(err);
  }
});

app.put('/api/dev/status', requireDevAuth(db), (req, res, next) => {
  try {
    const parsed = devStatusSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new ApiError(400, 'Invalid status.');
    }
    setAppStatus(db, parsed.data.appStatus);
    recordStorageSnapshot(db, `Status changed to ${parsed.data.appStatus}`);
    res.json({ ...computeStorageMetrics(db), usageHistory: getStorageUsageHistory(db, 30) });
  } catch (err) {
    next(err);
  }
});

app.get('/api/dev/ai-quota', requireDevAuth(db), (_req, res) => {
  const config = getAiQuotaConfig(db);
  const recentUsage = dbAll(
    db,
    `SELECT id, idempotency_key as idempotencyKey, action_type as actionType,
            credits_charged as creditsCharged, model, summary, created_by as createdBy, created_at as createdAt
     FROM ai_credit_ledger
     ORDER BY created_at DESC
     LIMIT 30`
  );
  res.json({ ...config, recentUsage });
});

app.put('/api/dev/ai-quota', requireDevAuth(db), (req, res, next) => {
  try {
    const parsed = devAiQuotaSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new ApiError(400, parsed.error.issues[0]?.message || 'Invalid AI quota configuration.');
    }
    const updated = setAiQuotaConfig(db, parsed.data);
    writeAuditLog(
      db,
      'System Support',
      'System',
      '-',
      'UpdateAiQuota',
      `Credits: ${updated.creditsRemaining}/${updated.monthlyAllowance}, Chat: ${updated.costChat}, Import: ${updated.costImport}`
    );
    const recentUsage = dbAll(
      db,
      `SELECT id, idempotency_key as idempotencyKey, action_type as actionType,
              credits_charged as creditsCharged, model, summary, created_by as createdBy, created_at as createdAt
       FROM ai_credit_ledger
       ORDER BY created_at DESC
       LIMIT 30`
    );
    res.json({ ...updated, recentUsage });
  } catch (err) {
    next(err);
  }
});

const devAiConfigSchema = z.object({
  geminiApiKey: z.string().max(400),
});

app.get('/api/dev/ai-config', requireDevAuth(db), (_req, res) => {
  res.json(getGeminiApiKeyStatus(db));
});

app.put('/api/dev/ai-config', requireDevAuth(db), (req, res, next) => {
  try {
    const parsed = devAiConfigSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new ApiError(400, 'Invalid API key payload.');
    }
    const status = setGeminiApiKey(db, parsed.data.geminiApiKey);
    writeAuditLog(
      db,
      'System Support',
      'System',
      '-',
      'UpdateAiConfig',
      status.configured ? `Gemini API key saved (****${status.maskedLast4})` : 'Gemini API key cleared'
    );
    res.json(status);
  } catch (err) {
    next(err);
  }
});

const devAiTestSchema = z.object({
  geminiApiKey: z.string().max(400).optional(),
});

app.post('/api/dev/ai-config/test', requireDevAuth(db), async (req, res, next) => {
  try {
    const parsed = devAiTestSchema.safeParse(req.body || {});
    if (!parsed.success) {
      throw new ApiError(400, 'Invalid API key test payload.');
    }
    const result = await testGeminiApiKey(db, parsed.data.geminiApiKey);
    writeAuditLog(
      db,
      'System Support',
      'System',
      '-',
      'TestAiConfig',
      result.ok
        ? `Gemini API key test passed (${result.source}, ****${result.maskedLast4 || '****'})`
        : `Gemini API key test failed (${result.source}): ${result.message}`
    );
    res.json(result);
  } catch (err) {
    next(err);
  }
});

const devLicenseSchema = z.object({
  mode: z.enum(['trial_7d', 'licensed', 'expired']).optional(),
  expiresAt: z.string().max(40).optional(),
  clearMaintenance: z.boolean().optional(),
  resetClockTamper: z.boolean().optional(),
  triggerMaintenanceLock: z.boolean().optional(),
});

app.get('/api/dev/license', requireDevAuth(db), (_req, res) => {
  res.json({ license: getLicenseState(db, false) });
});

app.put('/api/dev/license', requireDevAuth(db), (req, res, next) => {
  try {
    const parsed = devLicenseSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new ApiError(400, parsed.error.issues[0]?.message || 'Invalid license payload.');
    }
    const { mode, expiresAt, clearMaintenance, resetClockTamper, triggerMaintenanceLock } = parsed.data;
    let license = getLicenseState(db, false);
    if (triggerMaintenanceLock) {
      setAppStatus(db, 'Maintenance');
      recordStorageSnapshot(db, 'Maintenance lock triggered via Maintenance Console');
      writeAuditLog(
        db,
        'System Support',
        'System',
        '-',
        'MaintenanceLock',
        'Maintenance lock activated (03336305066)'
      );
      license = getLicenseState(db, false);
    } else if (resetClockTamper && !mode) {
      license = resetLicenseClockTamper(db);
      writeAuditLog(
        db,
        'System Support',
        'System',
        '-',
        'ResetClockTamper',
        'Clock-tamper flag cleared and lastSeenAt refreshed'
      );
    } else if (clearMaintenance && !mode) {
      setAppStatus(db, 'Active');
      recordStorageSnapshot(db, 'Maintenance lock cleared via Maintenance Console');
      writeAuditLog(
        db,
        'System Support',
        'System',
        '-',
        'MaintenanceUnlock',
        'Application status restored to Active'
      );
      license = getLicenseState(db, false);
    } else if (mode) {
      license = updateLicenseState(db, {
        mode,
        expiresAt: expiresAt?.trim() || undefined,
        clearMaintenance: Boolean(clearMaintenance),
      });
      writeAuditLog(
        db,
        'System Support',
        'System',
        '-',
        'UpdateLicense',
        `Mode=${license.mode}, Expires=${license.expiresAt.slice(0, 10)}, Maintenance=${license.maintenanceLocked ? 'ON' : 'OFF'}`
      );
    } else {
      throw new ApiError(400, 'Specify a license mode or action.');
    }
    res.json({ ok: true, license });
  } catch (err) {
    next(err);
  }
});

app.get('/api/dev/system-info', requireDevAuth(db), (_req, res) => {
  let appVersion = process.env.npm_package_version || '0.0.0';
  try {
    const pkgRaw = fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8');
    const pkg = JSON.parse(pkgRaw) as { version?: string };
    if (pkg.version) appVersion = pkg.version;
  } catch {
    // keep fallback version
  }
  const dbInfo = getDbPathInfo();
  const auditRow = dbGet<{ total: number }>(db, 'SELECT COUNT(*) as total FROM audit_logs');
  const errorRow = dbGet<{ total: number }>(
    db,
    "SELECT COUNT(*) as total FROM audit_logs WHERE lower(action) LIKE '%error%' OR lower(action) LIKE '%fail%' OR lower(details) LIKE '%error%' OR lower(details) LIKE '%failed%'"
  );
  const syncRow = dbGet<{ total: number }>(
    db,
    "SELECT COUNT(*) as total FROM sync_queue WHERE status != 'processed'"
  );
  const oneDriveRow = dbGet<{ value: string }>(
    db,
    "SELECT value FROM settings WHERE key = 'onedrive_backup_dir'"
  );
  res.json({
    appVersion,
    dataDir: dbInfo.dataDir,
    dbPath: dbInfo.dbPath,
    dbExists: dbInfo.dbExists,
    workingDate: getShopSettings(db).workingDate,
    nodeVersion: process.version,
    auditLogCount: Number(auditRow?.total || 0),
    errorLogCount: Number(errorRow?.total || 0),
    serverPendingSyncCount: Number(syncRow?.total || 0),
    oneDriveConfiguredDir: String(oneDriveRow?.value || ''),
  });
});

app.post('/api/dev/reset-demo', requireDevAuth(db), (req, res, next) => {
  try {
    const confirmText = String((req.body as { confirmText?: string })?.confirmText || '').trim();
    if (confirmText !== 'RESET DEMO') {
      throw new ApiError(400, 'Confirmation required.');
    }
    const { deletedCounts } = resetDatabaseToDemo(db, 'System Support');
    clearSessionCookie(res);
    res.json({
      ok: true,
      deletedCounts,
      storage: { ...computeStorageMetrics(db), usageHistory: getStorageUsageHistory(db, 30) },
      aiQuota: getAiQuotaConfig(db),
    });
  } catch (err) {
    next(err);
  }
});

app.get('/api/dev/audit', requireDevAuth(db), (_req, res) => {
  const logs = dbAll(
    db,
    'SELECT id, ts, user_name as userName, module, voucher, action, details FROM audit_logs ORDER BY id DESC LIMIT 100'
  );
  res.json({ logs });
});

function buildFullBackupDump() {
  const dataPayload = {
    settings: db
      .prepare(
        "SELECT key, value FROM settings WHERE key NOT IN ('gemini_api_key_enc', 'internal_cipher_key') ORDER BY key ASC"
      )
      .all(),
    stores: db.prepare('SELECT * FROM stores ORDER BY id ASC').all(),
    policies: db.prepare('SELECT * FROM policies ORDER BY code ASC').all(),
    accounts: db.prepare('SELECT * FROM accounts ORDER BY id ASC').all(),
    products: db.prepare('SELECT * FROM products ORDER BY id ASC').all(),
    batches: db.prepare('SELECT * FROM batches ORDER BY id ASC').all(),
    stock_movements: db.prepare('SELECT * FROM stock_movements ORDER BY id ASC').all(),
    transactions: db.prepare('SELECT * FROM transactions ORDER BY id ASC').all(),
    transaction_items: db.prepare('SELECT * FROM transaction_items ORDER BY id ASC').all(),
    expenses: db.prepare('SELECT * FROM expenses ORDER BY id ASC').all(),
    users: db.prepare('SELECT id, name, username, pin_hash, role, perms_json, is_active, created_at, updated_at FROM users ORDER BY id ASC').all(),
    held_orders: db.prepare('SELECT * FROM held_orders ORDER BY id ASC').all(),
    audit_logs: db.prepare('SELECT * FROM audit_logs ORDER BY id ASC').all(),
    credit_overrides: db.prepare('SELECT * FROM credit_overrides ORDER BY id ASC').all(),
    ai_credit_ledger: db.prepare('SELECT * FROM ai_credit_ledger ORDER BY id ASC').all(),
  };
  const checksum = crypto
    .createHash('sha256')
    .update(JSON.stringify(dataPayload))
    .digest('hex');

  return {
    exportedAt: new Date().toISOString(),
    schemaVersion: 2,
    version: 'agriledger-pro-fullstack-v2',
    checksum,
    ...dataPayload,
    meta: {
      categories: getCategories(db),
      areas: getAreas(db),
      expenseCategories: getExpenseCategories(db),
      aiQuota: getAiQuotaConfig(db),
    },
  };
}

function validateBackupPayload(raw: Record<string, unknown>) {
  const warnings: string[] = [];
  const hasRequiredArrays =
    Boolean(raw) &&
    typeof raw === 'object' &&
    Array.isArray(raw.accounts) &&
    Array.isArray(raw.products) &&
    Array.isArray(raw.batches);

  if (!hasRequiredArrays) {
    return {
      valid: false,
      schemaVersion: 0,
      versionLabel: 'unknown',
      exportedAt: '',
      checksumValid: false,
      counts: {
        stores: 0,
        policies: 0,
        accounts: 0,
        products: 0,
        batches: 0,
        transactions: 0,
        expenses: 0,
        users: 0,
        auditLogs: 0,
      },
      warnings: ['Missing required arrays (accounts, products, or batches). Restore blocked to protect live data.'],
    };
  }

  let valid = true;
  let checksumValid: boolean | null = null;
  if (typeof raw.checksum === 'string' && raw.checksum.length === 64) {
    const reconstructed = {
      settings: raw.settings ?? [],
      stores: raw.stores ?? [],
      policies: raw.policies ?? [],
      accounts: raw.accounts ?? [],
      products: raw.products ?? [],
      batches: raw.batches ?? [],
      stock_movements: raw.stock_movements ?? [],
      transactions: raw.transactions ?? [],
      transaction_items: raw.transaction_items ?? [],
      expenses: raw.expenses ?? [],
      users: raw.users ?? [],
      held_orders: raw.held_orders ?? [],
      audit_logs: raw.audit_logs ?? [],
      credit_overrides: raw.credit_overrides ?? [],
      ai_credit_ledger: raw.ai_credit_ledger ?? [],
    };
    const actual = crypto
      .createHash('sha256')
      .update(JSON.stringify(reconstructed))
      .digest('hex');
    checksumValid = actual === raw.checksum;
    if (!checksumValid) {
      valid = false;
      warnings.push('Corrupted backup file: SHA-256 checksum mismatch. Restore blocked to protect live data.');
    }
  } else if (raw.checksum !== undefined && raw.checksum !== null && raw.checksum !== '') {
    checksumValid = false;
    valid = false;
    warnings.push('Corrupted backup file: malformed checksum. Restore blocked to protect live data.');
  } else {
    warnings.push('Legacy backup without SHA-256 checksum.');
  }

  const counts = {
    stores: Array.isArray(raw.stores) ? raw.stores.length : 0,
    policies: Array.isArray(raw.policies) ? raw.policies.length : 0,
    accounts: Array.isArray(raw.accounts) ? raw.accounts.length : 0,
    products: Array.isArray(raw.products) ? raw.products.length : 0,
    batches: Array.isArray(raw.batches) ? raw.batches.length : 0,
    transactions: Array.isArray(raw.transactions) ? raw.transactions.length : 0,
    expenses: Array.isArray(raw.expenses) ? raw.expenses.length : 0,
    users: Array.isArray(raw.users) ? raw.users.length : 0,
    auditLogs: Array.isArray(raw.audit_logs) ? raw.audit_logs.length : 0,
  };

  const totalRecords =
    counts.stores +
    counts.policies +
    counts.accounts +
    counts.products +
    counts.batches +
    counts.transactions +
    counts.expenses;

  if (totalRecords === 0) {
    valid = false;
    warnings.push('Backup file is empty (0 shop records). Restore blocked to protect live data.');
  }

  return {
    valid,
    schemaVersion: Number(raw.schemaVersion || 1),
    versionLabel: String(raw.version || 'v1'),
    exportedAt: String(raw.exportedAt || ''),
    checksumValid,
    counts,
    warnings,
  };
}

function applyBackupRestore(
  body: Record<string, unknown>,
  mode: 'replace' | 'merge',
  currentUser: SafeUser
) {
  const validation = validateBackupPayload(body);
  if (!validation.valid) {
    const blockingReason =
      validation.warnings.find((w) => /blocked|corrupted|empty|missing/i.test(w)) ||
      validation.warnings[0] ||
      'Invalid backup file format.';
    throw new ApiError(400, blockingReason);
  }

  if (mode === 'replace') {
    const liveAccounts = dbGet<{ cnt: number }>(db, 'SELECT COUNT(*) as cnt FROM accounts')?.cnt || 0;
    const liveProducts = dbGet<{ cnt: number }>(db, 'SELECT COUNT(*) as cnt FROM products')?.cnt || 0;
    const liveTransactions = dbGet<{ cnt: number }>(db, 'SELECT COUNT(*) as cnt FROM transactions')?.cnt || 0;
    const incomingCore =
      validation.counts.accounts + validation.counts.products + validation.counts.transactions;
    if (liveAccounts + liveProducts + liveTransactions > 0 && incomingCore === 0) {
      throw new ApiError(
        400,
        'Blocked: cannot overwrite live database with an empty backup file (0 accounts, products, and transactions).'
      );
    }
  }

  runInTransaction(db, () => {
    db.exec('DROP TRIGGER IF EXISTS trg_prevent_posted_tx_update;');
    db.exec('DROP TRIGGER IF EXISTS trg_prevent_posted_tx_delete;');

    if (mode === 'replace') {
      // Preserve current Owner account & sessions so nobody is locked out
      db.exec('DELETE FROM credit_overrides;');
      db.exec('DELETE FROM transaction_items;');
      db.exec('DELETE FROM transactions;');
      db.exec('DELETE FROM expenses;');
      db.exec('DELETE FROM stock_movements;');
      db.exec('DELETE FROM batches;');
      db.exec('DELETE FROM products;');
      db.exec('DELETE FROM accounts;');
      db.exec('DELETE FROM policies;');
      db.exec('DELETE FROM held_orders;');
      if (Array.isArray(body.stores) && body.stores.length > 0) {
        db.exec('DELETE FROM stores;');
      }
      if (Array.isArray(body.ai_credit_ledger)) {
        db.exec('DELETE FROM ai_credit_ledger;');
      }
      if (Array.isArray(body.audit_logs)) {
        db.exec('DELETE FROM audit_logs;');
      }
    }

    const op = mode === 'merge' ? 'INSERT OR IGNORE' : 'INSERT OR REPLACE';

    if (Array.isArray(body.settings)) {
      const stmt = db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)');
      for (const s of body.settings as Array<{ key: string; value: string }>) {
        // Keep storage quota / app status untouched on merge
        if (mode === 'merge' && ['storage_quota_mb', 'enforce_hard_limit', 'app_status'].includes(String(s.key))) continue;
        stmt.run(String(s.key), String(s.value));
      }
    }
    if (Array.isArray(body.stores)) {
      const stmt = db.prepare(`${op} INTO stores (id, name, code, is_active, created_at) VALUES (?, ?, ?, ?, ?)`);
      for (const s of body.stores as Array<Record<string, unknown>>) {
        stmt.run(
          String(s.id),
          String(s.name),
          String(s.code || String(s.name).slice(0, 6).toUpperCase()),
          s.is_active === 0 || s.isActive === false ? 0 : 1,
          String(s.created_at || new Date().toISOString())
        );
      }
    }
    if (Array.isArray(body.policies)) {
      const stmt = db.prepare(`${op} INTO policies (code, name, type, ref_code, disc) VALUES (?, ?, ?, ?, ?)`);
      for (const p of body.policies as Array<{ code: string; name: string; type: string; ref_code?: string; ref?: string; disc?: number }>) {
        stmt.run(p.code, p.name, p.type, p.ref_code ?? p.ref ?? '', Number(p.disc || 0));
      }
    }
    if (Array.isArray(body.users)) {
      const uStmt = db.prepare(
        `INSERT OR IGNORE INTO users (id, name, username, pin_hash, role, perms_json, is_active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const u of body.users as Array<Record<string, unknown>>) {
        if (!u.pin_hash || !u.username) continue;
        uStmt.run(
          String(u.id),
          String(u.name),
          String(u.username),
          String(u.pin_hash),
          String(u.role || 'Cashier'),
          typeof u.perms_json === 'string' ? u.perms_json : JSON.stringify({}),
          u.is_active === 0 ? 0 : 1,
          String(u.created_at || new Date().toISOString()),
          u.updated_at ? String(u.updated_at) : null
        );
      }
    }

    const accStmt = db.prepare(
      `${op} INTO accounts (id, code, name, category, roles_json, area, phone, guarantor, limit_amount, open_dr, open_cr, last_tally, is_system)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const a of body.accounts as Array<Record<string, unknown>>) {
      accStmt.run(
        String(a.id),
        String(a.code),
        String(a.name),
        String(a.category || 'Customer'),
        typeof a.roles_json === 'string' ? a.roles_json : JSON.stringify(a.roles || []),
        String(a.area || 'Haroonabad'),
        String(a.phone || ''),
        String(a.guarantor || ''),
        Number(a.limit_amount ?? a.limit ?? 0),
        Number(a.open_dr ?? a.openDr ?? 0),
        Number(a.open_cr ?? a.openCr ?? 0),
        String(a.last_tally ?? a.lastTally ?? '2026-12-29'),
        a.is_system || a.isSystem ? 1 : 0
      );
    }

    const prodStmt = db.prepare(
      `${op} INTO products (id, name, group_name, category, company, pack, units_per_carton, sale_price, purchase_price, min_stock, supplier_return_enabled)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const p of body.products as Array<Record<string, unknown>>) {
      prodStmt.run(
        String(p.id),
        String(p.name),
        String(p.group_name ?? p.group ?? 'General'),
        String(p.category || 'Herbicide'),
        String(p.company || 'Greenlet International'),
        String(p.pack || 'Unit'),
        Number(p.units_per_carton ?? p.unitsPerCarton ?? 1),
        Number(p.sale_price ?? p.salePrice ?? 0),
        Number(p.purchase_price ?? p.purchasePrice ?? 0),
        Number(p.min_stock ?? p.minStock ?? 10),
        p.supplier_return_enabled ? 1 : 0
      );
    }

    const batchStmt = db.prepare(
      `${op} INTO batches (id, product_id, batch_no, store, expiry, qty, pack_type, parent_batch_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const b of body.batches as Array<Record<string, unknown>>) {
      batchStmt.run(
        String(b.id),
        String(b.product_id ?? b.productId),
        String(b.batch_no ?? b.batchNo),
        String(b.store || 'Shop'),
        String(b.expiry),
        Number(b.qty || 0),
        String(b.pack_type ?? b.packType ?? 'Carton'),
        b.parent_batch_id ? String(b.parent_batch_id) : null
      );
    }

    if (Array.isArray(body.transactions)) {
      const txStmt = db.prepare(
        `${op} INTO transactions (id, voucher_no, type, date, account_id, counter_id, policy, ref_policy, ref_voucher_no, pr_no, remarks, cash_received, debit, credit, labor_cost, freight_cost, driver_ref, promise_date, is_locked, locked_at, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const t of body.transactions as Array<Record<string, unknown>>) {
        txStmt.run(
          String(t.id),
          String(t.voucher_no ?? t.voucherNo),
          String(t.type),
          String(t.date),
          String(t.account_id ?? t.accountId),
          t.counter_id ? String(t.counter_id) : t.counterId ? String(t.counterId) : null,
          String(t.policy || ''),
          String(t.ref_policy ?? t.refPolicy ?? ''),
          String(t.ref_voucher_no ?? t.refVoucherNo ?? ''),
          String(t.pr_no ?? t.prNo ?? ''),
          String(t.remarks || ''),
          Number(t.cash_received ?? t.cashReceived ?? 0),
          Number(t.debit || 0),
          Number(t.credit || 0),
          Number(t.labor_cost ?? 0),
          Number(t.freight_cost ?? 0),
          String(t.driver_ref ?? ''),
          String(t.promise_date ?? t.promiseDate ?? ''),
          t.is_locked === 0 || t.isLocked === false ? 0 : 1,
          t.locked_at ? String(t.locked_at) : null,
          String(t.created_by ?? t.by ?? currentUser.username)
        );
      }
    }

    if (Array.isArray(body.transaction_items)) {
      const itemStmt = db.prepare(
        `INSERT OR IGNORE INTO transaction_items (id, transaction_id, product_id, batch_id, name, batch_no, expiry, qty, rate, disc_pct, amount, unit_mode, pack_qty, units_per_carton)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const it of body.transaction_items as Array<Record<string, unknown>>) {
        itemStmt.run(
          String(it.id || `txi_${crypto.randomUUID().slice(0, 12)}`),
          String(it.transaction_id),
          String(it.product_id),
          it.batch_id ? String(it.batch_id) : null,
          String(it.name),
          String(it.batch_no || ''),
          String(it.expiry || ''),
          Number(it.qty || 0),
          Number(it.rate || 0),
          Number(it.disc_pct || 0),
          Number(it.amount || 0),
          String(it.unit_mode || 'unit'),
          Number(it.pack_qty || it.qty || 0),
          Number(it.units_per_carton || 1)
        );
      }
    }

    if (Array.isArray(body.expenses)) {
      const expStmt = db.prepare(
        `${op} INTO expenses (id, voucher_no, date, category, amount, payment_mode, counter_id, reference, notes, created_by, idempotency_key, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const e of body.expenses as Array<Record<string, unknown>>) {
        expStmt.run(
          String(e.id),
          String(e.voucher_no),
          String(e.date),
          String(e.category),
          Number(e.amount || 0),
          e.payment_mode === 'Bank' ? 'Bank' : 'Cash',
          String(e.counter_id),
          String(e.reference || ''),
          String(e.notes || ''),
          String(e.created_by || currentUser.name),
          e.idempotency_key ? String(e.idempotency_key) : null,
          String(e.created_at || new Date().toISOString())
        );
      }
    }

    if (Array.isArray(body.stock_movements)) {
      const mvStmt = db.prepare(
        `INSERT OR IGNORE INTO stock_movements (id, batch_id, product_id, movement_type, qty_delta, store, voucher_no, remarks, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const m of body.stock_movements as Array<Record<string, unknown>>) {
        mvStmt.run(
          String(m.id),
          String(m.batch_id),
          String(m.product_id),
          String(m.movement_type),
          Number(m.qty_delta || 0),
          String(m.store || 'Shop'),
          String(m.voucher_no || ''),
          String(m.remarks || ''),
          String(m.created_by || 'OWNER'),
          String(m.created_at || new Date().toISOString())
        );
      }
    }

    if (Array.isArray(body.held_orders)) {
      const hStmt = db.prepare(
        `INSERT OR IGNORE INTO held_orders (id, account_id, policy, bill_mode, items_json, note, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const h of body.held_orders as Array<Record<string, unknown>>) {
        hStmt.run(
          String(h.id),
          String(h.account_id),
          String(h.policy || ''),
          String(h.bill_mode || 'Sales'),
          typeof h.items_json === 'string' ? h.items_json : JSON.stringify([]),
          String(h.note || ''),
          String(h.created_by || currentUser.username),
          String(h.created_at || new Date().toISOString())
        );
      }
    }

    if (Array.isArray(body.credit_overrides)) {
      const oStmt = db.prepare(
        `INSERT OR IGNORE INTO credit_overrides (id, voucher_no, account_id, requested_by, approved_by, approved_role, override_type, previous_balance, new_credit, projected_balance, credit_limit, reason, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const o of body.credit_overrides as Array<Record<string, unknown>>) {
        oStmt.run(
          String(o.id),
          String(o.voucher_no),
          String(o.account_id),
          String(o.requested_by),
          String(o.approved_by),
          String(o.approved_role),
          String(o.override_type || 'LIMIT_EXCEEDED'),
          Number(o.previous_balance || 0),
          Number(o.new_credit || 0),
          Number(o.projected_balance || 0),
          Number(o.credit_limit || 0),
          String(o.reason || ''),
          String(o.created_at || new Date().toISOString())
        );
      }
    }

    if (Array.isArray(body.audit_logs)) {
      const aStmt = db.prepare(
        `INSERT OR IGNORE INTO audit_logs (ts, user_name, module, voucher, action, details) VALUES (?, ?, ?, ?, ?, ?)`
      );
      for (const l of body.audit_logs as Array<Record<string, unknown>>) {
        aStmt.run(
          String(l.ts || ''),
          String(l.user_name || ''),
          String(l.module || ''),
          String(l.voucher || '-'),
          String(l.action || ''),
          String(l.details || '')
        );
      }
    }

    if (Array.isArray(body.ai_credit_ledger)) {
      const aiStmt = db.prepare(
        `INSERT OR IGNORE INTO ai_credit_ledger (id, idempotency_key, action_type, credits_charged, model, summary, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const l of body.ai_credit_ledger as Array<Record<string, unknown>>) {
        aiStmt.run(
          String(l.id),
          String(l.idempotency_key),
          String(l.action_type || 'chat'),
          Number(l.credits_charged || 0),
          String(l.model || ''),
          String(l.summary || ''),
          String(l.created_by || ''),
          String(l.created_at || new Date().toISOString())
        );
      }
    }

    writeAuditLog(
      db,
      currentUser.name,
      'Backup',
      '-',
      mode === 'merge' ? 'MergeImport' : 'Restore',
      `Database ${mode === 'merge' ? 'merged' : 'restored'} from JSON backup (schema v${validation.schemaVersion})`
    );

    db.exec(`
      CREATE TRIGGER IF NOT EXISTS trg_prevent_posted_tx_update
      BEFORE UPDATE ON transactions
      WHEN OLD.is_locked = 1
      BEGIN
        SELECT RAISE(ABORT, 'Posted voucher is immutable. Create a Reversal or Adjustment voucher instead.');
      END;
      CREATE TRIGGER IF NOT EXISTS trg_prevent_posted_tx_delete
      BEFORE DELETE ON transactions
      WHEN OLD.is_locked = 1
      BEGIN
        SELECT RAISE(ABORT, 'Posted voucher cannot be deleted. Create a Reversal or Adjustment voucher instead.');
      END;
    `);
  });

  ensureExpenseAccountId(db);
  recordStorageSnapshot(db, `Backup ${mode} completed`);
  return validation;
}

app.get('/api/dev/backup', requireDevAuth(db), (_req, res) => {
  res.setHeader('Content-Disposition', 'attachment; filename="agriledger-backup.json"');
  res.json(buildFullBackupDump());
});

app.post('/api/dev/backup/restore', requireDevAuth(db), (req, res, next) => {
  try {
    const body = req.body as Record<string, unknown>;
    if (!body || typeof body !== 'object') {
      throw new ApiError(400, 'Invalid backup JSON payload.');
    }
    const devActor: SafeUser = {
      id: 'dev_support',
      name: 'System Support',
      username: 'support',
      role: 'Owner',
      perms: normalizePermissions(undefined, 'Owner'),
      isActive: true,
    };
    const preview = applyBackupRestore(body, 'replace', devActor);
    res.json({ ok: true, mode: 'replace', preview });
  } catch (err) {
    next(err);
  }
});

// Backup Export, Validate & Import / Restore (strictly Owner-only!)
app.get('/api/backup/export', requireAuth(db), requireOwner, (_req, res) => {
  const storage = computeStorageMetrics(db);
  if (storage.enforceHardLimit && storage.isExceeded) {
    res.status(413).json({
      error: 'Storage limit exceeded. Please contact support (03336305066) before exporting new backups.',
    });
    return;
  }
  res.setHeader('Content-Disposition', 'attachment; filename="agriledger-backup.json"');
  res.json(buildFullBackupDump());
});

app.post('/api/backup/validate', requireAuth(db), requireOwner, (req, res) => {
  const body = (req.body as Record<string, unknown>) || {};
  const preview = validateBackupPayload(body);
  res.json(preview);
});

app.post('/api/backup/import', requireAuth(db), requireOwner, (req: AuthenticatedRequest, res, next) => {
  try {
    const storage = computeStorageMetrics(db);
    if (storage.enforceHardLimit && storage.isExceeded) {
      throw new ApiError(
        413,
        'Storage limit exceeded. Please contact support (03336305066) before importing backups.'
      );
    }
    const wrapper = req.body as { mode?: 'replace' | 'merge'; data?: Record<string, unknown> };
    const mode: 'replace' | 'merge' = wrapper?.mode === 'merge' ? 'merge' : 'replace';
    const payload = wrapper?.data && typeof wrapper.data === 'object' ? wrapper.data : (req.body as Record<string, unknown>);
    const preview = applyBackupRestore(payload, mode, req.user!);
    res.json({ ok: true, mode, preview });
  } catch (err) {
    next(err);
  }
});

app.post('/api/backup/restore', requireAuth(db), requireOwner, (req: AuthenticatedRequest, res, next) => {
  try {
    const storage = computeStorageMetrics(db);
    if (storage.enforceHardLimit && storage.isExceeded) {
      throw new ApiError(
        413,
        'Storage limit exceeded. Please contact support (03336305066) before restoring backups.'
      );
    }
    const preview = applyBackupRestore(req.body as Record<string, unknown>, 'replace', req.user!);
    res.json({ ok: true, mode: 'replace', preview });
  } catch (err) {
    next(err);
  }
});

// ---------------- Cloud Retention (Rolling 6-Month) & OneDrive Backup Metadata ----------------
const syncConfigSchema = z.object({
  firebaseEnabled: z.boolean().optional(),
  shopId: z.string().min(2).max(64).optional(),
  firebaseQuotaMb: z.number().finite().min(10).max(1024).optional(),
  oneDriveBackupDir: z.string().max(400).optional(),
});

const syncReportSchema = z.object({
  pushedTransactions: z.number().int().min(0),
  pushedExpenses: z.number().int().min(0),
  pushedCheckpoints: z.number().int().min(0),
  prunedCloudTransactions: z.number().int().min(0),
  prunedCloudExpenses: z.number().int().min(0),
  estimatedCloudBytes: z.number().int().min(0),
  cutoffDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});

const oneDriveEventSchema = z.object({
  fileName: z.string().min(1).max(180),
  folderPath: z.string().min(1).max(400),
});

app.get('/api/sync/status', requireAuth(db), (_req, res) => {
  res.json({
    sync: getSyncStatus(db),
    storage: computeStorageMetrics(db),
  });
});

app.put('/api/sync/config', requireAuth(db), requireOwner, (req: AuthenticatedRequest, res, next) => {
  try {
    const body = (req.body as Record<string, unknown>) || {};
    if ('geminiApiKey' in body || 'apiKey' in body || 'developerSecret' in body) {
      throw new ApiError(400, 'Secrets and API keys cannot be modified from sync settings.');
    }
    const parsed = syncConfigSchema.safeParse(body);
    if (!parsed.success) throw new ApiError(400, parsed.error.issues[0]?.message || 'Invalid sync config.');
    const sync = updateSyncConfig(db, req.user!.name, parsed.data);
    res.json({ ok: true, sync });
  } catch (err) {
    next(err);
  }
});

app.get('/api/sync/firebase-bundle', requireAuth(db), requireOwner, (_req, res) => {
  res.json(buildFirebaseRetentionBundle(db));
});

app.post('/api/sync/firebase-report', requireAuth(db), requireOwner, (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = syncReportSchema.safeParse(req.body);
    if (!parsed.success) throw new ApiError(400, parsed.error.issues[0]?.message || 'Invalid sync report.');
    const sync = recordFirebaseSyncReport(db, req.user!.name, parsed.data);
    res.json({ ok: true, sync });
  } catch (err) {
    next(err);
  }
});

app.post('/api/sync/onedrive-record', requireAuth(db), requireOwner, (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = oneDriveEventSchema.safeParse(req.body);
    if (!parsed.success) throw new ApiError(400, parsed.error.issues[0]?.message || 'Invalid OneDrive backup record.');
    const sync = recordOneDriveBackupEvent(db, req.user!.name, parsed.data.fileName, parsed.data.folderPath);
    res.json({ ok: true, sync });
  } catch (err) {
    next(err);
  }
});

app.get('/api/sync/onedrive-snapshot', requireAuth(db), requireOwner, (_req, res) => {
  const status = getSyncStatus(db);
  if (!status.localHasLiveData) {
    res.status(409).json({
      error: 'Local database appears empty (fresh PC / post-reset). Writing it to OneDrive is blocked to protect existing backups. Restore from OneDrive first.',
    });
    return;
  }
  res.json({
    ok: true,
    hasLiveData: status.localHasLiveData,
    snapshot: buildFullBackupDump(),
  });
});

// ---------------- Day Open / Close Check ----------------
const dayOpenSchema = z.object({
  skipped: z.boolean(),
  actualCount: z.number().finite().min(0).optional(),
  note: z.string().max(240).optional(),
});

const dayCloseSchema = z.object({
  actualDrawerCash: z.number().finite().min(0),
  note: z.string().max(240).optional(),
});

app.get('/api/cash-shift/status', requireAuth(db), (_req, res) => {
  res.json({ shift: getCashShiftStatus(db) });
});

app.post('/api/cash-shift/open', requireAuth(db), requirePermission('pos'), (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = dayOpenSchema.safeParse(req.body);
    if (!parsed.success) throw new ApiError(400, parsed.error.issues[0]?.message || 'Invalid day open payload.');
    res.json({ ok: true, shift: recordDayOpen(db, req.user!, parsed.data) });
  } catch (err) {
    next(err);
  }
});

app.post('/api/cash-shift/close', requireAuth(db), requireOwner, (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = dayCloseSchema.safeParse(req.body);
    if (!parsed.success) throw new ApiError(400, parsed.error.issues[0]?.message || 'Invalid day close payload.');
    res.json({ ok: true, shift: recordDayClose(db, req.user!, parsed.data) });
  } catch (err) {
    next(err);
  }
});

const dayReopenSchema = z.object({
  pin: z.string().min(4).max(20),
  note: z.string().max(240).optional(),
});

app.post('/api/cash-shift/reopen', requireAuth(db), requirePermission('pos'), (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = dayReopenSchema.safeParse(req.body);
    if (!parsed.success) throw new ApiError(400, parsed.error.issues[0]?.message || 'Owner PIN is required.');
    res.json({ ok: true, shift: reopenDay(db, req.user!, parsed.data) });
  } catch (err) {
    next(err);
  }
});


// Return JSON 404 for unmatched /api/* routes instead of falling through to SPA HTML
app.all('/api/*', (_req, res) => {
  res.status(404).json({ error: 'API route not found.' });
});

// JSON API error handler
app.use('/api', (err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof ApiError) {
    res.status(err.status).json({ error: err.message });
    return;
  }
  console.error('API Error:', err);
  res.status(500).json({ error: 'Internal server error. Transaction rolled back safely.' });
});

// Mount Vite in dev, or serve static dist/ in prod
async function startServer() {
  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = process.env.AGRILEDGER_DIST_DIR
      ? path.resolve(process.env.AGRILEDGER_DIST_DIR)
      : path.resolve(process.cwd(), 'dist');
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir));
      app.get('*', (_req, res) => {
        res.sendFile(path.resolve(distDir, 'index.html'));
      });
    }
  }

  const host = process.env.AGRILEDGER_BIND_HOST || '0.0.0.0';
  app.listen(PORT, host, () => {
    console.log(`AgriLedger Pro running on http://${host === '0.0.0.0' ? 'localhost' : host}:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start AgriLedger Pro:', err);
  process.exit(1);
});
