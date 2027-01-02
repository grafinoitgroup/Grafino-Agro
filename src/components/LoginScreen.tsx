import React, { useState } from 'react';
import { Eye, EyeOff, KeyRound, ShieldCheck, Sprout } from 'lucide-react';
import { BrandingFooter } from './BrandingFooter.tsx';
import { ApiClientError, isOfflineOrStaticHostError } from '../lib/api.ts';
import type { UserRole } from '../types/domain.ts';

interface RoleCard {
  id: string;
  username: string;
  name: string;
  role: UserRole;
}

interface LoginScreenProps {
  shopName: string;
  shopCity: string;
  logoDataUrl?: string;
  roleCards: RoleCard[];
  onSubmit: (username: string, pin: string) => Promise<void>;
  onOpenSupport?: () => void;
  onSwitchTerminal?: () => void;
  statusBanner?: React.ReactNode;
  offlineAuthMode?: boolean;
}

export function LoginScreen({ shopName, shopCity, logoDataUrl, roleCards, onSubmit, onOpenSupport, onSwitchTerminal, statusBanner, offlineAuthMode = false }: LoginScreenProps) {
  const [username, setUsername] = useState(roleCards[0]?.username || 'OWNER');
  const [pin, setPin] = useState('');
  const [showPin, setShowPin] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [errorDiagnostic, setErrorDiagnostic] = useState('');
  const [serverDown, setServerDown] = useState(false);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!username.trim() || !pin.trim()) {
      setError('Enter your Staff ID / username and PIN.');
      setServerDown(false);
      return;
    }
    setBusy(true);
    setError('');
    setErrorDiagnostic('');
    setServerDown(false);
    try {
      await onSubmit(username.trim(), pin.trim());
    } catch (err) {
      const isDown = isOfflineOrStaticHostError(err);
      setServerDown(isDown);
      if (err instanceof ApiClientError) {
        const code = err.codeLabel || (err.status ? String(err.status) : isDown ? 'OFFLINE' : 'ERROR');
        setErrorDiagnostic(`${err.method || 'POST'} ${err.endpoint || '/api/auth/login'} · ${code}`);
      }
      setError(
        isDown
          ? err instanceof Error
            ? err.message
            : 'Local server is unreachable. Wait a moment and try signing in again.'
          : err instanceof Error
            ? err.message
            : 'Sign-in failed. Check your credentials.'
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="min-h-[100dvh] w-full overflow-y-auto bg-slate-900 flex flex-col items-center justify-center p-3 sm:p-4 safe-pt safe-pb gap-4">
      <div className="w-full max-w-4xl flex flex-col md:flex-row rounded-2xl overflow-hidden border border-slate-700 bg-white shadow-2xl">
        {/* Left Identity Panel */}
        <div className="md:w-5/12 bg-emerald-900 text-white p-5 sm:p-8 flex flex-col justify-between">
          <div className="space-y-4">
            <div className="inline-flex items-center gap-2.5">
              {logoDataUrl ? (
                <img
                  src={logoDataUrl}
                  alt="Shop logo"
                  className="w-11 h-11 rounded-xl object-contain bg-white p-1 shrink-0"
                />
              ) : (
                <div className="w-10 h-10 rounded-xl bg-[#047857] flex items-center justify-center shrink-0">
                  <Sprout className="w-5 h-5 text-white" />
                </div>
              )}
              <div>
                <div className="text-lg font-bold tracking-tight">Grafino Agro</div>
                <div className="text-[11px] text-emerald-200/90">Agrochemical POS &amp; Khata</div>
                <div className="text-xs text-emerald-200">{shopName} · {shopCity}</div>
              </div>
            </div>

            <div className="pt-4 space-y-2">
              <h1 className="text-2xl font-bold leading-tight">
                Credit-Safe Agro POS &amp; Unified Khata
              </h1>
              <p className="urdu-font text-base text-emerald-100 leading-relaxed" dir="rtl">
                گرافینو ایگرو: محفوظ ادھار، ایکسپائری لاک اور مکمل کھاتہ سسٹم
              </p>
            </div>
          </div>

          <div className="pt-5 space-y-2.5 text-xs text-emerald-100/90 border-t border-emerald-800 mt-5 md:pt-8 md:mt-8">
            <div className="flex items-start gap-2">
              <ShieldCheck className="w-4 h-4 shrink-0 mt-0.5 text-emerald-300" />
              <span>Role-protected access for Owner, Manager, Cashier &amp; Storekeeper</span>
            </div>
            <div className="flex items-start gap-2">
              <ShieldCheck className="w-4 h-4 shrink-0 mt-0.5 text-emerald-300" />
              <span>FEFO expiry lock, atomic double-entry posting &amp; immutable audit trail</span>
            </div>
            <div className="flex items-start gap-2">
              <ShieldCheck className="w-4 h-4 shrink-0 mt-0.5 text-emerald-300" />
              <span>Session stays signed in across reloads until explicit Logout</span>
            </div>
          </div>
        </div>

        {/* Right Sign-In Form */}
        <div className="md:w-7/12 p-5 sm:p-8 flex flex-col justify-center min-w-0">
          {statusBanner && <div className="mb-4">{statusBanner}</div>}
          {(offlineAuthMode || serverDown) && (
            <div className="mb-4 px-3 py-2 rounded-lg border border-amber-200 bg-amber-50 text-amber-900 text-[11px] font-medium">
              Auth is running in <strong>offline / local mode</strong>. Sign in with your provisioned Owner or cached Staff PIN.
            </div>
          )}
          <div className="mb-5">
            <h2 className="text-lg font-bold text-slate-900">Staff Sign In</h2>
            <p className="text-xs text-slate-500 mt-1">
              Enter your Staff ID / username and PIN to unlock the counter.
            </p>
          </div>

          {roleCards.length > 0 && (
            <div className="mb-5">
              <div className="text-[11px] font-semibold text-slate-500 mb-2">Quick Select Staff ID</div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {roleCards.map((rc) => (
                  <button
                    key={rc.id}
                    type="button"
                    onClick={() => {
                      setUsername(rc.username);
                      setError('');
                    }}
                    className={`min-h-[44px] px-3 py-2 rounded-lg border text-left transition-colors ${
                      username.toUpperCase() === rc.username.toUpperCase()
                        ? 'border-emerald-700 bg-emerald-50'
                        : 'border-slate-200 bg-white hover:bg-slate-50'
                    }`}
                  >
                    <div className="text-xs font-bold text-slate-900 truncate">{rc.name}</div>
                    <div className="text-[11px] text-slate-500">
                      <span className="font-mono font-semibold text-emerald-800">{rc.username}</span> · {rc.role}
                    </div>
                  </button>
                ))}
              </div>
            </div>
          )}

          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <label htmlFor="login-username" className="block text-xs font-semibold text-slate-700 mb-1">
                Username / Staff ID
              </label>
              <input
                id="login-username"
                type="text"
                autoComplete="username"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="e.g. OWNER or CASHIER"
                className="w-full min-h-[44px] px-3.5 py-2.5 rounded-lg border border-slate-300 text-sm font-mono uppercase focus:outline-none focus:border-emerald-700 focus:ring-1 focus:ring-emerald-700"
              />
            </div>

            <div>
              <label htmlFor="login-pin" className="block text-xs font-semibold text-slate-700 mb-1">
                PIN / Password
              </label>
              <div className="relative">
                <KeyRound className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  id="login-pin"
                  type={showPin ? 'text' : 'password'}
                  autoComplete="current-password"
                  value={pin}
                  onChange={(e) => setPin(e.target.value)}
                  placeholder="Enter your PIN"
                  autoFocus
                  className="w-full min-h-[44px] pl-9 pr-11 py-2.5 rounded-lg border border-slate-300 text-sm font-mono tracking-widest focus:outline-none focus:border-emerald-700 focus:ring-1 focus:ring-emerald-700"
                />
                <button
                  type="button"
                  onClick={() => setShowPin((s) => !s)}
                  aria-label={showPin ? 'Hide PIN' : 'Show PIN'}
                  className="absolute right-1.5 top-1/2 -translate-y-1/2 p-2 text-slate-400 hover:text-slate-700"
                >
                  {showPin ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
            </div>

            {error && (
              <div
                className={`p-3 rounded-lg border text-xs font-medium space-y-1 ${
                  serverDown
                    ? 'bg-amber-50 border-amber-200 text-amber-900'
                    : 'bg-rose-50 border-rose-200 text-rose-800'
                }`}
              >
                <div>{error}</div>
                {serverDown && (
                  <div className="text-[11px] font-normal text-amber-800">
                    Tip: Ensure the local Grafino Agro server process has finished starting, then click Sign In again.
                  </div>
                )}
                {errorDiagnostic && (
                  <details className="pt-1 text-[11px] font-normal opacity-90">
                    <summary className="cursor-pointer font-semibold select-none">Diagnostic details</summary>
                    <div className="mt-1 font-mono break-all">{errorDiagnostic}</div>
                  </details>
                )}
              </div>
            )}

            <button
              type="submit"
              disabled={busy}
              className="w-full min-h-[44px] py-2.5 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-sm font-bold transition-colors disabled:opacity-60"
            >
              {busy ? 'Signing in...' : 'Sign In & Open Counter'}
            </button>
          </form>

          {onSwitchTerminal && (
            <div className="mt-4 pt-3 border-t border-slate-100 text-center">
              <button
                type="button"
                onClick={onSwitchTerminal}
                className="text-[11px] font-medium text-slate-500 hover:text-emerald-700 transition-colors"
              >
                Switch / Verify Terminal
              </button>
            </div>
          )}
        </div>
      </div>

      <BrandingFooter
        onActivate={onOpenSupport}
        className="text-slate-400 hover:text-slate-200 text-center"
      />
    </div>
  );
}
