import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  addDoc,
  collection,
  doc,
  getDocs,
  limit,
  orderBy,
  query,
  setDoc,
  updateDoc,
} from 'firebase/firestore';
import type { User } from 'firebase/auth';
import {
  AlertCircle,
  CheckCircle2,
  ClipboardPaste,
  Edit3,
  KeyRound,
  Lock,
  LogOut,
  MonitorX,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Wifi,
  X,
} from 'lucide-react';
import {
  checkIsSuperAdminUid,
  getMasterFirebaseHandles,
  isMasterFirebaseConfigured,
  isValidFirebaseConfig,
  parseFirebaseConfigInput,
  signInMasterEmail,
  signInMasterGoogle,
  signOutMaster,
  subscribeMasterAuth,
  testClientConfigConnection,
} from '../lib/firebase.ts';
import { hashPinWithSalt, isValidInitialOwnerConfig } from '../lib/offlineAuth.ts';
import type {
  ClientFirebaseConfig,
  InitialOwnerConfig,
  LicenseAuditRecord,
  LicenseStatus,
  TenantDeviceRecord,
  TenantLicenseRecord,
} from '../types/domain.ts';

interface SuperAdminViewProps {
  open: boolean;
  onClose: () => void;
}

type AdminTab = 'licenses' | 'editor' | 'devices' | 'audit';

const LOCAL_DRAFT_STORAGE_KEY = 'agriledger_superadmin_draft_tenants_v1';

const EMPTY_CLIENT_CONFIG: ClientFirebaseConfig = {
  apiKey: '',
  authDomain: '',
  projectId: '',
  storageBucket: '',
  messagingSenderId: '',
  appId: '',
};

function addDaysIso(baseDate: string, days: number): string {
  const baseMs = Date.parse(baseDate);
  const start = Number.isFinite(baseMs) ? Math.max(baseMs, Date.now()) : Date.now();
  return new Date(start + days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function generateLicenseKey(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const seg = () =>
    Array.from({ length: 4 }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
  return `AGRI-${seg()}-${seg()}`;
}

function formatTs(ts?: string): string {
  if (!ts) return '—';
  return ts.slice(0, 19).replace('T', ' ');
}

function readLocalDraftTenants(): TenantLicenseRecord[] {
  try {
    const raw = window.localStorage.getItem(LOCAL_DRAFT_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as TenantLicenseRecord[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeLocalDraftTenants(rows: TenantLicenseRecord[]): void {
  try {
    window.localStorage.setItem(LOCAL_DRAFT_STORAGE_KEY, JSON.stringify(rows));
  } catch {
    // Ignore storage quota errors
  }
}

function statusPillClasses(status: LicenseStatus): string {
  if (status === 'active') return 'bg-emerald-50 border-emerald-200 text-emerald-800';
  if (status === 'suspended') return 'bg-rose-50 border-rose-200 text-rose-800';
  return 'bg-amber-50 border-amber-200 text-amber-800';
}

export function SuperAdminView({ open, onClose }: SuperAdminViewProps) {
  const configured = isMasterFirebaseConfigured();
  const [authUser, setAuthUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(!configured);
  const [isAdmin, setIsAdmin] = useState(false);
  const [checkingAdmin, setCheckingAdmin] = useState(false);
  const [masterError, setMasterError] = useState('');
  const [collectionErrors, setCollectionErrors] = useState<{
    tenants?: string;
    devices?: string;
    license_audit_logs?: string;
  }>({});

  const [loginEmail, setLoginEmail] = useState('');
  const [loginPass, setLoginPass] = useState('');
  const [authBusy, setAuthBusy] = useState(false);
  const [authError, setAuthError] = useState('');

  const [tenants, setTenants] = useState<TenantLicenseRecord[]>(() =>
    configured ? [] : readLocalDraftTenants()
  );
  const [devices, setDevices] = useState<TenantDeviceRecord[]>([]);
  const [auditLogs, setAuditLogs] = useState<LicenseAuditRecord[]>([]);
  const [selectedKey, setSelectedKey] = useState<string>('');
  const [search, setSearch] = useState('');
  const [deviceScope, setDeviceScope] = useState<'selected' | 'all'>('selected');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ text: string; tone: 'ok' | 'err' | 'warn' } | null>(null);

  // Editor state
  const [isCreating, setIsCreating] = useState(false);
  const [edKey, setEdKey] = useState('');
  const [edShopId, setEdShopId] = useState('');
  const [edShopName, setEdShopName] = useState('');
  const [edOwnerPhone, setEdOwnerPhone] = useState('');
  const [edStatus, setEdStatus] = useState<LicenseStatus>('active');
  const [edExpiresAt, setEdExpiresAt] = useState(addDaysIso('', 365));
  const [edMaxDevices, setEdMaxDevices] = useState('2');
  const [edMaxUsers, setEdMaxUsers] = useState('10');
  const [edStorageMb, setEdStorageMb] = useState('500');
  const [edAiCredits, setEdAiCredits] = useState('100');
  const [edCloudSync, setEdCloudSync] = useState(false);
  const [edNotes, setEdNotes] = useState('');

  // Initial Owner Setup (hashed via salted SHA-256; never stores plaintext PIN)
  const [edOwnerName, setEdOwnerName] = useState('Shop Owner');
  const [edOwnerUsername, setEdOwnerUsername] = useState('OWNER');
  const [edOwnerPin, setEdOwnerPin] = useState('');
  const [edExistingOwner, setEdExistingOwner] = useState<InitialOwnerConfig | null>(null);

  // Client BYOF 6-field SDK editor + snippet paste + live test state
  const [edClientCfg, setEdClientCfg] = useState<ClientFirebaseConfig>({ ...EMPTY_CLIENT_CONFIG });
  const [edConfigRaw, setEdConfigRaw] = useState('');
  const [initOnTest, setInitOnTest] = useState(false);
  const [testingClientCfg, setTestingClientCfg] = useState(false);
  const [configValidation, setConfigValidation] = useState<{
    valid: boolean;
    message: string;
  } | null>(null);

  const [activeTab, setActiveTab] = useState<AdminTab>('licenses');

  const isLocalDraftMode = !configured || !isAdmin;
  const hasAnyClientCfgField = useMemo(
    () => Object.values(edClientCfg).some((v) => v.trim().length > 0),
    [edClientCfg]
  );

  const notify = (text: string, tone: 'ok' | 'err' | 'warn' = 'ok') => {
    setNotice({ text, tone });
  };

  useEffect(() => {
    if (!open) return;
    if (!configured) {
      setAuthReady(true);
      setIsAdmin(false);
      setTenants(readLocalDraftTenants());
      return;
    }
    const unsub = subscribeMasterAuth(async (u) => {
      setAuthUser(u);
      setAuthReady(true);
      if (u) {
        setCheckingAdmin(true);
        const allowed = await checkIsSuperAdminUid(u.uid);
        setIsAdmin(allowed);
        setCheckingAdmin(false);
      } else {
        setIsAdmin(false);
      }
    });
    return () => unsub();
  }, [open, configured]);

  const populateEditor = useCallback((rec: TenantLicenseRecord) => {
    setIsCreating(false);
    setSelectedKey(rec.licenseKey);
    setEdKey(rec.licenseKey);
    setEdShopId(rec.shopId);
    setEdShopName(rec.shopName);
    setEdOwnerPhone(rec.ownerPhone || '');
    setEdStatus(rec.status);
    setEdExpiresAt((rec.expiresAt || '').slice(0, 10) || addDaysIso('', 365));
    setEdMaxDevices(String(rec.maxDevices || 1));
    setEdMaxUsers(String(rec.maxUsers ?? rec.quotas?.maxUsers ?? 10));
    setEdStorageMb(String(rec.quotas?.storageMb || 500));
    setEdAiCredits(String(rec.quotas?.monthlyAiCredits ?? 100));
    setEdCloudSync(Boolean(rec.cloudSyncEnabled));
    setEdNotes(rec.notes || '');
    setEdExistingOwner(rec.initialOwner || null);
    setEdOwnerName(rec.initialOwner?.name || 'Shop Owner');
    setEdOwnerUsername(rec.initialOwner?.username || 'OWNER');
    setEdOwnerPin('');
    if (rec.clientConfig && isValidFirebaseConfig(rec.clientConfig)) {
      setEdClientCfg({ ...rec.clientConfig });
      setEdConfigRaw(JSON.stringify(rec.clientConfig, null, 2));
      setConfigValidation({
        valid: true,
        message: `Loaded BYOF config for project "${rec.clientConfig.projectId}".`,
      });
    } else {
      setEdClientCfg({ ...EMPTY_CLIENT_CONFIG });
      setEdConfigRaw('');
      setConfigValidation(null);
    }
  }, []);

  const startNewLicense = useCallback(() => {
    const key = generateLicenseKey();
    setIsCreating(true);
    setSelectedKey('');
    setEdKey(key);
    setEdShopId('');
    setEdShopName('');
    setEdOwnerPhone('');
    setEdStatus('active');
    setEdExpiresAt(addDaysIso('', 365));
    setEdMaxDevices('2');
    setEdMaxUsers('10');
    setEdStorageMb('500');
    setEdAiCredits('100');
    setEdCloudSync(false);
    setEdNotes('');
    setEdExistingOwner(null);
    setEdOwnerName('Shop Owner');
    setEdOwnerUsername('OWNER');
    setEdOwnerPin('');
    setEdClientCfg({ ...EMPTY_CLIENT_CONFIG });
    setEdConfigRaw('');
    setConfigValidation(null);
    setActiveTab('editor');
  }, []);

  const loadRegistry = useCallback(async () => {
    if (!configured) {
      setTenants(readLocalDraftTenants());
      setMasterError('');
      setCollectionErrors({});
      return;
    }
    const handles = getMasterFirebaseHandles();
    if (!handles || !isAdmin) return;
    setLoading(true);
    setMasterError('');
    setCollectionErrors({});
    setNotice(null);

    const nextErrors: {
      tenants?: string;
      devices?: string;
      license_audit_logs?: string;
    } = {};

    // 1. Load tenants independently so audit/device errors never block viewing or creating shops
    let loadedTenants: TenantLicenseRecord[] = [];
    try {
      const tenSnap = await getDocs(query(collection(handles.db, 'tenants'), limit(200)));
      loadedTenants = tenSnap.docs
        .map((d) => {
          const data = d.data() as Record<string, unknown>;
          const rawCfg = data.clientConfig;
          const qObj = (data.quotas && typeof data.quotas === 'object' ? data.quotas : {}) as Record<string, unknown>;
          const maxUsersVal = Math.max(1, Number(data.maxUsers || qObj.maxUsers || 10));
          return {
            id: d.id,
            licenseKey: String(data.licenseKey || d.id),
            shopId: String(data.shopId || d.id.toLowerCase()),
            shopName: String(data.shopName || d.id),
            ownerPhone: typeof data.ownerPhone === 'string' ? data.ownerPhone : '',
            status: (data.status as LicenseStatus) || 'active',
            expiresAt: String(data.expiresAt || ''),
            maxDevices: Math.max(1, Number(data.maxDevices || 1)),
            maxUsers: maxUsersVal,
            quotas: {
              storageMb: Math.max(50, Number(qObj.storageMb || 500)),
              monthlyAiCredits: Math.max(0, Number(qObj.monthlyAiCredits ?? 100)),
              maxUsers: maxUsersVal,
            },
            clientConfig: isValidFirebaseConfig(rawCfg) ? rawCfg : null,
            cloudSyncEnabled: data.cloudSyncEnabled === true,
            initialOwner: isValidInitialOwnerConfig(data.initialOwner)
              ? (data.initialOwner as InitialOwnerConfig)
              : null,
            notes: typeof data.notes === 'string' ? data.notes : '',
            createdAt: String(data.createdAt || ''),
            updatedAt: String(data.updatedAt || ''),
          };
        })
        .sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
      setTenants(loadedTenants);
      if (loadedTenants.length > 0 && !selectedKey && !isCreating) {
        populateEditor(loadedTenants[0]);
      }
    } catch (err) {
      nextErrors.tenants = err instanceof Error ? err.message : 'Unable to read tenants collection.';
      setTenants([]);
    }

    // 2. Load devices from each tenant's subcollection (tenants/{licenseKey}/devices)
    const loadedDevices: TenantDeviceRecord[] = [];
    if (loadedTenants.length > 0) {
      const devResults = await Promise.allSettled(
        loadedTenants.map((t) =>
          getDocs(query(collection(handles.db, 'tenants', t.licenseKey, 'devices'), limit(100))).then((snap) => ({
            licenseKey: t.licenseKey,
            docs: snap.docs,
          }))
        )
      );
      const failedKeys: string[] = [];
      devResults.forEach((res, idx) => {
        if (res.status === 'fulfilled') {
          res.value.docs.forEach((d) => {
            const data = d.data() as Record<string, unknown>;
            loadedDevices.push({
              id: d.id,
              tenantId: String(data.tenantId || res.value.licenseKey),
              licenseKey: String(data.licenseKey || res.value.licenseKey),
              deviceId: String(data.deviceId || d.id),
              deviceLabel: String(data.label || data.deviceLabel || 'Counter PC'),
              appVersion: typeof data.appVersion === 'string' ? data.appVersion : undefined,
              kicked: data.kicked === true,
              kickedReason: typeof data.kickedReason === 'string' ? data.kickedReason : undefined,
              firstSeenAt: String(data.firstSeenAt || ''),
              lastSeenAt: String(data.lastSeenAt || data.lastHeartbeatAt || ''),
              lastHeartbeatAt:
                typeof data.lastHeartbeatAt === 'string'
                  ? data.lastHeartbeatAt
                  : String(data.lastSeenAt || ''),
            });
          });
        } else {
          failedKeys.push(loadedTenants[idx].licenseKey);
        }
      });
      if (failedKeys.length > 0) {
        const firstErr = devResults.find((r): r is PromiseRejectedResult => r.status === 'rejected');
        const reasonText = firstErr?.reason instanceof Error ? firstErr.reason.message : 'permission denied';
        nextErrors.devices = `Failed to load devices for ${failedKeys.join(', ')}: ${reasonText}`;
      }
    }
    setDevices(loadedDevices);

    // 3. Load license_audit_logs independently (failure never blocks tenants or + Add Shop / License)
    try {
      const logSnap = await getDocs(
        query(collection(handles.db, 'license_audit_logs'), orderBy('ts', 'desc'), limit(100))
      );
      const loadedLogs: LicenseAuditRecord[] = logSnap.docs.map((d) => {
        const data = d.data() as Record<string, unknown>;
        return {
          id: d.id,
          tenantId: typeof data.tenantId === 'string' ? data.tenantId : undefined,
          licenseKey: typeof data.licenseKey === 'string' ? data.licenseKey : undefined,
          deviceId: typeof data.deviceId === 'string' ? data.deviceId : undefined,
          actorUid: typeof data.actorUid === 'string' ? data.actorUid : undefined,
          action: String(data.action || ''),
          details: String(data.details || ''),
          ts: String(data.ts || ''),
        };
      });
      setAuditLogs(loadedLogs);
    } catch (err) {
      nextErrors.license_audit_logs =
        err instanceof Error ? err.message : 'Unable to read license_audit_logs collection.';
      setAuditLogs([]);
    }

    setCollectionErrors(nextErrors);
    if (nextErrors.tenants) {
      setMasterError(nextErrors.tenants);
    }
    setLoading(false);
  }, [configured, isAdmin, isCreating, populateEditor, selectedKey]);

  useEffect(() => {
    if (open && configured && isAdmin) {
      void loadRegistry();
    }
  }, [open, configured, isAdmin, loadRegistry]);

  const filteredTenants = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return tenants;
    return tenants.filter(
      (t) =>
        t.licenseKey.toLowerCase().includes(q) ||
        t.shopName.toLowerCase().includes(q) ||
        t.shopId.toLowerCase().includes(q) ||
        (t.ownerPhone || '').toLowerCase().includes(q)
    );
  }, [search, tenants]);

  const displayedDevices = useMemo(() => {
    const list =
      deviceScope === 'all' || !edKey ? devices : devices.filter((d) => d.licenseKey === edKey);
    return [...list].sort((a, b) =>
      (b.lastHeartbeatAt || b.lastSeenAt || '').localeCompare(a.lastHeartbeatAt || a.lastSeenAt || '')
    );
  }, [deviceScope, devices, edKey]);

  const tenantLogs = useMemo(
    () => (edKey ? auditLogs.filter((l) => !l.licenseKey || l.licenseKey === edKey) : auditLogs),
    [auditLogs, edKey]
  );

  async function handleEmailSignIn(e: React.FormEvent) {
    e.preventDefault();
    setAuthBusy(true);
    setAuthError('');
    try {
      await signInMasterEmail(loginEmail, loginPass);
      setLoginPass('');
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Sign-in failed.');
    } finally {
      setAuthBusy(false);
    }
  }

  async function handleGoogleSignIn() {
    setAuthBusy(true);
    setAuthError('');
    try {
      await signInMasterGoogle();
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Google sign-in failed.');
    } finally {
      setAuthBusy(false);
    }
  }

  async function handleSignOutAndClose() {
    await signOutMaster().catch(() => {});
    setIsAdmin(false);
    setLoginPass('');
    onClose();
  }

  function updateClientCfgField(key: keyof ClientFirebaseConfig, value: string) {
    setEdClientCfg((prev) => {
      const next = { ...prev, [key]: value };
      const anyFilled = Object.values(next).some((v) => v.trim().length > 0);
      setEdConfigRaw(anyFilled ? JSON.stringify(next, null, 2) : '');
      return next;
    });
    setConfigValidation(null);
  }

  function handleApplyPastedSnippet() {
    if (!edConfigRaw.trim()) {
      setEdClientCfg({ ...EMPTY_CLIENT_CONFIG });
      setConfigValidation({ valid: true, message: 'Cleared client Firebase config (Local-Only tenant).' });
      return;
    }
    const parsed = parseFirebaseConfigInput(edConfigRaw);
    if (!parsed.ok || !parsed.config) {
      setConfigValidation({ valid: false, message: parsed.error || 'Invalid config snippet.' });
      return;
    }
    setEdClientCfg({ ...parsed.config });
    setEdConfigRaw(JSON.stringify(parsed.config, null, 2));
    setConfigValidation({
      valid: true,
      message: `Applied BYOF config for project "${parsed.config.projectId}". Click Test Client Config to verify reachability.`,
    });
  }

  function handleClearClientConfig() {
    setEdClientCfg({ ...EMPTY_CLIENT_CONFIG });
    setEdConfigRaw('');
    setEdCloudSync(false);
    setConfigValidation({ valid: true, message: 'Client Firebase cleared — tenant will run Local-Only.' });
  }

  async function handleTestClientConfig() {
    let candidate: ClientFirebaseConfig | null = null;
    if (hasAnyClientCfgField) {
      const normalized: ClientFirebaseConfig = {
        apiKey: edClientCfg.apiKey.trim(),
        authDomain: edClientCfg.authDomain.trim(),
        projectId: edClientCfg.projectId.trim(),
        storageBucket: edClientCfg.storageBucket.trim(),
        messagingSenderId: edClientCfg.messagingSenderId.trim(),
        appId: edClientCfg.appId.trim(),
      };
      if (!isValidFirebaseConfig(normalized)) {
        setConfigValidation({
          valid: false,
          message: 'Fill all 6 client Firebase SDK fields (apiKey, authDomain, projectId, storageBucket, messagingSenderId, appId).',
        });
        return;
      }
      candidate = normalized;
    } else if (edConfigRaw.trim()) {
      const parsed = parseFirebaseConfigInput(edConfigRaw);
      if (!parsed.ok || !parsed.config) {
        setConfigValidation({ valid: false, message: parsed.error || 'Invalid config snippet.' });
        return;
      }
      candidate = parsed.config;
      setEdClientCfg({ ...parsed.config });
      setEdConfigRaw(JSON.stringify(parsed.config, null, 2));
    } else {
      setConfigValidation({
        valid: false,
        message: 'Enter or paste a client Firebase config before testing.',
      });
      return;
    }

    setTestingClientCfg(true);
    try {
      const result = await testClientConfigConnection(candidate, { keepInitialized: initOnTest });
      setConfigValidation({
        valid: result.ok,
        message: result.message,
      });
      notify(result.message, result.ok ? 'ok' : 'warn');
    } finally {
      setTestingClientCfg(false);
    }
  }

  async function handleSaveLicense(e: React.FormEvent) {
    e.preventDefault();
    const cleanKey = edKey.trim().toUpperCase().replace(/\s+/g, '');
    if (cleanKey.length < 4) {
      notify('License key must be at least 4 characters.', 'err');
      return;
    }
    if (!edShopName.trim()) {
      notify('Enter a shop name.', 'err');
      return;
    }

    let parsedClientConfig: ClientFirebaseConfig | null = null;
    if (hasAnyClientCfgField) {
      const normalized: ClientFirebaseConfig = {
        apiKey: edClientCfg.apiKey.trim(),
        authDomain: edClientCfg.authDomain.trim(),
        projectId: edClientCfg.projectId.trim(),
        storageBucket: edClientCfg.storageBucket.trim(),
        messagingSenderId: edClientCfg.messagingSenderId.trim(),
        appId: edClientCfg.appId.trim(),
      };
      if (!isValidFirebaseConfig(normalized)) {
        setConfigValidation({
          valid: false,
          message: 'Complete all 6 client Firebase SDK fields or clear them for Local-Only mode.',
        });
        notify('Incomplete client Firebase config.', 'err');
        return;
      }
      parsedClientConfig = normalized;
    } else if (edConfigRaw.trim()) {
      const check = parseFirebaseConfigInput(edConfigRaw);
      if (!check.ok || !check.config) {
        setConfigValidation({ valid: false, message: check.error || 'Invalid BYOF Firebase config.' });
        notify(check.error || 'Fix client Firebase config before saving.', 'err');
        return;
      }
      parsedClientConfig = check.config;
      setEdClientCfg({ ...check.config });
    }

    setSaving(true);
    setNotice(null);
    const nowIso = new Date().toISOString();
    const shopId =
      edShopId.trim().toLowerCase().replace(/[^a-z0-9-_]/g, '-') ||
      cleanKey.toLowerCase().replace(/[^a-z0-9-_]/g, '-');
    const expiresIso = edExpiresAt
      ? `${edExpiresAt.slice(0, 10)}T23:59:59.000Z`
      : `${addDaysIso('', 365)}T23:59:59.000Z`;
    const maxDevicesNum = Math.max(1, Math.min(500, Math.floor(Number(edMaxDevices || 1))));
    const maxUsersNum = Math.max(1, Math.min(500, Math.floor(Number(edMaxUsers || 10))));
    const storageMbNum = Math.max(50, Math.floor(Number(edStorageMb || 500)));
    const aiCreditsNum = Math.max(0, Math.floor(Number(edAiCredits || 0)));

    let initialOwner: InitialOwnerConfig | null = edExistingOwner;
    const trimmedOwnerPin = edOwnerPin.trim();
    const cleanOwnerUsername = (edOwnerUsername.trim() || 'OWNER').toUpperCase();
    const cleanOwnerName = edOwnerName.trim() || 'Shop Owner';
    if (trimmedOwnerPin) {
      if (trimmedOwnerPin.length < 4 || trimmedOwnerPin.length > 16) {
        notify('Initial Owner PIN must be 4 to 16 characters.', 'err');
        setSaving(false);
        return;
      }
      const pinHash = await hashPinWithSalt(trimmedOwnerPin);
      initialOwner = {
        name: cleanOwnerName,
        username: cleanOwnerUsername,
        pinHash,
        updatedAt: nowIso,
        resetAt: nowIso,
      };
    } else if (edExistingOwner) {
      initialOwner = {
        ...edExistingOwner,
        name: cleanOwnerName,
        username: cleanOwnerUsername,
        updatedAt: nowIso,
      };
    }

    const record: TenantLicenseRecord = {
      id: cleanKey,
      licenseKey: cleanKey,
      shopId,
      shopName: edShopName.trim(),
      ownerPhone: edOwnerPhone.trim(),
      status: edStatus,
      expiresAt: expiresIso,
      maxDevices: maxDevicesNum,
      maxUsers: maxUsersNum,
      quotas: {
        storageMb: storageMbNum,
        monthlyAiCredits: aiCreditsNum,
        maxUsers: maxUsersNum,
      },
      clientConfig: parsedClientConfig,
      cloudSyncEnabled: Boolean(edCloudSync && parsedClientConfig),
      initialOwner,
      notes: edNotes.trim(),
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    // Local Draft fallback when Master Firebase is not configured
    if (!configured) {
      const nextList = [
        record,
        ...tenants.filter((t) => t.licenseKey !== cleanKey),
      ];
      setTenants(nextList);
      writeLocalDraftTenants(nextList);
      setSelectedKey(cleanKey);
      setIsCreating(false);
      setEdShopId(shopId);
      setSaving(false);
      setActiveTab('licenses');
      notify(`Saved local draft license ${cleanKey} (${edStatus}). Connect Master Firebase to publish.`, 'warn');
      return;
    }

    const handles = getMasterFirebaseHandles();
    if (!handles || !authUser || !isAdmin) {
      setSaving(false);
      notify('Sign in with an authorized Super Admin UID to save live licenses.', 'err');
      return;
    }

    const payload = {
      licenseKey: record.licenseKey,
      shopId: record.shopId,
      shopName: record.shopName,
      ownerPhone: record.ownerPhone,
      status: record.status,
      expiresAt: record.expiresAt,
      maxDevices: record.maxDevices,
      maxUsers: record.maxUsers,
      quotas: record.quotas,
      clientConfig: record.clientConfig,
      cloudSyncEnabled: record.cloudSyncEnabled,
      ...(record.initialOwner ? { initialOwner: record.initialOwner } : {}),
      notes: record.notes,
      updatedAt: nowIso,
      ...(isCreating ? { createdAt: nowIso } : {}),
    };

    try {
      await setDoc(doc(handles.db, 'tenants', cleanKey), payload, { merge: true });
      // Non-blocking audit append so audit rule issues never block creating/saving a tenant doc
      addDoc(collection(handles.db, 'license_audit_logs'), {
        tenantId: cleanKey,
        licenseKey: cleanKey,
        actorUid: authUser.uid,
        action: isCreating ? 'LICENSE_CREATED' : 'LICENSE_UPDATED',
        details: `${record.shopName} · ${record.status} · exp ${expiresIso.slice(0, 10)} · ${maxDevicesNum} dev / ${maxUsersNum} usr`,
        ts: nowIso,
      }).catch((auditErr) => {
        setCollectionErrors((prev) => ({
          ...prev,
          license_audit_logs:
            auditErr instanceof Error ? auditErr.message : 'Audit log write denied.',
        }));
      });
      setSelectedKey(cleanKey);
      setIsCreating(false);
      setEdShopId(shopId);
      notify(`Saved license ${cleanKey} (${edStatus}).`);
      await loadRegistry();
      setActiveTab('licenses');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Failed to save license.', 'err');
    } finally {
      setSaving(false);
    }
  }

  async function handleToggleKickDevice(dev: TenantDeviceRecord) {
    const handles = getMasterFirebaseHandles();
    if (!handles || !authUser || !isAdmin) {
      notify('Authorized Master Firebase connection required to kick/restore devices.', 'err');
      return;
    }
    const nextKicked = !dev.kicked;
    const nowIso = new Date().toISOString();
    try {
      await updateDoc(doc(handles.db, 'tenants', dev.licenseKey, 'devices', dev.deviceId), {
        kicked: nextKicked,
        kickedReason: nextKicked ? 'Disconnected by administrator' : '',
        lastSeenAt: dev.lastSeenAt || nowIso,
        lastHeartbeatAt: dev.lastHeartbeatAt || dev.lastSeenAt || nowIso,
      });
      addDoc(collection(handles.db, 'license_audit_logs'), {
        tenantId: dev.tenantId,
        licenseKey: dev.licenseKey,
        deviceId: dev.deviceId,
        actorUid: authUser.uid,
        action: nextKicked ? 'DEVICE_KICKED' : 'DEVICE_RESTORED',
        details: `${dev.deviceLabel} (${dev.deviceId.slice(-6)}) ${nextKicked ? 'kicked' : 'un-kicked'}`,
        ts: nowIso,
      }).catch(() => {});
      setDevices((prev) =>
        prev.map((d) =>
          d.licenseKey === dev.licenseKey && d.deviceId === dev.deviceId
            ? { ...d, kicked: nextKicked }
            : d
        )
      );
      notify(`${dev.deviceLabel} ${nextKicked ? 'kicked' : 'restored'}.`);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not update device status.', 'err');
    }
  }

  if (!open) return null;

  // When Master Firebase IS configured, enforce Sign-In & Super Admin UID guard strictly
  if (configured && (!authReady || checkingAdmin)) {
    return (
      <div className="no-print fixed inset-0 z-[130] bg-slate-900/70 flex items-center justify-center p-6">
        <div className="bg-white border border-slate-200 rounded-xl px-6 py-5 text-xs font-medium text-slate-700 flex items-center gap-2.5">
          <RefreshCw className="w-4 h-4 animate-spin text-emerald-700" />
          <span>Verifying administrator session &amp; UID guard...</span>
        </div>
      </div>
    );
  }

  if (configured && !authUser) {
    return (
      <div className="no-print fixed inset-0 z-[130] bg-slate-900/70 flex items-center justify-center p-6">
        <div className="w-full max-w-sm bg-white border border-slate-200 rounded-xl overflow-hidden shadow-2xl">
          <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Shield className="w-4 h-4 text-emerald-700" />
              <span className="text-sm font-bold text-slate-900">License Registry Sign In</span>
            </div>
            <button type="button" onClick={onClose} className="p-1 text-slate-400 hover:text-slate-700">
              <X className="w-4 h-4" />
            </button>
          </div>
          <div className="p-5 space-y-4">
            <p className="text-[11px] text-slate-600 leading-relaxed">
              Sign in with an account listed in the Master <code className="font-mono">super_admins</code> registry to manage live shop licenses and devices.
            </p>
            <form onSubmit={handleEmailSignIn} className="space-y-3" autoComplete="off">
              <div>
                <label className="block text-[11px] font-semibold text-slate-700 mb-1">Admin Email</label>
                <input
                  type="email"
                  required
                  value={loginEmail}
                  onChange={(e) => setLoginEmail(e.target.value)}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs focus:outline-none focus:border-emerald-700"
                />
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-slate-700 mb-1">Password</label>
                <input
                  type="password"
                  required
                  value={loginPass}
                  onChange={(e) => setLoginPass(e.target.value)}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs focus:outline-none focus:border-emerald-700"
                />
              </div>
              {authError && (
                <div className="p-2.5 rounded-lg bg-rose-50 border border-rose-200 text-rose-800 text-[11px]">
                  {authError}
                </div>
              )}
              <button
                type="submit"
                disabled={authBusy}
                className="w-full py-2 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold disabled:opacity-50"
              >
                {authBusy ? 'Signing in...' : 'Sign In'}
              </button>
            </form>

            <div className="relative text-center">
              <div className="absolute inset-0 flex items-center">
                <div className="w-full border-t border-slate-200" />
              </div>
              <span className="relative px-2 bg-white text-[11px] text-slate-400">or</span>
            </div>

            <button
              type="button"
              disabled={authBusy}
              onClick={handleGoogleSignIn}
              className="w-full py-2 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 text-xs font-semibold disabled:opacity-50"
            >
              Continue with Google
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (configured && authUser && !isAdmin) {
    return (
      <div className="no-print fixed inset-0 z-[130] bg-slate-900/70 flex items-center justify-center p-6">
        <div className="w-full max-w-md bg-white border border-slate-200 rounded-xl p-6 space-y-4">
          <div className="flex items-start gap-3">
            <div className="w-10 h-10 rounded-lg bg-rose-50 text-rose-700 flex items-center justify-center shrink-0">
              <ShieldAlert className="w-5 h-5" />
            </div>
            <div className="min-w-0 space-y-1">
              <h1 className="text-sm font-bold text-slate-900">Super Admin UID Guard: Access Restricted</h1>
              <p className="text-xs text-slate-600">
                This account UID is not authorized in <code className="font-mono text-[11px]">super_admins/&#123;uid&#125;</code> with <code className="font-mono text-[11px]">active: true</code>.
              </p>
            </div>
          </div>
          <div className="p-3 rounded-lg bg-slate-50 border border-slate-200 text-[11px] space-y-1">
            <div className="text-slate-500">Signed-in Account UID</div>
            <div className="font-mono font-semibold text-slate-900 break-all select-all">{authUser.uid}</div>
          </div>
          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={onClose}
              className="px-3.5 py-2 rounded-lg border border-slate-300 bg-white text-xs font-medium text-slate-700"
            >
              Close
            </button>
            <button
              type="button"
              onClick={handleSignOutAndClose}
              className="px-4 py-2 rounded-lg bg-rose-700 hover:bg-rose-800 text-white text-xs font-semibold inline-flex items-center gap-1.5"
            >
              <LogOut className="w-3.5 h-3.5" />
              <span>Sign Out</span>
            </button>
          </div>
        </div>
      </div>
    );
  }

  const connectionBadge = !configured
    ? {
        label: 'Master Not Connected (Local Draft)',
        cls: 'bg-amber-500/15 border-amber-400/40 text-amber-200',
      }
    : masterError
    ? {
        label: 'Master Unreachable / Error',
        cls: 'bg-rose-500/15 border-rose-400/40 text-rose-200',
      }
    : {
        label: 'Master Connected · UID Verified',
        cls: 'bg-emerald-500/15 border-emerald-400/40 text-emerald-200',
      };

  return (
    <div className="no-print fixed inset-0 z-[130] w-full h-[100dvh] bg-slate-100 flex flex-col overflow-hidden safe-pb">
      {/* Top Bar */}
      <header className="bg-slate-900 text-white px-3 sm:px-6 py-2.5 sm:py-3 safe-pt flex flex-wrap items-center justify-between gap-2.5 sm:gap-3 border-b border-slate-800 shrink-0">
        <div className="flex flex-wrap items-center gap-2 sm:gap-3 min-w-0">
          <KeyRound className="w-4 h-4 text-emerald-400 shrink-0" />
          <h1 className="text-sm font-bold whitespace-nowrap">License Registry Console</h1>
          <span
            className={`px-2.5 py-0.5 rounded-md border text-[11px] font-semibold inline-flex items-center gap-1.5 whitespace-nowrap ${connectionBadge.cls}`}
          >
            {configured && !masterError ? (
              <ShieldCheck className="w-3 h-3 shrink-0" />
            ) : (
              <AlertCircle className="w-3 h-3 shrink-0" />
            )}
            <span>{connectionBadge.label}</span>
          </span>
          {configured && authUser && (
            <span className="hidden lg:inline-block font-mono text-[10px] text-slate-400">
              UID: {authUser.uid.slice(0, 10)}…
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={startNewLicense}
            className="px-3 py-1.5 rounded-lg bg-emerald-700 hover:bg-emerald-600 text-white text-xs font-semibold inline-flex items-center gap-1.5 whitespace-nowrap"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Add Shop / License</span>
          </button>
          <button
            type="button"
            onClick={loadRegistry}
            disabled={loading}
            className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
          <button
            type="button"
            onClick={configured ? handleSignOutAndClose : onClose}
            className="px-3 py-1.5 rounded-lg bg-rose-700 hover:bg-rose-800 text-xs font-semibold inline-flex items-center gap-1.5 whitespace-nowrap"
          >
            <Lock className="w-3.5 h-3.5" />
            <span>{configured ? 'Sign Out & Exit' : 'Close'}</span>
          </button>
        </div>
      </header>

      {/* Main Split Workspace */}
      <div className="flex-1 min-h-0 flex flex-col md:flex-row overflow-hidden">
        {/* Left Sidebar: Tenant Directory */}
        <aside className="w-full md:w-72 bg-white border-b md:border-b-0 md:border-r border-slate-200 flex flex-col min-h-0 shrink-0 max-h-48 md:max-h-none">
          <div className="p-3 border-b border-slate-200">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search shop or key..."
                className="w-full pl-8 pr-3 py-1.5 rounded-lg border border-slate-200 bg-slate-50 text-xs focus:outline-none focus:bg-white focus:border-emerald-700"
              />
            </div>
          </div>
          <div className="flex-1 overflow-y-auto divide-y divide-slate-100">
            {filteredTenants.length === 0 ? (
              <div className="p-5 text-center space-y-2">
                <div className="text-xs text-slate-500">
                  {isLocalDraftMode ? 'No local draft licenses yet' : 'No licenses found'}
                </div>
                <button
                  type="button"
                  onClick={startNewLicense}
                  className="text-xs font-semibold text-emerald-700 hover:underline"
                >
                  Add first shop / license
                </button>
              </div>
            ) : (
              filteredTenants.map((t) => {
                const active = !isCreating && selectedKey === t.licenseKey;
                const statusColor =
                  t.status === 'active'
                    ? 'text-emerald-700'
                    : t.status === 'suspended'
                    ? 'text-rose-700'
                    : 'text-amber-700';
                return (
                  <button
                    key={t.licenseKey}
                    type="button"
                    onClick={() => {
                      populateEditor(t);
                      if (activeTab === 'licenses') setActiveTab('editor');
                    }}
                    className={`w-full px-4 py-3 text-left transition-colors ${
                      active ? 'bg-slate-100' : 'hover:bg-slate-50'
                    }`}
                  >
                    <div className="text-xs font-bold text-slate-900 truncate">{t.shopName}</div>
                    <div className="flex items-center gap-1.5 text-[11px] text-slate-500 mt-0.5 tabular-nums">
                      <span className="font-mono">{t.licenseKey}</span>
                      <span aria-hidden="true">·</span>
                      <span className={`font-semibold capitalize ${statusColor}`}>{t.status}</span>
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </aside>

        {/* Right Detail Panel */}
        <main className="flex-1 min-h-0 overflow-y-auto p-3 sm:p-6">
          <div className="max-w-5xl mx-auto space-y-5">
            {!configured && (
              <div className="px-4 py-3 rounded-lg border border-amber-200 bg-amber-50 text-amber-900 text-xs flex items-start gap-2.5">
                <AlertCircle className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
                <div className="space-y-0.5">
                  <div className="font-bold">Master Firebase Not Yet Connected — Local Draft Preview</div>
                  <div className="text-[11px] text-amber-800">
                    The licenses table remains visible and usable for drafting shops and testing Client BYOF Firebase configs. Offline POS, SQLite, and OneDrive snapshots continue with zero interruption.
                  </div>
                </div>
              </div>
            )}

            {/* Separate error banners per Firestore collection (never blocks + Add Shop / License) */}
            {(collectionErrors.tenants || collectionErrors.devices || collectionErrors.license_audit_logs) && (
              <div className="space-y-2">
                {collectionErrors.tenants && (
                  <div className="px-4 py-2.5 rounded-lg border border-rose-200 bg-rose-50 text-rose-900 text-xs flex items-start justify-between gap-2">
                    <div>
                      <span className="font-bold font-mono">tenants:</span>{' '}
                      <span>{collectionErrors.tenants}</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => setCollectionErrors((p) => ({ ...p, tenants: undefined }))}
                      className="text-rose-400 hover:text-rose-700 shrink-0"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                )}
                {collectionErrors.devices && (
                  <div className="px-4 py-2.5 rounded-lg border border-amber-200 bg-amber-50 text-amber-900 text-xs flex items-start justify-between gap-2">
                    <div>
                      <span className="font-bold font-mono">tenants/*/devices:</span>{' '}
                      <span>{collectionErrors.devices}</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => setCollectionErrors((p) => ({ ...p, devices: undefined }))}
                      className="text-amber-500 hover:text-amber-800 shrink-0"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                )}
                {collectionErrors.license_audit_logs && (
                  <div className="px-4 py-2.5 rounded-lg border border-amber-200 bg-amber-50 text-amber-900 text-xs flex items-start justify-between gap-2">
                    <div>
                      <span className="font-bold font-mono">license_audit_logs:</span>{' '}
                      <span>{collectionErrors.license_audit_logs}</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => setCollectionErrors((p) => ({ ...p, license_audit_logs: undefined }))}
                      className="text-amber-500 hover:text-amber-800 shrink-0"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                )}
              </div>
            )}

            {notice && (
              <div
                className={`px-4 py-2.5 rounded-lg border text-xs font-medium flex items-center justify-between gap-2 ${
                  notice.tone === 'err'
                    ? 'bg-rose-50 border-rose-200 text-rose-800'
                    : notice.tone === 'warn'
                    ? 'bg-amber-50 border-amber-200 text-amber-900'
                    : 'bg-emerald-50 border-emerald-200 text-emerald-900'
                }`}
              >
                <span>{notice.text}</span>
                <button type="button" onClick={() => setNotice(null)} className="text-slate-400 hover:text-slate-700">
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )}

            {/* Segmented Tab Bar */}
            <div className="flex flex-wrap items-center justify-between gap-2.5">
              <div className="flex items-center gap-1 p-1 bg-slate-200/70 rounded-lg overflow-x-auto whitespace-nowrap flex-nowrap max-w-full">
                {(
                  [
                    ['licenses', `Licenses (${filteredTenants.length})`],
                    ['editor', isCreating ? 'New Shop / License' : 'Edit License & BYOF'],
                    ['devices', `Devices & Kick (${displayedDevices.length})`],
                    ['audit', `Audit Log (${tenantLogs.length})`],
                  ] as const
                ).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setActiveTab(id)}
                    className={`px-3 py-1.5 rounded-md text-xs font-semibold transition-colors whitespace-nowrap ${
                      activeTab === id
                        ? 'bg-white text-slate-900 shadow-sm'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <div className="text-xs text-slate-500 tabular-nums">
                {tenants.length} shops · {devices.filter((d) => !d.kicked).length} active seats
              </div>
            </div>

            {/* TAB 1: Always-Rendered Licenses Table */}
            {activeTab === 'licenses' && (
              <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
                <div className="px-5 py-3.5 border-b border-slate-100 flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="text-sm font-bold text-slate-900">Shops &amp; Licenses Registry</h2>
                    <p className="text-[11px] text-slate-500">
                      {configured
                        ? 'Live records from Master Firebase (tenants collection)'
                        : 'Local draft table (connect Master Firebase to sync across terminals)'}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={startNewLicense}
                    className="px-3 py-1.5 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold inline-flex items-center gap-1.5"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>Add Shop / License</span>
                  </button>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[780px] text-xs">
                    <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                      <tr>
                        <th className="px-4 py-2.5 text-left font-semibold">Shop</th>
                        <th className="px-4 py-2.5 text-left font-semibold">License Key</th>
                        <th className="px-4 py-2.5 text-left font-semibold">Status</th>
                        <th className="px-4 py-2.5 text-left font-semibold">Expiry</th>
                        <th className="px-4 py-2.5 text-left font-semibold">Seats / Users</th>
                        <th className="px-4 py-2.5 text-left font-semibold">Quotas</th>
                        <th className="px-4 py-2.5 text-left font-semibold">BYOF Cloud</th>
                        <th className="px-4 py-2.5 text-right font-semibold">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {filteredTenants.length === 0 ? (
                        <tr>
                          <td colSpan={8} className="px-4 py-10 text-center text-slate-500">
                            <div className="space-y-2">
                              <div className="font-medium text-slate-700">
                                {loading ? 'Loading licenses...' : 'No shops or licenses registered yet.'}
                              </div>
                              <button
                                type="button"
                                onClick={startNewLicense}
                                className="px-3.5 py-1.5 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold inline-flex items-center gap-1.5"
                              >
                                <Plus className="w-3.5 h-3.5" />
                                <span>Create First Shop License</span>
                              </button>
                            </div>
                          </td>
                        </tr>
                      ) : (
                        filteredTenants.map((t) => {
                          const activeDevCount = devices.filter(
                            (d) => d.licenseKey === t.licenseKey && !d.kicked
                          ).length;
                          return (
                            <tr key={t.licenseKey} className="hover:bg-slate-50">
                              <td className="px-4 py-2.5">
                                <div className="font-bold text-slate-900">{t.shopName}</div>
                                <div className="text-[11px] text-slate-500 font-mono">{t.shopId}</div>
                              </td>
                              <td className="px-4 py-2.5 font-mono text-[11px] font-semibold text-slate-800 whitespace-nowrap">
                                {t.licenseKey}
                              </td>
                              <td className="px-4 py-2.5 whitespace-nowrap">
                                <span
                                  className={`px-2 py-0.5 rounded border text-[11px] font-semibold capitalize ${statusPillClasses(t.status)}`}
                                >
                                  {t.status}
                                </span>
                              </td>
                              <td className="px-4 py-2.5 font-mono text-[11px] text-slate-700 tabular-nums whitespace-nowrap">
                                {(t.expiresAt || '').slice(0, 10) || '—'}
                              </td>
                              <td className="px-4 py-2.5 tabular-nums text-slate-700 whitespace-nowrap">
                                {configured ? `${activeDevCount}/` : ''}
                                {t.maxDevices} dev · {t.maxUsers ?? t.quotas?.maxUsers ?? 10} usr
                              </td>
                              <td className="px-4 py-2.5 tabular-nums text-[11px] text-slate-600 whitespace-nowrap">
                                {t.quotas?.storageMb || 500} MB · {t.quotas?.monthlyAiCredits ?? 100} AI
                              </td>
                              <td className="px-4 py-2.5 font-mono text-[11px] text-slate-600 whitespace-nowrap">
                                {t.clientConfig?.projectId ? (
                                  <span className="text-emerald-800 font-semibold">
                                    {t.clientConfig.projectId}
                                  </span>
                                ) : (
                                  <span className="text-slate-400">Local-Only</span>
                                )}
                              </td>
                              <td className="px-4 py-2.5 text-right whitespace-nowrap">
                                <button
                                  type="button"
                                  onClick={() => {
                                    populateEditor(t);
                                    setActiveTab('editor');
                                  }}
                                  className="px-2.5 py-1 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-[11px] font-semibold text-slate-800 inline-flex items-center gap-1"
                                >
                                  <Edit3 className="w-3 h-3" />
                                  <span>Edit</span>
                                </button>
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {/* TAB 2: Create / Edit Shop & License + 6-Field BYOF Client SDK Editor */}
            {activeTab === 'editor' && (
              <form onSubmit={handleSaveLicense} className="bg-white border border-slate-200 rounded-xl p-6 space-y-5">
                <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-slate-100">
                  <h2 className="text-sm font-bold text-slate-900">
                    {isCreating ? 'Add Shop & Create License' : `Edit Shop License · ${edKey || 'New'}`}
                  </h2>
                  <div className="flex items-center gap-3">
                    {isCreating && (
                      <button
                        type="button"
                        onClick={() => setEdKey(generateLicenseKey())}
                        className="text-xs font-semibold text-emerald-700 hover:underline"
                      >
                        Regenerate Key
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setActiveTab('licenses')}
                      className="text-xs font-medium text-slate-500 hover:text-slate-800"
                    >
                      Back to Table
                    </button>
                  </div>
                </div>

                {/* Core Shop & License Fields */}
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 text-xs">
                  <div>
                    <label className="block text-[11px] font-semibold text-slate-700 mb-1">License Key</label>
                    <input
                      type="text"
                      required
                      disabled={!isCreating && Boolean(selectedKey)}
                      value={edKey}
                      onChange={(e) => setEdKey(e.target.value.toUpperCase())}
                      placeholder="AGRI-XXXX-XXXX"
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg font-mono uppercase disabled:bg-slate-100"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-semibold text-slate-700 mb-1">Shop Name</label>
                    <input
                      type="text"
                      required
                      value={edShopName}
                      onChange={(e) => setEdShopName(e.target.value)}
                      placeholder="e.g. Kisan Spray Center"
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-semibold text-slate-700 mb-1">Shop ID (Cloud Path)</label>
                    <input
                      type="text"
                      value={edShopId}
                      onChange={(e) => setEdShopId(e.target.value)}
                      placeholder="auto from key"
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg font-mono"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-semibold text-slate-700 mb-1">Status</label>
                    <select
                      value={edStatus}
                      onChange={(e) => setEdStatus(e.target.value as LicenseStatus)}
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white font-semibold"
                    >
                      <option value="active">Active</option>
                      <option value="suspended">Suspended</option>
                      <option value="expired">Expired</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-[11px] font-semibold text-slate-700 mb-1">Expiry Date</label>
                    <input
                      type="date"
                      required
                      value={edExpiresAt}
                      onChange={(e) => setEdExpiresAt(e.target.value)}
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg font-mono tabular-nums"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-semibold text-slate-700 mb-1">Owner Phone</label>
                    <input
                      type="text"
                      value={edOwnerPhone}
                      onChange={(e) => setEdOwnerPhone(e.target.value)}
                      placeholder="03XXXXXXXXX"
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg tabular-nums"
                    />
                  </div>
                </div>

                {/* Quick Expiry Extension Buttons */}
                <div className="flex flex-wrap items-center gap-2 text-[11px]">
                  <span className="text-slate-500 font-medium">Quick Extend:</span>
                  {[30, 90, 365].map((days) => (
                    <button
                      key={days}
                      type="button"
                      onClick={() => setEdExpiresAt(addDaysIso(edExpiresAt, days))}
                      className="px-2.5 py-1 rounded border border-slate-200 bg-slate-50 hover:bg-slate-100 font-semibold text-slate-700 tabular-nums"
                    >
                      +{days === 365 ? '1 Year' : `${days} Days`}
                    </button>
                  ))}
                </div>

                {/* Quotas & Limits */}
                <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 pt-3 border-t border-slate-100 text-xs">
                  <div>
                    <label className="block text-[11px] font-semibold text-slate-700 mb-1">Max Devices</label>
                    <input
                      type="number"
                      min={1}
                      max={500}
                      value={edMaxDevices}
                      onChange={(e) => setEdMaxDevices(e.target.value)}
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg font-bold tabular-nums"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-semibold text-slate-700 mb-1">Max Users</label>
                    <input
                      type="number"
                      min={1}
                      max={500}
                      value={edMaxUsers}
                      onChange={(e) => setEdMaxUsers(e.target.value)}
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg font-bold tabular-nums"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-semibold text-slate-700 mb-1">Storage Quota (MB)</label>
                    <input
                      type="number"
                      min={50}
                      value={edStorageMb}
                      onChange={(e) => setEdStorageMb(e.target.value)}
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg font-bold tabular-nums"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-semibold text-slate-700 mb-1">Monthly AI Credits</label>
                    <input
                      type="number"
                      min={0}
                      value={edAiCredits}
                      onChange={(e) => setEdAiCredits(e.target.value)}
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg font-bold tabular-nums"
                    />
                  </div>
                </div>

                {/* Initial Owner Setup (Provision / Reset Shop Owner Offline PIN) */}
                <div className="pt-4 border-t border-slate-100 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <div className="text-xs font-bold text-slate-900">
                        Initial Owner Setup (Offline Sign-In Provisioning)
                      </div>
                      <p className="text-[11px] text-slate-500">
                        Provision the shop Owner account for first launch and offline PIN login. PINs are stored exclusively as salted SHA-256 hashes.
                      </p>
                    </div>
                    {edExistingOwner && (
                      <span className="px-2 py-0.5 rounded border border-emerald-200 bg-emerald-50 text-emerald-800 text-[11px] font-semibold">
                        PIN configured · {(edExistingOwner.resetAt || edExistingOwner.updatedAt || '').slice(0, 10)}
                      </span>
                    )}
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
                    <div>
                      <label className="block text-[11px] font-semibold text-slate-700 mb-1">Owner Name</label>
                      <input
                        type="text"
                        value={edOwnerName}
                        onChange={(e) => setEdOwnerName(e.target.value)}
                        placeholder="Shop Owner"
                        className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-semibold text-slate-700 mb-1">Owner Username / Staff ID</label>
                      <input
                        type="text"
                        value={edOwnerUsername}
                        onChange={(e) => setEdOwnerUsername(e.target.value.toUpperCase())}
                        placeholder="OWNER"
                        className="w-full px-3 py-2 border border-slate-300 rounded-lg font-mono uppercase"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                        {edExistingOwner ? 'Reset Owner PIN (leave blank to keep)' : 'Initial Owner PIN (4–16 chars)'}
                      </label>
                      <input
                        type="password"
                        autoComplete="new-password"
                        value={edOwnerPin}
                        onChange={(e) => setEdOwnerPin(e.target.value)}
                        placeholder={edExistingOwner ? '•••• (unchanged)' : 'Enter initial PIN'}
                        className="w-full px-3 py-2 border border-slate-300 rounded-lg font-mono"
                      />
                    </div>
                  </div>
                </div>

                {/* Client BYOF Firebase SDK Editor (6 Inputs + JSON/JS Paste + Live Test) */}
                <div className="pt-4 border-t border-slate-100 space-y-3.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <label className="block text-xs font-bold text-slate-900">
                        Client BYOF Firebase SDK Config (optional)
                      </label>
                      <p className="text-[11px] text-slate-500">
                        Enter the 6 Firebase web SDK values directly or paste a JSON / JS snippet below. Leave blank for 100% Local-Only tenants.
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={handleClearClientConfig}
                        className="px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-[11px] font-semibold text-slate-700"
                      >
                        Clear
                      </button>
                      <button
                        type="button"
                        disabled={testingClientCfg}
                        onClick={handleTestClientConfig}
                        className="px-3 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-[11px] font-semibold inline-flex items-center gap-1.5 disabled:opacity-50 whitespace-nowrap"
                      >
                        <Wifi className={`w-3.5 h-3.5 ${testingClientCfg ? 'animate-pulse' : ''}`} />
                        <span>{testingClientCfg ? 'Testing...' : 'Test Client Config'}</span>
                      </button>
                    </div>
                  </div>

                  {/* 6 Structured SDK Inputs */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 text-xs">
                    {(
                      [
                        ['apiKey', 'apiKey', 'AIza...'],
                        ['authDomain', 'authDomain', 'project-id.firebaseapp.com'],
                        ['projectId', 'projectId', 'my-shop-firebase'],
                        ['storageBucket', 'storageBucket', 'project-id.firebasestorage.app'],
                        ['messagingSenderId', 'messagingSenderId', '123456789012'],
                        ['appId', 'appId', '1:123456:web:abcdef'],
                      ] as Array<[keyof ClientFirebaseConfig, string, string]>
                    ).map(([field, label, placeholder]) => (
                      <div key={field}>
                        <label className="block text-[11px] font-semibold font-mono text-slate-700 mb-1">
                          {label}
                        </label>
                        <input
                          type="text"
                          value={edClientCfg[field]}
                          onChange={(e) => updateClientCfgField(field, e.target.value)}
                          placeholder={placeholder}
                          autoComplete="off"
                          className="w-full px-3 py-1.5 border border-slate-300 rounded-lg font-mono text-[11px] focus:outline-none focus:border-emerald-700"
                        />
                      </div>
                    ))}
                  </div>

                  {/* JSON / JS Snippet Paste Helper */}
                  <div className="space-y-1.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-[11px] font-semibold text-slate-600">
                        Paste JSON or Firebase Console JS Snippet
                      </span>
                      <button
                        type="button"
                        onClick={handleApplyPastedSnippet}
                        className="px-2.5 py-1 rounded-md border border-slate-300 bg-slate-50 hover:bg-slate-100 text-[11px] font-semibold text-slate-800 inline-flex items-center gap-1"
                      >
                        <ClipboardPaste className="w-3 h-3" />
                        <span>Apply Pasted Config</span>
                      </button>
                    </div>
                    <textarea
                      rows={5}
                      value={edConfigRaw}
                      onChange={(e) => {
                        setEdConfigRaw(e.target.value);
                        setConfigValidation(null);
                      }}
                      placeholder={'const firebaseConfig = {\n  apiKey: "...",\n  authDomain: "...",\n  projectId: "...",\n  storageBucket: "...",\n  messagingSenderId: "...",\n  appId: "..."\n};'}
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg font-mono text-[11px] focus:outline-none focus:border-emerald-700"
                    />
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <label className="inline-flex items-center gap-2 text-xs font-medium text-slate-700 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={initOnTest}
                        onChange={(e) => setInitOnTest(e.target.checked)}
                        className="rounded border-slate-300 text-emerald-700"
                      />
                      <span>Initialize <code className="font-mono text-[11px]">clientApp</code> on this terminal when testing</span>
                    </label>

                    <label className="inline-flex items-center gap-2 text-xs font-semibold text-slate-800 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={edCloudSync}
                        onChange={(e) => setEdCloudSync(e.target.checked)}
                        className="rounded border-slate-300 text-emerald-700"
                      />
                      <span>Enable rolling 6-month cloud sync for this tenant</span>
                    </label>
                  </div>

                  {configValidation && (
                    <div
                      className={`px-3 py-2 rounded-lg text-[11px] font-medium flex items-center gap-1.5 border ${
                        configValidation.valid
                          ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                          : 'bg-rose-50 border-rose-200 text-rose-800'
                      }`}
                    >
                      {configValidation.valid ? (
                        <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                      ) : (
                        <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                      )}
                      <span>{configValidation.message}</span>
                    </div>
                  )}
                </div>

                <div>
                  <label className="block text-[11px] font-semibold text-slate-700 mb-1">Internal Notes</label>
                  <input
                    type="text"
                    value={edNotes}
                    onChange={(e) => setEdNotes(e.target.value)}
                    placeholder="Billing or deployment notes"
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs"
                  />
                </div>

                <div className="pt-2 flex items-center justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setActiveTab('licenses')}
                    className="px-4 py-2 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={saving}
                    className="px-5 py-2 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-50"
                  >
                    <Save className="w-3.5 h-3.5" />
                    <span>
                      {saving
                        ? 'Saving...'
                        : !configured
                        ? 'Save Local Draft'
                        : isCreating
                        ? 'Create Shop License'
                        : 'Save Changes'}
                    </span>
                  </button>
                </div>
              </form>
            )}

            {/* TAB 3: Registered Devices & Kick/Un-kick Control */}
            {activeTab === 'devices' && (
              <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
                <div className="px-5 py-3.5 border-b border-slate-100 flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="text-sm font-bold text-slate-900">
                      Registered Devices &amp; Kick Control {deviceScope === 'selected' && edKey ? `· ${edKey}` : ''}
                    </h2>
                    <p className="text-[11px] text-slate-500">
                      {deviceScope === 'selected' && edKey
                        ? `${displayedDevices.filter((d) => !d.kicked).length} / ${edMaxDevices} active seats for selected shop`
                        : `${displayedDevices.filter((d) => !d.kicked).length} active across all shops`}
                    </p>
                  </div>
                  <div className="inline-flex items-center gap-1 p-0.5 bg-slate-100 rounded-lg border border-slate-200 text-[11px]">
                    <button
                      type="button"
                      onClick={() => setDeviceScope('selected')}
                      className={`px-2.5 py-1 rounded-md font-semibold ${
                        deviceScope === 'selected' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'
                      }`}
                    >
                      Selected Shop
                    </button>
                    <button
                      type="button"
                      onClick={() => setDeviceScope('all')}
                      className={`px-2.5 py-1 rounded-md font-semibold ${
                        deviceScope === 'all' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'
                      }`}
                    >
                      All Devices ({devices.length})
                    </button>
                  </div>
                </div>
                {displayedDevices.length === 0 ? (
                  <div className="p-8 text-center text-xs text-slate-500">
                    {!configured
                      ? 'Device heartbeats require a connected Master Firebase registry.'
                      : 'No terminals have activated this license key yet.'}
                  </div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full min-w-[680px] text-xs">
                      <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                        <tr>
                          <th className="px-4 py-2.5 text-left font-semibold">Terminal</th>
                          <th className="px-4 py-2.5 text-left font-semibold">License Key</th>
                          <th className="px-4 py-2.5 text-left font-semibold">Device ID</th>
                          <th className="px-4 py-2.5 text-left font-semibold">Last Heartbeat</th>
                          <th className="px-4 py-2.5 text-left font-semibold">Status</th>
                          <th className="px-4 py-2.5 text-right font-semibold">Action</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {displayedDevices.map((d) => (
                          <tr key={d.id} className="hover:bg-slate-50">
                            <td className="px-4 py-2.5 font-semibold text-slate-900">{d.deviceLabel}</td>
                            <td className="px-4 py-2.5 font-mono text-[11px] text-slate-700">{d.licenseKey}</td>
                            <td className="px-4 py-2.5 font-mono text-[11px] text-slate-600 select-all">
                              {d.deviceId}
                            </td>
                            <td className="px-4 py-2.5 font-mono text-[11px] text-slate-500 tabular-nums whitespace-nowrap">
                              {formatTs(d.lastHeartbeatAt || d.lastSeenAt)}
                            </td>
                            <td className={`px-4 py-2.5 font-semibold whitespace-nowrap ${d.kicked ? 'text-rose-700' : 'text-emerald-700'}`}>
                              {d.kicked ? 'Kicked' : 'Active'}
                            </td>
                            <td className="px-4 py-2.5 text-right whitespace-nowrap">
                              <button
                                type="button"
                                disabled={!configured || !isAdmin}
                                onClick={() => handleToggleKickDevice(d)}
                                className={`px-3 py-1 rounded-lg text-[11px] font-semibold inline-flex items-center gap-1 border disabled:opacity-40 ${
                                  d.kicked
                                    ? 'border-emerald-300 bg-emerald-50 hover:bg-emerald-100 text-emerald-800'
                                    : 'border-rose-200 bg-rose-50 hover:bg-rose-100 text-rose-700'
                                }`}
                              >
                                {d.kicked ? (
                                  <>
                                    <RotateCcw className="w-3 h-3" />
                                    <span>Un-kick</span>
                                  </>
                                ) : (
                                  <>
                                    <MonitorX className="w-3 h-3" />
                                    <span>Kick</span>
                                  </>
                                )}
                              </button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}

            {/* TAB 4: Audit Log */}
            {activeTab === 'audit' && (
              <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
                <div className="px-5 py-3.5 border-b border-slate-100">
                  <h2 className="text-sm font-bold text-slate-900">License Audit Log</h2>
                </div>
                {tenantLogs.length === 0 ? (
                  <div className="p-8 text-center text-xs text-slate-500">No audit events recorded yet.</div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full min-w-[600px] text-xs">
                      <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                        <tr>
                          <th className="px-4 py-2 text-left font-semibold">Timestamp</th>
                          <th className="px-4 py-2 text-left font-semibold">Key</th>
                          <th className="px-4 py-2 text-left font-semibold">Action</th>
                          <th className="px-4 py-2 text-left font-semibold">Details</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {tenantLogs.map((l) => (
                          <tr key={l.id} className="hover:bg-slate-50">
                            <td className="px-4 py-2 font-mono text-[11px] text-slate-500 whitespace-nowrap tabular-nums">
                              {formatTs(l.ts)}
                            </td>
                            <td className="px-4 py-2 font-mono text-[11px] text-slate-700 whitespace-nowrap">
                              {l.licenseKey || '—'}
                            </td>
                            <td className="px-4 py-2 font-semibold text-slate-900 whitespace-nowrap">{l.action}</td>
                            <td className="px-4 py-2 text-slate-600">{l.details}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}
          </div>
        </main>
      </div>
    </div>
  );
}
