import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  CheckCircle2,
  Download,
  Lock,
  Menu,
  MessageCircle,
  Pencil,
  Plus,
  Printer,
  Redo2,
  RotateCcw,
  Undo2,
  X,
} from 'lucide-react';
import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';
import { Modal } from './ui/Modal.tsx';
import {
  fetchKhataLedger,
  postAddManualLedgerRow,
  postLedgerCellEdit,
  postUndoAdjVoucher,
  postUndoManualLedgerRow,
} from '../lib/api.ts';
import {
  GRAFINO_AGRO_BRAND,
  GrafinoAgroFooterLine,
  formatGrafinoFooter,
} from '../lib/branding.tsx';
import { computeEntityTotals, fmt, formatDrCr, formatUrduDrCr, generateIdempotencyKey } from '../lib/format.ts';
import type { Account, LedgerRow, PartnerLedgerResponse } from '../types/domain.ts';

interface EditableCellValues {
  date: string;
  policy: string;
  prNo: string;
  remarks: string;
  debit: number;
  credit: number;
}

type LedgerHistoryEntry =
  | {
      kind: 'cell_edit';
      accountId: string;
      voucherNo: string;
      txId?: string;
      txItemId?: string | null;
      entryKind?: 'tx' | 'item' | 'counter';
      before: EditableCellValues;
      after: EditableCellValues;
      summary: string;
    }
  | {
      kind: 'adj_voucher';
      accountId: string;
      voucherNo: string;
      refVoucherNo: string;
      amount: number;
      direction: 'debit' | 'credit';
      reason: string;
      policy?: string;
      adjustmentType?: 'standard' | 'discount';
      discountMode?: 'fixed' | 'percent';
      discountValue?: number;
      baseAmount?: number;
      summary: string;
    }
  | {
      kind: 'manual_row';
      accountId: string;
      voucherNo: string;
      date: string;
      policy: string;
      refVoucherNo: string;
      prNo: string;
      remarks: string;
      product: string;
      qty: number;
      rate: number;
      debit: number;
      credit: number;
      summary: string;
    };

interface DiffItem {
  field: string;
  label: string;
  oldDisplay: string;
  newDisplay: string;
}

function round2(n: number): number {
  return Math.round((Number(n || 0) + Number.EPSILON) * 100) / 100;
}

interface LedgerViewProps {
  companyName: string;
  shopName?: string;
  shopTagline?: string;
  shopAddress?: string;
  shopPhone?: string;
  shopNtn?: string;
  shopLogoDataUrl?: string;
  receiptFooter?: string;
  accounts: Account[];
  initialAccountId?: string;
  initialFrom?: string;
  initialTo?: string;
  onOpenMenu: () => void;
  onBackPos: () => void;
  onWhatsApp: (phone: string | undefined, message: string, title?: string) => void;
  onNotify?: (msg: string, tone?: 'success' | 'warning' | 'error' | 'info') => void;
  onReverseVoucher?: (
    payload: {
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
    },
    idempotencyKey: string,
    label: string
  ) => Promise<{ voucherNo: string } | void>;
  onLedgerChanged?: () => Promise<void> | void;
}

export function LedgerView({
  companyName,
  shopName,
  shopTagline,
  shopAddress,
  shopPhone,
  shopNtn,
  shopLogoDataUrl,
  receiptFooter,
  accounts,
  initialAccountId,
  initialFrom = '2026-01-01',
  initialTo = '2026-12-31',
  onOpenMenu,
  onBackPos,
  onWhatsApp,
  onNotify,
  onReverseVoucher,
  onLedgerChanged,
}: LedgerViewProps) {
  const selectable = useMemo(() => accounts.filter((a) => !a.isSystem), [accounts]);
  const [searchQ, setSearchQ] = useState('');
  const [typeFilter, setTypeFilter] = useState<'All' | 'Customer' | 'Supplier' | 'Banking' | 'Cash' | 'Other'>('All');
  const [areaFilter, setAreaFilter] = useState('ALL');

  const uniqueAreas = useMemo(
    () => Array.from(new Set(selectable.map((a) => a.area).filter(Boolean))).sort(),
    [selectable]
  );

  const filteredAccounts = useMemo(() => {
    const q = searchQ.trim().toLowerCase();
    return selectable.filter((a) => {
      if (typeFilter !== 'All') {
        const roles = a.roles?.length ? a.roles : [a.category === 'Bank' ? 'Banking' : a.category];
        if (!roles.includes(typeFilter as never)) return false;
      }
      if (areaFilter !== 'ALL' && a.area !== areaFilter) return false;
      if (q && !`${a.name} ${a.code} ${a.area} ${a.phone} ${a.guarantor}`.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [selectable, searchQ, typeFilter, areaFilter]);

  const [accountId, setAccountId] = useState(initialAccountId || selectable[0]?.id || '');
  const [from, setFrom] = useState(initialFrom);
  const [to, setTo] = useState(initialTo);
  const [ledger, setLedger] = useState<PartnerLedgerResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const summaryTotals = useMemo(() => computeEntityTotals(selectable), [selectable]);

  // Reversal / Adjustment modal (supports Standard & Discount Adjustment: Fixed PKR / %)
  const [revRow, setRevRow] = useState<LedgerRow | null>(null);
  const [revType, setRevType] = useState<'standard' | 'discount'>('standard');
  const [revSide, setRevSide] = useState<'debit' | 'credit'>('credit');
  const [revDiscMode, setRevDiscMode] = useState<'fixed' | 'percent'>('fixed');
  const [revBaseAmount, setRevBaseAmount] = useState('0');
  const [revAmount, setRevAmount] = useState('');
  const [revDiscPct, setRevDiscPct] = useState('');
  const [revReason, setRevReason] = useState('');
  const [revBusy, setRevBusy] = useState(false);

  // Manual Edit Cell mode + Confirmation Diff modal
  const [editingRowIdx, setEditingRowIdx] = useState<number | null>(null);
  const [editDraft, setEditDraft] = useState<{
    date: string;
    policy: string;
    prNo: string;
    remarks: string;
    debit: string;
    credit: string;
  } | null>(null);
  const [pendingCellEdit, setPendingCellEdit] = useState<{
    row: LedgerRow;
    before: EditableCellValues;
    after: EditableCellValues;
    diffs: DiffItem[];
  } | null>(null);
  const [editReason, setEditReason] = useState('');
  const [editBusy, setEditBusy] = useState(false);

  // Per-session Undo / Redo stacks
  const [undoStack, setUndoStack] = useState<LedgerHistoryEntry[]>([]);
  const [redoStack, setRedoStack] = useState<LedgerHistoryEntry[]>([]);
  const [historyBusy, setHistoryBusy] = useState(false);

  // Manual Add Row state (+ Add Row)
  const [addingRow, setAddingRow] = useState(false);
  const [newRowDraft, setNewRowDraft] = useState<{
    voucherNo: string;
    date: string;
    policy: string;
    refVoucherNo: string;
    prNo: string;
    remarks: string;
    product: string;
    qty: string;
    rate: string;
    debit: string;
    credit: string;
  }>({
    voucherNo: '',
    date: initialTo,
    policy: 'MANUAL',
    refVoucherNo: '',
    prNo: '',
    remarks: '',
    product: '',
    qty: '',
    rate: '',
    debit: '',
    credit: '',
  });
  const [pendingNewRow, setPendingNewRow] = useState<{
    voucherNo: string;
    date: string;
    policy: string;
    refVoucherNo: string;
    prNo: string;
    remarks: string;
    product: string;
    qty: number;
    rate: number;
    debit: number;
    credit: number;
  } | null>(null);
  const [newRowReason, setNewRowReason] = useState('');
  const [newRowBusy, setNewRowBusy] = useState(false);

  useEffect(() => {
    if (initialAccountId) setAccountId(initialAccountId);
  }, [initialAccountId]);

  useEffect(() => {
    setFrom(initialFrom);
  }, [initialFrom]);

  useEffect(() => {
    setTo(initialTo);
  }, [initialTo]);

  const loadLedger = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await fetchKhataLedger(accountId, from, to);
      setLedger(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load ledger.');
    } finally {
      setLoading(false);
    }
  }, [accountId, from, to]);

  useEffect(() => {
    setEditingRowIdx(null);
    setEditDraft(null);
    loadLedger();
  }, [loadLedger]);

  function openReversal(row: LedgerRow) {
    const origAmt = row.debit > 0 ? row.debit : row.credit || 0;
    setRevRow(row);
    setRevType('standard');
    setRevDiscMode('fixed');
    setRevBaseAmount(String(origAmt));
    setRevDiscPct('');
    if (row.debit > 0) {
      setRevSide('credit');
      setRevAmount(String(row.debit));
    } else {
      setRevSide('debit');
      setRevAmount(String(row.credit || 0));
    }
    setRevReason('');
  }

  const revBaseNum = Math.max(0, Number(revBaseAmount || 0));
  const revDiscPctNum = Math.min(100, Math.max(0, Number(revDiscPct || 0)));
  const computedAdjAmount = useMemo(() => {
    if (revType === 'discount' && revDiscMode === 'percent') {
      return round2((revBaseNum * revDiscPctNum) / 100);
    }
    return round2(Math.max(0, Number(revAmount || 0)));
  }, [revType, revDiscMode, revBaseNum, revDiscPctNum, revAmount]);

  const revProjectedClosing = useMemo(() => {
    if (!ledger) return 0;
    return round2(ledger.closingBalance + (revSide === 'debit' ? computedAdjAmount : -computedAdjAmount));
  }, [ledger, revSide, computedAdjAmount]);

  async function handlePostReversal(e: React.FormEvent) {
    e.preventDefault();
    if (!revRow || !ledger || !onReverseVoucher) return;
    if (revType === 'discount' && revDiscMode === 'percent') {
      if (revBaseNum <= 0) {
        onNotify?.('Base amount must be greater than 0 for percentage discount.', 'warning');
        return;
      }
      if (revDiscPctNum <= 0 || revDiscPctNum > 100) {
        onNotify?.('Enter a discount percentage between 0.01% and 100%.', 'warning');
        return;
      }
    }
    const amt = computedAdjAmount;
    if (amt <= 0) {
      onNotify?.('Enter a valid adjustment / discount amount greater than 0.', 'warning');
      return;
    }
    if (revReason.trim().length < 3) {
      onNotify?.('Enter a reason (min 3 characters) for the audit trail.', 'warning');
      return;
    }
    setRevBusy(true);
    try {
      const payload = {
        refVoucherNo: revRow.voucherNo,
        accountId: ledger.account.id,
        amount: amt,
        direction: revSide,
        reason: revReason.trim(),
        policy: revType === 'discount' ? 'DISC-ADJ' : revRow.policy || undefined,
        adjustmentType: revType,
        ...(revType === 'discount'
          ? {
              discountMode: revDiscMode,
              discountValue: revDiscMode === 'percent' ? revDiscPctNum : amt,
              baseAmount: revBaseNum > 0 ? revBaseNum : undefined,
            }
          : {}),
      };
      const label =
        revType === 'discount'
          ? `Discount Adj ${revRow.voucherNo} · Rs. ${fmt(amt)}`
          : `Reverse ${revRow.voucherNo} · Rs. ${fmt(amt)}`;
      const res = await onReverseVoucher(payload, generateIdempotencyKey('rev'), label);
      if (res && res.voucherNo) {
        setUndoStack((prev) => [
          ...prev,
          {
            kind: 'adj_voucher',
            accountId: ledger.account.id,
            voucherNo: res.voucherNo,
            refVoucherNo: revRow.voucherNo,
            amount: amt,
            direction: revSide,
            reason: revReason.trim(),
            policy: payload.policy,
            adjustmentType: revType,
            discountMode: revType === 'discount' ? revDiscMode : undefined,
            discountValue: revType === 'discount' ? (revDiscMode === 'percent' ? revDiscPctNum : amt) : undefined,
            baseAmount: revType === 'discount' && revBaseNum > 0 ? revBaseNum : undefined,
            summary: label,
          },
        ]);
        setRedoStack([]);
      }
      setRevRow(null);
      await loadLedger();
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : 'Adjustment failed.', 'error');
    } finally {
      setRevBusy(false);
    }
  }

  function startEditCell(row: LedgerRow, idx: number) {
    setEditingRowIdx(idx);
    setEditDraft({
      date: row.date || '',
      policy: row.policy || '',
      prNo: row.prNo || '',
      remarks: row.remarks || '',
      debit: String(row.debit || 0),
      credit: String(row.credit || 0),
    });
  }

  function cancelEditCell() {
    setEditingRowIdx(null);
    setEditDraft(null);
  }

  function requestSaveEditCell(row: LedgerRow) {
    if (!editDraft) return;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(editDraft.date.trim())) {
      onNotify?.('Date must be in YYYY-MM-DD format.', 'warning');
      return;
    }
    const nextDebit = round2(Math.max(0, Number(editDraft.debit || 0)));
    const nextCredit = round2(Math.max(0, Number(editDraft.credit || 0)));
    if (!Number.isFinite(nextDebit) || !Number.isFinite(nextCredit)) {
      onNotify?.('Enter valid numeric Debit / Credit values.', 'warning');
      return;
    }

    const before: EditableCellValues = {
      date: row.date || '',
      policy: row.policy || '',
      prNo: row.prNo || '',
      remarks: row.remarks || '',
      debit: round2(row.debit || 0),
      credit: round2(row.credit || 0),
    };
    const after: EditableCellValues = {
      date: editDraft.date.trim(),
      policy: editDraft.policy.trim(),
      prNo: editDraft.prNo.trim(),
      remarks: editDraft.remarks.trim(),
      debit: nextDebit,
      credit: nextCredit,
    };

    const diffs: DiffItem[] = [];
    if (before.date !== after.date) {
      diffs.push({ field: 'date', label: 'Date', oldDisplay: before.date || '(empty)', newDisplay: after.date || '(empty)' });
    }
    if (before.policy !== after.policy) {
      diffs.push({ field: 'policy', label: 'Policy', oldDisplay: before.policy || '(empty)', newDisplay: after.policy || '(empty)' });
    }
    if (before.prNo !== after.prNo) {
      diffs.push({ field: 'prNo', label: 'PR No', oldDisplay: before.prNo || '(empty)', newDisplay: after.prNo || '(empty)' });
    }
    if (before.remarks !== after.remarks) {
      diffs.push({ field: 'remarks', label: 'Remarks', oldDisplay: before.remarks || '(empty)', newDisplay: after.remarks || '(empty)' });
    }
    if (Math.abs(before.debit - after.debit) >= 0.01) {
      diffs.push({ field: 'debit', label: 'Debit', oldDisplay: `Rs. ${fmt(before.debit)}`, newDisplay: `Rs. ${fmt(after.debit)}` });
    }
    if (Math.abs(before.credit - after.credit) >= 0.01) {
      diffs.push({ field: 'credit', label: 'Credit', oldDisplay: `Rs. ${fmt(before.credit)}`, newDisplay: `Rs. ${fmt(after.credit)}` });
    }

    if (!diffs.length) {
      onNotify?.('No changes detected on this row.', 'info');
      cancelEditCell();
      return;
    }

    setEditReason('');
    setPendingCellEdit({ row, before, after, diffs });
  }

  async function confirmCellEdit() {
    if (!pendingCellEdit || !ledger) return;
    const { row, before, after } = pendingCellEdit;
    setEditBusy(true);
    try {
      const res = await postLedgerCellEdit({
        accountId: ledger.account.id,
        voucherNo: row.voucherNo,
        txId: row.txId,
        txItemId: row.txItemId,
        entryKind: row.entryKind,
        date: after.date,
        policy: after.policy,
        prNo: after.prNo,
        remarks: after.remarks,
        debit: after.debit,
        credit: after.credit,
        reason: editReason.trim() || undefined,
        auditAction: 'LedgerCellEdit',
      });
      setUndoStack((prev) => [
        ...prev,
        {
          kind: 'cell_edit',
          accountId: ledger.account.id,
          voucherNo: res.voucherNo,
          txId: res.txId,
          txItemId: res.txItemId,
          entryKind: res.entryKind,
          before: res.before,
          after: res.after,
          summary: `Edit ${res.voucherNo} (${pendingCellEdit.diffs.map((d) => d.label).join(', ')})`,
        },
      ]);
      setRedoStack([]);
      setPendingCellEdit(null);
      cancelEditCell();
      await loadLedger();
      await onLedgerChanged?.();
      onNotify?.(`Updated ${row.voucherNo} and recorded audit log.`);
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : 'Failed to update ledger cell.', 'error');
    } finally {
      setEditBusy(false);
    }
  }

  function openAddRow() {
    cancelEditCell();
    setAddingRow(true);
    setNewRowDraft({
      voucherNo: '',
      date: to || new Date().toISOString().slice(0, 10),
      policy: 'MANUAL',
      refVoucherNo: '',
      prNo: '',
      remarks: '',
      product: '',
      qty: '',
      rate: '',
      debit: '',
      credit: '',
    });
  }

  function cancelAddRow() {
    setAddingRow(false);
    setPendingNewRow(null);
    setNewRowReason('');
  }

  function requestSaveNewRow() {
    const cleanDate = newRowDraft.date.trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(cleanDate)) {
      onNotify?.('Date must be in YYYY-MM-DD format.', 'warning');
      return;
    }
    const qty = round2(Math.max(0, Number(newRowDraft.qty || 0)));
    const rate = round2(Math.max(0, Number(newRowDraft.rate || 0)));
    const autoAmt = qty > 0 && rate > 0 ? round2(qty * rate) : 0;
    const rawDr = newRowDraft.debit.trim();
    const rawCr = newRowDraft.credit.trim();
    const debit = rawDr !== '' ? round2(Math.max(0, Number(rawDr))) : (rawCr === '' ? autoAmt : 0);
    const credit = rawCr !== '' ? round2(Math.max(0, Number(rawCr))) : 0;
    if (!Number.isFinite(debit) || !Number.isFinite(credit)) {
      onNotify?.('Enter valid numeric Debit / Credit values.', 'warning');
      return;
    }
    if (debit <= 0 && credit <= 0) {
      onNotify?.('Enter a Debit or Credit amount greater than 0.', 'warning');
      return;
    }
    setNewRowReason('');
    setPendingNewRow({
      voucherNo: newRowDraft.voucherNo.trim(),
      date: cleanDate,
      policy: newRowDraft.policy.trim() || 'MANUAL',
      refVoucherNo: newRowDraft.refVoucherNo.trim(),
      prNo: newRowDraft.prNo.trim(),
      remarks: newRowDraft.remarks.trim() || 'Manual Ledger Entry',
      product: newRowDraft.product.trim(),
      qty,
      rate,
      debit,
      credit,
    });
  }

  async function confirmAddNewRow() {
    if (!pendingNewRow || !ledger) return;
    setNewRowBusy(true);
    try {
      const res = await postAddManualLedgerRow({
        accountId: ledger.account.id,
        date: pendingNewRow.date,
        voucherNo: pendingNewRow.voucherNo || undefined,
        refVoucherNo: pendingNewRow.refVoucherNo || undefined,
        policy: pendingNewRow.policy,
        prNo: pendingNewRow.prNo || undefined,
        remarks: pendingNewRow.remarks,
        product: pendingNewRow.product || undefined,
        qty: pendingNewRow.qty > 0 ? pendingNewRow.qty : undefined,
        rate: pendingNewRow.rate > 0 ? pendingNewRow.rate : undefined,
        debit: pendingNewRow.debit,
        credit: pendingNewRow.credit,
        reason: newRowReason.trim() || undefined,
      });
      setUndoStack((prev) => [
        ...prev,
        {
          kind: 'manual_row',
          accountId: ledger.account.id,
          voucherNo: res.voucherNo,
          date: res.date,
          policy: res.policy,
          refVoucherNo: res.refVoucherNo,
          prNo: res.prNo,
          remarks: res.remarks,
          product: res.product,
          qty: res.qty,
          rate: res.rate,
          debit: res.debit,
          credit: res.credit,
          summary: `Add ${res.voucherNo} (Dr ${fmt(res.debit)} / Cr ${fmt(res.credit)})`,
        },
      ]);
      setRedoStack([]);
      cancelAddRow();
      await loadLedger();
      await onLedgerChanged?.();
      onNotify?.(`Added manual row ${res.voucherNo} and recorded audit log.`);
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : 'Failed to add manual row.', 'error');
    } finally {
      setNewRowBusy(false);
    }
  }

  async function handleUndo() {
    if (!undoStack.length || historyBusy) return;
    const entry = undoStack[undoStack.length - 1];
    setHistoryBusy(true);
    try {
      if (entry.kind === 'cell_edit') {
        await postLedgerCellEdit({
          accountId: entry.accountId,
          voucherNo: entry.voucherNo,
          txId: entry.txId,
          txItemId: entry.txItemId,
          entryKind: entry.entryKind,
          ...entry.before,
          reason: 'Session Undo',
          auditAction: 'LedgerCellEditUndo',
        });
      } else if (entry.kind === 'manual_row') {
        await postUndoManualLedgerRow({
          voucherNo: entry.voucherNo,
          accountId: entry.accountId,
          action: 'undo',
        });
      } else {
        await postUndoAdjVoucher({
          voucherNo: entry.voucherNo,
          accountId: entry.accountId,
          action: 'undo',
        });
      }
      setUndoStack((prev) => prev.slice(0, -1));
      setRedoStack((prev) => [...prev, entry]);
      cancelEditCell();
      await loadLedger();
      await onLedgerChanged?.();
      onNotify?.(`Undid: ${entry.summary}`);
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : 'Undo failed.', 'error');
    } finally {
      setHistoryBusy(false);
    }
  }

  async function handleRedo() {
    if (!redoStack.length || historyBusy) return;
    const entry = redoStack[redoStack.length - 1];
    setHistoryBusy(true);
    try {
      if (entry.kind === 'cell_edit') {
        await postLedgerCellEdit({
          accountId: entry.accountId,
          voucherNo: entry.voucherNo,
          txId: entry.txId,
          txItemId: entry.txItemId,
          entryKind: entry.entryKind,
          ...entry.after,
          reason: 'Session Redo',
          auditAction: 'LedgerCellEditRedo',
        });
      } else if (entry.kind === 'manual_row') {
        await postUndoManualLedgerRow({
          voucherNo: entry.voucherNo,
          accountId: entry.accountId,
          action: 'redo',
          restoreData: {
            accountId: entry.accountId,
            date: entry.date,
            voucherNo: entry.voucherNo,
            refVoucherNo: entry.refVoucherNo || undefined,
            policy: entry.policy,
            prNo: entry.prNo || undefined,
            remarks: entry.remarks,
            product: entry.product !== '-' ? entry.product : undefined,
            qty: entry.qty > 0 ? entry.qty : undefined,
            rate: entry.rate > 0 ? entry.rate : undefined,
            debit: entry.debit,
            credit: entry.credit,
          },
        });
      } else {
        await postUndoAdjVoucher({
          voucherNo: entry.voucherNo,
          accountId: entry.accountId,
          action: 'redo',
          restoreData: {
            refVoucherNo: entry.refVoucherNo,
            amount: entry.amount,
            direction: entry.direction,
            reason: entry.reason,
            policy: entry.policy,
            adjustmentType: entry.adjustmentType,
            discountMode: entry.discountMode,
            discountValue: entry.discountValue,
            baseAmount: entry.baseAmount,
          },
        });
      }
      setRedoStack((prev) => prev.slice(0, -1));
      setUndoStack((prev) => [...prev, entry]);
      cancelEditCell();
      await loadLedger();
      await onLedgerChanged?.();
      onNotify?.(`Redid: ${entry.summary}`);
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : 'Redo failed.', 'error');
    } finally {
      setHistoryBusy(false);
    }
  }

  function handleDownloadPdf() {
    if (!ledger) return;
    const doc = new jsPDF({ orientation: 'landscape', unit: 'pt', format: 'a4' });
    let textX = 36;
    if (shopLogoDataUrl && /^data:image\/(png|jpeg|jpg);base64,/i.test(shopLogoDataUrl)) {
      try {
        const fmtType = /jpeg|jpg/i.test(shopLogoDataUrl) ? 'JPEG' : 'PNG';
        doc.addImage(shopLogoDataUrl, fmtType, 36, 22, 42, 42);
        textX = 88;
      } catch {
        // Skip unsupported image payload safely
      }
    }
    doc.setTextColor(15, 23, 42);
    doc.setFontSize(14);
    doc.text(`${shopName || companyName} | General / Partner Ledger`, textX, 36);
    doc.setFontSize(9);
    doc.setTextColor(71, 85, 105);
    const metaParts = [companyName, shopTagline, shopAddress, shopPhone ? `Ph: ${shopPhone}` : '', shopNtn ? `NTN: ${shopNtn}` : ''].filter(Boolean);
    doc.text(
      metaParts.length
        ? metaParts.join('  ·  ')
        : `Account: ${ledger.account.name} (${ledger.account.code})  |  Roles: ${(ledger.account.roles || [ledger.account.category]).join(', ')}  |  Area: ${ledger.account.area}`,
      textX,
      50
    );
    doc.text(
      `Account: ${ledger.account.name} (${ledger.account.code})  |  Period: ${from} to ${to}  |  Opening: Rs. ${formatDrCr(ledger.openingBalance)}  |  Closing: Rs. ${formatDrCr(ledger.closingBalance)}`,
      textX,
      64
    );

    const bodyRows = [
      ['-', from, '-', '-', '-', 'Opening Balance', '-', '', '', '', '', '', '', formatDrCr(ledger.openingBalance)],
      ...ledger.rows.map((r) => [
        r.voucherNo,
        r.date,
        r.policy || '-',
        r.refVoucherNo || r.refPolicy || '-',
        r.prNo || '-',
        r.remarks || '-',
        r.product || '-',
        r.qty ? String(r.qty) : '-',
        r.rate ? fmt(r.rate) : '-',
        r.discPct ? `${r.discPct}%` : '-',
        r.discAmount ? fmt(r.discAmount) : '-',
        r.debit ? fmt(r.debit) : '-',
        r.credit ? fmt(r.credit) : '-',
        formatDrCr(r.balance),
      ]),
      [
        'TOTAL',
        '',
        '',
        '',
        '',
        'Period Totals & Closing',
        '',
        '',
        '',
        '',
        '',
        fmt(ledger.periodDebit),
        fmt(ledger.periodCredit),
        formatDrCr(ledger.closingBalance),
      ],
    ];

    const footerText = formatGrafinoFooter(receiptFooter);
    autoTable(doc, {
      startY: 78,
      margin: { left: 28, right: 28, bottom: 34 },
      styles: { fontSize: 7, cellPadding: 3 },
      headStyles: { fillColor: [6, 95, 70] },
      columnStyles: {
        7: { halign: 'right' },
        8: { halign: 'right' },
        9: { halign: 'right' },
        10: { halign: 'right' },
        11: { halign: 'right' },
        12: { halign: 'right' },
        13: { halign: 'right', fontStyle: 'bold' },
      },
      head: [['Voucher', 'Date', 'Policy', 'Ref', 'PR', 'Remarks', 'Product', 'Qty', 'Rate', 'D%', 'Disc', 'Debit', 'Credit', 'Balance']],
      body: bodyRows,
      didDrawPage: (data) => {
        const pageWidth = doc.internal.pageSize.getWidth();
        const pageHeight = doc.internal.pageSize.getHeight();
        if (data.pageNumber > 1) {
          doc.setFontSize(8);
          doc.setTextColor(71, 85, 105);
          doc.text(`${shopName || companyName} — ${ledger.account.name}`, 28, 22);
        }
        doc.setFontSize(8);
        doc.setTextColor(100);
        doc.text(footerText, 28, pageHeight - 16);
        doc.text(`Page ${data.pageNumber}`, pageWidth - 58, pageHeight - 16);
      },
    });

    const safeName = ledger.account.name.replace(/[^a-zA-Z0-9]+/g, '_');
    doc.save(`Ledger_${safeName}_${from}_${to}.pdf`);
    onNotify?.('Ledger PDF downloaded.');
  }

  return (
    <div className="h-full overflow-y-auto bg-slate-50 print-area">
      <header className="no-print bg-white border-b border-slate-200 px-5 py-3 space-y-2.5 sticky top-0 z-10">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={onOpenMenu}
              className="p-2 rounded-lg border border-slate-200 hover:bg-slate-50 text-slate-700"
              aria-label="Open menu"
            >
              <Menu className="w-4 h-4" />
            </button>
            <div>
              <h1 className="text-base font-bold text-slate-900">General / Partner Ledger (15-Col)</h1>
              <p className="text-[11px] text-slate-500">
                Unified statement across Customers, Suppliers, Banks, Cash &amp; Other entities
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={!ledger || addingRow}
              onClick={openAddRow}
              className="px-2.5 py-2 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold flex items-center gap-1 whitespace-nowrap disabled:opacity-50"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Add Row</span>
            </button>
            <button
              type="button"
              disabled={!undoStack.length || historyBusy}
              onClick={handleUndo}
              title={undoStack.length ? `Undo: ${undoStack[undoStack.length - 1].summary}` : 'Nothing to undo'}
              className="px-2.5 py-2 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-slate-800 text-xs font-semibold flex items-center gap-1 whitespace-nowrap disabled:opacity-45"
            >
              <Undo2 className="w-3.5 h-3.5" />
              <span>Undo{undoStack.length ? ` (${undoStack.length})` : ''}</span>
            </button>
            <button
              type="button"
              disabled={!redoStack.length || historyBusy}
              onClick={handleRedo}
              title={redoStack.length ? `Redo: ${redoStack[redoStack.length - 1].summary}` : 'Nothing to redo'}
              className="px-2.5 py-2 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-slate-800 text-xs font-semibold flex items-center gap-1 whitespace-nowrap disabled:opacity-45"
            >
              <Redo2 className="w-3.5 h-3.5" />
              <span>Redo{redoStack.length ? ` (${redoStack.length})` : ''}</span>
            </button>
            <button
              type="button"
              disabled={!ledger}
              onClick={() => {
                if (!ledger) return;
                onWhatsApp(
                  ledger.account.phone,
                  `Ledger Statement: ${ledger.account.name}\nPeriod: ${from} to ${to}\nClosing Balance: Rs. ${formatUrduDrCr(ledger.closingBalance)}\n\n${GRAFINO_AGRO_BRAND.sentVia}`,
                  'Partner Ledger: 1-Click WhatsApp'
                );
              }}
              className="px-3 py-2 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap disabled:opacity-60"
            >
              <MessageCircle className="w-3.5 h-3.5" />
              <span>WhatsApp</span>
            </button>
            <button
              type="button"
              disabled={!ledger}
              onClick={handleDownloadPdf}
              className="px-3 py-2 rounded-lg bg-indigo-700 hover:bg-indigo-800 text-white text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap disabled:opacity-60"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Download PDF</span>
            </button>
            <button
              type="button"
              onClick={() => window.print()}
              className="px-3 py-2 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap"
            >
              <Printer className="w-3.5 h-3.5" />
              <span>Print A4</span>
            </button>
            <button
              type="button"
              onClick={onBackPos}
              className="px-3 py-2 rounded-lg bg-slate-200 hover:bg-slate-300 text-slate-800 text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>POS</span>
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-end gap-2">
          <div>
            <label className="block text-[10px] font-semibold text-slate-500 mb-0.5">Search Account</label>
            <input
              type="text"
              value={searchQ}
              onChange={(e) => setSearchQ(e.target.value)}
              placeholder="Name, code, phone..."
              className="px-2.5 py-1.5 border border-slate-300 rounded-lg text-xs w-44"
            />
          </div>
          <div>
            <label className="block text-[10px] font-semibold text-slate-500 mb-0.5">Type</label>
            <select
              value={typeFilter}
              onChange={(e) => setTypeFilter(e.target.value as typeof typeFilter)}
              className="px-2.5 py-1.5 border border-slate-300 rounded-lg text-xs bg-white"
            >
              <option value="All">All Types</option>
              <option value="Customer">Customer</option>
              <option value="Supplier">Supplier</option>
              <option value="Banking">Banking</option>
              <option value="Cash">Cash</option>
              <option value="Other">Other</option>
            </select>
          </div>
          <div>
            <label className="block text-[10px] font-semibold text-slate-500 mb-0.5">City / Area</label>
            <select
              value={areaFilter}
              onChange={(e) => setAreaFilter(e.target.value)}
              className="px-2.5 py-1.5 border border-slate-300 rounded-lg text-xs bg-white"
            >
              <option value="ALL">All Areas</option>
              {uniqueAreas.map((area) => (
                <option key={area} value={area}>
                  {area}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-[10px] font-semibold text-slate-500 mb-0.5">Account ({filteredAccounts.length})</label>
            <select
              value={accountId}
              onChange={(e) => setAccountId(e.target.value)}
              className="px-2.5 py-1.5 border border-slate-300 rounded-lg text-xs bg-white min-w-[230px]"
            >
              {filteredAccounts.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name} ({(a.roles || [a.category]).join('/')})
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-[10px] font-semibold text-slate-500 mb-0.5">From</label>
            <input
              type="date"
              value={from}
              onChange={(e) => setFrom(e.target.value)}
              className="px-2.5 py-1.5 border border-slate-300 rounded-lg text-xs"
            />
          </div>
          <div>
            <label className="block text-[10px] font-semibold text-slate-500 mb-0.5">To</label>
            <input
              type="date"
              value={to}
              onChange={(e) => setTo(e.target.value)}
              className="px-2.5 py-1.5 border border-slate-300 rounded-lg text-xs"
            />
          </div>
        </div>
      </header>

      <div className="p-5 max-w-[1440px] mx-auto space-y-3">
        <div className="no-print grid grid-cols-2 md:grid-cols-4 gap-3">
          <div className="bg-white border border-slate-200 rounded-xl px-4 py-2.5">
            <div className="text-[11px] text-slate-500">Receivables (Udhar)</div>
            <div className="text-sm font-bold text-amber-700 tabular-nums">Rs. {fmt(summaryTotals.receivable)}</div>
          </div>
          <div className="bg-white border border-slate-200 rounded-xl px-4 py-2.5">
            <div className="text-[11px] text-slate-500">Payables (Suppliers)</div>
            <div className="text-sm font-bold text-rose-700 tabular-nums">Rs. {fmt(summaryTotals.payable)}</div>
          </div>
          <div className="bg-white border border-slate-200 rounded-xl px-4 py-2.5">
            <div className="text-[11px] text-slate-500">Cash in Hand (Cumulative)</div>
            <div className="text-sm font-bold text-emerald-800 tabular-nums">Rs. {fmt(summaryTotals.cashInHand)}</div>
          </div>
          <div className="bg-white border border-slate-200 rounded-xl px-4 py-2.5">
            <div className="text-[11px] text-slate-500">Total Bank Balance</div>
            <div className="text-sm font-bold text-slate-900 tabular-nums">Rs. {fmt(summaryTotals.bankBalance)}</div>
          </div>
        </div>
        {loading && <div className="bg-white h-64 rounded-xl border border-slate-200 animate-pulse" />}
        {!loading && error && (
          <div className="p-4 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs font-medium">
            {error}
          </div>
        )}

        {!loading && ledger && ledger.isOverdue && (
          <div className="no-print p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-900 text-xs flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-rose-700 shrink-0" />
            <span>
              <strong>Overdue Promise Date:</strong> {ledger.overdueDays} day(s) past{' '}
              <span className="font-mono">{ledger.earliestOverduePromise}</span>.
            </span>
          </div>
        )}

        {!loading && ledger && (
          <div className="bg-white p-5 rounded-xl border border-slate-200">
            <div className="flex flex-wrap items-start justify-between gap-3 text-xs pb-3 mb-3 border-b border-slate-200">
              <div className="flex items-start gap-3">
                {shopLogoDataUrl && (
                  <img
                    src={shopLogoDataUrl}
                    alt="Shop logo"
                    className="w-11 h-11 rounded-lg object-contain border border-slate-200 bg-white p-0.5 shrink-0"
                  />
                )}
                <div className="space-y-1">
                  <div>
                    <strong>{shopName || companyName}</strong>
                    {shopTagline ? <span className="ml-2 text-[11px] text-slate-500">{shopTagline}</span> : null}
                  </div>
                  {(shopAddress || shopPhone || shopNtn) && (
                    <div className="text-[11px] text-slate-500">
                      {[shopAddress, shopPhone ? `Ph: ${shopPhone}` : '', shopNtn ? `NTN/STRN: ${shopNtn}` : ''].filter(Boolean).join(' · ')}
                    </div>
                  )}
                  <div>
                    <strong>Company:</strong> {companyName}
                    <span className="mx-2 text-slate-300">|</span>
                    <strong>Partner:</strong> {ledger.account.name}{' '}
                    <span className="font-mono text-slate-500">({ledger.account.code})</span>
                  </div>
                  <div className="text-[11px] text-slate-600">
                    <strong>Type:</strong> {ledger.account.category}
                    <span className="mx-2 text-slate-300">·</span>
                    <strong>Area:</strong> {ledger.account.area}
                  <span className="mx-2 text-slate-300">·</span>
                  <strong>Guarantor (C/o):</strong> {ledger.account.guarantor || '-'}
                  <span className="mx-2 text-slate-300">·</span>
                  <strong>Last Tally:</strong> <span className="font-mono">{ledger.account.lastTally}</span>
                  <span className="mx-2 text-slate-300">·</span>
                  <strong>Credit Limit:</strong>{' '}
                  <span className="tabular-nums">Rs. {fmt(ledger.account.limitAmount)}</span>
                </div>
                </div>
              </div>
              <div className="flex items-center gap-3">
                <span className="tabular-nums">
                  <strong>Closing:</strong> Rs. {formatDrCr(ledger.closingBalance)}
                </span>
                {ledger.consistent && (
                  <span className="no-print text-emerald-700 font-semibold inline-flex items-center gap-1">
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    <span>Matches Trial</span>
                  </span>
                )}
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full min-w-[960px] print:min-w-0 text-[11px] border border-slate-200 print-table">
                <thead className="bg-slate-100 text-slate-700">
                  <tr>
                    <th className="p-1.5 border border-slate-200 text-left">Voucher</th>
                    <th className="p-1.5 border border-slate-200 text-left">Date</th>
                    <th className="p-1.5 border border-slate-200 text-left">Policy</th>
                    <th className="p-1.5 border border-slate-200 text-left">Ref</th>
                    <th className="p-1.5 border border-slate-200 text-left">PR</th>
                    <th className="p-1.5 border border-slate-200 text-left">Remarks</th>
                    <th className="p-1.5 border border-slate-200 text-left">Product</th>
                    <th className="p-1.5 border border-slate-200 text-right">Qty</th>
                    <th className="p-1.5 border border-slate-200 text-right">Rate</th>
                    <th className="p-1.5 border border-slate-200 text-right">D%</th>
                    <th className="p-1.5 border border-slate-200 text-right">Disc</th>
                    <th className="p-1.5 border border-slate-200 text-right">Tax</th>
                    <th className="p-1.5 border border-slate-200 text-right">Debit</th>
                    <th className="p-1.5 border border-slate-200 text-right">Credit</th>
                    <th className="p-1.5 border border-slate-200 text-right">Balance</th>
                    <th className="no-print p-1.5 border border-slate-200 text-center">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  <tr className="bg-slate-50/70 font-semibold">
                    <td className="p-1.5 border border-slate-200" colSpan={14}>
                      Opening Balance (before {from})
                    </td>
                    <td className="p-1.5 border border-slate-200 text-right tabular-nums whitespace-nowrap">
                      {formatDrCr(ledger.openingBalance)}
                    </td>
                    <td className="no-print p-1.5 border border-slate-200" />
                  </tr>
                  {ledger.rows.map((r, i) => {
                    const isEditing = editingRowIdx === i && editDraft !== null;
                    return (
                      <tr
                        key={`${r.voucherNo}-${i}`}
                        className={isEditing ? 'bg-amber-50/70' : 'hover:bg-slate-50'}
                      >
                        <td className="p-1.5 border border-slate-200 font-mono whitespace-nowrap">
                          <span className="inline-flex items-center gap-1">
                            {r.isLocked && (
                              <span title={r.lockedAt ? `Immutable · locked ${r.lockedAt}` : 'Immutable posted voucher'}>
                                <Lock className="w-3 h-3 text-slate-400 shrink-0" />
                              </span>
                            )}
                            <span>{r.voucherNo}</span>
                          </span>
                        </td>
                        <td className="p-1.5 border border-slate-200 whitespace-nowrap">
                          {isEditing ? (
                            <input
                              type="date"
                              value={editDraft.date}
                              onChange={(e) => setEditDraft({ ...editDraft, date: e.target.value })}
                              aria-label="Edit date"
                              className="px-1 py-0.5 border border-amber-500 rounded bg-white text-[11px] w-28"
                            />
                          ) : (
                            r.date
                          )}
                        </td>
                        <td className="p-1.5 border border-slate-200 whitespace-nowrap">
                          {isEditing ? (
                            <input
                              type="text"
                              value={editDraft.policy}
                              onChange={(e) => setEditDraft({ ...editDraft, policy: e.target.value })}
                              aria-label="Edit policy"
                              className="px-1 py-0.5 border border-amber-500 rounded bg-white text-[11px] w-24"
                            />
                          ) : (
                            r.policy
                          )}
                        </td>
                        <td className="p-1.5 border border-slate-200 font-mono text-slate-600">
                          {r.refVoucherNo || r.refPolicy || '-'}
                        </td>
                        <td className="p-1.5 border border-slate-200 font-mono">
                          {isEditing ? (
                            <input
                              type="text"
                              value={editDraft.prNo}
                              onChange={(e) => setEditDraft({ ...editDraft, prNo: e.target.value })}
                              aria-label="Edit PR number"
                              className="px-1 py-0.5 border border-amber-500 rounded bg-white text-[11px] w-16"
                            />
                          ) : (
                            r.prNo || '-'
                          )}
                        </td>
                        <td className="p-1.5 border border-slate-200">
                          {isEditing ? (
                            <input
                              type="text"
                              value={editDraft.remarks}
                              onChange={(e) => setEditDraft({ ...editDraft, remarks: e.target.value })}
                              aria-label="Edit remarks"
                              className="px-1 py-0.5 border border-amber-500 rounded bg-white text-[11px] w-44"
                            />
                          ) : (
                            r.remarks
                          )}
                        </td>
                        <td className="p-1.5 border border-slate-200">{r.product}</td>
                        <td className="p-1.5 border border-slate-200 text-right tabular-nums">
                          {r.qty || '-'}
                        </td>
                        <td className="p-1.5 border border-slate-200 text-right tabular-nums">
                          {r.rate ? fmt(r.rate) : '-'}
                        </td>
                        <td className="p-1.5 border border-slate-200 text-right tabular-nums">
                          {r.discPct || '-'}
                        </td>
                        <td className="p-1.5 border border-slate-200 text-right tabular-nums">
                          {r.discAmount ? fmt(r.discAmount) : '-'}
                        </td>
                        <td className="p-1.5 border border-slate-200 text-right tabular-nums">-</td>
                        <td className="p-1.5 border border-slate-200 text-right tabular-nums">
                          {isEditing ? (
                            <input
                              type="number"
                              min={0}
                              step="0.01"
                              value={editDraft.debit}
                              onChange={(e) => setEditDraft({ ...editDraft, debit: e.target.value })}
                              aria-label="Edit debit"
                              className="px-1 py-0.5 border border-amber-500 rounded bg-white text-[11px] text-right font-semibold tabular-nums w-20"
                            />
                          ) : r.debit ? (
                            fmt(r.debit)
                          ) : (
                            '-'
                          )}
                        </td>
                        <td className="p-1.5 border border-slate-200 text-right tabular-nums">
                          {isEditing ? (
                            <input
                              type="number"
                              min={0}
                              step="0.01"
                              value={editDraft.credit}
                              onChange={(e) => setEditDraft({ ...editDraft, credit: e.target.value })}
                              aria-label="Edit credit"
                              className="px-1 py-0.5 border border-amber-500 rounded bg-white text-[11px] text-right font-semibold tabular-nums w-20"
                            />
                          ) : r.credit ? (
                            fmt(r.credit)
                          ) : (
                            '-'
                          )}
                        </td>
                        <td className="p-1.5 border border-slate-200 text-right font-bold tabular-nums whitespace-nowrap">
                          {formatDrCr(r.balance)}
                        </td>
                        <td className="no-print p-1.5 border border-slate-200 text-center whitespace-nowrap">
                          {isEditing ? (
                            <div className="inline-flex items-center gap-1">
                              <button
                                type="button"
                                onClick={() => requestSaveEditCell(r)}
                                title="Review & Confirm Changes"
                                className="px-2 py-0.5 rounded bg-emerald-700 hover:bg-emerald-800 text-white text-[10px] font-semibold inline-flex items-center gap-0.5"
                              >
                                <Check className="w-2.5 h-2.5" />
                                <span>Save</span>
                              </button>
                              <button
                                type="button"
                                onClick={cancelEditCell}
                                title="Cancel Edit"
                                className="p-0.5 rounded border border-slate-300 bg-white hover:bg-slate-100 text-slate-600"
                              >
                                <X className="w-3 h-3" />
                              </button>
                            </div>
                          ) : (
                            <div className="inline-flex items-center gap-1">
                              <button
                                type="button"
                                onClick={() => startEditCell(r, i)}
                                title="Edit Cell (Debit, Credit, Date, Policy, PR, Remarks)"
                                className="px-1.5 py-0.5 rounded border border-amber-300 bg-amber-50 hover:bg-amber-100 text-[10px] font-semibold text-amber-900 inline-flex items-center gap-1"
                              >
                                <Pencil className="w-2.5 h-2.5" />
                                <span>Edit</span>
                              </button>
                              {onReverseVoucher && (
                                <button
                                  type="button"
                                  onClick={() => openReversal(r)}
                                  title="Post Reversal or Discount Adjustment Voucher"
                                  className="px-1.5 py-0.5 rounded border border-slate-300 bg-white hover:bg-slate-100 text-[10px] font-semibold text-slate-700 inline-flex items-center gap-1"
                                >
                                  <RotateCcw className="w-2.5 h-2.5" />
                                  <span>Adj</span>
                                </button>
                              )}
                            </div>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                  {addingRow && (
                    <tr className="bg-emerald-50/70">
                      <td className="p-1.5 border border-slate-200">
                        <input
                          type="text"
                          value={newRowDraft.voucherNo}
                          onChange={(e) => setNewRowDraft({ ...newRowDraft, voucherNo: e.target.value })}
                          placeholder="Auto MAN-..."
                          aria-label="New voucher or ref"
                          className="px-1 py-0.5 border border-emerald-500 rounded bg-white text-[11px] font-mono w-24"
                        />
                      </td>
                      <td className="p-1.5 border border-slate-200">
                        <input
                          type="date"
                          value={newRowDraft.date}
                          onChange={(e) => setNewRowDraft({ ...newRowDraft, date: e.target.value })}
                          aria-label="New row date"
                          className="px-1 py-0.5 border border-emerald-500 rounded bg-white text-[11px] w-28"
                        />
                      </td>
                      <td className="p-1.5 border border-slate-200">
                        <input
                          type="text"
                          value={newRowDraft.policy}
                          onChange={(e) => setNewRowDraft({ ...newRowDraft, policy: e.target.value })}
                          placeholder="MANUAL"
                          aria-label="New row policy"
                          className="px-1 py-0.5 border border-emerald-500 rounded bg-white text-[11px] w-20"
                        />
                      </td>
                      <td className="p-1.5 border border-slate-200">
                        <input
                          type="text"
                          value={newRowDraft.refVoucherNo}
                          onChange={(e) => setNewRowDraft({ ...newRowDraft, refVoucherNo: e.target.value })}
                          placeholder="Ref (opt)"
                          aria-label="New row reference"
                          className="px-1 py-0.5 border border-emerald-500 rounded bg-white text-[11px] font-mono w-20"
                        />
                      </td>
                      <td className="p-1.5 border border-slate-200">
                        <input
                          type="text"
                          value={newRowDraft.prNo}
                          onChange={(e) => setNewRowDraft({ ...newRowDraft, prNo: e.target.value })}
                          placeholder="PR"
                          aria-label="New row PR"
                          className="px-1 py-0.5 border border-emerald-500 rounded bg-white text-[11px] font-mono w-14"
                        />
                      </td>
                      <td className="p-1.5 border border-slate-200">
                        <input
                          type="text"
                          value={newRowDraft.remarks}
                          onChange={(e) => setNewRowDraft({ ...newRowDraft, remarks: e.target.value })}
                          placeholder="Remarks..."
                          aria-label="New row remarks"
                          className="px-1 py-0.5 border border-emerald-500 rounded bg-white text-[11px] w-40"
                        />
                      </td>
                      <td className="p-1.5 border border-slate-200">
                        <input
                          type="text"
                          value={newRowDraft.product}
                          onChange={(e) => setNewRowDraft({ ...newRowDraft, product: e.target.value })}
                          placeholder="Product (opt)"
                          aria-label="New row product"
                          className="px-1 py-0.5 border border-emerald-500 rounded bg-white text-[11px] w-28"
                        />
                      </td>
                      <td className="p-1.5 border border-slate-200">
                        <input
                          type="number"
                          min={0}
                          step="0.01"
                          value={newRowDraft.qty}
                          onChange={(e) => setNewRowDraft({ ...newRowDraft, qty: e.target.value })}
                          placeholder="Qty"
                          aria-label="New row qty"
                          className="px-1 py-0.5 border border-emerald-500 rounded bg-white text-[11px] text-right tabular-nums w-14"
                        />
                      </td>
                      <td className="p-1.5 border border-slate-200">
                        <input
                          type="number"
                          min={0}
                          step="0.01"
                          value={newRowDraft.rate}
                          onChange={(e) => setNewRowDraft({ ...newRowDraft, rate: e.target.value })}
                          placeholder="Rate"
                          aria-label="New row rate"
                          className="px-1 py-0.5 border border-emerald-500 rounded bg-white text-[11px] text-right tabular-nums w-16"
                        />
                      </td>
                      <td className="p-1.5 border border-slate-200 text-right text-slate-400">-</td>
                      <td className="p-1.5 border border-slate-200 text-right text-slate-400">-</td>
                      <td className="p-1.5 border border-slate-200 text-right text-slate-400">-</td>
                      <td className="p-1.5 border border-slate-200">
                        <input
                          type="number"
                          min={0}
                          step="0.01"
                          value={newRowDraft.debit}
                          onChange={(e) => setNewRowDraft({ ...newRowDraft, debit: e.target.value })}
                          placeholder="0"
                          aria-label="New row debit"
                          className="px-1 py-0.5 border border-emerald-500 rounded bg-white text-[11px] text-right font-semibold tabular-nums w-20"
                        />
                      </td>
                      <td className="p-1.5 border border-slate-200">
                        <input
                          type="number"
                          min={0}
                          step="0.01"
                          value={newRowDraft.credit}
                          onChange={(e) => setNewRowDraft({ ...newRowDraft, credit: e.target.value })}
                          placeholder="0"
                          aria-label="New row credit"
                          className="px-1 py-0.5 border border-emerald-500 rounded bg-white text-[11px] text-right font-semibold tabular-nums w-20"
                        />
                      </td>
                      <td className="p-1.5 border border-slate-200 text-right font-semibold tabular-nums text-emerald-800 whitespace-nowrap">
                        {formatDrCr(
                          round2(
                            ledger.closingBalance +
                              Number(newRowDraft.debit || 0) -
                              Number(newRowDraft.credit || 0)
                          )
                        )}
                      </td>
                      <td className="no-print p-1.5 border border-slate-200 text-center whitespace-nowrap">
                        <div className="inline-flex items-center gap-1">
                          <button
                            type="button"
                            onClick={requestSaveNewRow}
                            title="Review & Add Manual Row"
                            className="px-2 py-0.5 rounded bg-emerald-700 hover:bg-emerald-800 text-white text-[10px] font-semibold inline-flex items-center gap-0.5"
                          >
                            <Check className="w-2.5 h-2.5" />
                            <span>Save</span>
                          </button>
                          <button
                            type="button"
                            onClick={cancelAddRow}
                            title="Cancel New Row"
                            className="p-0.5 rounded border border-slate-300 bg-white hover:bg-slate-100 text-slate-600"
                          >
                            <X className="w-3 h-3" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  )}
                  {!ledger.rows.length && !addingRow && (
                    <tr>
                      <td colSpan={16} className="p-6 text-center text-slate-400">
                        No transactions in selected date range.
                      </td>
                    </tr>
                  )}
                  <tr className="bg-slate-100 font-bold">
                    <td className="p-1.5 border border-slate-200" colSpan={12}>
                      Period Totals &amp; Closing Balance
                    </td>
                    <td className="p-1.5 border border-slate-200 text-right tabular-nums">
                      {fmt(ledger.periodDebit)}
                    </td>
                    <td className="p-1.5 border border-slate-200 text-right tabular-nums">
                      {fmt(ledger.periodCredit)}
                    </td>
                    <td className="p-1.5 border border-slate-200 text-right tabular-nums whitespace-nowrap">
                      {formatDrCr(ledger.closingBalance)}
                    </td>
                    <td className="no-print p-1.5 border border-slate-200" />
                  </tr>
                </tbody>
              </table>
            </div>

            <GrafinoAgroFooterLine receiptFooter={receiptFooter} />

            {/* Urdu Balance Confirmation Sheet (prints on page 2 in A4 Landscape) */}
            <div className="print-break mt-8 pt-6 border-t-2 border-dashed border-slate-300" dir="rtl">
              <div className="text-center mb-4">
                <h2 className="urdu-font text-lg font-bold text-slate-900">
                  تصدیقی بیلنس شیٹ: {ledger.account.name}
                </h2>
                <p className="urdu-font text-xs text-slate-700">
                  عرصہ: {from} تا {to} · اختتامی بیلنس: روپے {Math.round(ledger.closingBalance) === 0 ? '0 (صفر)' : `${fmt(Math.abs(ledger.closingBalance))} (${ledger.closingBalance > 0 ? 'بنام' : 'جمع'})`}
                </p>
              </div>
              <GrafinoAgroFooterLine receiptFooter={receiptFooter} />
            </div>
          </div>
        )}
      </div>

      {/* Immutable Reversal / Adjustment Voucher Modal (with Adjust Discount: Fixed PKR & %) */}
      <Modal
        open={Boolean(revRow)}
        title={`Adjustment Voucher: ${revRow?.voucherNo || ''}`}
        onClose={() => setRevRow(null)}
        maxWidthClass="max-w-lg"
        footer={
          <>
            <button
              type="button"
              onClick={() => setRevRow(null)}
              className="px-3.5 py-1.5 rounded-lg border border-slate-200 bg-white text-xs font-medium"
            >
              Cancel
            </button>
            <button
              type="submit"
              form="rev-voucher-form"
              disabled={revBusy}
              className="px-4 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold disabled:opacity-60"
            >
              {revBusy
                ? 'Posting...'
                : revType === 'discount'
                  ? 'Post Discount Adjustment'
                  : 'Post Adjustment Voucher'}
            </button>
          </>
        }
      >
        <form id="rev-voucher-form" onSubmit={handlePostReversal} className="space-y-3">
          <div className="grid grid-cols-2 gap-1.5 p-1 bg-slate-100 rounded-lg text-[11px] font-semibold">
            <button
              type="button"
              onClick={() => setRevType('standard')}
              className={`py-1.5 rounded-md transition-colors ${
                revType === 'standard' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Standard Reversal / Adj
            </button>
            <button
              type="button"
              onClick={() => {
                setRevType('discount');
                setRevSide('credit');
                const orig = revRow ? (revRow.debit > 0 ? revRow.debit : revRow.credit || 0) : 0;
                if (revBaseNum <= 0 && orig > 0) setRevBaseAmount(String(orig));
                if (revDiscMode === 'fixed' && Number(revAmount) === orig) {
                  setRevAmount('');
                }
              }}
              className={`py-1.5 rounded-md transition-colors ${
                revType === 'discount' ? 'bg-emerald-700 text-white shadow-xs' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Adjust Discount
            </button>
          </div>

          <p className="text-[11px] text-slate-600 leading-relaxed">
            Creates a linked <span className="font-mono font-semibold">ADJ/...</span> voucher referencing{' '}
            <span className="font-mono font-semibold">{revRow?.voucherNo}</span>
            {revType === 'discount' ? ' (Policy: DISC-ADJ).' : '.'}
          </p>

          {revType === 'discount' && (
            <div className="space-y-2.5">
              <div className="grid grid-cols-2 gap-1.5 p-1 bg-emerald-50 border border-emerald-200 rounded-lg text-[11px] font-semibold">
                <button
                  type="button"
                  onClick={() => setRevDiscMode('fixed')}
                  className={`py-1.5 rounded-md transition-colors ${
                    revDiscMode === 'fixed' ? 'bg-emerald-700 text-white' : 'text-emerald-900 hover:bg-emerald-100'
                  }`}
                >
                  Fixed Amount (PKR)
                </button>
                <button
                  type="button"
                  onClick={() => setRevDiscMode('percent')}
                  className={`py-1.5 rounded-md transition-colors ${
                    revDiscMode === 'percent' ? 'bg-emerald-700 text-white' : 'text-emerald-900 hover:bg-emerald-100'
                  }`}
                >
                  Percentage (%)
                </button>
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                  Reference / Base Amount (PKR)
                </label>
                <input
                  type="number"
                  min={0}
                  step="0.01"
                  value={revBaseAmount}
                  onChange={(e) => setRevBaseAmount(e.target.value)}
                  className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg text-xs tabular-nums"
                />
              </div>
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-[11px] font-semibold text-slate-700 mb-1">Side</label>
              <select
                value={revSide}
                onChange={(e) => setRevSide(e.target.value as 'debit' | 'credit')}
                className="w-full px-2.5 py-2 border border-slate-300 rounded-lg text-xs bg-white"
              >
                <option value="credit">Credit (جمع / Reduce Dr)</option>
                <option value="debit">Debit (بنام / Reduce Cr)</option>
              </select>
            </div>
            {revType === 'discount' && revDiscMode === 'percent' ? (
              <div>
                <label className="block text-[11px] font-semibold text-slate-700 mb-1">Discount (%)</label>
                <input
                  type="number"
                  required
                  min={0.01}
                  max={100}
                  step="0.01"
                  value={revDiscPct}
                  onChange={(e) => setRevDiscPct(e.target.value)}
                  placeholder="e.g. 5"
                  className="w-full px-2.5 py-2 border border-emerald-500 bg-emerald-50/40 rounded-lg text-xs font-bold tabular-nums"
                />
              </div>
            ) : (
              <div>
                <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                  {revType === 'discount' ? 'Discount Amount (PKR)' : 'Amount (PKR)'}
                </label>
                <input
                  type="number"
                  required
                  min={0.01}
                  step="0.01"
                  value={revAmount}
                  onChange={(e) => setRevAmount(e.target.value)}
                  placeholder="e.g. 500"
                  className="w-full px-2.5 py-2 border border-slate-300 rounded-lg text-xs font-bold tabular-nums"
                />
              </div>
            )}
          </div>

          {ledger && (
            <div className="p-2.5 rounded-lg bg-slate-50 border border-slate-200 text-[11px] space-y-1 tabular-nums">
              <div className="font-semibold text-slate-700">Live Preview</div>
              {revType === 'discount' && (
                <>
                  <div className="flex justify-between">
                    <span className="text-slate-600">Base Amount:</span>
                    <span className="font-medium">Rs. {fmt(revBaseNum)}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-600">
                      Discount ({revDiscMode === 'percent' ? `${revDiscPctNum}%` : 'Fixed PKR'}):
                    </span>
                    <span className="font-bold text-emerald-800">Rs. {fmt(computedAdjAmount)}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-600">Net Effective Amount:</span>
                    <span className="font-semibold text-slate-900">
                      Rs. {fmt(Math.max(0, revBaseNum - computedAdjAmount))}
                    </span>
                  </div>
                </>
              )}
              <div className="flex justify-between pt-1 border-t border-slate-200">
                <span className="text-slate-600">Current → Projected Closing:</span>
                <span className="font-bold text-slate-900">
                  {formatDrCr(ledger.closingBalance)} → {formatDrCr(revProjectedClosing)}
                </span>
              </div>
            </div>
          )}

          <div>
            <label className="block text-[11px] font-semibold text-slate-700 mb-1">
              Reason (logged to Audit Trail)
            </label>
            <textarea
              required
              minLength={3}
              rows={2}
              value={revReason}
              onChange={(e) => setRevReason(e.target.value)}
              placeholder={
                revType === 'discount'
                  ? 'e.g. Seasonal bulk discount agreed with partner'
                  : 'e.g. Policy discount correction or rate reversal'
              }
              className="w-full px-2.5 py-2 border border-slate-300 rounded-lg text-xs"
            />
          </div>
        </form>
      </Modal>

      {/* Manual Cell Edit Confirmation Diff Modal */}
      <Modal
        open={Boolean(pendingCellEdit)}
        title={`Confirm Ledger Edit: ${pendingCellEdit?.row.voucherNo || ''}`}
        onClose={() => setPendingCellEdit(null)}
        maxWidthClass="max-w-lg"
        footer={
          <>
            <button
              type="button"
              onClick={() => setPendingCellEdit(null)}
              className="px-3.5 py-1.5 rounded-lg border border-slate-200 bg-white text-xs font-medium"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={editBusy}
              onClick={confirmCellEdit}
              className="px-4 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-xs font-semibold disabled:opacity-60"
            >
              {editBusy ? 'Replacing...' : 'Yes, Replace Values'}
            </button>
          </>
        }
      >
        {pendingCellEdit && ledger && (
          <div className="space-y-3 text-xs">
            <p className="text-slate-700">
              Review the exact changes below. An audit log entry will be recorded permanently and you can revert using{' '}
              <strong>Undo</strong> during this session.
            </p>
            <div className="rounded-lg border border-amber-200 bg-amber-50/70 divide-y divide-amber-200/70">
              {pendingCellEdit.diffs.map((d) => (
                <div key={d.field} className="px-3 py-2 text-[11px] text-slate-900">
                  <strong>{d.label}:</strong> from{' '}
                  <span className="font-mono line-through text-rose-700">{d.oldDisplay}</span> to{' '}
                  <span className="font-mono font-bold text-emerald-800">{d.newDisplay}</span> — Are you sure you want to replace?
                </div>
              ))}
            </div>
            {(Math.abs(pendingCellEdit.before.debit - pendingCellEdit.after.debit) >= 0.01 ||
              Math.abs(pendingCellEdit.before.credit - pendingCellEdit.after.credit) >= 0.01) && (
              <div className="p-2.5 rounded-lg bg-slate-50 border border-slate-200 text-[11px] flex justify-between tabular-nums">
                <span className="text-slate-600">Projected Closing Balance:</span>
                <span className="font-bold text-slate-900">
                  {formatDrCr(ledger.closingBalance)} →{' '}
                  {formatDrCr(
                    round2(
                      ledger.closingBalance +
                        (pendingCellEdit.after.debit - pendingCellEdit.before.debit) -
                        (pendingCellEdit.after.credit - pendingCellEdit.before.credit)
                    )
                  )}
                </span>
              </div>
            )}
            <div>
              <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                Audit Reason (optional)
              </label>
              <input
                type="text"
                value={editReason}
                onChange={(e) => setEditReason(e.target.value)}
                placeholder="e.g. Manual correction of entered amount or PR reference"
                className="w-full px-2.5 py-2 border border-slate-300 rounded-lg text-xs"
              />
            </div>
          </div>
        )}
      </Modal>

      {/* Manual Row Add Confirmation Modal */}
      <Modal
        open={Boolean(pendingNewRow)}
        title={`Confirm New Manual Row: ${pendingNewRow?.voucherNo || 'Auto MAN-...'}`}
        onClose={() => setPendingNewRow(null)}
        maxWidthClass="max-w-lg"
        footer={
          <>
            <button
              type="button"
              onClick={() => setPendingNewRow(null)}
              className="px-3.5 py-1.5 rounded-lg border border-slate-200 bg-white text-xs font-medium"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={newRowBusy}
              onClick={confirmAddNewRow}
              className="px-4 py-1.5 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold disabled:opacity-60"
            >
              {newRowBusy ? 'Posting...' : 'Confirm & Add Row'}
            </button>
          </>
        }
      >
        {pendingNewRow && ledger && (
          <div className="space-y-3 text-xs">
            <p className="text-slate-700">
              This manual row will be posted to <strong>{ledger.account.name}</strong> and logged permanently to the Audit Trail (reversible via <strong>Undo</strong> during this session).
            </p>
            <div className="rounded-lg border border-emerald-200 bg-emerald-50/70 p-3 space-y-1 text-[11px] text-slate-900">
              <div><strong>Date:</strong> {pendingNewRow.date} · <strong>Voucher/Ref:</strong> <span className="font-mono">{pendingNewRow.voucherNo || 'Auto MAN-...'}</span></div>
              <div><strong>Remarks:</strong> {pendingNewRow.remarks}</div>
              {(pendingNewRow.product || pendingNewRow.qty > 0 || pendingNewRow.rate > 0) && (
                <div><strong>Product:</strong> {pendingNewRow.product || '-'} · <strong>Qty:</strong> {pendingNewRow.qty || '-'} · <strong>Rate:</strong> {pendingNewRow.rate ? `Rs. ${fmt(pendingNewRow.rate)}` : '-'}</div>
              )}
              <div className="tabular-nums">
                <strong>Debit:</strong> Rs. {fmt(pendingNewRow.debit)} · <strong>Credit:</strong> Rs. {fmt(pendingNewRow.credit)}
              </div>
            </div>
            <div className="p-2.5 rounded-lg bg-slate-50 border border-slate-200 text-[11px] flex justify-between tabular-nums">
              <span className="text-slate-600">Projected Closing Balance:</span>
              <span className="font-bold text-slate-900">
                {formatDrCr(ledger.closingBalance)} →{' '}
                {formatDrCr(round2(ledger.closingBalance + pendingNewRow.debit - pendingNewRow.credit))}
              </span>
            </div>
            <div>
              <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                Audit Reason (optional)
              </label>
              <input
                type="text"
                value={newRowReason}
                onChange={(e) => setNewRowReason(e.target.value)}
                placeholder="e.g. Manual adjustment or register opening reconciliation"
                className="w-full px-2.5 py-2 border border-slate-300 rounded-lg text-xs"
              />
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
