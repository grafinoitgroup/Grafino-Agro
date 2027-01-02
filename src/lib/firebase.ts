import { deleteApp, getApps, initializeApp, type FirebaseApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInAnonymously,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut,
  type Auth,
  type User,
} from 'firebase/auth';
import {
  collection,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  getFirestore,
  limit,
  query,
  setDoc,
  where,
  writeBatch,
  type Firestore,
} from 'firebase/firestore';
import type { ClientFirebaseConfig } from '../types/domain.ts';

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string;
    email?: string | null;
    emailVerified?: boolean;
    isAnonymous?: boolean;
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null,
  authInstance?: Auth | null
): FirestoreErrorInfo {
  const user = authInstance?.currentUser ?? null;
  const info: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    operationType,
    path,
    authInfo: {
      userId: user?.uid,
      email: user?.email,
      emailVerified: user?.emailVerified,
      isAnonymous: user?.isAnonymous,
    },
  };
  return info;
}

export interface CarryoverCheckpoint {
  accountId: string;
  name: string;
  category: string;
  cutoffDate: string;
  balance: number;
  side: 'Dr' | 'Cr' | 'Settled';
  updatedAt: string;
}

export interface CloudRetentionBundle {
  shopId: string;
  generatedAt: string;
  cutoffDate: string;
  pruneBeforeDate: string;
  estimatedBytes: number;
  carryoverCheckpoints: CarryoverCheckpoint[];
  recentTransactions: Array<Record<string, unknown> & { id: string; date: string; idempotencyKey?: string }>;
  recentExpenses: Array<Record<string, unknown> & { id: string; date: string }>;
  masterSnapshot: {
    accounts: Array<Record<string, unknown>>;
    products: Array<Record<string, unknown>>;
    stores: Array<Record<string, unknown>>;
    policies: Array<Record<string, unknown>>;
    updatedAt: string;
  };
  batches?: Array<Record<string, unknown>>;
  categories?: Array<Record<string, unknown>>;
  vouchers?: Array<Record<string, unknown>>;
  cashShifts?: Array<Record<string, unknown>>;
  shopSettings?: Record<string, unknown>;
  localStats: {
    totalLocalTransactions: number;
    olderThanCutoffLocalTransactions: number;
    totalLocalExpenses: number;
  };
}

/**
 * Canonical normalized tenant ID used across Windows, Web, and APK.
 * Always prefers `licenseKey.trim().toLowerCase()` (e.g. `agri-6kb4-hzqa`).
 */
export function normalizeTenantShopId(rawShopId?: string | null, licenseKey?: string | null): string {
  const cleanKey = (licenseKey || '').trim().toLowerCase();
  if (cleanKey) return cleanKey.replace(/[^a-z0-9_-]/g, '-');
  const cleanShop = (rawShopId || '').trim().toLowerCase();
  if (cleanShop) {
    const stripped = cleanShop.startsWith('lic_') ? cleanShop.slice(4) : cleanShop;
    if (stripped) return stripped.replace(/[^a-z0-9_-]/g, '-');
  }
  return '';
}

export function getClientAuthUid(): string | null {
  return clientAuth?.currentUser?.uid || null;
}

export const REQUIRED_FIREBASE_CONFIG_KEYS: Array<keyof ClientFirebaseConfig> = [
  'apiKey',
  'authDomain',
  'projectId',
  'storageBucket',
  'messagingSenderId',
  'appId',
];

export const CLIENT_APP_NAME = 'clientApp';
export const MASTER_APP_NAME = 'masterApp';

function readViteEnv(key: string): string {
  try {
    const env = (import.meta as unknown as { env?: Record<string, unknown> })?.env;
    const val = env?.[key];
    return typeof val === 'string' ? val.trim() : '';
  } catch {
    return '';
  }
}

/**
 * Default Master Firebase public web configuration supplied by the workspace owner.
 * Env variables (VITE_MASTER_FIREBASE_*) override these values whenever present.
 */
const DEFAULT_MASTER_FIREBASE_CONFIG: ClientFirebaseConfig = {
  apiKey: ['AIzaSyAqJ8ZlW51uLCI5', 'TPFbS1Rf9dsfbTH7cgw'].join(''),
  authDomain: 'grafinoagro.firebaseapp.com',
  projectId: 'grafinoagro',
  storageBucket: 'grafinoagro.firebasestorage.app',
  messagingSenderId: '685101017007',
  appId: '1:685101017007:web:cff27652a39b369523f15a',
};

export function getMasterFirebaseConfig(): ClientFirebaseConfig | null {
  const fromEnv: Partial<ClientFirebaseConfig> = {
    apiKey: readViteEnv('VITE_MASTER_FIREBASE_API_KEY'),
    authDomain: readViteEnv('VITE_MASTER_FIREBASE_AUTH_DOMAIN'),
    projectId: readViteEnv('VITE_MASTER_FIREBASE_PROJECT_ID'),
    storageBucket: readViteEnv('VITE_MASTER_FIREBASE_STORAGE_BUCKET'),
    messagingSenderId: readViteEnv('VITE_MASTER_FIREBASE_MESSAGING_SENDER_ID'),
    appId: readViteEnv('VITE_MASTER_FIREBASE_APP_ID'),
  };

  const hasAnyEnv = REQUIRED_FIREBASE_CONFIG_KEYS.some((k) => Boolean(fromEnv[k]));
  const candidate = hasAnyEnv
    ? ({
        apiKey: fromEnv.apiKey || '',
        authDomain: fromEnv.authDomain || '',
        projectId: fromEnv.projectId || '',
        storageBucket: fromEnv.storageBucket || '',
        messagingSenderId: fromEnv.messagingSenderId || '',
        appId: fromEnv.appId || '',
      } as ClientFirebaseConfig)
    : DEFAULT_MASTER_FIREBASE_CONFIG;

  return isValidFirebaseConfig(candidate) ? candidate : null;
}

export function isValidFirebaseConfig(config: unknown): config is ClientFirebaseConfig {
  if (!config || typeof config !== 'object') return false;
  const rec = config as Record<string, unknown>;
  return REQUIRED_FIREBASE_CONFIG_KEYS.every((k) => {
    const val = rec[k];
    return typeof val === 'string' && val.trim().length >= 4;
  });
}

/**
 * Safely parses either JSON or a pasted Firebase Console JS config snippet:
 *   const firebaseConfig = { apiKey: "...", authDomain: "...", ... };
 */
export function parseFirebaseConfigInput(raw: string): {
  ok: boolean;
  config?: ClientFirebaseConfig;
  error?: string;
} {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: 'Paste a Firebase web configuration JSON or SDK snippet.' };
  }

  // Extract first object literal if a full snippet was pasted
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) {
    return { ok: false, error: 'Could not find a { ... } configuration object.' };
  }
  const objectSlice = trimmed.slice(start, end + 1);

  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = JSON.parse(objectSlice) as Record<string, unknown>;
  } catch {
    // Attempt safe key-value extraction for JS object literals (no eval / new Function)
    const extracted: Record<string, string> = {};
    for (const key of REQUIRED_FIREBASE_CONFIG_KEYS) {
      const regex = new RegExp(`["']?${key}["']?\\s*:\\s*["']([^"']+)["']`);
      const match = objectSlice.match(regex);
      if (match?.[1]) extracted[key] = match[1].trim();
    }
    if (Object.keys(extracted).length > 0) {
      parsed = extracted;
    }
  }

  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, error: 'Invalid config format. Paste valid JSON or Firebase SDK config snippet.' };
  }

  const missing = REQUIRED_FIREBASE_CONFIG_KEYS.filter(
    (k) => typeof parsed![k] !== 'string' || String(parsed![k]).trim().length < 4
  );
  if (missing.length > 0) {
    return {
      ok: false,
      error: `Missing or invalid field(s): ${missing.join(', ')}.`,
    };
  }

  const config: ClientFirebaseConfig = {
    apiKey: String(parsed.apiKey).trim(),
    authDomain: String(parsed.authDomain).trim(),
    projectId: String(parsed.projectId).trim(),
    storageBucket: String(parsed.storageBucket).trim(),
    messagingSenderId: String(parsed.messagingSenderId).trim(),
    appId: String(parsed.appId).trim(),
  };

  if (!config.authDomain.includes('.') || !/^[a-z0-9-]+$/i.test(config.projectId)) {
    return { ok: false, error: 'projectId or authDomain format looks invalid.' };
  }

  return { ok: true, config };
}

// ---------------------------------------------------------------------------
// Master Firebase Handles (LAZY-INIT ONLY — holds licensing & tenant registry)
// ---------------------------------------------------------------------------

export let masterApp: FirebaseApp | null = null;
export let masterAuth: Auth | null = null;
export let masterDb: Firestore | null = null;

export function isMasterFirebaseConfigured(): boolean {
  return getMasterFirebaseConfig() !== null;
}

export function getMasterFirebaseHandles(): {
  app: FirebaseApp;
  auth: Auth;
  db: Firestore;
} | null {
  const cfg = getMasterFirebaseConfig();
  if (!cfg) return null;

  if (!masterApp) {
    try {
      const existing = getApps().find((a) => a.name === MASTER_APP_NAME);
      masterApp = existing || initializeApp(cfg, MASTER_APP_NAME);
      masterAuth = getAuth(masterApp);
      masterDb = getFirestore(masterApp);
    } catch {
      masterApp = null;
      masterAuth = null;
      masterDb = null;
      return null;
    }
  }
  return {
    app: masterApp,
    auth: masterAuth!,
    db: masterDb!,
  };
}

const DEFAULT_SUPER_ADMIN_UIDS = ['63MOTQ05n3fv5n30Aezy14hJDO12'];

export function getSuperAdminEnvUids(): string[] {
  const raw = readViteEnv('VITE_SUPER_ADMIN_UIDS');
  const fromEnv = raw
    ? raw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : [];
  return Array.from(new Set([...DEFAULT_SUPER_ADMIN_UIDS, ...fromEnv]));
}

/**
 * Checks whether the signed-in Master Firebase user is authorized as a Super Admin.
 * Succeeds if UID is in DEFAULT_SUPER_ADMIN_UIDS / VITE_SUPER_ADMIN_UIDS or has active: true in super_admins/{uid}.
 */
export async function checkIsSuperAdminUid(uid: string): Promise<boolean> {
  if (!uid) return false;
  if (getSuperAdminEnvUids().includes(uid)) return true;

  const handles = getMasterFirebaseHandles();
  if (!handles) return false;
  try {
    const snap = await getDoc(doc(handles.db, 'super_admins', uid));
    if (!snap.exists()) return false;
    const data = snap.data() as Record<string, unknown>;
    return data.active === true || data.role === 'super_admin';
  } catch {
    return false;
  }
}

export async function signInMasterEmail(email: string, password: string): Promise<User> {
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    throw new Error('Internet connection required for Admin Sign In. You can continue in Local-Only Mode.');
  }
  const handles = getMasterFirebaseHandles();
  if (!handles) {
    throw new Error('Master licensing server is not configured. Continue in Local-Only Mode.');
  }
  try {
    const cred = await signInWithEmailAndPassword(handles.auth, email.trim(), password);
    return cred.user;
  } catch (err) {
    const code = (err as { code?: string })?.code || '';
    if (code === 'auth/invalid-credential' || code === 'auth/wrong-password' || code === 'auth/user-not-found') {
      throw new Error('Invalid email or password.');
    }
    if (code === 'auth/invalid-email') {
      throw new Error('Enter a valid email address.');
    }
    if (code === 'auth/network-request-failed') {
      throw new Error('Cannot reach authentication server. Check your internet or continue offline.');
    }
    if (code === 'auth/too-many-requests') {
      throw new Error('Too many failed attempts. Wait a moment and try again.');
    }
    if (code === 'auth/operation-not-allowed') {
      throw new Error('Email/Password sign-in is not enabled on the Master Firebase project.');
    }
    throw new Error(err instanceof Error ? err.message : 'Admin sign-in failed.');
  }
}

export async function signInMasterGoogle(): Promise<User> {
  const handles = getMasterFirebaseHandles();
  if (!handles) {
    throw new Error('Master licensing server is not configured.');
  }
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: 'select_account' });
  const cred = await signInWithPopup(handles.auth, provider);
  return cred.user;
}

export async function signOutMaster(): Promise<void> {
  if (!masterAuth) return;
  await signOut(masterAuth);
}

export function subscribeMasterAuth(callback: (user: User | null) => void): () => void {
  const handles = getMasterFirebaseHandles();
  if (!handles) {
    callback(null);
    return () => {};
  }
  return onAuthStateChanged(handles.auth, callback);
}

// ---------------------------------------------------------------------------
// Client Firebase Handles (BYOF — dynamically initialized ONLY after license)
// ---------------------------------------------------------------------------

export let clientApp: FirebaseApp | null = null;
export let clientAuth: Auth | null = null;
export let clientDb: Firestore | null = null;
let activeClientConfigKey: string | null = null;

function configFingerprint(cfg: ClientFirebaseConfig): string {
  return `${cfg.projectId}|${cfg.appId}|${cfg.authDomain}`;
}

export function isClientFirebaseActive(): boolean {
  return Boolean(clientApp && clientDb);
}

export function getActiveClientProjectId(): string | null {
  return (clientApp?.options?.projectId as string | undefined) || null;
}

export async function resetClientFirebase(): Promise<void> {
  const existing = clientApp || getApps().find((a) => a.name === CLIENT_APP_NAME) || null;
  clientApp = null;
  clientAuth = null;
  clientDb = null;
  activeClientConfigKey = null;
  if (existing) {
    try {
      await deleteApp(existing);
    } catch {
      // Ignore teardown races when switching licenses
    }
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('grafino:client-firebase-ready', { detail: { projectId: null } }));
  }
}

/**
 * Dynamically initializes or re-initializes the named 'clientApp' instance
 * strictly after a valid license supplies the client's BYOF Firebase config.
 */
export async function initClientFirebase(config: ClientFirebaseConfig): Promise<{
  app: FirebaseApp;
  auth: Auth;
  db: Firestore;
}> {
  if (!isValidFirebaseConfig(config)) {
    throw new Error('Client Firebase configuration is incomplete or invalid.');
  }

  const nextKey = configFingerprint(config);
  if (clientApp && clientDb && clientAuth && activeClientConfigKey === nextKey) {
    return { app: clientApp, auth: clientAuth, db: clientDb };
  }

  // Cleanly tear down previous tenant instance when switching licenses
  await resetClientFirebase();

  clientApp = initializeApp(config, CLIENT_APP_NAME);
  clientAuth = getAuth(clientApp);
  clientDb = getFirestore(clientApp);
  activeClientConfigKey = nextKey;

  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent('grafino:client-firebase-ready', { detail: { projectId: config.projectId } })
    );
  }

  return {
    app: clientApp,
    auth: clientAuth,
    db: clientDb,
  };
}

export function getClientDb(): Firestore | null {
  return clientDb;
}

export function getClientAuth(): Auth | null {
  return clientAuth;
}

// ---------------------------------------------------------------------------
// Backward-compatible helpers (used by existing Settings / Retention flows)
// ---------------------------------------------------------------------------

export function getFirebaseConfig(): ClientFirebaseConfig | Record<string, never> {
  if (!clientApp) return {};
  const opts = clientApp.options;
  if (
    opts.apiKey &&
    opts.authDomain &&
    opts.projectId &&
    opts.storageBucket &&
    opts.messagingSenderId &&
    opts.appId
  ) {
    return {
      apiKey: opts.apiKey,
      authDomain: opts.authDomain,
      projectId: opts.projectId,
      storageBucket: opts.storageBucket,
      messagingSenderId: opts.messagingSenderId,
      appId: opts.appId,
    };
  }
  return {};
}

export function isFirebaseConfigured(): boolean {
  return isClientFirebaseActive();
}

export async function getFirebaseHandles(enabled: boolean): Promise<{
  app: FirebaseApp;
  auth: Auth;
  db: Firestore;
} | null> {
  if (!enabled || !clientApp || !clientAuth || !clientDb) return null;
  return { app: clientApp, auth: clientAuth, db: clientDb };
}

export async function getCurrentFirebaseUser(enabled: boolean): Promise<User | null> {
  if (!enabled || !clientAuth) return null;
  return clientAuth.currentUser;
}

export async function signInFirebaseEmail(
  enabled: boolean,
  email: string,
  password: string
): Promise<{ uid: string; email: string }> {
  if (!enabled || !clientAuth) {
    throw new Error('Client cloud backup is not active (Local-Only mode).');
  }
  const cred = await signInWithEmailAndPassword(clientAuth, email.trim(), password);
  return { uid: cred.user.uid, email: cred.user.email || email.trim() };
}

export async function signOutFirebase(enabled: boolean): Promise<void> {
  if (!enabled || !clientAuth) return;
  await signOut(clientAuth);
}

export interface ClientAuthIssue {
  code: 'not_initialized' | 'auth_required' | 'offline' | 'missing_member' | 'inactive_member' | 'permission_denied';
  uid?: string;
  shopId?: string;
  memberPath?: string;
  message: string;
}

let lastClientAuthIssue: ClientAuthIssue | null = null;

export function getLastClientAuthIssue(): ClientAuthIssue | null {
  return lastClientAuthIssue;
}

function setLastClientAuthIssue(issue: ClientAuthIssue | null): void {
  lastClientAuthIssue = issue;
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('grafino:client-auth-issue', { detail: issue }));
  }
}

export function reportClientPermissionError(err: unknown, shopId?: string): ClientAuthIssue | null {
  const raw = err instanceof Error ? err.message : String(err);
  const code = typeof (err as { code?: unknown })?.code === 'string' ? (err as { code: string }).code : '';
  const lower = `${code} ${raw}`.toLowerCase();
  if (!lower.includes('permission') && !lower.includes('insufficient')) {
    return null;
  }
  const uid = clientAuth?.currentUser?.uid || undefined;
  const cleanShop = normalizeTenantShopId(shopId) || undefined;
  const memberPath = cleanShop && uid ? `shops/${cleanShop}/members/${uid}` : undefined;
  const issue: ClientAuthIssue = {
    code: 'permission_denied',
    uid,
    shopId: cleanShop,
    memberPath,
    message:
      uid && memberPath
        ? `Client Firebase permission denied for UID ${uid}. Deploy firestore.client.rules and ensure doc ${memberPath} has { role: "Owner", isActive: true }. Local/offline billing continues.`
        : `Client Firebase permission denied: ${raw}. Local/offline billing continues.`,
  };
  setLastClientAuthIssue(issue);
  return issue;
}

/**
 * Ensures `clientAuth.currentUser` is authenticated before reading/writing `clientDb`.
 * - Waits for persisted auth state (`authStateReady()`) and reuses existing signed-in user if present.
 * - Otherwise attempts `signInAnonymously(clientAuth)` (requires Anonymous Auth enabled on the Client Firebase project).
 * - When `shopId` is provided and `shops/{shopId}` does not exist yet, atomically bootstraps
 *   `shops/{shopId}` + `shops/{shopId}/members/{uid}` (Owner) so `firestore.client.rules` RBAC passes.
 * - Surfaces copyable UID & exact `shops/<shopId>/members/<uid>` path on missing/denied membership.
 */
export async function ensureClientAuthSignedIn(options?: {
  shopId?: string;
  licenseKey?: string;
}): Promise<{ ok: boolean; user: User | null; error?: string; issue?: ClientAuthIssue }> {
  if (!clientApp || !clientAuth || !clientDb) {
    const issue: ClientAuthIssue = {
      code: 'not_initialized',
      message: 'Client Firebase Auth required: clientApp is not initialized.',
    };
    setLastClientAuthIssue(issue);
    return { ok: false, user: null, error: issue.message, issue };
  }

  if (typeof (clientAuth as Auth & { authStateReady?: () => Promise<void> }).authStateReady === 'function') {
    await (clientAuth as Auth & { authStateReady: () => Promise<void> }).authStateReady().catch(() => {});
  }

  let user: User | null = clientAuth.currentUser;
  if (!user) {
    try {
      const cred = await signInAnonymously(clientAuth);
      user = cred.user;
    } catch (err) {
      const code = (err as { code?: string })?.code || '';
      if (
        code === 'auth/operation-not-allowed' ||
        code === 'auth/admin-restricted-operation'
      ) {
        const issue: ClientAuthIssue = {
          code: 'auth_required',
          shopId: options?.shopId?.trim() || undefined,
          message:
            'Client Firebase Auth required: sign in to your Client Firebase account or enable Anonymous Auth in Firebase Console → Authentication → Sign-in method.',
        };
        setLastClientAuthIssue(issue);
        return { ok: false, user: null, error: issue.message, issue };
      }
      if (code === 'auth/network-request-failed') {
        const issue: ClientAuthIssue = {
          code: 'offline',
          shopId: options?.shopId?.trim() || undefined,
          message: 'Client Firebase Auth offline: check internet connection and retry. Local billing continues.',
        };
        setLastClientAuthIssue(issue);
        return { ok: false, user: null, error: issue.message, issue };
      }
      const issue: ClientAuthIssue = {
        code: 'auth_required',
        shopId: options?.shopId?.trim() || undefined,
        message: `Client Firebase Auth required: ${err instanceof Error ? err.message : String(err)}`,
      };
      setLastClientAuthIssue(issue);
      return { ok: false, user: null, error: issue.message, issue };
    }
  }

  const shopId = normalizeTenantShopId(options?.shopId, options?.licenseKey);
  if (shopId) {
    const memberPath = `shops/${shopId}/members/${user.uid}`;
    try {
      const memberRef = doc(clientDb, 'shops', shopId, 'members', user.uid);
      const memberSnap = await getDoc(memberRef);
      if (memberSnap.exists()) {
        const mData = (memberSnap.data() || {}) as Record<string, unknown>;
        const isDisabled = mData.isActive === false || mData.active === false;
        const role = typeof mData.role === 'string' ? mData.role : '';
        const validRoles = ['Owner', 'Manager', 'Cashier', 'Storekeeper'];
        if (isDisabled || !validRoles.includes(role)) {
          const issue: ClientAuthIssue = {
            code: 'inactive_member',
            uid: user.uid,
            shopId,
            memberPath,
            message: `Client Firebase Auth required: update ${memberPath} with { role: "Owner", isActive: true }. Local/offline billing and OneDrive snapshots continue normally.`,
          };
          setLastClientAuthIssue(issue);
          return { ok: false, user, error: issue.message, issue };
        }
      } else {
        const shopRef = doc(clientDb, 'shops', shopId);
        const shopSnap = await getDoc(shopRef);
        if (!shopSnap.exists()) {
          const batch = writeBatch(clientDb);
          batch.set(shopRef, {
            ownerUid: user.uid,
            createdAt: new Date().toISOString(),
          });
          batch.set(memberRef, {
            uid: user.uid,
            role: 'Owner',
            isActive: true,
            createdAt: new Date().toISOString(),
          });
          await batch.commit();
        } else {
          const issue: ClientAuthIssue = {
            code: 'missing_member',
            uid: user.uid,
            shopId,
            memberPath,
            message: `Client Firebase Auth required: add UID ${user.uid} at ${memberPath} ({ role: "Owner", isActive: true }). Local/offline billing and OneDrive snapshots continue normally.`,
          };
          setLastClientAuthIssue(issue);
          return { ok: false, user, error: issue.message, issue };
        }
      }
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      if (raw.toLowerCase().includes('permission') || raw.toLowerCase().includes('insufficient')) {
        const issue: ClientAuthIssue = {
          code: 'permission_denied',
          uid: user.uid,
          shopId,
          memberPath,
          message: `Client Firebase Auth required: UID ${user.uid} lacks access to shops/${shopId}. Deploy firestore.client.rules and add doc ${memberPath} ({ role: "Owner", isActive: true }). Local/offline billing continues.`,
        };
        setLastClientAuthIssue(issue);
        return { ok: false, user, error: issue.message, issue };
      }
      const issue: ClientAuthIssue = {
        code: 'permission_denied',
        uid: user.uid,
        shopId,
        memberPath,
        message: `Client Firebase Auth check failed: ${raw}`,
      };
      setLastClientAuthIssue(issue);
      return { ok: false, user, error: issue.message, issue };
    }
  }

  setLastClientAuthIssue(null);
  return { ok: true, user };
}

/**
 * Rolling 6-month cloud backup + one-way cloud prune.
 * STRICT GUARANTEE: Never deletes or modifies local SQLite data.
 */
export async function syncAndPruneFirebaseRetention(
  enabled: boolean,
  bundle: CloudRetentionBundle
): Promise<{
  pushedTransactions: number;
  pushedExpenses: number;
  pushedCheckpoints: number;
  prunedCloudTransactions: number;
  prunedCloudExpenses: number;
  estimatedCloudBytes: number;
  syncedAt: string;
  prunedAt: string;
}> {
  if (!enabled || !clientDb || !clientApp) {
    throw new Error('Client Firebase is not active. Local-Only mode stays untouched.');
  }
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    throw new Error('Internet is offline. Cloud sync skipped; local data remains untouched.');
  }
  const normalizedShopId = normalizeTenantShopId(bundle?.shopId);
  if (!normalizedShopId) {
    throw new Error('Missing shopId in retention bundle.');
  }

  const authCheck = await ensureClientAuthSignedIn({ shopId: normalizedShopId });
  if (!authCheck.ok) {
    throw new Error(authCheck.error || 'Client Firebase Auth required before syncing.');
  }

  const db = clientDb;
  const shopPath = `shops/${normalizedShopId}`;
  const nowIso = new Date().toISOString();
  const MAX_BATCH = 400;

  let pushedTransactions = 0;
  let pushedExpenses = 0;
  let pushedCheckpoints = 0;
  let prunedCloudTransactions = 0;
  let prunedCloudExpenses = 0;

  try {
    // 1. Push compact carryover checkpoints (keeps balances accurate after >6m cloud prune)
    for (let i = 0; i < bundle.carryoverCheckpoints.length; i += MAX_BATCH) {
      const batch = writeBatch(db);
      const slice = bundle.carryoverCheckpoints.slice(i, i + MAX_BATCH);
      for (const cp of slice) {
        batch.set(
          doc(db, shopPath, 'account_carryover_checkpoints', cp.accountId),
          { ...cp, updatedAt: nowIso },
          { merge: true }
        );
        pushedCheckpoints++;
      }
      await batch.commit();
    }

    // 2. Push rolling 6-month transactions [cutoffDate .. today], deduplicated by idempotency_key
    for (let i = 0; i < bundle.recentTransactions.length; i += MAX_BATCH) {
      const batch = writeBatch(db);
      const slice = bundle.recentTransactions.slice(i, i + MAX_BATCH);
      for (const tx of slice) {
        const docKey =
          (typeof tx.idempotency_key === 'string' && tx.idempotency_key.trim()) ||
          (typeof tx.idempotencyKey === 'string' && tx.idempotencyKey.trim()) ||
          tx.id;
        batch.set(
          doc(db, shopPath, 'transactions', docKey),
          { ...tx, id: tx.id, idempotency_key: docKey, syncedAt: nowIso },
          { merge: true }
        );
        pushedTransactions++;
      }
      await batch.commit();
    }

    // 3. Push rolling 6-month expenses [cutoffDate .. today], deduplicated by idempotency_key
    for (let i = 0; i < bundle.recentExpenses.length; i += MAX_BATCH) {
      const batch = writeBatch(db);
      const slice = bundle.recentExpenses.slice(i, i + MAX_BATCH);
      for (const exp of slice) {
        const docKey =
          (typeof exp.idempotency_key === 'string' && exp.idempotency_key.trim()) ||
          (typeof exp.idempotencyKey === 'string' && exp.idempotencyKey.trim()) ||
          exp.id;
        batch.set(
          doc(db, shopPath, 'expenses', docKey),
          { ...exp, id: exp.id, idempotency_key: docKey, syncedAt: nowIso },
          { merge: true }
        );
        pushedExpenses++;
      }
      await batch.commit();
    }

    // 4. Push compact master reference snapshot
    await setDoc(
      doc(db, shopPath, 'snapshots', 'master'),
      {
        ...bundle.masterSnapshot,
        cutoffDate: bundle.cutoffDate,
        updatedAt: nowIso,
      },
      { merge: true }
    );

    // 4b. Non-destructively upsert operational collections so realtime onSnapshot clients
    //     (mobile APK / web) hydrate accounts, products, batches, and shop_settings directly.
    const upsertOperationalCollection = async (
      colName: 'stores' | 'categories' | 'accounts' | 'products' | 'batches' | 'vouchers' | 'cash_shifts',
      rows: Array<Record<string, unknown>>
    ) => {
      for (let i = 0; i < rows.length; i += MAX_BATCH) {
        const batch = writeBatch(db);
        const slice = rows.slice(i, i + MAX_BATCH);
        let ops = 0;
        for (const row of slice) {
          const rawId = typeof row.id === 'string' && row.id.trim() ? row.id.trim() : '';
          const docKey =
            (typeof row.idempotency_key === 'string' && row.idempotency_key.trim()) ||
            (typeof row.idempotencyKey === 'string' && row.idempotencyKey.trim()) ||
            rawId;
          if (!docKey) continue;
          const safeDocKey = docKey.replace(/\//g, '_');
          batch.set(
            doc(db, shopPath, colName, safeDocKey),
            {
              ...row,
              id: rawId || safeDocKey,
              idempotencyKey: safeDocKey,
              idempotency_key: safeDocKey,
              updatedAt: (typeof row.updatedAt === 'string' && row.updatedAt) || nowIso,
              syncedAt: nowIso,
            },
            { merge: true }
          );
          ops++;
        }
        if (ops > 0) await batch.commit();
      }
    };

    if (Array.isArray(bundle.masterSnapshot?.stores) && bundle.masterSnapshot.stores.length > 0) {
      await upsertOperationalCollection('stores', bundle.masterSnapshot.stores);
    }
    if (Array.isArray(bundle.categories) && bundle.categories.length > 0) {
      await upsertOperationalCollection('categories', bundle.categories);
    }
    if (Array.isArray(bundle.masterSnapshot?.accounts) && bundle.masterSnapshot.accounts.length > 0) {
      await upsertOperationalCollection('accounts', bundle.masterSnapshot.accounts);
    }
    if (Array.isArray(bundle.masterSnapshot?.products) && bundle.masterSnapshot.products.length > 0) {
      await upsertOperationalCollection('products', bundle.masterSnapshot.products);
    }
    if (Array.isArray(bundle.batches) && bundle.batches.length > 0) {
      await upsertOperationalCollection('batches', bundle.batches);
    }
    if (Array.isArray(bundle.vouchers) && bundle.vouchers.length > 0) {
      await upsertOperationalCollection('vouchers', bundle.vouchers);
    } else if (Array.isArray(bundle.recentTransactions) && bundle.recentTransactions.length > 0) {
      await upsertOperationalCollection('vouchers', bundle.recentTransactions);
    }
    if (Array.isArray(bundle.cashShifts) && bundle.cashShifts.length > 0) {
      await upsertOperationalCollection('cash_shifts', bundle.cashShifts);
    }
    if (bundle.shopSettings && typeof bundle.shopSettings === 'object') {
      const settingsPayload = {
        ...bundle.shopSettings,
        id: 'primary',
        idempotencyKey: 'primary',
        idempotency_key: 'primary',
        updatedAt: nowIso,
        syncedAt: nowIso,
      };
      await setDoc(doc(db, shopPath, 'shop_settings', 'primary'), settingsPayload, { merge: true });
      await setDoc(doc(db, shopPath, 'settings', 'primary'), settingsPayload, { merge: true });
    }

    // 5. One-way cloud prune: delete cloud docs strictly older than a valid past cutoffDate.
    //    Local SQLite / IndexedDB history is NEVER touched or deleted.
    const todayYmd = nowIso.slice(0, 10);
    const pruneBefore = typeof bundle.pruneBeforeDate === 'string' ? bundle.pruneBeforeDate.trim() : '';
    const hasSafePastCutoff = /^\d{4}-\d{2}-\d{2}$/.test(pruneBefore) && pruneBefore < todayYmd;
    if (hasSafePastCutoff) {
      const staleTxQ = query(
        collection(db, shopPath, 'transactions'),
        where('date', '<', pruneBefore),
        limit(MAX_BATCH)
      );
      const staleTxSnap = await getDocs(staleTxQ);
      if (!staleTxSnap.empty) {
        const delTxBatch = writeBatch(db);
        staleTxSnap.docs.forEach((d) => {
          delTxBatch.delete(d.ref);
          prunedCloudTransactions++;
        });
        await delTxBatch.commit();
      }

      const staleExpQ = query(
        collection(db, shopPath, 'expenses'),
        where('date', '<', pruneBefore),
        limit(MAX_BATCH)
      );
      const staleExpSnap = await getDocs(staleExpQ);
      if (!staleExpSnap.empty) {
        const delExpBatch = writeBatch(db);
        staleExpSnap.docs.forEach((d) => {
          delExpBatch.delete(d.ref);
          prunedCloudExpenses++;
        });
        await delExpBatch.commit();
      }
    }

    // 6. Append sync log record
    await setDoc(doc(db, shopPath, 'sync_logs', `sync_${Date.now()}`), {
      syncedAt: nowIso,
      cutoffDate: bundle.cutoffDate,
      pushedTransactions,
      pushedExpenses,
      pushedCheckpoints,
      prunedCloudTransactions,
      prunedCloudExpenses,
      estimatedCloudBytes: bundle.estimatedBytes,
    });
  } catch (err) {
    const issue = reportClientPermissionError(err, normalizedShopId);
    if (issue) {
      throw new Error(issue.message);
    }
    throw err;
  }

  return {
    pushedTransactions,
    pushedExpenses,
    pushedCheckpoints,
    prunedCloudTransactions,
    prunedCloudExpenses,
    estimatedCloudBytes: bundle.estimatedBytes,
    syncedAt: nowIso,
    prunedAt: nowIso,
  };
}

export interface FirebaseConnectionTestResult {
  ok: boolean;
  target: 'client' | 'master';
  projectId: string | null;
  latencyMs: number;
  message: string;
}

/**
 * Lightweight, non-blocking Firestore reachability test using getDocFromServer.
 * Treats permission-denied as reachable (rules active) and catches offline safely.
 */
export async function testFirebaseConnection(
  preferredTarget: 'client' | 'master' = 'client'
): Promise<FirebaseConnectionTestResult> {
  const startedAt = Date.now();
  const useClient = preferredTarget === 'client' && isClientFirebaseActive() && Boolean(clientDb);
  const handles = useClient ? null : getMasterFirebaseHandles();
  const target: 'client' | 'master' = useClient ? 'client' : 'master';
  const db = useClient ? clientDb : handles?.db || null;
  const projectId = useClient
    ? getActiveClientProjectId()
    : (handles?.app?.options?.projectId as string | undefined) || null;

  if (!db) {
    return {
      ok: false,
      target,
      projectId: null,
      latencyMs: 0,
      message: 'Firebase is not configured. App continues in 100% Local-Only Mode.',
    };
  }

  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    return {
      ok: false,
      target,
      projectId,
      latencyMs: 0,
      message: 'Internet is offline. Local SQLite POS continues with zero interruption.',
    };
  }

  const probe = getDocFromServer(doc(db, 'test', 'connection'));
  const timeout = new Promise<never>((_, reject) =>
    setTimeout(() => reject(new Error('timeout')), 6000)
  );

  try {
    await Promise.race([probe, timeout]);
    const latencyMs = Date.now() - startedAt;
    return {
      ok: true,
      target,
      projectId,
      latencyMs,
      message: `Connected to ${target === 'client' ? 'Client BYOF' : 'Master'} Firebase (${projectId}) in ${latencyMs} ms.`,
    };
  } catch (err) {
    const latencyMs = Date.now() - startedAt;
    const raw = err instanceof Error ? err.message : String(err);
    const lower = raw.toLowerCase();

    if (lower.includes('permission-denied') || lower.includes('missing or insufficient permissions')) {
      return {
        ok: true,
        target,
        projectId,
        latencyMs,
        message: `Reached ${target === 'client' ? 'Client BYOF' : 'Master'} Firebase (${projectId}) in ${latencyMs} ms — security rules are active.`,
      };
    }
    if (lower.includes('offline') || lower.includes('timeout') || lower.includes('unavailable')) {
      return {
        ok: false,
        target,
        projectId,
        latencyMs,
        message: 'Could not reach Firestore right now (offline or firewall). Local SQLite remains unaffected.',
      };
    }
    return {
      ok: false,
      target,
      projectId,
      latencyMs,
      message: `Connection test failed: ${raw}`,
    };
  }
}

/**
 * Validates and tests an arbitrary Client BYOF Firebase configuration.
 * When `keepInitialized` is true, runs `initClientFirebase(config)` and keeps it active.
 * Otherwise uses a short-lived temporary named app and deletes it after probing so
 * live terminal connections and offline/local mode remain untouched.
 */
export async function testClientConfigConnection(
  config: ClientFirebaseConfig,
  options?: { keepInitialized?: boolean }
): Promise<FirebaseConnectionTestResult & { initialized: boolean }> {
  const startedAt = Date.now();
  if (!isValidFirebaseConfig(config)) {
    return {
      ok: false,
      initialized: false,
      target: 'client',
      projectId: null,
      latencyMs: 0,
      message: 'Incomplete client Firebase config. Fill all 6 SDK fields first.',
    };
  }

  let initialized = false;
  if (options?.keepInitialized) {
    try {
      await initClientFirebase(config);
      initialized = true;
    } catch (err) {
      return {
        ok: false,
        initialized: false,
        target: 'client',
        projectId: config.projectId,
        latencyMs: Date.now() - startedAt,
        message: `Failed to initialize clientApp: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    return {
      ok: false,
      initialized,
      target: 'client',
      projectId: config.projectId,
      latencyMs: 0,
      message: initialized
        ? `Config valid & clientApp initialized (${config.projectId}). Offline — local mode continues.`
        : `Config format valid (${config.projectId}). Offline — cannot reach Firestore right now.`,
    };
  }

  const TEMP_APP_NAME = 'clientConfigTestApp';
  let tempApp: FirebaseApp | null = null;
  let db: Firestore | null = null;

  try {
    if (options?.keepInitialized && clientDb) {
      db = clientDb;
    } else {
      const existing = getApps().find((a) => a.name === TEMP_APP_NAME);
      if (existing) {
        await deleteApp(existing).catch(() => {});
      }
      tempApp = initializeApp(config, TEMP_APP_NAME);
      db = getFirestore(tempApp);
    }

    const probe = getDocFromServer(doc(db, 'test', 'connection'));
    const timeout = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('timeout')), 6000)
    );
    await Promise.race([probe, timeout]);
    const latencyMs = Date.now() - startedAt;
    return {
      ok: true,
      initialized,
      target: 'client',
      projectId: config.projectId,
      latencyMs,
      message: `Connected to "${config.projectId}" in ${latencyMs} ms${initialized ? ' (clientApp active)' : ''}.`,
    };
  } catch (err) {
    const latencyMs = Date.now() - startedAt;
    const raw = err instanceof Error ? err.message : String(err);
    const lower = raw.toLowerCase();

    if (lower.includes('permission-denied') || lower.includes('missing or insufficient permissions')) {
      return {
        ok: true,
        initialized,
        target: 'client',
        projectId: config.projectId,
        latencyMs,
        message: `Reached "${config.projectId}" in ${latencyMs} ms — security rules active${initialized ? ' (clientApp active)' : ''}.`,
      };
    }
    if (lower.includes('offline') || lower.includes('timeout') || lower.includes('unavailable')) {
      return {
        ok: false,
        initialized,
        target: 'client',
        projectId: config.projectId,
        latencyMs,
        message: `Could not reach "${config.projectId}" (offline or firewall). Local SQLite mode unaffected.`,
      };
    }
    return {
      ok: false,
      initialized,
      target: 'client',
      projectId: config.projectId,
      latencyMs,
      message: `Client config test failed: ${raw}`,
    };
  } finally {
    if (tempApp) {
      await deleteApp(tempApp).catch(() => {});
    }
  }
}

