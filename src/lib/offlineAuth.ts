import type { InitialOwnerConfig, SafeUser, UserPermissions, UserRole } from '../types/domain.ts';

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
