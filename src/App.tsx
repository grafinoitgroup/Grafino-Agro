/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useCallback, useEffect, useState } from 'react';
import { MessageCircle } from 'lucide-react';
import { Drawer, type ViewId } from './components/Drawer.tsx';
import { LoginScreen } from './components/LoginScreen.tsx';
import { PinLoginModal } from './components/PinLoginModal.tsx';
import { PosScreen } from './components/PosScreen.tsx';
import { OwnerDashboard } from './components/OwnerDashboard.tsx';
import { KhataView } from './components/KhataView.tsx';
import { InventoryView } from './components/InventoryView.tsx';
import { LedgerView } from './components/LedgerView.tsx';
import { ExpenseView } from './components/ExpenseView.tsx';
import { GrafinoAiDrawer } from './components/GrafinoAiDrawer.tsx';
import { AccountsView } from './components/AccountsView.tsx';
import { UsersView } from './components/UsersView.tsx';
import { AuditView } from './components/AuditView.tsx';
import { SettingsView } from './components/SettingsView.tsx';
import { SupportAccessGate } from './components/SupportAccessGate.tsx';
import { SuperAdminView } from './components/SuperAdminView.tsx';
import { TerminalSetupScreen } from './components/TerminalSetupScreen.tsx';
import { UpdateBanner } from './components/UpdateBanner.tsx';
import { LicenseAdminForm, LicenseGateScreen } from './components/LicenseGateScreen.tsx';
import { Modal } from './components/ui/Modal.tsx';
import { OfflineStatusBanner } from './components/ui/OfflineStatusBanner.tsx';
import { ToastHost, type ToastItem } from './components/ui/ToastHost.tsx';
import {
  ApiClientError,
  deleteHoldOrder,
  exportBackupJson,
  fetchBootstrap,
  fetchCurrentUser,
  fetchFirebaseRetentionBundle,
  fetchPublicCatalog,
  formatApiDiagnostic,
  loginWithPin,
  logoutSession,
  postCreateAccount,
  postCreateProduct,
  postHoldOrder,
  postInvoice,
  postReturnSupplier,
  postReverseVoucher,
  postVoucherPayment,
  reportFirebaseSyncResult,
  scheduleAutoOneDriveBackup,
  isOfflineOrStaticHostError,
  isStaticNoApiHost,
  resetStaticNoApiHost,
  restoreBackupJson,
} from './lib/api.ts';
import {
  APP_VERSION,
  type AppUpdateStatus,
  isSafeHttpsUrl,
} from './lib/appUpdater.ts';
import { isNativePlatform, registerAndroidBackButton } from './lib/capacitor.ts';
import { isClientFirebaseActive, syncAndPruneFirebaseRetention } from './lib/firebase.ts';
import { buildWhatsAppUrl } from './lib/format.ts';
import type { Lang } from './lib/i18n.ts';
import {
  cacheAuthenticatedStaffPin,
  clearOfflineAuthSession,
  getCachedRoleCards,
  provisionInitialOwnerLocally,
  readOfflineAuthSession,
  saveOfflineAuthSession,
  verifyOfflinePinLogin,
} from './lib/offlineAuth.ts';
import { clearClientCacheAndReload, clearSyncQueue } from './lib/offlineDb.ts';
import {
  buildClientRetentionBundleFromMirror,
  mirrorLocalSnapshotToRealtime,
  normalizeSyncedAccount,
  normalizeSyncedBatch,
  normalizeSyncedProduct,
  normalizeSyncedTransaction,
  readAllRealtimeCollections,
  saveLocalCloudSyncPrefs,
  startRealtimeClientSync,
  type RealtimeCollectionName,
} from './lib/realtimeSync.ts';
import {
  bootstrapClientFirebaseFromSession,
  hasValidActiveLicense,
  HEARTBEAT_INTERVAL_MS,
  mergeLicenseWithRemoteSession,
  readLicenseSession,
  readLocalLicense,
  saveLocalLicense,
  verifyLicenseHeartbeat,
} from './lib/license.ts';
import type {
  Account,
  AuditLog,
  Batch,
  CartItem,
  CreditOverrideLog,
  HeldOrder,
  LicenseSession,
  LicenseState,
  Policy,
  Product,
  SafeUser,
  ShopSettings,
  StockMovement,
  Store,
  Transaction,
  UserRole,
} from './types/domain.ts';

interface RoleCard {
  id: string;
  username: string;
  name: string;
  role: UserRole;
}

export default function App() {
  const [view, setView] = useState<ViewId>('pos');
  const [lang, setLang] = useState<Lang>('en');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [pinModalOpen, setPinModalOpen] = useState(false);
  const [supportGateOpen, setSupportGateOpen] = useState(false);
  const [superAdminOpen, setSuperAdminOpen] = useState(false);
  const [licenseModalOpen, setLicenseModalOpen] = useState(false);
  const [aiDrawerOpen, setAiDrawerOpen] = useState(false);
  const [license, setLicense] = useState<LicenseState | null>(() => readLocalLicense());
  const [licenseSession, setLicenseSession] = useState<LicenseSession | null>(() => readLicenseSession());
  const [terminalVerified, setTerminalVerified] = useState<boolean>(() =>
    hasValidActiveLicense(readLicenseSession())
  );
  const [showTerminalSetup, setShowTerminalSetup] = useState(false);
  const [clientFirebaseReady, setClientFirebaseReady] = useState<boolean>(() => isClientFirebaseActive());
  const [updateStatus, setUpdateStatus] = useState<AppUpdateStatus | null>(null);

  // Navigation context
  const [khataInitPartyType, setKhataInitPartyType] = useState<'Customer' | 'Supplier'>('Customer');
  const [inventoryTab, setInventoryTab] = useState<'stock' | 'purchase' | 'alerts' | 'stores' | 'movements'>('stock');
  const [ledgerInitAccId, setLedgerInitAccId] = useState<string>('');
  const [ledgerInitFrom, setLedgerInitFrom] = useState<string>('2026-01-01');
  const [ledgerInitTo, setLedgerInitTo] = useState<string>('2026-12-31');

  // App state loaded strictly from server (or IndexedDB catalog cache offline)
  const [bootLoading, setBootLoading] = useState(true);
  const [authChecking, setAuthChecking] = useState(true);
  const [bootError, setBootError] = useState('');
  const [startupDiagnostic, setStartupDiagnostic] = useState('');
  const [offlineBannerDismissed, setOfflineBannerDismissed] = useState(false);
  const [retryingBoot, setRetryingBoot] = useState(false);
  const [clearingCache, setClearingCache] = useState(false);
  const [fromCache, setFromCache] = useState(false);
  const [isOnline, setIsOnline] = useState(typeof navigator !== 'undefined' ? navigator.onLine : true);

  const [shop, setShop] = useState<Omit<ShopSettings, 'seq'>>({
    name: 'Kisan Shop',
    company: 'Grafino Agro',
    city: 'Haroonabad',
    workingDate: '2026-12-29',
  });
  const [user, setUser] = useState<SafeUser | null>(null);
  const [roleCards, setRoleCards] = useState<RoleCard[]>([]);
  const [stores, setStores] = useState<Store[]>([]);
  const [categories, setCategories] = useState<string[]>([]);
  const [areas, setAreas] = useState<string[]>([]);
  const [policies, setPolicies] = useState<Policy[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [batches, setBatches] = useState<Batch[]>([]);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [heldOrders, setHeldOrders] = useState<HeldOrder[]>([]);
  const [, setTransactions] = useState<Transaction[]>([]);
  const [auditLogs, setAuditLogs] = useState<AuditLog[]>([]);
  const [creditOverrides, setCreditOverrides] = useState<CreditOverrideLog[]>([]);
  const [stockMovements, setStockMovements] = useState<StockMovement[]>([]);
  const [canSeePurchaseRates, setCanSeePurchaseRates] = useState(false);

  // WhatsApp manual 1-click modal
  const [waModal, setWaModal] = useState<{ open: boolean; title: string; message: string; url: string }>({
    open: false,
    title: 'WhatsApp 1-Click Ready',
    message: '',
    url: 'https://wa.me/',
  });

  // Toasts
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const notify = useCallback((message: string, tone: ToastItem['tone'] = 'success') => {
    const id = Date.now() + Math.floor(Math.random() * 1000);
    setToasts((prev) => [...prev, { id, message, tone }]);
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 3200);
  }, []);

  const loadPublic = useCallback(async (isRetry = false) => {
    if (isRetry) {
      setRetryingBoot(true);
      resetStaticNoApiHost();
    } else {
      setBootLoading(true);
    }
    try {
      // Never block native Capacitor APK or static/offline hosts with valid cached license on /api/*
      const cachedLicense = readLicenseSession();
      if (cachedLicense) setLicenseSession(cachedLicense);
      const validCachedLicense = hasValidActiveLicense(cachedLicense);

      if (isNativePlatform() || isStaticNoApiHost()) {
        setFromCache(true);
        setBootError('');
        setStartupDiagnostic('');
        try {
          const { data } = await fetchPublicCatalog();
          if (data?.shop) setShop(data.shop);
          setStores(Array.isArray(data?.stores) ? data.stores : []);
          setCategories(Array.isArray(data?.categories) ? data.categories : []);
          setAreas(Array.isArray(data?.areas) ? data.areas : []);
          setPolicies(Array.isArray(data?.policies) ? data.policies : []);
          setProducts(Array.isArray(data?.products) ? data.products : []);
          setBatches(Array.isArray(data?.batches) ? data.batches : []);
          setRoleCards(Array.isArray(data?.roleCards) ? data.roleCards : []);
          if (data?.license) setLicense(saveLocalLicense(data.license));
        } catch {
          // Static/APK mode with no cached catalog yet stays silent (zero blocking banner)
        }
        setBootLoading(false);
        setRetryingBoot(false);
        return;
      }

      const { data, fromCache: cached } = await fetchPublicCatalog();
      if (data?.shop) setShop(data.shop);
      setStores(Array.isArray(data?.stores) ? data.stores : []);
      setCategories(Array.isArray(data?.categories) ? data.categories : []);
      setAreas(Array.isArray(data?.areas) ? data.areas : []);
      setPolicies(Array.isArray(data?.policies) ? data.policies : []);
      setProducts(Array.isArray(data?.products) ? data.products : []);
      setBatches(Array.isArray(data?.batches) ? data.batches : []);
      setRoleCards(Array.isArray(data?.roleCards) ? data.roleCards : []);
      if (data?.license) setLicense(saveLocalLicense(data.license));
      setFromCache(cached);
      if (cached && !validCachedLicense && !isStaticNoApiHost()) {
        setBootError('Server unreachable. Showing cached catalog in offline mode.');
        setStartupDiagnostic('GET /api/catalog/public · OFFLINE — Served from IndexedDB cache.');
        setOfflineBannerDismissed(false);
      } else {
        setBootError('');
        setStartupDiagnostic('');
      }
    } catch {
      // Offline / static host (404/405/200-HTML): never block startup or show noisy banners
      setFromCache(true);
      const cached = readLicenseSession();
      if (cached) setLicenseSession(cached);
      setBootError('');
      setStartupDiagnostic('');
    } finally {
      setBootLoading(false);
      setRetryingBoot(false);
    }
  }, []);

  const handleClearCacheAndReload = useCallback(async () => {
    setClearingCache(true);
    try {
      await clearClientCacheAndReload({ resetLicenseAuth: isNativePlatform() });
    } catch {
      setClearingCache(false);
    }
  }, []);

  const refreshAuthenticated = useCallback(async () => {
    const data = await fetchBootstrap();
    setShop(data.shop);
    setUser(data.user);
    setStores(data.stores || []);
    setCategories(data.categories);
    setAreas(data.areas);
    setPolicies(data.policies);
    setProducts(data.products);
    setBatches(data.batches);
    setAccounts(data.accounts);
    setHeldOrders(data.heldOrders);
    setTransactions(data.transactions);
    setAuditLogs(data.auditLogs);
    setCreditOverrides(data.creditOverrides || []);
    setStockMovements(data.stockMovements);
    setRoleCards(data.roleCards);
    if (data.license) setLicense(saveLocalLicense(data.license));
    setCanSeePurchaseRates(data.canSeePurchaseRates);
    setFromCache(false);

    const activeShopId = readLicenseSession()?.shopId?.trim();
    if (activeShopId) {
      void mirrorLocalSnapshotToRealtime(activeShopId, {
        accounts: (data.accounts || []).map((a) => ({ id: a.id, data: a as unknown as Record<string, unknown> })),
        products: (data.products || []).map((p) => ({ id: p.id, data: p as unknown as Record<string, unknown> })),
        batches: (data.batches || []).map((b) => ({ id: b.id, data: b as unknown as Record<string, unknown> })),
        transactions: (data.transactions || []).map((t) => ({ id: t.id, data: t as unknown as Record<string, unknown> })),
        shop_settings: [{ id: 'primary', data: data.shop as unknown as Record<string, unknown> }],
      });
    }

    // Enforce route guard immediately if user lacks permission for active view
    setView((curr) => {
      if (curr === 'dashboard' && !(data.user.role === 'Owner' && data.user.perms.dashboard)) return 'pos';
      if (
        curr === 'khata' &&
        !(
          data.user.role === 'Owner' ||
          data.user.perms.customer_khata ||
          data.user.perms.supplier_khata ||
          data.user.perms.trial ||
          data.user.perms.ledger
        )
      ) {
        return 'pos';
      }
      if (curr === 'inventory' && !data.user.perms.inventory) return 'pos';
      if (curr === 'ledger' && !data.user.perms.ledger) return 'pos';
      if (curr === 'expense' && !(data.user.role === 'Owner' || data.user.perms.expenses)) return 'pos';
      if (curr === 'accounts' && !data.user.perms.accounts) return 'pos';
      if (curr === 'users' && !(data.user.role === 'Owner' || data.user.perms.users_admin)) return 'pos';
      if (curr === 'audit' && !(data.user.perms.audit || data.user.perms.audit_log || data.user.role === 'Owner')) {
        return 'pos';
      }
      if (curr === 'pos' && !data.user.perms.pos && data.user.perms.inventory) return 'inventory';
      return curr;
    });
  }, []);

  useEffect(() => {
    let active = true;
    async function init() {
      await Promise.all([loadPublic(), clearSyncQueue()]);
      if (!active) return;
      const restoreOfflineUserIfLicensed = () => {
        if (!hasValidActiveLicense(readLicenseSession())) return false;
        const cachedUser = readOfflineAuthSession();
        if (cachedUser) {
          setUser(cachedUser);
          setFromCache(true);
          return true;
        }
        return false;
      };
      if (isStaticNoApiHost()) {
        restoreOfflineUserIfLicensed();
        setAuthChecking(false);
        return;
      }
      try {
        const existingUser = await fetchCurrentUser();
        if (!active) return;
        if (existingUser) {
          await refreshAuthenticated();
        } else if (isStaticNoApiHost()) {
          restoreOfflineUserIfLicensed();
        } else {
          // Live server explicitly returned no valid session (401/403)
          clearOfflineAuthSession();
        }
      } catch (err) {
        if (active && isOfflineOrStaticHostError(err)) {
          restoreOfflineUserIfLicensed();
        }
      } finally {
        if (active) setAuthChecking(false);
      }
    }
    init();
    return () => {
      active = false;
    };
  }, [loadPublic, refreshAuthenticated]);

  // Track browser connectivity silently (no background sync or retry queue)
  useEffect(() => {
    const onOnline = () => setIsOnline(true);
    const onOffline = () => setIsOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);

  // Provision initial Owner offline credential safely when licenseSession carries one
  useEffect(() => {
    if (licenseSession?.initialOwner) {
      provisionInitialOwnerLocally(licenseSession.initialOwner);
    }
  }, [licenseSession?.initialOwner]);

  // Restore dynamic Client Firebase from cached session & run 30-min offline-safe heartbeat
  useEffect(() => {
    let active = true;
    const runCheck = async (force = false) => {
      try {
        const res = await verifyLicenseHeartbeat(force);
        if (active) {
          setLicenseSession(res.session);
          setTerminalVerified(hasValidActiveLicense(res.session));
        }
      } catch {
        // Offline-first: never block POS if network/Firebase fails
      }
    };

    void bootstrapClientFirebaseFromSession().then((s) => {
      if (active) {
        if (s) {
          setLicenseSession(s);
          setTerminalVerified(hasValidActiveLicense(s));
        }
        setClientFirebaseReady(isClientFirebaseActive());
      }
      void runCheck(false);
    });

    const onClientFirebaseReady = () => {
      if (active) setClientFirebaseReady(isClientFirebaseActive());
    };
    window.addEventListener('grafino:client-firebase-ready', onClientFirebaseReady);

    const intervalId = window.setInterval(() => {
      void runCheck(true);
    }, HEARTBEAT_INTERVAL_MS);

    const onOnlineVerify = () => {
      void runCheck(false);
    };
    window.addEventListener('online', onOnlineVerify);

    return () => {
      active = false;
      window.clearInterval(intervalId);
      window.removeEventListener('online', onOnlineVerify);
      window.removeEventListener('grafino:client-firebase-ready', onClientFirebaseReady);
    };
  }, []);

  // Optional background rolling 6-month cloud backup when Client Firebase is active & enabled
  useEffect(() => {
    if (
      !user ||
      user.role !== 'Owner' ||
      !licenseSession ||
      licenseSession.mode !== 'licensed' ||
      !licenseSession.cloudSyncEnabled
    ) {
      return;
    }

    let running = false;
    const runCloudBackup = async () => {
      if (running || !isClientFirebaseActive() || (typeof navigator !== 'undefined' && !navigator.onLine)) {
        return;
      }
      running = true;
      try {
        let usedClientBundle = isStaticNoApiHost();
        let bundle: Awaited<ReturnType<typeof fetchFirebaseRetentionBundle>>;
        if (usedClientBundle) {
          bundle = await buildClientRetentionBundleFromMirror(licenseSession);
        } else {
          try {
            bundle = await fetchFirebaseRetentionBundle();
          } catch (err) {
            if (!isOfflineOrStaticHostError(err)) throw err;
            usedClientBundle = true;
            bundle = await buildClientRetentionBundleFromMirror(licenseSession);
          }
        }
        const result = await syncAndPruneFirebaseRetention(true, bundle);
        saveLocalCloudSyncPrefs({
          firebaseEnabled: true,
          cutoffDate: bundle.cutoffDate,
          lastFirebaseSyncAt: result.syncedAt,
          lastPrunedAt: result.prunedAt,
        });
        if (!usedClientBundle && !isStaticNoApiHost()) {
          await reportFirebaseSyncResult({
            pushedTransactions: result.pushedTransactions,
            pushedExpenses: result.pushedExpenses,
            pushedCheckpoints: result.pushedCheckpoints,
            prunedCloudTransactions: result.prunedCloudTransactions,
            prunedCloudExpenses: result.prunedCloudExpenses,
            estimatedCloudBytes: result.estimatedCloudBytes,
            cutoffDate: bundle.cutoffDate,
          }).catch(() => {});
        }
      } catch {
        // Never interrupt POS or local SQLite operations
      } finally {
        running = false;
      }
    };

    const timer = window.setInterval(runCloudBackup, 30 * 60 * 1000);
    return () => window.clearInterval(timer);
  }, [user, licenseSession]);

  // Hidden keyboard shortcuts:
  //   Ctrl+Shift+L -> PIN-guarded local License Admin modal
  //   Ctrl+Shift+M -> Master Auth & Super Admin UID gated License Registry Console
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.shiftKey && (e.key === 'L' || e.key === 'l')) {
        e.preventDefault();
        setLicenseModalOpen(true);
      } else if (e.ctrlKey && e.shiftKey && (e.key === 'M' || e.key === 'm')) {
        e.preventDefault();
        setSuperAdminOpen(true);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // Optional periodic atomic OneDrive snapshot in desktop mode (local-only, no Firebase)
  useEffect(() => {
    if (!user || !window.grafinoDesktop?.getBackupConfig || !window.grafinoDesktop?.writeAutoOneDriveBackup) return;
    let timer: number | null = null;
    let active = true;

    const configureTimer = async () => {
      if (timer !== null) {
        window.clearInterval(timer);
        timer = null;
      }
      try {
        const cfg = await window.grafinoDesktop?.getBackupConfig?.();
        if (!active || !cfg?.autoSaveEnabled || !cfg.oneDriveBackupDir) return;
        const mins = Number(cfg.autoSaveIntervalMin || 0);
        if (mins > 0) {
          timer = window.setInterval(() => scheduleAutoOneDriveBackup('interval'), mins * 60_000);
        }
      } catch {
        // Ignore unavailable desktop backup config
      }
    };

    configureTimer();
    window.addEventListener('grafino:backup-config-changed', configureTimer);
    return () => {
      active = false;
      if (timer !== null) window.clearInterval(timer);
      window.removeEventListener('grafino:backup-config-changed', configureTimer);
    };
  }, [user]);

  const openWhatsAppModal = useCallback((phone: string | undefined, message: string, title = 'WhatsApp 1-Click Ready') => {
    navigator.clipboard?.writeText(message).catch(() => {});
    setWaModal({
      open: true,
      title,
      message,
      url: buildWhatsAppUrl(phone, message),
    });
  }, []);

  // Android hardware back-button handling (Capacitor)
  useEffect(() => {
    return registerAndroidBackButton(() => {
      if (waModal.open) {
        setWaModal((w) => ({ ...w, open: false }));
        return true;
      }
      if (aiDrawerOpen) {
        setAiDrawerOpen(false);
        return true;
      }
      if (pinModalOpen) {
        setPinModalOpen(false);
        return true;
      }
      if (drawerOpen) {
        setDrawerOpen(false);
        return true;
      }
      if (licenseModalOpen) {
        setLicenseModalOpen(false);
        return true;
      }
      if (superAdminOpen) {
        setSuperAdminOpen(false);
        return true;
      }
      if (supportGateOpen) {
        setSupportGateOpen(false);
        return true;
      }
      if (user && view !== 'pos') {
        setView('pos');
        return true;
      }
      return false;
    });
  }, [aiDrawerOpen, drawerOpen, licenseModalOpen, pinModalOpen, superAdminOpen, supportGateOpen, user, view, waModal.open]);

  // Non-destructive merge helper for realtime multi-device hydration (never deletes local rows)
  const applyRealtimeRecords = useCallback(
    (colName: RealtimeCollectionName, rawRecords: Array<Record<string, unknown>>) => {
      if (rawRecords.length === 0) return;
      const mergeById = <T extends { id: string }>(prev: T[], incoming: T[]): T[] => {
        if (incoming.length === 0) return prev;
        const map = new Map<string, T>();
        for (const item of prev) map.set(item.id, item);
        for (const item of incoming) {
          const existing = map.get(item.id);
          map.set(item.id, existing ? { ...existing, ...item } : item);
        }
        return Array.from(map.values());
      };

      if (colName === 'products') {
        const normalized = rawRecords
          .map(normalizeSyncedProduct)
          .filter((x): x is Product => Boolean(x));
        if (normalized.length > 0) setProducts((prev) => mergeById(prev, normalized));
      } else if (colName === 'batches') {
        const normalized = rawRecords
          .map(normalizeSyncedBatch)
          .filter((x): x is Batch => Boolean(x));
        if (normalized.length > 0) setBatches((prev) => mergeById(prev, normalized));
      } else if (colName === 'accounts') {
        const normalized = rawRecords
          .map(normalizeSyncedAccount)
          .filter((x): x is Account => Boolean(x));
        if (normalized.length > 0) setAccounts((prev) => mergeById(prev, normalized));
      } else if (colName === 'transactions') {
        const normalized = rawRecords
          .map(normalizeSyncedTransaction)
          .filter((x): x is Transaction => Boolean(x));
        if (normalized.length > 0) setTransactions((prev) => mergeById(prev, normalized));
      } else if (colName === 'shop_settings') {
        const latest = rawRecords[rawRecords.length - 1];
        if (latest && typeof latest === 'object') {
          setShop((prev) => ({
            ...prev,
            ...(typeof latest.name === 'string' && latest.name.trim() ? { name: latest.name.trim() } : {}),
            ...(typeof latest.company === 'string' && latest.company.trim() ? { company: latest.company.trim() } : {}),
            ...(typeof latest.tagline === 'string' ? { tagline: latest.tagline } : {}),
            ...(typeof latest.address === 'string' ? { address: latest.address } : {}),
            ...(typeof latest.city === 'string' && latest.city.trim() ? { city: latest.city.trim() } : {}),
            ...(typeof latest.phone === 'string' ? { phone: latest.phone } : {}),
            ...(typeof latest.ntn === 'string' ? { ntn: latest.ntn } : {}),
            ...(typeof latest.receiptFooter === 'string' ? { receiptFooter: latest.receiptFooter } : {}),
            ...(typeof latest.logoDataUrl === 'string' ? { logoDataUrl: latest.logoDataUrl } : {}),
            ...(typeof latest.workingDate === 'string' && latest.workingDate.trim()
              ? { workingDate: latest.workingDate.trim() }
              : {}),
            ...(latest.receipt && typeof latest.receipt === 'object'
              ? { receipt: latest.receipt as ShopSettings['receipt'] }
              : {}),
          }));
        }
      }
    },
    []
  );

  // Hydrate cached realtime mirror immediately on connect/reload (works offline & in Capacitor APK)
  useEffect(() => {
    if (!hasValidActiveLicense(licenseSession) || !licenseSession?.shopId) return;
    let active = true;
    void readAllRealtimeCollections(licenseSession.shopId).then((mirror) => {
      if (!active) return;
      applyRealtimeRecords('accounts', mirror.accounts);
      applyRealtimeRecords('products', mirror.products);
      applyRealtimeRecords('batches', mirror.batches);
      applyRealtimeRecords('transactions', mirror.transactions);
      applyRealtimeRecords('shop_settings', mirror.shop_settings);
    });
    return () => {
      active = false;
    };
  }, [applyRealtimeRecords, licenseSession]);

  // Realtime 2-device sync across shared Client BYOF Firebase (non-destructive; ignores cloud prunes)
  useEffect(() => {
    if (
      !hasValidActiveLicense(licenseSession) ||
      !licenseSession?.cloudSyncEnabled ||
      (!clientFirebaseReady && !isClientFirebaseActive())
    ) {
      return;
    }
    return startRealtimeClientSync(licenseSession, (evt) => {
      if (evt.records && evt.records.length > 0) {
        applyRealtimeRecords(
          evt.collection,
          evt.records.map((r) => ({ ...r.data, id: r.data.id || r.id }))
        );
      }
      if (user && evt.mergedCount > 0 && !isStaticNoApiHost()) {
        void refreshAuthenticated().catch(() => {});
      }
    });
  }, [applyRealtimeRecords, clientFirebaseReady, licenseSession, refreshAuthenticated, user]);

  // Electron packaged auto-updater status subscription (non-blocking)
  useEffect(() => {
    const onStatus = window.grafinoDesktop?.onUpdateStatus;
    if (!onStatus) return;
    return onStatus((payload) => {
      const nextState = payload.state as AppUpdateStatus['state'];
      if (['available', 'downloading', 'downloaded'].includes(nextState)) {
        setUpdateStatus({
          state: nextState,
          platform: 'electron',
          currentVersion: APP_VERSION,
          latestVersion: payload.version,
          percent: payload.percent,
          message: payload.message,
        });
      }
    });
  }, []);

  const handleLogin = async (username: string, pin: string) => {
    try {
      const res = await loginWithPin(username, pin);
      void cacheAuthenticatedStaffPin(res.user, pin);
      saveOfflineAuthSession(res.user);
      await refreshAuthenticated();
      notify(`Signed in as ${res.user.username}`);
      return;
    } catch (err) {
      if (!isOfflineOrStaticHostError(err)) {
        throw err;
      }
      // Offline / static-host (404/405/502/200-HTML/network) fallback: verify salted SHA-256 PIN hash
      const offlineRes = await verifyOfflinePinLogin(username, pin, licenseSession?.initialOwner);
      if (offlineRes.status === 'ok') {
        saveOfflineAuthSession(offlineRes.user);
        setUser(offlineRes.user);
        setFromCache(true);
        notify(`Signed in offline (local mode) as ${offlineRes.user.username}.`, 'info');
        return;
      }
      if (offlineRes.status === 'invalid') {
        throw new Error('Invalid Staff ID / username or PIN.');
      }
      throw new Error(
        'No offline credentials cached yet. Activate a license with Initial Owner Setup or sign in online once.'
      );
    }
  };

  const handleLogout = async () => {
    clearOfflineAuthSession();
    await logoutSession();
    setDrawerOpen(false);
    setPinModalOpen(false);
    setAiDrawerOpen(false);
    setUser(null);
    setAccounts([]);
    setHeldOrders([]);
    setTransactions([]);
    setAuditLogs([]);
    setCreditOverrides([]);
    setStockMovements([]);
    setCanSeePurchaseRates(false);
    setView('pos');
    await loadPublic();
    notify('Signed out. Session revoked.', 'info');
  };

  const handleNavigate = (next: ViewId) => {
    if (next !== 'pos' && !user) {
      notify('Please sign in with your PIN first.', 'info');
      setPinModalOpen(true);
      return;
    }
    if (next === 'inventory') setInventoryTab('stock');
    setView(next);
  };

  const handleQuickCreateAccount = useCallback(
    async (payload: Record<string, unknown>, key: string, label: string): Promise<string | void> => {
      const res = await postCreateAccount(payload, key, label);
      await refreshAuthenticated();
      notify(`Account created: ${res.data?.name}`);
      return res.data?.id;
    },
    [notify, refreshAuthenticated]
  );

  const handleExportBackup = async () => {
    try {
      const blob = await exportBackupJson();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `agriledger-backup-${shop.workingDate}.json`;
      a.click();
      URL.revokeObjectURL(url);
      notify('Backup JSON exported.');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Backup export failed.', 'error');
    }
  };

  const handleRestoreBackup = async (file: File) => {
    try {
      const text = await file.text();
      const json = JSON.parse(text);
      await restoreBackupJson(json);
      await refreshAuthenticated();
      notify('Database restored from backup JSON.');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Backup restore failed.', 'error');
    }
  };

  const handleLicenseUnlocked = useCallback(
    async (next: LicenseState) => {
      setLicense(next);
      await loadPublic();
      if (user) {
        try {
          await refreshAuthenticated();
        } catch {
          // Stay safe if session expired
        }
      }
      notify(`License updated: ${next.mode} (expires ${next.expiresAt.slice(0, 10)})`);
    },
    [loadPublic, notify, refreshAuthenticated, user]
  );

  if (bootLoading || authChecking) {
    return (
      <div className="h-screen w-screen flex items-center justify-center bg-slate-100">
        <div className="text-center space-y-2">
          <div className="text-base font-bold text-slate-900">Grafino Agro</div>
          <div className="text-xs text-slate-500">Checking session and loading catalog...</div>
        </div>
      </div>
    );
  }

  const offlineBannerNode =
    bootError && !offlineBannerDismissed ? (
      <OfflineStatusBanner
        message={bootError}
        diagnostic={startupDiagnostic}
        retrying={retryingBoot}
        clearingCache={clearingCache}
        onRetry={() => void loadPublic(true)}
        onClearCache={() => void handleClearCacheAndReload()}
        onDismiss={() => setOfflineBannerDismissed(true)}
      />
    ) : null;

  // Super Admin direct view (bypass LoginScreen when authenticated from Gate 1 or shortcut)
  if (!user && superAdminOpen) {
    return (
      <>
        <ToastHost toasts={toasts} onDismiss={(id) => setToasts((p) => p.filter((t) => t.id !== id))} />
        <SupportAccessGate
          open={supportGateOpen}
          onClose={() => setSupportGateOpen(false)}
          onStatusChanged={() => loadPublic(true)}
          onOpenSuperAdmin={() => {
            setSupportGateOpen(false);
            setSuperAdminOpen(true);
          }}
        />
        <SuperAdminView open={true} onClose={() => setSuperAdminOpen(false)} />
      </>
    );
  }

  const activeRoleCards = roleCards.length > 0 ? roleCards : getCachedRoleCards();
  const licenseCurrentlyValid = hasValidActiveLicense(licenseSession);
  const updateBannerNode = updateStatus ? (
    <UpdateBanner
      status={updateStatus}
      onDownload={() => {
        if (updateStatus.platform === 'electron' && window.grafinoDesktop?.downloadUpdate) {
          void window.grafinoDesktop.downloadUpdate();
        } else if (updateStatus.downloadUrl && isSafeHttpsUrl(updateStatus.downloadUrl)) {
          window.open(updateStatus.downloadUrl, '_blank', 'noopener,noreferrer');
        }
      }}
      onInstall={() => {
        if (window.grafinoDesktop?.installUpdate) {
          void window.grafinoDesktop.installUpdate();
        }
      }}
      onDismiss={() => setUpdateStatus(null)}
    />
  ) : null;

  // Blocking Software Trial / License / Maintenance / Remote-Lock Gate
  // (Locked ONLY on explicit expired/suspended/kicked/seat_limit or missing valid license.)
  const effectiveLicense = mergeLicenseWithRemoteSession(license, licenseSession);
  if (effectiveLicense?.blocked && (!user || licenseSession?.mode === 'licensed')) {
    return (
      <>
        <ToastHost toasts={toasts} onDismiss={(id) => setToasts((p) => p.filter((t) => t.id !== id))} />
        <SupportAccessGate
          open={supportGateOpen}
          onClose={() => setSupportGateOpen(false)}
          onStatusChanged={() => loadPublic(true)}
          onOpenSuperAdmin={() => {
            setSupportGateOpen(false);
            setSuperAdminOpen(true);
          }}
        />
        <SuperAdminView open={superAdminOpen} onClose={() => setSuperAdminOpen(false)} />
        <LicenseGateScreen
          license={effectiveLicense}
          shopName={shop.name}
          onUnlocked={handleLicenseUnlocked}
          onSessionUpdated={(nextSession) => {
            setLicenseSession(nextSession);
            setTerminalVerified(hasValidActiveLicense(nextSession));
          }}
        />
      </>
    );
  }

  // Gate 1 enforce: require valid activated license even offline
  if (!user && (!licenseCurrentlyValid || !terminalVerified || showTerminalSetup)) {
    return (
      <>
        <ToastHost toasts={toasts} onDismiss={(id) => setToasts((p) => p.filter((t) => t.id !== id))} />
        <SupportAccessGate
          open={supportGateOpen}
          onClose={() => setSupportGateOpen(false)}
          onStatusChanged={() => loadPublic(true)}
          onOpenSuperAdmin={() => {
            setSupportGateOpen(false);
            setSuperAdminOpen(true);
          }}
        />
        <TerminalSetupScreen
          variant="screen"
          shopName={shop.name}
          shopCity={shop.city}
          logoDataUrl={shop.logoDataUrl}
          statusBanner={offlineBannerNode}
          onClearCache={() => void handleClearCacheAndReload()}
          clearingCache={clearingCache}
          onComplete={(session) => {
            setLicenseSession(session);
            setTerminalVerified(hasValidActiveLicense(session));
            setShowTerminalSetup(false);
          }}
          onSuperAdminAuthenticated={() => {
            setShowTerminalSetup(false);
            setSuperAdminOpen(true);
          }}
          onOpenSupport={() => setSupportGateOpen(true)}
          onClose={licenseCurrentlyValid && terminalVerified ? () => setShowTerminalSetup(false) : undefined}
        />
      </>
    );
  }

  // Gate 2: Staff Sign In (only shown after a valid license is active locally)
  if (!user) {
    return (
      <>
        <ToastHost toasts={toasts} onDismiss={(id) => setToasts((p) => p.filter((t) => t.id !== id))} />
        <SupportAccessGate
          open={supportGateOpen}
          onClose={() => setSupportGateOpen(false)}
          onStatusChanged={() => loadPublic(true)}
          onOpenSuperAdmin={() => {
            setSupportGateOpen(false);
            setSuperAdminOpen(true);
          }}
        />
        <SuperAdminView open={superAdminOpen} onClose={() => setSuperAdminOpen(false)} />
        <LoginScreen
          shopName={shop.name}
          shopCity={shop.city}
          logoDataUrl={shop.logoDataUrl}
          roleCards={activeRoleCards}
          statusBanner={offlineBannerNode}
          offlineAuthMode={fromCache}
          onSubmit={handleLogin}
          onOpenSupport={() => setSupportGateOpen(true)}
          onSwitchTerminal={() => setShowTerminalSetup(true)}
        />
      </>
    );
  }

  return (
    <div className="min-h-[100dvh] md:h-[100dvh] w-full max-w-full flex flex-col overflow-x-clip md:overflow-hidden bg-slate-100 text-slate-900 safe-pb">
      {updateBannerNode}
      <ToastHost toasts={toasts} onDismiss={(id) => setToasts((p) => p.filter((t) => t.id !== id))} />

      <SupportAccessGate
        open={supportGateOpen}
        onClose={() => setSupportGateOpen(false)}
        onStatusChanged={refreshAuthenticated}
        onOpenSuperAdmin={() => {
          setSupportGateOpen(false);
          setSuperAdminOpen(true);
        }}
      />

      <SuperAdminView open={superAdminOpen} onClose={() => setSuperAdminOpen(false)} />

      {/* Hidden PIN-guarded License Admin Modal (Ctrl+Shift+L) */}
      <Modal
        open={Boolean(licenseModalOpen && license)}
        title="Software License Management"
        onClose={() => setLicenseModalOpen(false)}
        maxWidthClass="max-w-md"
      >
        {license && (
          <LicenseAdminForm
            license={license}
            onUnlocked={handleLicenseUnlocked}
            onClose={() => setLicenseModalOpen(false)}
          />
        )}
      </Modal>

      <Drawer
        open={drawerOpen}
        view={view}
        user={user}
        shopName={shop.name}
        shopCity={shop.city}
        logoDataUrl={shop.logoDataUrl}
        onClose={() => setDrawerOpen(false)}
        onNavigate={handleNavigate}
        onOpenPin={() => setPinModalOpen(true)}
        onLogout={handleLogout}
        onExportBackup={handleExportBackup}
        onRestoreBackup={handleRestoreBackup}
        onOpenAi={() => setAiDrawerOpen(true)}
        onOpenSupport={() => {
          setDrawerOpen(false);
          setSupportGateOpen(true);
        }}
      />

      <GrafinoAiDrawer
        open={aiDrawerOpen}
        user={user}
        canSeePurchaseRates={canSeePurchaseRates}
        onClose={() => setAiDrawerOpen(false)}
        onNavigate={handleNavigate}
        onRefresh={refreshAuthenticated}
        onNotify={notify}
      />

      <PinLoginModal
        open={pinModalOpen}
        roleCards={roleCards}
        currentUsername={user?.username}
        onClose={() => setPinModalOpen(false)}
        onSubmit={handleLogin}
      />

      {/* Manual 1-Click WhatsApp Modal (never sends automatic background messages) */}
      <Modal
        open={waModal.open}
        title={waModal.title}
        onClose={() => setWaModal((w) => ({ ...w, open: false }))}
        maxWidthClass="max-w-md"
        footer={
          <>
            <button
              type="button"
              onClick={() => setWaModal((w) => ({ ...w, open: false }))}
              className="px-3.5 py-1.5 rounded-lg border border-slate-200 bg-white text-xs font-medium"
            >
              Close
            </button>
            <a
              href={waModal.url}
              target="_blank"
              rel="noopener noreferrer"
              className="px-4 py-1.5 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold inline-flex items-center gap-1.5"
            >
              <MessageCircle className="w-3.5 h-3.5" />
              <span>Open WhatsApp</span>
            </a>
          </>
        }
      >
        <p className="text-[11px] text-slate-500 mb-2">
          Manual send only (no automatic background reminders). Message copied to clipboard.
        </p>
        <pre className="p-3 rounded-lg bg-emerald-50 border border-emerald-200 whitespace-pre-wrap font-sans text-xs text-slate-900">
          {waModal.message}
        </pre>
      </Modal>

      {/* Active Module Viewport */}
      {offlineBannerNode && (
        <div className="px-3 pt-2 shrink-0 bg-slate-100">{offlineBannerNode}</div>
      )}
      <main className="flex-1 min-h-0 overflow-hidden">
        {view === 'pos' && (
          <PosScreen
            shopName={shop.name}
            logoDataUrl={shop.logoDataUrl}
            receiptSettings={shop.receipt}
            receiptFooter={shop.receiptFooter}
            appStatus={shop.appStatus}
            workingDate={shop.workingDate}
            lang={lang}
            onToggleLang={() => setLang((l) => (l === 'en' ? 'ur' : 'en'))}
            user={user}
            roleCards={roleCards}
            stores={stores}
            areas={areas}
            categories={categories}
            policies={policies}
            products={products}
            batches={batches}
            accounts={accounts}
            heldOrders={heldOrders}
            isOnline={isOnline}
            fromCache={fromCache}
            onOpenMenu={() => setDrawerOpen(true)}
            onOpenPin={() => setPinModalOpen(true)}
            onLogout={handleLogout}
            onOpenUdhar={() => {
              if (!user) {
                notify('Sign in with your PIN to view Customer Khata.', 'info');
                setPinModalOpen(true);
                return;
              }
              setKhataInitPartyType('Customer');
              setView('khata');
            }}
            canUseAi={Boolean(user.role === 'Owner' || user.perms.grafino_ai)}
            onOpenAi={() => setAiDrawerOpen(true)}
            onNotify={notify}
            onWhatsApp={openWhatsAppModal}
            onQuickCreateCustomer={handleQuickCreateAccount}
            onSaveInvoice={async (payload, key, label) => {
              const res = await postInvoice(payload, key, label);
              await refreshAuthenticated();
              return {
                queued: false,
                voucherNo: res.data?.voucherNo,
                total: res.data?.total ?? 0,
                cashReceived: res.data?.cashReceived ?? 0,
                updatedBalance: res.data?.updatedBalance,
                accountName: res.data?.accountName || '',
                accountPhone: res.data?.accountPhone,
                type: res.data?.type || 'Sales',
              };
            }}
            onHoldOrder={async (order) => {
              await postHoldOrder(order);
              await refreshAuthenticated();
            }}
            onResumeOrder={async (id) => {
              await deleteHoldOrder(id);
              await refreshAuthenticated();
            }}
          />
        )}

        {view === 'dashboard' && user?.role === 'Owner' && (
          <OwnerDashboard
            workingDate={shop.workingDate}
            logoDataUrl={shop.logoDataUrl}
            receiptSettings={shop.receipt}
            receiptFooter={shop.receiptFooter}
            onOpenMenu={() => setDrawerOpen(true)}
            onBackPos={() => setView('pos')}
            onOpenAlerts={() => {
              setInventoryTab('alerts');
              setView('inventory');
            }}
            onOpenAi={() => setAiDrawerOpen(true)}
            onNotify={notify}
          />
        )}

        {view === 'khata' &&
          user &&
          (user.role === 'Owner' ||
            user.perms.customer_khata ||
            user.perms.supplier_khata ||
            user.perms.trial ||
            user.perms.ledger) && (
          <KhataView
            shopName={shop.name}
            logoDataUrl={shop.logoDataUrl}
            receiptFooter={shop.receiptFooter}
            workingDate={shop.workingDate}
            areas={areas}
            stores={stores}
            user={user}
            accounts={accounts}
            products={products}
            batches={batches}
            initialPartyType={khataInitPartyType}
            canOpenLedger={Boolean(user.perms.ledger)}
            canPostPayment={Boolean(user.perms.payments)}
            onOpenMenu={() => setDrawerOpen(true)}
            onBackPos={() => setView('pos')}
            onRefresh={refreshAuthenticated}
            onQuickCreateParty={handleQuickCreateAccount}
            onOpenLedger={(accId, from, to) => {
              setLedgerInitAccId(accId);
              setLedgerInitFrom(from);
              setLedgerInitTo(to);
              setView('ledger');
            }}
            onWhatsApp={openWhatsAppModal}
            onNotify={notify}
            onQuickVoucher={async (payload, key, label) => {
              const res = await postVoucherPayment(payload, key, label);
              await refreshAuthenticated();
              notify(`Posted voucher ${res.data?.voucherNo}`);
            }}
            onCreatePurchaseBill={async (payload, key, label) => {
              const res = await postInvoice(payload, key, label);
              await refreshAuthenticated();
              notify(`Posted purchase bill ${res.data?.voucherNo}`);
            }}
            onExpiryReturn={async (payload, key, label) => {
              const res = await postReturnSupplier(payload, key, label);
              await refreshAuthenticated();
              notify(
                `Returned ${res.data?.returnedQty} u (${res.data?.batchNo}) to ${res.data?.supplierName} · ${res.data?.voucherNo}`
              );
            }}
          />
        )}

        {view === 'inventory' && user?.perms.inventory && (
          <InventoryView
            workingDate={shop.workingDate}
            stores={stores}
            categories={categories}
            areas={areas}
            accounts={accounts}
            products={products}
            batches={batches}
            stockMovements={stockMovements}
            canSeePurchaseRates={canSeePurchaseRates}
            initialTab={inventoryTab}
            onOpenMenu={() => setDrawerOpen(true)}
            onBackPos={() => setView('pos')}
            onOpenAi={
              user.role === 'Owner' || user.perms.grafino_ai
                ? () => setAiDrawerOpen(true)
                : undefined
            }
            onNotify={notify}
            onRefresh={refreshAuthenticated}
            onReturnSupplier={async (payload, key, label) => {
              const res = await postReturnSupplier(payload, key, label);
              await refreshAuthenticated();
              notify(
                `Returned ${res.data?.returnedQty} u (${res.data?.batchNo}) to ${res.data?.supplierName} · ${res.data?.voucherNo}`
              );
            }}
            onCreateProduct={async (payload, key, label) => {
              const res = await postCreateProduct(payload, key, label);
              await refreshAuthenticated();
              notify(`Product added: ${res.data?.name}`);
            }}
            onQuickCreateSupplier={handleQuickCreateAccount}
          />
        )}

        {view === 'ledger' && user?.perms.ledger && (
          <LedgerView
            companyName={shop.company}
            shopName={shop.name}
            shopTagline={shop.tagline}
            shopAddress={shop.address}
            shopPhone={shop.phone}
            shopNtn={shop.ntn}
            shopLogoDataUrl={shop.logoDataUrl}
            receiptFooter={shop.receiptFooter}
            accounts={accounts}
            initialAccountId={ledgerInitAccId}
            initialFrom={ledgerInitFrom}
            initialTo={ledgerInitTo}
            onOpenMenu={() => setDrawerOpen(true)}
            onBackPos={() => setView('pos')}
            onWhatsApp={openWhatsAppModal}
            onNotify={notify}
            onReverseVoucher={async (payload, key, label) => {
              const res = await postReverseVoucher(payload, key, label);
              await refreshAuthenticated();
              notify(`Posted adjustment ${res.data?.voucherNo} (ref ${res.data?.refVoucherNo})`);
              return res.data?.voucherNo ? { voucherNo: res.data.voucherNo } : undefined;
            }}
            onLedgerChanged={refreshAuthenticated}
          />
        )}

        {view === 'expense' && user && (user.role === 'Owner' || user.perms.expenses) && (
          <ExpenseView
            shopName={shop.name}
            shopCity={shop.city}
            logoDataUrl={shop.logoDataUrl}
            workingDate={shop.workingDate}
            user={user}
            accounts={accounts}
            onOpenMenu={() => setDrawerOpen(true)}
            onBackPos={() => setView('pos')}
            onRefresh={refreshAuthenticated}
            onNotify={notify}
          />
        )}

        {view === 'settings' && user && (
          <SettingsView
            user={user}
            workingDate={shop.workingDate}
            products={products}
            batches={batches}
            accounts={accounts}
            onOpenMenu={() => setDrawerOpen(true)}
            onBackPos={() => setView('pos')}
            onOpenSupport={() => setSupportGateOpen(true)}
            onNotify={notify}
            onSettingsSaved={(updatedShop) => setShop(updatedShop)}
            onRestored={refreshAuthenticated}
          />
        )}

        {view === 'accounts' && user?.perms.accounts && (
          <AccountsView
            areas={areas}
            accounts={accounts}
            policies={policies}
            currentUser={user}
            onOpenMenu={() => setDrawerOpen(true)}
            onBackPos={() => setView('pos')}
            onNotify={notify}
            onRefresh={refreshAuthenticated}
            onCreateAccount={async (payload, key, label) => {
              await handleQuickCreateAccount(payload, key, label);
            }}
          />
        )}

        {view === 'users' && (user.role === 'Owner' || user.perms.users_admin) && (
          <UsersView
            currentUser={user}
            onOpenMenu={() => setDrawerOpen(true)}
            onBackPos={() => setView('pos')}
            onLogout={handleLogout}
            onNotify={notify}
            onUsersChanged={refreshAuthenticated}
          />
        )}

        {view === 'audit' && (user.perms.audit || user.perms.audit_log || user.role === 'Owner') && (
          <AuditView
            auditLogs={auditLogs}
            creditOverrides={creditOverrides}
            onOpenMenu={() => setDrawerOpen(true)}
            onBackPos={() => setView('pos')}
          />
        )}
      </main>
    </div>
  );
}
