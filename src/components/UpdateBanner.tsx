import React from 'react';
import { Download, RefreshCw, Sparkles, X } from 'lucide-react';
import type { AppUpdateStatus } from '../lib/appUpdater.ts';

interface UpdateBannerProps {
  status: AppUpdateStatus;
  onDownload: () => void;
  onInstall: () => void;
  onDismiss: () => void;
}

export function UpdateBanner({ status, onDownload, onInstall, onDismiss }: UpdateBannerProps) {
  if (!['available', 'downloading', 'downloaded'].includes(status.state)) {
    return null;
  }

  return (
    <div
      role="status"
      aria-live="polite"
      className="px-3 py-2 bg-emerald-50 border-b border-emerald-200 text-emerald-950 text-xs flex flex-wrap items-center justify-between gap-2 shrink-0"
    >
      <div className="flex items-center gap-2 min-w-0">
        {status.state === 'downloading' ? (
          <RefreshCw className="w-3.5 h-3.5 text-emerald-700 animate-spin shrink-0" />
        ) : (
          <Sparkles className="w-3.5 h-3.5 text-emerald-700 shrink-0" />
        )}
        <span className="font-semibold">
          {status.state === 'available' &&
            `Update available${status.latestVersion ? ` (v${status.latestVersion})` : ''}`}
          {status.state === 'downloading' &&
            `Downloading update${typeof status.percent === 'number' ? ` (${Math.round(status.percent)}%)` : '...'}`}
          {status.state === 'downloaded' &&
            `Update ready to install${status.latestVersion ? ` (v${status.latestVersion})` : ''}`}
        </span>
        {status.message && status.state !== 'downloading' && (
          <span className="text-[11px] text-emerald-800 truncate hidden sm:inline">
            · {status.message}
          </span>
        )}
      </div>

      <div className="flex items-center gap-1.5 shrink-0">
        {status.state === 'available' && (
          <button
            type="button"
            onClick={onDownload}
            className="px-2.5 py-1 rounded-md bg-emerald-700 hover:bg-emerald-800 text-white text-[11px] font-semibold inline-flex items-center gap-1"
          >
            <Download className="w-3 h-3" />
            <span>{status.platform === 'android' ? 'Download APK' : 'Download Update'}</span>
          </button>
        )}
        {status.state === 'downloaded' && (
          <button
            type="button"
            onClick={onInstall}
            className="px-2.5 py-1 rounded-md bg-emerald-700 hover:bg-emerald-800 text-white text-[11px] font-semibold inline-flex items-center gap-1"
          >
            <RefreshCw className="w-3 h-3" />
            <span>Restart &amp; Install</span>
          </button>
        )}
        <button
          type="button"
          onClick={onDismiss}
          aria-label="Dismiss update notification"
          className="p-1 rounded-md text-emerald-800 hover:bg-emerald-100"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>
    </div>
  );
}
