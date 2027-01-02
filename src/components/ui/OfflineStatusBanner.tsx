import React, { useState } from 'react';
import { ChevronDown, ChevronUp, RefreshCw, Trash2, WifiOff, X } from 'lucide-react';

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

  return (
    <div
      role="status"
      aria-live="polite"
      className={`rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-950 ${className}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <WifiOff className="w-3.5 h-3.5 text-amber-700 shrink-0" />
          <span className="font-medium leading-snug">{message}</span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
          {onRetry && (
            <button
              type="button"
              disabled={retrying || clearingCache}
              onClick={onRetry}
              className="px-2 py-1 rounded-md border border-amber-300 bg-white hover:bg-amber-100/70 text-[11px] font-semibold text-amber-950 inline-flex items-center gap-1 disabled:opacity-50"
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
              className="px-1.5 py-1 rounded-md text-[11px] font-semibold text-amber-900 hover:bg-amber-100 inline-flex items-center gap-0.5"
            >
              <span>{showDetails ? 'Hide details' : 'Details'}</span>
              {showDetails ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
            </button>
          )}
          {onDismiss && (
            <button
              type="button"
              onClick={onDismiss}
              aria-label="Dismiss offline status banner"
              className="p-1 rounded-md text-amber-800 hover:bg-amber-100"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>

      {diagnostic && showDetails && (
        <div className="mt-2 pt-2 border-t border-amber-200/80 font-mono text-[11px] text-amber-900 break-all">
          {diagnostic}
        </div>
      )}
    </div>
  );
}
