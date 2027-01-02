import React, { useState, useEffect } from 'react';
import { KeyRound, ShieldCheck } from 'lucide-react';
import { Modal } from './ui/Modal.tsx';
import type { UserRole } from '../types/domain.ts';

interface RoleCard {
  id: string;
  username: string;
  name: string;
  role: UserRole;
}

interface PinLoginModalProps {
  open: boolean;
  roleCards: RoleCard[];
  currentUsername?: string;
  onClose: () => void;
  onSubmit: (username: string, pin: string) => Promise<void>;
}

export function PinLoginModal({
  open,
  roleCards,
  currentUsername,
  onClose,
  onSubmit,
}: PinLoginModalProps) {
  const [selectedUsername, setSelectedUsername] = useState(currentUsername || 'CASHIER');
  const [pin, setPin] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (open) {
      setSelectedUsername(currentUsername || roleCards[2]?.username || roleCards[0]?.username || 'OWNER');
      setPin('');
      setError('');
    }
  }, [open, currentUsername, roleCards]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pin.trim()) {
      setError('Enter your 4-digit PIN.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      await onSubmit(selectedUsername, pin.trim());
      setPin('');
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sign-in failed.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      title="Switch User / Role PIN Sign-In"
      onClose={onClose}
      maxWidthClass="max-w-md"
      footer={
        <>
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 rounded-lg border border-slate-200 bg-white text-slate-700 text-xs font-medium hover:bg-slate-50 whitespace-nowrap"
          >
            Cancel
          </button>
          <button
            type="submit"
            form="pin-login-form"
            disabled={busy}
            className="px-4 py-2 rounded-lg bg-emerald-700 text-white text-xs font-semibold hover:bg-emerald-800 disabled:opacity-60 whitespace-nowrap"
          >
            {busy ? 'Verifying...' : 'Sign In'}
          </button>
        </>
      }
    >
      <form id="pin-login-form" onSubmit={handleSubmit} className="space-y-4">
        <p className="text-xs text-slate-500">
          Verified on the server with hashed PINs. Owner dashboard and purchase prices stay hidden unless signed in as Owner.
        </p>

        <div className="space-y-2">
          {roleCards.map((u) => {
            const active = selectedUsername === u.username;
            return (
              <button
                key={u.id}
                type="button"
                onClick={() => {
                  setSelectedUsername(u.username);
                  setError('');
                }}
                className={`w-full flex items-center justify-between px-3.5 py-2.5 rounded-lg border text-left transition-colors ${
                  active
                    ? 'border-emerald-600 bg-emerald-50 text-slate-900'
                    : 'border-slate-200 bg-white hover:bg-slate-50 text-slate-700'
                }`}
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <ShieldCheck
                    className={`w-4 h-4 shrink-0 ${active ? 'text-emerald-700' : 'text-slate-400'}`}
                  />
                  <div className="min-w-0">
                    <div className="text-xs font-semibold text-slate-900 truncate">{u.name}</div>
                    <div className="text-[11px] text-slate-500">
                      {u.role} · <span className="font-mono">{u.username}</span>
                    </div>
                  </div>
                </div>
                <span className="text-[11px] font-medium text-slate-500 shrink-0">
                  {active ? 'Selected' : 'Select'}
                </span>
              </button>
            );
          })}
        </div>

        <div>
          <label htmlFor="pin-entry" className="block text-xs font-semibold text-slate-800 mb-1.5">
            Enter PIN for {selectedUsername}
          </label>
          <div className="relative">
            <KeyRound className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              id="pin-entry"
              type="password"
              inputMode="numeric"
              autoFocus
              value={pin}
              onChange={(e) => setPin(e.target.value)}
              placeholder="4-digit PIN"
              className="w-full pl-9 pr-3 py-2.5 rounded-lg border border-slate-300 text-sm font-mono tracking-widest focus:outline-none focus:border-emerald-600 focus:ring-1 focus:ring-emerald-600"
            />
          </div>
          {error && <p className="mt-1.5 text-xs font-medium text-rose-700">{error}</p>}
        </div>
      </form>
    </Modal>
  );
}
