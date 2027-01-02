import React from 'react';
import { ArrowLeft, Menu, ShieldAlert } from 'lucide-react';
import { fmt } from '../lib/format.ts';
import type { AuditLog, CreditOverrideLog } from '../types/domain.ts';

interface AuditViewProps {
  auditLogs: AuditLog[];
  creditOverrides?: CreditOverrideLog[];
  onOpenMenu: () => void;
  onBackPos: () => void;
}

export function AuditView({
  auditLogs,
  creditOverrides = [],
  onOpenMenu,
  onBackPos,
}: AuditViewProps) {
  return (
    <div className="h-full overflow-y-auto bg-slate-50">
      <header className="bg-white border-b border-slate-200 px-5 py-3 flex items-center justify-between gap-4 sticky top-0 z-10">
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
            <h1 className="text-base font-bold text-slate-900">Access Control &amp; Audit Log</h1>
            <p className="text-[11px] text-slate-500">
              All logins, bills, credit overrides, reversals, vouchers, repacks, expiry returns, and backup restores
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={onBackPos}
          className="px-3.5 py-2 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap"
        >
          <ArrowLeft className="w-3.5 h-3.5" />
          <span>Back to POS</span>
        </button>
      </header>

      <div className="p-5 max-w-6xl mx-auto space-y-5">
        <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between gap-2">
            <h2 className="text-sm font-bold text-slate-900 flex items-center gap-2">
              <ShieldAlert className="w-4 h-4 text-rose-700" />
              <span>Credit Control Overrides ({creditOverrides.length})</span>
            </h2>
            <span className="text-[11px] text-slate-500">
              Owner/Manager PIN approvals for credit limit or overdue hard-block overrides
            </span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                <tr>
                  <th className="px-3 py-2 text-left font-semibold">Voucher</th>
                  <th className="px-3 py-2 text-left font-semibold">Party</th>
                  <th className="px-3 py-2 text-left font-semibold">Type</th>
                  <th className="px-3 py-2 text-left font-semibold">Approved By</th>
                  <th className="px-3 py-2 text-right font-semibold">Prev / New</th>
                  <th className="px-3 py-2 text-right font-semibold">Projected / Limit</th>
                  <th className="px-3 py-2 text-left font-semibold">Reason</th>
                  <th className="px-3 py-2 text-left font-semibold">Time</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {creditOverrides.map((o) => (
                  <tr key={o.id} className="hover:bg-slate-50">
                    <td className="px-3 py-2 font-mono whitespace-nowrap">{o.voucherNo}</td>
                    <td className="px-3 py-2 font-semibold text-slate-900 whitespace-nowrap">{o.accountName}</td>
                    <td className="px-3 py-2 font-semibold text-rose-700 whitespace-nowrap">{o.overrideType}</td>
                    <td className="px-3 py-2 whitespace-nowrap">
                      {o.approvedBy} <span className="text-slate-400">· {o.approvedRole}</span>
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap">
                      {fmt(o.previousBalance)} + {fmt(o.newCredit)}
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap">
                      <span className="font-bold text-slate-900">{fmt(o.projectedBalance)}</span>
                      <span className="text-slate-400"> / {fmt(o.creditLimit)}</span>
                    </td>
                    <td className="px-3 py-2 text-slate-700">{o.reason}</td>
                    <td className="px-3 py-2 font-mono text-[11px] text-slate-500 whitespace-nowrap">{o.createdAt}</td>
                  </tr>
                ))}
                {!creditOverrides.length && (
                  <tr>
                    <td colSpan={8} className="py-6 text-center text-slate-400">
                      No credit overrides recorded yet.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>

        <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-200">
            <h2 className="text-sm font-bold text-slate-900">Audit Trail ({auditLogs.length})</h2>
          </div>
          <div className="divide-y divide-slate-100">
            {auditLogs.map((l) => (
              <div
                key={l.id}
                className="px-4 py-2.5 flex items-center justify-between gap-4 text-xs"
              >
                <div className="min-w-0">
                  <span className="font-semibold text-slate-900">{l.userName}</span>
                  <span className="text-slate-400"> · </span>
                  <span className="text-slate-700">{l.module}</span>
                  <span className="text-slate-400"> · </span>
                  <span className="font-mono text-slate-600">{l.voucher}</span>
                  <span className="text-slate-400"> · </span>
                  <span className="text-slate-700">{l.details}</span>
                </div>
                <span className="font-mono text-[11px] text-slate-500 whitespace-nowrap shrink-0">
                  {l.ts}
                </span>
              </div>
            ))}
            {!auditLogs.length && (
              <div className="py-8 text-center text-xs text-slate-400">No audit entries yet.</div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
