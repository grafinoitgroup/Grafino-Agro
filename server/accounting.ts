import type { DatabaseSync } from 'node:sqlite';
import { dbAll, dbGet, getKhataSettings, getShopSettings } from './db.ts';
import { balanceSide, classifyAccountNature, fmtPKR } from '../src/lib/format.ts';
import type {
  Account,
  AccountCategory,
  AccountRole,
  AuditLog,
  CreditCheckResponse,
  CustomerLastPricesMap,
  ExpiryAlertRow,
  KhataBillRow,
  KhataSummaryResponse,
  KhataSummaryRow,
  LedgerRow,
  LowStockAlertRow,
  OwnerDashboardResponse,
  PartnerLedgerResponse,
  ReconciliationAccountCheck,
  ReconciliationReport,
  TrialAccountRow,
  TrialResponse,
} from '../src/types/domain.ts';

interface AccountDbRow {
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
}

interface TxDbRow {
  id: string;
  voucher_no: string;
  type: string;
  date: string;
  account_id: string;
  counter_id: string | null;
  policy: string;
  ref_policy: string;
  ref_voucher_no?: string;
  pr_no: string;
  remarks: string;
  cash_received: number;
  debit: number;
  credit: number;
  promise_date: string;
  is_locked: number;
  locked_at?: string | null;
  created_by: string;
}

interface TxItemDbRow {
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
}

export function round2(n: number): number {
  return Math.round((Number(n || 0) + Number.EPSILON) * 100) / 100;
}

export function daysLeft(workingDate: string, expiryIso: string): number {
  const a = new Date(`${workingDate}T00:00:00Z`);
  const b = new Date(`${expiryIso}T00:00:00Z`);
  return Math.floor((b.getTime() - a.getTime()) / 86_400_000);
}

function defaultRolesForCategory(cat: AccountCategory): AccountRole[] {
  if (cat === 'Bank') return ['Banking'];
  if (cat === 'Cash') return ['Cash'];
  if (cat === 'Supplier') return ['Supplier'];
  if (cat === 'Other') return ['Other'];
  return ['Customer'];
}

export function parseAccountRoles(row: { category: AccountCategory; roles_json?: string }): AccountRole[] {
  if (row.roles_json) {
    try {
      const parsed = JSON.parse(row.roles_json);
      if (Array.isArray(parsed) && parsed.length > 0) {
        const valid = parsed.filter((r): r is AccountRole =>
          r === 'Customer' || r === 'Supplier' || r === 'Banking' || r === 'Cash' || r === 'Other'
        );
        if (valid.length > 0) return Array.from(new Set(valid));
      }
    } catch {
      // fallback below
    }
  }
  return defaultRolesForCategory(row.category);
}

export function accountHasRole(acc: { category: AccountCategory; roles?: AccountRole[] }, role: AccountRole): boolean {
  const roles = acc.roles?.length ? acc.roles : defaultRolesForCategory(acc.category);
  return roles.includes(role);
}

export function mapAccount(row: AccountDbRow): Account {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    category: row.category,
    roles: parseAccountRoles(row),
    area: row.area,
    phone: row.phone,
    guarantor: row.guarantor,
    limitAmount: Number(row.limit_amount || 0),
    openDr: Number(row.open_dr || 0),
    openCr: Number(row.open_cr || 0),
    lastTally: row.last_tally,
    isSystem: row.is_system === 1,
  };
}

function loadTxItemsMap(db: DatabaseSync, txIds: string[]): Map<string, TxItemDbRow[]> {
  const map = new Map<string, TxItemDbRow[]>();
  if (!txIds.length) return map;
  const placeholders = txIds.map(() => '?').join(',');
  const rows = dbAll<TxItemDbRow>(
    db,
    `SELECT * FROM transaction_items WHERE transaction_id IN (${placeholders}) ORDER BY id ASC`,
    ...txIds
  );
  for (const r of rows) {
    const list = map.get(r.transaction_id) || [];
    list.push(r);
    map.set(r.transaction_id, list);
  }
  return map;
}

/**
 * Generates normalized debit/credit ledger rows for a single transaction from
 * the perspective of `accountId` (works uniformly for Customers, Suppliers, Cash, and Bank accounts).
 */
function expandTransactionEntries(
  tx: TxDbRow,
  items: TxItemDbRow[],
  account: Account
): Array<Omit<LedgerRow, 'balance'>> {
  const nature = classifyAccountNature(account);
  const isCashOrBank = nature === 'Cash' || nature === 'Bank';
  const entries: Array<Omit<LedgerRow, 'balance'>> = [];

  if (isCashOrBank) {
    // Direct entry posted straight to this cash/bank account
    if (tx.account_id === account.id) {
      entries.push({
        txId: tx.id,
        txItemId: null,
        entryKind: 'tx',
        voucherNo: tx.voucher_no,
        date: tx.date,
        type: tx.type,
        policy: tx.policy,
        refPolicy: tx.ref_policy,
        refVoucherNo: tx.ref_voucher_no || '',
        prNo: tx.pr_no,
        remarks: tx.remarks || tx.type,
        product: '-',
        qty: 0,
        rate: 0,
        discPct: 0,
        discAmount: 0,
        tax: 0,
        debit: round2(tx.debit),
        credit: round2(tx.credit),
        isLocked: tx.is_locked === 1,
        lockedAt: tx.locked_at || null,
        createdBy: tx.created_by,
      });
    }
    // Counter-leg cash/bank movement from invoices & vouchers
    if (tx.counter_id === account.id && tx.account_id !== account.id) {
      const cashAmt = Number(tx.cash_received || 0);
      const meta = {
        txId: tx.id,
        txItemId: null,
        entryKind: 'counter' as const,
        refVoucherNo: tx.ref_voucher_no || '',
        isLocked: tx.is_locked === 1,
        lockedAt: tx.locked_at || null,
        createdBy: tx.created_by,
      };
      if (tx.type === 'Sales' && cashAmt > 0) {
        entries.push({
          voucherNo: tx.voucher_no,
          date: tx.date,
          type: 'Counter Receipt',
          policy: tx.policy,
          refPolicy: tx.ref_policy,
          prNo: tx.pr_no,
          remarks: `Cash/bank received (${tx.remarks || 'Sale'})`,
          product: '-',
          qty: 0,
          rate: 0,
          discPct: 0,
          discAmount: 0,
          tax: 0,
          debit: round2(cashAmt),
          credit: 0,
          ...meta,
        });
      } else if (tx.type === 'Sales Return' && cashAmt > 0) {
        entries.push({
          voucherNo: tx.voucher_no,
          date: tx.date,
          type: 'Counter Refund',
          policy: tx.policy,
          refPolicy: tx.ref_policy,
          prNo: tx.pr_no,
          remarks: `Cash/bank refunded (${tx.remarks || 'Sales Return'})`,
          product: '-',
          qty: 0,
          rate: 0,
          discPct: 0,
          discAmount: 0,
          tax: 0,
          debit: 0,
          credit: round2(cashAmt),
          ...meta,
        });
      } else if (tx.type === 'Purchase' && cashAmt > 0) {
        entries.push({
          voucherNo: tx.voucher_no,
          date: tx.date,
          type: 'Counter Payment',
          policy: tx.policy,
          refPolicy: tx.ref_policy,
          prNo: tx.pr_no,
          remarks: `Paid at purchase (${tx.remarks || 'Purchase'})`,
          product: '-',
          qty: 0,
          rate: 0,
          discPct: 0,
          discAmount: 0,
          tax: 0,
          debit: 0,
          credit: round2(cashAmt),
          ...meta,
        });
      } else if (tx.type === 'Purchase Return' && cashAmt > 0) {
        entries.push({
          voucherNo: tx.voucher_no,
          date: tx.date,
          type: 'Supplier Refund',
          policy: tx.policy,
          refPolicy: tx.ref_policy,
          prNo: tx.pr_no,
          remarks: `Refund from supplier (${tx.remarks || 'Purchase Return'})`,
          product: '-',
          qty: 0,
          rate: 0,
          discPct: 0,
          discAmount: 0,
          tax: 0,
          debit: round2(cashAmt),
          credit: 0,
          ...meta,
        });
      } else if (
        tx.type === 'Cash Receipt' ||
        tx.type === 'Bank Receipt' ||
        tx.type === 'Online Banking' ||
        tx.type === 'Cash Payment' ||
        tx.type === 'Bank Payment' ||
        tx.type === 'Expense'
      ) {
        // Mirror leg: partner credit (receipt) = cash/bank debit (inflow); partner debit (payment/expense) = cash/bank credit (outflow)
        const inflow = round2(tx.credit);
        const outflow = round2(tx.debit);
        if (inflow > 0 || outflow > 0) {
          entries.push({
            voucherNo: tx.voucher_no,
            date: tx.date,
            type: tx.type,
            policy: tx.policy,
            refPolicy: tx.ref_policy,
            prNo: tx.pr_no,
            remarks: tx.remarks || tx.type,
            product: '-',
            qty: 0,
            rate: 0,
            discPct: 0,
            discAmount: 0,
            tax: 0,
            debit: inflow,
            credit: outflow,
            ...meta,
          });
        }
      }
    }
    return entries;
  }

  // Partner account (Customer / Supplier)
  if (tx.account_id !== account.id) return entries;

  if (items.length > 0) {
    const isManualEntry = tx.type === 'Manual Entry';
    const isCreditInvoice = tx.type === 'Sales Return' || tx.type === 'Purchase';
    for (const it of items) {
      const gross = round2(Number(it.qty) * Number(it.rate));
      const amt = round2(it.amount);
      const discAmt = isManualEntry
        ? 0
        : gross >= amt
        ? round2(gross - amt)
        : round2((gross * Number(it.disc_pct || 0)) / 100);
      entries.push({
        txId: tx.id,
        txItemId: it.id,
        entryKind: 'item',
        voucherNo: tx.voucher_no,
        date: tx.date,
        type: tx.type,
        policy: tx.policy,
        refPolicy: tx.ref_policy,
        refVoucherNo: tx.ref_voucher_no || '',
        prNo: tx.pr_no,
        remarks: tx.remarks || tx.type,
        product: it.batch_no ? `${it.name} [${it.batch_no}]` : it.name,
        qty: Number(it.qty),
        rate: round2(it.rate),
        discPct: isManualEntry ? 0 : Number(it.disc_pct || 0),
        discAmount: discAmt,
        tax: 0,
        debit: isManualEntry ? round2(tx.debit) : isCreditInvoice ? 0 : amt,
        credit: isManualEntry ? round2(tx.credit) : isCreditInvoice ? amt : 0,
        isLocked: tx.is_locked === 1,
        lockedAt: tx.locked_at || null,
        createdBy: tx.created_by,
      });
    }
    // Reflect immediate cash_received ONCE as paired settlement row so Ledger === Canonical Balance.
    // Separate CP/CR vouchers have their own transactions row and never alter tx.cash_received.
    const cashReceived = round2(tx.cash_received || 0);
    if (cashReceived > 0) {
      const settlementRemark =
        tx.type === 'Purchase'
          ? 'Counter paid at purchase'
          : tx.type === 'Sales Return'
          ? 'Counter refunded at return'
          : tx.type === 'Purchase Return'
          ? 'Counter refund from supplier'
          : 'Paid at counter';
      entries.push({
        txId: tx.id,
        txItemId: null,
        entryKind: 'counter',
        voucherNo: tx.voucher_no,
        date: tx.date,
        type: isCreditInvoice ? 'Counter Settlement' : 'Cash Received',
        policy: tx.policy,
        refPolicy: tx.ref_policy,
        refVoucherNo: tx.ref_voucher_no || '',
        prNo: tx.pr_no,
        remarks: settlementRemark,
        product: '-',
        qty: 0,
        rate: 0,
        discPct: 0,
        discAmount: 0,
        tax: 0,
        debit: isCreditInvoice ? cashReceived : 0,
        credit: isCreditInvoice ? 0 : cashReceived,
        isLocked: tx.is_locked === 1,
        lockedAt: tx.locked_at || null,
        createdBy: tx.created_by,
      });
    }
    return entries;
  }

  // Itemless transactions (Vouchers, Policy Adjustment, legacy Purchase Return, Reversal)
  let dr = round2(tx.debit);
  let cr = round2(tx.credit);
  if (tx.type === 'Purchase Return' && dr === 0 && cr === 0 && tx.cash_received > 0) {
    dr = round2(tx.cash_received);
  }
  entries.push({
    txId: tx.id,
    txItemId: null,
    entryKind: 'tx',
    voucherNo: tx.voucher_no,
    date: tx.date,
    type: tx.type,
    policy: tx.policy,
    refPolicy: tx.ref_policy,
    refVoucherNo: tx.ref_voucher_no || '',
    prNo: tx.pr_no,
    remarks: tx.remarks || tx.type,
    product: '-',
    qty: 0,
    rate: 0,
    discPct: 0,
    discAmount: 0,
    tax: 0,
    debit: dr,
    credit: cr,
    isLocked: tx.is_locked === 1,
    lockedAt: tx.locked_at || null,
    createdBy: tx.created_by,
  });
  return entries;
}

/**
 * Single canonical balance calculation used by POS credit checks,
 * Trial Balance, Partner Ledger, and Owner Dashboard.
 */
export function getAccountBalance(db: DatabaseSync, accountId: string, asOfDate?: string): number {
  const accRow = dbGet<AccountDbRow>(db, 'SELECT * FROM accounts WHERE id = ?', accountId);
  if (!accRow) return 0;
  const account = mapAccount(accRow);
  const nature = classifyAccountNature(account);
  const isCashOrBank = nature === 'Cash' || nature === 'Bank';

  let sql = isCashOrBank
    ? 'SELECT * FROM transactions WHERE (account_id = ? OR counter_id = ?)'
    : 'SELECT * FROM transactions WHERE account_id = ?';
  const params: Array<string> = isCashOrBank ? [accountId, accountId] : [accountId];
  if (asOfDate) {
    sql += ' AND date <= ?';
    params.push(asOfDate);
  }
  sql += ' ORDER BY date ASC, created_at ASC, id ASC';

  const txs = dbAll<TxDbRow>(db, sql, ...params);
  const itemsMap = loadTxItemsMap(
    db,
    txs.map((t) => t.id)
  );

  let bal = round2(account.openDr - account.openCr);
  for (const tx of txs) {
    const entries = expandTransactionEntries(tx, itemsMap.get(tx.id) || [], account);
    for (const e of entries) {
      bal = round2(bal + e.debit - e.credit);
    }
  }
  return bal;
}

/**
 * Unified 15-column Partner Ledger (also supports Cash/Bank ledger statements).
 */
export function buildPartnerLedger(
  db: DatabaseSync,
  accountId: string,
  from = '0000-01-01',
  to = '9999-12-31'
): PartnerLedgerResponse | null {
  const accRow = dbGet<AccountDbRow>(db, 'SELECT * FROM accounts WHERE id = ?', accountId);
  if (!accRow) return null;
  const account = mapAccount(accRow);
  const nature = classifyAccountNature(account);
  const isCashOrBank = nature === 'Cash' || nature === 'Bank';

  const sql = isCashOrBank
    ? 'SELECT * FROM transactions WHERE (account_id = ? OR counter_id = ?) ORDER BY date ASC, created_at ASC, id ASC'
    : 'SELECT * FROM transactions WHERE account_id = ? ORDER BY date ASC, created_at ASC, id ASC';
  const txs = isCashOrBank
    ? dbAll<TxDbRow>(db, sql, accountId, accountId)
    : dbAll<TxDbRow>(db, sql, accountId);
  const itemsMap = loadTxItemsMap(
    db,
    txs.map((t) => t.id)
  );

  const shop = getShopSettings(db);
  let openingBalance = round2(account.openDr - account.openCr);
  let running = openingBalance;
  let periodDebit = 0;
  let periodCredit = 0;
  let totalSales = 0;
  let totalCollected = 0;
  let totalPurchases = 0;
  let totalPaid = 0;
  let totalReturns = 0;
  const rows: LedgerRow[] = [];
  const bills: KhataBillRow[] = [];

  for (const tx of txs) {
    const txItems = itemsMap.get(tx.id) || [];
    const entries = expandTransactionEntries(tx, txItems, account);
    for (const e of entries) {
      if (tx.date < from) {
        openingBalance = round2(openingBalance + e.debit - e.credit);
        running = openingBalance;
      } else if (tx.date <= to) {
        periodDebit = round2(periodDebit + e.debit);
        periodCredit = round2(periodCredit + e.credit);
        running = round2(running + e.debit - e.credit);
        rows.push({ ...e, balance: running });
      }
    }

    if (tx.date >= from && tx.date <= to) {
      const txTotal = round2(txItems.reduce((s, it) => s + Number(it.amount || 0), 0));
      if (tx.type === 'Sales') {
        totalSales = round2(totalSales + txTotal);
        totalCollected = round2(totalCollected + Number(tx.cash_received || 0));
        const creditAmount = round2(Math.max(0, txTotal - Number(tx.cash_received || 0)));
        if (creditAmount > 0 && accountHasRole(account, 'Customer')) {
          const isOverdue = Boolean(tx.promise_date && tx.promise_date < shop.workingDate);
          const overdueDays = isOverdue ? Math.abs(daysLeft(shop.workingDate, tx.promise_date)) : 0;
          bills.push({
            voucherNo: tx.voucher_no,
            type: tx.type,
            date: tx.date,
            promiseDate: tx.promise_date,
            total: txTotal,
            cashReceived: round2(Number(tx.cash_received || 0)),
            creditAmount,
            remarks: tx.remarks,
            isOverdue,
            overdueDays,
          });
        }
      } else if (tx.type === 'Purchase') {
        totalPurchases = round2(totalPurchases + txTotal);
        totalPaid = round2(totalPaid + Number(tx.cash_received || 0));
      } else if (tx.type === 'Sales Return' || tx.type === 'Purchase Return') {
        totalReturns = round2(totalReturns + txTotal);
      } else if (tx.type === 'Cash Receipt' || tx.type === 'Online Banking' || tx.type === 'Bank Receipt') {
        totalCollected = round2(totalCollected + Number(tx.credit || 0));
      } else if (tx.type === 'Cash Payment' || tx.type === 'Bank Payment') {
        totalPaid = round2(totalPaid + Number(tx.debit || 0));
      }
    }
  }

  const canonicalBalance = getAccountBalance(db, accountId, to);
  const overdue = getAccountOverdueStatus(db, accountId, canonicalBalance);
  const creditUsedPct =
    account.limitAmount > 0 && canonicalBalance > 0
      ? round2(Math.min(999, (canonicalBalance / account.limitAmount) * 100))
      : 0;
  const normalSide: 'Dr' | 'Cr' =
    accountHasRole(account, 'Supplier') && !accountHasRole(account, 'Customer') && !isCashOrBank ? 'Cr' : 'Dr';
  return {
    account: { ...account, balance: canonicalBalance },
    from,
    to,
    normalSide,
    openingBalance,
    openingSide: balanceSide(openingBalance),
    periodDebit,
    periodCredit,
    closingBalance: running,
    closingSide: balanceSide(running),
    canonicalBalance,
    consistent: Math.abs(running - canonicalBalance) < 0.01,
    isOverdue: overdue.isOverdue,
    overdueDays: overdue.overdueDays,
    earliestOverduePromise: overdue.earliestOverduePromise,
    bills: bills.reverse(),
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

/**
 * Flags a customer as overdue if they have an active receivable balance (> 0) AND either:
 * 1) an unpaid sales promise date strictly before workingDate, OR
 * 2) their last tally date is older than overdueGraceDays (configurable, default 30d).
 */
export function getAccountOverdueStatus(
  db: DatabaseSync,
  accountId: string,
  balanceOverride?: number
): { isOverdue: boolean; overdueDays: number; earliestOverduePromise: string | null } {
  const shop = getShopSettings(db);
  const settings = getKhataSettings(db);
  const acc = dbGet<AccountDbRow>(db, 'SELECT * FROM accounts WHERE id = ?', accountId);
  if (!acc || acc.is_system === 1 || !accountHasRole(mapAccount(acc), 'Customer')) {
    return { isOverdue: false, overdueDays: 0, earliestOverduePromise: null };
  }
  const balance = balanceOverride !== undefined ? balanceOverride : getAccountBalance(db, accountId);
  if (balance <= 0.01) {
    return { isOverdue: false, overdueDays: 0, earliestOverduePromise: null };
  }

  const overduePromiseRow = dbGet<{ promise_date: string }>(
    db,
    `SELECT promise_date FROM transactions
     WHERE account_id = ? AND type = 'Sales' AND promise_date != '' AND promise_date < ?
     ORDER BY promise_date ASC LIMIT 1`,
    accountId,
    shop.workingDate
  );

  let maxOverdueDays = 0;
  let earliestPromise: string | null = null;
  if (overduePromiseRow?.promise_date) {
    earliestPromise = overduePromiseRow.promise_date;
    maxOverdueDays = Math.max(maxOverdueDays, Math.abs(daysLeft(shop.workingDate, overduePromiseRow.promise_date)));
  }

  if (acc.last_tally) {
    const daysSinceTally = Math.abs(daysLeft(shop.workingDate, acc.last_tally));
    if (daysSinceTally > settings.overdueGraceDays && acc.last_tally < shop.workingDate) {
      maxOverdueDays = Math.max(maxOverdueDays, daysSinceTally - settings.overdueGraceDays);
    }
  }

  return {
    isOverdue: Boolean(earliestPromise) || maxOverdueDays > 0,
    overdueDays: maxOverdueDays,
    earliestOverduePromise: earliestPromise,
  };
}

/**
 * Shared Credit-Safe Guard used by BOTH POS pre-flight (`POST /api/khata/credit-check`)
 * AND server-side atomic invoice posting (`executeInvoice`).
 */
export function checkCreditSafety(
  db: DatabaseSync,
  accountId: string,
  newCredit: number,
  type: 'Sales' | 'Sales Return' | 'Purchase' | 'Purchase Return' = 'Sales'
): CreditCheckResponse {
  const settings = getKhataSettings(db);
  const accRow = dbGet<AccountDbRow>(db, 'SELECT * FROM accounts WHERE id = ?', accountId);
  if (!accRow) {
    return {
      allowed: false,
      requiresOverride: false,
      overrideType: null,
      blockedAnonymous: false,
      reasons: ['Account not found.'],
      warnings: [],
      currentBalance: 0,
      newCredit: round2(newCredit),
      projectedBalance: 0,
      creditLimit: 0,
      isOverdue: false,
      overdueDays: 0,
      earliestOverduePromise: null,
      hardBlockOverdue: settings.hardBlockOverdue,
    };
  }

  const acc = mapAccount(accRow);
  const creditAdded = round2(Math.max(0, newCredit));
  const currentBalance = acc.isSystem ? 0 : getAccountBalance(db, acc.id);
  const projectedBalance = round2(currentBalance + (type === 'Sales' ? creditAdded : 0));
  const overdue = getAccountOverdueStatus(db, acc.id, currentBalance);

  const reasons: string[] = [];
  const warnings: string[] = [];
  let blockedAnonymous = false;
  let limitExceeded = false;
  let overdueBlocked = false;

  if (type === 'Sales' && creditAdded > 0) {
    if (acc.isSystem) {
      blockedAnonymous = true;
      reasons.push('Anonymous / Walk-in Cash Sales account cannot carry Udhar. Select a verified Customer account.');
    } else {
      if (acc.limitAmount > 0 && projectedBalance > acc.limitAmount + 0.01) {
        limitExceeded = true;
        reasons.push(
          `Credit limit exceeded: Projected Rs. ${fmtPKR(projectedBalance)} > Limit Rs. ${fmtPKR(acc.limitAmount)}.`
        );
      }
      if (overdue.isOverdue) {
        const msg = overdue.earliestOverduePromise
          ? `Customer has overdue promise date ${overdue.earliestOverduePromise} (${overdue.overdueDays}d overdue).`
          : `Customer balance is aged past ${settings.overdueGraceDays}-day grace period (${overdue.overdueDays}d overdue).`;
        if (settings.hardBlockOverdue) {
          overdueBlocked = true;
          reasons.push(msg);
        } else {
          warnings.push(msg);
        }
      }
    }
  } else if (overdue.isOverdue) {
    warnings.push(
      overdue.earliestOverduePromise
        ? `Pending overdue promise date: ${overdue.earliestOverduePromise}`
        : `Account has aged unpaid balance (${overdue.overdueDays}d past grace).`
    );
  }

  const overrideType: CreditCheckResponse['overrideType'] =
    limitExceeded && overdueBlocked
      ? 'BOTH'
      : limitExceeded
      ? 'LIMIT_EXCEEDED'
      : overdueBlocked
      ? 'OVERDUE_BLOCK'
      : null;

  const requiresOverride = !blockedAnonymous && (limitExceeded || overdueBlocked);
  const allowed = !blockedAnonymous && !requiresOverride;

  return {
    allowed,
    requiresOverride,
    overrideType,
    blockedAnonymous,
    reasons,
    warnings,
    currentBalance,
    newCredit: creditAdded,
    projectedBalance,
    creditLimit: acc.limitAmount,
    isOverdue: overdue.isOverdue,
    overdueDays: overdue.overdueDays,
    earliestOverduePromise: overdue.earliestOverduePromise,
    hardBlockOverdue: settings.hardBlockOverdue,
  };
}

/**
 * Unified Customer & Supplier Khata Summary built on the EXACT SAME ledger engine (`buildPartnerLedger`).
 */
export function getKhataSummary(
  db: DatabaseSync,
  options: {
    partyType?: 'Customer' | 'Supplier' | 'Both';
    q?: string;
    area?: string;
    from?: string;
    to?: string;
    overdueOnly?: boolean;
  } = {}
): KhataSummaryResponse {
  const shop = getShopSettings(db);
  const settings = getKhataSettings(db);
  const partyType = options.partyType || 'Both';
  const from = options.from || '2026-01-01';
  const to = options.to || '2026-12-31';
  const q = (options.q || '').trim().toLowerCase();
  const area = options.area || 'ALL';

  const allAccounts = dbAll<AccountDbRow>(
    db,
    'SELECT * FROM accounts WHERE is_system = 0 ORDER BY category ASC, name ASC'
  )
    .map(mapAccount)
    .filter((acc) => {
      if (partyType === 'Customer') return accountHasRole(acc, 'Customer');
      if (partyType === 'Supplier') return accountHasRole(acc, 'Supplier');
      return accountHasRole(acc, 'Customer') || accountHasRole(acc, 'Supplier');
    });

  const rows: KhataSummaryRow[] = [];
  let totalReceivable = 0;
  let totalPayable = 0;
  let overdueCount = 0;
  let overdueAmount = 0;
  let periodDebit = 0;
  let periodCredit = 0;

  for (const acc of allAccounts) {
    if (area !== 'ALL' && acc.area !== area) continue;
    if (q && !`${acc.name} ${acc.code} ${acc.area} ${acc.guarantor} ${acc.phone}`.toLowerCase().includes(q)) {
      continue;
    }
    const ledger = buildPartnerLedger(db, acc.id, from, to);
    if (!ledger) continue;
    if (options.overdueOnly && !ledger.isOverdue) continue;

    const creditUsedPct =
      acc.limitAmount > 0 && ledger.closingBalance > 0
        ? Math.min(999, Math.round((ledger.closingBalance / acc.limitAmount) * 100))
        : 0;

    if (ledger.closingBalance > 0) totalReceivable = round2(totalReceivable + ledger.closingBalance);
    else if (ledger.closingBalance < 0) totalPayable = round2(totalPayable + Math.abs(ledger.closingBalance));

    if (ledger.isOverdue && ledger.closingBalance > 0) {
      overdueCount++;
      overdueAmount = round2(overdueAmount + ledger.closingBalance);
    }

    periodDebit = round2(periodDebit + ledger.periodDebit);
    periodCredit = round2(periodCredit + ledger.periodCredit);

    rows.push({
      ...acc,
      balance: ledger.canonicalBalance,
      openingBalance: ledger.openingBalance,
      periodDebit: ledger.periodDebit,
      periodCredit: ledger.periodCredit,
      closingBalance: ledger.closingBalance,
      canonicalBalance: ledger.canonicalBalance,
      consistent: ledger.consistent,
      isOverdue: ledger.isOverdue,
      overdueDays: ledger.overdueDays,
      earliestOverduePromise: ledger.earliestOverduePromise,
      creditUsedPct,
      txCount: ledger.rows.length,
    });
  }

  return {
    workingDate: shop.workingDate,
    from,
    to,
    partyType,
    settings,
    rows,
    totals: {
      totalReceivable,
      totalPayable,
      netKhata: round2(totalReceivable - totalPayable),
      overdueCount,
      overdueAmount,
      periodDebit,
      periodCredit,
    },
  };
}

export function getTrialBalance(db: DatabaseSync): TrialResponse {
  const allAccounts = dbAll<AccountDbRow>(
    db,
    'SELECT * FROM accounts ORDER BY category ASC, name ASC'
  ).map(mapAccount);

  const accounts: TrialAccountRow[] = [];
  const cashAndBanks: TrialAccountRow[] = [];

  let totalReceivable = 0;
  let totalPayable = 0;
  let totalCashInHand = 0;
  let totalBankBalance = 0;
  let totalExpenses = 0;
  let totalDebitSide = 0;
  let totalCreditSide = 0;

  for (const acc of allAccounts) {
    if (acc.isSystem) continue;
    const balance = getAccountBalance(db, acc.id);
    const ledgerCheck = buildPartnerLedger(db, acc.id, '0000-01-01', '9999-12-31');
    const closingDr = balance > 0 ? round2(balance) : 0;
    const closingCr = balance < 0 ? round2(Math.abs(balance)) : 0;

    totalDebitSide = round2(totalDebitSide + closingDr);
    totalCreditSide = round2(totalCreditSide + closingCr);

    const row: TrialAccountRow = {
      ...acc,
      balance,
      balanceSide: balanceSide(balance),
      closingDr,
      closingCr,
      ledgerMatches: ledgerCheck ? ledgerCheck.consistent : true,
    };

    const nature = classifyAccountNature(acc);

    if (nature === 'Cash') {
      totalCashInHand = round2(totalCashInHand + balance);
      cashAndBanks.push(row);
    } else if (nature === 'Bank') {
      totalBankBalance = round2(totalBankBalance + balance);
      cashAndBanks.push(row);
    } else if (nature === 'Expense') {
      // Operating expenses are tracked separately and MUST NOT inflate Customer Receivables (Total Udhar).
      totalExpenses = round2(totalExpenses + balance);
      accounts.push(row);
    } else {
      if (balance > 0) totalReceivable = round2(totalReceivable + balance);
      else if (balance < 0) totalPayable = round2(totalPayable + Math.abs(balance));
      accounts.push(row);
    }
  }

  return {
    accounts,
    cashAndBanks,
    totals: {
      totalReceivable,
      totalPayable,
      totalCashInHand,
      totalBankBalance,
      totalExpenses,
      totalDebitSide,
      totalCreditSide,
    },
  };
}

/**
 * Full database accounting reconciliation guard verifying:
 * 1) Every account's SUM(ledger delta) + opening == canonical closing balance
 * 2) SUM(Customer/Party receivables) == Owner Dashboard Total Udhar
 * 3) SUM(Supplier/Party payables) == Owner Dashboard Payable to Suppliers
 * 4) Cash/Bank balances == Opening + Historical inflows - outflows
 */
export function getReconciliationReport(db: DatabaseSync): ReconciliationReport {
  const allAccounts = dbAll<AccountDbRow>(
    db,
    'SELECT * FROM accounts ORDER BY is_system ASC, category ASC, name ASC'
  ).map(mapAccount);

  const checks: ReconciliationAccountCheck[] = [];
  let sumReceivables = 0;
  let sumPayables = 0;
  let totalCashInHand = 0;
  let totalBankBalance = 0;
  let totalExpenses = 0;
  let driftCount = 0;
  let cashAndBankMatchesFlows = true;

  for (const acc of allAccounts) {
    if (acc.isSystem) continue;
    const ledger = buildPartnerLedger(db, acc.id, '0000-01-01', '9999-12-31');
    const canonicalBalance = getAccountBalance(db, acc.id);
    const openingNet = round2(acc.openDr - acc.openCr);
    const periodDelta = ledger ? round2(ledger.periodDebit - ledger.periodCredit) : 0;
    const ledgerClosing = round2(openingNet + periodDelta);
    const matches =
      Math.abs(ledgerClosing - canonicalBalance) < 0.01 &&
      Boolean(ledger && ledger.consistent && Math.abs(ledger.closingBalance - canonicalBalance) < 0.01);
    const nature = classifyAccountNature(acc);

    if (!matches) {
      driftCount++;
      if (nature === 'Cash' || nature === 'Bank') cashAndBankMatchesFlows = false;
    }

    if (nature === 'Cash') totalCashInHand = round2(totalCashInHand + canonicalBalance);
    else if (nature === 'Bank') totalBankBalance = round2(totalBankBalance + canonicalBalance);
    else if (nature === 'Expense') totalExpenses = round2(totalExpenses + canonicalBalance);
    else if (canonicalBalance > 0) sumReceivables = round2(sumReceivables + canonicalBalance);
    else if (canonicalBalance < 0) sumPayables = round2(sumPayables + Math.abs(canonicalBalance));

    checks.push({
      id: acc.id,
      code: acc.code,
      name: acc.name,
      nature,
      roles: acc.roles || [],
      openingNet,
      periodDelta,
      ledgerClosing,
      canonicalBalance,
      balanceSide: balanceSide(canonicalBalance),
      matches,
    });
  }

  const dash = getOwnerDashboard(db);
  const receivablesMatchDashboard = Math.abs(sumReceivables - dash.totalUdhar) < 0.01;
  const payablesMatchDashboard = Math.abs(sumPayables - dash.totalPayable) < 0.01;
  const ok =
    driftCount === 0 &&
    receivablesMatchDashboard &&
    payablesMatchDashboard &&
    cashAndBankMatchesFlows &&
    Math.abs(totalCashInHand - dash.cashInHand) < 0.01 &&
    Math.abs(totalBankBalance - dash.bankBalance) < 0.01;

  return {
    checkedAt: new Date().toISOString(),
    ok,
    accountCount: checks.length,
    driftCount,
    sumReceivables,
    dashboardTotalUdhar: dash.totalUdhar,
    receivablesMatchDashboard,
    sumPayables,
    dashboardTotalPayable: dash.totalPayable,
    payablesMatchDashboard,
    cashAndBankMatchesFlows,
    totalCashInHand,
    totalBankBalance,
    totalExpenses,
    accounts: checks,
  };
}

export function getFefoBatch(
  db: DatabaseSync,
  productId: string,
  store?: string | null
): {
  id: string;
  product_id: string;
  batch_no: string;
  store: string;
  expiry: string;
  qty: number;
  pack_type: string;
} | null {
  const workingDate = getShopSettings(db).workingDate;
  if (store) {
    return (
      dbGet<{
        id: string;
        product_id: string;
        batch_no: string;
        store: string;
        expiry: string;
        qty: number;
        pack_type: string;
      }>(
        db,
        `SELECT id, product_id, batch_no, store, expiry, qty, pack_type
         FROM batches
         WHERE product_id = ? AND store = ? AND qty > 0 AND expiry >= ?
         ORDER BY expiry ASC, id ASC
         LIMIT 1`,
        productId,
        store,
        workingDate
      ) || null
    );
  }
  return (
    dbGet<{
      id: string;
      product_id: string;
      batch_no: string;
      store: string;
      expiry: string;
      qty: number;
      pack_type: string;
    }>(
      db,
      `SELECT id, product_id, batch_no, store, expiry, qty, pack_type
       FROM batches
       WHERE product_id = ? AND qty > 0 AND expiry >= ?
       ORDER BY expiry ASC, id ASC
       LIMIT 1`,
      productId,
      workingDate
    ) || null
  );
}

export function getOwnerDashboard(db: DatabaseSync): OwnerDashboardResponse {
  const shop = getShopSettings(db);
  const trial = getTrialBalance(db);

  const saleTxs = dbAll<{ id: string; date: string; type: string }>(
    db,
    "SELECT id, date, type FROM transactions WHERE type IN ('Sales', 'Sales Return')"
  );
  const itemsMap = loadTxItemsMap(
    db,
    saleTxs.map((t) => t.id)
  );
  const productCosts = new Map(
    dbAll<{ id: string; purchase_price: number; sale_price: number }>(
      db,
      'SELECT id, purchase_price, sale_price FROM products'
    ).map((p) => [p.id, p])
  );

  let totalSales = 0;
  let totalSalesReturns = 0;
  let todaySales = 0;
  let estimatedGrossProfit = 0;

  for (const tx of saleTxs) {
    const items = itemsMap.get(tx.id) || [];
    for (const it of items) {
      const amt = Number(it.amount || 0);
      const cost = Number(productCosts.get(it.product_id)?.purchase_price || 0) * Number(it.qty || 0);
      if (tx.type === 'Sales') {
        totalSales += amt;
        if (tx.date === shop.workingDate) todaySales += amt;
        estimatedGrossProfit += amt - cost;
      } else {
        totalSalesReturns += amt;
        estimatedGrossProfit -= amt - cost;
      }
    }
  }

  const batches = dbAll<{
    id: string;
    product_id: string;
    batch_no: string;
    store: string;
    expiry: string;
    qty: number;
  }>(db, 'SELECT id, product_id, batch_no, store, expiry, qty FROM batches WHERE qty > 0 ORDER BY expiry ASC, batch_no ASC');

  const productRows = dbAll<{
    id: string;
    name: string;
    category: string;
    company: string;
    pack: string;
    purchase_price: number;
    sale_price: number;
    min_stock: number;
    supplier_return_enabled: number;
  }>(
    db,
    'SELECT id, name, category, company, pack, purchase_price, sale_price, min_stock, COALESCE(supplier_return_enabled, 0) as supplier_return_enabled FROM products ORDER BY name ASC'
  );
  const productMeta = new Map(productRows.map((p) => [p.id, p]));

  let expiredBatchCount = 0;
  let expiringSoonBatchCount = 0;
  let stockUnitsValid = 0;
  let stockCostValue = 0;
  let stockSaleValue = 0;

  const qtyByProduct = new Map<string, { shop: number; godown: number; byStore: Record<string, number> }>();
  const expiryAlerts: ExpiryAlertRow[] = [];

  for (const b of batches) {
    const d = daysLeft(shop.workingDate, b.expiry);
    const prod = productMeta.get(b.product_id);
    if (d <= 45 && prod) {
      expiryAlerts.push({
        batchId: b.id,
        productId: prod.id,
        productName: prod.name,
        category: prod.category,
        company: prod.company,
        batchNo: b.batch_no,
        store: b.store,
        expiry: b.expiry,
        qty: round2(Number(b.qty)),
        daysLeft: d,
        supplierReturnEnabled: prod.supplier_return_enabled === 1,
      });
    }
    if (d < 0) {
      expiredBatchCount++;
      continue;
    }
    if (d <= 45) expiringSoonBatchCount++;
    stockUnitsValid += Number(b.qty);
    if (prod) {
      stockCostValue += Number(b.qty) * Number(prod.purchase_price || 0);
      stockSaleValue += Number(b.qty) * Number(prod.sale_price || 0);
    }
    const entry = qtyByProduct.get(b.product_id) || { shop: 0, godown: 0, byStore: {} };
    entry.byStore[b.store] = round2((entry.byStore[b.store] || 0) + Number(b.qty));
    if (b.store === 'Shop') entry.shop += Number(b.qty);
    else entry.godown += Number(b.qty);
    qtyByProduct.set(b.product_id, entry);
  }

  const lowStockAlerts: LowStockAlertRow[] = [];
  const stockSummary = productRows.map((p) => {
    const q = qtyByProduct.get(p.id) || { shop: 0, godown: 0, byStore: {} };
    const total = round2(Object.values(q.byStore).reduce((s, v) => s + v, 0));
    if (total <= Number(p.min_stock || 0)) {
      lowStockAlerts.push({
        productId: p.id,
        productName: p.name,
        category: p.category,
        pack: p.pack,
        totalQty: total,
        minStock: Number(p.min_stock || 0),
        storeQtys: q.byStore,
      });
    }
    return {
      id: p.id,
      name: p.name,
      category: p.category,
      shopQty: q.shop,
      godownQty: q.godown,
      totalQty: total,
      purchasePrice: round2(p.purchase_price),
      salePrice: round2(p.sale_price),
      costValue: round2(total * p.purchase_price),
      saleValue: round2(total * p.sale_price),
    };
  });

  const recentAudit = dbAll<AuditLog>(
    db,
    'SELECT id, ts, user_name as userName, module, voucher, action, details FROM audit_logs ORDER BY id DESC LIMIT 12'
  );

  return {
    workingDate: shop.workingDate,
    totalSales: round2(totalSales),
    totalSalesReturns: round2(totalSalesReturns),
    netSales: round2(totalSales - totalSalesReturns),
    todaySales: round2(todaySales),
    cashInHand: trial.totals.totalCashInHand,
    bankBalance: trial.totals.totalBankBalance,
    totalUdhar: trial.totals.totalReceivable,
    totalPayable: trial.totals.totalPayable,
    estimatedGrossProfit: round2(estimatedGrossProfit),
    stockUnitsValid,
    stockCostValue: round2(stockCostValue),
    stockSaleValue: round2(stockSaleValue),
    expiredBatchCount,
    expiringSoonBatchCount,
    lowStockCount: lowStockAlerts.length,
    expiryAlerts,
    lowStockAlerts,
    stockSummary,
    recentAudit,
  };
}

/**
 * Returns the most recent sale price given to a specific customer per product
 * (for read-only display hint on POS without overwriting the editable sale price).
 */
export function getCustomerLastPrices(db: DatabaseSync, accountId: string): CustomerLastPricesMap {
  const rows = dbAll<{
    product_id: string;
    rate: number;
    date: string;
    voucher_no: string;
    qty: number;
  }>(
    db,
    `SELECT ti.product_id, ti.rate, t.date, t.voucher_no, ti.qty
     FROM transaction_items ti
     JOIN transactions t ON t.id = ti.transaction_id
     WHERE t.account_id = ? AND t.type = 'Sales'
     ORDER BY t.date DESC, t.created_at DESC, ti.id DESC`,
    accountId
  );
  const map: CustomerLastPricesMap = {};
  for (const r of rows) {
    if (!(r.product_id in map)) {
      map[r.product_id] = {
        rate: round2(r.rate),
        date: r.date,
        voucherNo: r.voucher_no,
        qty: Number(r.qty),
      };
    }
  }
  return map;
}
