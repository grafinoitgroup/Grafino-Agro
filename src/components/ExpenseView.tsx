import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  Banknote,
  Building2,
  Menu,
  Plus,
  Printer,
  Receipt,
  Search,
  Wallet,
} from 'lucide-react';
import { Modal } from './ui/Modal.tsx';
import { fetchExpenses, postExpense } from '../lib/api.ts';
import { GrafinoAgroFooterLine } from '../lib/branding.tsx';
import { fmt, generateIdempotencyKey } from '../lib/format.ts';
import type { Account, ExpenseRecord, SafeUser } from '../types/domain.ts';

interface ExpenseViewProps {
  shopName: string;
  shopCity: string;
  logoDataUrl?: string;
  workingDate: string;
  user: SafeUser;
  accounts: Account[];
  onOpenMenu: () => void;
  onBackPos: () => void;
  onRefresh: () => Promise<void>;
  onNotify: (msg: string, tone?: 'success' | 'warning' | 'error' | 'info') => void;
}

export function ExpenseView({
  shopName,
  shopCity,
  logoDataUrl,
  workingDate,
  user,
  accounts,
  onOpenMenu,
  onBackPos,
  onRefresh,
  onNotify,
}: ExpenseViewProps) {
  const canAdd = user.role === 'Owner' || Boolean(user.perms.expenses);

  const [loading, setLoading] = useState(true);
  const [expenses, setExpenses] = useState<ExpenseRecord[]>([]);
  const [categories, setCategories] = useState<string[]>([
    'Rent',
    'Electricity',
    'Fuel',
    'Labor',
    'Tea/Misc',
  ]);
  const [totals, setTotals] = useState({ totalAmount: 0, totalCash: 0, totalBank: 0, count: 0 });

  // Filters
  const [fromDate, setFromDate] = useState('2026-01-01');
  const [toDate, setToDate] = useState('2026-12-31');
  const [catFilter, setCatFilter] = useState('ALL');
  const [modeFilter, setModeFilter] = useState<'ALL' | 'Cash' | 'Bank'>('ALL');
  const [searchQ, setSearchQ] = useState('');

  // Add Expense Modal
  const [modalOpen, setModalOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [date, setDate] = useState(workingDate);
  const [category, setCategory] = useState('Tea/Misc');
  const [customCategory, setCustomCategory] = useState('');
  const [amount, setAmount] = useState('');
  const [paymentMode, setPaymentMode] = useState<'Cash' | 'Bank'>('Cash');
  const [counterId, setCounterId] = useState('');
  const [reference, setReference] = useState('');
  const [notes, setNotes] = useState('');

  const cashAccounts = useMemo(
    () => accounts.filter((a) => a.category === 'Cash' || a.roles?.includes('Cash')),
    [accounts]
  );
  const bankAccounts = useMemo(
    () => accounts.filter((a) => a.category === 'Bank' || a.roles?.includes('Banking')),
    [accounts]
  );
  const modeAccounts = paymentMode === 'Cash' ? cashAccounts : bankAccounts;

  useEffect(() => {
    if (modeAccounts.length && !modeAccounts.some((a) => a.id === counterId)) {
      setCounterId(modeAccounts[0].id);
    }
  }, [modeAccounts, counterId]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetchExpenses({
        from: fromDate,
        to: toDate,
        category: catFilter,
        paymentMode: modeFilter,
        q: searchQ,
      });
      setExpenses(res.expenses || []);
      if (res.categories?.length) setCategories(res.categories);
      setTotals(res.totals);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to load expenses.', 'error');
    } finally {
      setLoading(false);
    }
  }, [fromDate, toDate, catFilter, modeFilter, searchQ, onNotify]);

  useEffect(() => {
    load();
  }, [load]);

  function openNewModal() {
    setDate(workingDate);
    setCategory(categories[0] || 'Tea/Misc');
    setCustomCategory('');
    setAmount('');
    setPaymentMode('Cash');
    setCounterId(cashAccounts[0]?.id || '');
    setReference('');
    setNotes('');
    setModalOpen(true);
  }

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    const resolvedCat = category === '__custom__' ? customCategory.trim() : category.trim();
    if (!resolvedCat) {
      onNotify('Select or enter an expense category.', 'warning');
      return;
    }
    const amt = Number(amount);
    if (!Number.isFinite(amt) || amt <= 0) {
      onNotify('Enter a valid positive expense amount.', 'warning');
      return;
    }
    setSaving(true);
    try {
      const res = await postExpense(
        {
          date,
          category: resolvedCat,
          amount: amt,
          paymentMode,
          counterId: counterId || undefined,
          reference: reference.trim(),
          notes: notes.trim(),
        },
        generateIdempotencyKey('exp')
      );
      setModalOpen(false);
      if (res.categories?.length) setCategories(res.categories);
      onNotify(`Expense posted (${res.expense.voucherNo}). Deducted from ${paymentMode}.`);
      await Promise.all([load(), onRefresh()]);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to save expense.', 'error');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="h-full overflow-y-auto bg-slate-50 flex flex-col">
      {/* Header */}
      <header className="no-print bg-white border-b border-slate-200 px-5 py-3 flex flex-wrap items-center justify-between gap-3 sticky top-0 z-10 shrink-0">
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={onOpenMenu}
            className="p-2 rounded-lg border border-slate-200 hover:bg-slate-50 text-slate-700"
            aria-label="Open menu"
          >
            <Menu className="w-4 h-4" />
          </button>
          <div>
            <h1 className="text-base font-bold text-slate-900">Shop Expenses</h1>
            <p className="text-[11px] text-slate-500">
              Rent, Electricity, Fuel, Labor &amp; daily expenses (auto-posted to Ledger &amp; Cash/Bank)
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => window.print()}
            className="px-3 py-2 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 text-xs font-semibold inline-flex items-center gap-1.5 whitespace-nowrap"
          >
            <Printer className="w-3.5 h-3.5" />
            <span>Print</span>
          </button>
          {canAdd && (
            <button
              type="button"
              onClick={openNewModal}
              className="px-3.5 py-2 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold inline-flex items-center gap-1.5 whitespace-nowrap"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Add Expense</span>
            </button>
          )}
          <button
            type="button"
            onClick={onBackPos}
            className="px-3.5 py-2 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold inline-flex items-center gap-1.5 whitespace-nowrap"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span>POS</span>
          </button>
        </div>
      </header>

      {/* Print Header */}
      <div className="hidden print:flex items-center justify-between px-6 pt-4 pb-3 border-b border-slate-300">
        <div className="flex items-center gap-3">
          {logoDataUrl && <img src={logoDataUrl} alt="Shop logo" className="w-10 h-10 object-contain" />}
          <div>
            <div className="text-base font-bold text-slate-900">{shopName}</div>
            <div className="text-xs text-slate-600">{shopCity} | Expense Report ({fromDate} to {toDate})</div>
          </div>
        </div>
        <div className="text-right text-xs text-slate-700">
          <div>Total: <strong>Rs. {fmt(totals.totalAmount)}</strong></div>
          <div>Entries: {totals.count}</div>
        </div>
      </div>

      <div className="flex-1 p-5 max-w-6xl w-full mx-auto space-y-4">
        {/* KPI Cards */}
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          <div className="bg-white rounded-xl border border-slate-200 p-4">
            <div className="flex items-center justify-between text-[11px] font-medium text-slate-500">
              <span>Total Expenses</span>
              <Receipt className="w-4 h-4 text-rose-600" />
            </div>
            <div className="text-lg font-bold text-slate-900 tabular-nums mt-1">
              Rs. {fmt(totals.totalAmount)}
            </div>
          </div>
          <div className="bg-white rounded-xl border border-slate-200 p-4">
            <div className="flex items-center justify-between text-[11px] font-medium text-slate-500">
              <span>Paid in Cash</span>
              <Banknote className="w-4 h-4 text-emerald-700" />
            </div>
            <div className="text-lg font-bold text-slate-900 tabular-nums mt-1">
              Rs. {fmt(totals.totalCash)}
            </div>
          </div>
          <div className="bg-white rounded-xl border border-slate-200 p-4">
            <div className="flex items-center justify-between text-[11px] font-medium text-slate-500">
              <span>Paid via Bank</span>
              <Building2 className="w-4 h-4 text-indigo-600" />
            </div>
            <div className="text-lg font-bold text-slate-900 tabular-nums mt-1">
              Rs. {fmt(totals.totalBank)}
            </div>
          </div>
          <div className="bg-white rounded-xl border border-slate-200 p-4">
            <div className="flex items-center justify-between text-[11px] font-medium text-slate-500">
              <span>Voucher Entries</span>
              <Wallet className="w-4 h-4 text-slate-600" />
            </div>
            <div className="text-lg font-bold text-slate-900 tabular-nums mt-1">
              {totals.count}
            </div>
          </div>
        </div>

        {/* Filters */}
        <div className="no-print bg-white rounded-xl border border-slate-200 p-3 flex flex-wrap items-end gap-3">
          <div>
            <label className="block text-[10px] font-semibold text-slate-600 mb-1">From Date</label>
            <input
              type="date"
              value={fromDate}
              onChange={(e) => setFromDate(e.target.value)}
              className="px-2.5 py-1.5 border border-slate-300 rounded-lg text-xs bg-white"
            />
          </div>
          <div>
            <label className="block text-[10px] font-semibold text-slate-600 mb-1">To Date</label>
            <input
              type="date"
              value={toDate}
              onChange={(e) => setToDate(e.target.value)}
              className="px-2.5 py-1.5 border border-slate-300 rounded-lg text-xs bg-white"
            />
          </div>
          <div>
            <label className="block text-[10px] font-semibold text-slate-600 mb-1">Category</label>
            <select
              value={catFilter}
              onChange={(e) => setCatFilter(e.target.value)}
              className="px-2.5 py-1.5 border border-slate-300 rounded-lg text-xs bg-white"
            >
              <option value="ALL">All Categories</option>
              {categories.map((c) => (
                <option key={c} value={c}>{c}</option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-[10px] font-semibold text-slate-600 mb-1">Payment Mode</label>
            <select
              value={modeFilter}
              onChange={(e) => setModeFilter(e.target.value as 'ALL' | 'Cash' | 'Bank')}
              className="px-2.5 py-1.5 border border-slate-300 rounded-lg text-xs bg-white"
            >
              <option value="ALL">Cash &amp; Bank</option>
              <option value="Cash">Cash</option>
              <option value="Bank">Bank</option>
            </select>
          </div>
          <div className="flex-1 min-w-[180px]">
            <label className="block text-[10px] font-semibold text-slate-600 mb-1">Search</label>
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={searchQ}
                onChange={(e) => setSearchQ(e.target.value)}
                placeholder="Voucher #, ref, notes..."
                className="w-full pl-8 pr-3 py-1.5 border border-slate-300 rounded-lg text-xs bg-white"
              />
            </div>
          </div>
        </div>

        {/* Expense Table */}
        <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
          {loading ? (
            <div className="h-44 animate-pulse bg-slate-50" />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                  <tr>
                    <th className="px-4 py-2.5 text-left font-semibold">Date</th>
                    <th className="px-4 py-2.5 text-left font-semibold">Voucher #</th>
                    <th className="px-4 py-2.5 text-left font-semibold">Category</th>
                    <th className="px-4 py-2.5 text-left font-semibold">Paid From</th>
                    <th className="px-4 py-2.5 text-left font-semibold">Ref / Notes</th>
                    <th className="px-4 py-2.5 text-left font-semibold">By</th>
                    <th className="px-4 py-2.5 text-right font-semibold">Amount</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {expenses.map((ex) => (
                    <tr key={ex.id} className="hover:bg-slate-50">
                      <td className="px-4 py-2.5 font-mono text-[11px] text-slate-600 whitespace-nowrap">
                        {ex.date}
                      </td>
                      <td className="px-4 py-2.5 font-mono text-[11px] font-semibold text-slate-800 whitespace-nowrap">
                        {ex.voucherNo}
                      </td>
                      <td className="px-4 py-2.5 font-semibold text-slate-900 whitespace-nowrap">
                        {ex.category}
                      </td>
                      <td className="px-4 py-2.5 text-slate-700 whitespace-nowrap">
                        <span className="font-medium">{ex.paymentMode}</span>
                        <span className="text-[11px] text-slate-500"> · {ex.counterName}</span>
                      </td>
                      <td className="px-4 py-2.5 text-slate-600">
                        {ex.reference ? <span className="font-mono text-[11px] text-slate-800 mr-1.5">[{ex.reference}]</span> : null}
                        {ex.notes || '-'}
                      </td>
                      <td className="px-4 py-2.5 text-slate-500 whitespace-nowrap">{ex.createdBy}</td>
                      <td className="px-4 py-2.5 text-right font-bold text-rose-700 tabular-nums whitespace-nowrap">
                        Rs. {fmt(ex.amount)}
                      </td>
                    </tr>
                  ))}
                  {!expenses.length && (
                    <tr>
                      <td colSpan={7} className="py-10 text-center text-slate-400">
                        No expenses recorded for the selected filters.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          )}
        </div>
        <GrafinoAgroFooterLine />
      </div>

      {/* Add Expense Modal */}
      <Modal
        open={modalOpen}
        title="Record Shop Expense"
        onClose={() => setModalOpen(false)}
        maxWidthClass="max-w-lg"
        footer={
          <>
            <button
              type="button"
              onClick={() => setModalOpen(false)}
              className="px-3.5 py-1.5 rounded-lg border border-slate-200 text-xs font-medium"
            >
              Cancel
            </button>
            <button
              type="submit"
              form="add-expense-form"
              disabled={saving}
              className="px-4 py-1.5 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold disabled:opacity-60"
            >
              {saving ? 'Posting...' : 'Post Expense Voucher'}
            </button>
          </>
        }
      >
        <form id="add-expense-form" onSubmit={handleSave} className="space-y-3.5">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-[11px] font-semibold text-slate-700 mb-1">Date</label>
              <input
                type="date"
                required
                value={date}
                onChange={(e) => setDate(e.target.value)}
                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs"
              />
            </div>
            <div>
              <label className="block text-[11px] font-semibold text-slate-700 mb-1">Amount (Rs.)</label>
              <input
                type="number"
                required
                min={1}
                step="0.01"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                placeholder="e.g. 2500"
                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs font-bold tabular-nums"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-[11px] font-semibold text-slate-700 mb-1">Category</label>
              <select
                value={category}
                onChange={(e) => setCategory(e.target.value)}
                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs bg-white"
              >
                {categories.map((c) => (
                  <option key={c} value={c}>{c}</option>
                ))}
                <option value="__custom__">+ Custom Category...</option>
              </select>
            </div>
            {category === '__custom__' && (
              <div>
                <label className="block text-[11px] font-semibold text-slate-700 mb-1">Custom Category Name</label>
                <input
                  required
                  value={customCategory}
                  onChange={(e) => setCustomCategory(e.target.value)}
                  placeholder="e.g. Loading Cartage"
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs"
                />
              </div>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-[11px] font-semibold text-slate-700 mb-1">Payment Mode</label>
              <div className="grid grid-cols-2 gap-1.5 bg-slate-100 p-1 rounded-lg">
                {(['Cash', 'Bank'] as const).map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => setPaymentMode(m)}
                    className={`py-1.5 rounded-md text-xs font-semibold transition-colors ${
                      paymentMode === m
                        ? 'bg-emerald-700 text-white'
                        : 'text-slate-700 hover:text-slate-900'
                    }`}
                  >
                    {m}
                  </button>
                ))}
              </div>
            </div>
            <div>
              <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                {paymentMode === 'Cash' ? 'Cash Account' : 'Bank Account'}
              </label>
              <select
                value={counterId}
                onChange={(e) => setCounterId(e.target.value)}
                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs bg-white"
              >
                {modeAccounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div>
            <label className="block text-[11px] font-semibold text-slate-700 mb-1">Receipt / Reference # (optional)</label>
            <input
              value={reference}
              onChange={(e) => setReference(e.target.value)}
              placeholder="e.g. MEPCO-Bill-Dec, Slip #42"
              className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs"
            />
          </div>

          <div>
            <label className="block text-[11px] font-semibold text-slate-700 mb-1">Notes</label>
            <textarea
              rows={2}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="Brief description of the expense..."
              className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs"
            />
          </div>
          <p className="text-[11px] text-slate-500">
            Posting creates an immutable double-entry voucher that automatically appears in the General Ledger and reduces your {paymentMode} balance.
          </p>
        </form>
      </Modal>
    </div>
  );
}
