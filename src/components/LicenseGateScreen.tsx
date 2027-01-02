import React, { useRef, useState } from 'react';
import {
  Ban,
  KeyRound,
  Lock,
  MonitorX,
  Phone,
  RefreshCw,
  ShieldAlert,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import { postUnlockLicense } from '../lib/api.ts';
import {
  getLicenseBlockMessage,
  LICENSE_CONTACT_PHONE,
  saveLocalLicense,
  validateAndActivateLicense,
  verifyLicenseHeartbeat,
} from '../lib/license.ts';
import { clearClientCacheAndReload } from '../lib/offlineDb.ts';
import type { LicenseMode, LicenseSession, LicenseState } from '../types/domain.ts';

function defaultDateForMode(mode: LicenseMode): string {
  const days = mode === 'trial_7d' ? 7 : mode === 'licensed' ? 365 : 0;
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

interface LicenseAdminFormProps {
  license: LicenseState;
  onUnlocked: (next: LicenseState) => void;
  onClose?: () => void;
}

export function LicenseAdminForm({ license, onUnlocked, onClose }: LicenseAdminFormProps) {
  const [mode, setMode] = useState<LicenseMode>(license.mode === 'expired' ? 'licensed' : 'licensed');
  const [expiresAt, setExpiresAt] = useState<string>(defaultDateForMode('licensed'));
  const [pin, setPin] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!pin.trim()) {
      setError('Enter the Owner / Admin PIN.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const res = await postUnlockLicense({
        pin: pin.trim(),
        mode,
        expiresAt: mode === 'expired' ? undefined : expiresAt || undefined,
        clearMaintenance: mode !== 'expired',
      });
      const saved = saveLocalLicense(res.license);
      setPin('');
      onUnlocked(saved);
      onClose?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to update license.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-3 text-left">
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
        <div>
          <label className="block text-[11px] font-semibold text-slate-700 mb-1">License Mode</label>
          <select
            value={mode}
            onChange={(e) => {
              const nextMode = e.target.value as LicenseMode;
              setMode(nextMode);
              setExpiresAt(defaultDateForMode(nextMode));
            }}
            className="w-full px-2.5 py-2 border border-slate-300 rounded-lg text-xs bg-white"
          >
            <option value="licensed">Licensed (Active)</option>
            <option value="trial_7d">7-Day Trial</option>
            <option value="expired">Expired / Lock</option>
          </select>
        </div>
        {mode !== 'expired' && (
          <div>
            <label className="block text-[11px] font-semibold text-slate-700 mb-1">New Expiry Date</label>
            <input
              type="date"
              required
              value={expiresAt}
              onChange={(e) => setExpiresAt(e.target.value)}
              className="w-full px-2.5 py-2 border border-slate-300 rounded-lg text-xs"
            />
          </div>
        )}
      </div>

      <div>
        <label className="block text-[11px] font-semibold text-slate-700 mb-1">
          Owner / Admin PIN
        </label>
        <input
          type="password"
          inputMode="numeric"
          autoComplete="off"
          required
          value={pin}
          onChange={(e) => setPin(e.target.value)}
          placeholder="Enter Owner PIN to apply"
          className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs font-mono"
        />
      </div>

      {error && (
        <div className="p-2.5 rounded-lg bg-rose-50 border border-rose-200 text-rose-800 text-[11px] font-medium">
          {error}
        </div>
      )}

      <div className="flex items-center justify-end gap-2 pt-1">
        {onClose && (
          <button
            type="button"
            onClick={onClose}
            className="px-3 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-xs font-medium text-slate-700"
          >
            Cancel
          </button>
        )}
        <button
          type="submit"
          disabled={busy}
          className="px-4 py-1.5 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-60"
        >
          <KeyRound className="w-3.5 h-3.5" />
          <span>{busy ? 'Applying...' : 'Apply License'}</span>
        </button>
      </div>
    </form>
  );
}

interface LicenseGateScreenProps {
  license: LicenseState;
  shopName?: string;
  onUnlocked: (next: LicenseState) => void;
  onSessionUpdated?: (session: LicenseSession) => void;
}

export function LicenseGateScreen({
  license,
  shopName,
  onUnlocked,
  onSessionUpdated,
}: LicenseGateScreenProps) {
  const [showUnlock, setShowUnlock] = useState(false);
  const [showKeyForm, setShowKeyForm] = useState(false);
  const [newKey, setNewKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [feedbackCode, setFeedbackCode] = useState('');
  const [feedbackDetail, setFeedbackDetail] = useState('');
  const [clearingCache, setClearingCache] = useState(false);
  const activatingRef = useRef(false);
  const keyInputRef = useRef<HTMLInputElement | null>(null);

  const info = getLicenseBlockMessage(license);
  const isRemoteLock =
    license.blockReason === 'suspended' ||
    license.blockReason === 'kicked' ||
    license.blockReason === 'seat_limit' ||
    Boolean(license.licenseKey);

  const iconWrapClass =
    license.blockReason === 'trial_expired' || license.blockReason === 'seat_limit'
      ? 'bg-amber-100 text-amber-700'
      : 'bg-rose-100 text-rose-700';

  const renderIcon = () => {
    switch (license.blockReason) {
      case 'suspended':
        return <Ban className="w-6 h-6" />;
      case 'kicked':
        return <MonitorX className="w-6 h-6" />;
      case 'seat_limit':
        return <Users className="w-6 h-6" />;
      case 'trial_expired':
      case 'expired':
        return <Lock className="w-6 h-6" />;
      default:
        return <ShieldAlert className="w-6 h-6" />;
    }
  };

  async function handleRetryVerification() {
    setBusy(true);
    setFeedback('');
    setFeedbackCode('');
    setFeedbackDetail('');
    try {
      const res = await verifyLicenseHeartbeat(true);
      onSessionUpdated?.(res.session);
      if (!res.locked) {
        onUnlocked({ ...license, blocked: false, blockReason: 'none', remoteStatus: res.session.status });
      } else {
        const code = res.errorCode || res.blockReason;
        setFeedbackCode(code);
        setFeedback(`Still locked (${res.blockReason}) [${code}]. Contact ${LICENSE_CONTACT_PHONE}.`);
        setFeedbackDetail(
          `Master Firestore tenants/${res.session.licenseKey || license.licenseKey || '?'} · ${code}${res.errorMessage ? ` — ${res.errorMessage}` : ''}`
        );
      }
    } catch (err) {
      const fbCode = typeof (err as { code?: unknown })?.code === 'string' ? (err as { code: string }).code : '';
      const code = fbCode || 'EXCEPTION';
      setFeedbackCode(code);
      setFeedback(`Could not reach licensing server [${code}]. Check your internet connection.`);
      setFeedbackDetail(`Master Firestore · ${code} — ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  }

  function normalizeLicenseInput(rawValue: string): string {
    return rawValue.trim().toUpperCase();
  }

  function clearStaleEmptyKeyFeedback() {
    if (feedbackCode === 'EMPTY_KEY') {
      setFeedback('');
      setFeedbackCode('');
      setFeedbackDetail('');
    }
  }

  function handleNewKeyChange(rawValue: string) {
    const normalized = normalizeLicenseInput(rawValue);
    setNewKey(normalized);
    setFeedback('');
    setFeedbackCode('');
    setFeedbackDetail('');
  }

  async function runActivateKey() {
    if (activatingRef.current) return;
    const rawValue =
      keyInputRef.current != null
        ? keyInputRef.current.value
        : newKey;
    const trimmedKey = normalizeLicenseInput(rawValue);
    if (trimmedKey !== newKey) {
      setNewKey(trimmedKey);
    }
    if (!trimmedKey) {
      setFeedbackCode('EMPTY_KEY');
      setFeedback('Enter a license key (e.g. AGRI-XXXX-XXXX) to activate.');
      setFeedbackDetail('');
      return;
    }
    activatingRef.current = true;
    setBusy(true);
    setFeedback('');
    setFeedbackCode('');
    setFeedbackDetail('');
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
        validateAndActivateLicense(trimmedKey),
        timeoutPromise,
      ]);
      if (!res.ok || !res.session) {
        const code = res.errorCode || res.lockReason || 'ACTIVATION_ERROR';
        setFeedbackCode(code);
        setFeedback(res.error || `Invalid license key [${code}].`);
        setFeedbackDetail(
          `Master Firestore tenants/${trimmedKey} · ${code}`
        );
        return;
      }
      onSessionUpdated?.(res.session);
      onUnlocked({
        ...license,
        mode: 'licensed',
        blocked: false,
        blockReason: 'none',
        remoteStatus: 'active',
        licenseKey: res.session.licenseKey,
        expiresAt: res.session.expiresAt,
      });
    } catch (err) {
      const fbCode = typeof (err as { code?: unknown })?.code === 'string' ? (err as { code: string }).code : '';
      const code = fbCode || 'EXCEPTION';
      const msg = err instanceof Error ? err.message : String(err);
      setFeedbackCode(code);
      setFeedback(
        code === 'TIMEOUT'
          ? 'Verification timed out [TIMEOUT]. Check your internet connection and tap Activate again.'
          : `Could not reach licensing server [${code}]. Check your internet connection.`
      );
      setFeedbackDetail(`Master Firestore tenants/${trimmedKey} · ${code} — ${msg}`);
    } finally {
      if (timer) clearTimeout(timer);
      activatingRef.current = false;
      setBusy(false);
    }
  }

  function handleActivateKey(e: React.FormEvent) {
    e.preventDefault();
    void runActivateKey();
  }

  async function handleClearCache() {
    setClearingCache(true);
    try {
      await clearClientCacheAndReload({ resetLicenseAuth: true });
    } catch {
      setClearingCache(false);
    }
  }

  return (
    <div className="min-h-[100dvh] w-full overflow-y-auto flex items-start sm:items-center justify-center bg-slate-950 px-4 sm:px-6 pt-[calc(max(env(safe-area-inset-top,0px),2rem)+0.75rem)] sm:pt-[calc(env(safe-area-inset-top,0px)+1.5rem)] pb-[calc(env(safe-area-inset-bottom,0px)+1rem)] sm:pb-[calc(env(safe-area-inset-bottom,0px)+1.5rem)]">
      <div className="relative z-10 w-full max-w-md bg-white rounded-xl border border-slate-200 shadow-2xl p-5 sm:p-6 text-center space-y-4 pointer-events-auto">
        <div className={`w-12 h-12 rounded-xl mx-auto flex items-center justify-center ${iconWrapClass}`}>
          {renderIcon()}
        </div>

        <div className="space-y-1.5">
          {(shopName || license.shopName) && (
            <div className="text-[11px] font-semibold text-slate-500">
              {license.shopName || shopName}
            </div>
          )}
          <h1 className="text-lg font-bold text-slate-900">{info.title}</h1>
          <p className="text-sm font-medium text-slate-700 leading-relaxed">{info.message}</p>
          {info.note && (
            <p className="text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2 mt-2">
              {info.note}
            </p>
          )}
        </div>

        <div className="pt-1 flex flex-wrap items-center justify-center gap-2">
          <a
            href={`tel:${LICENSE_CONTACT_PHONE}`}
            className="inline-flex items-center justify-center gap-2 min-h-[44px] px-5 py-2.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-sm font-bold tabular-nums"
          >
            <Phone className="w-4 h-4" />
            <span>{LICENSE_CONTACT_PHONE}</span>
          </a>
          {isRemoteLock && (
            <button
              type="button"
              disabled={busy}
              onClick={handleRetryVerification}
              className="relative z-10 inline-flex items-center justify-center gap-1.5 min-h-[44px] px-4 py-2.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 text-xs font-semibold touch-manipulation cursor-pointer disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${busy ? 'animate-spin' : ''}`} />
              <span>Retry Check</span>
            </button>
          )}
        </div>

        {feedback && (
          <div className="p-2.5 rounded-lg bg-rose-50 border border-rose-200 text-rose-800 text-[11px] font-medium text-left space-y-1">
            {feedbackCode && (
              <div className="font-mono text-[10px] font-bold text-rose-900 bg-rose-100 px-1.5 py-0.5 rounded inline-block">
                {feedbackCode}
              </div>
            )}
            <div>{feedback}</div>
            {feedbackDetail && (
              <details className="pt-0.5 text-[11px] font-normal text-rose-700">
                <summary className="cursor-pointer font-semibold select-none">Details</summary>
                <div className="mt-1 font-mono break-all">{feedbackDetail}</div>
              </details>
            )}
          </div>
        )}

        <div className="text-[11px] text-slate-500 font-mono">
          {license.licenseKey ? `Key: ${license.licenseKey} · ` : ''}
          Status: {license.remoteStatus || license.mode}
          {license.expiresAt ? ` · Expiry: ${license.expiresAt.slice(0, 10)}` : ''}
        </div>

        <div className="pt-2 border-t border-slate-100 space-y-2">
          {!showUnlock && !showKeyForm && (
            <div className="flex items-center justify-center gap-4">
              <button
                type="button"
                onClick={() => {
                  setShowKeyForm(true);
                  setShowUnlock(false);
                }}
                className="text-[11px] font-medium text-slate-500 hover:text-slate-900 transition-colors"
              >
                Enter License Key
              </button>
              <span aria-hidden="true" className="text-slate-300">·</span>
              <button
                type="button"
                onClick={() => {
                  setShowUnlock(true);
                  setShowKeyForm(false);
                }}
                className="text-[11px] font-medium text-slate-500 hover:text-slate-900 transition-colors"
              >
                Admin Unlock
              </button>
              <span aria-hidden="true" className="text-slate-300">·</span>
              <button
                type="button"
                disabled={clearingCache}
                onClick={() => void handleClearCache()}
                className="text-[11px] font-medium text-slate-500 hover:text-slate-900 transition-colors inline-flex items-center gap-1 disabled:opacity-50"
              >
                <Trash2 className="w-3 h-3" />
                <span>{clearingCache ? 'Clearing...' : 'Clear Cache & Reload'}</span>
              </button>
            </div>
          )}

          {showKeyForm && (
            <form onSubmit={handleActivateKey} noValidate className="pt-2 space-y-2 text-left relative z-10 pointer-events-auto">
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold text-slate-800">Activate / Switch License Key</span>
                <button
                  type="button"
                  onClick={() => setShowKeyForm(false)}
                  aria-label="Close license key form"
                  className="p-1 text-slate-400 hover:text-slate-700"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
              <div className="flex flex-col sm:flex-row gap-2">
                <input
                  ref={keyInputRef}
                  type="text"
                  autoComplete="off"
                  autoCapitalize="characters"
                  autoCorrect="off"
                  spellCheck={false}
                  enterKeyHint="go"
                  value={newKey}
                  onFocus={clearStaleEmptyKeyFeedback}
                  onChange={(e) => handleNewKeyChange(e.target.value)}
                  onInput={(e) => handleNewKeyChange(e.currentTarget.value)}
                  onCompositionEnd={(e) => handleNewKeyChange(e.currentTarget.value)}
                  placeholder="AGRI-XXXX-XXXX"
                  className="flex-1 min-h-[44px] px-3 py-2 border border-slate-300 rounded-lg text-xs font-mono uppercase"
                />
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void runActivateKey()}
                  className="relative z-10 min-h-[44px] px-4 py-2 rounded-lg bg-emerald-700 hover:bg-emerald-800 active:bg-emerald-900 text-white text-xs font-semibold touch-manipulation cursor-pointer disabled:opacity-60 whitespace-nowrap"
                >
                  {busy ? 'Checking...' : 'Activate'}
                </button>
              </div>
            </form>
          )}

          {showUnlock && (
            <div className="pt-2 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold text-slate-800">Owner / Admin License Unlock</span>
                <button
                  type="button"
                  onClick={() => setShowUnlock(false)}
                  aria-label="Close unlock form"
                  className="p-1 text-slate-400 hover:text-slate-700"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
              <LicenseAdminForm
                license={license}
                onUnlocked={(next) => {
                  setShowUnlock(false);
                  onUnlocked(next);
                }}
              />
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
