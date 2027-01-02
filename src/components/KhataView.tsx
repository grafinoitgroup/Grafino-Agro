import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  FilePlus2,
  Lock,
  Menu,
  MessageCircle,
  Printer,
  RotateCcw,
  Search,
  Trash2,
  Wallet,
} from 'lucide-react';
import { Modal } from './ui/Modal.tsx';
import { deleteAccount, fetchKhataLedger, fetchKhataSummary, updateKhataSettings } from '../lib/api.ts';
import {
  GRAFINO_AGRO_BRAND,
  GrafinoAgroFooterLine,
} from '../lib/branding.tsx';
import { daysLeft, fmt, formatDrCr, formatUrduDrCr, generateIdempotencyKey } from '../lib/format.ts';
import type {
  Account,
  Batch,
  KhataSummaryResponse,
  KhataSummaryRow,
  PartnerLedgerResponse,
  Product,
  SafeUser,
  Store,
  StoreLocation,
} from '../types/domain.ts';

interface KhataViewProps {
  shopName: string;
  logoDataUrl?: string;
  receiptFooter?: string;
  workingDate: string;
  areas: string[];
  stores?: Store[];
  user: SafeUser;
  accounts: Account[];
  products: Product[];
  batches: Batch[];
  initialPartyType?: 'Customer' | 'Supplier';
  canOpenLedger: boolean;
  canPostPayment: boolean;
  onOpenMenu: () => void;
  onBackPos: () => void;
  onRefresh?: () => Promise<void>;
  onQuickCreateParty?: (
    payload: Record<string, unknown>,
    idempotencyKey: string,
    label: string
  ) => Promise<string | void>;
  onOpenLedger: (accountId: string, from: string, to: string) => void;
  onWhatsApp: (phone: string | undefined, message: string, title?: string) => void;
  onNotify: (msg: string, tone?: 'success' | 'warning' | 'error' | 'info') => void;
  onQuickVoucher: (
    payload: Record<string, unknown>,
    idempotencyKey: string,
    label: string
  ) => Promise<void>;
  onCreatePurchaseBill: (
    payload: Record<string, unknown>,
    idempotencyKey: string,
    label: string
  ) => Promise<void>;
  onExpiryReturn: (
    payload: { batchId: string; supplierId?: string; remarks?: string },
    idempotencyKey: string,
    label: string
  ) => Promise<void>;
}

export function KhataView({
  shopName,
  logoDataUrl,
  receiptFooter,
  workingDate,
  areas,
  stores = [],
  user,
  accounts,
  products,
  batches,
  initialPartyType = 'Customer',
  canOpenLedger,
  canPostPayment,
  onOpenMenu,
  onBackPos,
  onRefresh,
  onQuickCreateParty,
  onOpenLedger,
  onWhatsApp,
  onNotify,
  onQuickVoucher,
  onCreatePurchaseBill,
  onExpiryReturn,
}: KhataViewProps) {
  const canCustomer = Boolean(user.role === 'Owner' || user.perms.customer_khata || user.perms.trial || user.perms.ledger);
  const canSupplier = Boolean(user.role === 'Owner' || user.perms.supplier_khata || user.perms.ledger);
  const effectiveInitial: 'Customer' | 'Supplier' =
    initialPartyType === 'Supplier' && canSupplier
      ? 'Supplier'
      : canCustomer
      ? 'Customer'
      : 'Supplier';

  const [partyType, setPartyType] = useState<'Customer' | 'Supplier'>(effectiveInitial);
  const [search, setSearch] = useState('');
  const [area, setArea] = useState('ALL');
  const [dueFilter, setDueFilter] = useState<'all' | 'due' | 'overdue'>('all');
  const [from, setFrom] = useState('2026-01-01');
  const [to, setTo] = useState('2026-12-31');

  const [summary, setSummary] = useState<KhataSummaryResponse | null>(null);
  const [selectedId, setSelectedId] = useState<string>('');
  const [detail, setDetail] = useState<PartnerLedgerResponse | null>(null);
  const [detailTab, setDetailTab] = useState<'bills' | 'ledger'>('bills');
  const [loadingList, setLoadingList] = useState(true);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [error, setError] = useState('');
  const [settingsBusy, setSettingsBusy] = useState(false);

  // Receive Udhar / Pay Supplier modal
  const [payOpen, setPayOpen] = useState(false);
  const [payMode, setPayMode] = useState<'Cash Receipt' | 'Cash Payment' | 'Online Banking' | 'Bank Payment'>('Cash Receipt');
  const [payBankId, setPayBankId] = useState('');
  const [payAmt, setPayAmt] = useState('');
  const [payRef, setPayRef] = useState('');
  const [payBusy, setPayBusy] = useState(false);

  // Quick Add Party modal
  const [qaOpen, setQaOpen] = useState(false);
  const [qaName, setQaName] = useState('');
  const [qaPhone, setQaPhone] = useState('');
  const [qaArea, setQaArea] = useState(areas[0] || '');
  const [qaGuarantor, setQaGuarantor] = useState('');
  const [qaBusy, setQaBusy] = useState(false);

  // New Purchase Bill modal (Supplier Khata)
  const [purOpen, setPurOpen] = useState(false);
  const [purProdId, setPurProdId] = useState(products[0]?.id || '');
  const [purQty, setPurQty] = useState('12');
  const [purRate, setPurRate] = useState('');
  const [purPaid, setPurPaid] = useState('0');
  const [purBatchNo, setPurBatchNo] = useState('');
  const [purExpiry, setPurExpiry] = useState('2028-06-30');
  const [purStore, setPurStore] = useState<StoreLocation>(stores.find((s) => s.isActive)?.name || 'Shop');
  const [purRemarks, setPurRemarks] = useState('');
  const [purBusy, setPurBusy] = useState(false);

  // Supplier Expiry Return modal
  const [retOpen, setRetOpen] = useState(false);
  const [retBatchId, setRetBatchId] = useState('');
  const [retRemarks, setRetRemarks] = useState('');
  const [retBusy, setRetBusy] = useState(false);

  // Delete Khata modal (Owner PIN guarded)
  const [delKhataOpen, setDelKhataOpen] = useState(false);
  const [delKhataPin, setDelKhataPin] = useState('');
  const [delKhataError, setDelKhataError] = useState('');
  const [delKhataBusy, setDelKhataBusy] = useState(false);

  useEffect(() => {
    if (initialPartyType === 'Supplier' && canSupplier) setPartyType('Supplier');
    else if (initialPartyType === 'Customer' && canCustomer) setPartyType('Customer');
  }, [initialPartyType, canCustomer, canSupplier]);

  const loadSummary = useCallback(() => {
    let active = true;
    setLoadingList(true);
    setError('');
    fetchKhataSummary({
      partyType,
      q: search,
      area,
      from,
      to,
      overdueOnly: partyType === 'Customer' && dueFilter === 'overdue',
    })
      .then((res) => {
        if (!active) return;
        setSummary(res);
        setSelectedId((prev) => {
          if (prev && res.rows.some((r) => r.id === prev)) return prev;
          return res.rows[0]?.id || '';
        });
      })
      .catch((err) => {
        if (active) setError(err instanceof Error ? err.message : 'Failed to load Khata.');
      })
      .finally(() => {
        if (active) setLoadingList(false);
      });
    return () => {
      active = false;
    };
  }, [partyType, search, area, from, to, dueFilter]);

  useEffect(() => {
    return loadSummary();
  }, [loadSummary]);

  const filteredRows = useMemo(() => {
    if (!summary) return [];
    if (partyType === 'Customer' && dueFilter === 'due') {
      return summary.rows.filter((r) => r.closingBalance > 0.01);
    }
    return summary.rows;
  }, [summary, partyType, dueFilter]);

  const activeRow: KhataSummaryRow | undefined = useMemo(
    () => filteredRows.find((r) => r.id === selectedId) || filteredRows[0],
    [filteredRows, selectedId]
  );

  const loadDetail = useCallback(async (accId: string) => {
    if (!accId) {
      setDetail(null);
      return;
    }
    setLoadingDetail(true);
    try {
      const res = await fetchKhataLedger(accId, from, to);
      setDetail(res);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to load party details.', 'error');
    } finally {
      setLoadingDetail(false);
    }
  }, [from, to, onNotify]);

  useEffect(() => {
    if (activeRow?.id) {
      loadDetail(activeRow.id);
    } else {
      setDetail(null);
    }
  }, [activeRow?.id, loadDetail]);

  const canManageCreditRules = user.role === 'Owner' || user.role === 'Manager';
  const activeStores = useMemo(() => stores.filter((s) => s.isActive), [stores]);
  const cashAccounts = useMemo(() => accounts.filter((a) => a.category === 'Cash'), [accounts]);
  const bankAccounts = useMemo(
    () => accounts.filter((a) => a.category === 'Bank' || Boolean(a.roles?.includes('Banking'))),
    [accounts]
  );

  const supplierBatches = useMemo(() => {
    if (!activeRow || partyType !== 'Supplier') return [];
    const supplierProdIds = new Set(
      products
        .filter((p) => p.company.toLowerCase().includes(activeRow.name.toLowerCase().split(' ')[0]))
        .map((p) => p.id)
    );
    return batches
      .filter((b) => {
        if (b.qty <= 0) return false;
        const prod = products.find((p) => p.id === b.productId);
        return prod?.supplierReturnEnabled !== false;
      })
      .sort((a, b) => {
        const aMatch = supplierProdIds.has(a.productId) ? 0 : 1;
        const bMatch = supplierProdIds.has(b.productId) ? 0 : 1;
        if (aMatch !== bMatch) return aMatch - bMatch;
        return a.expiry.localeCompare(b.expiry);
      });
  }, [activeRow, partyType, products, batches]);

  async function toggleHardBlock() {
    if (!summary || !canManageCreditRules) return;
    setSettingsBusy(true);
    try {
      const updated = await updateKhataSettings({ hardBlockOverdue: !summary.settings.hardBlockOverdue });
      setSummary((prev) => (prev ? { ...prev, settings: updated } : prev));
      onNotify(
        updated.hardBlockOverdue
          ? 'Hard Block on Overdue ENABLED for cashiers.'
          : 'Hard Block on Overdue switched to Warning mode.',
        'info'
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Could not update setting.', 'error');
    } finally {
      setSettingsBusy(false);
    }
  }

  function openPayModal() {
    if (!activeRow) return;
    const isSup = partyType === 'Supplier';
    setPayMode(isSup ? 'Cash Payment' : 'Cash Receipt');
    setPayBankId(bankAccounts[0]?.id || '');
    setPayAmt(String(Math.max(0, Math.round(Math.abs(activeRow.closingBalance)))));
    setPayRef('');
    setPayOpen(true);
  }

  async function handleSubmitPay(e: React.FormEvent) {
    e.preventDefault();
    if (!activeRow) return;
    const amt = Number(payAmt || 0);
    if (amt <= 0) {
      onNotify('Enter an amount greater than zero.', 'warning');
      return;
    }
    setPayBusy(true);
    try {
      const isBank = payMode === 'Online Banking' || payMode === 'Bank Payment';
      const counterId = isBank
        ? payBankId || bankAccounts[0]?.id
        : cashAccounts[0]?.id;
      await onQuickVoucher(
        {
          type: payMode,
          accountId: activeRow.id,
          counterId,
          amount: amt,
          remarks: payRef.trim() || `${payMode} · ${activeRow.name}`,
        },
        generateIdempotencyKey('khata-pay'),
        `${payMode} · ${activeRow.name} · Rs. ${fmt(amt)}`
      );
      setPayOpen(false);
      loadSummary();
      await loadDetail(activeRow.id);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Voucher failed.', 'error');
    } finally {
      setPayBusy(false);
    }
  }

  function openPurchaseModal() {
    const first = products[0];
    setPurProdId(first?.id || '');
    setPurQty('12');
    setPurRate(first?.purchasePrice ? String(first.purchasePrice) : first ? String(Math.round(first.salePrice * 0.8)) : '');
    setPurPaid('0');
    setPurBatchNo(`PO-${workingDate.slice(2, 4)}${workingDate.slice(5, 7)}-${Math.floor(10 + Math.random() * 89)}`);
    setPurExpiry('2028-06-30');
    setPurStore(activeStores[0]?.name || 'Shop');
    setPurRemarks('');
    setPurOpen(true);
  }

  async function handleSubmitPurchase(e: React.FormEvent) {
    e.preventDefault();
    if (!activeRow || !purProdId) return;
    const qty = Number(purQty || 0);
    const rate = Number(purRate || 0);
    const paid = Math.max(0, Number(purPaid || 0));
    if (qty <= 0 || rate < 0) {
      onNotify('Enter valid purchase quantity and rate.', 'warning');
      return;
    }
    const total = qty * rate;
    setPurBusy(true);
    try {
      await onCreatePurchaseBill(
        {
          type: 'Purchase',
          accountId: activeRow.id,
          policy: 'NGS+NRSG-26',
          mode: paid >= total ? 'Cash' : paid > 0 ? 'Partial' : 'Udhar',
          counterId: paid > 0 ? cashAccounts[0]?.id : null,
          cashReceived: paid,
          remarks: purRemarks.trim() || `Purchase bill · ${purBatchNo.trim()}`,
          items: [
            {
              productId: purProdId,
              batchNo: purBatchNo.trim() || undefined,
              expiry: purExpiry,
              store: purStore,
              qty,
              rate,
              discPct: 0,
              unitMode: 'unit',
              packQty: qty,
            },
          ],
        },
        generateIdempotencyKey('pur'),
        `Purchase Bill · ${activeRow.name} · Rs. ${fmt(total)}`
      );
      setPurOpen(false);
      loadSummary();
      await loadDetail(activeRow.id);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Purchase bill failed.', 'error');
    } finally {
      setPurBusy(false);
    }
  }

  function openExpiryReturnModal() {
    setRetBatchId(supplierBatches[0]?.id || '');
    setRetRemarks('');
    setRetOpen(true);
  }

  async function handleSubmitExpiryReturn(e: React.FormEvent) {
    e.preventDefault();
    if (!activeRow || !retBatchId) return;
    setRetBusy(true);
    try {
      await onExpiryReturn(
        {
          batchId: retBatchId,
          supplierId: activeRow.id,
          remarks: retRemarks.trim() || `Expiry return to ${activeRow.name}`,
        },
        generateIdempotencyKey('expret'),
        `Expiry Return · ${activeRow.name}`
      );
      setRetOpen(false);
      loadSummary();
      await loadDetail(activeRow.id);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Expiry return failed.', 'error');
    } finally {
      setRetBusy(false);
    }
  }

  async function handleConfirmDeleteKhata(e: React.FormEvent) {
    e.preventDefault();
    if (!activeRow) return;
    if (!delKhataPin.trim()) {
      setDelKhataError('Owner PIN is required.');
      return;
    }
    setDelKhataBusy(true);
    setDelKhataError('');
    try {
      await deleteAccount(activeRow.id, delKhataPin.trim(), true);
      onNotify(`Deleted Khata "${activeRow.name}".`);
      setDelKhataOpen(false);
      setDelKhataPin('');
      setSelectedId('');
      loadSummary();
      if (onRefresh) await onRefresh();
    } catch (err) {
      setDelKhataError(err instanceof Error ? err.message : 'Could not delete Khata.');
    } finally {
      setDelKhataBusy(false);
    }
  }

  const creditPct =
    activeRow && activeRow.limitAmount > 0 && activeRow.closingBalance > 0
      ? Math.min(100, Math.round((activeRow.closingBalance / activeRow.limitAmount) * 100))
      : 0;

  return (
    <div className="h-full flex flex-col bg-slate-100 overflow-hidden print-area">
      {/* Top Bar */}
      <header className="no-print bg-white border-b border-slate-200 px-4 py-2.5 flex flex-wrap items-center justify-between gap-2.5 shrink-0">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={onOpenMenu}
            className="p-2 rounded-lg border border-slate-200 hover:bg-slate-50 text-slate-700"
            aria-label="Open menu"
          >
            <Menu className="w-4 h-4" />
          </button>

          <div className="flex gap-1 bg-slate-100 p-1 rounded-lg">
            {canCustomer && (
              <button
                type="button"
                onClick={() => {
                  setPartyType('Customer');
                  setDueFilter('all');
                  setDetailTab('bills');
                }}
                className={`px-3 py-1.5 rounded-md text-xs font-semibold whitespace-nowrap transition-colors ${
                  partyType === 'Customer' ? 'bg-white text-emerald-800 shadow-xs' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Customer Khata (بنام)
              </button>
            )}
            {canSupplier && (
              <button
                type="button"
                onClick={() => {
                  setPartyType('Supplier');
                  setDueFilter('all');
                  setDetailTab('ledger');
                }}
                className={`px-3 py-1.5 rounded-md text-xs font-semibold whitespace-nowrap transition-colors ${
                  partyType === 'Supplier' ? 'bg-white text-emerald-800 shadow-xs' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Supplier Khata (جمع)
              </button>
            )}
          </div>

          {canManageCreditRules && summary && partyType === 'Customer' && (
            <button
              type="button"
              disabled={settingsBusy}
              onClick={toggleHardBlock}
              className={`px-3 py-1.5 rounded-lg border text-xs font-semibold inline-flex items-center gap-1.5 whitespace-nowrap ${
                summary.settings.hardBlockOverdue
                  ? 'border-rose-300 bg-rose-50 text-rose-800'
                  : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
              }`}
            >
              <Lock className="w-3.5 h-3.5" />
              <span>Hard Block Overdue: {summary.settings.hardBlockOverdue ? 'ON' : 'OFF'}</span>
            </button>
          )}
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <input
            type="date"
            value={from}
            onChange={(e) => setFrom(e.target.value)}
            aria-label="From date"
            className="px-2 py-1.5 border border-slate-300 rounded-lg text-xs bg-white"
          />
          <span className="text-xs text-slate-400">–</span>
          <input
            type="date"
            value={to}
            onChange={(e) => setTo(e.target.value)}
            aria-label="To date"
            className="px-2 py-1.5 border border-slate-300 rounded-lg text-xs bg-white"
          />
          {onQuickCreateParty && (
            <button
              type="button"
              onClick={() => {
                setQaArea(areas[0] || '');
                setQaName('');
                setQaPhone('');
                setQaGuarantor('');
                setQaOpen(true);
              }}
              className="px-3 py-1.5 rounded-lg border border-emerald-300 bg-emerald-50 hover:bg-emerald-100 text-emerald-900 text-xs font-semibold whitespace-nowrap"
            >
              + Quick Add {partyType}
            </button>
          )}
          <button
            type="button"
            onClick={onBackPos}
            className="px-3 py-1.5 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold inline-flex items-center gap-1.5 whitespace-nowrap"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span>POS</span>
          </button>
        </div>
      </header>

      {/* Master-Detail Split */}
      <div className="flex-1 min-h-0 flex flex-col md:flex-row overflow-hidden">
        {/* LEFT MASTER RAIL */}
        <aside className="no-print w-full md:w-80 lg:w-96 bg-white border-r border-slate-200 flex flex-col min-h-0 shrink-0">
          <div className="p-3 border-b border-slate-200 space-y-2 shrink-0">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={`Search ${partyType.toLowerCase()}, phone, C/o...`}
                className="w-full pl-8 pr-3 py-1.5 border border-slate-300 rounded-lg text-xs focus:outline-none focus:border-emerald-700"
              />
            </div>

            <div className="flex items-center gap-2">
              <select
                value={area}
                onChange={(e) => setArea(e.target.value)}
                className="flex-1 px-2 py-1.5 border border-slate-300 rounded-lg text-xs bg-white"
              >
                <option value="ALL">All Areas</option>
                {areas.map((a) => (
                  <option key={a} value={a}>{a}</option>
                ))}
              </select>

              {partyType === 'Customer' && (
                <div className="flex bg-slate-100 p-0.5 rounded-lg text-[11px] font-semibold">
                  {(['all', 'due', 'overdue'] as const).map((f) => (
                    <button
                      key={f}
                      type="button"
                      onClick={() => setDueFilter(f)}
                      className={`px-2 py-1 rounded-md capitalize whitespace-nowrap ${
                        dueFilter === f ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600'
                      }`}
                    >
                      {f}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>

          <div className="flex-1 overflow-y-auto divide-y divide-slate-100 min-h-0">
            {loadingList && <div className="p-4 text-xs text-slate-400">Loading accounts...</div>}
            {!loadingList && error && <div className="p-4 text-xs text-rose-700">{error}</div>}
            {!loadingList && !error && filteredRows.map((row) => {
              const selected = activeRow?.id === row.id;
              return (
                <button
                  key={row.id}
                  type="button"
                  onClick={() => setSelectedId(row.id)}
                  className={`w-full px-3.5 py-3 text-left transition-colors ${
                    selected ? 'bg-emerald-50' : 'hover:bg-slate-50'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className={`text-xs font-bold truncate ${selected ? 'text-emerald-900' : 'text-slate-900'}`}>
                        {row.name}
                      </div>
                      <div className="text-[11px] text-slate-500 truncate mt-0.5">
                        {row.area}{row.guarantor ? ` · ${row.guarantor}` : ''}
                      </div>
                    </div>
                    <div className="text-right shrink-0 tabular-nums">
                      <div className={`text-xs font-bold ${
                        row.isOverdue ? 'text-rose-700' : row.closingBalance > 0 ? 'text-amber-800' : 'text-slate-900'
                      }`}>
                        Rs. {fmt(Math.abs(row.closingBalance))}
                      </div>
                      <div className="text-[10px] text-slate-500">
                        {row.isOverdue
                          ? `Overdue ${row.overdueDays}d`
                          : Math.round(row.closingBalance) === 0
                          ? 'Settled'
                          : row.closingBalance > 0
                          ? 'بنام / Dr'
                          : 'جمع / Cr'}
                      </div>
                    </div>
                  </div>
                </button>
              );
            })}
            {!loadingList && !error && !filteredRows.length && (
              <div className="p-6 text-center text-xs text-slate-400">
                No {partyType.toLowerCase()} accounts match your filter.
              </div>
            )}
          </div>
        </aside>

        {/* RIGHT DETAIL PANEL */}
        <section className="flex-1 min-w-0 overflow-y-auto p-4 md:p-5 space-y-4">
          {!activeRow && !loadingList && (
            <div className="h-64 bg-white rounded-xl border border-slate-200 flex items-center justify-center text-xs text-slate-400">
              Select a {partyType.toLowerCase()} from the list to view Khata details.
            </div>
          )}

          {activeRow && (
            <>
              {/* Detail Header & Actions */}
              <div className="bg-white rounded-xl border border-slate-200 p-4 flex flex-wrap items-start justify-between gap-3">
                <div className="flex items-start gap-3 min-w-0">
                  {logoDataUrl && (
                    <img
                      src={logoDataUrl}
                      alt="Shop logo"
                      className="hidden print:block w-10 h-10 rounded-lg object-contain border border-slate-200 bg-white p-0.5 shrink-0"
                    />
                  )}
                  <div className="space-y-1 min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <h1 className="text-lg font-bold text-slate-900">{activeRow.name}</h1>
                      <span className="font-mono text-xs text-slate-500">({activeRow.code})</span>
                      {activeRow.consistent && (
                        <span className="no-print text-[11px] font-semibold text-emerald-700 inline-flex items-center gap-1">
                          <CheckCircle2 className="w-3.5 h-3.5" />
                          <span>Matched</span>
                        </span>
                      )}
                    </div>
                    <div className="text-xs text-slate-600">
                      {activeRow.category} · {activeRow.area}
                      {activeRow.guarantor ? ` · ${activeRow.guarantor}` : ''}
                      {' · '}Last Tally: <span className="font-mono">{activeRow.lastTally}</span>
                      {activeRow.phone ? ` · ${activeRow.phone}` : ''}
                    </div>
                  </div>
                </div>

                <div className="no-print flex flex-wrap items-center gap-2">
                  {partyType === 'Supplier' && canPostPayment && (
                    <button
                      type="button"
                      onClick={openPurchaseModal}
                      className="px-3 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold inline-flex items-center gap-1.5 whitespace-nowrap"
                    >
                      <FilePlus2 className="w-3.5 h-3.5" />
                      <span>New Purchase Bill</span>
                    </button>
                  )}

                  {canPostPayment && (
                    <button
                      type="button"
                      onClick={openPayModal}
                      className="px-3 py-1.5 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold inline-flex items-center gap-1.5 whitespace-nowrap"
                    >
                      <Wallet className="w-3.5 h-3.5" />
                      <span>{partyType === 'Customer' ? 'Receive Udhar Payment' : 'Pay Supplier'}</span>
                    </button>
                  )}

                  {partyType === 'Supplier' && (user.role === 'Owner' || user.perms.expiry_return || user.perms.inventory) && (
                    <button
                      type="button"
                      onClick={openExpiryReturnModal}
                      className="px-3 py-1.5 rounded-lg border border-rose-300 bg-rose-50 hover:bg-rose-100 text-rose-800 text-xs font-semibold inline-flex items-center gap-1.5 whitespace-nowrap"
                    >
                      <RotateCcw className="w-3.5 h-3.5" />
                      <span>Expiry Return</span>
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() =>
                      onWhatsApp(
                        activeRow.phone,
                        `Assalam-o-Alaikum ${activeRow.name},\n${shopName} Khata Reminder (${from} to ${to}):\nClosing Balance: Rs. ${formatUrduDrCr(activeRow.closingBalance)}${activeRow.earliestOverduePromise ? `\nPromised Date: ${activeRow.earliestOverduePromise}` : ''}\nLast Tally: ${activeRow.lastTally}\n\n${GRAFINO_AGRO_BRAND.sentVia}`,
                        'Manual 1-Click WhatsApp Reminder'
                      )
                    }
                    className="px-3 py-1.5 rounded-lg border border-emerald-300 bg-emerald-50 hover:bg-emerald-100 text-emerald-900 text-xs font-semibold inline-flex items-center gap-1.5 whitespace-nowrap"
                  >
                    <MessageCircle className="w-3.5 h-3.5" />
                    <span>WhatsApp</span>
                  </button>

                  {canOpenLedger && (
                    <button
                      type="button"
                      onClick={() => onOpenLedger(activeRow.id, from, to)}
                      className="px-3 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 text-xs font-semibold inline-flex items-center gap-1.5 whitespace-nowrap"
                    >
                      <Printer className="w-3.5 h-3.5" />
                      <span>15-Col Print</span>
                    </button>
                  )}

                  {!activeRow.isSystem && activeRow.category !== 'Cash' && (
                    <button
                      type="button"
                      onClick={() => {
                        setDelKhataPin('');
                        setDelKhataError('');
                        setDelKhataOpen(true);
                      }}
                      className="px-3 py-1.5 rounded-lg border border-rose-200 bg-rose-50 hover:bg-rose-100 text-rose-700 text-xs font-semibold inline-flex items-center gap-1.5 whitespace-nowrap"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      <span>Delete Khata</span>
                    </button>
                  )}
                </div>
              </div>

              {/* KPI Cards */}
              {partyType === 'Customer' ? (
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div className="bg-white p-4 rounded-xl border border-slate-200">
                    <div className="text-[11px] font-medium text-slate-500">Total Due (بنام)</div>
                    <div className="text-xl font-bold text-amber-800 mt-1 tabular-nums">
                      Rs. {fmt(Math.max(0, activeRow.closingBalance))}
                    </div>
                  </div>
                  <div className="bg-white p-4 rounded-xl border border-slate-200">
                    <div className="text-[11px] font-medium text-slate-500">Collected (Period)</div>
                    <div className="text-xl font-bold text-emerald-800 mt-1 tabular-nums">
                      Rs. {fmt(detail?.summaryStats?.totalCollected ?? activeRow.periodCredit)}
                    </div>
                  </div>
                  <div className="bg-white p-4 rounded-xl border border-slate-200">
                    <div className="text-[11px] font-medium text-slate-500">Overdue / Promise</div>
                    <div className={`text-xl font-bold mt-1 tabular-nums ${activeRow.isOverdue ? 'text-rose-700' : 'text-slate-900'}`}>
                      {activeRow.isOverdue ? `${activeRow.overdueDays}d Overdue` : 'Clear'}
                    </div>
                    {activeRow.earliestOverduePromise && (
                      <div className="text-[11px] text-rose-700 font-mono mt-0.5">
                        Due: {activeRow.earliestOverduePromise}
                      </div>
                    )}
                  </div>
                </div>
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div className="bg-white p-4 rounded-xl border border-slate-200">
                    <div className="text-[11px] font-medium text-slate-500">Total Purchases</div>
                    <div className="text-xl font-bold text-slate-900 mt-1 tabular-nums">
                      Rs. {fmt(detail?.summaryStats?.totalPurchases ?? activeRow.periodCredit)}
                    </div>
                  </div>
                  <div className="bg-white p-4 rounded-xl border border-slate-200">
                    <div className="text-[11px] font-medium text-slate-500">Paid (Period)</div>
                    <div className="text-xl font-bold text-emerald-800 mt-1 tabular-nums">
                      Rs. {fmt(detail?.summaryStats?.totalPaid ?? activeRow.periodDebit)}
                    </div>
                  </div>
                  <div className="bg-white p-4 rounded-xl border border-slate-200">
                    <div className="text-[11px] font-medium text-slate-500">Payable (جمع)</div>
                    <div className="text-xl font-bold text-rose-800 mt-1 tabular-nums">
                      Rs. {fmt(Math.max(0, -activeRow.closingBalance))}
                    </div>
                  </div>
                </div>
              )}

              {/* Credit Limit Utilization Bar (Customers) */}
              {partyType === 'Customer' && activeRow.limitAmount > 0 && (
                <div className="bg-white rounded-xl border border-slate-200 p-4 space-y-2">
                  <div className="flex items-center justify-between text-xs tabular-nums">
                    <span className="font-semibold text-slate-800">Credit Limit Usage</span>
                    <span className={creditPct >= 90 ? 'font-bold text-rose-700' : 'text-slate-600'}>
                      Rs. {fmt(Math.max(0, activeRow.closingBalance))} / Rs. {fmt(activeRow.limitAmount)} ({creditPct}%)
                    </span>
                  </div>
                  <div className="h-2.5 w-full rounded-full bg-slate-100 overflow-hidden">
                    <div
                      className={`h-full rounded-full transition-all ${
                        creditPct >= 95 ? 'bg-rose-600' : creditPct >= 75 ? 'bg-amber-500' : 'bg-emerald-600'
                      }`}
                      style={{ width: `${creditPct}%` }}
                    />
                  </div>
                </div>
              )}

              {/* Tabs & Ledger Content */}
              <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
                <div className="no-print px-4 py-2.5 border-b border-slate-200 flex items-center justify-between gap-2">
                  <div className="flex gap-1 bg-slate-100 p-1 rounded-lg">
                    {partyType === 'Customer' && (
                      <button
                        type="button"
                        onClick={() => setDetailTab('bills')}
                        className={`px-3 py-1 rounded-md text-xs font-semibold ${
                          detailTab === 'bills' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600'
                        }`}
                      >
                        Udhar Bills ({detail?.bills?.length || 0})
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setDetailTab('ledger')}
                      className={`px-3 py-1 rounded-md text-xs font-semibold ${
                        partyType === 'Supplier' || detailTab === 'ledger'
                          ? 'bg-white text-slate-900 shadow-xs'
                          : 'text-slate-600'
                      }`}
                    >
                      Khata Ledger ({detail?.rows.length || 0})
                    </button>
                  </div>
                  <button
                    type="button"
                    onClick={() => window.print()}
                    className="px-2.5 py-1 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-xs font-medium text-slate-700 inline-flex items-center gap-1"
                  >
                    <Printer className="w-3 h-3" />
                    <span>Print Statement</span>
                  </button>
                </div>

                {loadingDetail ? (
                  <div className="p-8 text-center text-xs text-slate-400">Loading ledger...</div>
                ) : partyType === 'Customer' && detailTab === 'bills' ? (
                  <div className="overflow-x-auto">
                    <table className="w-full min-w-[600px] text-xs">
                      <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                        <tr>
                          <th className="px-3 py-2 text-left font-semibold">Bill #</th>
                          <th className="px-3 py-2 text-left font-semibold">Date</th>
                          <th className="px-3 py-2 text-left font-semibold">Promised Date</th>
                          <th className="px-3 py-2 text-right font-semibold">Bill Total</th>
                          <th className="px-3 py-2 text-right font-semibold">Paid</th>
                          <th className="px-3 py-2 text-right font-semibold">Credit Added</th>
                          <th className="px-3 py-2 text-left font-semibold">Status</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {(detail?.bills || []).map((b) => (
                          <tr key={b.voucherNo} className="hover:bg-slate-50">
                            <td className="px-3 py-2.5 font-mono font-semibold text-slate-900 whitespace-nowrap">{b.voucherNo}</td>
                            <td className="px-3 py-2.5 whitespace-nowrap">{b.date}</td>
                            <td className="px-3 py-2.5 font-mono whitespace-nowrap">{b.promiseDate || '-'}</td>
                            <td className="px-3 py-2.5 text-right tabular-nums whitespace-nowrap">Rs. {fmt(b.total)}</td>
                            <td className="px-3 py-2.5 text-right tabular-nums text-emerald-800 whitespace-nowrap">Rs. {fmt(b.cashReceived)}</td>
                            <td className="px-3 py-2.5 text-right tabular-nums font-bold text-amber-800 whitespace-nowrap">Rs. {fmt(b.creditAmount)}</td>
                            <td className="px-3 py-2.5 whitespace-nowrap">
                              {b.isOverdue ? (
                                <span className="text-rose-700 font-semibold inline-flex items-center gap-1">
                                  <AlertTriangle className="w-3.5 h-3.5" />
                                  <span>Overdue {b.overdueDays}d</span>
                                </span>
                              ) : (
                                <span className="text-slate-600">Open</span>
                              )}
                            </td>
                          </tr>
                        ))}
                        {!(detail?.bills || []).length && (
                          <tr>
                            <td colSpan={7} className="py-8 text-center text-slate-400">
                              No credit bills in selected date range.
                            </td>
                          </tr>
                        )}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full min-w-[600px] print:min-w-0 text-xs print-table">
                      <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                        <tr>
                          <th className="px-3 py-2 text-left font-semibold">Voucher</th>
                          <th className="px-3 py-2 text-left font-semibold">Date</th>
                          <th className="px-3 py-2 text-left font-semibold">Entry / Item</th>
                          <th className="px-3 py-2 text-right font-semibold">
                            {partyType === 'Supplier' ? '- PAID / RET' : '+ DEBIT'}
                          </th>
                          <th className="px-3 py-2 text-right font-semibold">
                            {partyType === 'Supplier' ? '+ BILL' : '- CREDIT'}
                          </th>
                          <th className="px-3 py-2 text-right font-semibold">Running Balance</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        <tr className="bg-slate-50/70 font-semibold">
                          <td colSpan={5} className="px-3 py-2">Opening Balance (before {from})</td>
                          <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap">Rs. {formatDrCr(detail?.openingBalance ?? 0)}</td>
                        </tr>
                        {(detail?.rows || []).map((r, idx) => (
                          <tr key={`${r.voucherNo}-${idx}`} className="hover:bg-slate-50">
                            <td className="px-3 py-2 font-mono whitespace-nowrap">
                              <span className="inline-flex items-center gap-1">
                                {r.isLocked && <Lock className="w-3 h-3 text-slate-400 shrink-0" />}
                                <span>{r.voucherNo}</span>
                              </span>
                            </td>
                            <td className="px-3 py-2 whitespace-nowrap">{r.date}</td>
                            <td className="px-3 py-2">
                              <span className="font-medium text-slate-900">{r.product || r.type}</span>
                              {r.remarks ? <span className="text-slate-500"> · {r.remarks}</span> : null}
                            </td>
                            <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap text-slate-800">
                              {r.debit > 0 ? `Rs. ${fmt(r.debit)}` : '-'}
                            </td>
                            <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap text-emerald-800">
                              {r.credit > 0 ? `Rs. ${fmt(r.credit)}` : '-'}
                            </td>
                            <td className="px-3 py-2 text-right tabular-nums font-bold whitespace-nowrap">
                              Rs. {formatDrCr(r.balance)}
                            </td>
                          </tr>
                        ))}
                        {!(detail?.rows || []).length && (
                          <tr>
                            <td colSpan={6} className="py-8 text-center text-slate-400">
                              No ledger entries in selected date range.
                            </td>
                          </tr>
                        )}
                        {detail && (
                          <tr className="bg-slate-100 font-bold">
                            <td colSpan={3} className="px-3 py-2">Period Totals &amp; Closing Balance</td>
                            <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap">
                              Rs. {fmt(detail.periodDebit)}
                            </td>
                            <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap text-emerald-800">
                              Rs. {fmt(detail.periodCredit)}
                            </td>
                            <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap">
                              Rs. {formatDrCr(detail.closingBalance)}
                            </td>
                          </tr>
                        )}
                      </tbody>
                    </table>

                    <GrafinoAgroFooterLine receiptFooter={receiptFooter} className="px-4 pb-3" />

                    {/* Printable Urdu Balance Confirmation Block */}
                    <div className="print-break hidden print:block p-6 mt-6 border-t-2 border-dashed border-slate-300" dir="rtl">
                      <h2 className="urdu-font text-lg font-bold text-center">
                        تصدیقی بیلنس شیٹ: {activeRow.name}
                      </h2>
                      <p className="urdu-font text-xs text-center mt-1">
                        اختتامی بیلنس: روپے {Math.round(activeRow.closingBalance) === 0 ? '0 (صفر)' : `${fmt(Math.abs(activeRow.closingBalance))} (${activeRow.closingBalance > 0 ? 'بنام' : 'جمع'})`}
                      </p>
                      <div className="grid grid-cols-2 gap-4 mt-4">
                        <div className="border-2 border-slate-800 rounded-xl p-4 text-center">
                          <div className="urdu-font font-bold text-base">متفق</div>
                          <div className="mt-10 border-t border-slate-400 pt-1 urdu-font text-[11px]">دستخط و مہر</div>
                        </div>
                        <div className="border-2 border-slate-800 rounded-xl p-4 text-center">
                          <div className="urdu-font font-bold text-base">غیر متفق</div>
                          <div className="mt-10 border-t border-slate-400 pt-1 urdu-font text-[11px]">دستخط و مہر</div>
                        </div>
                      </div>
                      <GrafinoAgroFooterLine receiptFooter={receiptFooter} />
                    </div>
                  </div>
                )}
              </div>
            </>
          )}
        </section>
      </div>

      {/* Receive Udhar / Pay Supplier Modal */}
      <Modal
        open={payOpen}
        title={activeRow ? `${partyType === 'Customer' ? 'Receive Udhar Payment' : 'Pay Supplier'}: ${activeRow.name}` : ''}
        onClose={() => setPayOpen(false)}
        maxWidthClass="max-w-md"
        footer={
          <>
            <button type="button" onClick={() => setPayOpen(false)} className="px-3.5 py-1.5 rounded-lg border border-slate-200 text-xs font-medium">
              Cancel
            </button>
            <button type="submit" form="khata-pay-form" disabled={payBusy} className="px-4 py-1.5 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold disabled:opacity-60">
              {payBusy ? 'Posting...' : 'Post Immutable Voucher'}
            </button>
          </>
        }
      >
        {activeRow && (
          <form id="khata-pay-form" onSubmit={handleSubmitPay} className="space-y-3">
            <div className="p-3 rounded-lg bg-slate-50 border border-slate-200 flex justify-between text-xs tabular-nums">
              <span className="text-slate-600">Current Balance</span>
              <span className="font-bold text-slate-900">
                Rs. {formatUrduDrCr(activeRow.closingBalance)}
              </span>
            </div>
            <div>
              <label className="block text-[11px] font-semibold mb-1">Mode</label>
              <select
                value={payMode}
                onChange={(e) => setPayMode(e.target.value as typeof payMode)}
                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs bg-white"
              >
                {partyType === 'Customer' ? (
                  <>
                    <option value="Cash Receipt">Cash Receipt (Recovery)</option>
                    <option value="Online Banking">Online Banking Receipt</option>
                  </>
                ) : (
                  <>
                    <option value="Cash Payment">Cash Payment</option>
                    <option value="Bank Payment">Bank Payment</option>
                  </>
                )}
              </select>
            </div>
            {(payMode === 'Online Banking' || payMode === 'Bank Payment') && (
              <div>
                <label className="block text-[11px] font-semibold mb-1">Bank Account</label>
                <select
                  value={payBankId}
                  onChange={(e) => setPayBankId(e.target.value)}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs bg-white"
                >
                  {bankAccounts.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.name} ({b.code})
                    </option>
                  ))}
                  {!bankAccounts.length && <option value="">No banks configured</option>}
                </select>
              </div>
            )}
            <div>
              <label className="block text-[11px] font-semibold mb-1">Amount (PKR)</label>
              <input
                type="number"
                required
                min={1}
                step="0.01"
                value={payAmt}
                onChange={(e) => setPayAmt(e.target.value)}
                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm font-bold tabular-nums"
              />
            </div>
            <div>
              <label className="block text-[11px] font-semibold mb-1">Slip / Reference Note</label>
              <input
                type="text"
                value={payRef}
                onChange={(e) => setPayRef(e.target.value)}
                placeholder="Optional bank slip or receipt note"
                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs"
              />
            </div>
          </form>
        )}
      </Modal>

      {/* New Purchase Bill Modal (Supplier Khata) */}
      <Modal
        open={purOpen}
        title={`New Purchase Bill: ${activeRow?.name || ''}`}
        onClose={() => setPurOpen(false)}
        maxWidthClass="max-w-lg"
        footer={
          <>
            <button type="button" onClick={() => setPurOpen(false)} className="px-3.5 py-1.5 rounded-lg border border-slate-200 text-xs font-medium">
              Cancel
            </button>
            <button type="submit" form="sup-purchase-form" disabled={purBusy} className="px-4 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold disabled:opacity-60">
              {purBusy ? 'Saving...' : 'Post Purchase Bill & Stock In'}
            </button>
          </>
        }
      >
        <form id="sup-purchase-form" onSubmit={handleSubmitPurchase} className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div className="sm:col-span-2">
            <label className="block text-[11px] font-semibold mb-1">Product</label>
            <select
              value={purProdId}
              onChange={(e) => {
                setPurProdId(e.target.value);
                const p = products.find((x) => x.id === e.target.value);
                if (p) setPurRate(String(p.purchasePrice ?? Math.round(p.salePrice * 0.8)));
              }}
              className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs bg-white"
            >
              {products.map((p) => (
                <option key={p.id} value={p.id}>{p.name} ({p.pack})</option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-[11px] font-semibold mb-1">Batch No</label>
            <input required value={purBatchNo} onChange={(e) => setPurBatchNo(e.target.value)} className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs font-mono" />
          </div>
          <div>
            <label className="block text-[11px] font-semibold mb-1">Expiry Date</label>
            <input required type="date" value={purExpiry} onChange={(e) => setPurExpiry(e.target.value)} className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs" />
          </div>
          <div>
            <label className="block text-[11px] font-semibold mb-1">Store</label>
            <select value={purStore} onChange={(e) => setPurStore(e.target.value)} className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs bg-white">
              {(activeStores.length ? activeStores : [{ id: 'Shop', name: 'Shop' }]).map((s) => (
                <option key={s.id} value={s.name}>{s.name}</option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-[11px] font-semibold mb-1">Qty (Units)</label>
            <input required type="number" min={1} value={purQty} onChange={(e) => setPurQty(e.target.value)} className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs font-bold tabular-nums" />
          </div>
          <div>
            <label className="block text-[11px] font-semibold mb-1">Purchase Rate (PKR)</label>
            <input required type="number" min={0} step="0.01" value={purRate} onChange={(e) => setPurRate(e.target.value)} className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs font-bold tabular-nums" />
          </div>
          <div>
            <label className="block text-[11px] font-semibold mb-1">Cash Paid Now (PKR)</label>
            <input type="number" min={0} step="0.01" value={purPaid} onChange={(e) => setPurPaid(e.target.value)} className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs tabular-nums" />
          </div>
          <div className="col-span-2">
            <label className="block text-[11px] font-semibold mb-1">Remarks / Invoice Ref</label>
            <input value={purRemarks} onChange={(e) => setPurRemarks(e.target.value)} placeholder="Optional supplier bill #" className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs" />
          </div>
          <div className="col-span-2 p-2.5 rounded-lg bg-slate-50 border border-slate-200 flex justify-between text-xs tabular-nums">
            <span className="text-slate-600">Bill Total</span>
            <strong className="text-slate-900">Rs. {fmt(Number(purQty || 0) * Number(purRate || 0), 2)}</strong>
          </div>
        </form>
      </Modal>

      {/* Supplier Expiry Return Modal */}
      <Modal
        open={retOpen}
        title={`Expiry / Purchase Return: ${activeRow?.name || ''}`}
        onClose={() => setRetOpen(false)}
        maxWidthClass="max-w-md"
        footer={
          <>
            <button type="button" onClick={() => setRetOpen(false)} className="px-3.5 py-1.5 rounded-lg border border-slate-200 text-xs font-medium">
              Cancel
            </button>
            <button type="submit" form="sup-ret-form" disabled={retBusy || !retBatchId} className="px-4 py-1.5 rounded-lg bg-rose-700 hover:bg-rose-800 text-white text-xs font-semibold disabled:opacity-60">
              {retBusy ? 'Returning...' : 'Post Expiry Return'}
            </button>
          </>
        }
      >
        <form id="sup-ret-form" onSubmit={handleSubmitExpiryReturn} className="space-y-3">
          <div>
            <label className="block text-[11px] font-semibold mb-1">Batch to Return</label>
            <select
              value={retBatchId}
              onChange={(e) => setRetBatchId(e.target.value)}
              className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs bg-white"
            >
              {supplierBatches.map((b) => {
                const prod = products.find((p) => p.id === b.productId);
                const d = daysLeft(workingDate, b.expiry);
                return (
                  <option key={b.id} value={b.id}>
                    {prod?.name || b.productId} · {b.batchNo} ({b.qty}u · {d < 0 ? 'EXPIRED' : `${d}d left`})
                  </option>
                );
              })}
            </select>
          </div>
          <div>
            <label className="block text-[11px] font-semibold mb-1">Remarks</label>
            <input
              value={retRemarks}
              onChange={(e) => setRetRemarks(e.target.value)}
              placeholder="e.g. Expired batch credit claim"
              className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs"
            />
          </div>
        </form>
      </Modal>

      {/* Quick Add Customer / Supplier Modal */}
      <Modal
        open={qaOpen}
        title={`Quick Add ${partyType}`}
        onClose={() => setQaOpen(false)}
        maxWidthClass="max-w-sm"
        footer={
          <>
            <button type="button" onClick={() => setQaOpen(false)} className="px-3.5 py-1.5 rounded-lg border border-slate-200 text-xs">
              Cancel
            </button>
            <button type="submit" form="khata-qa-form" disabled={qaBusy} className="px-4 py-1.5 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold disabled:opacity-60">
              {qaBusy ? 'Saving...' : `Create ${partyType}`}
            </button>
          </>
        }
      >
        <form
          id="khata-qa-form"
          onSubmit={async (e) => {
            e.preventDefault();
            if (!onQuickCreateParty || !qaName.trim()) return;
            setQaBusy(true);
            try {
              const newId = await onQuickCreateParty(
                {
                  name: qaName.trim(),
                  category: partyType,
                  roles: [partyType],
                  area: qaArea || areas[0] || 'General',
                  phone: qaPhone.trim(),
                  guarantor: qaGuarantor.trim(),
                  limitAmount: 0,
                },
                generateIdempotencyKey('khata-party'),
                `Quick add ${partyType}: ${qaName.trim()}`
              );
              setQaOpen(false);
              loadSummary();
              if (typeof newId === 'string' && newId) setSelectedId(newId);
            } catch (err) {
              onNotify(err instanceof Error ? err.message : 'Failed to create party.', 'error');
            } finally {
              setQaBusy(false);
            }
          }}
          className="space-y-3"
        >
          <input required autoFocus value={qaName} onChange={(e) => setQaName(e.target.value)} placeholder={`${partyType} Name`} className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs" />
          <input value={qaPhone} onChange={(e) => setQaPhone(e.target.value)} placeholder="Phone / WhatsApp" className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs" />
          <select value={qaArea} onChange={(e) => setQaArea(e.target.value)} className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs bg-white">
            {areas.map((a) => (
              <option key={a} value={a}>{a}</option>
            ))}
          </select>
          <input value={qaGuarantor} onChange={(e) => setQaGuarantor(e.target.value)} placeholder="Guarantor / C/o (optional)" className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs" />
        </form>
      </Modal>

      {/* Owner-PIN Guarded Delete Khata Modal */}
      <Modal
        open={delKhataOpen && Boolean(activeRow)}
        title={`Delete Khata: ${activeRow?.name || ''}`}
        onClose={() => {
          setDelKhataOpen(false);
          setDelKhataPin('');
          setDelKhataError('');
        }}
        maxWidthClass="max-w-md"
        footer={
          <>
            <button
              type="button"
              onClick={() => {
                setDelKhataOpen(false);
                setDelKhataPin('');
                setDelKhataError('');
              }}
              className="px-3.5 py-1.5 rounded-lg border border-slate-200 text-xs font-medium"
            >
              Cancel
            </button>
            <button
              type="submit"
              form="delete-khata-form"
              disabled={delKhataBusy}
              className="px-4 py-1.5 rounded-lg bg-rose-700 hover:bg-rose-800 text-white text-xs font-semibold disabled:opacity-60"
            >
              {delKhataBusy ? 'Deleting...' : 'Confirm Delete Khata'}
            </button>
          </>
        }
      >
        {activeRow && (
          <form id="delete-khata-form" onSubmit={handleConfirmDeleteKhata} className="space-y-3">
            <div className="p-3 rounded-lg bg-rose-50 border border-rose-200 text-xs text-rose-900 space-y-1">
              <div className="font-bold flex items-center gap-1.5">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                <span>Permanent Delete Warning</span>
              </div>
              <p>
                Deleting <strong>{activeRow.name}</strong> ({activeRow.code}) will remove this Khata account and{' '}
                <strong>{activeRow.txCount}</strong> linked transaction(s). Current balance:{' '}
                <strong>Rs. {formatUrduDrCr(activeRow.closingBalance)}</strong>. This action is logged as{' '}
                <code className="font-mono">KHATA_DELETED</code>.
              </p>
            </div>
            <div>
              <label className="block text-[11px] font-semibold text-slate-700 mb-1">Owner PIN *</label>
              <input
                type="password"
                autoFocus
                autoComplete="new-password"
                value={delKhataPin}
                onChange={(e) => setDelKhataPin(e.target.value)}
                placeholder="Enter Owner PIN to confirm"
                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm font-mono"
              />
            </div>
            {delKhataError && (
              <div className="text-xs font-medium text-rose-700 bg-rose-50 border border-rose-200 rounded-lg px-3 py-2">
                {delKhataError}
              </div>
            )}
          </form>
        )}
      </Modal>
    </div>
  );
}
