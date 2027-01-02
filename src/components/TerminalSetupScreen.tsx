import React, { useRef, useState } from 'react';
import {
  CheckCircle2,
  Cloud,
  CloudOff,
  Eye,
  EyeOff,
  HardDrive,
  KeyRound,
  Mail,
  Phone,
  RefreshCw,
  Shield,
  ShieldCheck,
  Sprout,
  Trash2,
  X,
} from 'lucide-react';
import { BrandingFooter } from './BrandingFooter.tsx';
import {
  checkIsSuperAdminUid,
  isMasterFirebaseConfigured,
  signInMasterEmail,
  signOutMaster,
} from '../lib/firebase.ts';
import {
  clearLicenseSessionToLocalOnly,
  getOrCreateDeviceId,
  hasValidActiveLicense,
  LICENSE_CONTACT_PHONE,
  readLicenseSession,
  validateAndActivateLicense,
  verifyLicenseHeartbeat,
} from '../lib/license.ts';
import type { LicenseBlockReason, LicenseSession } from '../types/domain.ts';

interface TerminalSetupScreenProps {
  variant?: 'screen' | 'modal';
  shopName?: string;
  shopCity?: string;
  logoDataUrl?: string;
  onComplete: (session: LicenseSession) => void;
  onSuperAdminAuthenticated?: () => void;
  onOpenSupport?: () => void;
  onClose?: () => void;
  statusBanner?: React.ReactNode;
  onClearCache?: () => void;
  clearingCache?: boolean;
}

function getLockHeadline(reason?: LicenseBlockReason): string {
  switch (reason) {
    case 'expired':
      return 'License Expired';
    case 'suspended':
      return 'License Suspended';
    case 'kicked':
      return 'Device Kicked';
    case 'seat_limit':
      return 'Seat Limit Reached';
    default:
      return '';
  }
}

export function TerminalSetupScreen({
  variant = 'screen',
  shopName,
  shopCity,
  logoDataUrl,
  onComplete,
  onSuperAdminAuthenticated,
  onOpenSupport,
  onClose,
  statusBanner,
  onClearCache,
  clearingCache = false,
}: TerminalSetupScreenProps) {
  const existing = readLicenseSession();
  const masterConfigured = isMasterFirebaseConfigured();
  const [activeTab, setActiveTab] = useState<'terminal' | 'admin'>('terminal');

  // Terminal verification state
  const [licenseKey, setLicenseKey] = useState(existing?.licenseKey || '');
  const [deviceLabel, setDeviceLabel] = useState(existing?.deviceLabel || '');
  const [busy, setBusy] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [error, setError] = useState('');
  const [errorCode, setErrorCode] = useState('');
  const [errorDetail, setErrorDetail] = useState('');
  const [lockReason, setLockReason] = useState<LicenseBlockReason | undefined>(undefined);
  const [notice, setNotice] = useState('');
  const deviceId = getOrCreateDeviceId();
  const activatingRef = useRef(false);
  const licenseInputRef = useRef<HTMLInputElement | null>(null);

  // Super Admin Email + Password login state (Master Firebase Auth)
  const [adminEmail, setAdminEmail] = useState('');
  const [adminPassword, setAdminPassword] = useState('');
  const [showAdminPass, setShowAdminPass] = useState(false);
  const [adminBusy, setAdminBusy] = useState(false);
  const [adminError, setAdminError] = useState('');
  const [adminErrorDetail, setAdminErrorDetail] = useState('');

  function normalizeLicenseInput(rawValue: string): string {
    return rawValue.trim().toUpperCase();
  }

  function clearStaleEmptyKeyError() {
    if (errorCode === 'EMPTY_KEY') {
      setError('');
      setErrorCode('');
      setErrorDetail('');
      setLockReason(undefined);
    }
  }

  function handleLicenseKeyChange(rawValue: string) {
    const normalized = normalizeLicenseInput(rawValue);
    setLicenseKey(normalized);
    setError('');
    setErrorCode('');
    setErrorDetail('');
    setLockReason(undefined);
  }

  async function runActivate() {
    if (activatingRef.current) return;
    const rawValue =
      licenseInputRef.current != null
        ? licenseInputRef.current.value
        : licenseKey;
    const trimmedKey = normalizeLicenseInput(rawValue);
    if (trimmedKey !== licenseKey) {
      setLicenseKey(trimmedKey);
    }
    if (!trimmedKey) {
      setErrorCode('EMPTY_KEY');
      setError('Enter your license key (e.g. AGRI-XXXX-XXXX) to activate this terminal.');
      setErrorDetail('');
      setLockReason(undefined);
      setNotice('');
      return;
    }

    activatingRef.current = true;
    setError('');
    setErrorCode('');
    setErrorDetail('');
    setLockReason(undefined);
    setNotice('');
    setBusy(true);

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const timeoutErr = new Error('Activation request timed out after 18s.') as Error & { code?: string };
          timeoutErr.code = 'TIMEOUT';
          reject(timeoutErr);
        }, 18_000);
      });
      const res = await Promise.race([
        validateAndActivateLicense(trimmedKey, deviceLabel),
        timeoutPromise,
      ]);
      if (!res.ok || !res.session) {
        const code = res.errorCode || res.lockReason || 'ACTIVATION_ERROR';
        setLockReason(res.lockReason);
        setErrorCode(code);
        setError(res.error || `Could not activate license key [${code}].`);
        setErrorDetail(
          `Master Firestore tenants/${trimmedKey} · ${code}${res.error ? ` — ${res.error}` : ''}`
        );
        return;
      }
      setNotice(`Terminal verified for ${res.session.shopName || res.session.licenseKey}.`);
      onComplete(res.session);
    } catch (err) {
      const fbCode = typeof (err as { code?: unknown })?.code === 'string' ? (err as { code: string }).code : '';
      const code = fbCode || 'EXCEPTION';
      const msg = err instanceof Error ? err.message : 'Activation failed.';
      setErrorCode(code);
      setError(
        code === 'TIMEOUT'
          ? `Verification timed out [TIMEOUT]. Check your internet connection and tap Verify & Activate Terminal again.`
          : `Could not reach licensing server [${code}]. Check your internet connection and retry.`
      );
      setErrorDetail(`Master Firestore tenants/${trimmedKey} · ${code} — ${msg}`);
    } finally {
      if (timer) clearTimeout(timer);
      activatingRef.current = false;
      setBusy(false);
    }
  }

  function handleActivate(e: React.FormEvent) {
    e.preventDefault();
    void runActivate();
  }

  const canContinueOfflineWithLicense = Boolean(
    existing && existing.deviceId === deviceId && hasValidActiveLicense(existing)
  );

  function handleContinueOffline() {
    if (!existing || existing.deviceId !== deviceId || !hasValidActiveLicense(existing)) {
      setErrorCode('OFFLINE_LICENSE_REQUIRED');
      setError(`An active, non-expired license is required before using Grafino Agro offline. Contact ${LICENSE_CONTACT_PHONE}.`);
      return;
    }
    setError('');
    setErrorCode('');
    setLockReason(undefined);
    onComplete(existing);
  }

  async function handleSwitchToLocal() {
    setBusy(true);
    setError('');
    setErrorCode('');
    setLockReason(undefined);
    try {
      const session = await clearLicenseSessionToLocalOnly();
      setLicenseKey('');
      setNotice('Switched to Local-Only Mode. Local SQLite data is untouched.');
      onComplete(session);
    } finally {
      setBusy(false);
    }
  }

  async function handleReverifyNow() {
    setVerifying(true);
    setError('');
    setErrorCode('');
    setErrorDetail('');
    setLockReason(undefined);
    setNotice('');
    try {
      const res = await verifyLicenseHeartbeat(true);
      if (res.checkedOnline) {
        if (res.locked) {
          const code = res.errorCode || res.blockReason;
          setLockReason(res.blockReason);
          setErrorCode(code);
          setError(`License status: ${getLockHeadline(res.blockReason) || res.blockReason} [${code}]. Contact ${LICENSE_CONTACT_PHONE}.`);
          setErrorDetail(`Master Firestore tenants/${res.session.licenseKey || '?'} · ${code}`);
        } else {
          setNotice('Terminal verified online.');
        }
        onComplete(res.session);
      } else if (res.session.deviceId === deviceId && hasValidActiveLicense(res.session)) {
        setNotice('Offline grace active — local POS continues without interruption.');
        if (res.errorCode) {
          setErrorDetail(`Master Firestore · ${res.errorCode}${res.errorMessage ? ` — ${res.errorMessage}` : ''}`);
        }
      } else {
        const code = res.errorCode || 'UNVERIFIED';
        setErrorCode(code);
        setError(res.errorMessage || `Could not verify license online [${code}].`);
        setErrorDetail(`Master Firestore · ${code}`);
      }
    } catch (err) {
      const fbCode = typeof (err as { code?: unknown })?.code === 'string' ? (err as { code: string }).code : '';
      const code = fbCode || 'EXCEPTION';
      const msg = err instanceof Error ? err.message : String(err);
      setErrorCode(code);
      setError(`Could not verify license online [${code}].`);
      setErrorDetail(`Master Firestore · ${code} — ${msg}`);
    } finally {
      setVerifying(false);
    }
  }

  async function handleAdminSignIn(e: React.FormEvent) {
    e.preventDefault();
    setAdminError('');
    setAdminErrorDetail('');
    if (!adminEmail.trim() || !adminPassword) {
      setAdminError('Enter your admin email and password.');
      return;
    }
    if (!masterConfigured) {
      setAdminError('Master licensing server is not configured. Continue in Local-Only Mode.');
      return;
    }

    setAdminBusy(true);
    try {
      const user = await signInMasterEmail(adminEmail, adminPassword);
      const allowed = await checkIsSuperAdminUid(user.uid);
      if (!allowed) {
        await signOutMaster().catch(() => {});
        setAdminError('This account is not authorized as an administrator.');
        setAdminErrorDetail(`Master Auth UID check failed · UID: ${user.uid}`);
        return;
      }
      setAdminPassword('');
      onSuperAdminAuthenticated?.();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Admin sign-in failed.';
      setAdminError(msg);
      const code = (err as { code?: string })?.code;
      if (code) {
        setAdminErrorDetail(`Master Auth · ${code}`);
      }
    } finally {
      setAdminBusy(false);
    }
  }

  const terminalForm = (
    <div className="space-y-4">
      {existing && (
        <div className="p-3 rounded-lg bg-slate-50 border border-slate-200 flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="space-y-0.5 min-w-0">
            <div className="font-semibold text-slate-900 flex items-center gap-1.5">
              {existing.mode === 'licensed' ? (
                <>
                  <Cloud className="w-3.5 h-3.5 text-emerald-700 shrink-0" />
                  <span>Licensed · {existing.shopName || existing.licenseKey}</span>
                </>
              ) : (
                <>
                  <HardDrive className="w-3.5 h-3.5 text-slate-600 shrink-0" />
                  <span>Local-Only Mode (Offline-First)</span>
                </>
              )}
            </div>
            <div className="text-[11px] text-slate-500 font-mono tabular-nums truncate">
              ID: {deviceId.slice(0, 18)}
              {existing.mode === 'licensed' && existing.expiresAt
                ? ` · Exp: ${existing.expiresAt.slice(0, 10)}`
                : ''}
            </div>
          </div>
          {existing.mode === 'licensed' && (
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                disabled={verifying || busy}
                onClick={handleReverifyNow}
                className="px-2.5 py-1 rounded-md border border-slate-300 bg-white hover:bg-slate-100 text-[11px] font-semibold text-slate-700 inline-flex items-center gap-1 disabled:opacity-50"
              >
                <RefreshCw className={`w-3 h-3 ${verifying ? 'animate-spin' : ''}`} />
                <span>Check</span>
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={handleSwitchToLocal}
                className="px-2.5 py-1 rounded-md border border-rose-200 bg-rose-50 hover:bg-rose-100 text-[11px] font-semibold text-rose-700 disabled:opacity-50"
              >
                Disconnect
              </button>
            </div>
          )}
        </div>
      )}

      <form onSubmit={handleActivate} noValidate className="space-y-3.5 relative z-10 pointer-events-auto">
        <div>
          <label htmlFor="terminal-license-key" className="block text-xs font-semibold text-slate-700 mb-1">
            License Key
          </label>
          <div className="relative">
            <KeyRound className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              ref={licenseInputRef}
              id="terminal-license-key"
              type="text"
              autoComplete="off"
              autoCapitalize="characters"
              autoCorrect="off"
              spellCheck={false}
              enterKeyHint="go"
              value={licenseKey}
              onFocus={clearStaleEmptyKeyError}
              onChange={(e) => handleLicenseKeyChange(e.target.value)}
              onInput={(e) => handleLicenseKeyChange(e.currentTarget.value)}
              onCompositionEnd={(e) => handleLicenseKeyChange(e.currentTarget.value)}
              placeholder="AGRI-XXXX-XXXX"
              className="w-full pl-9 pr-3 py-2.5 min-h-[44px] rounded-lg border border-slate-300 text-sm font-mono uppercase tracking-wider focus:outline-none focus:border-emerald-700 focus:ring-1 focus:ring-emerald-700"
            />
          </div>
        </div>

        <div>
          <label htmlFor="terminal-device-label" className="block text-xs font-semibold text-slate-700 mb-1">
            Terminal Name (optional)
          </label>
          <input
            id="terminal-device-label"
            type="text"
            maxLength={60}
            value={deviceLabel}
            onChange={(e) => setDeviceLabel(e.target.value)}
            placeholder="e.g. Main Counter PC"
            className="w-full px-3.5 py-2.5 min-h-[44px] rounded-lg border border-slate-300 text-sm focus:outline-none focus:border-emerald-700 focus:ring-1 focus:ring-emerald-700"
          />
        </div>

        {error && (
          <div role="alert" className="p-3 rounded-lg bg-rose-50 border border-rose-200 text-rose-800 text-xs font-medium space-y-1">
            {(lockReason || errorCode) && (
              <div className="flex flex-wrap items-center justify-between gap-2">
                {lockReason && <span className="font-bold">{getLockHeadline(lockReason)}</span>}
                {errorCode && (
                  <span className="font-mono text-[11px] font-bold text-rose-900 bg-rose-100 px-1.5 py-0.5 rounded">
                    {errorCode}
                  </span>
                )}
              </div>
            )}
            <div>{error}</div>
            {errorDetail && (
              <details className="pt-1 text-[11px] font-normal text-rose-700">
                <summary className="cursor-pointer font-semibold select-none">Diagnostic details</summary>
                <div className="mt-1 font-mono break-all">{errorDetail}</div>
              </details>
            )}
          </div>
        )}

        {notice && (
          <div className="p-2.5 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs font-medium flex items-center gap-1.5">
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            <span>{notice}</span>
          </div>
        )}

        <div className="space-y-2 pt-1">
          <button
            type="button"
            disabled={busy}
            onClick={() => void runActivate()}
            className="relative z-10 w-full min-h-[44px] py-2.5 px-4 rounded-lg bg-emerald-700 hover:bg-emerald-800 active:bg-emerald-900 text-white text-sm font-bold transition-colors touch-manipulation cursor-pointer disabled:opacity-50"
          >
            {busy ? 'Verifying Terminal...' : 'Verify & Activate Terminal'}
          </button>

          {canContinueOfflineWithLicense ? (
            <button
              type="button"
              disabled={busy}
              onClick={handleContinueOffline}
              className="relative z-10 w-full min-h-[44px] py-2.5 px-4 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 text-xs font-semibold transition-colors inline-flex items-center justify-center gap-1.5 touch-manipulation cursor-pointer disabled:opacity-50"
            >
              <CloudOff className="w-3.5 h-3.5 text-emerald-700 pointer-events-none" />
              <span>Continue Offline (Cached License)</span>
            </button>
          ) : (
            <div className="p-2.5 rounded-lg bg-slate-50 border border-slate-200 text-[11px] text-slate-600 text-center">
              Active license required to unlock this terminal (offline grace unlocks automatically after activation). Support:{' '}
              <a href={`tel:${LICENSE_CONTACT_PHONE}`} className="font-semibold text-slate-800 hover:text-emerald-700 tabular-nums">
                {LICENSE_CONTACT_PHONE}
              </a>
            </div>
          )}
        </div>
      </form>
    </div>
  );

  const adminForm = (
    <form onSubmit={handleAdminSignIn} className="space-y-4" autoComplete="off">
      <div className="p-3 rounded-lg bg-slate-50 border border-slate-200 text-xs text-slate-600 leading-relaxed">
        Sign in with your authorized administrator email and password to manage shop licenses, seats, BYOF configs, and device heartbeats.
      </div>

      <div>
        <label htmlFor="superadmin-email" className="block text-xs font-semibold text-slate-700 mb-1">
          Admin Email
        </label>
        <div className="relative">
          <Mail className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            id="superadmin-email"
            type="email"
            required
            autoComplete="off"
            value={adminEmail}
            onChange={(e) => {
              setAdminEmail(e.target.value);
              setAdminError('');
            }}
            placeholder="name@example.com"
            className="w-full pl-9 pr-3.5 py-2.5 min-h-[44px] rounded-lg border border-slate-300 text-sm focus:outline-none focus:border-emerald-700 focus:ring-1 focus:ring-emerald-700"
          />
        </div>
      </div>

      <div>
        <label htmlFor="superadmin-password" className="block text-xs font-semibold text-slate-700 mb-1">
          Password
        </label>
        <div className="relative">
          <KeyRound className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            id="superadmin-password"
            type={showAdminPass ? 'text' : 'password'}
            required
            autoComplete="new-password"
            value={adminPassword}
            onChange={(e) => {
              setAdminPassword(e.target.value);
              setAdminError('');
            }}
            placeholder="Enter password"
            className="w-full pl-9 pr-11 py-2.5 min-h-[44px] rounded-lg border border-slate-300 text-sm focus:outline-none focus:border-emerald-700 focus:ring-1 focus:ring-emerald-700"
          />
          <button
            type="button"
            onClick={() => setShowAdminPass((s) => !s)}
            aria-label={showAdminPass ? 'Hide password' : 'Show password'}
            className="absolute right-1.5 top-1/2 -translate-y-1/2 p-2 text-slate-400 hover:text-slate-700"
          >
            {showAdminPass ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
          </button>
        </div>
      </div>

      {adminError && (
        <div className="p-3 rounded-lg bg-rose-50 border border-rose-200 text-rose-800 text-xs font-medium break-words space-y-1">
          <div>{adminError}</div>
          {adminErrorDetail && (
            <details className="pt-1 text-[11px] font-normal text-rose-700">
              <summary className="cursor-pointer font-semibold select-none">Diagnostic details</summary>
              <div className="mt-1 font-mono break-all">{adminErrorDetail}</div>
            </details>
          )}
        </div>
      )}

      <button
        type="submit"
        disabled={adminBusy}
        className="w-full min-h-[44px] py-2.5 px-4 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-sm font-bold transition-colors disabled:opacity-50 inline-flex items-center justify-center gap-2"
      >
        <Shield className="w-4 h-4" />
        <span>{adminBusy ? 'Signing in...' : 'Sign In to License Registry'}</span>
      </button>
    </form>
  );

  // Modal variant (opened from SettingsView)
  if (variant === 'modal') {
    return (
      <div className="no-print fixed inset-0 z-[110] bg-slate-900/60 flex items-start sm:items-center justify-center px-2.5 sm:px-4 pt-[calc(max(env(safe-area-inset-top,0px),2rem)+0.75rem)] sm:pt-[calc(env(safe-area-inset-top,0px)+1rem)] pb-[calc(env(safe-area-inset-bottom,0px)+0.75rem)] sm:pb-[calc(env(safe-area-inset-bottom,0px)+1rem)] overflow-y-auto">
        <div className="w-full max-w-lg max-h-full sm:max-h-[90dvh] bg-white border border-slate-200 rounded-xl overflow-y-auto shadow-2xl">
          <div className="sticky top-0 z-10 px-4 sm:px-5 py-3.5 bg-slate-900 text-white flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="w-8 h-8 rounded-lg bg-emerald-700 flex items-center justify-center shrink-0">
                <Sprout className="w-4 h-4 text-white" />
              </div>
              <div className="min-w-0">
                <h1 className="text-sm font-bold leading-snug break-words">Verify Terminal &amp; License</h1>
                <p className="text-[11px] text-slate-300 truncate">{shopName || 'Grafino Agro'}</p>
              </div>
            </div>
            {onClose && (
              <button
                type="button"
                onClick={onClose}
                aria-label="Close setup"
                className="p-2 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800"
              >
                <X className="w-4 h-4" />
              </button>
            )}
          </div>
          <div className="p-4 sm:p-5 space-y-4">
            {terminalForm}
            <div className="pt-3 border-t border-slate-100 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500">
              <span className="font-mono break-all">Terminal ID: {deviceId.slice(0, 20)}</span>
              <a
                href={`tel:${LICENSE_CONTACT_PHONE}`}
                className="inline-flex items-center gap-1 font-semibold text-slate-700 hover:text-emerald-700 tabular-nums"
              >
                <Phone className="w-3 h-3" />
                <span>{LICENSE_CONTACT_PHONE}</span>
              </a>
            </div>
          </div>
        </div>
      </div>
    );
  }

  // Full-screen Gate 1 matching LoginScreen.tsx emerald split layout
  return (
    <div className="min-h-[100dvh] w-full overflow-y-auto bg-slate-900 flex flex-col items-center justify-start md:justify-center px-3 sm:px-4 pt-[calc(max(env(safe-area-inset-top,0px),2rem)+0.75rem)] md:pt-[calc(env(safe-area-inset-top,0px)+1rem)] pb-[calc(env(safe-area-inset-bottom,0px)+0.75rem)] sm:pb-[calc(env(safe-area-inset-bottom,0px)+1rem)] gap-4">
      <div className="relative z-10 w-full max-w-4xl flex flex-col md:flex-row rounded-2xl overflow-hidden border border-slate-700 bg-white shadow-2xl pointer-events-auto">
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
                <div className="text-xs text-emerald-200">
                  {shopName || 'Kisan Shop'}{shopCity ? ` · ${shopCity}` : ''}
                </div>
              </div>
            </div>

            <div className="pt-4 space-y-2">
              <h1 className="text-2xl font-bold leading-tight">
                Verify License &amp; Check Terminal
              </h1>
              <p className="urdu-font text-base text-emerald-100 leading-relaxed" dir="rtl">
                گرافینو ایگرو: محفوظ ادھار، ایکسپائری لاک اور مکمل کھاتہ سسٹم
              </p>
            </div>
          </div>

          <div className="pt-5 space-y-2.5 text-xs text-emerald-100/90 border-t border-emerald-800 mt-5 md:pt-8 md:mt-8">
            <div className="flex items-start gap-2">
              <ShieldCheck className="w-4 h-4 shrink-0 mt-0.5 text-emerald-300" />
              <span>100% offline-first local SQLite POS &amp; OneDrive atomic backup</span>
            </div>
            <div className="flex items-start gap-2">
              <ShieldCheck className="w-4 h-4 shrink-0 mt-0.5 text-emerald-300" />
              <span>Optional cloud license &amp; rolling 6-month backup sync</span>
            </div>
            <div className="flex items-start gap-2">
              <Phone className="w-4 h-4 shrink-0 mt-0.5 text-emerald-300" />
              <span className="tabular-nums">Support: {LICENSE_CONTACT_PHONE}</span>
            </div>
          </div>
        </div>

        {/* Right Panel: Terminal Verification + Super Admin Email/Password Login */}
        <div className="relative z-10 md:w-7/12 p-5 sm:p-8 flex flex-col justify-center min-w-0 pointer-events-auto">
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 sm:gap-3 mb-5">
            <div className="min-w-0">
              <h2 className="text-lg font-bold text-slate-900 leading-snug">
                {activeTab === 'terminal' ? 'Terminal Activation' : 'Admin Sign In'}
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                {activeTab === 'terminal'
                  ? 'Verify your shop license key or continue offline to Staff Sign In.'
                  : 'Authorized administrator access to the License Registry.'}
              </p>
            </div>
            {onClose && (
              <button
                type="button"
                onClick={onClose}
                className="text-xs font-semibold text-slate-500 hover:text-slate-800"
              >
                Back to Sign In
              </button>
            )}
          </div>

          {/* Segmented Mode Switcher */}
          {statusBanner && <div className="mb-4">{statusBanner}</div>}

          <div className="inline-flex items-center gap-1 p-1 bg-slate-100 border border-slate-200 rounded-lg mb-5 self-start overflow-x-auto max-w-full flex-nowrap">
            <button
              type="button"
              onClick={() => {
                setActiveTab('terminal');
                setAdminError('');
                setAdminErrorDetail('');
              }}
              className={`px-3.5 py-2 min-h-[40px] rounded-md text-xs font-semibold transition-colors whitespace-nowrap ${
                activeTab === 'terminal'
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Verify Terminal
            </button>
            {onSuperAdminAuthenticated && (
              <button
                type="button"
                onClick={() => {
                  setActiveTab('admin');
                  setError('');
                  setErrorDetail('');
                  setLockReason(undefined);
                }}
                className={`px-3.5 py-2 min-h-[40px] rounded-md text-xs font-semibold transition-colors whitespace-nowrap ${
                  activeTab === 'admin'
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Admin Sign In
              </button>
            )}
          </div>

          {activeTab === 'terminal' ? terminalForm : adminForm}

          <div className="pt-5 mt-5 border-t border-slate-100 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500">
            <span className="font-mono break-all">Terminal ID: {deviceId.slice(0, 22)}</span>
            <div className="flex flex-wrap items-center gap-3">
              {onClearCache && (
                <button
                  type="button"
                  disabled={clearingCache}
                  onClick={onClearCache}
                  className="inline-flex items-center gap-1 font-medium text-slate-500 hover:text-slate-800 disabled:opacity-50"
                >
                  <Trash2 className="w-3 h-3" />
                  <span>{clearingCache ? 'Clearing...' : 'Clear Cache & Reload'}</span>
                </button>
              )}
              <a
                href={`tel:${LICENSE_CONTACT_PHONE}`}
                className="inline-flex items-center gap-1 font-semibold text-slate-700 hover:text-emerald-700 tabular-nums"
              >
                <Phone className="w-3 h-3" />
                <span>{LICENSE_CONTACT_PHONE}</span>
              </a>
            </div>
          </div>
        </div>
      </div>

      <BrandingFooter
        onActivate={onOpenSupport}
        className="text-slate-400 hover:text-slate-200 text-center"
      />
    </div>
  );
}
