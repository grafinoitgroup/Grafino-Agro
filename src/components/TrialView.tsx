import React, { useEffect, useMemo, useState } from 'react';
import { ArrowLeft, CheckCircle2, FileSpreadsheet, Menu, MessageCircle } from 'lucide-react';
import { fetchTrialBalance } from '../lib/api.ts';
import { GrafinoAgroFooterLine } from '../lib/branding.tsx';
import { fmt, formatUrduDrCr } from '../lib/format.ts';
import type { TrialResponse } from '../types/domain.ts';

interface TrialViewProps {
  shopName: string;
  areas: string[];
  initialFilter?: 'all' | 'rec' | 'pay';
  canOpenLedger: boolean;
  onOpenMenu: () => void;
  onBackPos: () => void;
  onOpenLedger: (accountId: string) => void;
  onWhatsApp: (phone: string | undefined, message: string, title?: string) => void;
}

export function TrialView({
  shopName,
  areas,
  initialFilter = 'all',
  canOpenLedger,
  onOpenMenu,
  onBackPos,
  onOpenLedger,
  onWhatsApp,
}: TrialViewProps) {
  const [data, setData] = useState<TrialResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState<'all' | 'rec' | 'pay'>(initialFilter);
  const [area, setArea] = useState('ALL');

  useEffect(() => {
    setFilter(initialFilter);
  }, [initialFilter]);

  useEffect(() => {
    let active = true;
    setLoading(true);
    fetchTrialBalance()
      .then((res) => {
        if (active) setData(res);
      })
      .catch((err) => {
        if (active) setError(err instanceof Error ? err.message : 'Failed to load Trial Balance.');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const rows = useMemo(() => {
    if (!data) return [];
    return data.accounts.filter((a) => {
      if (area !== 'ALL' && a.area !== area) return false;
      if (filter === 'rec') return a.balance > 0;
      if (filter === 'pay') return a.balance < 0;
      return true;
    });
  }, [data, filter, area]);

  return (
    <div className="h-full overflow-y-auto bg-slate-50">
      <header className="bg-white border-b border-slate-200 px-5 py-3 flex flex-wrap items-center justify-between gap-3 sticky top-0 z-10">
        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            onClick={onOpenMenu}
            className="p-2 rounded-lg border border-slate-200 hover:bg-slate-50 text-slate-700"
            aria-label="Open menu"
          >
            <Menu className="w-4 h-4" />
          </button>
          <div className="flex gap-1 bg-slate-100 p-1 rounded-lg">
            {[
              { id: 'all' as const, label: 'All Parties' },
              { id: 'rec' as const, label: 'Receivables (بنام)' },
              { id: 'pay' as const, label: 'Payables (جمع)' },
            ].map((b) => (
              <button
                key={b.id}
                type="button"
                onClick={() => setFilter(b.id)}
                className={`px-3 py-1.5 rounded-md text-xs font-semibold whitespace-nowrap ${
                  filter === b.id ? 'bg-white text-emerald-800 shadow-xs' : 'text-slate-600'
                }`}
              >
                {b.label}
              </button>
            ))}
          </div>
          <select
            value={area}
            onChange={(e) => setArea(e.target.value)}
            className="px-2.5 py-1.5 border border-slate-300 rounded-lg text-xs bg-white"
          >
            <option value="ALL">All Areas</option>
            {areas.map((ar) => (
              <option key={ar} value={ar}>
                {ar}
              </option>
            ))}
          </select>
        </div>
        <button
          type="button"
          onClick={onBackPos}
          className="px-3.5 py-2 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap"
        >
          <ArrowLeft className="w-3.5 h-3.5" />
          <span>Back to POS</span>
        </button>
      </header>

      <div className="p-5 max-w-6xl mx-auto space-y-4">
        {loading && <div className="h-48 bg-white rounded-xl border border-slate-200 animate-pulse" />}
        {!loading && error && (
          <div className="p-4 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs">{error}</div>
        )}

        {!loading && data && (
          <>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
              <div className="bg-white p-4 rounded-xl border border-slate-200">
                <div className="text-[11px] text-slate-500">Total Receivables (بنام)</div>
                <div className="text-lg font-bold text-amber-700 mt-1 tabular-nums">
                  Rs. {fmt(data.totals.totalReceivable)}
                </div>
              </div>
              <div className="bg-white p-4 rounded-xl border border-slate-200">
                <div className="text-[11px] text-slate-500">Total Payables (جمع)</div>
                <div className="text-lg font-bold text-slate-900 mt-1 tabular-nums">
                  Rs. {fmt(data.totals.totalPayable)}
                </div>
              </div>
              <div className="bg-white p-4 rounded-xl border border-slate-200">
                <div className="text-[11px] text-slate-500">Cash in Hand (Cumulative)</div>
                <div className="text-lg font-bold text-emerald-800 mt-1 tabular-nums">
                  Rs. {fmt(data.totals.totalCashInHand)}
                </div>
              </div>
              <div className="bg-white p-4 rounded-xl border border-slate-200">
                <div className="text-[11px] text-slate-500">Bank Balance (Cumulative)</div>
                <div className="text-lg font-bold text-slate-900 mt-1 tabular-nums">
                  Rs. {fmt(data.totals.totalBankBalance)}
                </div>
              </div>
            </div>

            <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                    <tr>
                      <th className="px-3 py-2.5 text-left font-semibold">Partner Name</th>
                      <th className="px-3 py-2.5 text-left font-semibold">Area</th>
                      <th className="px-3 py-2.5 text-right font-semibold">Closing Balance</th>
                      <th className="px-3 py-2.5 text-center font-semibold">Ledger Match</th>
                      <th className="px-3 py-2.5 text-right font-semibold">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {rows.map((r) => (
                      <tr key={r.id} className="hover:bg-slate-50">
                        <td className="px-3 py-2.5">
                          <div className="font-semibold text-slate-900">{r.name}</div>
                          <div className="text-[11px] text-slate-500">
                            {r.category} · {r.code}
                            {r.guarantor ? ` · ${r.guarantor}` : ''}
                          </div>
                        </td>
                        <td className="px-3 py-2.5 text-slate-600">{r.area}</td>
                        <td className="px-3 py-2.5 text-right font-bold tabular-nums whitespace-nowrap">
                          <span className={r.balance > 0.005 ? 'text-amber-700' : 'text-slate-700'}>
                            Rs. {formatUrduDrCr(r.balance)}
                          </span>
                        </td>
                        <td className="px-3 py-2.5 text-center">
                          {r.ledgerMatches && (
                            <span className="inline-flex items-center gap-1 text-emerald-700 text-[11px] font-semibold">
                              <CheckCircle2 className="w-3.5 h-3.5" />
                              Verified
                            </span>
                          )}
                        </td>
                        <td className="px-3 py-2.5 text-right whitespace-nowrap space-x-1.5">
                          {canOpenLedger && (
                            <button
                              type="button"
                              onClick={() => onOpenLedger(r.id)}
                              className="px-2.5 py-1 rounded-md border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 text-[11px] font-semibold inline-flex items-center gap-1"
                            >
                              <FileSpreadsheet className="w-3 h-3" />
                              <span>Ledger</span>
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() =>
                              onWhatsApp(
                                r.phone,
                                `Assalam-o-Alaikum ${r.name},\n${shopName} pending balance reminder: Rs. ${formatUrduDrCr(r.balance)}.`,
                                'Manual WhatsApp Reminder'
                              )
                            }
                            className="px-2.5 py-1 rounded-md bg-emerald-700 hover:bg-emerald-800 text-white text-[11px] font-semibold inline-flex items-center gap-1"
                          >
                            <MessageCircle className="w-3 h-3" />
                            <span>1-Click WA</span>
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
            <GrafinoAgroFooterLine />
          </>
        )}
      </div>
    </div>
  );
}
