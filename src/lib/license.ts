import {
  addDoc,
  collection,
  doc,
  getDoc,
  getDocs,
  query,
  setDoc,
  updateDoc,
  where,
} from 'firebase/firestore';
import {
  getMasterFirebaseHandles,
  initClientFirebase,
  isValidFirebaseConfig,
  resetClientFirebase,
} from './firebase.ts';
import { isValidInitialOwnerConfig, provisionInitialOwnerLocally } from './offlineAuth.ts';
import type {
  ClientFirebaseConfig,
  InitialOwnerConfig,
  LicenseBlockReason,
  LicenseSession,
  LicenseState,
  LicenseStatus,
  TenantDeviceRecord,
} from '../types/domain.ts';

export const LICENSE_STORAGE_KEY = 'agriledger_license_state';
export const LICENSE_SESSION_KEY = 'agriledger_license_session_v2';
export const DEVICE_ID_STORAGE_KEY = 'agriledger_device_id';
export const LICENSE_CONTACT_PHONE = '03336305066';
export const HEARTBEAT_INTERVAL_MS = 30 * 60 * 1000; // 30 minutes
export const MAINTENANCE_LOCK_MESSAGE = `Software need maintenance, kindly contact team ${LICENSE_CONTACT_PHONE}`;
export const TRIAL_EXPIRED_MESSAGE = `Your 7-day trial has expired. Please contact the administrator at ${LICENSE_CONTACT_PHONE} to activate your license.`;

const CLOCK_ROLLBACK_TOLERANCE_MS = 5 * 60 * 1000; // 5 minutes

// ---------------------------------------------------------------------------
// Device ID & Cached LicenseSession Persistence
// ---------------------------------------------------------------------------

function createUuidLike(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `dev-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function getOrCreateDeviceId(): string {
  try {
    const existing = window.localStorage.getItem(DEVICE_ID_STORAGE_KEY);
    if (existing && existing.trim().length >= 8) return existing.trim();
    const next = `trm_${createUuidLike()}`;
    window.localStorage.setItem(DEVICE_ID_STORAGE_KEY, next);
    return next;
  } catch {
    return `trm_ephemeral_${createUuidLike()}`;
  }
}

export function getDeviceDocId(licenseKey: string, deviceId: string): string {
  const safeKey = licenseKey.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '_');
  const safeDev = deviceId.trim().replace(/[^A-Za-z0-9_-]/g, '_');
  return `${safeKey}__${safeDev}`;
}

export function createLocalOnlySession(): LicenseSession {
  return {
    mode: 'local_only',
    deviceId: getOrCreateDeviceId(),
    status: 'active',
    expiresAt: '2099-12-31T23:59:59.000Z',
    maxDevices: 1,
    cloudSyncEnabled: false,
    clientConfig: null,
    kicked: false,
    seatLimitExceeded: false,
    offlineGraceActive: true,
  };
}

export function readLicenseSession(): LicenseSession | null {
  try {
    const raw = window.localStorage.getItem(LICENSE_SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as LicenseSession;
    if (!parsed || typeof parsed !== 'object' || !parsed.mode) return null;
    return {
      ...parsed,
      deviceId: parsed.deviceId || getOrCreateDeviceId(),
    };
  } catch {
    return null;
  }
}

export function saveLicenseSession(session: LicenseSession): LicenseSession {
  const normalized: LicenseSession = {
    ...session,
    deviceId: session.deviceId || getOrCreateDeviceId(),
  };
  try {
    window.localStorage.setItem(LICENSE_SESSION_KEY, JSON.stringify(normalized));
  } catch {
    // Ignore storage quota restrictions
  }
  return normalized;
}

export function hasChosenTerminalMode(): boolean {
  return readLicenseSession() !== null;
}

/**
 * Mandatory offline-safe license guard:
 * Returns true ONLY when a valid, activated, non-expired, non-suspended,
 * non-kicked licensed session exists locally.
 */
export function hasValidActiveLicense(session: LicenseSession | null): boolean {
  if (!session || session.mode !== 'licensed' || !session.licenseKey) return false;
  if (session.status !== 'active') return false;
  if (session.kicked === true || session.seatLimitExceeded === true) return false;
  const expiresMs = Date.parse(session.expiresAt || '');
  if (!Number.isFinite(expiresMs) || Date.now() > expiresMs) return false;
  return true;
}

export function continueInLocalOnlyMode(): LicenseSession {
  const session = createLocalOnlySession();
  saveLicenseSession(session);
  void resetClientFirebase();
  return session;
}

export async function clearLicenseSessionToLocalOnly(): Promise<LicenseSession> {
  await resetClientFirebase();
  return continueInLocalOnlyMode();
}

export function shouldRunHeartbeat(session: LicenseSession | null): boolean {
  if (!session || session.mode !== 'licensed' || !session.licenseKey) return false;
  if (typeof navigator !== 'undefined' && !navigator.onLine) return false;
  const lastMs = Date.parse(session.lastVerifiedAt || '');
  if (!Number.isFinite(lastMs)) return true;
  return Date.now() - lastMs >= HEARTBEAT_INTERVAL_MS;
}

export function evaluateRemoteSessionLock(session: LicenseSession | null): {
  blocked: boolean;
  blockReason: LicenseBlockReason;
} {
  if (!session || session.mode === 'local_only') {
    return { blocked: false, blockReason: 'none' };
  }
  if (session.kicked === true) {
    return { blocked: true, blockReason: 'kicked' };
  }
  if (session.seatLimitExceeded === true) {
    return { blocked: true, blockReason: 'seat_limit' };
  }
  if (session.status === 'suspended') {
    return { blocked: true, blockReason: 'suspended' };
  }
  if (session.status === 'expired') {
    return { blocked: true, blockReason: 'expired' };
  }
  const expiresMs = Date.parse(session.expiresAt || '');
  if (Number.isFinite(expiresMs) && Date.now() > expiresMs) {
    return { blocked: true, blockReason: 'expired' };
  }
  return { blocked: false, blockReason: 'none' };
}

export function normalizeLicenseKey(input: string): string {
  return input.trim().toUpperCase().replace(/\s+/g, '');
}

const FIRESTORE_READ_TIMEOUT_MS = 12_000;
const FIRESTORE_SEAT_CHECK_TIMEOUT_MS = 5_000;
const FIRESTORE_WRITE_TIMEOUT_MS = 10_000;

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      const err = new Error(`${label} timed out after ${Math.round(ms / 1000)}s.`) as Error & { code?: string };
      err.code = 'TIMEOUT';
      reject(err);
    }, ms);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

/**
 * Validates a license key against Master Firebase (`tenants/{licenseKey}`),
 * checks active status, expiry, and `maxDevices` seat limit, registers/updates
 * the device heartbeat doc, persists `LicenseSession`, and dynamically
 * initializes `clientApp` when BYOF config is provided.
 */
export async function validateAndActivateLicense(
  rawKey: string,
  deviceLabel?: string
): Promise<{
  ok: boolean;
  session?: LicenseSession;
  error?: string;
  errorCode?: string;
  lockReason?: LicenseBlockReason;
}> {
  const licenseKey = normalizeLicenseKey(rawKey);
  if (licenseKey.length < 4) {
    return { ok: false, errorCode: 'INVALID_KEY_FORMAT', error: 'Enter a valid license key (minimum 4 characters).' };
  }

  const handles = getMasterFirebaseHandles();
  if (!handles) {
    return {
      ok: false,
      errorCode: 'MASTER_NOT_CONFIGURED',
      error: 'Cloud licensing server is not configured on this build.',
    };
  }

  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    return {
      ok: false,
      errorCode: 'OFFLINE',
      error: 'Internet connection is required for initial license activation.',
    };
  }

  const deviceId = getOrCreateDeviceId();
  const nowIso = new Date().toISOString();
  const cleanLabel = (deviceLabel || '').trim() || `Counter Terminal (${deviceId.slice(-6)})`;

  try {
    const tenantRef = doc(handles.db, 'tenants', licenseKey);
    const tenantSnap = await withTimeout(
      getDoc(tenantRef),
      FIRESTORE_READ_TIMEOUT_MS,
      'License lookup'
    );
    if (!tenantSnap.exists()) {
      return {
        ok: false,
        errorCode: 'TENANT_NOT_FOUND',
        error: `License key "${licenseKey}" was not found. Check the key or contact ${LICENSE_CONTACT_PHONE}.`,
      };
    }

    const t = tenantSnap.data() as Record<string, unknown>;
    const status = (t.status as LicenseStatus) || 'active';
    const expiresAt = typeof t.expiresAt === 'string' ? t.expiresAt : '';
    const maxDevices = Math.max(1, Math.floor(Number(t.maxDevices || 1)));
    const quotasObj = (t.quotas && typeof t.quotas === 'object' ? t.quotas : {}) as Record<string, unknown>;
    const maxUsers = Math.max(1, Math.floor(Number(t.maxUsers || quotasObj.maxUsers || 10)));
    const shopId = typeof t.shopId === 'string' && t.shopId.trim() ? t.shopId.trim() : licenseKey.toLowerCase();
    const shopName = typeof t.shopName === 'string' && t.shopName.trim() ? t.shopName.trim() : 'AgriLedger Shop';
    const cloudSyncEnabled = t.cloudSyncEnabled === true;
    const rawClientConfig = t.clientConfig;
    const clientConfig: ClientFirebaseConfig | null = isValidFirebaseConfig(rawClientConfig)
      ? rawClientConfig
      : null;
    const initialOwner: InitialOwnerConfig | null = isValidInitialOwnerConfig(t.initialOwner)
      ? (t.initialOwner as InitialOwnerConfig)
      : null;

    const quotas = {
      storageMb: Math.max(50, Number(quotasObj.storageMb || 500)),
      monthlyAiCredits: Math.max(0, Number(quotasObj.monthlyAiCredits || 100)),
      maxUsers,
    };

    const expiresMs = Date.parse(expiresAt);
    const isPastExpiry = Number.isFinite(expiresMs) && Date.now() > expiresMs;

    if (status === 'suspended') {
      return {
        ok: false,
        errorCode: 'LICENSE_SUSPENDED',
        lockReason: 'suspended',
        error: `This license is suspended. Kindly contact ${LICENSE_CONTACT_PHONE}.`,
      };
    }
    if (status === 'expired' || isPastExpiry) {
      return {
        ok: false,
        errorCode: 'LICENSE_EXPIRED',
        lockReason: 'expired',
        error: `This license expired on ${expiresAt.slice(0, 10) || 'an earlier date'}. Kindly contact ${LICENSE_CONTACT_PHONE}.`,
      };
    }

    // Check existing device doc under tenants/{licenseKey}/devices/{deviceId}
    const devRef = doc(handles.db, 'tenants', licenseKey, 'devices', deviceId);
    const devSnap = await withTimeout(
      getDoc(devRef),
      FIRESTORE_READ_TIMEOUT_MS,
      'Device status check'
    );
    const existingDevice = devSnap.exists() ? (devSnap.data() as Partial<TenantDeviceRecord>) : null;

    if (existingDevice?.kicked === true) {
      return {
        ok: false,
        errorCode: 'DEVICE_KICKED',
        lockReason: 'kicked',
        error: `This terminal has been removed/kicked by the administrator. Kindly contact ${LICENSE_CONTACT_PHONE}.`,
      };
    }

    if (!existingDevice) {
      // Best-effort seat count check (terminals cannot list devices under strict rules; enforce on admin side if denied)
      try {
        const q = query(
          collection(handles.db, 'tenants', licenseKey, 'devices'),
          where('kicked', '==', false)
        );
        const activeDevs = await withTimeout(
          getDocs(q),
          FIRESTORE_SEAT_CHECK_TIMEOUT_MS,
          'Seat count check'
        );
        if (activeDevs.size >= maxDevices) {
          return {
            ok: false,
            errorCode: 'SEAT_LIMIT_EXCEEDED',
            lockReason: 'seat_limit',
            error: `Seat limit reached (${activeDevs.size}/${maxDevices} active devices). Free a seat or contact ${LICENSE_CONTACT_PHONE}.`,
          };
        }
      } catch {
        // Non-admin terminals cannot list other devices under firestore.master.rules — proceed with own registration
      }

      await withTimeout(
        setDoc(devRef, {
          tenantId: licenseKey,
          licenseKey,
          deviceId,
          label: cleanLabel,
          deviceLabel: cleanLabel,
          appVersion: '1.0.0',
          kicked: false,
          firstSeenAt: nowIso,
          lastSeenAt: nowIso,
          lastHeartbeatAt: nowIso,
        }),
        FIRESTORE_WRITE_TIMEOUT_MS,
        'Terminal registration'
      );
    } else {
      await withTimeout(
        updateDoc(devRef, {
          label: existingDevice.deviceLabel || cleanLabel,
          appVersion: '1.0.0',
          lastHeartbeatAt: nowIso,
        }),
        FIRESTORE_WRITE_TIMEOUT_MS,
        'Terminal heartbeat update'
      );
    }

    // Append license activation audit log (non-blocking if rules restrict)
    addDoc(collection(handles.db, 'license_audit_logs'), {
      tenantId: licenseKey,
      licenseKey,
      deviceId,
      action: existingDevice ? 'DEVICE_REACTIVATED' : 'DEVICE_ACTIVATED',
      details: `${cleanLabel} activated license for ${shopName}`,
      ts: nowIso,
    }).catch(() => {});

    // Dynamically initialize Client Firebase ONLY when valid BYOF config is supplied
    if (clientConfig) {
      await initClientFirebase(clientConfig);
    } else {
      await resetClientFirebase();
    }

    if (initialOwner) {
      provisionInitialOwnerLocally(initialOwner);
    }

    const session = saveLicenseSession({
      mode: 'licensed',
      deviceId,
      deviceLabel: existingDevice?.deviceLabel || cleanLabel,
      licenseKey,
      tenantId: licenseKey,
      shopId,
      shopName,
      status: 'active',
      expiresAt,
      maxDevices,
      maxUsers,
      quotas,
      clientConfig,
      cloudSyncEnabled: Boolean(cloudSyncEnabled && clientConfig),
      initialOwner,
      kicked: false,
      seatLimitExceeded: false,
      lastVerifiedAt: nowIso,
      lastHeartbeatAt: nowIso,
      offlineGraceActive: false,
    });

    return { ok: true, session };
  } catch (err) {
    const fbCode = typeof (err as { code?: unknown })?.code === 'string' ? (err as { code: string }).code : '';
    const raw = err instanceof Error ? err.message : 'Unable to reach licensing server.';
    const lower = raw.toLowerCase();
    const errorCode = fbCode || (lower.includes('offline') || lower.includes('network') || lower.includes('unavailable') ? 'NETWORK_UNAVAILABLE' : 'ACTIVATION_ERROR');
    if (fbCode === 'TIMEOUT' || lower.includes('timed out')) {
      return {
        ok: false,
        errorCode: 'TIMEOUT',
        error: `Verification timed out [TIMEOUT] while contacting licensing server for "${licenseKey}". Check your internet connection and tap Verify & Activate Terminal again.`,
      };
    }
    if (fbCode === 'permission-denied' || lower.includes('missing or insufficient permissions')) {
      return {
        ok: false,
        errorCode: fbCode || 'permission-denied',
        error: `Permission denied verifying license key "${licenseKey}" [${fbCode || 'permission-denied'}]. Confirm firestore.master.rules allow terminal reads on tenants/${licenseKey}.`,
      };
    }
    if (lower.includes('offline') || lower.includes('network') || lower.includes('unavailable')) {
      return {
        ok: false,
        errorCode,
        error: `Licensing server is unreachable right now [${errorCode}]. Check your internet connection and try again.`,
      };
    }
    return { ok: false, errorCode, error: `${raw} [${errorCode}]` };
  }
}

/**
 * Re-verifies a cached licensed session with Master Firebase.
 * OFFLINE-FIRST GUARANTEE:
 *  - If offline or network fails, NEVER locks the terminal!
 *  - Immediately locks ONLY when server explicitly returns suspended, expired, or kicked === true.
 */
export async function verifyLicenseHeartbeat(force = false): Promise<{
  session: LicenseSession;
  checkedOnline: boolean;
  locked: boolean;
  blockReason: LicenseBlockReason;
  errorCode?: string;
  errorMessage?: string;
}> {
  const current = readLicenseSession() || createLocalOnlySession();
  if (current.mode !== 'licensed' || !current.licenseKey) {
    return { session: current, checkedOnline: false, locked: false, blockReason: 'none' };
  }

  // Always check local expiry even offline (never lock solely for missing internet)
  if (!force && !shouldRunHeartbeat(current)) {
    const evalRes = evaluateRemoteSessionLock(current);
    return {
      session: current,
      checkedOnline: false,
      locked: evalRes.blocked,
      blockReason: evalRes.blockReason,
    };
  }

  const handles = getMasterFirebaseHandles();
  if (!handles || (typeof navigator !== 'undefined' && !navigator.onLine)) {
    const graceSession = saveLicenseSession({ ...current, offlineGraceActive: true });
    const evalRes = evaluateRemoteSessionLock(graceSession);
    return {
      session: graceSession,
      checkedOnline: false,
      locked: evalRes.blocked,
      blockReason: evalRes.blockReason,
    };
  }

  const nowIso = new Date().toISOString();
  try {
    const tenantSnap = await withTimeout(
      getDoc(doc(handles.db, 'tenants', current.licenseKey)),
      FIRESTORE_READ_TIMEOUT_MS,
      'License heartbeat lookup'
    );
    const devRef = doc(handles.db, 'tenants', current.licenseKey, 'devices', current.deviceId);
    const devSnap = await withTimeout(
      getDoc(devRef),
      FIRESTORE_READ_TIMEOUT_MS,
      'Device heartbeat lookup'
    );

    if (!tenantSnap.exists()) {
      const updated = saveLicenseSession({
        ...current,
        status: 'suspended',
        lastVerifiedAt: nowIso,
        offlineGraceActive: false,
      });
      return {
        session: updated,
        checkedOnline: true,
        locked: true,
        blockReason: 'suspended',
        errorCode: 'TENANT_NOT_FOUND',
        errorMessage: `License key "${current.licenseKey}" was not found on licensing server.`,
      };
    }

    const t = tenantSnap.data() as Record<string, unknown>;
    const status = (t.status as LicenseStatus) || 'active';
    const expiresAt = typeof t.expiresAt === 'string' ? t.expiresAt : current.expiresAt;
    const maxDevices = Math.max(1, Math.floor(Number(t.maxDevices || current.maxDevices || 1)));
    const quotasObj = (t.quotas && typeof t.quotas === 'object' ? t.quotas : {}) as Record<string, unknown>;
    const maxUsers = Math.max(1, Math.floor(Number(t.maxUsers || quotasObj.maxUsers || current.maxUsers || 10)));
    const shopId = typeof t.shopId === 'string' && t.shopId.trim() ? t.shopId.trim() : current.shopId;
    const shopName = typeof t.shopName === 'string' && t.shopName.trim() ? t.shopName.trim() : current.shopName;
    const rawCfg = t.clientConfig;
    const clientConfig: ClientFirebaseConfig | null = isValidFirebaseConfig(rawCfg) ? rawCfg : null;
    const initialOwner: InitialOwnerConfig | null = isValidInitialOwnerConfig(t.initialOwner)
      ? (t.initialOwner as InitialOwnerConfig)
      : current.initialOwner || null;
    const cloudSyncEnabled = Boolean(t.cloudSyncEnabled === true && clientConfig);
    const kicked = devSnap.exists() ? (devSnap.data() as Partial<TenantDeviceRecord>).kicked === true : false;

    if (devSnap.exists() && !kicked) {
      updateDoc(devRef, { lastHeartbeatAt: nowIso }).catch(() => {});
    }

    // Re-init or cleanly tear down clientApp if tenant config changed
    const isPastExpiry = Number.isFinite(Date.parse(expiresAt)) && Date.now() > Date.parse(expiresAt);
    const explicitBlock = kicked || status === 'suspended' || status === 'expired' || isPastExpiry;

    if (!explicitBlock && clientConfig) {
      await initClientFirebase(clientConfig);
    } else if (!clientConfig || explicitBlock) {
      await resetClientFirebase();
    }

    if (!explicitBlock && initialOwner) {
      provisionInitialOwnerLocally(initialOwner);
    }

    const updated = saveLicenseSession({
      ...current,
      status: isPastExpiry && status === 'active' ? 'expired' : status,
      expiresAt,
      maxDevices,
      maxUsers,
      quotas: {
        storageMb: Math.max(50, Number(quotasObj.storageMb || current.quotas?.storageMb || 500)),
        monthlyAiCredits: Math.max(0, Number(quotasObj.monthlyAiCredits ?? current.quotas?.monthlyAiCredits ?? 100)),
        maxUsers,
      },
      shopId,
      shopName,
      clientConfig,
      cloudSyncEnabled,
      initialOwner,
      kicked,
      seatLimitExceeded: false,
      lastVerifiedAt: nowIso,
      lastHeartbeatAt: nowIso,
      offlineGraceActive: false,
    });

    const evalRes = evaluateRemoteSessionLock(updated);
    const lockErrorCode =
      evalRes.blockReason === 'kicked'
        ? 'DEVICE_KICKED'
        : evalRes.blockReason === 'expired'
          ? 'LICENSE_EXPIRED'
          : evalRes.blockReason === 'suspended'
            ? 'LICENSE_SUSPENDED'
            : evalRes.blockReason === 'seat_limit'
              ? 'SEAT_LIMIT_EXCEEDED'
              : undefined;
    return {
      session: updated,
      checkedOnline: true,
      locked: evalRes.blocked,
      blockReason: evalRes.blockReason,
      ...(lockErrorCode ? { errorCode: lockErrorCode } : {}),
    };
  } catch (err) {
    // Network / transient Firestore error -> STAY IN OFFLINE GRACE (never block POS!)
    const fbCode = typeof (err as { code?: unknown })?.code === 'string' ? (err as { code: string }).code : '';
    const msg = err instanceof Error ? err.message : String(err);
    const graceSession = saveLicenseSession({ ...current, offlineGraceActive: true });
    const evalRes = evaluateRemoteSessionLock(graceSession);
    return {
      session: graceSession,
      checkedOnline: false,
      locked: evalRes.blocked,
      blockReason: evalRes.blockReason,
      errorCode: fbCode || 'NETWORK_OR_FIRESTORE_ERROR',
      errorMessage: msg,
    };
  }
}

/**
 * Restores the named 'clientApp' instance from a cached LicenseSession at startup
 * without requiring internet connectivity.
 */
export async function bootstrapClientFirebaseFromSession(): Promise<LicenseSession | null> {
  const session = readLicenseSession();
  if (!session || session.mode !== 'licensed' || !session.clientConfig) {
    return session;
  }
  const evalRes = evaluateRemoteSessionLock(session);
  if (evalRes.blocked) {
    await resetClientFirebase();
    return session;
  }
  try {
    await initClientFirebase(session.clientConfig);
  } catch {
    // Non-fatal: POS continues in offline mode
  }
  return session;
}

// ---------------------------------------------------------------------------
// Existing Local SQLite License Helpers (100% Preserved)
// ---------------------------------------------------------------------------

export function readLocalLicense(): LicenseState | null {
  try {
    const raw = window.localStorage.getItem(LICENSE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as LicenseState;
    if (!parsed || typeof parsed !== 'object' || !parsed.mode || !parsed.expiresAt) return null;
    return evaluateLocalLicense(parsed);
  } catch {
    return null;
  }
}

export function saveLocalLicense(state: LicenseState): LicenseState {
  const evaluated = evaluateLocalLicense(state);
  try {
    window.localStorage.setItem(LICENSE_STORAGE_KEY, JSON.stringify(evaluated));
  } catch {
    // Ignore storage quota errors in restricted browsing contexts
  }
  return evaluated;
}

export function evaluateLocalLicense(state: LicenseState): LicenseState {
  const nowMs = Date.now();
  const lastSeenMs = Date.parse(state.lastSeenAt || '');
  const expiresMs = Date.parse(state.expiresAt || '');
  const clockTampered =
    state.clockTampered || (Number.isFinite(lastSeenMs) && nowMs < lastSeenMs - CLOCK_ROLLBACK_TOLERANCE_MS);
  const isPastExpiry = Number.isFinite(expiresMs) && nowMs > expiresMs;

  let blockReason: LicenseBlockReason = 'none';
  if (state.maintenanceLocked) {
    blockReason = 'maintenance';
  } else if (clockTampered) {
    blockReason = 'clock_tamper';
  } else if (state.blockReason === 'kicked' || state.blockReason === 'suspended' || state.blockReason === 'seat_limit') {
    blockReason = state.blockReason;
  } else if (state.mode === 'expired' || state.remoteStatus === 'expired') {
    blockReason = 'expired';
  } else if (state.remoteStatus === 'suspended') {
    blockReason = 'suspended';
  } else if (isPastExpiry) {
    blockReason = state.mode === 'trial_7d' ? 'trial_expired' : 'expired';
  }

  return {
    ...state,
    clockTampered,
    blocked: blockReason !== 'none',
    blockReason,
    daysRemaining:
      blockReason === 'none' && Number.isFinite(expiresMs)
        ? Math.max(0, Math.ceil((expiresMs - nowMs) / (24 * 60 * 60 * 1000)))
        : 0,
  };
}

export function getLicenseBlockMessage(state: LicenseState): { title: string; message: string; note?: string } {
  switch (state.blockReason) {
    case 'suspended':
      return {
        title: 'License Suspended',
        message: `This software license has been suspended. Please contact support at ${LICENSE_CONTACT_PHONE}.`,
        note: 'All local billing data remains safe on this computer.',
      };
    case 'kicked':
      return {
        title: 'Device Kicked',
        message: `This terminal was disconnected by the license administrator. Contact ${LICENSE_CONTACT_PHONE} to restore access.`,
        note: 'Your local SQLite database has not been modified.',
      };
    case 'seat_limit':
      return {
        title: 'Seat Limit Reached',
        message: `Maximum licensed devices are already active for this license key. Contact ${LICENSE_CONTACT_PHONE} to upgrade seats.`,
      };
    case 'expired':
      return {
        title: 'License Expired',
        message: `Your software license has expired. Please contact ${LICENSE_CONTACT_PHONE} to renew and resume.`,
      };
    case 'trial_expired':
      return {
        title: '7-Day Trial Expired',
        message: TRIAL_EXPIRED_MESSAGE,
      };
    case 'clock_tamper':
      return {
        title: 'License Verification Required',
        message: MAINTENANCE_LOCK_MESSAGE,
        note: 'System clock rollback was detected. Restore the correct date/time or unlock with Owner PIN.',
      };
    default:
      return {
        title: 'Software Maintenance Required',
        message: MAINTENANCE_LOCK_MESSAGE,
      };
  }
}

export function mergeLicenseWithRemoteSession(
  local: LicenseState | null,
  session: LicenseSession | null
): LicenseState | null {
  if (!session || session.mode !== 'licensed') return local;
  const remoteEval = evaluateRemoteSessionLock(session);
  if (!remoteEval.blocked) return local;

  const base: LicenseState = local || {
    mode: 'licensed',
    trialStartedAt: session.lastVerifiedAt || new Date().toISOString(),
    expiresAt: session.expiresAt,
    lastSeenAt: session.lastHeartbeatAt || new Date().toISOString(),
    clockTampered: false,
    maintenanceLocked: false,
    blocked: true,
    blockReason: remoteEval.blockReason,
    daysRemaining: 0,
  };

  return {
    ...base,
    blocked: true,
    blockReason: remoteEval.blockReason,
    remoteStatus: session.status,
    licenseKey: session.licenseKey,
    shopName: session.shopName,
    expiresAt: session.expiresAt || base.expiresAt,
  };
}
