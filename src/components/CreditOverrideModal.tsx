import React, { useEffect, useState } from 'react';
import { KeyRound, ShieldAlert } from 'lucide-react';
import { Modal } from './ui/Modal.tsx';
import { fmt } from '../lib/format.ts';
import type { CreditCheckResponse, UserRole } from '../types/domain.ts';

interface SupervisorOption {
  id: string;
  username: string;
  name: string;
  role: UserRole;
}

interface CreditOverrideModalProps {
  open: boolean;
  partyName: string;
  creditCheck: CreditCheckResponse | null;
  roleCards: SupervisorOption[];
  onClose: () => void;
  onApprove: (override: { supervisorUsername: string; supervisorPin: string; reason: string }) => Promise<void>;
}

export function CreditOverrideModal({
  open,
  partyName,
  creditCheck,
  roleCards,
  onClose,
  onApprove,
}: CreditOverrideModalProps) {
  const supervisors = roleCards.filter((r) => r.role === 'Owner' || r.role === 'Manager');
  const [supervisorUsername, setSupervisorUsername] = useState(supervisors[0]?.username || 'OWNER');
  const [supervisorPin, setSupervisorPin] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (open) {
      setSupervisorUsername(supervisors[0]?.username || 'OWNER');
      setSupervisorPin('');
      setReason('');
      setError('');
    }
  }, [open]);

  if (!open || !creditCheck) return null;

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!supervisorPin.trim()) {
      setError('Enter the Owner or Manager PIN.');
      return;
    }
    if (reason.trim().length < 3) {
      setError('Enter a clear reason (min 3 characters) for the audit log.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      await onApprove({
        supervisorUsername,
        supervisorPin: supervisorPin.trim(),
        reason: reason.trim(),
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Override approval failed.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open={open}
      title="Credit Control Override Required (Owner / Supervisor PIN)"
      onClose={onClose}
      maxWidthClass="max-w-md"
      footer={
        <>
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 rounded-lg border border-slate-200 bg-white text-xs font-medium"
          >
            Cancel Bill
          </button>
          <button
            type="submit"
            form="credit-override-form"
            disabled={busy}
            className="px-4 py-2 rounded-lg bg-amber-700 hover:bg-amber-800 text-white text-xs font-semibold disabled:opacity-60"
          >
            {busy ? 'Verifying...' : 'Approve & Post Bill'}
          </button>
        </>
      }
    >
      <form id="credit-override-form" onSubmit={handleSubmit} className="space-y-4">
        <div className="p-3 rounded-lg bg-rose-50 border border-rose-200 text-rose-900 space-y-1">
          <div className="flex items-center gap-2 font-bold text-xs">
            <ShieldAlert className="w-4 h-4 shrink-0" />
            <span>Blocked by Credit Guard: {partyName}</span>
          </div>
          {creditCheck.reasons.map((r, i) => (
            <p key={i} className="text-[11px] leading-snug">
              {r}
            </p>
          ))}
        </div>

        <div className="grid grid-cols-2 gap-2 text-xs tabular-nums bg-slate-50 border border-slate-200 rounded-lg p-3">
          <div>
            <div className="text-[11px] text-slate-500">Current Balance</div>
            <div className="font-bold text-slate-900">Rs. {fmt(creditCheck.currentBalance)}</div>
          </div>
          <div>
            <div className="text-[11px] text-slate-500">New Credit Bill</div>
            <div className="font-bold text-amber-800">+ Rs. {fmt(creditCheck.newCredit)}</div>
          </div>
          <div>
            <div className="text-[11px] text-slate-500">Projected Balance</div>
            <div className="font-bold text-rose-700">Rs. {fmt(creditCheck.projectedBalance)}</div>
          </div>
          <div>
            <div className="text-[11px] text-slate-500">Credit Limit</div>
            <div className="font-bold text-slate-900">
              {creditCheck.creditLimit > 0 ? `Rs. ${fmt(creditCheck.creditLimit)}` : 'No limit'}
            </div>
          </div>
        </div>

        <div>
          <label className="block text-[11px] font-semibold text-slate-700 mb-1">
            Approving Supervisor / Owner
          </label>
          <select
            value={supervisorUsername}
            onChange={(e) => setSupervisorUsername(e.target.value)}
            className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs bg-white"
          >
            {supervisors.map((s) => (
              <option key={s.id} value={s.username}>
                {s.name} ({s.role} · {s.username})
              </option>
            ))}
          </select>
        </div>

        <div>
          <label className="block text-[11px] font-semibold text-slate-700 mb-1">
            Supervisor / Owner PIN
          </label>
          <div className="relative">
            <KeyRound className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="password"
              inputMode="numeric"
              autoFocus
              value={supervisorPin}
              onChange={(e) => setSupervisorPin(e.target.value)}
              placeholder="Enter 4-digit PIN"
              className="w-full pl-9 pr-3 py-2 border border-slate-300 rounded-lg text-sm font-mono tracking-widest"
            />
          </div>
        </div>

        <div>
          <label className="block text-[11px] font-semibold text-slate-700 mb-1">
            Override Reason (Recorded in Audit Log)
          </label>
          <textarea
            rows={2}
            required
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="e.g. Verified post-dated cheque, wheat harvest recovery promised on 15 Jan"
            className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs"
          />
        </div>

        {error && <p className="text-xs font-medium text-rose-700">{error}</p>}
      </form>
    </Modal>
  );
}
