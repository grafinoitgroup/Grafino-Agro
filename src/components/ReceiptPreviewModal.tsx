import React, { useRef, useState } from 'react';
import { FileDown, MessageCircle, Printer, X } from 'lucide-react';
import { KisanShopReceipt } from './KisanShopReceipt.tsx';
import { GRAFINO_AGRO_BRAND } from '../lib/branding.tsx';
import { printKisanReceipt, saveKisanReceiptPdf } from '../lib/receiptPrint.ts';
import type { PaperSizeOption, ReceiptData, ReceiptSettings } from '../types/domain.ts';

interface ReceiptPreviewModalProps {
  open: boolean;
  receipt: ReceiptData | null;
  receiptSettings?: Partial<ReceiptSettings> | null;
  shopLogoDataUrl?: string;
  receiptFooter?: string;
  onClose: () => void;
  onWhatsApp?: () => void;
  onNotify: (msg: string, tone?: 'success' | 'warning' | 'error' | 'info') => void;
}

export function ReceiptPreviewModal({
  open,
  receipt,
  receiptSettings,
  shopLogoDataUrl,
  receiptFooter,
  onClose,
  onWhatsApp,
  onNotify,
}: ReceiptPreviewModalProps) {
  const receiptRef = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState<'print' | 'pdf' | null>(null);
  const paperSize: PaperSizeOption = receiptSettings?.paperSize || 'A5';

  if (!open || !receipt) return null;

  async function handlePrint() {
    if (!receiptRef.current || !receipt) return;
    setBusy('print');
    try {
      const res = await printKisanReceipt({
        receiptHtml: receiptRef.current.outerHTML,
        paperSize,
        deviceName: receiptSettings?.printerName,
        silent: false,
        title: `Bill ${receipt.voucherNo}`,
      });
      if (res.ok) {
        onNotify(res.mode === 'electron' ? 'Sent to printer.' : 'Print dialog opened.');
      } else {
        onNotify(res.error || 'Could not print receipt.', 'error');
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Print failed.', 'error');
    } finally {
      setBusy(null);
    }
  }

  async function handleSavePdf() {
    if (!receiptRef.current || !receipt) return;
    setBusy('pdf');
    try {
      const safeVoucher = receipt.voucherNo.replace(/[^a-zA-Z0-9_-]/g, '_');
      const res = await saveKisanReceiptPdf({
        receiptHtml: receiptRef.current.outerHTML,
        paperSize,
        defaultFileName: `KisanShop-${safeVoucher}.pdf`,
        title: `Bill ${receipt.voucherNo}`,
      });
      if (res.canceled) return;
      if (res.ok) {
        onNotify(
          res.filePath
            ? `Saved PDF: ${res.filePath}`
            : 'Choose "Save as PDF" in the print dialog.'
        );
      } else {
        onNotify(res.error || 'Could not save PDF.', 'error');
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'PDF export failed.', 'error');
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="no-print fixed inset-0 z-[100] bg-slate-900/60 flex items-center justify-center p-4">
      <div
        className={`w-full max-h-[94vh] flex flex-col rounded-2xl bg-slate-100 border border-slate-300 shadow-2xl overflow-hidden ${
          paperSize === 'A4' ? 'max-w-3xl' : paperSize === 'A5' ? 'max-w-2xl' : 'max-w-md'
        }`}
      >
        <header className="px-5 py-3 bg-white border-b border-slate-200 flex items-center justify-between gap-3 shrink-0">
          <div className="min-w-0">
            <h2 className="text-sm font-bold text-slate-900 truncate">
              Bill Generated: {receipt.voucherNo}
            </h2>
            <p className="text-[11px] text-slate-500">
              {GRAFINO_AGRO_BRAND.name} · {receipt.customerName} · Paper: {paperSize}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="p-1.5 rounded-lg text-slate-400 hover:bg-slate-100 hover:text-slate-700"
          >
            <X className="w-4 h-4" />
          </button>
        </header>

        <div className="flex-1 overflow-y-auto p-5 bg-slate-200/70">
          <KisanShopReceipt
            ref={receiptRef}
            receipt={receipt}
            settings={receiptSettings}
            paperSize={paperSize}
            shopLogoDataUrl={shopLogoDataUrl}
            receiptFooter={receiptFooter}
          />
        </div>

        <footer className="px-5 py-3 bg-white border-t border-slate-200 flex flex-wrap items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2">
            {onWhatsApp && receipt.customerPhone && (
              <button
                type="button"
                onClick={onWhatsApp}
                className="px-3.5 py-2 rounded-lg border border-emerald-300 bg-emerald-50 hover:bg-emerald-100 text-emerald-800 text-xs font-semibold inline-flex items-center gap-1.5 whitespace-nowrap"
              >
                <MessageCircle className="w-3.5 h-3.5" />
                <span>WhatsApp</span>
              </button>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={busy !== null}
              onClick={handleSavePdf}
              className="px-4 py-2 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-900 text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-60 whitespace-nowrap"
            >
              <FileDown className="w-3.5 h-3.5" />
              <span>{busy === 'pdf' ? 'Saving PDF...' : 'Save as PDF'}</span>
            </button>
            <button
              type="button"
              disabled={busy !== null}
              onClick={handlePrint}
              className="px-4 py-2 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-60 whitespace-nowrap"
            >
              <Printer className="w-3.5 h-3.5" />
              <span>{busy === 'print' ? 'Printing...' : 'Print Receipt'}</span>
            </button>
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold whitespace-nowrap"
            >
              New Sale
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}
