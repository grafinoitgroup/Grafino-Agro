import React, { useEffect, useState } from 'react';
import { ChevronDown, ChevronUp, Cloud, RefreshCw, Trash2, WifiOff, X } from 'lucide-react';
import { isClientFirebaseActive } from '../../lib/firebase.ts';
import { hasValidActiveLicense, readLicenseSession } from '../../lib/license.ts';

interface OfflineStatusBannerProps {
  message: string;
  diagnostic?: string;
  onRetry?: () => void;
  onClearCache?: () => void;
  onDismiss?: () => void;
  retrying?: boolean;
  clearingCache?: boolean;
  className?: string;
}

function checkIsCloudSynced(): boolean {
  if (typeof navigator !== 'undefined' && !navigator.onLine) return false;
  const session = readLicenseSession();
  return Boolean(
    hasValidActiveLicense(session) &&
      session?.cloudSyncEnabled &&
      session?.shopId &&
      isClientFirebaseActive()
  );
}

function isLegacyOfflineMessage(msg: string): boolean {
  const lower = (msg || '').toLowerCase();
  return (
    lower.includes('no live backend api') ||
    lower.includes('running in local/offline mode') ||
    lower.includes('local/offline mode') ||
    lower.includes('local browser storage active') ||
    lower.includes('no live api backend')
  );
}

export function OfflineStatusBanner({
  message,
  diagnostic,
  onRetry,
  onClearCache,
  onDismiss,
  retrying = false,
  clearingCache = false,
  className = '',
}: OfflineStatusBannerProps) {
  const [showDetails, setShowDetails] = useState(false);
  const [cloudSynced, setCloudSynced] = useState<boolean>(() => checkIsCloudSynced());

  useEffect(() => {
    const refresh = () => setCloudSynced(checkIsCloudSynced());
    refresh();
    window.addEventListener('online', refresh);
    window.addEventListener('offline', refresh);
    window.addEventListener('grafino:client-firebase-ready', refresh);
    window.addEventListener('grafino:realtime-sync', refresh);
    return () => {
      window.removeEventListener('online', refresh);
      window.removeEventListener('offline', refresh);
      window.removeEventListener('grafino:client-firebase-ready', refresh);
      window.removeEventListener('grafino:realtime-sync', refresh);
    };
  }, []);

  const badgeLabel = cloudSynced
    ? 'Cloud Synced (Client Firebase)'
    : 'Local Browser Storage (Offline)';

  const displayMessage = isLegacyOfflineMessage(message) ? badgeLabel : message;

  const containerCls = cloudSynced
    ? 'border-emerald-200 bg-emerald-50 text-emerald-950'
    : 'border-amber-200 bg-amber-50 text-amber-950';
  const badgeCls = cloudSynced
    ? 'border-emerald-300 bg-emerald-100 text-emerald-900'
    : 'border-amber-300 bg-amber-100 text-amber-900';
  const retryBtnCls = cloudSynced
    ? 'border-emerald-300 bg-white hover:bg-emerald-100/70 text-emerald-950'
    : 'border-amber-300 bg-white hover:bg-amber-100/70 text-amber-950';
  const detailsBtnCls = cloudSynced
    ? 'text-emerald-900 hover:bg-emerald-100'
    : 'text-amber-900 hover:bg-amber-100';
  const detailsBoxCls = cloudSynced
    ? 'border-emerald-200/80 text-emerald-900'
    : 'border-amber-200/80 text-amber-900';
  const dismissCls = cloudSynced
    ? 'text-emerald-800 hover:bg-emerald-100'
    : 'text-amber-800 hover:bg-amber-100';

  return (
    <div
      role="status"
      aria-live="polite"
      className={`rounded-lg border px-3 py-2 text-xs ${containerCls} ${className}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <span
            className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-[11px] font-semibold shrink-0 ${badgeCls}`}
          >
            {cloudSynced ? (
              <Cloud className="w-3.5 h-3.5 text-emerald-700 shrink-0" />
            ) : (
              <WifiOff className="w-3.5 h-3.5 text-amber-700 shrink-0" />
            )}
            <span>{badgeLabel}</span>
          </span>
          {displayMessage !== badgeLabel && (
            <span className="font-medium leading-snug">{displayMessage}</span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
          {onRetry && (
            <button
              type="button"
              disabled={retrying || clearingCache}
              onClick={onRetry}
              className={`px-2 py-1 rounded-md border text-[11px] font-semibold inline-flex items-center gap-1 disabled:opacity-50 ${retryBtnCls}`}
            >
              <RefreshCw className={`w-3 h-3 ${retrying ? 'animate-spin' : ''}`} />
              <span>Retry</span>
            </button>
          )}
          {onClearCache && (
            <button
              type="button"
              disabled={clearingCache || retrying}
              onClick={onClearCache}
              className="px-2 py-1 rounded-md border border-slate-300 bg-white hover:bg-slate-100 text-[11px] font-semibold text-slate-800 inline-flex items-center gap-1 disabled:opacity-50"
            >
              <Trash2 className="w-3 h-3 text-slate-600" />
              <span>{clearingCache ? 'Clearing...' : 'Clear Cache & Reload'}</span>
            </button>
          )}
          {diagnostic && (
            <button
              type="button"
              onClick={() => setShowDetails((v) => !v)}
              aria-expanded={showDetails}
              className={`px-1.5 py-1 rounded-md text-[11px] font-semibold inline-flex items-center gap-0.5 ${detailsBtnCls}`}
            >
              <span>{showDetails ? 'Hide details' : 'Details'}</span>
              {showDetails ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
            </button>
          )}
          {onDismiss && (
            <button
              type="button"
              onClick={onDismiss}
              aria-label="Dismiss sync status banner"
              className={`p-1 rounded-md ${dismissCls}`}
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>

      {diagnostic && showDetails && (
        <div className={`mt-2 pt-2 border-t font-mono text-[11px] break-all ${detailsBoxCls}`}>
          {diagnostic}
        </div>
      )}
    </div>
  );
}
