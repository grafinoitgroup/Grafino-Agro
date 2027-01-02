import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  Building2,
  CheckCircle2,
  Cloud,
  CloudOff,
  Copy,
  DatabaseBackup,
  Download,
  FolderOpen,
  HardDrive,
  ImagePlus,
  KeyRound,
  Menu,
  Printer,
  RefreshCw,
  Save,
  Trash2,
  Upload,
} from 'lucide-react';
import { BrandingFooter } from './BrandingFooter.tsx';
import { KisanShopReceipt } from './KisanShopReceipt.tsx';
import { TerminalSetupScreen } from './TerminalSetupScreen.tsx';
import { Modal } from './ui/Modal.tsx';
import {
  exportBackupJson,
  fetchFirebaseRetentionBundle,
  fetchOneDriveSnapshotGuarded,
  fetchShopSettings,
  fetchSyncStatus,
  importBackupJson,
  isOfflineOrStaticHostError,
  recordOneDriveBackupApi,
  reportFirebaseSyncResult,
  type SyncStatusResponse,
  updateShopSettings,
  updateSyncConfigApi,
  validateBackupJson,
} from '../lib/api.ts';
import {
  type ClientAuthIssue,
  ensureClientAuthSignedIn,
  type FirebaseConnectionTestResult,
  getActiveClientProjectId,
  getClientAuthUid,
  getLastClientAuthIssue,
  isClientFirebaseActive,
  normalizeTenantShopId,
  syncAndPruneFirebaseRetention,
  testFirebaseConnection,
} from '../lib/firebase.ts';
import {
  APP_VERSION,
  type AppUpdateStatus,
  checkForAppUpdate,
  getSavedUpdateManifestUrl,
  isSafeHttpsUrl,
  saveUpdateManifestUrl,
} from '../lib/appUpdater.ts';
import { readLicenseSession, saveLicenseSession } from '../lib/license.ts';
import {
  BIDIRECTIONAL_COLLECTIONS,
  buildClientRetentionBundleFromMirror,
  computeRollingCutoffDate,
  flushSyncOutbox,
  getLastSyncError,
  getRealtimeSyncStatus,
  type LastSyncErrorInfo,
  mirrorLocalSnapshotToRealtime,
  pullAllCollectionsFromCloud,
  pushRealtimeDoc,
  readLocalCloudSyncPrefs,
  readLocalShopProfile,
  readRealtimeCollection,
  resolveCanonicalSyncShopId,
  saveLocalCloudSyncPrefs,
  saveLocalShopProfile,
} from '../lib/realtimeSync.ts';
import {
  DEFAULT_PARTNER_LOGOS,
  DEFAULT_RECEIPT_SETTINGS,
  isElectronDesktop,
  listDesktopPrinters,
  resolveReceiptSettings,
} from '../lib/receiptPrint.ts';
import type {
  Account,
  BackupValidationPreview,
  Batch,
  DesktopPrinter,
  LicenseSession,
  PaperSizeOption,
  Product,
  ReceiptPartnerLogo,
  SafeUser,
  ShopSettings,
  StorageSummary,
} from '../types/domain.ts';

interface SettingsViewProps {
  user: SafeUser;
  workingDate: string;
  products?: Product[];
  batches?: Batch[];
  accounts?: Account[];
  onOpenMenu: () => void;
  onBackPos: () => void;
  onOpenSupport?: () => void;
  onNotify: (msg: string, tone?: 'success' | 'warning' | 'error' | 'info') => void;
  onSettingsSaved: (shop: Omit<ShopSettings, 'seq'>) => void;
  onRestored?: () => Promise<void>;
}

export function SettingsView({
  user,
  workingDate,
  products: liveProducts = [],
  batches: liveBatches = [],
  accounts: liveAccounts = [],
  onOpenMenu,
  onBackPos,
  onOpenSupport,
  onNotify,
  onSettingsSaved,
  onRestored,
}: SettingsViewProps) {
  const isOwner = user.role === 'Owner';
  const canEdit = isOwner || Boolean(user.perms.accounts) || Boolean(user.perms.users_admin);

  const [backupBusy, setBackupBusy] = useState(false);
  const [pendingBackupData, setPendingBackupData] = useState<unknown>(null);
  const [backupPreview, setBackupPreview] = useState<BackupValidationPreview | null>(null);
  const [restoreMode, setRestoreMode] = useState<'replace' | 'merge'>('replace');
  const [restoreModalOpen, setRestoreModalOpen] = useState(false);

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [storage, setStorage] = useState<StorageSummary | null>(null);

  const [name, setName] = useState('');
  const [company, setCompany] = useState('');
  const [tagline, setTagline] = useState('');
  const [address, setAddress] = useState('');
  const [city, setCity] = useState('');
  const [phone, setPhone] = useState('');
  const [ntn, setNtn] = useState('');
  const [receiptFooter, setReceiptFooter] = useState('');
  const [logoDataUrl, setLogoDataUrl] = useState('');

  // Receipt & Printing (Kisan Shop defaults)
  const [shopBoxTitle, setShopBoxTitle] = useState(DEFAULT_RECEIPT_SETTINGS.shopBoxTitle);
  const [urduTitle, setUrduTitle] = useState(DEFAULT_RECEIPT_SETTINGS.urduTitle);
  const [urduAddress, setUrduAddress] = useState(DEFAULT_RECEIPT_SETTINGS.urduAddress);
  const [phonePrimary, setPhonePrimary] = useState(DEFAULT_RECEIPT_SETTINGS.phonePrimary);
  const [phoneSecondary, setPhoneSecondary] = useState(DEFAULT_RECEIPT_SETTINGS.phoneSecondary);
  const [showUrduLabels, setShowUrduLabels] = useState(DEFAULT_RECEIPT_SETTINGS.showUrduLabels);
  const [printerName, setPrinterName] = useState(DEFAULT_RECEIPT_SETTINGS.printerName);
  const [paperSize, setPaperSize] = useState<PaperSizeOption>(DEFAULT_RECEIPT_SETTINGS.paperSize);
  const [autoPrint, setAutoPrint] = useState(DEFAULT_RECEIPT_SETTINGS.autoPrint);
  const [partnerLogos, setPartnerLogos] = useState<ReceiptPartnerLogo[]>(DEFAULT_PARTNER_LOGOS);
  const [printers, setPrinters] = useState<DesktopPrinter[]>([]);
  const [loadingPrinters, setLoadingPrinters] = useState(false);

  // Local-Only Backup Metadata, OneDrive Backup Folder & Optional Client Firebase
  const [syncStatus, setSyncStatus] = useState<SyncStatusResponse | null>(null);
  const [oneDriveDir, setOneDriveDir] = useState('');
  const [autoSaveEnabled, setAutoSaveEnabled] = useState(false);
  const [autoSaveIntervalMin, setAutoSaveIntervalMin] = useState(10);
  const [lastDesktopBackupAt, setLastDesktopBackupAt] = useState('');
  const [oneDriveFiles, setOneDriveFiles] = useState<Array<{ name: string; sizeBytes: number; modifiedAt: string }>>([]);
  const [odBusy, setOdBusy] = useState(false);
  const [cloudBusy, setCloudBusy] = useState(false);
  const [fbTesting, setFbTesting] = useState(false);
  const [fbTestResult, setFbTestResult] = useState<FirebaseConnectionTestResult | null>(null);
  const [setupModalOpen, setSetupModalOpen] = useState(false);
  const [licenseSession, setLicenseSession] = useState<LicenseSession | null>(() => readLicenseSession());
  const [updateManifestUrl, setUpdateManifestUrl] = useState<string>(() => getSavedUpdateManifestUrl());
  const [updateCheckBusy, setUpdateCheckBusy] = useState(false);
  const [updateCheckResult, setUpdateCheckResult] = useState<AppUpdateStatus | null>(null);
  const [staticApiMode, setStaticApiMode] = useState(false);
  const [localCloudPrefs, setLocalCloudPrefs] = useState(() => readLocalCloudSyncPrefs());
  const clientCutoffFallback = computeRollingCutoffDate(6);
  const [clientAuthIssue, setClientAuthIssue] = useState<ClientAuthIssue | null>(() => getLastClientAuthIssue());
  const [lastSyncErr, setLastSyncErr] = useState<LastSyncErrorInfo | null>(() => getLastSyncError());
  const [clientUid, setClientUid] = useState<string | null>(() => getClientAuthUid());
  const [copiedField, setCopiedField] = useState<'uid' | 'path' | null>(null);

  useEffect(() => {
    const syncDiagnostics = () => {
      setClientAuthIssue(getLastClientAuthIssue());
      setLastSyncErr(getLastSyncError());
      setClientUid(getClientAuthUid());
    };
    const onSyncErr = (e: Event) => {
      const detail = (e as CustomEvent<LastSyncErrorInfo | null>).detail ?? getLastSyncError();
      setLastSyncErr(detail || null);
      setClientUid(getClientAuthUid());
    };
    const onAuthIssue = (e: Event) => {
      const detail = (e as CustomEvent<ClientAuthIssue | null>).detail ?? getLastClientAuthIssue();
      setClientAuthIssue(detail || null);
      setClientUid(getClientAuthUid());
    };
    const onDataSynced = () => {
      setClientUid(getClientAuthUid());
      setLastSyncErr(getLastSyncError());
      setLocalCloudPrefs(readLocalCloudSyncPrefs());
    };
    syncDiagnostics();
    window.addEventListener('grafino:sync-error', onSyncErr);
    window.addEventListener('grafino:client-auth-issue', onAuthIssue);
    window.addEventListener('grafino:data-synced', onDataSynced);
    window.addEventListener('grafino:client-firebase-ready', syncDiagnostics);
    return () => {
      window.removeEventListener('grafino:sync-error', onSyncErr);
      window.removeEventListener('grafino:client-auth-issue', onAuthIssue);
      window.removeEventListener('grafino:data-synced', onDataSynced);
      window.removeEventListener('grafino:client-firebase-ready', syncDiagnostics);
    };
  }, []);

  async function handleCheckAppUpdate() {
    setUpdateCheckBusy(true);
    try {
      saveUpdateManifestUrl(updateManifestUrl);
      const res = await checkForAppUpdate(updateManifestUrl);
      setUpdateCheckResult(res);
    } finally {
      setUpdateCheckBusy(false);
    }
  }

  const refreshPrinters = useCallback(async () => {
    setLoadingPrinters(true);
    try {
      const list = await listDesktopPrinters();
      setPrinters(list);
    } catch {
      setPrinters([]);
    } finally {
      setLoadingPrinters(false);
    }
  }, []);

  const applyShopToForm = useCallback((shop: Partial<Omit<ShopSettings, 'seq'>>) => {
    setName(shop.name || '');
    setCompany(shop.company || '');
    setTagline(shop.tagline || '');
    setAddress(shop.address || '');
    setCity(shop.city || '');
    setPhone(shop.phone || '');
    setNtn(shop.ntn || '');
    setReceiptFooter(shop.receiptFooter || '');
    setLogoDataUrl(shop.logoDataUrl || '');

    const r = resolveReceiptSettings(shop.receipt);
    setShopBoxTitle(r.shopBoxTitle);
    setUrduTitle(r.urduTitle);
    setUrduAddress(r.urduAddress);
    setPhonePrimary(r.phonePrimary);
    setPhoneSecondary(r.phoneSecondary);
    setShowUrduLabels(r.showUrduLabels);
    setPrinterName(r.printerName);
    setPaperSize(r.paperSize);
    setAutoPrint(r.autoPrint);
    setPartnerLogos(r.partnerLogos);
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    const savedPrefs = readLocalCloudSyncPrefs();
    setLocalCloudPrefs(savedPrefs);
    const fallbackCutoff = computeRollingCutoffDate(6);
    const currentLicense = readLicenseSession();
    setLicenseSession(currentLicense);

    try {
      const res = await fetchShopSettings();
      setStaticApiMode(false);
      applyShopToForm(res.shop);
      saveLocalShopProfile(res.shop);
      setStorage(res.storage);

      try {
        const syncRes = await fetchSyncStatus();
        setSyncStatus({
          ...syncRes.sync,
          cutoffDate: syncRes.sync.cutoffDate || fallbackCutoff,
        });
        let resolvedDir = syncRes.sync.oneDriveBackupDir || '';
        if (window.grafinoDesktop?.getBackupConfig) {
          const desktopCfg = await window.grafinoDesktop.getBackupConfig();
          if (desktopCfg?.oneDriveBackupDir) resolvedDir = desktopCfg.oneDriveBackupDir;
          setAutoSaveEnabled(Boolean(desktopCfg?.autoSaveEnabled));
          if (typeof desktopCfg?.autoSaveIntervalMin === 'number') {
            setAutoSaveIntervalMin(desktopCfg.autoSaveIntervalMin);
          }
          if (desktopCfg?.lastBackupAt) setLastDesktopBackupAt(desktopCfg.lastBackupAt);
        }
        setOneDriveDir(resolvedDir);
        if (resolvedDir && window.grafinoDesktop?.listOneDriveBackups) {
          const listed = await window.grafinoDesktop.listOneDriveBackups(resolvedDir);
          if (listed.ok) setOneDriveFiles(listed.files || []);
        }
      } catch {
        // Offline / backup metadata unavailable must never block Settings
      }
    } catch (err) {
      if (isOfflineOrStaticHostError(err)) {
        setStaticApiMode(true);
        const localProfile = readLocalShopProfile();
        if (localProfile) {
          applyShopToForm(localProfile);
        } else {
          const mirroredProfiles = await readRealtimeCollection<Partial<Omit<ShopSettings, 'seq'>>>('shop_settings');
          if (mirroredProfiles.length > 0) {
            applyShopToForm(mirroredProfiles[0]);
          } else if (currentLicense?.shopName) {
            applyShopToForm({ name: currentLicense.shopName });
          }
        }
        const effectiveEnabled = Boolean(
          savedPrefs.firebaseEnabled ?? currentLicense?.cloudSyncEnabled ?? isClientFirebaseActive()
        );
        setSyncStatus({
          firebaseEnabled: effectiveEnabled,
          shopId: currentLicense?.shopId || 'default',
          firebaseQuotaMb: 512,
          firebaseUsedBytes: 0,
          firebaseUsedMb: 0,
          firebasePercentUsed: 0,
          lastFirebaseSyncAt: savedPrefs.lastFirebaseSyncAt || '',
          lastFirebasePruneAt: savedPrefs.lastPrunedAt || '',
          lastPrunedCloudDocs: 0,
          oneDriveBackupDir: '',
          lastOneDriveBackupAt: '',
          lastOneDriveBackupFile: '',
          cutoffDate: savedPrefs.cutoffDate || fallbackCutoff,
          localTotalTransactions: 0,
          localOlderThanCutoffTransactions: 0,
          localTotalExpenses: 0,
          localHasLiveData: false,
        });
      } else {
        onNotify(err instanceof Error ? err.message : 'Failed to load settings.', 'error');
      }
    } finally {
      setLoading(false);
    }
  }, [applyShopToForm, onNotify]);

  useEffect(() => {
    load();
    refreshPrinters();
    const onAutoSaved = (ev: Event) => {
      const detail = (ev as CustomEvent<{ savedAt?: string }>).detail;
      if (detail?.savedAt) setLastDesktopBackupAt(detail.savedAt);
    };
    window.addEventListener('grafino:onedrive-backup-saved', onAutoSaved);
    const onAuthIssue = (ev: Event) => {
      const detail = (ev as CustomEvent<ClientAuthIssue | null>).detail ?? null;
      setClientAuthIssue(detail);
    };
    window.addEventListener('grafino:client-auth-issue', onAuthIssue);
    return () => {
      window.removeEventListener('grafino:onedrive-backup-saved', onAutoSaved);
      window.removeEventListener('grafino:client-auth-issue', onAuthIssue);
    };
  }, [load, refreshPrinters]);

  async function copyHelper(text: string, field: 'uid' | 'path') {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedField(field);
      setTimeout(() => setCopiedField((prev) => (prev === field ? null : prev)), 1500);
    } catch {
      onNotify(`Copy manually: ${text}`, 'info');
    }
  }

  function handleLogoPick(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.currentTarget.value = '';
    if (!file) return;
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) {
      onNotify('Upload a PNG, JPEG, or WebP logo image.', 'warning');
      return;
    }
    if (file.size > 1.5 * 1024 * 1024) {
      onNotify('Logo image must be under 1.5 MB.', 'warning');
      return;
    }
    if (storage?.enforceHardLimit && storage.isExceeded) {
      onNotify('Storage limit exceeded. Please contact support (03336305066) to increase storage.', 'error');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        setLogoDataUrl(reader.result);
      }
    };
    reader.readAsDataURL(file);
  }

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    if (!canEdit) {
      onNotify('Owner or Manager access required to save settings.', 'warning');
      return;
    }
    setSaving(true);
    const payload = {
      name: name.trim(),
      company: company.trim(),
      tagline: tagline.trim(),
      address: address.trim(),
      city: city.trim(),
      phone: phone.trim(),
      ntn: ntn.trim(),
      receiptFooter: receiptFooter.trim(),
      logoDataUrl,
      receipt: {
        shopBoxTitle: shopBoxTitle.trim(),
        urduTitle: urduTitle.trim(),
        urduAddress: urduAddress.trim(),
        phonePrimary: phonePrimary.trim(),
        phoneSecondary: phoneSecondary.trim(),
        showUrduLabels,
        printerName,
        paperSize,
        autoPrint,
        partnerLogos: partnerLogos.filter((l) => l.name.trim()),
      },
    };
    const localShop: Omit<ShopSettings, 'seq'> = {
      ...payload,
      workingDate,
    };
    try {
      saveLocalShopProfile(localShop);

      let finalShop: Omit<ShopSettings, 'seq'> = localShop;
      let savedRemotelyToApi = false;

      if (!staticApiMode) {
        try {
          const res = await updateShopSettings(payload);
          setStorage(res.storage);
          finalShop = res.shop;
          saveLocalShopProfile(res.shop);
          savedRemotelyToApi = true;
        } catch (err) {
          if (isOfflineOrStaticHostError(err)) {
            setStaticApiMode(true);
          } else {
            throw err;
          }
        }
      }

      let syncedToFirebase = false;
      if (getRealtimeSyncStatus(licenseSession).live) {
        syncedToFirebase = await pushRealtimeDoc(
          licenseSession,
          'shop_settings',
          'primary',
          { ...finalShop },
          'primary'
        );
      }

      onSettingsSaved(finalShop);
      if (savedRemotelyToApi && syncedToFirebase) {
        onNotify('Shop & printing settings saved and synced to Client Firebase.');
      } else if (savedRemotelyToApi) {
        onNotify('Shop & printing settings saved.');
      } else if (syncedToFirebase) {
        onNotify('Shop profile saved locally & synced to Client Firebase.');
      } else {
        onNotify('Shop profile saved locally on this device.', 'info');
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Could not save settings.', 'error');
    } finally {
      setSaving(false);
    }
  }

  function handlePartnerLogoUpload(idx: number, file: File) {
    if (!['image/png', 'image/jpeg', 'image/webp', 'image/svg+xml'].includes(file.type)) {
      onNotify('Upload a PNG, JPEG, WebP, or SVG logo.', 'warning');
      return;
    }
    if (file.size > 300 * 1024) {
      onNotify('Partner logo must be under 300 KB.', 'warning');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        const dataUrl = reader.result;
        setPartnerLogos((prev) => prev.map((l, i) => (i === idx ? { ...l, dataUrl } : l)));
      }
    };
    reader.readAsDataURL(file);
  }

  async function handleDownloadBackup() {
    setBackupBusy(true);
    try {
      const blob = await exportBackupJson();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `agriledger-backup-${workingDate}.json`;
      a.click();
      URL.revokeObjectURL(url);
      onNotify('Full backup snapshot downloaded (JSON with SHA-256 checksum).');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Backup export failed.', 'error');
    } finally {
      setBackupBusy(false);
    }
  }

  async function handlePickBackupFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.currentTarget.value = '';
    if (!file) return;
    if (file.size === 0) {
      onNotify('Selected backup file is empty. Restore blocked to protect live data.', 'error');
      return;
    }
    setBackupBusy(true);
    try {
      const text = await file.text();
      if (!text.trim()) {
        onNotify('Selected backup file is empty. Restore blocked to protect live data.', 'error');
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        onNotify('Selected file is not valid JSON. Restore blocked to protect live data.', 'error');
        return;
      }
      const preview = await validateBackupJson(parsed);
      setPendingBackupData(parsed);
      setBackupPreview(preview);
      setRestoreMode('replace');
      setRestoreModalOpen(true);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Could not validate backup file.', 'error');
    } finally {
      setBackupBusy(false);
    }
  }

  async function handleConfirmRestore() {
    if (!pendingBackupData || !backupPreview?.valid) return;
    setBackupBusy(true);
    try {
      await importBackupJson(pendingBackupData, restoreMode);
      setRestoreModalOpen(false);
      setPendingBackupData(null);
      setBackupPreview(null);
      await load();
      if (onRestored) await onRestored();
      onNotify(
        restoreMode === 'merge'
          ? 'Backup merged safely without deleting existing records.'
          : 'Full database restored from backup snapshot.'
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Backup restore failed.', 'error');
    } finally {
      setBackupBusy(false);
    }
  }

  async function handleSaveOneDrivePath(nextDir: string) {
    try {
      const res = await updateSyncConfigApi({
        oneDriveBackupDir: nextDir.trim(),
      });
      setSyncStatus(res.sync);
      if (window.grafinoDesktop?.setBackupConfig) {
        await window.grafinoDesktop.setBackupConfig({
          oneDriveBackupDir: nextDir.trim(),
          autoSaveEnabled,
          autoSaveIntervalMin,
        });
        window.dispatchEvent(new CustomEvent('grafino:backup-config-changed'));
      }
      onNotify('Local backup folder preference saved.');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Could not save backup folder.', 'error');
    }
  }

  async function handleSaveAutoBackupPrefs(nextEnabled: boolean, nextInterval: number) {
    setAutoSaveEnabled(nextEnabled);
    setAutoSaveIntervalMin(nextInterval);
    if (!window.grafinoDesktop?.setBackupConfig) {
      onNotify('Auto-save to OneDrive runs in the Windows desktop app.', 'info');
      return;
    }
    try {
      await window.grafinoDesktop.setBackupConfig({
        oneDriveBackupDir: oneDriveDir.trim(),
        autoSaveEnabled: nextEnabled,
        autoSaveIntervalMin: nextInterval,
      });
      window.dispatchEvent(new CustomEvent('grafino:backup-config-changed'));
      onNotify(
        nextEnabled
          ? `Auto-save enabled (voucher, Day Close${nextInterval > 0 ? ` & every ${nextInterval} min` : ''}).`
          : 'Auto-save to OneDrive turned off.'
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Could not update auto-save settings.', 'error');
    }
  }

  async function handlePickOneDriveFolder() {
    if (!window.grafinoDesktop?.pickBackupFolder) {
      onNotify('Desktop folder picker is available in the Windows app. Enter path manually below or use JSON backup.', 'info');
      return;
    }
    setOdBusy(true);
    try {
      const picked = await window.grafinoDesktop.pickBackupFolder();
      if (picked.canceled || !picked.folderPath) return;
      setOneDriveDir(picked.folderPath);
      await handleSaveOneDrivePath(picked.folderPath);
      if (window.grafinoDesktop.listOneDriveBackups) {
        const listed = await window.grafinoDesktop.listOneDriveBackups(picked.folderPath);
        if (listed.ok) setOneDriveFiles(listed.files || []);
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Could not select folder.', 'error');
    } finally {
      setOdBusy(false);
    }
  }

  async function handleWriteOneDriveBackup() {
    if (!oneDriveDir.trim()) {
      onNotify('Select or enter a OneDrive backup folder first.', 'warning');
      return;
    }
    if (!window.grafinoDesktop?.writeOneDriveBackup) {
      onNotify('Direct OneDrive folder writes require the Windows desktop app. Use Download Backup (JSON) in browser mode.', 'info');
      return;
    }
    setOdBusy(true);
    try {
      const guarded = await fetchOneDriveSnapshotGuarded();
      const jsonText = JSON.stringify(guarded.snapshot, null, 2);
      const written = await window.grafinoDesktop.writeOneDriveBackup({
        folderPath: oneDriveDir.trim(),
        jsonText,
      });
      if (!written.ok || !written.fileName) {
        throw new Error(written.error || 'OneDrive backup write failed.');
      }
      const recorded = await recordOneDriveBackupApi(written.fileName, oneDriveDir.trim());
      setSyncStatus(recorded.sync);
      if (window.grafinoDesktop.listOneDriveBackups) {
        const listed = await window.grafinoDesktop.listOneDriveBackups(oneDriveDir.trim());
        if (listed.ok) setOneDriveFiles(listed.files || []);
      }
      onNotify(`Atomic snapshot saved to OneDrive (${written.fileName}).`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'OneDrive backup failed.', 'error');
    } finally {
      setOdBusy(false);
    }
  }

  async function handleRestoreFromOneDrive(fileName: string) {
    if (!window.grafinoDesktop?.readOneDriveBackup) {
      onNotify('Select a JSON backup file below to restore in browser mode.', 'info');
      return;
    }
    setOdBusy(true);
    try {
      const read = await window.grafinoDesktop.readOneDriveBackup({
        folderPath: oneDriveDir.trim(),
        fileName,
      });
      if (!read.ok || !read.jsonText) {
        throw new Error(read.error || 'Could not read OneDrive snapshot.');
      }
      const parsed = JSON.parse(read.jsonText) as unknown;
      const preview = await validateBackupJson(parsed);
      setPendingBackupData(parsed);
      setBackupPreview(preview);
      setRestoreMode('replace');
      setRestoreModalOpen(true);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Could not load OneDrive snapshot.', 'error');
    } finally {
      setOdBusy(false);
    }
  }

  async function handleToggleCloudSync(nextEnabled: boolean) {
    if (nextEnabled && !isClientFirebaseActive()) {
      onNotify('Activate a license with Client Firebase config first.', 'warning');
      setSetupModalOpen(true);
      return;
    }
    setCloudBusy(true);
    const cutoff = syncStatus?.cutoffDate || computeRollingCutoffDate(6);
    try {
      const nextPrefs = saveLocalCloudSyncPrefs({
        firebaseEnabled: nextEnabled,
        cutoffDate: cutoff,
      });
      setLocalCloudPrefs(nextPrefs);
      if (licenseSession) {
        const updated = saveLicenseSession({ ...licenseSession, cloudSyncEnabled: nextEnabled });
        setLicenseSession(updated);
      }
      setSyncStatus((prev) =>
        prev
          ? { ...prev, firebaseEnabled: nextEnabled, cutoffDate: prev.cutoffDate || cutoff }
          : {
              firebaseEnabled: nextEnabled,
              shopId: licenseSession?.shopId || 'default',
              firebaseQuotaMb: 512,
              firebaseUsedBytes: 0,
              firebaseUsedMb: 0,
              firebasePercentUsed: 0,
              lastFirebaseSyncAt: nextPrefs.lastFirebaseSyncAt || '',
              lastFirebasePruneAt: nextPrefs.lastPrunedAt || '',
              lastPrunedCloudDocs: 0,
              oneDriveBackupDir: '',
              lastOneDriveBackupAt: '',
              lastOneDriveBackupFile: '',
              cutoffDate: cutoff,
              localTotalTransactions: 0,
              localOlderThanCutoffTransactions: 0,
              localTotalExpenses: 0,
              localHasLiveData: false,
            }
      );

      if (!staticApiMode) {
        try {
          const res = await updateSyncConfigApi({
            firebaseEnabled: nextEnabled,
            shopId: licenseSession?.shopId || syncStatus?.shopId,
          });
          setSyncStatus({
            ...res.sync,
            cutoffDate: res.sync.cutoffDate || cutoff,
          });
        } catch (err) {
          if (isOfflineOrStaticHostError(err)) {
            setStaticApiMode(true);
          } else {
            throw err;
          }
        }
      }

      onNotify(
        nextEnabled ? 'Rolling 6-month cloud backup enabled.' : 'Cloud backup turned off (Local-Only mode).',
        nextEnabled ? 'success' : 'info'
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Could not update cloud backup toggle.', 'error');
    } finally {
      setCloudBusy(false);
    }
  }

  async function handleSyncAndPruneCloud() {
    if (!isClientFirebaseActive()) {
      onNotify('Client Firebase is not active. Local SQLite remains untouched.', 'info');
      return;
    }
    setCloudBusy(true);
    const targetShopId =
      resolveCanonicalSyncShopId(licenseSession) ||
      normalizeTenantShopId(syncStatus?.shopId, licenseSession?.licenseKey) ||
      'local_default';
    const cutoff = syncStatus?.cutoffDate || computeRollingCutoffDate(6);
    try {
      const preAuth = await ensureClientAuthSignedIn({
        shopId: targetShopId,
        licenseKey: licenseSession?.licenseKey,
      });
      setClientUid(preAuth.user?.uid || getClientAuthUid());
      if (!preAuth.ok) {
        const issue = preAuth.issue || getLastClientAuthIssue();
        setClientAuthIssue(issue);
        onNotify(
          issue?.message || preAuth.error || 'Client Firebase Auth required before syncing.',
          'warning'
        );
        return;
      }

      let bundle: Awaited<ReturnType<typeof fetchFirebaseRetentionBundle>>;
      let usedClientBundle = staticApiMode;

      if (!staticApiMode) {
        try {
          bundle = await fetchFirebaseRetentionBundle();
        } catch (err) {
          if (isOfflineOrStaticHostError(err)) {
            setStaticApiMode(true);
            usedClientBundle = true;
            bundle = await buildClientRetentionBundleFromMirror(licenseSession, cutoff);
          } else {
            throw err;
          }
        }
      } else {
        bundle = await buildClientRetentionBundleFromMirror(licenseSession, cutoff);
      }

      const currentProfile = readLocalShopProfile() || {
        name: name.trim(),
        company: company.trim(),
        tagline: tagline.trim(),
        address: address.trim(),
        city: city.trim(),
        phone: phone.trim(),
        ntn: ntn.trim(),
        receiptFooter: receiptFooter.trim(),
        logoDataUrl,
        workingDate,
      };

      // Ensure live products, batches, accounts, and shop_settings are pushed so
      // other devices (mobile APK / web) hydrate operational data immediately.
      const normalizedBundle = {
        ...bundle,
        masterSnapshot: {
          ...bundle.masterSnapshot,
          accounts:
            bundle.masterSnapshot?.accounts?.length
              ? bundle.masterSnapshot.accounts
              : (liveAccounts as unknown as Array<Record<string, unknown>>),
          products:
            bundle.masterSnapshot?.products?.length
              ? bundle.masterSnapshot.products
              : (liveProducts as unknown as Array<Record<string, unknown>>),
        },
        batches:
          liveBatches.length > 0
            ? (liveBatches as unknown as Array<Record<string, unknown>>)
            : bundle.batches || [],
        shopSettings: { ...currentProfile },
      };

      await mirrorLocalSnapshotToRealtime(targetShopId, {
        accounts: (normalizedBundle.masterSnapshot.accounts || [])
          .map((a) => ({ id: String(a.id || ''), data: a }))
          .filter((x) => x.id.length > 0),
        products: (normalizedBundle.masterSnapshot.products || [])
          .map((p) => ({ id: String(p.id || ''), data: p }))
          .filter((x) => x.id.length > 0),
        batches: (normalizedBundle.batches || [])
          .map((b) => ({ id: String(b.id || ''), data: b }))
          .filter((x) => x.id.length > 0),
        shop_settings: [{ id: 'primary', data: { ...currentProfile, id: 'primary' } }],
      });

      const result = await syncAndPruneFirebaseRetention(true, { ...normalizedBundle, shopId: targetShopId });

      // Keep settings & pending outbox synced bidirectionally, then pull fresh remote changes
      if (getRealtimeSyncStatus(licenseSession).live && targetShopId) {
        await pushRealtimeDoc(licenseSession, 'shop_settings', 'primary', { ...currentProfile }, 'primary');
        await pushRealtimeDoc(licenseSession, 'settings', 'primary', { ...currentProfile }, 'primary');
        await flushSyncOutbox(licenseSession);
        await pullAllCollectionsFromCloud(licenseSession);
      }
      setLastSyncErr(getLastSyncError());

      const nextPrefs = saveLocalCloudSyncPrefs({
        firebaseEnabled: true,
        cutoffDate: bundle.cutoffDate || cutoff,
        lastFirebaseSyncAt: result.syncedAt,
        lastPrunedAt: result.prunedAt,
      });
      setLocalCloudPrefs(nextPrefs);

      if (!usedClientBundle) {
        try {
          const reported = await reportFirebaseSyncResult({
            pushedTransactions: result.pushedTransactions,
            pushedExpenses: result.pushedExpenses,
            pushedCheckpoints: result.pushedCheckpoints,
            prunedCloudTransactions: result.prunedCloudTransactions,
            prunedCloudExpenses: result.prunedCloudExpenses,
            estimatedCloudBytes: result.estimatedCloudBytes,
            cutoffDate: bundle.cutoffDate,
          });
          setSyncStatus({
            ...reported.sync,
            cutoffDate: reported.sync.cutoffDate || bundle.cutoffDate || cutoff,
          });
        } catch (err) {
          if (!isOfflineOrStaticHostError(err)) throw err;
          setStaticApiMode(true);
        }
      } else {
        setSyncStatus((prev) =>
          prev
            ? {
                ...prev,
                firebaseEnabled: true,
                cutoffDate: bundle.cutoffDate || cutoff,
                lastFirebaseSyncAt: result.syncedAt,
                lastFirebasePruneAt: result.prunedAt,
                lastPrunedCloudDocs: result.prunedCloudTransactions + result.prunedCloudExpenses,
                firebaseUsedBytes: result.estimatedCloudBytes,
                firebaseUsedMb: Number((result.estimatedCloudBytes / (1024 * 1024)).toFixed(2)),
              }
            : {
                firebaseEnabled: true,
                shopId: bundle.shopId,
                firebaseQuotaMb: 512,
                firebaseUsedBytes: result.estimatedCloudBytes,
                firebaseUsedMb: Number((result.estimatedCloudBytes / (1024 * 1024)).toFixed(2)),
                firebasePercentUsed: 0,
                lastFirebaseSyncAt: result.syncedAt,
                lastFirebasePruneAt: result.prunedAt,
                lastPrunedCloudDocs: result.prunedCloudTransactions + result.prunedCloudExpenses,
                oneDriveBackupDir: '',
                lastOneDriveBackupAt: '',
                lastOneDriveBackupFile: '',
                cutoffDate: bundle.cutoffDate || cutoff,
                localTotalTransactions: bundle.localStats.totalLocalTransactions,
                localOlderThanCutoffTransactions: bundle.localStats.olderThanCutoffLocalTransactions,
                localTotalExpenses: bundle.localStats.totalLocalExpenses,
                localHasLiveData: false,
              }
        );
      }

      onNotify(
        `Cloud backup synced (${result.pushedTransactions} tx, ${result.pushedExpenses} exp) · pruned ${result.prunedCloudTransactions + result.prunedCloudExpenses} old cloud docs.`
      );
    } catch (err) {
      const issue = getLastClientAuthIssue();
      if (issue) setClientAuthIssue(issue);
      const msg = err instanceof Error ? err.message : 'Cloud backup sync failed. Local data is safe.';
      const isAuthOrPerm =
        Boolean(issue && (msg.includes(issue.uid || '__') || msg.toLowerCase().includes('permission'))) ||
        msg.toLowerCase().includes('client firebase auth') ||
        msg.toLowerCase().includes('permission denied');
      onNotify(isAuthOrPerm && issue?.message ? issue.message : msg, isAuthOrPerm ? 'warning' : 'error');
    } finally {
      setCloudBusy(false);
    }
  }

  async function handleTestFirebaseConnection() {
    setFbTesting(true);
    setFbTestResult(null);
    try {
      const target = isClientFirebaseActive() ? 'client' : 'master';
      const result = await testFirebaseConnection(target);
      setFbTestResult(result);
      onNotify(result.message, result.ok ? 'success' : 'warning');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Firebase connection test failed.';
      setFbTestResult({
        ok: false,
        target: isClientFirebaseActive() ? 'client' : 'master',
        projectId: null,
        latencyMs: 0,
        message: msg,
      });
      onNotify(msg, 'warning');
    } finally {
      setFbTesting(false);
    }
  }

  const pct = storage?.percentUsed ?? 0;
  const barClass = pct >= 90 ? 'bg-rose-600' : pct >= 75 ? 'bg-amber-500' : 'bg-emerald-600';
  const statusTextClass = pct >= 90 ? 'text-rose-700' : pct >= 75 ? 'text-amber-700' : 'text-emerald-800';

  return (
    <div className="h-full overflow-y-auto bg-slate-50 flex flex-col">
      <header className="bg-white border-b border-slate-200 px-5 py-3 flex items-center justify-between gap-4 sticky top-0 z-10 shrink-0">
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={onOpenMenu}
            className="p-2 rounded-lg border border-slate-200 hover:bg-slate-50 text-slate-700"
            aria-label="Open menu"
          >
            <Menu className="w-4 h-4" />
          </button>
          <div>
            <h1 className="text-base font-bold text-slate-900">Settings</h1>
            <p className="text-[11px] text-slate-500">
              Company profile, logo for receipts &amp; PDFs, and storage allocation
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={onBackPos}
          className="px-3.5 py-2 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap"
        >
          <ArrowLeft className="w-3.5 h-3.5" />
          <span>Back to POS</span>
        </button>
      </header>

      <div className="flex-1 p-5 max-w-4xl w-full mx-auto space-y-5">
        {loading ? (
          <div className="h-64 bg-white rounded-xl border border-slate-200 animate-pulse" />
        ) : (
          <>
            {staticApiMode && (
              <div className="px-3.5 py-2.5 rounded-xl border border-sky-200 bg-sky-50 text-sky-900 text-xs flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium">
                  Local / Static Host Mode — no Node/SQLite API on this host. Settings save locally on this device
                  {getRealtimeSyncStatus(licenseSession).live ? ' and sync directly to Client Firebase.' : '.'}
                </span>
                <span className="px-2 py-0.5 rounded bg-sky-100 border border-sky-200 text-[10px] font-bold uppercase tracking-wide whitespace-nowrap">
                  {getRealtimeSyncStatus(licenseSession).modeLabel}
                </span>
              </div>
            )}

            {/* Storage Usage Bar */}
            {storage && (
              <section className="bg-white rounded-xl border border-slate-200 p-5 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <HardDrive className={`w-4 h-4 ${statusTextClass}`} />
                    <h2 className="text-sm font-bold text-slate-900">Storage Usage</h2>
                  </div>
                  <span className={`text-xs font-bold tabular-nums ${statusTextClass}`}>
                    {storage.totalUsedMb} MB / {storage.quotaMb} MB ({storage.percentUsed}%)
                  </span>
                </div>
                <div className="h-3 w-full rounded-full bg-slate-100 overflow-hidden">
                  <div
                    className={`h-full transition-all ${barClass}`}
                    style={{ width: `${Math.min(100, Math.max(1.5, pct))}%` }}
                  />
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500">
                  <span>Includes database records, audit logs, and uploaded shop logo</span>
                  {storage.isExceeded && storage.enforceHardLimit ? (
                    <span className="font-semibold text-rose-700">
                      Storage limit reached: new heavy uploads/backups paused. Contact support (03336305066).
                    </span>
                  ) : pct >= 90 ? (
                    <span className="font-semibold text-rose-700">Storage almost full. Contact support if needed.</span>
                  ) : pct >= 75 ? (
                    <span className="font-semibold text-amber-700">Approaching storage limit.</span>
                  ) : (
                    <span>Healthy capacity</span>
                  )}
                </div>
              </section>
            )}

            {/* Company / Shop Profile Form */}
            <form onSubmit={handleSave} className="bg-white rounded-xl border border-slate-200 p-5 space-y-5">
              <div className="flex items-center gap-2 border-b border-slate-100 pb-3">
                <Building2 className="w-4 h-4 text-emerald-700" />
                <h2 className="text-sm font-bold text-slate-900">Company / Shop Profile</h2>
              </div>

              {/* Shop Logo Upload */}
              <div className="flex flex-wrap items-center gap-4">
                <div className="w-20 h-20 rounded-xl border border-slate-200 bg-slate-50 flex items-center justify-center overflow-hidden shrink-0">
                  {logoDataUrl ? (
                    <img src={logoDataUrl} alt="Shop logo preview" className="w-full h-full object-contain" />
                  ) : (
                    <span className="text-[10px] text-slate-400 text-center px-1">No Logo</span>
                  )}
                </div>
                <div className="space-y-2">
                  <div className="text-xs font-semibold text-slate-800">Shop Logo</div>
                  <p className="text-[11px] text-slate-500">
                    Shown on Login screen, POS header, printed statements, and PDF exports (PNG/JPEG/WebP, max 1.5 MB).
                  </p>
                  {canEdit && (
                    <div className="flex items-center gap-2">
                      <label className="px-3 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer">
                        <ImagePlus className="w-3.5 h-3.5" />
                        <span>Upload Logo</span>
                        <input
                          type="file"
                          accept="image/png,image/jpeg,image/webp"
                          onChange={handleLogoPick}
                          className="hidden"
                        />
                      </label>
                      {logoDataUrl && (
                        <button
                          type="button"
                          onClick={() => setLogoDataUrl('')}
                          className="px-3 py-1.5 rounded-lg border border-rose-200 bg-rose-50 hover:bg-rose-100 text-rose-700 text-xs font-semibold inline-flex items-center gap-1"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                          <span>Remove</span>
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-[11px] font-semibold text-slate-700 mb-1">Shop Name</label>
                  <input
                    required
                    disabled={!canEdit}
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="e.g. Kisan Shop"
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs disabled:bg-slate-100"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-slate-700 mb-1">Company / Group Name</label>
                  <input
                    disabled={!canEdit}
                    value={company}
                    onChange={(e) => setCompany(e.target.value)}
                    placeholder="e.g. Greenlet International"
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs disabled:bg-slate-100"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-slate-700 mb-1">Tagline</label>
                  <input
                    disabled={!canEdit}
                    value={tagline}
                    onChange={(e) => setTagline(e.target.value)}
                    placeholder="e.g. Authorized Pesticide & Agro Dealer"
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs disabled:bg-slate-100"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-slate-700 mb-1">City</label>
                  <input
                    disabled={!canEdit}
                    value={city}
                    onChange={(e) => setCity(e.target.value)}
                    placeholder="e.g. Haroonabad"
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs disabled:bg-slate-100"
                  />
                </div>
                <div className="sm:col-span-2">
                  <label className="block text-[11px] font-semibold text-slate-700 mb-1">Address</label>
                  <input
                    disabled={!canEdit}
                    value={address}
                    onChange={(e) => setAddress(e.target.value)}
                    placeholder="Full market / road address"
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs disabled:bg-slate-100"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-slate-700 mb-1">Phone / WhatsApp</label>
                  <input
                    disabled={!canEdit}
                    value={phone}
                    onChange={(e) => setPhone(e.target.value)}
                    placeholder="e.g. 03001234567"
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs disabled:bg-slate-100"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-slate-700 mb-1">NTN / STRN (optional)</label>
                  <input
                    disabled={!canEdit}
                    value={ntn}
                    onChange={(e) => setNtn(e.target.value)}
                    placeholder="Optional tax registration #"
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs disabled:bg-slate-100"
                  />
                </div>
                <div className="sm:col-span-2">
                  <label className="block text-[11px] font-semibold text-slate-700 mb-1">Receipt Footer Note</label>
                  <input
                    disabled={!canEdit}
                    value={receiptFooter}
                    onChange={(e) => setReceiptFooter(e.target.value)}
                    placeholder="Shown at the bottom of printed receipts"
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs disabled:bg-slate-100"
                  />
                </div>
              </div>

              {/* Receipt & Printing Settings */}
              <div className="pt-5 border-t border-slate-200 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Printer className="w-4 h-4 text-emerald-700" />
                    <h3 className="text-sm font-bold text-slate-900">Receipt &amp; Printing (Kisan Shop Template)</h3>
                  </div>
                  <label className="inline-flex items-center gap-2 text-xs font-semibold text-slate-800 cursor-pointer">
                    <input
                      type="checkbox"
                      disabled={!canEdit}
                      checked={showUrduLabels}
                      onChange={(e) => setShowUrduLabels(e.target.checked)}
                      className="rounded border-slate-300 text-emerald-700"
                    />
                    <span>Show Urdu Labels</span>
                  </label>
                </div>

                {/* Printer, Paper Size & Auto-Print */}
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4 p-4 rounded-xl bg-slate-50 border border-slate-200">
                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label className="text-[11px] font-semibold text-slate-700">Receipt Printer</label>
                      <button
                        type="button"
                        onClick={refreshPrinters}
                        disabled={loadingPrinters}
                        className="text-[11px] font-semibold text-emerald-700 hover:underline inline-flex items-center gap-1 disabled:opacity-50"
                      >
                        <RefreshCw className="w-3 h-3" />
                        <span>{loadingPrinters ? 'Scanning...' : 'Refresh Printers'}</span>
                      </button>
                    </div>
                    <select
                      disabled={!canEdit}
                      value={printerName}
                      onChange={(e) => setPrinterName(e.target.value)}
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs bg-white disabled:bg-slate-100"
                    >
                      <option value="">System Default Printer</option>
                      {printers.map((p) => (
                        <option key={p.name} value={p.name}>
                          {p.displayName || p.name}{p.isDefault ? ' (Default)' : ''}
                        </option>
                      ))}
                      {printerName && !printers.some((p) => p.name === printerName) && (
                        <option value={printerName}>{printerName} (Saved)</option>
                      )}
                    </select>
                    {!isElectronDesktop() && (
                      <p className="text-[10px] text-slate-500 mt-1">
                        Desktop installer lists local OS printers automatically. Browser preview uses the print dialog.
                      </p>
                    )}
                  </div>

                  <div>
                    <label className="block text-[11px] font-semibold text-slate-700 mb-1">Paper Size</label>
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5">
                      {([
                        ['80mm', '80mm Thermal'],
                        ['58mm', '58mm Thermal'],
                        ['A5', 'A5'],
                        ['A4', 'A4'],
                      ] as Array<[PaperSizeOption, string]>).map(([val, label]) => (
                        <button
                          key={val}
                          type="button"
                          disabled={!canEdit}
                          onClick={() => setPaperSize(val)}
                          className={`px-2 py-2 rounded-lg text-[11px] font-semibold border transition-colors whitespace-nowrap ${
                            paperSize === val
                              ? 'bg-emerald-700 border-emerald-700 text-white'
                              : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-100'
                          }`}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="md:col-span-2 pt-1 flex flex-wrap items-center justify-between gap-2 border-t border-slate-200">
                    <label className="inline-flex items-center gap-2.5 text-xs font-semibold text-slate-900 cursor-pointer pt-2">
                      <input
                        type="checkbox"
                        disabled={!canEdit}
                        checked={autoPrint}
                        onChange={(e) => setAutoPrint(e.target.checked)}
                        className="rounded border-slate-300 text-emerald-700"
                      />
                      <span>Enable Auto-Print on Bill Save</span>
                    </label>
                    <span className="text-[11px] text-slate-500 pt-2">
                      {autoPrint
                        ? 'Sends directly to selected printer silently when a sale is saved.'
                        : 'Shows Receipt Preview modal with Print & Save as PDF after saving.'}
                    </span>
                  </div>
                </div>

                {/* Kisan Shop Receipt Header & Phones */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                      Black Box Title (English)
                    </label>
                    <input
                      disabled={!canEdit}
                      value={shopBoxTitle}
                      onChange={(e) => setShopBoxTitle(e.target.value)}
                      placeholder="KISAN SHOP"
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs font-bold disabled:bg-slate-100"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                      Urdu Shop Title
                    </label>
                    <input
                      dir="rtl"
                      disabled={!canEdit}
                      value={urduTitle}
                      onChange={(e) => setUrduTitle(e.target.value)}
                      placeholder="کسان شاپ"
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm kisan-urdu disabled:bg-slate-100"
                    />
                  </div>
                  <div className="sm:col-span-2">
                    <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                      Urdu Address (in header box)
                    </label>
                    <input
                      dir="rtl"
                      disabled={!canEdit}
                      value={urduAddress}
                      onChange={(e) => setUrduAddress(e.target.value)}
                      placeholder="چمن بازار ہارون آباد"
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm kisan-urdu disabled:bg-slate-100"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-semibold text-slate-700 mb-1">Receipt Phone 1</label>
                    <input
                      disabled={!canEdit}
                      value={phonePrimary}
                      onChange={(e) => setPhonePrimary(e.target.value)}
                      placeholder="0300-5099088"
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs tabular-nums disabled:bg-slate-100"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-semibold text-slate-700 mb-1">Receipt Phone 2</label>
                    <input
                      disabled={!canEdit}
                      value={phoneSecondary}
                      onChange={(e) => setPhoneSecondary(e.target.value)}
                      placeholder="0306-6312233"
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs tabular-nums disabled:bg-slate-100"
                    />
                  </div>
                </div>

                {/* Partner Logos Strip Editor */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-semibold text-slate-700">Footer Partner Logos (5 Companies)</span>
                    {canEdit && (
                      <button
                        type="button"
                        onClick={() => setPartnerLogos(DEFAULT_PARTNER_LOGOS)}
                        className="text-[11px] text-slate-600 hover:text-slate-900 hover:underline"
                      >
                        Reset Default Logos
                      </button>
                    )}
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2">
                    {partnerLogos.map((logo, idx) => (
                      <div key={idx} className="p-2 rounded-lg border border-slate-200 bg-slate-50 space-y-1.5">
                        <input
                          disabled={!canEdit}
                          value={logo.name}
                          onChange={(e) =>
                            setPartnerLogos((prev) =>
                              prev.map((l, i) => (i === idx ? { ...l, name: e.target.value } : l))
                            )
                          }
                          className="w-full px-2 py-1 border border-slate-300 rounded bg-white text-[11px] font-semibold"
                        />
                        {canEdit && (
                          <div className="flex items-center justify-between gap-1 text-[10px]">
                            <label className="text-emerald-700 font-semibold cursor-pointer hover:underline">
                              {logo.dataUrl ? 'Change Img' : 'Upload Img'}
                              <input
                                type="file"
                                accept="image/png,image/jpeg,image/webp,image/svg+xml"
                                className="hidden"
                                onChange={(e) => {
                                  const f = e.target.files?.[0];
                                  if (f) handlePartnerLogoUpload(idx, f);
                                  e.currentTarget.value = '';
                                }}
                              />
                            </label>
                            {logo.dataUrl && (
                              <button
                                type="button"
                                onClick={() =>
                                  setPartnerLogos((prev) =>
                                    prev.map((l, i) => (i === idx ? { name: l.name } : l))
                                  )
                                }
                                className="text-rose-700 hover:underline"
                              >
                                Clear
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </div>

                {/* Live Receipt Preview */}
                <div className="space-y-1.5">
                  <div className="text-[11px] font-semibold text-slate-600">
                    Live Receipt Preview ({paperSize})
                  </div>
                  <div className="p-4 rounded-xl bg-slate-200/70 border border-slate-200 overflow-x-auto">
                    <div className={paperSize === 'A4' || paperSize === 'A5' ? 'max-w-lg mx-auto' : 'mx-auto'}>
                      <KisanShopReceipt
                        receipt={{
                          voucherNo: 'SL-34105',
                          date: workingDate,
                          type: 'Sales',
                          customerName: 'Ch. Muhammad Akram',
                          items: [
                            { name: 'Roundup 1L (Glyphosate)', qty: 2, unitLabel: 'pcs', rate: 1850, amount: 3700 },
                            { name: 'Topik 250ml', qty: 1, unitLabel: 'pcs', rate: 1250, amount: 1250 },
                          ],
                          subtotal: 4950,
                          discountTotal: 0,
                          grandTotal: 4950,
                          cashReceived: 4950,
                          updatedBalance: 0,
                        }}
                        settings={{
                          shopBoxTitle,
                          urduTitle,
                          urduAddress,
                          phonePrimary,
                          phoneSecondary,
                          showUrduLabels,
                          printerName,
                          paperSize,
                          autoPrint,
                          partnerLogos,
                        }}
                        paperSize={paperSize}
                        shopLogoDataUrl={logoDataUrl}
                        receiptFooter={receiptFooter}
                      />
                    </div>
                  </div>
                </div>
              </div>

              {canEdit && (
                <div className="pt-2">
                  <button
                    type="submit"
                    disabled={saving}
                    className="px-5 py-2.5 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-60"
                  >
                    <Save className="w-3.5 h-3.5" />
                    <span>{saving ? 'Saving...' : 'Save Shop & Printing Settings'}</span>
                  </button>
                </div>
              )}
            </form>

            {/* Full JSON Backup & Restore (Owner-only) */}
            {isOwner && (
              <section className="bg-white rounded-xl border border-slate-200 p-5 space-y-4">
                <div className="flex items-center gap-2 border-b border-slate-100 pb-3">
                  <DatabaseBackup className="w-4 h-4 text-slate-800" />
                  <h2 className="text-sm font-bold text-slate-900">Full Backup &amp; Restore (JSON)</h2>
                </div>
                <div className="p-3 rounded-lg bg-amber-50 border border-amber-200 flex items-start gap-2.5 text-amber-950">
                  <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                  <div className="text-[11px] leading-relaxed">
                    <span className="font-bold">Pre-Upgrade Backup Reminder:</span> Before installing an app update, download a full JSON backup below or confirm your latest OneDrive snapshot. Installer upgrades never wipe your local <code className="font-mono">userData</code> SQLite database, <code className="font-mono">.wal</code> journal, or OneDrive backups—schema updates run transactionally on first launch.
                  </div>
                </div>
                <p className="text-xs text-slate-600 leading-relaxed">
                  Exports a complete versioned snapshot with a SHA-256 checksum covering shop profile, logo, stores, policies, accounts, products, batches, sales, purchases, expenses, users, audit logs, and quota metadata. Empty or corrupted files are automatically blocked from restoring over live data.
                </p>
                <div className="flex flex-wrap items-center gap-3">
                  <button
                    type="button"
                    disabled={backupBusy}
                    onClick={handleDownloadBackup}
                    className="px-4 py-2 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-60"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>Download Backup (JSON)</span>
                  </button>
                  <label className="px-4 py-2 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer">
                    <Upload className="w-3.5 h-3.5" />
                    <span>Upload / Restore Backup (JSON)</span>
                    <input
                      type="file"
                      accept=".json,application/json"
                      disabled={backupBusy}
                      onChange={handlePickBackupFile}
                      className="hidden"
                    />
                  </label>
                </div>
              </section>
            )}

            {/* OneDrive Atomic Backup Folder & PC-Crash Restore (Owner-only) */}
            {isOwner && (
              <section className="bg-white rounded-xl border border-slate-200 p-5 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3">
                  <div className="flex items-center gap-2">
                    <FolderOpen className="w-4 h-4 text-emerald-700" />
                    <h2 className="text-sm font-bold text-slate-900">OneDrive Backup Folder &amp; Crash-Safe Restore</h2>
                  </div>
                  <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-slate-100 text-slate-700">
                    {(lastDesktopBackupAt || syncStatus?.lastOneDriveBackupAt)
                      ? `Last: ${(lastDesktopBackupAt || syncStatus?.lastOneDriveBackupAt || '').slice(0, 16).replace('T', ' ')}`
                      : 'No snapshot yet'}
                  </span>
                </div>
                <p className="text-xs text-slate-600 leading-relaxed">
                  Writes atomic JSON snapshots into <code className="px-1 py-0.5 bg-slate-100 rounded text-[11px]">&lt;OneDrive&gt;/AgriLedgerBackups/</code> to prevent live SQLite <code className="px-1 py-0.5 bg-slate-100 rounded text-[11px]">.wal</code> lock conflicts. Fresh empty installs are blocked from overwriting existing OneDrive backups.
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="text"
                    value={oneDriveDir}
                    onChange={(e) => setOneDriveDir(e.target.value)}
                    placeholder="e.g. C:\Users\Owner\OneDrive"
                    className="flex-1 min-w-[220px] px-3 py-2 border border-slate-300 rounded-lg text-xs font-mono"
                  />
                  <button
                    type="button"
                    disabled={odBusy}
                    onClick={handlePickOneDriveFolder}
                    className="px-3 py-2 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-xs font-semibold inline-flex items-center gap-1.5"
                  >
                    <FolderOpen className="w-3.5 h-3.5" />
                    <span>Pick Folder</span>
                  </button>
                  <button
                    type="button"
                    disabled={odBusy}
                    onClick={() => handleSaveOneDrivePath(oneDriveDir)}
                    className="px-3 py-2 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-xs font-semibold"
                  >
                    Save Path
                  </button>
                  <button
                    type="button"
                    disabled={odBusy}
                    onClick={handleWriteOneDriveBackup}
                    className="px-3.5 py-2 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-60"
                  >
                    <Save className="w-3.5 h-3.5" />
                    <span>Backup Now</span>
                  </button>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-3 p-3 rounded-lg bg-slate-50 border border-slate-200 text-xs">
                  <label className="inline-flex items-center gap-2 font-semibold text-slate-800 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={autoSaveEnabled}
                      onChange={(e) => handleSaveAutoBackupPrefs(e.target.checked, autoSaveIntervalMin)}
                      className="rounded border-slate-300 text-emerald-700"
                    />
                    <span>Auto-Save to OneDrive</span>
                  </label>
                  <div className="flex items-center gap-2">
                    <span className="text-[11px] text-slate-600 font-medium">Interval:</span>
                    <select
                      value={autoSaveIntervalMin}
                      onChange={(e) => handleSaveAutoBackupPrefs(autoSaveEnabled, Number(e.target.value))}
                      className="px-2.5 py-1 rounded-lg border border-slate-300 bg-white text-xs font-medium"
                    >
                      <option value={0}>Voucher / Day Close only</option>
                      <option value={5}>Every 5 min</option>
                      <option value={10}>Every 10 min</option>
                      <option value={15}>Every 15 min</option>
                      <option value={30}>Every 30 min</option>
                      <option value={60}>Every 60 min</option>
                    </select>
                  </div>
                </div>
                {oneDriveFiles.length > 0 && (
                  <div className="border border-slate-200 rounded-lg divide-y divide-slate-100 max-h-40 overflow-y-auto">
                    {oneDriveFiles.slice(0, 5).map((f) => (
                      <div key={f.name} className="px-3 py-2 flex items-center justify-between gap-2 text-xs">
                        <div className="min-w-0">
                          <div className="font-mono font-semibold text-slate-800 truncate">{f.name}</div>
                          <div className="text-[10px] text-slate-500">
                            {f.modifiedAt.slice(0, 16).replace('T', ' ')} · {Math.max(1, Math.round(f.sizeBytes / 1024))} KB
                          </div>
                        </div>
                        <button
                          type="button"
                          disabled={odBusy}
                          onClick={() => handleRestoreFromOneDrive(f.name)}
                          className="px-2.5 py-1 rounded border border-emerald-300 bg-emerald-50 hover:bg-emerald-100 text-emerald-800 text-[11px] font-semibold shrink-0"
                        >
                          Validate &amp; Restore
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            )}

            {/* Optional Cloud Backup (Rolling 6-Month Client Firebase) & License Mode */}
            {isOwner && (
              <section className="bg-white rounded-xl border border-slate-200 p-5 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 pb-3">
                  <div className="flex items-center gap-2">
                    {isClientFirebaseActive() ? (
                      <Cloud className="w-4 h-4 text-emerald-700" />
                    ) : (
                      <CloudOff className="w-4 h-4 text-slate-500" />
                    )}
                    <h2 className="text-sm font-bold text-slate-900">
                      {isClientFirebaseActive()
                        ? 'Rolling 6-Month Cloud Backup (BYOF Active)'
                        : 'Optional Cloud Backup & License Mode'}
                    </h2>
                    {(() => {
                      const rt = getRealtimeSyncStatus(licenseSession);
                      return (
                        <span
                          className={`px-2 py-0.5 rounded text-[10px] font-bold tracking-wide uppercase whitespace-nowrap ${
                            rt.live
                              ? 'bg-emerald-100 text-emerald-800 border border-emerald-200'
                              : 'bg-slate-100 text-slate-600 border border-slate-200'
                          }`}
                        >
                          {rt.modeLabel}
                        </span>
                      );
                    })()}
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={fbTesting}
                      onClick={handleTestFirebaseConnection}
                      className="px-3 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-800 inline-flex items-center gap-1.5 whitespace-nowrap disabled:opacity-50"
                    >
                      <RefreshCw className={`w-3.5 h-3.5 ${fbTesting ? 'animate-spin' : ''}`} />
                      <span>{fbTesting ? 'Testing...' : 'Test Connection'}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setSetupModalOpen(true)}
                      className="px-3 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-800 inline-flex items-center gap-1.5 whitespace-nowrap"
                    >
                      <KeyRound className="w-3.5 h-3.5" />
                      <span>{licenseSession?.mode === 'licensed' ? 'Manage License' : 'Connect License'}</span>
                    </button>
                  </div>
                </div>

                {fbTestResult && (
                  <div
                    className={`px-3 py-2 rounded-lg border text-xs font-medium ${
                      fbTestResult.ok
                        ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                        : 'bg-amber-50 border-amber-200 text-amber-900'
                    }`}
                  >
                    {fbTestResult.message}
                  </div>
                )}

                {clientAuthIssue && (
                  <div className="p-3 rounded-lg border border-amber-300 bg-amber-50 text-amber-950 space-y-2 text-xs">
                    <div className="font-semibold">
                      Client Firebase Auth Required — Local/offline billing &amp; OneDrive snapshots remain active
                    </div>
                    <p className="text-[11px] leading-relaxed text-amber-900">
                      {clientAuthIssue.message}
                    </p>
                    {clientAuthIssue.uid && (
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-[11px] font-semibold">UID:</span>
                        <code className="px-2 py-0.5 rounded bg-white border border-amber-200 font-mono text-[11px] break-all">
                          {clientAuthIssue.uid}
                        </code>
                        <button
                          type="button"
                          onClick={() => void copyHelper(clientAuthIssue.uid!, 'uid')}
                          className="px-2 py-0.5 rounded border border-amber-300 bg-white hover:bg-amber-100 text-[11px] font-semibold inline-flex items-center gap-1"
                        >
                          <Copy className="w-3 h-3" />
                          <span>{copiedField === 'uid' ? 'Copied' : 'Copy UID'}</span>
                        </button>
                      </div>
                    )}
                    {clientAuthIssue.memberPath && (
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-[11px] font-semibold">Console Path:</span>
                        <code className="px-2 py-0.5 rounded bg-white border border-amber-200 font-mono text-[11px] break-all">
                          {clientAuthIssue.memberPath}
                        </code>
                        <button
                          type="button"
                          onClick={() => void copyHelper(clientAuthIssue.memberPath!, 'path')}
                          className="px-2 py-0.5 rounded border border-amber-300 bg-white hover:bg-amber-100 text-[11px] font-semibold inline-flex items-center gap-1"
                        >
                          <Copy className="w-3 h-3" />
                          <span>{copiedField === 'path' ? 'Copied' : 'Copy Path'}</span>
                        </button>
                      </div>
                    )}
                    {clientAuthIssue.uid && clientAuthIssue.memberPath && (
                      <div className="text-[11px] text-amber-900">
                        Required fields:{' '}
                        <code className="font-mono bg-white px-1.5 py-0.5 rounded border border-amber-200">
                          {`{ uid: "${clientAuthIssue.uid}", role: "Owner", isActive: true }`}
                        </code>
                      </div>
                    )}
                  </div>
                )}

                {lastSyncErr && (
                  <div className="p-3 rounded-lg border border-rose-200 bg-rose-50 text-rose-950 space-y-1 text-xs">
                    <div className="font-semibold">
                      Last Sync Error ({lastSyncErr.op.toUpperCase()} · {lastSyncErr.collection} · {lastSyncErr.code})
                    </div>
                    <p className="text-[11px] font-mono break-all text-rose-900">
                      {lastSyncErr.message}
                    </p>
                    <div className="text-[10px] text-rose-800 font-mono break-all">
                      shopId: {lastSyncErr.shopId || '—'} · uid: {lastSyncErr.uid || 'unsigned'} · {lastSyncErr.ts.slice(0, 19).replace('T', ' ')}
                    </div>
                  </div>
                )}

                {isClientFirebaseActive() ? (
                  <div className="space-y-3 text-xs">
                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                      <div className="p-3 rounded-lg bg-slate-50 border border-slate-200">
                        <div className="text-[11px] text-slate-500">Client Project</div>
                        <div className="font-mono font-semibold text-slate-900 mt-0.5 truncate">
                          {getActiveClientProjectId() || licenseSession?.clientConfig?.projectId || 'Connected'}
                        </div>
                      </div>
                      <div className="p-3 rounded-lg bg-slate-50 border border-slate-200">
                        <div className="text-[11px] text-slate-500">Normalized Shop ID</div>
                        <div className="font-mono font-semibold text-slate-900 mt-0.5 truncate">
                          {resolveCanonicalSyncShopId(licenseSession) ||
                            normalizeTenantShopId(syncStatus?.shopId, licenseSession?.licenseKey) ||
                            '—'}
                        </div>
                      </div>
                      <div className="p-3 rounded-lg bg-slate-50 border border-slate-200">
                        <div className="text-[11px] text-slate-500 flex items-center justify-between gap-1">
                          <span>Client Auth UID</span>
                          {clientUid && (
                            <button
                              type="button"
                              onClick={() => void copyHelper(clientUid, 'uid')}
                              className="text-[10px] font-semibold text-emerald-700 hover:underline"
                            >
                              {copiedField === 'uid' ? 'Copied' : 'Copy'}
                            </button>
                          )}
                        </div>
                        <div className="font-mono font-semibold text-slate-900 mt-0.5 truncate" title={clientUid || ''}>
                          {clientUid || 'Not signed in'}
                        </div>
                      </div>
                      <div className="p-3 rounded-lg bg-slate-50 border border-slate-200">
                        <div className="text-[11px] text-slate-500">Last Cloud Sync</div>
                        <div className="font-mono font-semibold text-slate-900 mt-0.5 tabular-nums">
                          {(syncStatus?.lastFirebaseSyncAt || localCloudPrefs.lastFirebaseSyncAt)
                            ? (syncStatus?.lastFirebaseSyncAt || localCloudPrefs.lastFirebaseSyncAt || '')
                                .slice(0, 16)
                                .replace('T', ' ')
                            : 'Never'}
                        </div>
                      </div>
                    </div>

                    {(() => {
                      const cloudSyncEnabled = Boolean(
                        syncStatus?.firebaseEnabled ??
                          localCloudPrefs.firebaseEnabled ??
                          licenseSession?.cloudSyncEnabled
                      );
                      const canSyncNow = cloudSyncEnabled && isClientFirebaseActive();
                      return (
                        <div className="flex flex-wrap items-center justify-between gap-3 p-3 rounded-lg bg-slate-50 border border-slate-200">
                          <label className="inline-flex items-center gap-2 font-semibold text-slate-800 cursor-pointer">
                            <input
                              type="checkbox"
                              disabled={cloudBusy}
                              checked={cloudSyncEnabled}
                              onChange={(e) => handleToggleCloudSync(e.target.checked)}
                              className="rounded border-slate-300 text-emerald-700"
                            />
                            <span>Enable Rolling 6-Month Cloud Backup</span>
                          </label>
                          <div className="flex items-center gap-3">
                            <span className="text-[11px] text-slate-500 font-mono tabular-nums">
                              Cutoff: {syncStatus?.cutoffDate || localCloudPrefs.cutoffDate || clientCutoffFallback}
                            </span>
                            <button
                              type="button"
                              disabled={cloudBusy || !canSyncNow}
                              onClick={handleSyncAndPruneCloud}
                              className="px-3.5 py-1.5 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-50"
                            >
                              <RefreshCw className={`w-3.5 h-3.5 ${cloudBusy ? 'animate-spin' : ''}`} />
                              <span>{cloudBusy ? 'Syncing...' : 'Sync & Prune Now'}</span>
                            </button>
                          </div>
                        </div>
                      );
                    })()}

                    <p className="text-[11px] text-slate-500 leading-relaxed">
                      {getRealtimeSyncStatus(licenseSession).retentionNote} Collections:{' '}
                      <code className="font-mono">{BIDIRECTIONAL_COLLECTIONS.join(', ')}</code>.
                      {' '}Cloud backup syncs only the last 6 months plus compact <code className="font-mono">account_carryover_checkpoints</code> and prunes older cloud snapshots one-way. Local SQLite/IndexedDB history is never deleted, and manual JSON export always includes 100% full history.
                    </p>
                  </div>
                ) : (
                  <p className="text-xs text-slate-600 leading-relaxed">
                    {getRealtimeSyncStatus(licenseSession).retentionNote} All POS, FEFO, Khata, Ledger, and receipts stay on this device in local storage/SQLite.
                    {syncStatus ? ` Local records: ${syncStatus.localTotalTransactions} tx · ${syncStatus.localTotalExpenses} expenses.` : ''}
                    {' '}Activate a license with a BYOF Firebase config to enable optional rolling 6-month cloud backup.
                  </p>
                )}
              </section>
            )}

            {/* App Updates (Electron Auto-Updater & Optional Android APK Check) */}
            {isOwner && (
              <section className="bg-white rounded-xl border border-slate-200 p-5 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3">
                  <div className="flex items-center gap-2">
                    <Download className="w-4 h-4 text-emerald-700" />
                    <h2 className="text-sm font-bold text-slate-900">App Updates (v{APP_VERSION})</h2>
                  </div>
                  <button
                    type="button"
                    disabled={updateCheckBusy}
                    onClick={() => void handleCheckAppUpdate()}
                    className="px-3 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-800 inline-flex items-center gap-1.5 disabled:opacity-50"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${updateCheckBusy ? 'animate-spin' : ''}`} />
                    <span>{updateCheckBusy ? 'Checking...' : 'Check for Update'}</span>
                  </button>
                </div>

                {!isElectronDesktop() && (
                  <div className="space-y-1">
                    <label className="block text-[11px] font-semibold text-slate-600">
                      Optional APK Release Manifest URL (HTTPS JSON)
                    </label>
                    <input
                      type="url"
                      value={updateManifestUrl}
                      onChange={(e) => setUpdateManifestUrl(e.target.value)}
                      placeholder="https://example.com/grafino-release.json"
                      className="w-full px-3 py-1.5 border border-slate-300 rounded-lg text-xs font-mono"
                    />
                  </div>
                )}

                {updateCheckResult && (
                  <div
                    className={`p-3 rounded-lg border text-xs flex flex-wrap items-center justify-between gap-2 ${
                      updateCheckResult.state === 'available'
                        ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                        : updateCheckResult.state === 'error'
                        ? 'bg-amber-50 border-amber-200 text-amber-900'
                        : 'bg-slate-50 border-slate-200 text-slate-700'
                    }`}
                  >
                    <span>{updateCheckResult.message}</span>
                    {updateCheckResult.state === 'available' &&
                      updateCheckResult.downloadUrl &&
                      isSafeHttpsUrl(updateCheckResult.downloadUrl) && (
                        <a
                          href={updateCheckResult.downloadUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="px-2.5 py-1 rounded-md bg-emerald-700 hover:bg-emerald-800 text-white text-[11px] font-semibold"
                        >
                          Download APK
                        </a>
                      )}
                  </div>
                )}

                <p className="text-[11px] text-slate-500">
                  Update checks are non-blocking and never interrupt POS, FEFO, or Khata. On Windows desktop, auto-update runs strictly in packaged builds.
                </p>
              </section>
            )}

            {setupModalOpen && (
              <TerminalSetupScreen
                variant="modal"
                shopName={name}
                onClose={() => setSetupModalOpen(false)}
                onComplete={async (nextSession) => {
                  setLicenseSession(nextSession);
                  setSetupModalOpen(false);
                  if (nextSession.mode === 'licensed' && nextSession.cloudSyncEnabled && isClientFirebaseActive()) {
                    await updateSyncConfigApi({
                      firebaseEnabled: true,
                      shopId: nextSession.shopId,
                    }).catch(() => {});
                  } else if (nextSession.mode === 'local_only') {
                    await updateSyncConfigApi({ firebaseEnabled: false }).catch(() => {});
                  }
                  await load();
                  onNotify(
                    nextSession.mode === 'licensed'
                      ? `License active: ${nextSession.shopName || nextSession.licenseKey}`
                      : 'Running in Local-Only Mode.'
                  );
                }}
              />
            )}
          </>
        )}
      </div>

      {/* Backup Validation & Restore Mode Confirmation Modal */}
      <Modal
        open={restoreModalOpen && Boolean(backupPreview)}
        title="Validate & Restore Backup Snapshot"
        onClose={() => setRestoreModalOpen(false)}
        maxWidthClass="max-w-lg"
        footer={
          <>
            <button
              type="button"
              onClick={() => setRestoreModalOpen(false)}
              className="px-3.5 py-1.5 rounded-lg border border-slate-200 text-xs font-medium"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={backupBusy || !backupPreview?.valid}
              onClick={handleConfirmRestore}
              className={`px-4 py-1.5 rounded-lg text-white text-xs font-semibold disabled:opacity-50 ${
                restoreMode === 'replace'
                  ? 'bg-rose-700 hover:bg-rose-800'
                  : 'bg-emerald-700 hover:bg-emerald-800'
              }`}
            >
              {backupBusy
                ? 'Restoring...'
                : restoreMode === 'replace'
                ? 'Replace All & Restore'
                : 'Merge New Records'}
            </button>
          </>
        }
      >
        {backupPreview && (
          <div className="space-y-4 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2 p-3 rounded-lg bg-slate-50 border border-slate-200">
              <div>
                <div className="font-bold text-slate-900">
                  Schema v{backupPreview.schemaVersion} · {backupPreview.versionLabel || 'Snapshot'}
                </div>
                <div className="text-[11px] text-slate-500">
                  Exported: {backupPreview.exportedAt || 'Unknown'}
                </div>
              </div>
              {backupPreview.checksumValid === true ? (
                <span className="inline-flex items-center gap-1 text-emerald-700 font-semibold">
                  <CheckCircle2 className="w-4 h-4" />
                  <span>Checksum Valid</span>
                </span>
              ) : backupPreview.checksumValid === false ? (
                <span className="inline-flex items-center gap-1 text-rose-700 font-semibold">
                  <AlertTriangle className="w-4 h-4" />
                  <span>Checksum Mismatch</span>
                </span>
              ) : (
                <span className="text-amber-700 font-semibold">Legacy (no checksum)</span>
              )}
            </div>

            <div className="grid grid-cols-3 gap-2 text-center">
              {[
                ['Accounts', backupPreview.counts.accounts],
                ['Products', backupPreview.counts.products],
                ['Batches', backupPreview.counts.batches],
                ['Transactions', backupPreview.counts.transactions],
                ['Expenses', backupPreview.counts.expenses],
                ['Stores', backupPreview.counts.stores],
                ['Policies', backupPreview.counts.policies],
                ['Users', backupPreview.counts.users],
                ['Audit Logs', backupPreview.counts.auditLogs],
              ].map(([label, val]) => (
                <div key={String(label)} className="p-2 rounded-lg border border-slate-200 bg-white">
                  <div className="text-[10px] text-slate-500">{label}</div>
                  <div className="font-bold text-slate-900 tabular-nums">{val}</div>
                </div>
              ))}
            </div>

            {backupPreview.warnings.length > 0 && (
              <div
                className={`p-3 rounded-lg border space-y-1 ${
                  backupPreview.valid
                    ? 'bg-amber-50 border-amber-200 text-amber-900'
                    : 'bg-rose-50 border-rose-200 text-rose-900'
                }`}
              >
                {!backupPreview.valid && (
                  <div className="text-[11px] font-bold flex items-center gap-1.5">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                    <span>Restore Blocked — Live Data Protected</span>
                  </div>
                )}
                {backupPreview.warnings.map((w, i) => (
                  <div key={i} className="text-[11px]">• {w}</div>
                ))}
              </div>
            )}

            {backupPreview.valid && (
              <div className="space-y-2">
                <div className="font-semibold text-slate-800">Choose Restore Mode</div>
                <label className="flex items-start gap-2.5 p-2.5 rounded-lg border border-slate-200 cursor-pointer hover:bg-slate-50">
                  <input
                    type="radio"
                    name="restoreMode"
                    checked={restoreMode === 'replace'}
                    onChange={() => setRestoreMode('replace')}
                    className="mt-0.5 text-rose-700"
                  />
                  <div>
                    <div className="font-semibold text-slate-900">Replace All Live Data</div>
                    <div className="text-[11px] text-slate-500">
                      Replaces shop transactions, products, batches, accounts, and expenses with this snapshot.
                    </div>
                  </div>
                </label>
                <label className="flex items-start gap-2.5 p-2.5 rounded-lg border border-slate-200 cursor-pointer hover:bg-slate-50">
                  <input
                    type="radio"
                    name="restoreMode"
                    checked={restoreMode === 'merge'}
                    onChange={() => setRestoreMode('merge')}
                    className="mt-0.5 text-emerald-700"
                  />
                  <div>
                    <div className="font-semibold text-slate-900">Merge (Keep Existing + Add Missing)</div>
                    <div className="text-[11px] text-slate-500">
                      Adds new records without deleting current shop history or quota settings.
                    </div>
                  </div>
                </label>
              </div>
            )}
          </div>
        )}
      </Modal>

      {/* Subtle branding line */}
      <footer className="py-4 px-5 text-center border-t border-slate-200 bg-white shrink-0">
        <BrandingFooter onActivate={onOpenSupport} className="text-slate-400" />
      </footer>
    </div>
  );
}
