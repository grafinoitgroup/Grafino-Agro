import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { checkCreditSafety, getAccountBalance, getFefoBatch, round2 } from './accounting.ts';
import { fmtPKR } from '../src/lib/format.ts';
import { verifyPin } from './auth.ts';
import {
  dbGet,
  getDefaultBankAccountId,
  getDefaultCashAccountId,
  getShopSettings,
  nextVoucherSeq,
  runInTransaction,
  writeAuditLog,
} from './db.ts';
import type { AccountCategory, AccountRole, SafeUser, StoreLocation } from '../src/types/domain.ts';

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function checkIdempotency(db: DatabaseSync, key?: string | null): unknown | null {
  if (!key) return null;
  const row = dbGet<{ response_json: string | null }>(
    db,
    'SELECT response_json FROM sync_queue WHERE idempotency_key = ?',
    key
  );
  if (!row || !row.response_json) return null;
  return JSON.parse(row.response_json);
}

function recordIdempotency(
  db: DatabaseSync,
  key: string | null | undefined,
  action: string,
  payload: unknown,
  response: unknown
): void {
  if (!key) return;
  db.prepare(
    `INSERT INTO sync_queue (idempotency_key, action, payload_json, status, response_json)
     VALUES (?, ?, ?, 'processed', ?)
     ON CONFLICT(idempotency_key) DO NOTHING`
  ).run(key, action, JSON.stringify(payload), JSON.stringify(response));
}

export interface CreateInvoiceInput {
  idempotencyKey?: string;
  type: 'Sales' | 'Sales Return' | 'Purchase' | 'Purchase Return';
  accountId: string;
  policy?: string;
  refPolicy?: string;
  prNo?: string;
  remarks?: string;
  mode?: 'Cash' | 'Online Banking' | 'Partial' | 'Udhar';
  counterId?: string | null;
  cashReceived?: number;
  promiseDate?: string;
  date?: string;
  override?: {
    supervisorUsername: string;
    supervisorPin: string;
    reason: string;
  };
  items: Array<{
    productId: string;
    batchId?: string | null;
    batchNo?: string;
    expiry?: string;
    store?: StoreLocation;
    qty: number;
    rate: number;
    discPct?: number;
    discAmount?: number;
    unitMode?: 'unit' | 'carton';
    packQty?: number;
  }>;
}

export function executeInvoice(db: DatabaseSync, user: SafeUser, input: CreateInvoiceInput) {
  const cached = checkIdempotency(db, input.idempotencyKey);
  if (cached) return cached;

  if (!input.items.length) {
    throw new ApiError(400, 'Invoice must include at least one item.');
  }

  return runInTransaction(db, () => {
    const insideCached = checkIdempotency(db, input.idempotencyKey);
    if (insideCached) return insideCached;

    const shop = getShopSettings(db);
    const txDate = input.date || shop.workingDate;
    const acc = dbGet<{ id: string; name: string; category: string; phone: string; limit_amount: number; is_system: number }>(
      db,
      'SELECT id, name, category, phone, limit_amount, is_system FROM accounts WHERE id = ?',
      input.accountId
    );
    if (!acc) throw new ApiError(404, 'Selected account not found.');

    const resolvedItems: Array<{
      productId: string;
      batchId: string | null;
      name: string;
      batchNo: string;
      expiry: string;
      store: StoreLocation;
      qty: number;
      rate: number;
      discPct: number;
      amount: number;
      unitMode: 'unit' | 'carton';
      packQty: number;
      unitsPerCarton: number;
    }> = [];

    let total = 0;
    for (const raw of input.items) {
      const prod = dbGet<{ id: string; name: string; units_per_carton: number; sale_price: number; purchase_price: number }>(
        db,
        'SELECT id, name, units_per_carton, sale_price, purchase_price FROM products WHERE id = ?',
        raw.productId
      );
      if (!prod) throw new ApiError(404, `Product ${raw.productId} not found.`);
      if (!Number.isFinite(raw.qty) || raw.qty <= 0) {
        throw new ApiError(400, `Quantity for ${prod.name} must be greater than 0.`);
      }
      if (!Number.isFinite(raw.rate) || raw.rate < 0) {
        throw new ApiError(400, `Rate for ${prod.name} cannot be negative.`);
      }
      const gross = round2(raw.qty * raw.rate);
      const hasFixedDisc = raw.discAmount !== undefined && Number.isFinite(Number(raw.discAmount));
      const discAmt = hasFixedDisc
        ? round2(Math.min(gross, Math.max(0, Number(raw.discAmount))))
        : round2((gross * Math.min(100, Math.max(0, Number(raw.discPct || 0)))) / 100);
      const amount = round2(Math.max(0, gross - discAmt));
      const discPct = gross > 0 ? round2((discAmt / gross) * 100) : 0;
      total = round2(total + amount);

      let targetBatch: { id: string; batch_no: string; expiry: string; store: string; qty: number } | undefined;
      if (raw.batchId) {
        targetBatch = dbGet<{ id: string; batch_no: string; expiry: string; store: string; qty: number }>(
          db,
          'SELECT id, batch_no, expiry, store, qty FROM batches WHERE id = ? AND product_id = ?',
          raw.batchId,
          prod.id
        );
      }

      if (input.type === 'Sales') {
        if (!targetBatch) {
          const fefo = getFefoBatch(db, prod.id, null);
          if (!fefo) throw new ApiError(400, `No valid non-expired FEFO stock available for ${prod.name}.`);
          targetBatch = fefo;
        }
        // Strict server-side FEFO/expiry lock: never allow expired batch sales
        if (targetBatch.expiry < shop.workingDate) {
          throw new ApiError(
            400,
            `Blocked: Batch ${targetBatch.batch_no} of ${prod.name} expired on ${targetBatch.expiry}.`
          );
        }
        if (targetBatch.qty < raw.qty) {
          throw new ApiError(
            400,
            `Insufficient stock in batch ${targetBatch.batch_no} for ${prod.name} (Available: ${targetBatch.qty}, Requested: ${raw.qty}).`
          );
        }
      } else if (input.type === 'Purchase Return') {
        if (!targetBatch) {
          targetBatch = dbGet<{ id: string; batch_no: string; expiry: string; store: string; qty: number }>(
            db,
            'SELECT id, batch_no, expiry, store, qty FROM batches WHERE product_id = ? AND qty >= ? ORDER BY expiry ASC LIMIT 1',
            prod.id,
            raw.qty
          );
        }
        if (!targetBatch || targetBatch.qty < raw.qty) {
          throw new ApiError(400, `Insufficient stock to return for ${prod.name}.`);
        }
      } else if (input.type === 'Purchase' && !targetBatch) {
        const desiredBatchNo = raw.batchNo?.trim();
        const desiredStore: StoreLocation = raw.store || 'Shop';
        const desiredExpiry = raw.expiry || '2028-06-30';
        if (desiredBatchNo) {
          targetBatch = dbGet<{ id: string; batch_no: string; expiry: string; store: string; qty: number }>(
            db,
            'SELECT id, batch_no, expiry, store, qty FROM batches WHERE product_id = ? AND batch_no = ? AND store = ? LIMIT 1',
            prod.id,
            desiredBatchNo,
            desiredStore
          );
          if (!targetBatch) {
            const newBatchId = `b_${crypto.randomUUID().slice(0, 10)}`;
            db.prepare(
              `INSERT INTO batches (id, product_id, batch_no, store, expiry, qty, pack_type, parent_batch_id)
               VALUES (?, ?, ?, ?, ?, 0, 'Carton', NULL)`
            ).run(newBatchId, prod.id, desiredBatchNo, desiredStore, desiredExpiry);
            targetBatch = { id: newBatchId, batch_no: desiredBatchNo, expiry: desiredExpiry, store: desiredStore, qty: 0 };
          }
        } else {
          targetBatch = dbGet<{ id: string; batch_no: string; expiry: string; store: string; qty: number }>(
            db,
            'SELECT id, batch_no, expiry, store, qty FROM batches WHERE product_id = ? ORDER BY expiry DESC LIMIT 1',
            prod.id
          );
        }
      } else if (!targetBatch) {
        // Sales Return uses latest valid batch
        targetBatch = dbGet<{ id: string; batch_no: string; expiry: string; store: string; qty: number }>(
          db,
          'SELECT id, batch_no, expiry, store, qty FROM batches WHERE product_id = ? ORDER BY expiry DESC LIMIT 1',
          prod.id
        );
      }

      resolvedItems.push({
        productId: prod.id,
        batchId: targetBatch ? targetBatch.id : null,
        name: prod.name,
        batchNo: targetBatch ? targetBatch.batch_no : (raw.batchNo || 'NEW-RET'),
        expiry: targetBatch ? targetBatch.expiry : (raw.expiry || '2028-06-30'),
        store: (targetBatch?.store as StoreLocation) || raw.store || 'Shop',
        qty: raw.qty,
        rate: round2(raw.rate),
        discPct,
        amount,
        unitMode: raw.unitMode || 'unit',
        packQty: raw.packQty || raw.qty,
        unitsPerCarton: prod.units_per_carton || 1,
      });
    }

    const cashReceived = round2(Math.max(0, Number(input.cashReceived ?? (input.mode === 'Udhar' ? 0 : total))));
    if (cashReceived > total + 0.01) {
      throw new ApiError(400, `${input.type} paid/refunded amount cannot exceed invoice total.`);
    }

    const creditAdd = round2(Math.max(0, total - cashReceived));
    const creditCheck = checkCreditSafety(db, acc.id, creditAdd, input.type);

    if (creditCheck.blockedAnonymous) {
      throw new ApiError(400, creditCheck.reasons[0] || 'Anonymous / Walk-in Udhar is blocked.');
    }

    let approvedOverride: {
      supervisorName: string;
      supervisorRole: string;
      overrideType: 'LIMIT_EXCEEDED' | 'OVERDUE_BLOCK' | 'BOTH';
      reason: string;
    } | null = null;

    if (creditCheck.requiresOverride && creditCheck.overrideType) {
      if (!input.override?.supervisorUsername || !input.override?.supervisorPin || !input.override?.reason?.trim()) {
        throw new ApiError(
          409,
          `CREDIT_OVERRIDE_REQUIRED: ${creditCheck.reasons.join(' ')}`
        );
      }
      const supUsername = input.override.supervisorUsername.trim().toUpperCase();
      const supRow = dbGet<{ id: string; name: string; username: string; role: string; pin_hash: string; perms_json: string; is_active: number }>(
        db,
        'SELECT id, name, username, role, pin_hash, perms_json, COALESCE(is_active, 1) as is_active FROM users WHERE UPPER(username) = ?',
        supUsername
      );
      if (!supRow || supRow.is_active !== 1 || !verifyPin(input.override.supervisorPin.trim(), supRow.pin_hash)) {
        throw new ApiError(403, 'Invalid or disabled Supervisor / Owner account PIN for credit override.');
      }
      let canApprove = supRow.role === 'Owner' || supRow.role === 'Manager';
      try {
        const sp = JSON.parse(supRow.perms_json) as Record<string, boolean>;
        if (sp.approve_credit_override === true) canApprove = true;
        if (sp.approve_credit_override === false && supRow.role !== 'Owner') canApprove = false;
      } catch {
        // fallback to role check
      }
      if (!canApprove) {
        throw new ApiError(403, 'Only Owner or authorized Supervisor can approve a credit override.');
      }
      approvedOverride = {
        supervisorName: supRow.name,
        supervisorRole: supRow.role,
        overrideType: creditCheck.overrideType,
        reason: input.override.reason.trim(),
      };
    }

    const seq = nextVoucherSeq(db);
    const prefix =
      input.type === 'Sales Return'
        ? 'RSICSH'
        : input.type === 'Purchase Return'
        ? 'PRET'
        : input.type === 'Purchase'
        ? 'PINV'
        : creditAdd > 0
        ? 'SICRD'
        : 'SICSH';
    const voucherNo = `${prefix}/${txDate.slice(0, 4)}/${String(seq).padStart(6, '0')}`;
    const txId = `tx_${crypto.randomUUID().slice(0, 12)}`;
    const lockedAt = `${txDate} ${new Date().toTimeString().slice(0, 5)}`;

    let counterId: string | null = cashReceived > 0 ? input.counterId || null : null;
    if (cashReceived > 0 && !counterId) {
      counterId =
        input.mode === 'Online Banking'
          ? getDefaultBankAccountId(db) || getDefaultCashAccountId(db)
          : getDefaultCashAccountId(db);
    }

    db.prepare(
      `INSERT INTO transactions (id, voucher_no, type, date, account_id, counter_id, policy, ref_policy, ref_voucher_no, pr_no, remarks, cash_received, debit, credit, promise_date, is_locked, locked_at, created_by, idempotency_key)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, 0, 0, ?, 1, ?, ?, ?)`
    ).run(
      txId,
      voucherNo,
      input.type,
      txDate,
      acc.id,
      counterId,
      input.policy || 'NGS+NRSG-26',
      input.refPolicy || '',
      input.prNo || '',
      input.remarks || input.mode || input.type,
      cashReceived,
      input.promiseDate || '',
      lockedAt,
      user.username,
      input.idempotencyKey || null
    );

    if (approvedOverride) {
      db.prepare(
        `INSERT INTO credit_overrides (id, voucher_no, account_id, requested_by, approved_by, approved_role, override_type, previous_balance, new_credit, projected_balance, credit_limit, reason, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        `ovr_${crypto.randomUUID().slice(0, 10)}`,
        voucherNo,
        acc.id,
        user.name,
        approvedOverride.supervisorName,
        approvedOverride.supervisorRole,
        approvedOverride.overrideType,
        creditCheck.currentBalance,
        creditCheck.newCredit,
        creditCheck.projectedBalance,
        creditCheck.creditLimit,
        approvedOverride.reason,
        lockedAt
      );
      writeAuditLog(
        db,
        approvedOverride.supervisorName,
        'Credit Override',
        voucherNo,
        approvedOverride.overrideType,
        `Approved by ${approvedOverride.supervisorName} (${approvedOverride.supervisorRole}) for ${acc.name}: +Rs. ${fmtPKR(creditCheck.newCredit)} · Reason: ${approvedOverride.reason}`
      );
    }

    const insertItem = db.prepare(
      `INSERT INTO transaction_items (id, transaction_id, product_id, batch_id, name, batch_no, expiry, qty, rate, disc_pct, amount, unit_mode, pack_qty, units_per_carton)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const updateBatchQty = db.prepare('UPDATE batches SET qty = ? WHERE id = ?');
    const insertMove = db.prepare(
      `INSERT INTO stock_movements (id, batch_id, product_id, movement_type, qty_delta, store, voucher_no, remarks, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );

    const nowTs = `${txDate} ${new Date().toTimeString().slice(0, 5)}`;

    for (const it of resolvedItems) {
      insertItem.run(
        `txi_${crypto.randomUUID().slice(0, 12)}`,
        txId,
        it.productId,
        it.batchId,
        it.name,
        it.batchNo,
        it.expiry,
        it.qty,
        it.rate,
        it.discPct,
        it.amount,
        it.unitMode,
        it.packQty,
        it.unitsPerCarton
      );

      if (it.batchId) {
        const current = dbGet<{ qty: number }>(db, 'SELECT qty FROM batches WHERE id = ?', it.batchId);
        if (current) {
          const isOut = input.type === 'Sales' || input.type === 'Purchase Return';
          const nextQty = isOut ? current.qty - it.qty : current.qty + it.qty;
          if (nextQty < 0) throw new ApiError(400, `Stock went negative for ${it.name}. Transaction rolled back.`);
          updateBatchQty.run(round2(nextQty), it.batchId);

          const mType =
            input.type === 'Sales'
              ? 'SALE'
              : input.type === 'Sales Return'
              ? 'SALE_RETURN'
              : input.type === 'Purchase Return'
              ? 'PURCHASE_RETURN'
              : 'PURCHASE';
          insertMove.run(
            `mv_${crypto.randomUUID().slice(0, 12)}`,
            it.batchId,
            it.productId,
            mType,
            isOut ? -it.qty : it.qty,
            it.store,
            voucherNo,
            `${input.type} · ${acc.name}`,
            user.username,
            nowTs
          );
        }
      }
    }

    const updatedPartyBalance = acc.is_system === 1 ? 0 : getAccountBalance(db, acc.id);
    const response = {
      id: txId,
      voucherNo,
      type: input.type,
      date: txDate,
      accountId: acc.id,
      accountName: acc.name,
      accountPhone: acc.phone,
      total,
      cashReceived,
      creditAdded: creditAdd,
      updatedBalance: updatedPartyBalance,
      items: resolvedItems,
    };

    writeAuditLog(
      db,
      user.name,
      'POS',
      voucherNo,
      input.type,
      `${input.type} Rs. ${fmtPKR(total)} · Paid Rs. ${fmtPKR(cashReceived)} (${acc.name})`
    );
    recordIdempotency(db, input.idempotencyKey, 'INVOICE', input, response);
    return response;
  });
}

export interface CreateVoucherInput {
  idempotencyKey?: string;
  type: 'Cash Receipt' | 'Cash Payment' | 'Online Banking' | 'Bank Receipt' | 'Bank Payment' | 'Policy Adjustment';
  accountId: string;
  counterId?: string | null;
  policy?: string;
  prNo?: string;
  remarks?: string;
  amount: number;
  direction?: 'debit' | 'credit'; // explicit for Policy Adjustment
  date?: string;
}

export function executeVoucher(db: DatabaseSync, user: SafeUser, input: CreateVoucherInput) {
  const cached = checkIdempotency(db, input.idempotencyKey);
  if (cached) return cached;

  if (!Number.isFinite(input.amount) || input.amount <= 0) {
    throw new ApiError(400, 'Voucher amount must be greater than zero.');
  }

  return runInTransaction(db, () => {
    const insideCached = checkIdempotency(db, input.idempotencyKey);
    if (insideCached) return insideCached;

    const shop = getShopSettings(db);
    const txDate = input.date || shop.workingDate;
    const acc = dbGet<{ id: string; name: string; phone: string; category: string; is_system: number }>(
      db,
      'SELECT id, name, phone, category, is_system FROM accounts WHERE id = ?',
      input.accountId
    );
    if (!acc || acc.is_system === 1) {
      throw new ApiError(400, 'Select a valid non-system partner account.');
    }

    const amt = round2(input.amount);
    let debit = 0;
    let credit = 0;
    let counterId: string | null = input.counterId || null;

    if (input.type === 'Cash Payment' || input.type === 'Bank Payment') {
      debit = amt;
      counterId =
        counterId ||
        (input.type === 'Bank Payment'
          ? getDefaultBankAccountId(db) || getDefaultCashAccountId(db)
          : getDefaultCashAccountId(db));
    } else if (input.type === 'Policy Adjustment') {
      if (input.direction === 'credit') credit = amt;
      else debit = amt;
      counterId = null; // non-cash adjustment
    } else {
      // Cash Receipt, Online Banking, Bank Receipt
      credit = amt;
      counterId =
        counterId ||
        (input.type === 'Online Banking' || input.type === 'Bank Receipt'
          ? getDefaultBankAccountId(db) || getDefaultCashAccountId(db)
          : getDefaultCashAccountId(db));
    }

    const seq = nextVoucherSeq(db);
    const prefix =
      input.type === 'Cash Receipt'
        ? 'CR'
        : input.type === 'Cash Payment'
        ? 'CP'
        : input.type === 'Policy Adjustment'
        ? 'ADJ'
        : 'BNK';
    const voucherNo = `${prefix}/${txDate.slice(0, 4)}/${String(seq).padStart(5, '0')}`;
    const txId = `tx_${crypto.randomUUID().slice(0, 12)}`;

    const lockedAt = `${txDate} ${new Date().toTimeString().slice(0, 5)}`;

    db.prepare(
      `INSERT INTO transactions (id, voucher_no, type, date, account_id, counter_id, policy, ref_policy, ref_voucher_no, pr_no, remarks, cash_received, debit, credit, promise_date, is_locked, locked_at, created_by, idempotency_key)
       VALUES (?, ?, ?, ?, ?, ?, ?, '', '', ?, ?, 0, ?, ?, '', 1, ?, ?, ?)`
    ).run(
      txId,
      voucherNo,
      input.type,
      txDate,
      acc.id,
      counterId,
      input.policy || 'NGS+NRSG-26',
      input.prNo || '',
      input.remarks || input.type,
      debit,
      credit,
      lockedAt,
      user.username,
      input.idempotencyKey || null
    );

    const updatedBalance = getAccountBalance(db, acc.id);
    const response = {
      id: txId,
      voucherNo,
      type: input.type,
      date: txDate,
      accountId: acc.id,
      accountName: acc.name,
      debit,
      credit,
      counterId,
      updatedBalance,
    };

    writeAuditLog(
      db,
      user.name,
      'Vouchers',
      voucherNo,
      input.type,
      `${input.type} Rs. ${fmtPKR(amt)} · ${acc.name}`
    );
    recordIdempotency(db, input.idempotencyKey, 'VOUCHER', input, response);
    return response;
  });
}

export interface RepackInput {
  idempotencyKey?: string;
  productId: string;
  store: StoreLocation;
  cartons: number;
  batchId?: string;
}

export function executeRepack(db: DatabaseSync, user: SafeUser, input: RepackInput) {
  const cached = checkIdempotency(db, input.idempotencyKey);
  if (cached) return cached;

  const cartons = Math.floor(Number(input.cartons || 0));
  if (cartons < 1) throw new ApiError(400, 'Cartons to convert must be at least 1.');

  return runInTransaction(db, () => {
    const insideCached = checkIdempotency(db, input.idempotencyKey);
    if (insideCached) return insideCached;

    const shop = getShopSettings(db);
    const prod = dbGet<{ id: string; name: string; units_per_carton: number }>(
      db,
      'SELECT id, name, units_per_carton FROM products WHERE id = ?',
      input.productId
    );
    if (!prod) throw new ApiError(404, 'Product not found.');
    if (prod.units_per_carton <= 1) {
      throw new ApiError(400, `${prod.name} is already packed as single units (1x1).`);
    }

    const needUnits = cartons * prod.units_per_carton;
    let sourceBatch:
      | { id: string; batch_no: string; store: string; expiry: string; qty: number; pack_type: string }
      | undefined;

    if (input.batchId) {
      sourceBatch = dbGet<{ id: string; batch_no: string; store: string; expiry: string; qty: number; pack_type: string }>(
        db,
        'SELECT id, batch_no, store, expiry, qty, pack_type FROM batches WHERE id = ? AND product_id = ?',
        input.batchId,
        prod.id
      );
    } else {
      sourceBatch = dbGet<{ id: string; batch_no: string; store: string; expiry: string; qty: number; pack_type: string }>(
        db,
        `SELECT id, batch_no, store, expiry, qty, pack_type FROM batches
         WHERE product_id = ? AND store = ? AND pack_type = 'Carton' AND qty >= ? AND expiry >= ?
         ORDER BY expiry ASC LIMIT 1`,
        prod.id,
        input.store,
        needUnits,
        shop.workingDate
      );
    }

    if (!sourceBatch) {
      throw new ApiError(
        400,
        `Not enough valid carton stock in ${input.store} to break ${cartons} carton(s) (${needUnits} units) of ${prod.name}.`
      );
    }
    if (sourceBatch.expiry < shop.workingDate) {
      throw new ApiError(400, `Cannot repack expired batch ${sourceBatch.batch_no}.`);
    }
    if (sourceBatch.qty < needUnits) {
      throw new ApiError(
        400,
        `Batch ${sourceBatch.batch_no} only has ${sourceBatch.qty} units; need ${needUnits} units.`
      );
    }

    // 1. Deduct from source carton batch
    const remainingSourceQty = round2(sourceBatch.qty - needUnits);
    db.prepare('UPDATE batches SET qty = ? WHERE id = ?').run(remainingSourceQty, sourceBatch.id);

    // 2. Credit into paired Loose batch (same product, store, expiry, suffix -L)
    const looseBatchNo = sourceBatch.batch_no.endsWith('-L')
      ? sourceBatch.batch_no
      : `${sourceBatch.batch_no}-L`;
    const existingLoose = dbGet<{ id: string; qty: number }>(
      db,
      `SELECT id, qty FROM batches
       WHERE product_id = ? AND batch_no = ? AND store = ? AND pack_type = 'Loose' LIMIT 1`,
      prod.id,
      looseBatchNo,
      input.store
    );

    let looseBatchId: string;
    let newLooseQty: number;
    if (existingLoose) {
      looseBatchId = existingLoose.id;
      newLooseQty = round2(existingLoose.qty + needUnits);
      db.prepare('UPDATE batches SET qty = ? WHERE id = ?').run(newLooseQty, looseBatchId);
    } else {
      looseBatchId = `b_loose_${crypto.randomUUID().slice(0, 10)}`;
      newLooseQty = needUnits;
      db.prepare(
        `INSERT INTO batches (id, product_id, batch_no, store, expiry, qty, pack_type, parent_batch_id)
         VALUES (?, ?, ?, ?, ?, ?, 'Loose', ?)`
      ).run(looseBatchId, prod.id, looseBatchNo, input.store, sourceBatch.expiry, newLooseQty, sourceBatch.id);
    }

    // 3. Record balanced stock movements (REPACK_OUT + REPACK_IN sum to 0)
    const seq = nextVoucherSeq(db);
    const refNo = `RPK/${shop.workingDate.slice(0, 4)}/${String(seq).padStart(5, '0')}`;
    const nowTs = `${shop.workingDate} ${new Date().toTimeString().slice(0, 5)}`;
    const insertMove = db.prepare(
      `INSERT INTO stock_movements (id, batch_id, product_id, movement_type, qty_delta, store, voucher_no, remarks, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    insertMove.run(
      `mv_${crypto.randomUUID().slice(0, 12)}`,
      sourceBatch.id,
      prod.id,
      'REPACK_OUT',
      -needUnits,
      input.store,
      refNo,
      `Broke ${cartons} carton(s) from ${sourceBatch.batch_no}`,
      user.username,
      nowTs
    );
    insertMove.run(
      `mv_${crypto.randomUUID().slice(0, 12)}`,
      looseBatchId,
      prod.id,
      'REPACK_IN',
      needUnits,
      input.store,
      refNo,
      `Created ${needUnits} loose unit(s) in ${looseBatchNo}`,
      user.username,
      nowTs
    );

    const response = {
      voucherNo: refNo,
      productId: prod.id,
      productName: prod.name,
      store: input.store,
      cartonsConverted: cartons,
      unitsMoved: needUnits,
      sourceBatch: { id: sourceBatch.id, batchNo: sourceBatch.batch_no, remainingQty: remainingSourceQty },
      looseBatch: { id: looseBatchId, batchNo: looseBatchNo, qty: newLooseQty },
    };

    writeAuditLog(
      db,
      user.name,
      'Repack',
      refNo,
      'CartonToBottle',
      `Converted ${cartons} carton(s) (${needUnits} u) of ${prod.name}: ${sourceBatch.batch_no} -> ${looseBatchNo}`
    );
    recordIdempotency(db, input.idempotencyKey, 'REPACK', input, response);
    return response;
  });
}

export interface ReturnSupplierInput {
  idempotencyKey?: string;
  batchId: string;
  supplierId?: string;
  remarks?: string;
}

export function executeReturnSupplier(db: DatabaseSync, user: SafeUser, input: ReturnSupplierInput) {
  const cached = checkIdempotency(db, input.idempotencyKey);
  if (cached) return cached;

  return runInTransaction(db, () => {
    const insideCached = checkIdempotency(db, input.idempotencyKey);
    if (insideCached) return insideCached;

    const shop = getShopSettings(db);
    const batch = dbGet<{ id: string; product_id: string; batch_no: string; store: StoreLocation; expiry: string; qty: number }>(
      db,
      'SELECT id, product_id, batch_no, store, expiry, qty FROM batches WHERE id = ?',
      input.batchId
    );
    if (!batch) throw new ApiError(404, 'Batch not found.');
    if (batch.qty <= 0) throw new ApiError(400, `Batch ${batch.batch_no} has already been returned or has 0 stock.`);

    const prod = dbGet<{
      id: string;
      name: string;
      company: string;
      purchase_price: number;
      units_per_carton: number;
      supplier_return_enabled: number;
    }>(
      db,
      'SELECT id, name, company, purchase_price, units_per_carton, COALESCE(supplier_return_enabled, 0) as supplier_return_enabled FROM products WHERE id = ?',
      batch.product_id
    );
    if (!prod) throw new ApiError(404, 'Associated product not found.');
    if (prod.supplier_return_enabled !== 1) {
      throw new ApiError(
        400,
        `Supplier Return Policy is disabled for "${prod.name}". Enable it in Product settings before returning to supplier.`
      );
    }

    let supplier: { id: string; name: string } | undefined;
    if (input.supplierId) {
      supplier = dbGet<{ id: string; name: string }>(
        db,
        `SELECT id, name FROM accounts WHERE id = ? AND (category = 'Supplier' OR roles_json LIKE '%"Supplier"%')`,
        input.supplierId
      );
    }
    if (!supplier) {
      supplier = dbGet<{ id: string; name: string }>(
        db,
        `SELECT id, name FROM accounts WHERE (category = 'Supplier' OR roles_json LIKE '%"Supplier"%') AND name = ? LIMIT 1`,
        prod.company
      );
    }
    if (!supplier) {
      supplier = dbGet<{ id: string; name: string }>(
        db,
        `SELECT id, name FROM accounts WHERE (category = 'Supplier' OR roles_json LIKE '%"Supplier"%') LIMIT 1`
      );
    }
    if (!supplier) throw new ApiError(400, 'No supplier account configured for purchase return.');

    const returnQty = Number(batch.qty);
    const unitCost = round2(prod.purchase_price || 0);
    const returnValue = round2(returnQty * unitCost);

    const seq = nextVoucherSeq(db);
    const voucherNo = `PRET/EXP/${String(seq).padStart(5, '0')}`;
    const txId = `tx_${crypto.randomUUID().slice(0, 12)}`;

    const lockedAt = `${shop.workingDate} ${new Date().toTimeString().slice(0, 5)}`;

    // Post balanced Purchase Return transaction (Debit supplier via transaction_items row, matching canonical ledger!)
    db.prepare(
      `INSERT INTO transactions (id, voucher_no, type, date, account_id, counter_id, policy, ref_policy, ref_voucher_no, pr_no, remarks, cash_received, debit, credit, promise_date, is_locked, locked_at, created_by, idempotency_key)
       VALUES (?, ?, 'Purchase Return', ?, ?, NULL, 'EXP-RET', '', '', '', ?, 0, 0, 0, '', 1, ?, ?, ?)`
    ).run(
      txId,
      voucherNo,
      shop.workingDate,
      supplier.id,
      input.remarks || `Expiry return batch ${batch.batch_no} (${batch.expiry})`,
      lockedAt,
      user.username,
      input.idempotencyKey || null
    );

    db.prepare(
      `INSERT INTO transaction_items (id, transaction_id, product_id, batch_id, name, batch_no, expiry, qty, rate, disc_pct, amount, unit_mode, pack_qty, units_per_carton)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'unit', ?, ?)`
    ).run(
      `txi_${crypto.randomUUID().slice(0, 12)}`,
      txId,
      prod.id,
      batch.id,
      prod.name,
      batch.batch_no,
      batch.expiry,
      returnQty,
      unitCost,
      returnValue,
      returnQty,
      prod.units_per_carton || 1
    );

    // Atomically zero batch qty and record stock movement
    db.prepare('UPDATE batches SET qty = 0 WHERE id = ?').run(batch.id);
    db.prepare(
      `INSERT INTO stock_movements (id, batch_id, product_id, movement_type, qty_delta, store, voucher_no, remarks, created_by, created_at)
       VALUES (?, ?, ?, 'EXPIRY_RETURN', ?, ?, ?, ?, ?, ?)`
    ).run(
      `mv_${crypto.randomUUID().slice(0, 12)}`,
      batch.id,
      prod.id,
      -returnQty,
      batch.store,
      voucherNo,
      `Returned expired/expiring batch ${batch.batch_no} to ${supplier.name}`,
      user.username,
      `${shop.workingDate} ${new Date().toTimeString().slice(0, 5)}`
    );

    const updatedSupplierBalance = getAccountBalance(db, supplier.id);
    const response = {
      voucherNo,
      batchId: batch.id,
      batchNo: batch.batch_no,
      productName: prod.name,
      supplierId: supplier.id,
      supplierName: supplier.name,
      returnedQty: returnQty,
      // Only expose monetary cost value if user is authorized to view purchase rates
      ...(user.perms.purchaseRate ? { returnValue, updatedSupplierBalance } : {}),
    };

    writeAuditLog(
      db,
      user.name,
      'Expiry Return',
      voucherNo,
      'Purchase Return',
      `Returned ${returnQty} u of ${prod.name} (${batch.batch_no}) to ${supplier.name}`
    );
    recordIdempotency(db, input.idempotencyKey, 'RETURN_SUPPLIER', input, response);
    return response;
  });
}

export interface CreateAccountInput {
  idempotencyKey?: string;
  name: string;
  category: AccountCategory;
  roles?: AccountRole[];
  area: string;
  phone?: string;
  guarantor?: string;
  limitAmount?: number;
  openDr?: number;
  openCr?: number;
  openingBalance?: number;
  openingSide?: 'DR' | 'CR';
  secondaryOpeningBalance?: number;
  secondaryOpeningSide?: 'DR' | 'CR';
}

export function executeCreateAccount(db: DatabaseSync, user: SafeUser, input: CreateAccountInput) {
  const cached = checkIdempotency(db, input.idempotencyKey);
  if (cached) return cached;

  return runInTransaction(db, () => {
    const insideCached = checkIdempotency(db, input.idempotencyKey);
    if (insideCached) return insideCached;

    const shop = getShopSettings(db);
    const id = `acc_${crypto.randomUUID().slice(0, 10)}`;
    const normalizedRoles: AccountRole[] =
      input.roles && input.roles.length > 0
        ? Array.from(new Set(input.roles))
        : input.category === 'Bank'
        ? ['Banking']
        : input.category === 'Cash'
        ? ['Cash']
        : input.category === 'Supplier'
        ? ['Supplier']
        : input.category === 'Other'
        ? ['Other']
        : ['Customer'];

    const primaryCategory: AccountCategory =
      input.category ||
      (normalizedRoles.includes('Customer')
        ? 'Customer'
        : normalizedRoles.includes('Supplier')
        ? 'Supplier'
        : normalizedRoles.includes('Banking')
        ? 'Bank'
        : normalizedRoles.includes('Cash')
        ? 'Cash'
        : 'Other');

    const prefix =
      primaryCategory === 'Supplier'
        ? 'SUP-'
        : primaryCategory === 'Bank'
        ? 'BNK-'
        : primaryCategory === 'Cash'
        ? 'CSH-'
        : primaryCategory === 'Other'
        ? 'OTH-'
        : '';
    const code = `${prefix}${String(Date.now()).slice(-7)}${Math.floor(Math.random() * 90 + 10)}`;

    let openDr = 0;
    let openCr = 0;
    let resolvedSide: 'DR' | 'CR' =
      normalizedRoles.includes('Supplier') && !normalizedRoles.includes('Customer') ? 'CR' : 'DR';

    if (input.openingBalance !== undefined || input.secondaryOpeningBalance !== undefined) {
      const rawOpen = Number(input.openingBalance || 0);
      if (!Number.isFinite(rawOpen) || rawOpen < 0) {
        throw new ApiError(400, 'Opening balance must be a valid non-negative number.');
      }
      const roundedOpen = Math.round(rawOpen);
      if (input.openingSide === 'DR' || input.openingSide === 'CR') {
        resolvedSide = input.openingSide;
      }
      if (roundedOpen > 0) {
        if (resolvedSide === 'DR') openDr += roundedOpen;
        else openCr += roundedOpen;
      }

      if (input.secondaryOpeningBalance !== undefined) {
        const rawOpen2 = Number(input.secondaryOpeningBalance || 0);
        if (!Number.isFinite(rawOpen2) || rawOpen2 < 0) {
          throw new ApiError(400, '2nd opening balance must be a valid non-negative number.');
        }
        const roundedOpen2 = Math.round(rawOpen2);
        const secondarySide: 'DR' | 'CR' =
          input.secondaryOpeningSide === 'DR' || input.secondaryOpeningSide === 'CR'
            ? input.secondaryOpeningSide
            : resolvedSide === 'DR'
            ? 'CR'
            : 'DR';
        if (roundedOpen2 > 0) {
          if (secondarySide === 'DR') openDr += roundedOpen2;
          else openCr += roundedOpen2;
        }
      }
      resolvedSide = openCr > openDr ? 'CR' : 'DR';
    } else {
      const rawDr = Number(input.openDr || 0);
      const rawCr = Number(input.openCr || 0);
      if (!Number.isFinite(rawDr) || rawDr < 0 || !Number.isFinite(rawCr) || rawCr < 0) {
        throw new ApiError(400, 'Opening Dr/Cr balances must be valid non-negative numbers.');
      }
      openDr = Math.round(rawDr);
      openCr = Math.round(rawCr);
      resolvedSide = openCr > openDr ? 'CR' : 'DR';
    }

    const limitAmount = Number(input.limitAmount || 0);
    if (!Number.isFinite(limitAmount) || limitAmount < 0) {
      throw new ApiError(400, 'Credit limit must be a valid non-negative number.');
    }

    db.prepare(
      `INSERT INTO accounts (id, code, name, category, roles_json, area, phone, guarantor, limit_amount, open_dr, open_cr, last_tally, is_system)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`
    ).run(
      id,
      code,
      input.name.trim(),
      primaryCategory,
      JSON.stringify(normalizedRoles),
      input.area.trim() || shop.city,
      (input.phone || '').trim(),
      (input.guarantor || '').trim(),
      Math.round(limitAmount),
      openDr,
      openCr,
      shop.workingDate
    );

    const hasOpening = openDr > 0 || openCr > 0;
    const netOpening = openDr - openCr;
    const response = {
      id,
      code,
      name: input.name.trim(),
      category: primaryCategory,
      roles: normalizedRoles,
      area: input.area.trim() || shop.city,
      openDr,
      openCr,
      openingBalance: hasOpening ? Math.abs(netOpening) : 0,
      openingSide: resolvedSide,
      balance: netOpening,
    };
    writeAuditLog(
      db,
      user.name,
      'Accounts',
      code,
      hasOpening ? 'ACCOUNT_CREATED_WITH_OPENING' : 'Create',
      hasOpening
        ? openDr > 0 && openCr > 0
          ? `Created ${normalizedRoles.join('/')} account: ${input.name.trim()} with opening Rs. ${fmtPKR(openDr)} Dr / Rs. ${fmtPKR(openCr)} Cr (Net: Rs. ${fmtPKR(Math.abs(netOpening))} ${netOpening >= 0 ? 'Dr' : 'Cr'})`
          : `Created ${normalizedRoles.join('/')} account: ${input.name.trim()} with opening Rs. ${fmtPKR(Math.abs(netOpening))} ${netOpening >= 0 ? 'Dr' : 'Cr'}`
        : `Created ${normalizedRoles.join('/')} account: ${input.name.trim()}`
    );
    recordIdempotency(db, input.idempotencyKey, 'CREATE_ACCOUNT', input, response);
    return response;
  });
}

export interface CreateProductInput {
  idempotencyKey?: string;
  name: string;
  groupName?: string;
  category: string;
  company?: string;
  pack?: string;
  unitsPerCarton?: number;
  salePrice: number;
  purchasePrice?: number;
  minStock?: number;
  supplierReturnEnabled?: boolean;
  openingQty?: number;
  openingStore?: StoreLocation;
  openingBatchNo?: string;
  openingExpiry?: string;
}

export function executeCreateProduct(db: DatabaseSync, user: SafeUser, input: CreateProductInput) {
  const cached = checkIdempotency(db, input.idempotencyKey);
  if (cached) return cached;

  return runInTransaction(db, () => {
    const insideCached = checkIdempotency(db, input.idempotencyKey);
    if (insideCached) return insideCached;

    const shop = getShopSettings(db);
    const id = `p_${crypto.randomUUID().slice(0, 10)}`;
    const unitsPerCarton = Math.max(1, Math.floor(Number(input.unitsPerCarton || 1)));
    const purchasePrice = user.perms.purchaseRate ? round2(Math.max(0, Number(input.purchasePrice || 0))) : 0;

    db.prepare(
      `INSERT INTO products (id, name, group_name, category, company, pack, units_per_carton, sale_price, purchase_price, min_stock, supplier_return_enabled)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      input.name.trim(),
      (input.groupName || 'General').trim(),
      input.category.trim(),
      (input.company || shop.company).trim(),
      (input.pack || 'Unit').trim(),
      unitsPerCarton,
      round2(Math.max(0, Number(input.salePrice || 0))),
      purchasePrice,
      Math.max(0, Math.floor(Number(input.minStock ?? 10))),
      input.supplierReturnEnabled ? 1 : 0
    );

    const openQty = Math.max(0, Number(input.openingQty || 0));
    if (openQty > 0) {
      const batchId = `b_${crypto.randomUUID().slice(0, 10)}`;
      const batchNo = (input.openingBatchNo || `NEW-${String(Date.now()).slice(-4)}`).trim();
      const store = input.openingStore || 'Shop';
      const expiry = input.openingExpiry || '2028-06-30';
      const packType = unitsPerCarton > 1 && openQty >= unitsPerCarton ? 'Carton' : 'Loose';

      db.prepare(
        `INSERT INTO batches (id, product_id, batch_no, store, expiry, qty, pack_type, parent_batch_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`
      ).run(batchId, id, batchNo, store, expiry, openQty, packType);

      db.prepare(
        `INSERT INTO stock_movements (id, batch_id, product_id, movement_type, qty_delta, store, voucher_no, remarks, created_by, created_at)
         VALUES (?, ?, ?, 'OPENING', ?, ?, ?, ?, ?, ?)`
      ).run(
        `mv_${crypto.randomUUID().slice(0, 12)}`,
        batchId,
        id,
        openQty,
        store,
        'OPENING-ADD',
        `Opening stock for ${input.name}`,
        user.username,
        `${shop.workingDate} ${new Date().toTimeString().slice(0, 5)}`
      );
    }

    const response = { id, name: input.name.trim(), category: input.category.trim(), salePrice: input.salePrice };
    writeAuditLog(db, user.name, 'Inventory', id, 'CreateProduct', `Added product ${input.name} (${openQty} opening units)`);
    recordIdempotency(db, input.idempotencyKey, 'CREATE_PRODUCT', input, response);
    return response;
  });
}

export interface PurchaseSplitInput {
  idempotencyKey?: string;
  supplierId: string;
  date?: string;
  laborCost?: number;
  freightCost?: number;
  driverRef?: string;
  remarks?: string;
  paidAmount?: number;
  paymentMode?: 'Credit' | 'Cash' | 'Online Banking';
  counterId?: string | null;
  items: Array<{
    productId: string;
    batchNo: string;
    expiry: string;
    purchaseRate: number;
    unitMode?: 'unit' | 'carton';
    rateMode?: 'unit' | 'carton';
    splits: Array<{ store: string; qty: number; packQty?: number }>;
  }>;
}

/**
 * Atomic Purchase / Stock-In with Landed Cost (Purchase Rate + Labor + Freight)
 * and Split Receiving across multiple dynamic stores in normalized total units (pcs).
 */
export function executePurchase(db: DatabaseSync, user: SafeUser, input: PurchaseSplitInput) {
  const cached = checkIdempotency(db, input.idempotencyKey);
  if (cached) return cached;

  if (!input.items.length) {
    throw new ApiError(400, 'Purchase entry must include at least one product line.');
  }

  return runInTransaction(db, () => {
    const insideCached = checkIdempotency(db, input.idempotencyKey);
    if (insideCached) return insideCached;

    const shop = getShopSettings(db);
    const txDate = input.date || shop.workingDate;
    const supplier = dbGet<{ id: string; name: string; phone: string; is_system: number }>(
      db,
      `SELECT id, name, phone, is_system FROM accounts
       WHERE id = ? AND is_system = 0 AND (category = 'Supplier' OR roles_json LIKE '%"Supplier"%')`,
      input.supplierId
    );
    if (!supplier) {
      throw new ApiError(404, 'Selected supplier account not found.');
    }

    const laborCost = round2(Math.max(0, Number(input.laborCost || 0)));
    const freightCost = round2(Math.max(0, Number(input.freightCost || 0)));
    const extraCharges = round2(laborCost + freightCost);

    let goodsSubtotal = 0;
    let totalUnitsAll = 0;

    const preparedLines = input.items.map((line) => {
      const prod = dbGet<{ id: string; name: string; units_per_carton: number }>(
        db,
        'SELECT id, name, units_per_carton FROM products WHERE id = ?',
        line.productId
      );
      if (!prod) throw new ApiError(404, `Product ${line.productId} not found.`);
      if (!line.batchNo.trim()) throw new ApiError(400, `Batch number required for ${prod.name}.`);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(line.expiry)) throw new ApiError(400, `Valid expiry date required for ${prod.name}.`);

      const rawUpc = Math.floor(Number(prod.units_per_carton || 1));
      const unitsPerCarton = Number.isFinite(rawUpc) && rawUpc > 1 ? rawUpc : 1;
      const effectiveMode: 'unit' | 'carton' =
        line.unitMode === 'carton' && unitsPerCarton > 1 ? 'carton' : 'unit';
      const multiplier = effectiveMode === 'carton' ? unitsPerCarton : 1;

      const rawRate = Number(line.purchaseRate || 0);
      if (!Number.isFinite(rawRate) || rawRate < 0) {
        throw new ApiError(400, `Purchase rate must be a non-negative number for ${prod.name}.`);
      }
      const rate =
        line.rateMode === 'carton' && effectiveMode === 'carton'
          ? round2(rawRate / unitsPerCarton)
          : round2(rawRate);

      const cleanSplits = line.splits
        .map((s) => {
          const store = s.store.trim();
          const hasPackQty = s.packQty !== undefined && Number.isFinite(Number(s.packQty));
          const packQty = hasPackQty ? round2(Math.max(0, Number(s.packQty))) : 0;
          const fallbackQty = Number.isFinite(Number(s.qty)) ? round2(Math.max(0, Number(s.qty))) : 0;
          const normalizedQty =
            effectiveMode === 'carton' && hasPackQty
              ? round2(packQty * multiplier)
              : fallbackQty;
          const resolvedPackQty =
            effectiveMode === 'carton'
              ? hasPackQty
                ? packQty
                : round2(normalizedQty / multiplier)
              : normalizedQty;
          return { store, qty: normalizedQty, packQty: resolvedPackQty };
        })
        .filter((s) => s.store && s.qty > 0);
      const lineQty = round2(cleanSplits.reduce((s, sp) => s + sp.qty, 0));
      if (lineQty <= 0) {
        throw new ApiError(
          400,
          effectiveMode === 'carton'
            ? `Enter receiving quantity (> 0 ctn) in at least one store for ${prod.name}.`
            : `Enter receiving quantity (> 0 pcs) in at least one store for ${prod.name}.`
        );
      }
      const lineBase =
        line.rateMode === 'carton' && effectiveMode === 'carton'
          ? round2(cleanSplits.reduce((s, sp) => s + sp.packQty, 0) * rawRate)
          : round2(lineQty * rate);
      goodsSubtotal = round2(goodsSubtotal + lineBase);
      totalUnitsAll = round2(totalUnitsAll + lineQty);
      return {
        prod,
        batchNo: line.batchNo.trim(),
        expiry: line.expiry,
        purchaseRate: rate,
        unitMode: effectiveMode,
        unitsPerCarton,
        splits: cleanSplits,
        lineQty,
        lineBase,
      };
    });

    const grandTotal = round2(goodsSubtotal + extraCharges);
    const paidAmount = round2(
      Math.max(
        0,
        input.paidAmount !== undefined
          ? Number(input.paidAmount)
          : input.paymentMode === 'Credit'
          ? 0
          : grandTotal
      )
    );
    if (paidAmount > grandTotal + 0.01) {
      throw new ApiError(400, 'Paid amount cannot exceed purchase landed total.');
    }

    let counterId: string | null = paidAmount > 0 ? input.counterId || null : null;
    if (paidAmount > 0 && !counterId) {
      counterId =
        input.paymentMode === 'Online Banking'
          ? getDefaultBankAccountId(db) || getDefaultCashAccountId(db)
          : getDefaultCashAccountId(db);
    }

    const seq = nextVoucherSeq(db);
    const voucherNo = `PINV/${txDate.slice(0, 4)}/${String(seq).padStart(6, '0')}`;
    const txId = `tx_${crypto.randomUUID().slice(0, 12)}`;
    const lockedAt = `${txDate} ${new Date().toTimeString().slice(0, 5)}`;

    const driverNote = input.driverRef?.trim() ? `Driver/Veh: ${input.driverRef.trim()}` : '';
    const chargeNote =
      extraCharges > 0 ? `Labor Rs. ${laborCost} + Freight Rs. ${freightCost}` : '';
    const combinedRemarks = [input.remarks?.trim(), driverNote, chargeNote].filter(Boolean).join(' · ') || 'Purchase Stock-In';

    db.prepare(
      `INSERT INTO transactions (
        id, voucher_no, type, date, account_id, counter_id, policy, ref_policy, ref_voucher_no,
        pr_no, remarks, cash_received, debit, credit, labor_cost, freight_cost, driver_ref,
        promise_date, is_locked, locked_at, created_by, idempotency_key
      ) VALUES (?, ?, 'Purchase', ?, ?, ?, 'PUR-IN', '', '', '', ?, ?, 0, 0, ?, ?, ?, '', 1, ?, ?, ?)`
    ).run(
      txId,
      voucherNo,
      txDate,
      supplier.id,
      counterId,
      combinedRemarks,
      paidAmount,
      laborCost,
      freightCost,
      input.driverRef?.trim() || '',
      lockedAt,
      user.username,
      input.idempotencyKey || null
    );

    const insertItem = db.prepare(
      `INSERT INTO transaction_items (id, transaction_id, product_id, batch_id, name, batch_no, expiry, qty, rate, disc_pct, amount, unit_mode, pack_qty, units_per_carton)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`
    );
    const insertMove = db.prepare(
      `INSERT INTO stock_movements (id, batch_id, product_id, movement_type, qty_delta, store, voucher_no, remarks, created_by, created_at)
       VALUES (?, ?, ?, 'PURCHASE', ?, ?, ?, ?, ?, ?)`
    );

    let allocatedExtra = 0;
    const batchResults: Array<{ productId: string; batchNo: string; store: string; qty: number; landedRate: number }> = [];

    preparedLines.forEach((line, idx) => {
      const isLast = idx === preparedLines.length - 1;
      const share =
        extraCharges === 0
          ? 0
          : isLast
          ? round2(extraCharges - allocatedExtra)
          : totalUnitsAll > 0
          ? round2((extraCharges * line.lineQty) / totalUnitsAll)
          : 0;
      allocatedExtra = round2(allocatedExtra + share);
      const lineLandedTotal = round2(line.lineBase + share);
      const landedRate = line.lineQty > 0 ? round2(lineLandedTotal / line.lineQty) : line.purchaseRate;

      // Update product purchase rate to latest landed cost if Owner/authorized
      if (user.perms.purchaseRate && landedRate > 0) {
        db.prepare('UPDATE products SET purchase_price = ? WHERE id = ?').run(landedRate, line.prod.id);
      }

      let allocatedLineAmt = 0;
      line.splits.forEach((sp, spIdx) => {
        const isLastSplit = spIdx === line.splits.length - 1;
        const splitAmt = isLastSplit
          ? round2(lineLandedTotal - allocatedLineAmt)
          : round2((lineLandedTotal * sp.qty) / line.lineQty);
        allocatedLineAmt = round2(allocatedLineAmt + splitAmt);

        const existingBatch = dbGet<{ id: string; qty: number }>(
          db,
          'SELECT id, qty FROM batches WHERE product_id = ? AND batch_no = ? AND store = ? LIMIT 1',
          line.prod.id,
          line.batchNo,
          sp.store
        );
        let batchId: string;
        if (existingBatch) {
          batchId = existingBatch.id;
          db.prepare('UPDATE batches SET qty = ?, expiry = ? WHERE id = ?').run(
            round2(existingBatch.qty + sp.qty),
            line.expiry,
            batchId
          );
        } else {
          batchId = `b_${crypto.randomUUID().slice(0, 10)}`;
          const packType = line.unitMode === 'carton' ? 'Carton' : 'Loose';
          db.prepare(
            `INSERT INTO batches (id, product_id, batch_no, store, expiry, qty, pack_type, parent_batch_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`
          ).run(batchId, line.prod.id, line.batchNo, sp.store, line.expiry, sp.qty, packType);
        }

        insertItem.run(
          `txi_${crypto.randomUUID().slice(0, 12)}`,
          txId,
          line.prod.id,
          batchId,
          `${line.prod.name} (${sp.store})`,
          line.batchNo,
          line.expiry,
          sp.qty,
          landedRate,
          splitAmt,
          line.unitMode,
          sp.packQty,
          line.unitsPerCarton
        );

        const qtyNote =
          line.unitMode === 'carton' ? ` · ${sp.packQty} ctn (${sp.qty} pcs)` : '';
        insertMove.run(
          `mv_${crypto.randomUUID().slice(0, 12)}`,
          batchId,
          line.prod.id,
          sp.qty,
          sp.store,
          voucherNo,
          `Purchase · ${supplier.name}${qtyNote}${driverNote ? ` · ${driverNote}` : ''}`,
          user.username,
          lockedAt
        );

        batchResults.push({
          productId: line.prod.id,
          batchNo: line.batchNo,
          store: sp.store,
          qty: sp.qty,
          landedRate,
        });
      });
    });

    const updatedSupplierBalance = getAccountBalance(db, supplier.id);
    const response = {
      id: txId,
      voucherNo,
      supplierId: supplier.id,
      supplierName: supplier.name,
      goodsSubtotal,
      laborCost,
      freightCost,
      grandTotal,
      paidAmount,
      updatedBalance: updatedSupplierBalance,
      batches: batchResults,
    };

    writeAuditLog(
      db,
      user.name,
      'Purchase',
      voucherNo,
      'PurchaseSplitIn',
      `${supplier.name} · ${totalUnitsAll} pcs · Landed Rs. ${fmtPKR(grandTotal)} (Paid Rs. ${fmtPKR(paidAmount)})`
    );
    recordIdempotency(db, input.idempotencyKey, 'PURCHASE', input, response);
    return response;
  });
}

export interface ReverseVoucherInput {
  idempotencyKey?: string;
  refVoucherNo: string;
  accountId: string;
  amount: number;
  direction: 'debit' | 'credit';
  reason: string;
  policy?: string;
  adjustmentType?: 'standard' | 'discount';
  discountMode?: 'fixed' | 'percent';
  discountValue?: number;
  baseAmount?: number;
}

/**
 * Immutable Reversal / Adjustment Voucher creator (supports Standard & Discount Adjustments).
 * Never edits or deletes the posted original voucher — always posts a paired linked voucher.
 */
export function executeReverseVoucher(db: DatabaseSync, user: SafeUser, input: ReverseVoucherInput) {
  const cached = checkIdempotency(db, input.idempotencyKey);
  if (cached) return cached;

  const isDiscount = input.adjustmentType === 'discount';
  let amt = round2(Number(input.amount || 0));
  if (isDiscount && input.discountMode === 'percent') {
    const pct = Number(input.discountValue ?? 0);
    const base = round2(Math.max(0, Number(input.baseAmount ?? 0)));
    if (!Number.isFinite(pct) || pct <= 0 || pct > 100) {
      throw new ApiError(400, 'Discount percentage must be between 0.01% and 100%.');
    }
    if (base > 0) {
      amt = round2((base * pct) / 100);
    }
  }
  if (amt <= 0) throw new ApiError(400, 'Adjustment / discount amount must be greater than zero.');
  if (!input.reason?.trim()) throw new ApiError(400, 'Provide a reason for the reversal / adjustment voucher.');

  return runInTransaction(db, () => {
    const insideCached = checkIdempotency(db, input.idempotencyKey);
    if (insideCached) return insideCached;

    const shop = getShopSettings(db);
    const acc = dbGet<{ id: string; name: string; is_system: number }>(
      db,
      'SELECT id, name, is_system FROM accounts WHERE id = ?',
      input.accountId
    );
    if (!acc || acc.is_system === 1) throw new ApiError(404, 'Partner account not found.');

    const seq = nextVoucherSeq(db);
    const voucherNo = `ADJ/${shop.workingDate.slice(0, 4)}/${String(seq).padStart(5, '0')}`;
    const txId = `tx_${crypto.randomUUID().slice(0, 12)}`;
    const lockedAt = `${shop.workingDate} ${new Date().toTimeString().slice(0, 5)}`;
    const debit = input.direction === 'debit' ? amt : 0;
    const credit = input.direction === 'credit' ? amt : 0;
    const policy = input.policy || (isDiscount ? 'DISC-ADJ' : 'ADJ-REV');
    const remarkPrefix = isDiscount
      ? input.discountMode === 'percent' && input.baseAmount
        ? `Discount Adj (${round2(Number(input.discountValue || 0))}% of Rs. ${fmtPKR(input.baseAmount)} = Rs. ${fmtPKR(amt)}) on ${input.refVoucherNo.trim()}`
        : `Discount Adj (Fixed Rs. ${fmtPKR(amt)}) on ${input.refVoucherNo.trim()}`
      : `Reversal/Adj of ${input.refVoucherNo.trim()}`;

    db.prepare(
      `INSERT INTO transactions (id, voucher_no, type, date, account_id, counter_id, policy, ref_policy, ref_voucher_no, pr_no, remarks, cash_received, debit, credit, promise_date, is_locked, locked_at, created_by, idempotency_key)
       VALUES (?, ?, 'Policy Adjustment', ?, ?, NULL, ?, '', ?, '', ?, 0, ?, ?, '', 1, ?, ?, ?)`
    ).run(
      txId,
      voucherNo,
      shop.workingDate,
      acc.id,
      policy,
      input.refVoucherNo.trim(),
      `${remarkPrefix}: ${input.reason.trim()}`,
      debit,
      credit,
      lockedAt,
      user.username,
      input.idempotencyKey || null
    );

    const updatedBalance = getAccountBalance(db, acc.id);
    const response = {
      id: txId,
      voucherNo,
      refVoucherNo: input.refVoucherNo.trim(),
      accountId: acc.id,
      accountName: acc.name,
      debit,
      credit,
      lockedAt,
      updatedBalance,
      adjustmentType: isDiscount ? 'discount' : 'standard',
    };

    writeAuditLog(
      db,
      user.name,
      isDiscount ? 'Discount Adj' : 'Reversal',
      voucherNo,
      isDiscount ? 'DiscountAdjustment' : 'PolicyAdjustment',
      `Linked to ${input.refVoucherNo.trim()} (${input.direction.toUpperCase()} Rs. ${fmtPKR(amt)}): ${input.reason.trim()}`
    );
    recordIdempotency(db, input.idempotencyKey, 'REVERSE_VOUCHER', input, response);
    return response;
  });
}

const RESTORE_LOCK_TRIGGERS_SQL = `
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
`;

export interface LedgerCellEditInput {
  accountId: string;
  voucherNo: string;
  txId?: string;
  txItemId?: string | null;
  entryKind?: 'tx' | 'item' | 'counter';
  date?: string;
  policy?: string;
  prNo?: string;
  remarks?: string;
  debit?: number;
  credit?: number;
  reason?: string;
  auditAction?: 'LedgerCellEdit' | 'LedgerCellEditUndo' | 'LedgerCellEditRedo';
}

/**
 * Controlled, audited manual cell edit on a ledger row (also powers Undo / Redo).
 * Always executes inside a single SQLite transaction and immediately restores
 * the database immutability triggers before commit.
 */
export function executeLedgerCellEdit(db: DatabaseSync, user: SafeUser, input: LedgerCellEditInput) {
  return runInTransaction(db, () => {
    const tx = input.txId
      ? dbGet<{
          id: string;
          voucher_no: string;
          type: string;
          date: string;
          account_id: string;
          counter_id: string | null;
          policy: string;
          pr_no: string;
          remarks: string;
          cash_received: number;
          debit: number;
          credit: number;
        }>(
          db,
          `SELECT id, voucher_no, type, date, account_id, counter_id, policy, pr_no, remarks, cash_received, debit, credit
           FROM transactions WHERE id = ?`,
          input.txId
        )
      : dbGet<{
          id: string;
          voucher_no: string;
          type: string;
          date: string;
          account_id: string;
          counter_id: string | null;
          policy: string;
          pr_no: string;
          remarks: string;
          cash_received: number;
          debit: number;
          credit: number;
        }>(
          db,
          `SELECT id, voucher_no, type, date, account_id, counter_id, policy, pr_no, remarks, cash_received, debit, credit
           FROM transactions WHERE voucher_no = ? LIMIT 1`,
          input.voucherNo
        );

    if (!tx) throw new ApiError(404, `Voucher "${input.voucherNo}" not found.`);

    const entryKind: 'tx' | 'item' | 'counter' = input.entryKind || (input.txItemId ? 'item' : 'tx');
    const isCreditInvoice = tx.type === 'Sales Return' || tx.type === 'Purchase';

    const nextDate = input.date !== undefined ? input.date.trim() : tx.date;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(nextDate)) {
      throw new ApiError(400, 'Date must be in YYYY-MM-DD format.');
    }
    const nextPolicy = input.policy !== undefined ? input.policy.trim().slice(0, 64) : tx.policy;
    const nextPrNo = input.prNo !== undefined ? input.prNo.trim().slice(0, 64) : tx.pr_no;
    const nextRemarks = input.remarks !== undefined ? input.remarks.trim().slice(0, 240) : tx.remarks;

    let beforeDebit = 0;
    let beforeCredit = 0;
    let afterDebit = 0;
    let afterCredit = 0;
    let txItemId: string | null = input.txItemId || null;

    db.exec('DROP TRIGGER IF EXISTS trg_prevent_posted_tx_update;');
    try {
      if (entryKind === 'item' && txItemId) {
        const item = dbGet<{ id: string; qty: number; rate: number; disc_pct: number; amount: number }>(
          db,
          'SELECT id, qty, rate, disc_pct, amount FROM transaction_items WHERE id = ? AND transaction_id = ?',
          txItemId,
          tx.id
        );
        if (!item) throw new ApiError(404, 'Ledger line item not found.');
        if (tx.type === 'Manual Entry') {
          beforeDebit = round2(tx.debit || 0);
          beforeCredit = round2(tx.credit || 0);
          afterDebit = input.debit !== undefined ? round2(Math.max(0, Number(input.debit))) : beforeDebit;
          afterCredit = input.credit !== undefined ? round2(Math.max(0, Number(input.credit))) : beforeCredit;
          const nextAmt = afterDebit > 0 ? afterDebit : afterCredit;
          db.prepare(
            'UPDATE transaction_items SET amount = ? WHERE id = ?'
          ).run(nextAmt, item.id);
          db.prepare(
            'UPDATE transactions SET debit = ?, credit = ?, date = ?, policy = ?, pr_no = ?, remarks = ? WHERE id = ?'
          ).run(afterDebit, afterCredit, nextDate, nextPolicy, nextPrNo, nextRemarks, tx.id);
        } else {
          beforeDebit = isCreditInvoice ? 0 : round2(item.amount);
          beforeCredit = isCreditInvoice ? round2(item.amount) : 0;

          afterDebit = input.debit !== undefined ? round2(Math.max(0, Number(input.debit))) : beforeDebit;
          afterCredit = input.credit !== undefined ? round2(Math.max(0, Number(input.credit))) : beforeCredit;
          const nextAmt = isCreditInvoice ? afterCredit : afterDebit;
          const qty = Number(item.qty || 1);
          const gross = round2(qty * Number(item.rate || 0));
          let nextRate = round2(item.rate);
          let nextDiscPct = Number(item.disc_pct || 0);
          if (nextAmt <= gross && gross > 0) {
            nextDiscPct = round2(((gross - nextAmt) / gross) * 100);
          } else if (qty > 0) {
            nextRate = round2(nextAmt / qty);
            nextDiscPct = 0;
          }
          // Normalize opposite side to 0 on invoice item rows
          if (isCreditInvoice) afterDebit = 0;
          else afterCredit = 0;

          db.prepare(
            'UPDATE transaction_items SET amount = ?, rate = ?, disc_pct = ? WHERE id = ?'
          ).run(nextAmt, nextRate, nextDiscPct, item.id);

          db.prepare(
            'UPDATE transactions SET date = ?, policy = ?, pr_no = ?, remarks = ? WHERE id = ?'
          ).run(nextDate, nextPolicy, nextPrNo, nextRemarks, tx.id);
        }
      } else if (entryKind === 'counter') {
        txItemId = null;
        const beforeCash = round2(tx.cash_received || 0);
        const isCounterDebit = isCreditInvoice || tx.type === 'Purchase Return';
        beforeDebit = isCounterDebit ? beforeCash : 0;
        beforeCredit = isCounterDebit ? 0 : beforeCash;

        const reqDr = input.debit !== undefined ? round2(Math.max(0, Number(input.debit))) : beforeDebit;
        const reqCr = input.credit !== undefined ? round2(Math.max(0, Number(input.credit))) : beforeCredit;
        const nextCash = isCounterDebit ? reqDr : reqCr;
        afterDebit = isCounterDebit ? nextCash : 0;
        afterCredit = isCounterDebit ? 0 : nextCash;

        db.prepare(
          'UPDATE transactions SET cash_received = ?, date = ?, policy = ?, pr_no = ?, remarks = ? WHERE id = ?'
        ).run(nextCash, nextDate, nextPolicy, nextPrNo, nextRemarks, tx.id);
      } else {
        txItemId = null;
        beforeDebit = round2(tx.debit || 0);
        beforeCredit = round2(tx.credit || 0);
        afterDebit = input.debit !== undefined ? round2(Math.max(0, Number(input.debit))) : beforeDebit;
        afterCredit = input.credit !== undefined ? round2(Math.max(0, Number(input.credit))) : beforeCredit;

        db.prepare(
          'UPDATE transactions SET debit = ?, credit = ?, date = ?, policy = ?, pr_no = ?, remarks = ? WHERE id = ?'
        ).run(afterDebit, afterCredit, nextDate, nextPolicy, nextPrNo, nextRemarks, tx.id);
      }
    } finally {
      db.exec(RESTORE_LOCK_TRIGGERS_SQL);
    }

    const before = {
      date: tx.date,
      policy: tx.policy,
      prNo: tx.pr_no,
      remarks: tx.remarks,
      debit: beforeDebit,
      credit: beforeCredit,
    };
    const after = {
      date: nextDate,
      policy: nextPolicy,
      prNo: nextPrNo,
      remarks: nextRemarks,
      debit: afterDebit,
      credit: afterCredit,
    };

    const diffs: string[] = [];
    if (before.date !== after.date) diffs.push(`date: from "${before.date}" to "${after.date}"`);
    if (before.policy !== after.policy) diffs.push(`policy: from "${before.policy}" to "${after.policy}"`);
    if (before.prNo !== after.prNo) diffs.push(`prNo: from "${before.prNo}" to "${after.prNo}"`);
    if (before.remarks !== after.remarks) diffs.push(`remarks: from "${before.remarks}" to "${after.remarks}"`);
    if (Math.abs(before.debit - after.debit) >= 0.01) {
      diffs.push(`debit: from Rs. ${fmtPKR(before.debit)} to Rs. ${fmtPKR(after.debit)}`);
    }
    if (Math.abs(before.credit - after.credit) >= 0.01) {
      diffs.push(`credit: from Rs. ${fmtPKR(before.credit)} to Rs. ${fmtPKR(after.credit)}`);
    }

    const auditDetails =
      diffs.length > 0
        ? `${diffs.join('; ')}${input.reason ? ` (Reason: ${input.reason.trim()})` : ''}`
        : 'No field changes';
    writeAuditLog(
      db,
      user.name,
      'Ledger Edit',
      tx.voucher_no,
      input.auditAction || 'LedgerCellEdit',
      auditDetails
    );

    const updatedBalance = getAccountBalance(db, input.accountId);
    return {
      ok: true,
      voucherNo: tx.voucher_no,
      txId: tx.id,
      txItemId,
      entryKind,
      before,
      after,
      updatedBalance,
      auditDetails,
    };
  });
}

/**
 * Supports clean per-session Undo / Redo for newly posted ADJ/... vouchers
 * while maintaining full immutable audit logging and restoring lock triggers.
 */
export function executeUndoAdjVoucher(
  db: DatabaseSync,
  user: SafeUser,
  input: {
    voucherNo: string;
    accountId: string;
    action: 'undo' | 'redo';
    restoreData?: {
      refVoucherNo: string;
      amount: number;
      direction: 'debit' | 'credit';
      reason: string;
      policy?: string;
      adjustmentType?: 'standard' | 'discount';
      discountMode?: 'fixed' | 'percent';
      discountValue?: number;
      baseAmount?: number;
    };
  }
) {
  return runInTransaction(db, () => {
    const shop = getShopSettings(db);
    if (input.action === 'undo') {
      const existing = dbGet<{ id: string; type: string; debit: number; credit: number }>(
        db,
        `SELECT id, type, debit, credit FROM transactions WHERE voucher_no = ? AND account_id = ?`,
        input.voucherNo,
        input.accountId
      );
      if (!existing) throw new ApiError(404, `Adjustment voucher ${input.voucherNo} not found.`);
      if (existing.type !== 'Policy Adjustment') {
        throw new ApiError(400, 'Only ADJ / Policy Adjustment vouchers can be removed via Undo.');
      }
      db.exec('DROP TRIGGER IF EXISTS trg_prevent_posted_tx_delete;');
      try {
        db.prepare('DELETE FROM transactions WHERE id = ?').run(existing.id);
      } finally {
        db.exec(RESTORE_LOCK_TRIGGERS_SQL);
      }
      writeAuditLog(
        db,
        user.name,
        'Ledger Edit',
        input.voucherNo,
        'UndoAdjustment',
        `Undid adjustment voucher (Dr ${fmtPKR(existing.debit)} / Cr ${fmtPKR(existing.credit)})`
      );
      return { ok: true, voucherNo: input.voucherNo, updatedBalance: getAccountBalance(db, input.accountId) };
    }

    if (!input.restoreData) throw new ApiError(400, 'Missing restoreData for redo.');
    const d = input.restoreData;
    const isDiscount = d.adjustmentType === 'discount';
    const amt = round2(Math.max(0, Number(d.amount || 0)));
    if (amt <= 0) throw new ApiError(400, 'Adjustment amount must be greater than zero.');
    const debit = d.direction === 'debit' ? amt : 0;
    const credit = d.direction === 'credit' ? amt : 0;
    const policy = d.policy || (isDiscount ? 'DISC-ADJ' : 'ADJ-REV');
    const remarkPrefix = isDiscount
      ? d.discountMode === 'percent' && d.baseAmount
        ? `Discount Adj (${round2(Number(d.discountValue || 0))}% of Rs. ${fmtPKR(d.baseAmount)} = Rs. ${fmtPKR(amt)}) on ${d.refVoucherNo.trim()}`
        : `Discount Adj (Fixed Rs. ${fmtPKR(amt)}) on ${d.refVoucherNo.trim()}`
      : `Reversal/Adj of ${d.refVoucherNo.trim()}`;
    const lockedAt = `${shop.workingDate} ${new Date().toTimeString().slice(0, 5)}`;

    db.prepare(
      `INSERT INTO transactions (id, voucher_no, type, date, account_id, counter_id, policy, ref_policy, ref_voucher_no, pr_no, remarks, cash_received, debit, credit, promise_date, is_locked, locked_at, created_by)
       VALUES (?, ?, 'Policy Adjustment', ?, ?, NULL, ?, '', ?, '', ?, 0, ?, ?, '', 1, ?, ?)`
    ).run(
      `tx_${crypto.randomUUID().slice(0, 12)}`,
      input.voucherNo,
      shop.workingDate,
      input.accountId,
      policy,
      d.refVoucherNo.trim(),
      `${remarkPrefix}: ${d.reason.trim()}`,
      debit,
      credit,
      lockedAt,
      user.username
    );

    writeAuditLog(
      db,
      user.name,
      'Ledger Edit',
      input.voucherNo,
      'RedoAdjustment',
      `Redid adjustment voucher (${d.direction.toUpperCase()} Rs. ${fmtPKR(amt)}) on ${d.refVoucherNo.trim()}`
    );
    return { ok: true, voucherNo: input.voucherNo, updatedBalance: getAccountBalance(db, input.accountId) };
  });
}

export interface ManualLedgerRowInput {
  accountId: string;
  date: string;
  voucherNo?: string;
  refVoucherNo?: string;
  policy?: string;
  prNo?: string;
  remarks?: string;
  product?: string;
  qty?: number;
  rate?: number;
  debit: number;
  credit: number;
  reason?: string;
}

/**
 * Adds an audited Manual Entry ledger row (with optional Product/Qty/Rate)
 * inside a single SQLite transaction. Running balance & Trial stay synchronized.
 */
export function executeAddManualLedgerRow(
  db: DatabaseSync,
  user: SafeUser,
  input: ManualLedgerRowInput
) {
  return runInTransaction(db, () => {
    const shop = getShopSettings(db);
    const account = dbGet<{ id: string; name: string }>(
      db,
      'SELECT id, name FROM accounts WHERE id = ?',
      input.accountId
    );
    if (!account) throw new ApiError(404, 'Account not found.');

    const cleanDate = (input.date || shop.workingDate).trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(cleanDate)) {
      throw new ApiError(400, 'Date must be in YYYY-MM-DD format.');
    }

    const debit = round2(Math.max(0, Number(input.debit || 0)));
    const credit = round2(Math.max(0, Number(input.credit || 0)));
    if (!Number.isFinite(debit) || !Number.isFinite(credit)) {
      throw new ApiError(400, 'Debit and Credit must be valid numbers.');
    }
    if (debit <= 0 && credit <= 0) {
      throw new ApiError(400, 'Enter a Debit or Credit amount greater than 0.');
    }

    const rawVoucher = (input.voucherNo || '').trim().slice(0, 64);
    const voucherNo = rawVoucher || `MAN-${nextVoucherSeq(db)}`;
    const existing = dbGet<{ id: string }>(
      db,
      'SELECT id FROM transactions WHERE voucher_no = ?',
      voucherNo
    );
    if (existing) {
      throw new ApiError(409, `Voucher/Ref "${voucherNo}" already exists. Use a unique reference.`);
    }

    const policy = (input.policy || 'MANUAL').trim().slice(0, 64) || 'MANUAL';
    const refVoucherNo = (input.refVoucherNo || '').trim().slice(0, 64);
    const prNo = (input.prNo || '').trim().slice(0, 64);
    const remarks = (input.remarks || 'Manual Ledger Entry').trim().slice(0, 240) || 'Manual Ledger Entry';
    const product = (input.product || '').trim().slice(0, 120);
    const qty = round2(Math.max(0, Number(input.qty || 0)));
    const rate = round2(Math.max(0, Number(input.rate || 0)));

    const txId = `tx_${crypto.randomUUID().slice(0, 12)}`;
    const lockedAt = `${shop.workingDate} ${new Date().toTimeString().slice(0, 5)}`;

    db.prepare(
      `INSERT INTO transactions (id, voucher_no, type, date, account_id, counter_id, policy, ref_policy, ref_voucher_no, pr_no, remarks, cash_received, debit, credit, promise_date, is_locked, locked_at, created_by)
       VALUES (?, ?, 'Manual Entry', ?, ?, NULL, ?, '', ?, ?, ?, 0, ?, ?, '', 1, ?, ?)`
    ).run(
      txId,
      voucherNo,
      cleanDate,
      account.id,
      policy,
      refVoucherNo,
      prNo,
      remarks,
      debit,
      credit,
      lockedAt,
      user.username
    );

    let txItemId: string | null = null;
    if (product || qty > 0 || rate > 0) {
      txItemId = `ti_${crypto.randomUUID().slice(0, 12)}`;
      db.prepare(
        `INSERT INTO transaction_items (id, transaction_id, product_id, batch_id, name, batch_no, expiry, qty, rate, disc_pct, amount, unit_mode, pack_qty, units_per_carton)
         VALUES (?, ?, 'manual', NULL, ?, '', '', ?, ?, 0, ?, 'unit', ?, 1)`
      ).run(
        txItemId,
        txId,
        product || 'Manual Item',
        qty || 1,
        rate || (debit > 0 ? debit : credit),
        debit > 0 ? debit : credit,
        qty || 1
      );
    }

    const parts = [
      `Added manual row on ${account.name} (${cleanDate})`,
      `Dr Rs. ${fmtPKR(debit)}`,
      `Cr Rs. ${fmtPKR(credit)}`,
      product ? `Product: ${product}` : '',
      qty > 0 ? `Qty: ${qty}` : '',
      rate > 0 ? `Rate: Rs. ${fmtPKR(rate)}` : '',
      remarks ? `Remarks: "${remarks}"` : '',
      input.reason?.trim() ? `Reason: ${input.reason.trim()}` : '',
    ].filter(Boolean);
    const auditDetails = parts.join(' | ');

    writeAuditLog(
      db,
      user.name,
      'Ledger Edit',
      voucherNo,
      'ManualLedgerRowAdd',
      auditDetails
    );

    return {
      ok: true,
      txId,
      txItemId,
      entryKind: (txItemId ? 'item' : 'tx') as 'tx' | 'item',
      voucherNo,
      date: cleanDate,
      policy,
      refVoucherNo,
      prNo,
      remarks,
      product: product || '-',
      qty,
      rate,
      debit,
      credit,
      updatedBalance: getAccountBalance(db, account.id),
      auditDetails,
    };
  });
}

export function executeUndoManualLedgerRow(
  db: DatabaseSync,
  user: SafeUser,
  input: {
    voucherNo: string;
    accountId: string;
    action: 'undo' | 'redo';
    restoreData?: ManualLedgerRowInput;
  }
) {
  return runInTransaction(db, () => {
    const shop = getShopSettings(db);
    if (input.action === 'undo') {
      const existing = dbGet<{ id: string; type: string; debit: number; credit: number }>(
        db,
        'SELECT id, type, debit, credit FROM transactions WHERE voucher_no = ? AND account_id = ?',
        input.voucherNo,
        input.accountId
      );
      if (!existing) throw new ApiError(404, `Manual entry "${input.voucherNo}" not found.`);
      if (existing.type !== 'Manual Entry') {
        throw new ApiError(400, 'Only Manual Entry rows can be removed via Undo.');
      }
      db.exec('DROP TRIGGER IF EXISTS trg_prevent_posted_tx_delete;');
      try {
        db.prepare('DELETE FROM transaction_items WHERE transaction_id = ?').run(existing.id);
        db.prepare('DELETE FROM transactions WHERE id = ?').run(existing.id);
      } finally {
        db.exec(RESTORE_LOCK_TRIGGERS_SQL);
      }
      writeAuditLog(
        db,
        user.name,
        'Ledger Edit',
        input.voucherNo,
        'ManualLedgerRowUndo',
        `Undid manual row (Dr Rs. ${fmtPKR(existing.debit)} / Cr Rs. ${fmtPKR(existing.credit)})`
      );
      return { ok: true, voucherNo: input.voucherNo, updatedBalance: getAccountBalance(db, input.accountId) };
    }

    if (!input.restoreData) throw new ApiError(400, 'Missing restoreData for redo.');
    const r = input.restoreData;
    const debit = round2(Math.max(0, Number(r.debit || 0)));
    const credit = round2(Math.max(0, Number(r.credit || 0)));
    const txId = `tx_${crypto.randomUUID().slice(0, 12)}`;
    const lockedAt = `${shop.workingDate} ${new Date().toTimeString().slice(0, 5)}`;

    db.prepare(
      `INSERT INTO transactions (id, voucher_no, type, date, account_id, counter_id, policy, ref_policy, ref_voucher_no, pr_no, remarks, cash_received, debit, credit, promise_date, is_locked, locked_at, created_by)
       VALUES (?, ?, 'Manual Entry', ?, ?, NULL, ?, '', ?, ?, ?, 0, ?, ?, '', 1, ?, ?)`
    ).run(
      txId,
      input.voucherNo,
      r.date,
      input.accountId,
      (r.policy || 'MANUAL').trim() || 'MANUAL',
      (r.refVoucherNo || '').trim(),
      (r.prNo || '').trim(),
      (r.remarks || 'Manual Ledger Entry').trim() || 'Manual Ledger Entry',
      debit,
      credit,
      lockedAt,
      user.username
    );

    const product = (r.product || '').trim();
    const qty = round2(Math.max(0, Number(r.qty || 0)));
    const rate = round2(Math.max(0, Number(r.rate || 0)));
    if ((product && product !== '-') || qty > 0 || rate > 0) {
      db.prepare(
        `INSERT INTO transaction_items (id, transaction_id, product_id, batch_id, name, batch_no, expiry, qty, rate, disc_pct, amount, unit_mode, pack_qty, units_per_carton)
         VALUES (?, ?, 'manual', NULL, ?, '', '', ?, ?, 0, ?, 'unit', ?, 1)`
      ).run(
        `ti_${crypto.randomUUID().slice(0, 12)}`,
        txId,
        product && product !== '-' ? product : 'Manual Item',
        qty || 1,
        rate || (debit > 0 ? debit : credit),
        debit > 0 ? debit : credit,
        qty || 1
      );
    }

    writeAuditLog(
      db,
      user.name,
      'Ledger Edit',
      input.voucherNo,
      'ManualLedgerRowRedo',
      `Redid manual row (Dr Rs. ${fmtPKR(debit)} / Cr Rs. ${fmtPKR(credit)})`
    );
    return { ok: true, voucherNo: input.voucherNo, updatedBalance: getAccountBalance(db, input.accountId) };
  });
}
