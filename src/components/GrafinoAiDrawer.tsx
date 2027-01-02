import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  FileUp,
  MessageSquare,
  Send,
  Trash2,
  X,
} from 'lucide-react';
import {
  applyAiAction,
  confirmAiImport,
  fetchAiStatus,
  importProductsWithAi,
  sendAiChat,
} from '../lib/api.ts';
import { fmt, generateIdempotencyKey } from '../lib/format.ts';
import type {
  AiImportItem,
  AiProposedAction,
  AiQuotaConfig,
  SafeUser,
} from '../types/domain.ts';
import type { ViewId } from './Drawer.tsx';

interface GrafinoAiDrawerProps {
  open: boolean;
  user: SafeUser;
  canSeePurchaseRates: boolean;
  onClose: () => void;
  onNavigate: (view: ViewId) => void;
  onRefresh: () => Promise<void>;
  onNotify: (msg: string, tone?: 'success' | 'warning' | 'error' | 'info') => void;
}

interface ChatMsg {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  proposedAction?: AiProposedAction | null;
  applied?: boolean;
  creditsCharged?: number;
}

const QUICK_PROMPTS = [
  'Which products are low stock or expiring within 45 days?',
  'Who owes the highest Udhar right now?',
  'Record Rs. 1500 electricity bill paid in Cash',
  'Summarize today’s cash & bank standing',
];

export function GrafinoAiDrawer({
  open,
  user,
  canSeePurchaseRates,
  onClose,
  onNavigate,
  onRefresh,
  onNotify,
}: GrafinoAiDrawerProps) {
  const [tab, setTab] = useState<'chat' | 'import'>('chat');
  const [status, setStatus] = useState<(AiQuotaConfig & { enabled: boolean; configured: boolean }) | null>(null);
  const [loadingStatus, setLoadingStatus] = useState(false);

  // Advisor Chat
  const [chatInput, setChatInput] = useState('');
  const [chatBusy, setChatBusy] = useState(false);
  const [applyBusyId, setApplyBusyId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMsg[]>([]);

  // Product / Stock Smart Import
  const [importText, setImportText] = useState('');
  const [attachmentName, setAttachmentName] = useState('');
  const [attachmentDataUrl, setAttachmentDataUrl] = useState('');
  const [attachmentMime, setAttachmentMime] = useState('');
  const [extractBusy, setExtractBusy] = useState(false);
  const [saveBusy, setSaveBusy] = useState(false);
  const [importSummary, setImportSummary] = useState('');
  const [importRows, setImportRows] = useState<AiImportItem[]>([]);

  const loadStatus = useCallback(async () => {
    setLoadingStatus(true);
    try {
      const res = await fetchAiStatus();
      setStatus(res);
    } catch {
      // ignore transient error
    } finally {
      setLoadingStatus(false);
    }
  }, []);

  useEffect(() => {
    if (open) {
      loadStatus();
    }
  }, [open, loadStatus]);

  if (!open) return null;

  const creditsLeft = status?.creditsRemaining ?? 0;
  const costChat = status?.costChat ?? 1;
  const costImport = status?.costImport ?? 5;
  const aiNotConfigured = status !== null && !status.configured;
  const chatBlocked = aiNotConfigured || creditsLeft < costChat;
  const importBlocked = aiNotConfigured || creditsLeft < costImport;
  const exhaustedMessage =
    'AI credits exhausted (0 remaining). Please contact Grafino IT Group (03336305066) to recharge credits.';
  const notConfiguredMessage =
    'AI API key is not set (configure GEMINI_API_KEY in environment or via Support Access). POS, Khata, and all local features continue working offline.';

  async function handleSendChat(promptText?: string) {
    const text = (promptText ?? chatInput).trim();
    if (!text || chatBusy) return;
    if (creditsLeft < costChat) {
      onNotify(exhaustedMessage, 'error');
      return;
    }

    const userMsg: ChatMsg = { id: generateIdempotencyKey('u'), role: 'user', text };
    setMessages((prev) => [...prev, userMsg]);
    if (!promptText) setChatInput('');
    setChatBusy(true);

    try {
      const res = await sendAiChat(text, generateIdempotencyKey('aichat'));
      setStatus((prev) => (prev ? { ...prev, creditsRemaining: res.creditsRemaining } : prev));
      setMessages((prev) => [
        ...prev,
        {
          id: res.idempotencyKey,
          role: 'assistant',
          text: res.reply,
          proposedAction: res.proposedAction,
          creditsCharged: res.creditsCharged,
        },
      ]);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Grafino 2.0 request failed.';
      setMessages((prev) => [
        ...prev,
        {
          id: generateIdempotencyKey('err'),
          role: 'assistant',
          text: msg,
        },
      ]);
      loadStatus();
    } finally {
      setChatBusy(false);
    }
  }

  async function handleApplyAction(msg: ChatMsg) {
    if (!msg.proposedAction || msg.proposedAction.kind !== 'CREATE_EXPENSE' || !msg.proposedAction.expense) return;
    setApplyBusyId(msg.id);
    try {
      const res = await applyAiAction({
        kind: 'CREATE_EXPENSE',
        expense: msg.proposedAction.expense,
        idempotencyKey: `aiexp_${msg.id}`,
      });
      setMessages((prev) => prev.map((m) => (m.id === msg.id ? { ...m, applied: true } : m)));
      onNotify(`Applied AI action: ${res.expense.voucherNo} (${res.expense.category} Rs. ${fmt(res.expense.amount)}).`);
      await onRefresh();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Could not apply action.', 'error');
    } finally {
      setApplyBusyId(null);
    }
  }

  function handleAttachmentPick(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.currentTarget.value = '';
    if (!file) return;
    const allowed = ['image/png', 'image/jpeg', 'image/webp', 'application/pdf'];
    if (!allowed.includes(file.type)) {
      onNotify('Upload a PNG, JPEG, WebP image, or PDF invoice.', 'warning');
      return;
    }
    if (file.size > 6 * 1024 * 1024) {
      onNotify('File must be under 6 MB.', 'warning');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        setAttachmentDataUrl(reader.result);
        setAttachmentMime(file.type);
        setAttachmentName(file.name);
      }
    };
    reader.readAsDataURL(file);
  }

  async function handleExtractImport() {
    if (!importText.trim() && !attachmentDataUrl) {
      onNotify('Paste invoice/WhatsApp text or upload an image/PDF first.', 'warning');
      return;
    }
    if (creditsLeft < costImport) {
      onNotify(exhaustedMessage, 'error');
      return;
    }
    setExtractBusy(true);
    setImportSummary('');
    try {
      const res = await importProductsWithAi(
        {
          text: importText.trim() || undefined,
          attachmentDataUrl: attachmentDataUrl || undefined,
          attachmentMimeType: attachmentMime || undefined,
        },
        generateIdempotencyKey('aiimp')
      );
      setStatus((prev) => (prev ? { ...prev, creditsRemaining: res.creditsRemaining } : prev));
      setImportRows(res.items || []);
      setImportSummary(res.summary || `Extracted ${res.items?.length || 0} item(s). Review before saving.`);
      if (!res.items?.length) {
        onNotify('No product rows detected. Try clearer text or image.', 'warning');
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'AI extraction failed.', 'error');
      loadStatus();
    } finally {
      setExtractBusy(false);
    }
  }

  function updateRow(idx: number, patch: Partial<AiImportItem>) {
    setImportRows((prev) => prev.map((r, i) => (i === idx ? { ...r, ...patch } : r)));
  }

  async function handleConfirmSaveImport() {
    if (!importRows.length) return;
    setSaveBusy(true);
    try {
      const res = await confirmAiImport(
        importRows.map((r) => ({
          name: r.name.trim(),
          category: r.category.trim() || 'Herbicide',
          company: r.company?.trim() || 'Greenlet International',
          pack: r.pack?.trim() || 'Unit',
          unitsPerCarton: Math.max(1, Number(r.unitsPerCarton || 1)),
          batchNo: r.batchNo.trim() || `IMP-${new Date().toISOString().slice(2, 10).replace(/-/g, '')}`,
          expiry: /^\d{4}-\d{2}-\d{2}$/.test(r.expiry) ? r.expiry : '2028-06-30',
          purchasePrice: Math.max(0, Number(r.purchasePrice || 0)),
          salePrice: Math.max(0, Number(r.salePrice || 0)),
          shopQty: Math.max(0, Number(r.shopQty || 0)),
          godownQty: Math.max(0, Number(r.godownQty || 0)),
        }))
      );
      onNotify(
        `Saved ${res.productsCreated} new / ${res.productsMatched} matched product(s) · ${res.totalUnits} units added.`
      );
      setImportRows([]);
      setImportText('');
      setAttachmentName('');
      setAttachmentDataUrl('');
      setAttachmentMime('');
      setImportSummary('');
      await onRefresh();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to save imported stock.', 'error');
    } finally {
      setSaveBusy(false);
    }
  }

  const canApplyExpense = user.role === 'Owner' || Boolean(user.perms.expenses);
  const canSaveInventory = user.role === 'Owner' || Boolean(user.perms.inventory);

  return (
    <>
      <div className="no-print fixed inset-0 z-50 bg-slate-900/45" onClick={onClose} aria-hidden="true" />
      <aside className="no-print fixed top-0 right-0 z-50 h-screen w-full max-w-xl bg-white shadow-2xl border-l border-slate-200 flex flex-col">
        {/* Header */}
        <header className="px-4 py-3 bg-slate-900 text-white flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <MessageSquare className="w-4 h-4 text-emerald-400 shrink-0" />
            <div className="min-w-0">
              <div className="text-sm font-bold truncate">Grafino 2.0: Advisor &amp; Action</div>
              <div className="text-[10px] text-slate-400 truncate">
                {loadingStatus
                  ? 'Checking credits...'
                  : `${creditsLeft} / ${status?.monthlyAllowance ?? 100} credits remaining`}
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close Grafino 2.0"
            className="p-1.5 rounded-lg text-slate-400 hover:bg-slate-800 hover:text-white"
          >
            <X className="w-4 h-4" />
          </button>
        </header>

        {/* Tabs */}
        <div className="px-4 pt-2.5 bg-slate-50 border-b border-slate-200 flex gap-2 shrink-0">
          <button
            type="button"
            onClick={() => setTab('chat')}
            className={`px-3 py-2 text-xs font-semibold border-b-2 transition-colors whitespace-nowrap ${
              tab === 'chat'
                ? 'border-emerald-700 text-emerald-800'
                : 'border-transparent text-slate-600 hover:text-slate-900'
            }`}
          >
            Advisor Chat ({costChat} cr)
          </button>
          <button
            type="button"
            onClick={() => setTab('import')}
            className={`px-3 py-2 text-xs font-semibold border-b-2 transition-colors whitespace-nowrap ${
              tab === 'import'
                ? 'border-emerald-700 text-emerald-800'
                : 'border-transparent text-slate-600 hover:text-slate-900'
            }`}
          >
            Smart Stock Import ({costImport} cr)
          </button>
        </div>

        {/* Missing API Key / Offline Notice (non-blocking) */}
        {aiNotConfigured && (
          <div className="mx-4 mt-3 px-3 py-2.5 rounded-lg bg-amber-50 border border-amber-200 text-amber-900 text-xs flex items-start gap-2 shrink-0">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
            <span>{notConfiguredMessage}</span>
          </div>
        )}

        {/* Exhaustion Warning */}
        {status && status.configured && creditsLeft === 0 && (
          <div className="mx-4 mt-3 px-3 py-2.5 rounded-lg bg-rose-50 border border-rose-200 text-rose-800 text-xs flex items-start gap-2 shrink-0">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
            <span>{exhaustedMessage}</span>
          </div>
        )}

        {/* Chat Tab */}
        {tab === 'chat' && (
          <div className="flex-1 flex flex-col min-h-0">
            <div className="flex-1 overflow-y-auto p-4 space-y-3">
              {!messages.length && (
                <div className="space-y-3">
                  <div className="text-xs text-slate-600 leading-relaxed">
                    Ask in English, Roman Urdu, or Urdu about stock alerts, customer Udhar, daily cash, or draft quick shop expenses for review before posting.
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {QUICK_PROMPTS.map((qp) => (
                      <button
                        key={qp}
                        type="button"
                        disabled={chatBusy || chatBlocked}
                        onClick={() => handleSendChat(qp)}
                        className="px-2.5 py-1.5 rounded-lg border border-slate-200 bg-slate-50 hover:bg-emerald-50 hover:border-emerald-300 text-[11px] text-slate-700 text-left disabled:opacity-50"
                      >
                        {qp}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {messages.map((m) => (
                <div
                  key={m.id}
                  className={`flex flex-col ${m.role === 'user' ? 'items-end' : 'items-start'}`}
                >
                  <div
                    className={`max-w-[88%] rounded-xl px-3.5 py-2.5 text-xs whitespace-pre-wrap leading-relaxed ${
                      m.role === 'user'
                        ? 'bg-slate-900 text-white'
                        : 'bg-slate-100 text-slate-900 border border-slate-200'
                    }`}
                  >
                    {m.text}
                  </div>
                  {m.creditsCharged ? (
                    <span className="text-[10px] text-slate-400 mt-0.5">{m.creditsCharged} credit used</span>
                  ) : null}

                  {/* Proposed Draft Action Card */}
                  {m.proposedAction && m.proposedAction.kind === 'CREATE_EXPENSE' && m.proposedAction.expense && (
                    <div className="mt-2 w-[90%] rounded-xl border border-emerald-300 bg-emerald-50 p-3 space-y-2 text-xs">
                      <div className="font-bold text-emerald-900">{m.proposedAction.title}</div>
                      <div className="text-emerald-800">{m.proposedAction.summary}</div>
                      <div className="grid grid-cols-2 gap-1 text-[11px] text-slate-700 bg-white/80 rounded-lg p-2 border border-emerald-200">
                        <div>Category: <strong>{m.proposedAction.expense.category}</strong></div>
                        <div>Amount: <strong>Rs. {fmt(m.proposedAction.expense.amount)}</strong></div>
                        <div>Mode: <strong>{m.proposedAction.expense.paymentMode}</strong></div>
                        <div>Date: <strong>{m.proposedAction.expense.date || 'Today'}</strong></div>
                      </div>
                      {m.applied ? (
                        <div className="inline-flex items-center gap-1.5 text-emerald-800 font-semibold">
                          <CheckCircle2 className="w-3.5 h-3.5" />
                          <span>Posted to Expense Ledger</span>
                        </div>
                      ) : canApplyExpense ? (
                        <button
                          type="button"
                          disabled={applyBusyId === m.id}
                          onClick={() => handleApplyAction(m)}
                          className="px-3 py-1.5 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-[11px] font-semibold disabled:opacity-60"
                        >
                          {applyBusyId === m.id ? 'Posting...' : 'Confirm & Apply Expense'}
                        </button>
                      ) : (
                        <div className="text-[11px] text-amber-800">Expense permission required to post.</div>
                      )}
                    </div>
                  )}

                  {m.proposedAction && m.proposedAction.kind === 'NAVIGATE_HINT' && m.proposedAction.targetView && (
                    <button
                      type="button"
                      onClick={() => {
                        const allowed: ViewId[] = ['pos', 'dashboard', 'khata', 'inventory', 'ledger', 'expense', 'accounts', 'users', 'audit', 'settings'];
                        const target = m.proposedAction!.targetView as ViewId;
                        if (allowed.includes(target)) {
                          onNavigate(target);
                          onClose();
                        }
                      }}
                      className="mt-1.5 px-3 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-[11px] font-semibold text-slate-800 inline-flex items-center gap-1"
                    >
                      <span>{m.proposedAction.title}</span>
                      <ArrowRight className="w-3 h-3" />
                    </button>
                  )}
                </div>
              ))}
              {chatBusy && (
                <div className="text-xs text-slate-500 italic">Grafino 2.0 is thinking...</div>
              )}
            </div>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                handleSendChat();
              }}
              className="p-3 border-t border-slate-200 bg-white flex gap-2 shrink-0"
            >
              <input
                type="text"
                value={chatInput}
                onChange={(e) => setChatInput(e.target.value)}
                disabled={chatBusy || chatBlocked}
                placeholder={
                  aiNotConfigured
                    ? 'AI API key not set (local mode active)'
                    : chatBlocked
                      ? 'Credits exhausted: contact 03336305066'
                      : 'Ask in English, Roman Urdu, or Urdu...'
                }
                className="flex-1 px-3 py-2 border border-slate-300 rounded-lg text-xs focus:outline-none focus:border-emerald-600 disabled:bg-slate-100"
              />
              <button
                type="submit"
                disabled={chatBusy || chatBlocked || !chatInput.trim()}
                className="px-3.5 py-2 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold inline-flex items-center gap-1 disabled:opacity-50"
              >
                <Send className="w-3.5 h-3.5" />
                <span>Send</span>
              </button>
            </form>
          </div>
        )}

        {/* Smart Product / Stock Import Tab */}
        {tab === 'import' && (
          <div className="flex-1 overflow-y-auto p-4 space-y-4">
            <div className="text-xs text-slate-600 leading-relaxed">
              Paste any product list (English, Urdu, Roman Urdu, WhatsApp forward, CSV/table) or upload an invoice image/PDF. Review and edit the extracted rows before saving to stock.
            </div>

            <textarea
              rows={5}
              value={importText}
              onChange={(e) => setImportText(e.target.value)}
              placeholder="Example: Syngenta Topik 250ml batch TPK-2027 exp 2027-11-30 purchase 950 sale 1250 12 shop 24 godown"
              className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs focus:outline-none focus:border-emerald-600"
            />

            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="px-3 py-2 rounded-lg border border-slate-300 bg-slate-50 hover:bg-slate-100 text-xs font-semibold text-slate-800 inline-flex items-center gap-1.5 cursor-pointer">
                <FileUp className="w-3.5 h-3.5" />
                <span>{attachmentName || 'Attach Invoice Photo / PDF'}</span>
                <input
                  type="file"
                  accept="image/png,image/jpeg,image/webp,application/pdf"
                  onChange={handleAttachmentPick}
                  className="hidden"
                />
              </label>

              {attachmentName && (
                <button
                  type="button"
                  onClick={() => {
                    setAttachmentName('');
                    setAttachmentDataUrl('');
                    setAttachmentMime('');
                  }}
                  className="text-[11px] text-rose-700 hover:underline"
                >
                  Clear file
                </button>
              )}

              <button
                type="button"
                disabled={extractBusy || importBlocked || (!importText.trim() && !attachmentDataUrl)}
                onClick={handleExtractImport}
                className="px-4 py-2 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-50"
              >
                <MessageSquare className="w-3.5 h-3.5 text-emerald-400" />
                <span>{extractBusy ? 'Extracting...' : `Extract with AI (${costImport} cr)`}</span>
              </button>
            </div>

            {importSummary && (
              <div className="px-3 py-2 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-900 text-xs">
                {importSummary}
              </div>
            )}

            {/* Editable Preview Rows */}
            {importRows.length > 0 && (
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-slate-900">
                    Review Extracted Items ({importRows.length})
                  </span>
                  <button
                    type="button"
                    onClick={() => setImportRows([])}
                    className="text-[11px] text-slate-500 hover:text-rose-700"
                  >
                    Clear All
                  </button>
                </div>

                <div className="space-y-2.5">
                  {importRows.map((row, idx) => (
                    <div key={idx} className="rounded-xl border border-slate-200 bg-slate-50 p-3 space-y-2 text-[11px]">
                      <div className="flex items-center justify-between gap-2">
                        <input
                          value={row.name}
                          onChange={(e) => updateRow(idx, { name: e.target.value })}
                          placeholder="Product name"
                          className="flex-1 px-2 py-1 border border-slate-300 rounded bg-white font-semibold"
                        />
                        <button
                          type="button"
                          onClick={() => setImportRows((prev) => prev.filter((_, i) => i !== idx))}
                          className="p-1 text-rose-600 hover:bg-rose-50 rounded"
                          aria-label="Remove row"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                      <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                        <label className="block">
                          <span className="text-slate-500">Category</span>
                          <input
                            value={row.category}
                            onChange={(e) => updateRow(idx, { category: e.target.value })}
                            className="w-full mt-0.5 px-2 py-1 border border-slate-300 rounded bg-white"
                          />
                        </label>
                        <label className="block">
                          <span className="text-slate-500">Company</span>
                          <input
                            value={row.company}
                            onChange={(e) => updateRow(idx, { company: e.target.value })}
                            className="w-full mt-0.5 px-2 py-1 border border-slate-300 rounded bg-white"
                          />
                        </label>
                        <label className="block">
                          <span className="text-slate-500">Pack</span>
                          <input
                            value={row.pack}
                            onChange={(e) => updateRow(idx, { pack: e.target.value })}
                            className="w-full mt-0.5 px-2 py-1 border border-slate-300 rounded bg-white"
                          />
                        </label>
                        <label className="block">
                          <span className="text-slate-500">Batch #</span>
                          <input
                            value={row.batchNo}
                            onChange={(e) => updateRow(idx, { batchNo: e.target.value })}
                            className="w-full mt-0.5 px-2 py-1 border border-slate-300 rounded bg-white font-mono"
                          />
                        </label>
                        <label className="block">
                          <span className="text-slate-500">Expiry</span>
                          <input
                            type="date"
                            value={row.expiry}
                            onChange={(e) => updateRow(idx, { expiry: e.target.value })}
                            className="w-full mt-0.5 px-2 py-1 border border-slate-300 rounded bg-white"
                          />
                        </label>
                        <label className="block">
                          <span className="text-slate-500">Pcs / Ctn</span>
                          <input
                            type="number"
                            min={1}
                            value={row.unitsPerCarton}
                            onChange={(e) => updateRow(idx, { unitsPerCarton: Number(e.target.value || 1) })}
                            className="w-full mt-0.5 px-2 py-1 border border-slate-300 rounded bg-white tabular-nums"
                          />
                        </label>
                        {canSeePurchaseRates && (
                          <label className="block">
                            <span className="text-slate-500">Purchase Rs.</span>
                            <input
                              type="number"
                              min={0}
                              value={row.purchasePrice}
                              onChange={(e) => updateRow(idx, { purchasePrice: Number(e.target.value || 0) })}
                              className="w-full mt-0.5 px-2 py-1 border border-slate-300 rounded bg-white tabular-nums"
                            />
                          </label>
                        )}
                        <label className="block">
                          <span className="text-slate-500">Sale Rs.</span>
                          <input
                            type="number"
                            min={0}
                            value={row.salePrice}
                            onChange={(e) => updateRow(idx, { salePrice: Number(e.target.value || 0) })}
                            className="w-full mt-0.5 px-2 py-1 border border-slate-300 rounded bg-white tabular-nums"
                          />
                        </label>
                        <label className="block">
                          <span className="text-slate-500">Shop Qty (pcs)</span>
                          <input
                            type="number"
                            min={0}
                            value={row.shopQty}
                            onChange={(e) => updateRow(idx, { shopQty: Number(e.target.value || 0) })}
                            className="w-full mt-0.5 px-2 py-1 border border-slate-300 rounded bg-white tabular-nums"
                          />
                        </label>
                        <label className="block">
                          <span className="text-slate-500">Godown Qty (pcs)</span>
                          <input
                            type="number"
                            min={0}
                            value={row.godownQty}
                            onChange={(e) => updateRow(idx, { godownQty: Number(e.target.value || 0) })}
                            className="w-full mt-0.5 px-2 py-1 border border-slate-300 rounded bg-white tabular-nums"
                          />
                        </label>
                      </div>
                    </div>
                  ))}
                </div>

                {canSaveInventory ? (
                  <button
                    type="button"
                    disabled={saveBusy}
                    onClick={handleConfirmSaveImport}
                    className="w-full py-2.5 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-bold disabled:opacity-60"
                  >
                    {saveBusy ? 'Saving to Stock...' : `Confirm & Save ${importRows.length} Item(s) to Stock`}
                  </button>
                ) : (
                  <div className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
                    Inventory permission required to save imported products.
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </aside>
    </>
  );
}
