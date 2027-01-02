import React, { useEffect, useState } from 'react';
import { RotateCcw } from 'lucide-react';
import { Modal } from './ui/Modal.tsx';
import {
  submitDayClose,
  submitDayOpen,
  submitDayReopen,
  type CashShiftStatus,
} from '../lib/api.ts';
import { fmt } from '../lib/format.ts';

export type CashShiftModalMode = 'open' | 'close' | 'reopen';

interface CashShiftModalProps {
  open: boolean;
  mode: CashShiftModalMode;
  status: CashShiftStatus | null;
  onClose: () => void;
  onSwitchMode?: (mode: CashShiftModalMode) => void;
  onUpdated: (next: CashShiftStatus, mode: CashShiftModalMode) => void;
  onNotify: (msg: string, tone?: 'success' | 'error' | 'warning' | 'info') => void;
}

export function CashShiftModal({
  open,
  mode,
  status,
  onClose,
  onSwitchMode,
  onUpdated,
  onNotify,
}: CashShiftModalProps) {
  const [amountInput, setAmountInput] = useState('');
  const [pinInput, setPinInput] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open || !status) return;
    setNote('');
    setPinInput('');
    if (mode === 'open' || mode === 'close') {
      setAmountInput(String(Math.round(status.expectedDrawerCash)));
    } else {
      setAmountInput('');
    }
  }, [open, mode, status]);

  if (!open || !status) return null;

  const numVal = Number(amountInput === '' ? NaN : amountInput);
  const validNonNeg = Number.isFinite(numVal) && numVal >= 0;
  const variance = validNonNeg ? Math.round(numVal - status.expectedDrawerCash) : 0;

  async function handleOpenSubmit(skipped: boolean) {
    setBusy(true);
    try {
      const res = await submitDayOpen(
        skipped
          ? { skipped: true, note }
          : { skipped: false, actualCount: Math.round(numVal), note }
      );
      onNotify(
        skipped
          ? 'Day opening count skipped for today.'
          : 'Day opening count recorded.',
        skipped ? 'info' : 'success'
      );
      onUpdated(res.shift, 'open');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Could not save day open check.', 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handleCloseSubmit() {
    if (!validNonNeg) {
      onNotify('Enter a valid actual drawer cash amount.', 'error');
      return;
    }
    setBusy(true);
    try {
      const res = await submitDayClose({
        actualDrawerCash: Math.round(numVal),
        note,
      });
      onNotify(
        variance === 0
          ? 'Day close saved (balanced).'
          : `Day close saved (${variance < 0 ? 'Short' : 'Excess'} Rs. ${fmt(Math.abs(variance))}).`,
        variance === 0 ? 'success' : 'warning'
      );
      onUpdated(res.shift, 'close');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Could not save day close check.', 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handleReopenSubmit() {
    if (pinInput.trim().length < 4) {
      onNotify('Enter the Owner PIN to re-open this closed day.', 'error');
      return;
    }
    setBusy(true);
    try {
      const res = await submitDayReopen({
        pin: pinInput.trim(),
        note,
      });
      onNotify(`Day ${res.shift.workingDate} re-opened and logged.`, 'success');
      onUpdated(res.shift, 'reopen');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Could not re-open day.', 'error');
    } finally {
      setBusy(false);
    }
  }

  const title =
    mode === 'open'
      ? `Day Open Check (${status.workingDate})`
      : mode === 'close'
      ? `Close-Day Cash Check (${status.workingDate})`
      : `Re-Open Closed Day (${status.workingDate})`;

  return (
    <Modal
      open={open}
      onClose={busy ? () => {} : onClose}
      title={title}
      maxWidthClass="max-w-md"
      footer={
        mode === 'open' ? (
          <>
            <button
              type="button"
              disabled={busy}
              onClick={() => handleOpenSubmit(true)}
              className="px-3.5 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 text-xs font-semibold disabled:opacity-50"
            >
              Skip for Now
            </button>
            <button
              type="button"
              disabled={busy || !validNonNeg}
              onClick={() => handleOpenSubmit(false)}
              className="px-4 py-1.5 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold disabled:opacity-50"
            >
              {busy ? 'Saving...' : 'Save Opening Count'}
            </button>
          </>
        ) : mode === 'close' ? (
          <>
            {status.shiftStatus === 'CLOSED' && onSwitchMode && (
              <button
                type="button"
                disabled={busy}
                onClick={() => onSwitchMode('reopen')}
                className="px-3.5 py-1.5 rounded-lg border border-amber-300 bg-amber-50 hover:bg-amber-100 text-amber-900 text-xs font-semibold inline-flex items-center gap-1 disabled:opacity-50 mr-auto"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>Re-Open Day</span>
              </button>
            )}
            <button
              type="button"
              disabled={busy}
              onClick={onClose}
              className="px-3.5 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 text-xs font-semibold disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={busy || !validNonNeg}
              onClick={handleCloseSubmit}
              className="px-4 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold disabled:opacity-50"
            >
              {busy ? 'Saving...' : 'Save Close-Day Check'}
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              disabled={busy}
              onClick={onClose}
              className="px-3.5 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 text-xs font-semibold disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={busy || pinInput.trim().length < 4}
              onClick={handleReopenSubmit}
              className="px-4 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-xs font-semibold inline-flex items-center gap-1 disabled:opacity-50"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>{busy ? 'Re-Opening...' : 'Re-Open Day'}</span>
            </button>
          </>
        )
      }
    >
      <div className="space-y-3 text-xs">
        {mode === 'open' && (
          <p className="text-[11px] text-slate-600">
            Optional physical count of <span className="font-semibold text-slate-900">{status.drawerAccountName}</span>. This never overwrites ledger or opening balance; any difference is logged in the audit trail.
          </p>
        )}

        {mode === 'reopen' ? (
          <>
            <p className="text-[11px] text-slate-600">
              Day <span className="font-semibold text-slate-900">{status.workingDate}</span> is currently closed. Enter an active Owner PIN to re-open it. A <span className="font-mono font-semibold text-slate-900">DAY_REOPENED</span> audit entry will be recorded.
            </p>
            <div>
              <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                Owner PIN
              </label>
              <input
                type="password"
                inputMode="numeric"
                value={pinInput}
                onChange={(e) => setPinInput(e.target.value)}
                placeholder="Enter Owner PIN"
                autoFocus
                className="w-full px-3 py-2 rounded-lg border border-slate-300 bg-white text-sm font-bold tracking-widest focus:outline-none focus:border-amber-600 focus:ring-1 focus:ring-amber-600"
              />
            </div>
          </>
        ) : (
          <div className="p-2.5 rounded-lg bg-slate-50 border border-slate-200">
            <div className="text-[10px] font-medium text-slate-500">Expected Cash ({status.drawerAccountName})</div>
            <div className="text-sm font-bold text-slate-900 tabular-nums mt-0.5">
              Rs. {fmt(status.expectedDrawerCash)}
            </div>
          </div>
        )}

        {mode !== 'reopen' && (
          <div>
            <label className="block text-[11px] font-semibold text-slate-700 mb-1">
              {mode === 'open'
                ? 'Opening Cash Count (PKR)'
                : 'Closing Cash Count (PKR)'}
            </label>
            <input
              type="number"
              min="0"
              step="1"
              value={amountInput}
              onChange={(e) => setAmountInput(e.target.value)}
              placeholder="0"
              className="w-full px-3 py-2 rounded-lg border border-slate-300 bg-white text-sm font-bold tabular-nums focus:outline-none focus:border-emerald-600 focus:ring-1 focus:ring-emerald-600"
            />
          </div>
        )}

        {(mode === 'open' || mode === 'close') && (
          <div
            className={`p-2.5 rounded-lg border flex items-center justify-between ${
              variance === 0
                ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                : variance < 0
                ? 'bg-rose-50 border-rose-200 text-rose-800'
                : 'bg-amber-50 border-amber-200 text-amber-900'
            }`}
          >
            <span className="text-[11px] font-semibold">Variance</span>
            <span className="text-sm font-bold tabular-nums">
              {variance === 0
                ? 'Balanced (Rs. 0)'
                : variance < 0
                ? `Short Rs. ${fmt(Math.abs(variance))}`
                : `Excess Rs. ${fmt(variance)}`}
            </span>
          </div>
        )}

        <div>
          <label className="block text-[11px] font-semibold text-slate-700 mb-1">
            Note (Optional)
          </label>
          <input
            type="text"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            maxLength={200}
            placeholder={
              mode === 'reopen'
                ? 'e.g., Late customer bill adjustment'
                : 'e.g., Denominations verified'
            }
            className="w-full px-3 py-1.5 rounded-lg border border-slate-300 bg-white text-xs focus:outline-none focus:border-emerald-600 focus:ring-1 focus:ring-emerald-600"
          />
        </div>
      </div>
    </Modal>
  );
}
