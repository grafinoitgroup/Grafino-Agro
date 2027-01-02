import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  Eye,
  EyeOff,
  FolderOpen,
  HardDrive,
  Info,
  KeyRound,
  Lock,
  RefreshCw,
  RotateCcw,
  Shield,
  SlidersHorizontal,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import {
  downloadSupportBackup,
  fetchSupportAiConfig,
  fetchSupportAiQuota,
  fetchSupportAuditLogs,
  fetchSupportLicense,
  fetchSupportStorage,
  fetchSupportSystemInfo,
  logoutSupportAccess,
  resetDemoViaSupport,
  restoreSupportBackupJson,
  saveSupportAiConfig,
  testSupportAiConfig,
  updateSupportAiQuota,
  updateSupportAppStatus,
  updateSupportLicense,
  updateSupportQuota,
  verifySupportAccess,
} from '../lib/api.ts';
import { LICENSE_CONTACT_PHONE, MAINTENANCE_LOCK_MESSAGE, saveLocalLicense } from '../lib/license.ts';
import { clearOfflineDb, clearSyncQueue, listSyncQueue } from '../lib/offlineDb.ts';
import type {
  AiDevReport,
  AppStatus,
  AuditLog,
  DevStorageReport,
  DevSystemInfo,
  LicenseMode,
  LicenseState,
} from '../types/domain.ts';

interface SupportAccessGateProps {
  open: boolean;
  onClose: () => void;
  onStatusChanged?: () => Promise<void>;
  onOpenSuperAdmin?: () => void;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function SupportAccessGate({ open, onClose, onStatusChanged, onOpenSuperAdmin }: SupportAccessGateProps) {
  const [verified, setVerified] = useState(false);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [authError, setAuthError] = useState('');
  const [authBusy, setAuthBusy] = useState(false);

  const [report, setReport] = useState<DevStorageReport | null>(null);
  const [aiReport, setAiReport] = useState<AiDevReport | null>(null);
  const [aiBalance, setAiBalance] = useState('100');
  const [aiAllowance, setAiAllowance] = useState('100');
  const [aiCostChat, setAiCostChat] = useState('1');
  const [aiCostImport, setAiCostImport] = useState('5');
  const [aiResetDate, setAiResetDate] = useState('');
  const [aiAutoReset, setAiAutoReset] = useState(true);

  const [geminiKeyInput, setGeminiKeyInput] = useState('');
  const [showGeminiKey, setShowGeminiKey] = useState(false);
  const [geminiTestResult, setGeminiTestResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [geminiTesting, setGeminiTesting] = useState(false);
  const [geminiStatus, setGeminiStatus] = useState<{
    configured: boolean;
    source: 'database' | 'env' | 'none';
    maskedLast4: string | null;
  }>({ configured: false, source: 'none', maskedLast4: null });

  const [licenseState, setLicenseState] = useState<LicenseState | null>(null);
  const [licenseModeInput, setLicenseModeInput] = useState<LicenseMode>('trial_7d');
  const [licenseExpiryInput, setLicenseExpiryInput] = useState('');
  const [sysInfo, setSysInfo] = useState<DevSystemInfo | null>(null);
  const [backupDiag, setBackupDiag] = useState<{
    isDesktop: boolean;
    oneDriveBackupDir: string;
    lastBackupAt: string;
    lastBackupFile: string;
    clientQueueCount: number;
  }>({
    isDesktop: false,
    oneDriveBackupDir: '',
    lastBackupAt: '',
    lastBackupFile: '',
    clientQueueCount: 0,
  });
  const restoreFileInputRef = useRef<HTMLInputElement | null>(null);

  const [confirmWipeOpen, setConfirmWipeOpen] = useState(false);

  const [quotaInput, setQuotaInput] = useState('500');
  const [enforceHardLimit, setEnforceHardLimit] = useState(true);
  const [appStatus, setAppStatus] = useState<AppStatus>('Active');
  const [auditLogs, setAuditLogs] = useState<AuditLog[]>([]);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');

  const loadConsoleData = useCallback(async () => {
    try {
      const [storageRes, auditRes, aiRes, aiConfigRes, licenseRes, sysRes, clientQueue] = await Promise.all([
        fetchSupportStorage(),
        fetchSupportAuditLogs(),
        fetchSupportAiQuota(),
        fetchSupportAiConfig(),
        fetchSupportLicense(),
        fetchSupportSystemInfo(),
        listSyncQueue(),
      ]);
      setReport(storageRes);
      setQuotaInput(String(storageRes.quotaMb));
      setEnforceHardLimit(storageRes.enforceHardLimit);
      setAppStatus(storageRes.appStatus);
      setAuditLogs(auditRes.logs || []);
      setAiReport(aiRes);
      setAiBalance(String(aiRes.creditsRemaining));
      setAiAllowance(String(aiRes.monthlyAllowance));
      setAiCostChat(String(aiRes.costChat));
      setAiCostImport(String(aiRes.costImport));
      setAiResetDate(aiRes.resetDate || '');
      setAiAutoReset(Boolean(aiRes.autoReset));
      setGeminiStatus(aiConfigRes);
      setLicenseState(licenseRes.license);
      setLicenseModeInput(licenseRes.license.mode);
      setLicenseExpiryInput((licenseRes.license.expiresAt || '').slice(0, 10));
      setSysInfo(sysRes);

      const isDesktop = Boolean(typeof window !== 'undefined' && window.grafinoDesktop?.isDesktop);
      let desktopCfg: {
        oneDriveBackupDir?: string;
        lastBackupAt?: string;
        lastBackupFile?: string;
      } | null = null;
      if (isDesktop && window.grafinoDesktop?.getBackupConfig) {
        try {
          desktopCfg = await window.grafinoDesktop.getBackupConfig();
        } catch {
          desktopCfg = null;
        }
      }
      setBackupDiag({
        isDesktop,
        oneDriveBackupDir: desktopCfg?.oneDriveBackupDir || sysRes.oneDriveConfiguredDir || '',
        lastBackupAt: desktopCfg?.lastBackupAt || '',
        lastBackupFile: desktopCfg?.lastBackupFile || '',
        clientQueueCount: clientQueue.length,
      });
    } catch {
      setVerified(false);
    }
  }, []);

  useEffect(() => {
    if (!open) {
      setEmail('');
      setPassword('');
      setAuthError('');
      setMsg('');
    }
  }, [open]);

  useEffect(() => {
    if (open && verified) {
      loadConsoleData();
    }
  }, [open, verified, loadConsoleData]);

  async function handleVerify(e: React.FormEvent) {
    e.preventDefault();
    setAuthError('');
    setAuthBusy(true);
    try {
      await verifySupportAccess(email, password);
      setEmail('');
      setPassword('');
      setVerified(true);
    } catch {
      setAuthError('Verification failed.');
    } finally {
      setAuthBusy(false);
    }
  }

  async function handleLockAndClose() {
    try {
      await logoutSupportAccess();
    } catch {
      // ignore network error on lock
    }
    setVerified(false);
    setReport(null);
    setAuditLogs([]);
    setEmail('');
    setPassword('');
    setAuthError('');
    setMsg('');
    onClose();
  }

  async function handleSaveQuota(e: React.FormEvent) {
    e.preventDefault();
    const num = Number(quotaInput);
    if (!Number.isFinite(num) || num < 1) {
      setMsg('Enter a valid storage limit (at least 1 MB).');
      return;
    }
    setBusy(true);
    setMsg('');
    try {
      const updated = await updateSupportQuota({
        quotaMb: num,
        enforceHardLimit,
      });
      setReport(updated);
      setMsg('Storage quota saved.');
      if (onStatusChanged) await onStatusChanged();
    } catch (err) {
      setMsg(err instanceof Error ? err.message : 'Failed to save quota.');
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveStatus(next: AppStatus) {
    setBusy(true);
    setMsg('');
    try {
      const updated = await updateSupportAppStatus(next);
      setReport(updated);
      setAppStatus(updated.appStatus);
      setMsg(`Application mode set to ${updated.appStatus}.`);
      if (onStatusChanged) await onStatusChanged();
    } catch (err) {
      setMsg(err instanceof Error ? err.message : 'Failed to update status.');
    } finally {
      setBusy(false);
    }
  }

  async function handleBackupDownload() {
    setBusy(true);
    try {
      const blob = await downloadSupportBackup();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `agriledger-snapshot-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
      setMsg('Backup exported.');
    } catch (err) {
      setMsg(err instanceof Error ? err.message : 'Backup failed.');
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveAiQuota(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setMsg('');
    try {
      const updated = await updateSupportAiQuota({
        creditsRemaining: Math.max(0, Math.floor(Number(aiBalance || 0))),
        monthlyAllowance: Math.max(0, Math.floor(Number(aiAllowance || 0))),
        costChat: Math.max(0, Math.floor(Number(aiCostChat || 0))),
        costImport: Math.max(0, Math.floor(Number(aiCostImport || 0))),
        resetDate: aiResetDate || undefined,
        autoReset: aiAutoReset,
      });
      setAiReport(updated);
      setAiBalance(String(updated.creditsRemaining));
      setAiAllowance(String(updated.monthlyAllowance));
      setAiCostChat(String(updated.costChat));
      setAiCostImport(String(updated.costImport));
      setAiResetDate(updated.resetDate);
      setAiAutoReset(updated.autoReset);
      setMsg('AI credits configuration saved.');
      if (onStatusChanged) await onStatusChanged();
    } catch (err) {
      setMsg(err instanceof Error ? err.message : 'Failed to save AI credits configuration.');
    } finally {
      setBusy(false);
    }
  }

  async function handleRefillAllowance() {
    setBusy(true);
    setMsg('');
    try {
      const allow = Math.max(0, Math.floor(Number(aiAllowance || 0)));
      const updated = await updateSupportAiQuota({ creditsRemaining: allow, monthlyAllowance: allow });
      setAiReport(updated);
      setAiBalance(String(updated.creditsRemaining));
      setMsg(`AI balance reset to ${updated.creditsRemaining} credits.`);
    } catch (err) {
      setMsg(err instanceof Error ? err.message : 'Could not refill AI balance.');
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveGeminiKey(e: React.FormEvent) {
    e.preventDefault();
    if (!geminiKeyInput.trim()) {
      setMsg('Enter a Gemini API key before saving.');
      return;
    }
    setBusy(true);
    setMsg('');
    try {
      const status = await saveSupportAiConfig(geminiKeyInput.trim());
      setGeminiStatus(status);
      setGeminiKeyInput('');
      setShowGeminiKey(false);
      setMsg(status.configured ? `Gemini API key saved (****${status.maskedLast4}).` : 'Key updated.');
    } catch (err) {
      setMsg(err instanceof Error ? err.message : 'Failed to save Gemini API key.');
    } finally {
      setBusy(false);
    }
  }

  async function handleClearGeminiKey() {
    setBusy(true);
    setMsg('');
    setGeminiTestResult(null);
    try {
      const status = await saveSupportAiConfig('');
      setGeminiStatus(status);
      setGeminiKeyInput('');
      setShowGeminiKey(false);
      setMsg('Stored Gemini API key cleared.');
    } catch (err) {
      setMsg(err instanceof Error ? err.message : 'Failed to clear Gemini API key.');
    } finally {
      setBusy(false);
    }
  }

  async function handleTestGeminiKey() {
    setGeminiTesting(true);
    setGeminiTestResult(null);
    try {
      const res = await testSupportAiConfig(geminiKeyInput.trim() || undefined);
      setGeminiTestResult({ ok: res.ok, message: res.message });
    } catch (err) {
      setGeminiTestResult({
        ok: false,
        message: err instanceof Error ? err.message : 'API key test failed.',
      });
    } finally {
      setGeminiTesting(false);
    }
  }

  async function handleSaveLicense(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setMsg('');
    try {
      const res = await updateSupportLicense({
        mode: licenseModeInput,
        expiresAt: licenseExpiryInput || undefined,
        clearMaintenance: licenseModeInput !== 'expired',
      });
      const synced = saveLocalLicense(res.license);
      setLicenseState(synced);
      setLicenseExpiryInput((synced.expiresAt || '').slice(0, 10));
      setAppStatus(synced.maintenanceLocked ? 'Maintenance' : 'Active');
      setMsg(`License updated: ${synced.mode} (expires ${synced.expiresAt.slice(0, 10)}).`);
      if (onStatusChanged) await onStatusChanged();
    } catch (err) {
      setMsg(err instanceof Error ? err.message : 'Failed to update license.');
    } finally {
      setBusy(false);
    }
  }

  async function handleTriggerMaintenanceLock() {
    setBusy(true);
    setMsg('');
    try {
      const res = await updateSupportLicense({ triggerMaintenanceLock: true });
      const synced = saveLocalLicense(res.license);
      setLicenseState(synced);
      setAppStatus('Maintenance');
      setMsg(`Maintenance lock enabled: "${MAINTENANCE_LOCK_MESSAGE}"`);
      if (onStatusChanged) await onStatusChanged();
    } catch (err) {
      setMsg(err instanceof Error ? err.message : 'Failed to trigger maintenance lock.');
    } finally {
      setBusy(false);
    }
  }

  async function handleClearMaintenanceLock() {
    setBusy(true);
    setMsg('');
    try {
      const res = await updateSupportLicense({ clearMaintenance: true });
      const synced = saveLocalLicense(res.license);
      setLicenseState(synced);
      setAppStatus('Active');
      setMsg('Maintenance lock cleared. Application mode set to Active.');
      if (onStatusChanged) await onStatusChanged();
    } catch (err) {
      setMsg(err instanceof Error ? err.message : 'Failed to clear maintenance lock.');
    } finally {
      setBusy(false);
    }
  }

  async function handleResetClockTamper() {
    setBusy(true);
    setMsg('');
    try {
      const res = await updateSupportLicense({ resetClockTamper: true });
      const synced = saveLocalLicense(res.license);
      setLicenseState(synced);
      setMsg('Clock-tamper flag reset and lastSeenAt refreshed.');
      if (onStatusChanged) await onStatusChanged();
    } catch (err) {
      setMsg(err instanceof Error ? err.message : 'Failed to reset clock-tamper flag.');
    } finally {
      setBusy(false);
    }
  }

  async function handleClearClientSyncQueue() {
    await clearSyncQueue();
    setBackupDiag((prev) => ({ ...prev, clientQueueCount: 0 }));
    setMsg('Local offline sync queue cleared (0 pending jobs).');
  }

  async function handleRestoreBackupFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setBusy(true);
    setMsg('');
    try {
      const text = await file.text();
      const json = JSON.parse(text);
      const res = await restoreSupportBackupJson(json);
      setMsg(
        `Backup restored (${res.preview.counts.accounts} accounts, ${res.preview.counts.products} products, ${res.preview.counts.transactions} transactions).`
      );
      await loadConsoleData();
      if (onStatusChanged) await onStatusChanged();
    } catch (err) {
      setMsg(err instanceof Error ? err.message : 'Failed to restore JSON backup.');
    } finally {
      setBusy(false);
    }
  }

  async function handleConfirmRemoveAllData() {
    setBusy(true);
    setMsg('');
    try {
      const res = await resetDemoViaSupport('RESET DEMO');
      setConfirmWipeOpen(false);

      // Clear all browser-side caches & offline sync queue
      try {
        localStorage.clear();
      } catch {
        // ignore storage restrictions
      }
      await clearOfflineDb();

      const totalRemoved = Object.values(res.deletedCounts || {}).reduce((s, n) => s + Number(n || 0), 0);
      setMsg(`All data removed (${totalRemoved} records cleared). Reloading clean workspace...`);
      setReport(res.storage);
      setAuditLogs([]);
      setTimeout(() => {
        window.location.reload();
      }, 900);
    } catch (err) {
      setMsg(err instanceof Error ? err.message : 'Failed to remove data.');
      setBusy(false);
    }
  }

  if (!open) return null;

  // Unlabeled neutral verification modal
  if (!verified) {
    return (
      <div className="no-print fixed inset-0 z-[120] bg-slate-900/60 flex items-center justify-center p-4">
        <div className="w-full max-w-sm rounded-xl bg-white border border-slate-200 shadow-2xl overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between">
            <span className="text-sm font-semibold text-slate-900">Verification</span>
            <button
              type="button"
              onClick={handleLockAndClose}
              aria-label="Close"
              className="p-1 rounded-lg text-slate-400 hover:bg-slate-100 hover:text-slate-700"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
          <form onSubmit={handleVerify} className="p-5 space-y-3.5" autoComplete="off">
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Email</label>
              <input
                type="email"
                required
                autoFocus
                autoComplete="off"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:border-slate-700"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Password</label>
              <input
                type="password"
                required
                autoComplete="new-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:border-slate-700"
              />
            </div>
            {authError && (
              <div className="text-xs font-medium text-rose-700 bg-rose-50 border border-rose-200 rounded-lg px-3 py-2">
                {authError}
              </div>
            )}
            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={handleLockAndClose}
                className="px-3.5 py-2 rounded-lg border border-slate-200 bg-white text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={authBusy}
                className="px-4 py-2 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold disabled:opacity-60"
              >
                {authBusy ? 'Checking...' : 'Continue'}
              </button>
            </div>
          </form>
        </div>
      </div>
    );
  }

  // Verified Console (only mounted after server-side cookie verification)
  const pct = report?.percentUsed ?? 0;
  const barColor = pct >= 90 ? 'bg-rose-600' : pct >= 75 ? 'bg-amber-500' : 'bg-emerald-600';

  return (
    <div className="no-print fixed inset-0 z-[120] w-screen h-screen bg-slate-100 flex flex-col overflow-hidden">
      <header className="bg-slate-900 text-white px-6 py-3.5 flex items-center justify-between gap-3 shrink-0 border-b border-slate-800">
        <div className="flex items-center gap-2.5 min-w-0">
          <Shield className="w-5 h-5 text-emerald-400 shrink-0" />
          <div className="min-w-0">
            <div className="text-sm font-bold truncate">System Storage &amp; Maintenance Control</div>
            <div className="text-[11px] text-slate-400 truncate">Grafino Agro full-screen maintenance workspace</div>
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {onOpenSuperAdmin && (
            <button
              type="button"
              onClick={onOpenSuperAdmin}
              className="px-3 py-1.5 rounded-lg bg-emerald-700 hover:bg-emerald-600 text-white text-xs font-semibold inline-flex items-center gap-1.5 whitespace-nowrap"
            >
              <KeyRound className="w-3.5 h-3.5" />
              <span>License Registry</span>
            </button>
          )}
          <button
            type="button"
            onClick={loadConsoleData}
            className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs font-medium inline-flex items-center gap-1.5"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>Refresh</span>
          </button>
          <button
            type="button"
            onClick={handleLockAndClose}
            className="px-3.5 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-semibold inline-flex items-center gap-1.5"
          >
            <Lock className="w-3.5 h-3.5" />
            <span>Exit / Lock</span>
          </button>
        </div>
      </header>

      <div className="flex-1 overflow-y-auto p-6">
        <div className="max-w-6xl mx-auto space-y-5">
          {msg && (
            <div className="px-4 py-2.5 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-900 text-xs font-medium">
              {msg}
            </div>
          )}

          {/* Storage Usage Breakdown */}
          {report && (
            <section className="bg-white rounded-xl border border-slate-200 p-5 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <HardDrive className="w-4 h-4 text-slate-700" />
                  <h2 className="text-sm font-bold text-slate-900">Storage Usage Breakdown</h2>
                </div>
                <span className="text-xs font-bold tabular-nums text-slate-900">
                  {report.totalUsedMb} MB / {report.quotaMb} MB ({report.percentUsed}%)
                </span>
              </div>
              <div className="h-3 w-full rounded-full bg-slate-100 overflow-hidden">
                <div
                  className={`h-full transition-all ${barColor}`}
                  style={{ width: `${Math.min(100, Math.max(2, pct))}%` }}
                />
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
                <div className="p-3 rounded-lg bg-slate-50 border border-slate-200">
                  <div className="text-slate-500">SQLite Database</div>
                  <div className="font-bold text-slate-900 tabular-nums mt-0.5">{formatBytes(report.dbBytes)}</div>
                </div>
                <div className="p-3 rounded-lg bg-slate-50 border border-slate-200">
                  <div className="text-slate-500">WAL / Temp Files</div>
                  <div className="font-bold text-slate-900 tabular-nums mt-0.5">{formatBytes(report.walBytes)}</div>
                </div>
                <div className="p-3 rounded-lg bg-slate-50 border border-slate-200">
                  <div className="text-slate-500">Logo / Attachments</div>
                  <div className="font-bold text-slate-900 tabular-nums mt-0.5">{formatBytes(report.logoBytes)}</div>
                </div>
                <div className="p-3 rounded-lg bg-slate-50 border border-slate-200">
                  <div className="text-slate-500">Audit Logs Data</div>
                  <div className="font-bold text-slate-900 tabular-nums mt-0.5">{formatBytes(report.auditBytes)}</div>
                </div>
              </div>
            </section>
          )}

          {/* Quota & App Status Controls */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <form onSubmit={handleSaveQuota} className="bg-white rounded-xl border border-slate-200 p-5 space-y-3">
              <h3 className="text-sm font-bold text-slate-900">Storage Quota Control</h3>
              <div>
                <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                  Allocated Storage Limit (MB)
                </label>
                <input
                  type="number"
                  min={1}
                  max={102400}
                  step="1"
                  value={quotaInput}
                  onChange={(e) => setQuotaInput(e.target.value)}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm font-bold tabular-nums"
                />
              </div>
              <label className="flex items-center gap-2 text-xs text-slate-800 cursor-pointer">
                <input
                  type="checkbox"
                  checked={enforceHardLimit}
                  onChange={(e) => setEnforceHardLimit(e.target.checked)}
                  className="rounded border-slate-300 text-emerald-700"
                />
                <span>Enforce Hard Limit (block heavy uploads &amp; backups when exceeded)</span>
              </label>
              <button
                type="submit"
                disabled={busy}
                className="px-4 py-2 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold disabled:opacity-60"
              >
                {busy ? 'Saving...' : 'Save Quota Settings'}
              </button>
            </form>

            <div className="bg-white rounded-xl border border-slate-200 p-5 space-y-3">
              <h3 className="text-sm font-bold text-slate-900">Application Mode</h3>
              <div className="flex flex-wrap gap-2">
                {(['Active', 'Read-Only', 'Maintenance'] as AppStatus[]).map((st) => (
                  <button
                    key={st}
                    type="button"
                    disabled={busy}
                    onClick={() => handleSaveStatus(st)}
                    className={`px-3 py-2 rounded-lg text-xs font-semibold border transition-colors ${
                      appStatus === st
                        ? st === 'Active'
                          ? 'bg-emerald-700 border-emerald-700 text-white'
                          : st === 'Read-Only'
                          ? 'bg-amber-600 border-amber-600 text-white'
                          : 'bg-rose-700 border-rose-700 text-white'
                        : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-50'
                    }`}
                  >
                    {st}
                  </button>
                ))}
              </div>
              <div className="pt-2 border-t border-slate-100">
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleBackupDownload}
                  className="px-3.5 py-2 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold inline-flex items-center gap-1.5"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Quick Backup Export (JSON)</span>
                </button>
              </div>
            </div>
          </div>

          {/* License & Trial Control */}
          <section className="bg-white rounded-xl border border-slate-200 p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Shield className="w-4 h-4 text-emerald-700" />
                <h3 className="text-sm font-bold text-slate-900">License &amp; Trial Control</h3>
              </div>
              {licenseState && (
                <div className="flex flex-wrap items-center gap-2 text-[11px] font-bold">
                  <span
                    className={`px-2.5 py-0.5 rounded-full border ${
                      licenseState.blocked
                        ? 'bg-rose-50 border-rose-200 text-rose-800'
                        : licenseState.mode === 'licensed'
                        ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                        : 'bg-amber-50 border-amber-200 text-amber-800'
                    }`}
                  >
                    {licenseState.mode} {licenseState.blocked ? `(${licenseState.blockReason})` : `• ${licenseState.daysRemaining}d left`}
                  </span>
                  {licenseState.clockTampered && (
                    <span className="px-2.5 py-0.5 rounded-full border bg-rose-100 border-rose-300 text-rose-900">
                      Clock Tamper Detected
                    </span>
                  )}
                </div>
              )}
            </div>

            {licenseState && (
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
                <div className="p-2.5 rounded-lg bg-slate-50 border border-slate-200">
                  <div className="text-slate-500">Status</div>
                  <div className="font-bold text-slate-900 mt-0.5">
                    {licenseState.maintenanceLocked ? 'Maintenance Lock' : licenseState.mode}
                  </div>
                </div>
                <div className="p-2.5 rounded-lg bg-slate-50 border border-slate-200">
                  <div className="text-slate-500">Expiry Date</div>
                  <div className="font-bold text-slate-900 tabular-nums mt-0.5">
                    {(licenseState.expiresAt || '').slice(0, 10) || '—'}
                  </div>
                </div>
                <div className="p-2.5 rounded-lg bg-slate-50 border border-slate-200">
                  <div className="text-slate-500">Last Seen</div>
                  <div className="font-mono text-[11px] font-semibold text-slate-900 mt-0.5">
                    {(licenseState.lastSeenAt || '').slice(0, 16).replace('T', ' ') || '—'}
                  </div>
                </div>
                <div className="p-2.5 rounded-lg bg-slate-50 border border-slate-200">
                  <div className="text-slate-500">Clock Tamper Flag</div>
                  <div className={`font-bold mt-0.5 ${licenseState.clockTampered ? 'text-rose-700' : 'text-emerald-700'}`}>
                    {licenseState.clockTampered ? 'FLAGGED' : 'Clean'}
                  </div>
                </div>
              </div>
            )}

            <form onSubmit={handleSaveLicense} className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-end">
              <div>
                <label className="block text-[11px] font-semibold text-slate-700 mb-1">License Mode</label>
                <select
                  value={licenseModeInput}
                  onChange={(e) => setLicenseModeInput(e.target.value as LicenseMode)}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs font-semibold bg-white"
                >
                  <option value="trial_7d">trial_7d (7-Day Trial)</option>
                  <option value="licensed">licensed (Active)</option>
                  <option value="expired">expired (Locked)</option>
                </select>
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-slate-700 mb-1">Expiry Date</label>
                <input
                  type="date"
                  value={licenseExpiryInput}
                  onChange={(e) => setLicenseExpiryInput(e.target.value)}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs font-mono"
                />
              </div>
              <button
                type="submit"
                disabled={busy}
                className="px-4 py-2 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold disabled:opacity-60"
              >
                Save / Extend License
              </button>
            </form>

            <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-slate-100">
              <button
                type="button"
                disabled={busy}
                onClick={handleTriggerMaintenanceLock}
                className="px-3 py-1.5 rounded-lg bg-rose-700 hover:bg-rose-800 text-white text-xs font-semibold disabled:opacity-60"
              >
                Trigger Maintenance Lock ({LICENSE_CONTACT_PHONE})
              </button>
              {licenseState?.maintenanceLocked && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleClearMaintenanceLock}
                  className="px-3 py-1.5 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold disabled:opacity-60"
                >
                  Clear Maintenance Lock
                </button>
              )}
              <button
                type="button"
                disabled={busy}
                onClick={handleResetClockTamper}
                className="px-3 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 text-xs font-semibold disabled:opacity-60"
              >
                Reset Clock-Tamper Flag
              </button>
              {onOpenSuperAdmin && (
                <button
                  type="button"
                  onClick={onOpenSuperAdmin}
                  className="px-3 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold inline-flex items-center gap-1.5"
                >
                  <KeyRound className="w-3.5 h-3.5" />
                  <span>Open License Registry &amp; BYOF Console</span>
                </button>
              )}
            </div>
          </section>

          {/* Offline & OneDrive Backup Diagnostics + Quick System Info */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <section className="bg-white rounded-xl border border-slate-200 p-5 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <FolderOpen className="w-4 h-4 text-emerald-700" />
                  <h3 className="text-sm font-bold text-slate-900">Offline &amp; OneDrive Backup Diagnostics</h3>
                </div>
                <span
                  className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${
                    backupDiag.clientQueueCount === 0 && (sysInfo?.serverPendingSyncCount ?? 0) === 0
                      ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                      : 'bg-amber-50 border-amber-200 text-amber-800'
                  }`}
                >
                  Sync Queue: {backupDiag.clientQueueCount + (sysInfo?.serverPendingSyncCount ?? 0)}
                </span>
              </div>

              <div className="space-y-2 text-xs">
                <div className="p-2.5 rounded-lg bg-slate-50 border border-slate-200">
                  <div className="text-slate-500">OneDrive Backup Folder</div>
                  <div className="font-mono text-[11px] text-slate-900 break-all mt-0.5">
                    {backupDiag.oneDriveBackupDir || (backupDiag.isDesktop ? 'Not configured' : 'Web mode (use manual JSON export/restore)')}
                  </div>
                </div>
                <div className="p-2.5 rounded-lg bg-slate-50 border border-slate-200">
                  <div className="text-slate-500">Last Atomic Snapshot</div>
                  <div className="font-mono text-[11px] text-slate-900 mt-0.5">
                    {backupDiag.lastBackupAt
                      ? `${backupDiag.lastBackupAt.slice(0, 19).replace('T', ' ')}${backupDiag.lastBackupFile ? ` (${backupDiag.lastBackupFile})` : ''}`
                      : 'No desktop snapshot recorded yet'}
                  </div>
                </div>
                <div className="p-2.5 rounded-lg bg-slate-50 border border-slate-200 flex items-center justify-between gap-2">
                  <div>
                    <div className="text-slate-500">Background Sync Jobs</div>
                    <div className="font-semibold text-emerald-800 mt-0.5">
                      {backupDiag.clientQueueCount === 0 && (sysInfo?.serverPendingSyncCount ?? 0) === 0
                        ? '0 sync-queue jobs running (100% local-only)'
                        : `${backupDiag.clientQueueCount} client / ${sysInfo?.serverPendingSyncCount ?? 0} server pending`}
                    </div>
                  </div>
                  {backupDiag.clientQueueCount > 0 && (
                    <button
                      type="button"
                      onClick={handleClearClientSyncQueue}
                      className="px-2.5 py-1 rounded border border-slate-300 bg-white text-[11px] font-semibold text-slate-700 hover:bg-slate-100"
                    >
                      Clear
                    </button>
                  )}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2 pt-1">
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleBackupDownload}
                  className="px-3.5 py-2 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold inline-flex items-center gap-1.5"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Export JSON</span>
                </button>
                <input
                  ref={restoreFileInputRef}
                  type="file"
                  accept="application/json,.json"
                  onChange={handleRestoreBackupFile}
                  className="hidden"
                />
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => restoreFileInputRef.current?.click()}
                  className="px-3.5 py-2 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 text-xs font-semibold inline-flex items-center gap-1.5"
                >
                  <Upload className="w-3.5 h-3.5" />
                  <span>Restore JSON</span>
                </button>
              </div>
            </section>

            <section className="bg-white rounded-xl border border-slate-200 p-5 space-y-3">
              <div className="flex items-center gap-2">
                <Info className="w-4 h-4 text-emerald-700" />
                <h3 className="text-sm font-bold text-slate-900">Quick System Info</h3>
              </div>
              <div className="grid grid-cols-2 gap-2.5 text-xs">
                <div className="p-2.5 rounded-lg bg-slate-50 border border-slate-200">
                  <div className="text-slate-500">App Version</div>
                  <div className="font-bold font-mono text-slate-900 mt-0.5">{sysInfo?.appVersion || '0.0.0'}</div>
                </div>
                <div className="p-2.5 rounded-lg bg-slate-50 border border-slate-200">
                  <div className="text-slate-500">Working Date</div>
                  <div className="font-bold font-mono text-slate-900 mt-0.5">{sysInfo?.workingDate || '—'}</div>
                </div>
                <div className="p-2.5 rounded-lg bg-slate-50 border border-slate-200">
                  <div className="text-slate-500">Audit Log Entries</div>
                  <div className="font-bold tabular-nums text-slate-900 mt-0.5">{sysInfo?.auditLogCount ?? auditLogs.length}</div>
                </div>
                <div className="p-2.5 rounded-lg bg-slate-50 border border-slate-200">
                  <div className="text-slate-500">Error / Fail Logs</div>
                  <div className={`font-bold tabular-nums mt-0.5 ${(sysInfo?.errorLogCount ?? 0) > 0 ? 'text-rose-700' : 'text-emerald-700'}`}>
                    {sysInfo?.errorLogCount ?? 0}
                  </div>
                </div>
                <div className="col-span-2 p-2.5 rounded-lg bg-slate-50 border border-slate-200">
                  <div className="text-slate-500">SQLite / userData Path</div>
                  <div className="font-mono text-[11px] text-slate-900 break-all mt-0.5">
                    {sysInfo?.dbPath || '—'}
                  </div>
                  <div className="font-mono text-[10px] text-slate-500 break-all mt-1">
                    Data dir: {sysInfo?.dataDir || '—'} • Node {sysInfo?.nodeVersion || '—'}
                  </div>
                </div>
              </div>
            </section>
          </div>

          {/* AI Credits Control */}
          <section className="bg-white rounded-xl border border-slate-200 p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <SlidersHorizontal className="w-4 h-4 text-emerald-700" />
                <h3 className="text-sm font-bold text-slate-900">Grafino 2.0 AI Credits Control</h3>
              </div>
              {aiReport && (
                <span className="text-xs font-bold tabular-nums text-emerald-800">
                  Balance: {aiReport.creditsRemaining} / {aiReport.monthlyAllowance} credits
                </span>
              )}
            </div>

            <form onSubmit={handleSaveAiQuota} className="space-y-3">
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-5 gap-3 text-xs">
                <div>
                  <label className="block text-[11px] font-semibold text-slate-700 mb-1">Current Balance</label>
                  <input
                    type="number"
                    min={0}
                    value={aiBalance}
                    onChange={(e) => setAiBalance(e.target.value)}
                    className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg font-bold tabular-nums"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-slate-700 mb-1">Monthly Allowance</label>
                  <input
                    type="number"
                    min={0}
                    value={aiAllowance}
                    onChange={(e) => setAiAllowance(e.target.value)}
                    className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg font-bold tabular-nums"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-slate-700 mb-1">Cost: Chat / Action</label>
                  <input
                    type="number"
                    min={0}
                    value={aiCostChat}
                    onChange={(e) => setAiCostChat(e.target.value)}
                    className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg font-bold tabular-nums"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-slate-700 mb-1">Cost: Stock Import</label>
                  <input
                    type="number"
                    min={0}
                    value={aiCostImport}
                    onChange={(e) => setAiCostImport(e.target.value)}
                    className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg font-bold tabular-nums"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-slate-700 mb-1">Next Reset Date</label>
                  <input
                    type="date"
                    value={aiResetDate}
                    onChange={(e) => setAiResetDate(e.target.value)}
                    className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg"
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                <label className="flex items-center gap-2 text-xs text-slate-800 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={aiAutoReset}
                    onChange={(e) => setAiAutoReset(e.target.checked)}
                    className="rounded border-slate-300 text-emerald-700"
                  />
                  <span>Auto-reset balance to Monthly Allowance on Reset Date</span>
                </label>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={handleRefillAllowance}
                    className="px-3 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 text-xs font-semibold disabled:opacity-60"
                  >
                    Reset to Allowance
                  </button>
                  <button
                    type="submit"
                    disabled={busy}
                    className="px-4 py-1.5 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold disabled:opacity-60"
                  >
                    Save AI Controls
                  </button>
                </div>
              </div>
            </form>

            {aiReport && aiReport.recentUsage.length > 0 && (
              <div className="overflow-x-auto max-h-40 border border-slate-200 rounded-lg">
                <table className="w-full text-[11px]">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 sticky top-0">
                    <tr>
                      <th className="px-3 py-1.5 text-left font-semibold">Time</th>
                      <th className="px-3 py-1.5 text-left font-semibold">Action</th>
                      <th className="px-3 py-1.5 text-right font-semibold">Credits</th>
                      <th className="px-3 py-1.5 text-left font-semibold">User</th>
                      <th className="px-3 py-1.5 text-left font-semibold">Summary</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {aiReport.recentUsage.map((u) => (
                      <tr key={u.id}>
                        <td className="px-3 py-1.5 font-mono text-slate-500 whitespace-nowrap">
                          {u.createdAt.slice(0, 19).replace('T', ' ')}
                        </td>
                        <td className="px-3 py-1.5 font-medium">{u.actionType}</td>
                        <td className="px-3 py-1.5 text-right tabular-nums font-semibold text-rose-700">
                          -{u.creditsCharged}
                        </td>
                        <td className="px-3 py-1.5">{u.createdBy}</td>
                        <td className="px-3 py-1.5 text-slate-600 truncate max-w-xs">{u.summary}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {/* Gemini API Key (Server-Side Encrypted Storage Only) */}
          <section className="bg-white rounded-xl border border-slate-200 p-5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <KeyRound className="w-4 h-4 text-emerald-700" />
                <h3 className="text-sm font-bold text-slate-900">Gemini API Key</h3>
              </div>
              <span
                className={`px-2.5 py-1 rounded-full text-[11px] font-bold border ${
                  geminiStatus.configured
                    ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                    : 'bg-slate-100 border-slate-200 text-slate-600'
                }`}
              >
                {geminiStatus.configured
                  ? `Configured (****${geminiStatus.maskedLast4 || '****'})`
                  : 'Not Configured'}
              </span>
            </div>
            <p className="text-[11px] text-slate-500">
              Stored encrypted on the server only. Never exposed to Owner, staff accounts, backups, or public APIs.
            </p>
            <form onSubmit={handleSaveGeminiKey} className="flex flex-wrap items-center gap-2" autoComplete="off">
              <div className="relative flex-1 min-w-[240px]">
                <input
                  type={showGeminiKey ? 'text' : 'password'}
                  autoComplete="new-password"
                  value={geminiKeyInput}
                  onChange={(e) => setGeminiKeyInput(e.target.value)}
                  placeholder="Enter Gemini API Key..."
                  className="w-full pl-3 pr-9 py-2 border border-slate-300 rounded-lg text-xs font-mono focus:outline-none focus:border-emerald-700"
                />
                <button
                  type="button"
                  onClick={() => setShowGeminiKey((s) => !s)}
                  aria-label={showGeminiKey ? 'Hide key' : 'Show key'}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 p-0.5 text-slate-400 hover:text-slate-700"
                >
                  {showGeminiKey ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                </button>
              </div>
              <button
                type="submit"
                disabled={busy || !geminiKeyInput.trim()}
                className="px-4 py-2 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold disabled:opacity-50"
              >
                Save Key
              </button>
              <button
                type="button"
                disabled={busy || geminiTesting || (!geminiStatus.configured && !geminiKeyInput.trim())}
                onClick={handleTestGeminiKey}
                className="px-3.5 py-2 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-50"
              >
                <CheckCircle2 className="w-3.5 h-3.5" />
                <span>{geminiTesting ? 'Testing...' : 'Test Key'}</span>
              </button>
              <button
                type="button"
                disabled={busy || !geminiStatus.configured}
                onClick={handleClearGeminiKey}
                className="px-3.5 py-2 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 text-xs font-semibold disabled:opacity-50"
              >
                Clear Key
              </button>
            </form>
            {geminiTestResult && (
              <div
                className={`px-3 py-2 rounded-lg border text-xs font-medium ${
                  geminiTestResult.ok
                    ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                    : 'bg-rose-50 border-rose-200 text-rose-800'
                }`}
              >
                {geminiTestResult.message}
              </div>
            )}
          </section>

          {/* 1-Click Remove All Data (Clean Wipe) */}
          <section className="bg-rose-50/80 rounded-xl border border-rose-200 p-5 flex flex-wrap items-center justify-between gap-4">
            <div className="space-y-1 max-w-2xl">
              <div className="flex items-center gap-2 text-rose-900">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                <h3 className="text-sm font-bold">Remove All Data &amp; Restore Demo Data</h3>
              </div>
              <p className="text-xs text-rose-800 leading-relaxed">
                Deletes all live sales, purchases, expenses, vouchers, custom accounts, logs, and uploads, then restores clean Demo Data. Storage quota rules, AI credit rules, and app status are preserved.
              </p>
            </div>
            <button
              type="button"
              disabled={busy}
              onClick={() => setConfirmWipeOpen(true)}
              className="px-4 py-2.5 rounded-lg bg-rose-700 hover:bg-rose-800 text-white text-xs font-bold inline-flex items-center gap-1.5 disabled:opacity-50 shrink-0"
            >
              <Trash2 className="w-3.5 h-3.5" />
              <span>Remove All Data</span>
            </button>
          </section>

          {/* Usage History */}
          {report && (
            <section className="bg-white rounded-xl border border-slate-200 overflow-hidden">
              <div className="px-4 py-3 border-b border-slate-200">
                <h3 className="text-sm font-bold text-slate-900">Storage &amp; Mode History</h3>
              </div>
              <div className="overflow-x-auto max-h-52">
                <table className="w-full text-xs">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 sticky top-0">
                    <tr>
                      <th className="px-3 py-2 text-left font-semibold">Timestamp</th>
                      <th className="px-3 py-2 text-right font-semibold">Used</th>
                      <th className="px-3 py-2 text-right font-semibold">Limit</th>
                      <th className="px-3 py-2 text-left font-semibold">Hard Limit</th>
                      <th className="px-3 py-2 text-left font-semibold">Mode</th>
                      <th className="px-3 py-2 text-left font-semibold">Note</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {report.usageHistory.map((h) => (
                      <tr key={h.id}>
                        <td className="px-3 py-2 font-mono text-[11px] text-slate-500 whitespace-nowrap">
                          {h.ts.slice(0, 19).replace('T', ' ')}
                        </td>
                        <td className="px-3 py-2 text-right tabular-nums">{h.usedMb} MB</td>
                        <td className="px-3 py-2 text-right tabular-nums">{h.quotaMb} MB</td>
                        <td className="px-3 py-2">{h.enforceHardLimit ? 'ON' : 'OFF'}</td>
                        <td className="px-3 py-2 font-medium">{h.appStatus}</td>
                        <td className="px-3 py-2 text-slate-600">{h.note}</td>
                      </tr>
                    ))}
                    {!report.usageHistory.length && (
                      <tr>
                        <td colSpan={6} className="py-5 text-center text-slate-400">
                          No history entries yet.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          {/* Audit Log Viewer */}
          <section className="bg-white rounded-xl border border-slate-200 overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-200">
              <h3 className="text-sm font-bold text-slate-900">Recent Audit Log ({auditLogs.length})</h3>
            </div>
            <div className="overflow-x-auto max-h-60">
              <table className="w-full text-xs">
                <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 sticky top-0">
                  <tr>
                    <th className="px-3 py-2 text-left font-semibold">Time</th>
                    <th className="px-3 py-2 text-left font-semibold">User</th>
                    <th className="px-3 py-2 text-left font-semibold">Module</th>
                    <th className="px-3 py-2 text-left font-semibold">Action</th>
                    <th className="px-3 py-2 text-left font-semibold">Details</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {auditLogs.map((l) => (
                    <tr key={l.id}>
                      <td className="px-3 py-2 font-mono text-[11px] text-slate-500 whitespace-nowrap">{l.ts}</td>
                      <td className="px-3 py-2 font-medium">{l.userName}</td>
                      <td className="px-3 py-2">{l.module}</td>
                      <td className="px-3 py-2">{l.action}</td>
                      <td className="px-3 py-2 text-slate-600">{l.details}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      </div>

      {/* Simple 1-Click Confirmation Dialog for Remove All Data */}
      {confirmWipeOpen && (
        <div className="fixed inset-0 z-[130] bg-slate-950/60 flex items-center justify-center p-4">
          <div className="w-full max-w-md rounded-xl bg-white border border-rose-200 shadow-2xl overflow-hidden">
            <div className="px-5 py-3.5 bg-rose-50 border-b border-rose-200 flex items-center justify-between">
              <div className="flex items-center gap-2 text-rose-900">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                <span className="text-sm font-bold">Confirm Remove All Data</span>
              </div>
              <button
                type="button"
                onClick={() => setConfirmWipeOpen(false)}
                aria-label="Close"
                className="p-1 rounded text-rose-700 hover:bg-rose-100"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-5 space-y-3">
              <p className="text-xs text-slate-700 leading-relaxed">
                This will permanently remove all live sales, purchases, expenses, vouchers, custom accounts, logs, and uploads, then restore clean Demo Data. Your storage quota and AI credit rules will remain untouched.
              </p>
              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setConfirmWipeOpen(false)}
                  className="px-3.5 py-2 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleConfirmRemoveAllData}
                  className="px-4 py-2 rounded-lg bg-rose-700 hover:bg-rose-800 text-white text-xs font-bold inline-flex items-center gap-1.5 disabled:opacity-60"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>{busy ? 'Resetting...' : 'Yes, Remove All Data'}</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
