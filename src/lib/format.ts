import type { Account, AccountCategory, AccountRole, BalanceSide, Batch, StoreLocation } from '../types/domain.ts';

export function fmtPKR(n: number | undefined | null): string {
  const num = Number(n || 0);
  if (!Number.isFinite(num)) return '0';
  const rounded = Math.round(num);
  const clean = rounded === 0 ? 0 : rounded;
  const sign = clean < 0 ? '-' : '';
  return `${sign}${String(Math.abs(clean)).replace(/\B(?=(\d{3})+(?!\d))/g, ',')}`;
}

export function fmt(n: number | undefined | null, _decimals = 0): string {
  return fmtPKR(n);
}

export function balanceSide(bal: number | undefined | null): BalanceSide {
  const r = Math.round(Number(bal || 0));
  if (r === 0) return 'Settled';
  return r > 0 ? 'Dr' : 'Cr';
}

export function formatDrCr(bal: number | undefined | null, _decimals = 0): string {
  const r = Math.round(Number(bal || 0));
  if (r === 0) return '0';
  return `${fmtPKR(Math.abs(r))} ${r > 0 ? 'Dr' : 'Cr'}`;
}

export function formatUrduDrCr(bal: number | undefined | null, _decimals = 0): string {
  const r = Math.round(Number(bal || 0));
  if (r === 0) return '0 (Settled)';
  return `${fmtPKR(Math.abs(r))} (${r > 0 ? 'بنام / Dr' : 'جمع / Cr'})`;
}

export function isExpenseAccount(acc: { id?: string; code?: string }): boolean {
  return acc.id === 'acc_expenses' || acc.code === 'EXP-001';
}

export function classifyAccountNature(acc: {
  id?: string;
  code?: string;
  category: AccountCategory;
  roles?: AccountRole[];
}): 'Cash' | 'Bank' | 'Expense' | 'Party' {
  if (isExpenseAccount(acc)) return 'Expense';
  const roles = acc.roles?.length
    ? acc.roles
    : acc.category === 'Bank'
    ? ['Banking']
    : acc.category === 'Cash'
    ? ['Cash']
    : acc.category === 'Supplier'
    ? ['Supplier']
    : acc.category === 'Other'
    ? ['Other']
    : ['Customer'];
  if (acc.category === 'Cash' || (roles.includes('Cash') && !roles.includes('Customer') && !roles.includes('Supplier'))) {
    return 'Cash';
  }
  if (acc.category === 'Bank' || (roles.includes('Banking') && !roles.includes('Customer') && !roles.includes('Supplier'))) {
    return 'Bank';
  }
  return 'Party';
}

export function computeEntityTotals(accounts: Account[]) {
  let receivable = 0;
  let payable = 0;
  let cashInHand = 0;
  let bankBalance = 0;
  let totalExpenses = 0;

  for (const a of accounts) {
    if (a.isSystem) continue;
    const bal = Number(a.balance || 0);
    const nature = classifyAccountNature(a);
    if (nature === 'Cash') cashInHand += bal;
    else if (nature === 'Bank') bankBalance += bal;
    else if (nature === 'Expense') totalExpenses += bal;
    else if (bal > 0) receivable += bal;
    else if (bal < 0) payable += Math.abs(bal);
  }

  const r2 = (x: number) => Math.round((x + Number.EPSILON) * 100) / 100;
  return {
    receivable: r2(receivable),
    payable: r2(payable),
    cashInHand: r2(cashInHand),
    bankBalance: r2(bankBalance),
    totalExpenses: r2(totalExpenses),
  };
}

export function daysLeft(workingDate: string, expiryIso: string): number {
  const a = new Date(`${workingDate}T00:00:00Z`);
  const b = new Date(`${expiryIso}T00:00:00Z`);
  return Math.floor((b.getTime() - a.getTime()) / 86_400_000);
}

export function getValidStock(
  batches: Batch[],
  workingDate: string,
  productId: string,
  store?: StoreLocation | null
): number {
  return batches
    .filter(
      (b) =>
        b.productId === productId &&
        (!store || b.store === store) &&
        b.qty > 0 &&
        daysLeft(workingDate, b.expiry) >= 0
    )
    .reduce((sum, b) => sum + Number(b.qty), 0);
}

export function getFefoBatch(
  batches: Batch[],
  workingDate: string,
  productId: string,
  store?: StoreLocation | null
): Batch | null {
  const list = batches
    .filter(
      (b) =>
        b.productId === productId &&
        (!store || b.store === store) &&
        b.qty > 0 &&
        daysLeft(workingDate, b.expiry) >= 0
    )
    .sort((a, b) => a.expiry.localeCompare(b.expiry) || a.id.localeCompare(b.id));
  return list[0] || null;
}

export function buildWhatsAppUrl(phone: string | undefined, message: string): string {
  const clean = String(phone || '').replace(/[^0-9]/g, '');
  const encoded = encodeURIComponent(message);
  return clean ? `https://wa.me/${clean}?text=${encoded}` : `https://wa.me/?text=${encoded}`;
}

export function generateIdempotencyKey(prefix: string): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}-${rand}`;
}
