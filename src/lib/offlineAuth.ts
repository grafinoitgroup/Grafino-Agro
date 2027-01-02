import type { InitialOwnerConfig, ManagedUser, SafeUser, UserPermissions, UserRole } from '../types/domain.ts';
import { idbDelete, idbList, idbPut } from './offlineDb.ts';

const CACHED_STAFF_KEY = 'grafino_cached_staff_v1';
const OFFLINE_AUTH_SESSION_KEY = 'grafino_offline_auth_user_v1';

export interface CachedStaffCredential {
  id: string;
  username: string;
  name: string;
  role: UserRole;
  perms: UserPermissions;
  pinHash: string;
  updatedAt: string;
  resetAt?: string;
  source: 'tenant_owner' | 'online_login';
}

export const FULL_OWNER_PERMS: UserPermissions = {
  pos: true,
  dashboard: true,
  inventory: true,
  repack: true,
  expiry_return: true,
  customer_khata: true,
  supplier_khata: true,
  ledger: true,
  payments: true,
  expenses: true,
  grafino_ai: true,
  trial: true,
  accounts: true,
  users_admin: true,
  audit: true,
  audit_log: true,
  purchaseRate: true,
  view_purchase_rates: true,
  approve_credit_override: true,
  unlock: true,
  unlock_vouchers: true,
};

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function timingSafeEqualStr(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * Computes a salted SHA-256 hash using Web Crypto (never stores plaintext PINs).
 * Format: sha256$<saltHex>$<digestHex>
 */
export async function hashPinWithSalt(pin: string, existingSaltHex?: string): Promise<string> {
  const cleanPin = pin.trim();
  const saltBytes = existingSaltHex
    ? undefined
    : crypto.getRandomValues(new Uint8Array(16));
  const saltHex = existingSaltHex || bytesToHex(saltBytes!);
  const data = new TextEncoder().encode(`${saltHex}:${cleanPin}`);
  const digestBuf = await crypto.subtle.digest('SHA-256', data);
  return `sha256$${saltHex}$${bytesToHex(new Uint8Array(digestBuf))}`;
}

export async function verifyPinAgainstHash(pin: string, storedHash: string): Promise<boolean> {
  if (!pin || !storedHash) return false;
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'sha256' || !parts[1] || !parts[2]) {
    return false;
  }
  const computed = await hashPinWithSalt(pin, parts[1]);
  return timingSafeEqualStr(computed, storedHash);
}

export function isValidPinHash(val: unknown): val is string {
  if (typeof val !== 'string') return false;
  const parts = val.split('$');
  return parts.length === 3 && parts[0] === 'sha256' && parts[1].length >= 16 && parts[2].length === 64;
}

export function isValidInitialOwnerConfig(val: unknown): val is InitialOwnerConfig {
  if (!val || typeof val !== 'object') return false;
  const o = val as Record<string, unknown>;
  return (
    typeof o.username === 'string' &&
    o.username.trim().length >= 2 &&
    typeof o.name === 'string' &&
    o.name.trim().length >= 1 &&
    isValidPinHash(o.pinHash)
  );
}

export function readCachedStaffCredentials(): CachedStaffCredential[] {
  try {
    const raw = window.localStorage.getItem(CACHED_STAFF_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as CachedStaffCredential[];
    return Array.isArray(parsed)
      ? parsed.filter((c) => c && typeof c.username === 'string' && isValidPinHash(c.pinHash))
      : [];
  } catch {
    return [];
  }
}

function writeCachedStaffCredentials(list: CachedStaffCredential[]): void {
  try {
    window.localStorage.setItem(CACHED_STAFF_KEY, JSON.stringify(list));
  } catch {
    // Ignore storage quota errors
  }
}

/**
 * Provisions or updates the Shop Owner's hashed offline credential from a
 * validated Master Firebase tenant record. Respects Super Admin PIN resets.
 */
export function provisionInitialOwnerLocally(owner: InitialOwnerConfig | null | undefined): void {
  if (!owner || !isValidInitialOwnerConfig(owner)) return;
  const normalizedUsername = owner.username.trim().toUpperCase();
  const list = readCachedStaffCredentials();
  const idx = list.findIndex(
    (c) => c.source === 'tenant_owner' || c.username.toUpperCase() === normalizedUsername
  );

  const entry: CachedStaffCredential = {
    id: idx >= 0 ? list[idx].id : `owner_${normalizedUsername.toLowerCase()}`,
    username: normalizedUsername,
    name: owner.name.trim() || 'Shop Owner',
    role: 'Owner',
    perms: { ...FULL_OWNER_PERMS },
    pinHash: owner.pinHash,
    updatedAt: owner.updatedAt || new Date().toISOString(),
    resetAt: owner.resetAt,
    source: 'tenant_owner',
  };

  if (idx >= 0) {
    const existing = list[idx];
    const unchanged =
      existing.username.toUpperCase() === entry.username &&
      existing.name === entry.name &&
      existing.pinHash === entry.pinHash &&
      existing.source === entry.source &&
      (existing.resetAt || '') === (entry.resetAt || '') &&
      existing.updatedAt === entry.updatedAt;
    if (unchanged) return;
    const incomingStamp = Date.parse(owner.resetAt || owner.updatedAt || '') || 0;
    const existingStamp = Date.parse(existing.resetAt || existing.updatedAt || '') || 0;
    // Update if provisioned credential is newer or has a new PIN hash
    if (incomingStamp >= existingStamp || existing.source === 'tenant_owner') {
      list[idx] = entry;
      writeCachedStaffCredentials(list);
    }
  } else {
    list.unshift(entry);
    writeCachedStaffCredentials(list);
  }
}

/**
 * Hashes and caches a staff member's PIN locally after a successful online login
 * so subsequent offline launches can authenticate without a server round-trip.
 */
export async function cacheAuthenticatedStaffPin(user: SafeUser, pin: string): Promise<void> {
  if (!user?.username || !pin.trim()) return;
  try {
    const pinHash = await hashPinWithSalt(pin.trim());
    const nowIso = new Date().toISOString();
    const list = readCachedStaffCredentials();
    const normalizedUsername = user.username.trim().toUpperCase();
    const entry: CachedStaffCredential = {
      id: user.id,
      username: normalizedUsername,
      name: user.name,
      role: user.role,
      perms: user.perms,
      pinHash,
      updatedAt: nowIso,
      source: 'online_login',
    };
    const idx = list.findIndex((c) => c.username.toUpperCase() === normalizedUsername);
    if (idx >= 0) {
      list[idx] = entry;
    } else {
      list.push(entry);
    }
    writeCachedStaffCredentials(list);
  } catch {
    // Non-fatal if Web Crypto or localStorage is unavailable
  }
}

export async function verifyOfflinePinLogin(
  username: string,
  pin: string,
  fallbackOwner?: InitialOwnerConfig | null
): Promise<{ status: 'ok'; user: SafeUser } | { status: 'invalid' } | { status: 'no_cache' }> {
  if (fallbackOwner && isValidInitialOwnerConfig(fallbackOwner)) {
    provisionInitialOwnerLocally(fallbackOwner);
  }
  const normalized = username.trim().toUpperCase();
  const list = readCachedStaffCredentials();
  if (list.length === 0) return { status: 'no_cache' };

  const match = list.find((c) => c.username.toUpperCase() === normalized);
  if (!match) return { status: 'invalid' };

  let ok = false;
  try {
    ok = await verifyPinAgainstHash(pin.trim(), match.pinHash);
  } catch {
    return { status: 'invalid' };
  }
  if (!ok) return { status: 'invalid' };

  return {
    status: 'ok',
    user: {
      id: match.id,
      name: match.name,
      username: match.username,
      role: match.role,
      isActive: true,
      perms: match.role === 'Owner' ? { ...FULL_OWNER_PERMS, ...match.perms } : match.perms,
    },
  };
}

export function getCachedRoleCards(): Array<{ id: string; username: string; name: string; role: UserRole }> {
  return readCachedStaffCredentials().map((c) => ({
    id: c.id,
    username: c.username,
    name: c.name,
    role: c.role,
  }));
}

export function saveOfflineAuthSession(user: SafeUser): void {
  try {
    if (typeof window === 'undefined') return;
    window.localStorage.setItem(
      OFFLINE_AUTH_SESSION_KEY,
      JSON.stringify({ user, savedAt: new Date().toISOString() })
    );
  } catch {
    // Ignore storage quota restrictions
  }
}

export function readOfflineAuthSession(): SafeUser | null {
  try {
    if (typeof window === 'undefined') return null;
    const raw = window.localStorage.getItem(OFFLINE_AUTH_SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { user?: SafeUser };
    const u = parsed?.user;
    if (!u || typeof u.id !== 'string' || typeof u.username !== 'string' || !u.role || !u.perms) {
      return null;
    }
    return u;
  } catch {
    return null;
  }
}

export function clearOfflineAuthSession(): void {
  try {
    if (typeof window === 'undefined') return;
    window.localStorage.removeItem(OFFLINE_AUTH_SESSION_KEY);
  } catch {
    // Ignore storage restrictions
  }
}

// ---------------------------------------------------------------------------
// IndexedDB `users` Store Sync & Offline CRUD Helpers (for dataRouter.ts)
// ---------------------------------------------------------------------------

function toManagedUser(c: CachedStaffCredential & { isActive?: boolean; createdAt?: string }): ManagedUser {
  return {
    id: c.id,
    name: c.name,
    username: c.username,
    role: c.role,
    isActive: c.isActive !== false,
    perms: c.role === 'Owner' ? { ...FULL_OWNER_PERMS, ...c.perms } : c.perms,
    createdAt: c.createdAt || c.updatedAt,
    updatedAt: c.updatedAt,
  };
}

export async function syncUsersToOfflineDb(): Promise<void> {
  const list = readCachedStaffCredentials();
  for (const entry of list) {
    try {
      await idbPut(
        'users',
        entry.id,
        {
          id: entry.id,
          username: entry.username,
          name: entry.name,
          role: entry.role,
          perms: entry.perms,
          pinHash: entry.pinHash,
          isActive: true,
          source: entry.source,
          updatedAt: entry.updatedAt,
          ...(entry.resetAt ? { resetAt: entry.resetAt } : {}),
        },
        { idempotencyKey: entry.id, updatedAt: entry.updatedAt, skipCloudPush: true }
      );
    } catch {
      // Non-fatal
    }
  }
}

export async function listOfflineUsers(): Promise<ManagedUser[]> {
  const idbRows = await idbList<CachedStaffCredential & { isActive?: boolean; createdAt?: string }>('users');
  const localRows = readCachedStaffCredentials();
  const byUsername = new Map<string, CachedStaffCredential & { isActive?: boolean; createdAt?: string }>();

  for (const r of localRows) {
    byUsername.set(r.username.toUpperCase(), { ...r, isActive: true });
  }
  for (const r of idbRows) {
    if (!r || typeof r.username !== 'string') continue;
    const key = r.username.toUpperCase();
    const prev = byUsername.get(key);
    const rStamp = Date.parse(r.updatedAt || '') || 0;
    const pStamp = Date.parse(prev?.updatedAt || '') || 0;
    if (!prev || rStamp >= pStamp) {
      byUsername.set(key, r);
    }
  }

  return Array.from(byUsername.values()).map(toManagedUser);
}

export async function createOfflineUser(payload: {
  name: string;
  username: string;
  pin: string;
  role: UserRole;
  perms?: Partial<UserPermissions>;
}): Promise<ManagedUser> {
  const username = payload.username.trim().toUpperCase();
  const name = payload.name.trim();
  const pin = payload.pin.trim();
  if (!username || username.length < 2) throw new Error('Username must be at least 2 characters.');
  if (!name) throw new Error('Full name is required.');
  if (!pin || pin.length < 4) throw new Error('PIN must be at least 4 characters.');

  const existing = await listOfflineUsers();
  if (existing.some((u) => u.username.toUpperCase() === username)) {
    throw new Error(`Username "${username}" already exists.`);
  }

  const nowIso = new Date().toISOString();
  const id = `usr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  const pinHash = await hashPinWithSalt(pin);
  const defaultPerms: UserPermissions =
    payload.role === 'Owner'
      ? { ...FULL_OWNER_PERMS, ...(payload.perms || {}) }
      : {
          pos: true,
          dashboard: payload.role === 'Manager',
          inventory: payload.role === 'Manager' || payload.role === 'Storekeeper',
          repack: payload.role !== 'Cashier',
          expiry_return: payload.role !== 'Cashier',
          customer_khata: payload.role !== 'Storekeeper',
          supplier_khata: payload.role !== 'Cashier',
          ledger: payload.role === 'Manager',
          payments: payload.role !== 'Storekeeper',
          expenses: payload.role === 'Manager',
          grafino_ai: payload.role === 'Manager',
          trial: payload.role === 'Manager',
          accounts: payload.role === 'Manager',
          users_admin: false,
          audit: payload.role === 'Manager',
          audit_log: payload.role === 'Manager',
          purchaseRate: payload.role === 'Manager',
          view_purchase_rates: payload.role === 'Manager',
          approve_credit_override: payload.role === 'Manager',
          unlock: false,
          unlock_vouchers: false,
          ...(payload.perms || {}),
        };

  const entry: CachedStaffCredential = {
    id,
    username,
    name,
    role: payload.role,
    perms: defaultPerms,
    pinHash,
    updatedAt: nowIso,
    source: 'online_login',
  };

  const list = readCachedStaffCredentials();
  list.push(entry);
  writeCachedStaffCredentials(list);

  await idbPut(
    'users',
    id,
    { ...entry, isActive: true, createdAt: nowIso },
    { idempotencyKey: id, updatedAt: nowIso }
  );

  return toManagedUser({ ...entry, isActive: true, createdAt: nowIso });
}

export async function updateOfflineUser(
  id: string,
  payload: { name?: string; role?: UserRole; isActive?: boolean; perms?: Partial<UserPermissions> }
): Promise<ManagedUser> {
  const idbRows = await idbList<CachedStaffCredential & { isActive?: boolean; createdAt?: string }>('users');
  const list = readCachedStaffCredentials();
  const idbMatch = idbRows.find((u) => u.id === id);
  const localIdx = list.findIndex((u) => u.id === id);
  const base = idbMatch || (localIdx >= 0 ? { ...list[localIdx], isActive: true } : null);
  if (!base) throw new Error('User not found.');

  const nowIso = new Date().toISOString();
  const nextRole = payload.role || base.role;
  const nextPerms: UserPermissions =
    nextRole === 'Owner'
      ? { ...FULL_OWNER_PERMS, ...base.perms, ...(payload.perms || {}) }
      : { ...base.perms, ...(payload.perms || {}) };

  const updated: CachedStaffCredential & { isActive?: boolean; createdAt?: string } = {
    ...base,
    name: payload.name !== undefined ? payload.name.trim() || base.name : base.name,
    role: nextRole,
    perms: nextPerms,
    isActive: payload.isActive !== undefined ? payload.isActive : base.isActive !== false,
    updatedAt: nowIso,
  };

  if (localIdx >= 0) {
    list[localIdx] = {
      id: updated.id,
      username: updated.username,
      name: updated.name,
      role: updated.role,
      perms: updated.perms,
      pinHash: updated.pinHash,
      updatedAt: updated.updatedAt,
      source: updated.source,
    };
    writeCachedStaffCredentials(list);
  }
  await idbPut('users', id, { ...updated }, { idempotencyKey: id, updatedAt: nowIso });
  return toManagedUser(updated);
}

export async function resetOfflineUserPin(id: string, newPin: string): Promise<void> {
  const cleanPin = newPin.trim();
  if (!cleanPin || cleanPin.length < 4) throw new Error('PIN must be at least 4 characters.');
  const pinHash = await hashPinWithSalt(cleanPin);
  const nowIso = new Date().toISOString();

  const idbRows = await idbList<CachedStaffCredential & { isActive?: boolean }>('users');
  const list = readCachedStaffCredentials();
  const localIdx = list.findIndex((u) => u.id === id);
  const idbMatch = idbRows.find((u) => u.id === id);
  const base = idbMatch || (localIdx >= 0 ? list[localIdx] : null);
  if (!base) throw new Error('User not found.');

  if (localIdx >= 0) {
    list[localIdx] = { ...list[localIdx], pinHash, updatedAt: nowIso, resetAt: nowIso };
    writeCachedStaffCredentials(list);
  }
  await idbPut('users', id, { ...base, pinHash, updatedAt: nowIso, resetAt: nowIso }, { idempotencyKey: id, updatedAt: nowIso });
}

export async function toggleOfflineUserActive(id: string): Promise<{ ok: boolean; isActive: boolean }> {
  const list = await listOfflineUsers();
  const match = list.find((u) => u.id === id);
  if (!match) throw new Error('User not found.');
  const nextActive = !match.isActive;
  await updateOfflineUser(id, { isActive: nextActive });
  return { ok: true, isActive: nextActive };
}

export async function deleteOfflineUser(id: string): Promise<void> {
  const list = readCachedStaffCredentials();
  const filtered = list.filter((u) => u.id !== id);
  if (filtered.length !== list.length) {
    writeCachedStaffCredentials(filtered);
  }
  await idbDelete('users', id);
}

export async function verifyAnyOfflineOwnerPin(pin: string): Promise<{ ok: boolean; ownerName: string }> {
  const cleanPin = pin.trim();
  if (!cleanPin) return { ok: false, ownerName: '' };
  const localOwners = readCachedStaffCredentials().filter((c) => c.role === 'Owner');
  const idbOwners = (await idbList<CachedStaffCredential & { isActive?: boolean }>('users')).filter(
    (c) => c.role === 'Owner' && c.isActive !== false
  );
  const candidates = [...localOwners, ...idbOwners];
  for (const owner of candidates) {
    if (owner.pinHash && (await verifyPinAgainstHash(cleanPin, owner.pinHash))) {
      return { ok: true, ownerName: owner.name || owner.username };
    }
  }
  return { ok: false, ownerName: '' };
}

