import React from 'react';
import { X } from 'lucide-react';

export interface ToastItem {
  id: number;
  message: string;
  tone: 'success' | 'warning' | 'error' | 'info';
}

interface ToastHostProps {
  toasts: ToastItem[];
  onDismiss: (id: number) => void;
}

export function ToastHost({ toasts, onDismiss }: ToastHostProps) {
  if (!toasts.length) return null;
  return (
    <div className="no-print fixed bottom-4 right-4 z-[60] flex flex-col gap-2 max-w-sm">
      {toasts.map((t) => {
        const cls =
          t.tone === 'error'
            ? 'bg-rose-700 text-white'
            : t.tone === 'warning'
            ? 'bg-amber-600 text-white'
            : t.tone === 'info'
            ? 'bg-slate-900 text-white'
            : 'bg-emerald-800 text-white';
        return (
          <div
            key={t.id}
            role="status"
            className={`${cls} text-xs font-medium px-4 py-2.5 rounded-lg shadow-lg flex items-center justify-between gap-3`}
          >
            <span>{t.message}</span>
            <button
              type="button"
              onClick={() => onDismiss(t.id)}
              aria-label="Dismiss notification"
              className="opacity-80 hover:opacity-100 shrink-0"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        );
      })}
    </div>
  );
}
