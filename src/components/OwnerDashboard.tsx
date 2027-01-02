import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  FileDown,
  Lock,
  Menu,
  MessageSquare,
  PackageX,
  Printer,
  Search,
  ShieldAlert,
  X,
} from 'lucide-react';
import { CashShiftModal, type CashShiftModalMode } from './CashShiftModal.tsx';
import { KisanShopReceipt } from './KisanShopReceipt.tsx';
import {
  fetchCashShiftStatus,
  fetchOwnerDashboard,
  fetchOwnerSalesHistory,
  type CashShiftStatus,
} from '../lib/api.ts';
import { fmt } from '../lib/format.ts';
import { printKisanReceipt, saveKisanReceiptPdf } from '../lib/receiptPrint.ts';
import type {
  OwnerDashboardResponse,
  PaperSizeOption,
  ReceiptData,
  ReceiptSettings,
  SalesHistoryRow,
} from '../types/domain.ts';

interface OwnerDashboardProps {
  workingDate?: string;
  logoDataUrl?: string;
  receiptSettings?: Partial<ReceiptSettings> | null;
  receiptFooter?: string;
  onOpenMenu: () => void;
  onBackPos: () => void;
  onOpenAlerts?: () => void;
  onOpenAi?: () => void;
  onNotify?: (msg: string, tone?: 'success' | 'warning' | 'error' | 'info') => void;
}

function toReceiptData(row: SalesHistoryRow): ReceiptData {
  return {
    voucherNo: row.voucherNo,
    date: row.date,
    type: row.type,
    customerName: row.customerName,
    customerPhone: row.customerPhone || undefined,
    items: row.items,
    subtotal: row.subtotal,
    discountTotal: row.discountTotal,
    grandTotal: row.grandTotal,
    cashReceived: row.cashReceived,
    remarks: row.remarks || undefined,
  };
}

export function OwnerDashboard({
  workingDate: propWorkingDate,
  logoDataUrl,
  receiptSettings,
  receiptFooter,
  onOpenMenu,
  onBackPos,
  onOpenAlerts,
  onOpenAi,
  onNotify,
}: OwnerDashboardProps) {
  const [data, setData] = useState<OwnerDashboardResponse | null>(null);
  const [salesHistory, setSalesHistory] = useState<SalesHistoryRow[]>([]);
  const [apiWorkingDate, setApiWorkingDate] = useState('');
  const [shift, setShift] = useState<CashShiftStatus | null>(null);
  const [shiftModalMode, setShiftModalMode] = useState<CashShiftModalMode | null>(null);
  const [shiftNotice, setShiftNotice] = useState<{ msg: string; tone: string } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  // Sales History Filters
  const [todayOnly, setTodayOnly] = useState(false);
  const [monthFilter, setMonthFilter] = useState('');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [salesSearch, setSalesSearch] = useState('');

  // Receipt Re-Print / Save PDF host
  const receiptHostRef = useRef<HTMLDivElement>(null);
  const [activeReceipt, setActiveReceipt] = useState<ReceiptData | null>(null);
  const [receiptBusyKey, setReceiptBusyKey] = useState<string | null>(null);
  const paperSize: PaperSizeOption = receiptSettings?.paperSize || 'A5';

  const effectiveToday = propWorkingDate || apiWorkingDate || new Date().toISOString().slice(0, 10);

  const loadDashboard = useCallback(() => {
    let active = true;
    setLoading(true);
    Promise.all([
      fetchOwnerDashboard(),
      fetchCashShiftStatus().catch(() => null),
      fetchOwnerSalesHistory().catch(() => ({ workingDate: '', sales: [] as SalesHistoryRow[] })),
    ])
      .then(([res, shiftRes, salesRes]) => {
        if (!active) return;
        setData(res);
        if (shiftRes) setShift(shiftRes.shift);
        setSalesHistory(salesRes.sales || []);
        if (salesRes.workingDate) setApiWorkingDate(salesRes.workingDate);
      })
      .catch((err) => {
        if (active) setError(err instanceof Error ? err.message : 'Access denied.');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => loadDashboard(), [loadDashboard]);

  const handleShiftNotify = (msg: string, tone: 'success' | 'error' | 'warning' | 'info' = 'success') => {
    setShiftNotice({ msg, tone });
    if (onNotify) onNotify(msg, tone);
    window.setTimeout(() => setShiftNotice((prev) => (prev?.msg === msg ? null : prev)), 4000);
  };

  const filteredSales = useMemo(() => {
    const q = salesSearch.trim().toLowerCase();
    return salesHistory.filter((s) => {
      if (todayOnly && s.date !== effectiveToday) return false;
      if (monthFilter && !s.date.startsWith(monthFilter)) return false;
      if (fromDate && s.date < fromDate) return false;
      if (toDate && s.date > toDate) return false;
      if (q) {
        const hay = `${s.voucherNo} ${s.customerName} ${s.customerArea} ${s.policy} ${s.itemsSummary} ${s.items.map((i) => i.name).join(' ')}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [salesHistory, todayOnly, effectiveToday, monthFilter, fromDate, toDate, salesSearch]);

  const filteredSummary = useMemo(() => {
    let totalSales = 0;
    let totalCash = 0;
    let totalCredit = 0;
    for (const s of filteredSales) {
      totalSales += s.grandTotal;
      totalCash += Math.min(s.grandTotal, s.cashReceived);
      totalCredit += s.creditAmount;
    }
    return {
      count: filteredSales.length,
      totalSales,
      totalCash,
      totalCredit,
    };
  }, [filteredSales]);

  const hasSalesFilters = Boolean(todayOnly || monthFilter || fromDate || toDate || salesSearch.trim());

  const runHistoricalReceiptAction = async (row: SalesHistoryRow, action: 'print' | 'pdf') => {
    const busyKey = `${row.id}:${action}`;
    setReceiptBusyKey(busyKey);
    const receipt = toReceiptData(row);
    setActiveReceipt(receipt);
    await new Promise<void>((resolve) => window.setTimeout(resolve, 80));
    try {
      const html = receiptHostRef.current?.outerHTML;
      if (!html) {
        handleShiftNotify('Could not prepare receipt preview.', 'error');
        return;
      }
      if (action === 'print') {
        const res = await printKisanReceipt({
          receiptHtml: html,
          paperSize,
          deviceName: receiptSettings?.printerName,
          silent: false,
          title: `Bill ${row.voucherNo}`,
        });
        if (res.ok) {
          handleShiftNotify(res.mode === 'electron' ? `Sent ${row.voucherNo} to printer.` : `Print dialog opened for ${row.voucherNo}.`);
        } else {
          handleShiftNotify(res.error || 'Could not print receipt.', 'error');
        }
      } else {
        const safeVoucher = row.voucherNo.replace(/[^a-zA-Z0-9_-]/g, '_');
        const res = await saveKisanReceiptPdf({
          receiptHtml: html,
          paperSize,
          defaultFileName: `KisanShop-${safeVoucher}.pdf`,
          title: `Bill ${row.voucherNo}`,
        });
        if (!res.canceled) {
          if (res.ok) {
            handleShiftNotify(res.filePath ? `Saved PDF: ${res.filePath}` : `Choose "Save as PDF" for ${row.voucherNo}.`);
          } else {
            handleShiftNotify(res.error || 'Could not save PDF.', 'error');
          }
        }
      }
    } catch (err) {
      handleShiftNotify(err instanceof Error ? err.message : 'Receipt action failed.', 'error');
    } finally {
      setReceiptBusyKey(null);
    }
  };

  return (
    <div className="h-full overflow-y-auto bg-slate-50">
      <header className="bg-white border-b border-slate-200 px-5 py-3 flex items-center justify-between gap-4 sticky top-0 z-10">
        <div className="flex items-center gap-3 min-w-0">
          <button
            type="button"
            onClick={onOpenMenu}
            className="p-2 rounded-lg border border-slate-200 hover:bg-slate-50 text-slate-700"
            aria-label="Open menu"
          >
            <Menu className="w-4 h-4" />
          </button>
          <div>
            <h1 className="text-base font-bold text-slate-900">Owner Dashboard</h1>
            <p className="text-[11px] text-slate-500">
              Restricted to Owner role on server API · Cumulative cash, profit &amp; stock alerts
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          {onOpenAi && (
            <button
              type="button"
              onClick={onOpenAi}
              className="px-3.5 py-2 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold inline-flex items-center gap-1.5 whitespace-nowrap"
            >
              <MessageSquare className="w-3.5 h-3.5 text-emerald-400" />
              <span>Grafino 2.0 AI</span>
            </button>
          )}
          {shift && (
            <>
              {shift.shiftStatus === 'CLOSED' && (
                <button
                  type="button"
                  onClick={() => setShiftModalMode('reopen')}
                  className="px-3 py-2 rounded-lg border border-amber-300 bg-amber-50 hover:bg-amber-100 text-amber-900 text-xs font-semibold inline-flex items-center gap-1.5 whitespace-nowrap"
                >
                  <span>Re-Open Day</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => setShiftModalMode('close')}
                className="px-3 py-2 rounded-lg bg-slate-800 hover:bg-slate-900 text-white text-xs font-semibold inline-flex items-center gap-1.5 whitespace-nowrap"
              >
                <Lock className="w-3.5 h-3.5" />
                <span>Close Day</span>
              </button>
            </>
          )}
          {onOpenAlerts && (
            <button
              type="button"
              onClick={onOpenAlerts}
              className="px-3 py-2 rounded-lg border border-amber-300 bg-amber-50 hover:bg-amber-100 text-amber-900 text-xs font-semibold whitespace-nowrap"
            >
              Manage Alerts
            </button>
          )}
          <button
            type="button"
            onClick={onBackPos}
            className="px-3.5 py-2 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span>Back to POS</span>
          </button>
        </div>
      </header>

      <div className="p-5 max-w-7xl mx-auto space-y-5">
        {loading && (
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            {Array.from({ length: 8 }).map((_, i) => (
              <div key={i} className="h-24 rounded-xl bg-white border border-slate-200 animate-pulse" />
            ))}
          </div>
        )}

        {!loading && error && (
          <div className="p-6 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 flex items-center gap-3">
            <ShieldAlert className="w-5 h-5 shrink-0" />
            <div className="text-sm font-medium">{error}</div>
          </div>
        )}

        {!loading && data && (
          <>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
              {[
                { label: 'Net Sales (All Time)', value: `Rs. ${fmt(data.netSales)}`, cls: 'text-slate-900' },
                { label: 'Cumulative Cash in Hand', value: `Rs. ${fmt(data.cashInHand)}`, cls: 'text-emerald-800' },
                { label: 'Bank Balance', value: `Rs. ${fmt(data.bankBalance)}`, cls: 'text-slate-900' },
                { label: 'Est. Gross Profit', value: `Rs. ${fmt(data.estimatedGrossProfit)}`, cls: 'text-emerald-800' },
                { label: 'Total Udhar (Receivable)', value: `Rs. ${fmt(data.totalUdhar)}`, cls: 'text-amber-700' },
                { label: 'Payable to Suppliers', value: `Rs. ${fmt(data.totalPayable)}`, cls: 'text-slate-900' },
                {
                  label: 'Expiry Alerts',
                  value: `${data.expiredBatchCount} expired · ${data.expiringSoonBatchCount} soon`,
                  cls: data.expiredBatchCount > 0 ? 'text-rose-700' : 'text-amber-700',
                },
                {
                  label: 'Low Stock Alerts',
                  value: `${data.lowStockCount} product(s)`,
                  cls: data.lowStockCount > 0 ? 'text-amber-700' : 'text-emerald-800',
                },
              ].map((card) => (
                <div key={card.label} className="bg-white p-4 rounded-xl border border-slate-200">
                  <div className="text-[11px] font-medium text-slate-500">{card.label}</div>
                  <div className={`text-lg font-bold mt-1 tabular-nums ${card.cls}`}>{card.value}</div>
                </div>
              ))}
            </div>

            {shiftNotice && (
              <div
                className={`px-3.5 py-2 rounded-lg border text-xs font-medium ${
                  shiftNotice.tone === 'error'
                    ? 'bg-rose-50 border-rose-200 text-rose-800'
                    : shiftNotice.tone === 'warning'
                    ? 'bg-amber-50 border-amber-200 text-amber-900'
                    : 'bg-emerald-50 border-emerald-200 text-emerald-900'
                }`}
              >
                {shiftNotice.msg}
              </div>
            )}

            {shift && (
              <div className="bg-white rounded-xl border border-slate-200 p-3 grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
                <div>
                  <div className="text-[10px] font-medium text-slate-500">Expected Cash ({shift.drawerAccountName})</div>
                  <div className="text-sm font-bold text-slate-900 tabular-nums mt-0.5">
                    Rs. {fmt(shift.expectedDrawerCash)}
                  </div>
                </div>
                <div>
                  <div className="text-[10px] font-medium text-slate-500">Day Open ({shift.workingDate})</div>
                  <div className="text-xs font-semibold text-slate-800 tabular-nums mt-0.5">
                    {!shift.open
                      ? 'Pending'
                      : shift.open.status === 'skipped'
                      ? 'Skipped'
                      : `Rs. ${fmt(shift.open.actualCount || 0)} (${shift.open.variance === 0 ? 'Balanced' : `${shift.open.variance < 0 ? 'Short' : 'Excess'} ${fmt(Math.abs(shift.open.variance))}`})`}
                  </div>
                </div>
                <div>
                  <div className="text-[10px] font-medium text-slate-500">
                    Shift Status ({shift.workingDate}) · {shift.shiftStatus}
                  </div>
                  <div
                    className={`text-xs font-bold tabular-nums mt-0.5 ${
                      !shift.close
                        ? 'text-slate-500'
                        : shift.shiftStatus === 'REOPENED'
                        ? 'text-amber-700'
                        : shift.close.variance === 0
                        ? 'text-emerald-700'
                        : shift.close.variance < 0
                        ? 'text-rose-700'
                        : 'text-amber-700'
                    }`}
                  >
                    {!shift.close
                      ? 'Not closed yet'
                      : shift.shiftStatus === 'REOPENED'
                      ? `Re-Opened (Prev close Rs. ${fmt(shift.close.actualDrawerCash)})`
                      : shift.close.variance === 0
                      ? `Balanced (Actual Rs. ${fmt(shift.close.actualDrawerCash)})`
                      : `${shift.close.variance < 0 ? 'Short' : 'Excess'} Rs. ${fmt(Math.abs(shift.close.variance))} (Actual Rs. ${fmt(shift.close.actualDrawerCash)})`}
                  </div>
                </div>
              </div>
            )}

            {/* Expiry Alert & Low Stock Alert (replaces Stock Valuation Summary) */}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
                <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between bg-rose-50/50">
                  <h2 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                    <AlertTriangle className="w-4 h-4 text-rose-600" />
                    <span>Expiry Alert</span>
                  </h2>
                  <span className="text-xs font-semibold text-rose-700 tabular-nums">
                    {data.expiryAlerts.length} batch(es)
                  </span>
                </div>
                <div className="overflow-x-auto max-h-80">
                  <table className="w-full text-xs">
                    <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 sticky top-0">
                      <tr>
                        <th className="px-3 py-2 text-left font-semibold">Product / Batch</th>
                        <th className="px-3 py-2 text-left font-semibold">Store</th>
                        <th className="px-3 py-2 text-left font-semibold">Expiry</th>
                        <th className="px-3 py-2 text-right font-semibold">Qty (pcs)</th>
                        <th className="px-3 py-2 text-left font-semibold">Status</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {data.expiryAlerts.length === 0 ? (
                        <tr>
                          <td colSpan={5} className="px-4 py-8 text-center text-slate-500">
                            No expired or expiring batches within 45 days.
                          </td>
                        </tr>
                      ) : (
                        data.expiryAlerts.map((b) => {
                          const expired = b.daysLeft < 0;
                          return (
                            <tr key={b.batchId} className={expired ? 'bg-rose-50/40' : 'bg-amber-50/30'}>
                              <td className="px-3 py-2">
                                <div className="font-semibold text-slate-900">{b.productName}</div>
                                <div className="text-[11px] font-mono text-slate-500">
                                  {b.batchNo} · {b.company}
                                </div>
                              </td>
                              <td className="px-3 py-2 text-slate-700">{b.store}</td>
                              <td className="px-3 py-2 font-mono text-slate-700">{b.expiry}</td>
                              <td className="px-3 py-2 text-right font-bold tabular-nums">{b.qty}</td>
                              <td className="px-3 py-2 whitespace-nowrap">
                                <span
                                  className={`px-2 py-0.5 rounded-full text-[10px] font-semibold ${
                                    expired
                                      ? 'bg-rose-100 text-rose-800'
                                      : 'bg-amber-100 text-amber-800'
                                  }`}
                                >
                                  {expired ? `Expired ${Math.abs(b.daysLeft)}d` : `${b.daysLeft}d left`}
                                </span>
                                {b.supplierReturnEnabled && (
                                  <div className="text-[10px] text-emerald-700 mt-0.5 font-medium">
                                    Return eligible
                                  </div>
                                )}
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>
              </div>

              <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
                <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between bg-amber-50/50">
                  <h2 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                    <PackageX className="w-4 h-4 text-amber-600" />
                    <span>Low Stock Alert</span>
                  </h2>
                  <span className="text-xs font-semibold text-amber-800 tabular-nums">
                    {data.lowStockAlerts.length} product(s)
                  </span>
                </div>
                <div className="overflow-x-auto max-h-80">
                  <table className="w-full text-xs">
                    <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 sticky top-0">
                      <tr>
                        <th className="px-3 py-2 text-left font-semibold">Product</th>
                        <th className="px-3 py-2 text-left font-semibold">By Store</th>
                        <th className="px-3 py-2 text-right font-semibold">Valid Qty</th>
                        <th className="px-3 py-2 text-right font-semibold">Min Level</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {data.lowStockAlerts.length === 0 ? (
                        <tr>
                          <td colSpan={4} className="px-4 py-8 text-center text-slate-500">
                            All products are above their minimum stock threshold.
                          </td>
                        </tr>
                      ) : (
                        data.lowStockAlerts.map((item) => {
                          const breakdown = Object.entries(item.storeQtys)
                            .map(([st, q]) => `${st}: ${q}`)
                            .join(' · ');
                          return (
                            <tr key={item.productId} className="hover:bg-slate-50">
                              <td className="px-3 py-2">
                                <div className="font-semibold text-slate-900">{item.productName}</div>
                                <div className="text-[11px] text-slate-500">
                                  {item.category} · {item.pack}
                                </div>
                              </td>
                              <td className="px-3 py-2 text-[11px] text-slate-600">
                                {breakdown || 'Out of stock'}
                              </td>
                              <td className="px-3 py-2 text-right font-bold tabular-nums text-rose-700">
                                {item.totalQty} pcs
                              </td>
                              <td className="px-3 py-2 text-right tabular-nums text-slate-600">
                                {item.minStock} pcs
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>

            {/* All Sales History Table with Filtering & Print Again / Save PDF */}
            <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
              <div className="px-4 py-3 border-b border-slate-200 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="text-sm font-bold text-slate-900">All Sales History</h2>
                    <p className="text-[11px] text-slate-500">
                      Every saved sales invoice · Re-print or Save PDF without modifying stock or balances
                    </p>
                  </div>
                  {hasSalesFilters && (
                    <button
                      type="button"
                      onClick={() => {
                        setTodayOnly(false);
                        setMonthFilter('');
                        setFromDate('');
                        setToDate('');
                        setSalesSearch('');
                      }}
                      className="px-2.5 py-1 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 inline-flex items-center gap-1"
                    >
                      <X className="w-3 h-3" />
                      <span>Clear Filters</span>
                    </button>
                  )}
                </div>

                {/* Filters Bar */}
                <div className="flex flex-wrap items-end gap-2 text-xs">
                  <button
                    type="button"
                    onClick={() => {
                      const next = !todayOnly;
                      setTodayOnly(next);
                      if (next) {
                        setMonthFilter('');
                        setFromDate('');
                        setToDate('');
                      }
                    }}
                    className={`px-3 py-1.5 rounded-lg border font-semibold whitespace-nowrap ${
                      todayOnly
                        ? 'bg-emerald-700 border-emerald-700 text-white'
                        : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-50'
                    }`}
                  >
                    Today ({effectiveToday})
                  </button>
                  <div>
                    <label className="block text-[10px] font-semibold text-slate-500 mb-0.5">By Month</label>
                    <input
                      type="month"
                      value={monthFilter}
                      onChange={(e) => {
                        setMonthFilter(e.target.value);
                        if (e.target.value) setTodayOnly(false);
                      }}
                      className="px-2.5 py-1 border border-slate-300 rounded-lg text-xs bg-white"
                    />
                  </div>
                  <div>
                    <label className="block text-[10px] font-semibold text-slate-500 mb-0.5">From Date</label>
                    <input
                      type="date"
                      value={fromDate}
                      onChange={(e) => {
                        setFromDate(e.target.value);
                        if (e.target.value) setTodayOnly(false);
                      }}
                      className="px-2.5 py-1 border border-slate-300 rounded-lg text-xs bg-white"
                    />
                  </div>
                  <div>
                    <label className="block text-[10px] font-semibold text-slate-500 mb-0.5">To Date</label>
                    <input
                      type="date"
                      value={toDate}
                      onChange={(e) => {
                        setToDate(e.target.value);
                        if (e.target.value) setTodayOnly(false);
                      }}
                      className="px-2.5 py-1 border border-slate-300 rounded-lg text-xs bg-white"
                    />
                  </div>
                  <div className="flex-1 min-w-[200px]">
                    <label className="block text-[10px] font-semibold text-slate-500 mb-0.5">Search by Name</label>
                    <div className="relative">
                      <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                      <input
                        type="text"
                        value={salesSearch}
                        onChange={(e) => setSalesSearch(e.target.value)}
                        placeholder="Customer, voucher #, or product..."
                        className="w-full pl-8 pr-3 py-1 border border-slate-300 rounded-lg text-xs bg-white"
                      />
                    </div>
                  </div>
                </div>

                {/* Compact Summary Strip */}
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 pt-1 text-xs">
                  <div className="px-3 py-2 rounded-lg bg-slate-50 border border-slate-200 flex items-center justify-between">
                    <span className="text-slate-500 font-medium">Filtered Bills Count</span>
                    <span className="font-bold text-slate-900 tabular-nums">{filteredSummary.count}</span>
                  </div>
                  <div className="px-3 py-2 rounded-lg bg-slate-50 border border-slate-200 flex items-center justify-between">
                    <span className="text-slate-500 font-medium">Total Sales (PKR)</span>
                    <span className="font-bold text-slate-900 tabular-nums">Rs. {fmt(filteredSummary.totalSales)}</span>
                  </div>
                  <div className="px-3 py-2 rounded-lg bg-slate-50 border border-slate-200 flex items-center justify-between gap-2">
                    <span className="text-slate-500 font-medium">Cash / Credit</span>
                    <span className="font-bold tabular-nums whitespace-nowrap">
                      <span className="text-emerald-800">Rs. {fmt(filteredSummary.totalCash)}</span>
                      <span className="text-slate-400"> / </span>
                      <span className="text-amber-700">Rs. {fmt(filteredSummary.totalCredit)}</span>
                    </span>
                  </div>
                </div>
              </div>

              <div className="overflow-x-auto max-h-[28rem]">
                <table className="w-full text-xs">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 sticky top-0">
                    <tr>
                      <th className="px-3 py-2 text-left font-semibold">Voucher / Inv #</th>
                      <th className="px-3 py-2 text-left font-semibold">Date</th>
                      <th className="px-3 py-2 text-left font-semibold">Customer / Party</th>
                      <th className="px-3 py-2 text-left font-semibold">Policy / Mode</th>
                      <th className="px-3 py-2 text-left font-semibold">Items</th>
                      <th className="px-3 py-2 text-right font-semibold">Discount</th>
                      <th className="px-3 py-2 text-right font-semibold">Grand Total</th>
                      <th className="px-3 py-2 text-right font-semibold">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {filteredSales.length === 0 ? (
                      <tr>
                        <td colSpan={8} className="px-4 py-8 text-center text-slate-400">
                          No sales invoices match the selected filters.
                        </td>
                      </tr>
                    ) : (
                      filteredSales.map((s) => (
                        <tr key={s.id} className="hover:bg-slate-50">
                          <td className="px-3 py-2 font-mono font-semibold text-slate-900 whitespace-nowrap">
                            {s.voucherNo}
                          </td>
                          <td className="px-3 py-2 font-mono text-slate-700 whitespace-nowrap">{s.date}</td>
                          <td className="px-3 py-2">
                            <div className="font-semibold text-slate-900">{s.customerName}</div>
                            {s.customerArea && (
                              <div className="text-[10px] text-slate-500">{s.customerArea}</div>
                            )}
                          </td>
                          <td className="px-3 py-2 whitespace-nowrap">
                            <div className="font-mono text-[11px] text-slate-700">{s.policy || '-'}</div>
                            <span
                              className={`inline-block mt-0.5 px-1.5 py-0.5 rounded text-[10px] font-semibold ${
                                s.paymentMode === 'Cash'
                                  ? 'bg-emerald-50 text-emerald-800 border border-emerald-200'
                                  : s.paymentMode === 'Partial'
                                  ? 'bg-amber-50 text-amber-800 border border-amber-200'
                                  : 'bg-rose-50 text-rose-800 border border-rose-200'
                              }`}
                            >
                              {s.paymentMode}
                            </span>
                          </td>
                          <td className="px-3 py-2 max-w-xs">
                            <div className="text-[11px] font-semibold text-slate-700 tabular-nums">
                              {s.itemCount} item(s)
                            </div>
                            <div className="text-[11px] text-slate-500 truncate">{s.itemsSummary}</div>
                          </td>
                          <td className="px-3 py-2 text-right tabular-nums text-slate-700 whitespace-nowrap">
                            {s.discountTotal > 0 ? `Rs. ${fmt(s.discountTotal)}` : '-'}
                          </td>
                          <td className="px-3 py-2 text-right tabular-nums font-bold text-slate-900 whitespace-nowrap">
                            Rs. {fmt(s.grandTotal)}
                          </td>
                          <td className="px-3 py-2 text-right whitespace-nowrap space-x-1.5">
                            <button
                              type="button"
                              disabled={receiptBusyKey !== null}
                              onClick={() => runHistoricalReceiptAction(s, 'print')}
                              className="px-2 py-1 rounded border border-slate-300 bg-white hover:bg-slate-100 text-slate-800 text-[11px] font-semibold inline-flex items-center gap-1 disabled:opacity-50"
                            >
                              <Printer className="w-3 h-3" />
                              <span>{receiptBusyKey === `${s.id}:print` ? '...' : 'Print Again'}</span>
                            </button>
                            <button
                              type="button"
                              disabled={receiptBusyKey !== null}
                              onClick={() => runHistoricalReceiptAction(s, 'pdf')}
                              className="px-2 py-1 rounded border border-emerald-300 bg-emerald-50 hover:bg-emerald-100 text-emerald-900 text-[11px] font-semibold inline-flex items-center gap-1 disabled:opacity-50"
                            >
                              <FileDown className="w-3 h-3" />
                              <span>{receiptBusyKey === `${s.id}:pdf` ? '...' : 'Save PDF'}</span>
                            </button>
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>

            <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
              <div className="px-4 py-3 border-b border-slate-200">
                <h2 className="text-sm font-bold text-slate-900">Recent Activity</h2>
              </div>
              <div className="divide-y divide-slate-100">
                {data.recentAudit.map((l) => (
                  <div
                    key={l.id}
                    className="px-4 py-2.5 flex items-center justify-between gap-4 text-xs"
                  >
                    <div className="min-w-0 truncate">
                      <span className="font-semibold text-slate-900">{l.userName}</span>
                      <span className="text-slate-400"> · </span>
                      <span className="text-slate-600">{l.module}</span>
                      <span className="text-slate-400"> · </span>
                      <span className="font-mono text-slate-700">{l.voucher}</span>
                      <span className="text-slate-400"> · </span>
                      <span className="text-slate-700">{l.details}</span>
                    </div>
                    <span className="font-mono text-[11px] text-slate-500 whitespace-nowrap shrink-0">
                      {l.ts}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </>
        )}
      </div>
      <CashShiftModal
        open={shiftModalMode !== null}
        mode={shiftModalMode || 'close'}
        status={shift}
        onClose={() => setShiftModalMode(null)}
        onSwitchMode={(nextMode) => setShiftModalMode(nextMode)}
        onUpdated={(next) => {
          setShift(next);
          setShiftModalMode(null);
          loadDashboard();
        }}
        onNotify={handleShiftNotify}
      />

      {/* Offscreen Kisan Shop receipt renderer for exact Print Again / Save PDF output */}
      {activeReceipt && (
        <div
          aria-hidden="true"
          className="fixed -left-[9999px] top-0 pointer-events-none opacity-0"
        >
          <KisanShopReceipt
            ref={receiptHostRef}
            receipt={activeReceipt}
            settings={receiptSettings}
            paperSize={paperSize}
            shopLogoDataUrl={logoDataUrl}
            receiptFooter={receiptFooter}
          />
        </div>
      )}
    </div>
  );
}
