import type { DatabaseSync } from 'node:sqlite';
import { getAccountBalance, round2 } from './accounting.ts';
import { verifyPin } from './auth.ts';
import {
  dbAll,
  dbGet,
  getDefaultCashAccountId,
  getShopSettings,
  writeAuditLog,
} from './db.ts';
import { ApiError } from './operations.ts';
import { fmtPKR } from '../src/lib/format.ts';
import type { SafeUser } from '../src/types/domain.ts';

export interface DayOpenRecord {
  status: 'opened' | 'skipped';
  expectedCash: number;
  actualCount: number | null;
  variance: number;
  note: string;
  at: string;
  by: string;
}

export interface DayCloseRecord {
  expectedCash: number;
  actualDrawerCash: number;
  variance: number;
  note: string;
  at: string;
  by: string;
}

export type ShiftStatus = 'NOT_OPENED' | 'OPEN' | 'SKIPPED' | 'CLOSED' | 'REOPENED';

export interface DayReopenRecord {
  at: string;
  by: string;
  approvedBy: string;
  note: string;
}

interface StoredShiftState {
  openedDate?: string | null;
  shiftStatus?: ShiftStatus;
  open: DayOpenRecord | null;
  close: DayCloseRecord | null;
  reopened?: DayReopenRecord | null;
}

export interface CashShiftStatus {
  workingDate: string;
  openedDate: string | null;
  shiftStatus: ShiftStatus;
  drawerAccountId: string;
  drawerAccountName: string;
  expectedDrawerCash: number;
  open: DayOpenRecord | null;
  close: DayCloseRecord | null;
  reopened: DayReopenRecord | null;
  needsOpenPrompt: boolean;
}

function shiftSettingKey(workingDate: string): string {
  return `cash_shift_${workingDate}`;
}

function readShiftState(db: DatabaseSync, workingDate: string): StoredShiftState {
  const row = dbGet<{ value: string }>(db, 'SELECT value FROM settings WHERE key = ?', shiftSettingKey(workingDate));
  if (!row?.value) return { openedDate: null, shiftStatus: 'NOT_OPENED', open: null, close: null, reopened: null };
  try {
    const parsed = JSON.parse(row.value) as Partial<StoredShiftState>;
    const open = parsed.open ?? null;
    const close = parsed.close ?? null;
    const reopened = parsed.reopened ?? null;
    const derivedStatus: ShiftStatus = parsed.shiftStatus
      ? parsed.shiftStatus
      : close
      ? 'CLOSED'
      : reopened
      ? 'REOPENED'
      : open
      ? open.status === 'skipped'
        ? 'SKIPPED'
        : 'OPEN'
      : 'NOT_OPENED';
    return {
      openedDate: parsed.openedDate ?? (open || close || reopened ? workingDate : null),
      shiftStatus: derivedStatus,
      open,
      close,
      reopened,
    };
  } catch {
    return { openedDate: null, shiftStatus: 'NOT_OPENED', open: null, close: null, reopened: null };
  }
}

function writeShiftState(db: DatabaseSync, workingDate: string, state: StoredShiftState): void {
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(shiftSettingKey(workingDate), JSON.stringify(state));
}

function formatVarianceLabel(variance: number): string {
  if (variance < 0) return `Short Rs. ${fmtPKR(Math.abs(variance))}`;
  if (variance > 0) return `Excess Rs. ${fmtPKR(variance)}`;
  return 'Balanced (Rs. 0)';
}

export function getCashShiftStatus(db: DatabaseSync): CashShiftStatus {
  const shop = getShopSettings(db);
  const drawerAccountId = getDefaultCashAccountId(db);
  const drawerAcc = dbGet<{ name: string }>(db, 'SELECT name FROM accounts WHERE id = ?', drawerAccountId);
  const expectedDrawerCash = getAccountBalance(db, drawerAccountId);

  const state = readShiftState(db, shop.workingDate);
  const shiftStatus: ShiftStatus = state.shiftStatus || 'NOT_OPENED';
  const openedDate = state.openedDate ?? null;
  const needsOpenPrompt =
    shiftStatus === 'NOT_OPENED' && openedDate !== shop.workingDate && !state.open && !state.close;

  return {
    workingDate: shop.workingDate,
    openedDate,
    shiftStatus,
    drawerAccountId,
    drawerAccountName: drawerAcc?.name || 'Shop Cash Counter',
    expectedDrawerCash,
    open: state.open,
    close: state.close,
    reopened: state.reopened ?? null,
    needsOpenPrompt,
  };
}

export function recordDayOpen(
  db: DatabaseSync,
  user: SafeUser,
  input: { skipped: boolean; actualCount?: number; note?: string }
): CashShiftStatus {
  const shop = getShopSettings(db);
  const workingDate = shop.workingDate;
  const drawerAccountId = getDefaultCashAccountId(db);
  const expectedCash = getAccountBalance(db, drawerAccountId);
  const hhmm = new Date().toTimeString().slice(0, 5);
  const at = `${workingDate} ${hhmm}`;
  const note = String(input.note || '').trim().slice(0, 240);

  const state = readShiftState(db, workingDate);
  if (input.skipped) {
    state.openedDate = workingDate;
    if (state.shiftStatus !== 'CLOSED') {
      state.shiftStatus = 'SKIPPED';
    }
    state.open = {
      status: 'skipped',
      expectedCash,
      actualCount: null,
      variance: 0,
      note,
      at,
      by: user.name,
    };
    writeShiftState(db, workingDate, state);
    writeAuditLog(
      db,
      user.name,
      'Cash Shift',
      `OPEN-${workingDate}`,
      'DAY_OPEN_SKIPPED',
      `Drawer opening count skipped. Ledger expected Rs. ${fmtPKR(expectedCash)}.`
    );
    return getCashShiftStatus(db);
  }

  const actualCount = round2(Number(input.actualCount));
  if (!Number.isFinite(actualCount) || actualCount < 0) {
    throw new ApiError(400, 'Drawer opening count must be a non-negative number.');
  }
  const variance = round2(actualCount - expectedCash);

  state.openedDate = workingDate;
  if (state.shiftStatus !== 'CLOSED') {
    state.shiftStatus = 'OPEN';
  }
  state.open = {
    status: 'opened',
    expectedCash,
    actualCount,
    variance,
    note,
    at,
    by: user.name,
  };
  writeShiftState(db, workingDate, state);
  writeAuditLog(
    db,
    user.name,
    'Cash Shift',
    `OPEN-${workingDate}`,
    variance === 0 ? 'DAY_OPEN_CHECK' : 'DAY_OPEN_VARIANCE',
    `Expected Rs. ${fmtPKR(expectedCash)}, Actual Rs. ${fmtPKR(actualCount)}, Variance: ${formatVarianceLabel(variance)}${note ? ` · ${note}` : ''}`
  );
  return getCashShiftStatus(db);
}

export function recordDayClose(
  db: DatabaseSync,
  user: SafeUser,
  input: { actualDrawerCash: number; note?: string }
): CashShiftStatus {
  const actualDrawerCash = round2(Number(input.actualDrawerCash));
  if (!Number.isFinite(actualDrawerCash) || actualDrawerCash < 0) {
    throw new ApiError(400, 'Actual drawer cash must be a non-negative number.');
  }

  const shop = getShopSettings(db);
  const workingDate = shop.workingDate;
  const drawerAccountId = getDefaultCashAccountId(db);
  const expectedCash = getAccountBalance(db, drawerAccountId);
  const variance = round2(actualDrawerCash - expectedCash);
  const hhmm = new Date().toTimeString().slice(0, 5);
  const at = `${workingDate} ${hhmm}`;
  const note = String(input.note || '').trim().slice(0, 240);

  const state = readShiftState(db, workingDate);
  state.openedDate = workingDate;
  state.shiftStatus = 'CLOSED';
  state.close = {
    expectedCash,
    actualDrawerCash,
    variance,
    note,
    at,
    by: user.name,
  };
  writeShiftState(db, workingDate, state);
  writeAuditLog(
    db,
    user.name,
    'Cash Shift',
    `CLOSE-${workingDate}`,
    'DAY_CLOSE_VARIANCE',
    `Expected Rs. ${fmtPKR(expectedCash)}, Actual Cash Rs. ${fmtPKR(actualDrawerCash)}, Variance: ${formatVarianceLabel(variance)}${note ? ` · ${note}` : ''}`
  );
  return getCashShiftStatus(db);
}

export function reopenDay(
  db: DatabaseSync,
  user: SafeUser,
  input: { pin: string; note?: string }
): CashShiftStatus {
  const rawPin = String(input.pin || '').trim();
  if (!rawPin) {
    throw new ApiError(400, 'Owner PIN is required to re-open a closed day.');
  }

  const owners = dbAll<{ id: string; name: string; pin_hash: string }>(
    db,
    "SELECT id, name, pin_hash FROM users WHERE role = 'Owner' AND is_active = 1"
  );
  const approver = owners.find((o) => verifyPin(rawPin, o.pin_hash));
  if (!approver) {
    throw new ApiError(403, 'Invalid Owner PIN. Only an active Owner can re-open a closed day.');
  }

  const shop = getShopSettings(db);
  const workingDate = shop.workingDate;
  const state = readShiftState(db, workingDate);
  if (state.shiftStatus !== 'CLOSED') {
    throw new ApiError(400, `Day ${workingDate} is not currently closed.`);
  }

  const hhmm = new Date().toTimeString().slice(0, 5);
  const at = `${workingDate} ${hhmm}`;
  const note = String(input.note || '').trim().slice(0, 240);

  state.openedDate = workingDate;
  state.shiftStatus = 'REOPENED';
  state.reopened = {
    at,
    by: user.name,
    approvedBy: approver.name,
    note,
  };
  writeShiftState(db, workingDate, state);

  writeAuditLog(
    db,
    user.name,
    'Cash Shift',
    `REOPEN-${workingDate}`,
    'DAY_REOPENED',
    `Closed day ${workingDate} re-opened (approved by ${approver.name})${note ? ` · ${note}` : ''}`
  );
  return getCashShiftStatus(db);
}

