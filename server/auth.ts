import crypto from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import type { DatabaseSync } from 'node:sqlite';
import { dbGet } from './db.ts';
import type { SafeUser, UserPermissions, UserRole } from '../src/types/domain.ts';

export interface AuthenticatedRequest extends Request {
  user?: SafeUser;
  sessionTokenHash?: string;
  authSource?: 'bearer' | 'cookie';
}

export const SESSION_COOKIE_NAME = 'agriledger_sid';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days so reloads & tab switches stay signed in

export function defaultPermsForRole(role: UserRole): UserPermissions {
  if (role === 'Owner') {
    return {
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
  }
  if (role === 'Manager') {
    return {
      pos: true,
      dashboard: false,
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
      users_admin: false,
      audit: true,
      audit_log: true,
      purchaseRate: false,
      view_purchase_rates: false,
      approve_credit_override: true,
      unlock: false,
      unlock_vouchers: false,
    };
  }
  if (role === 'Cashier') {
    return {
      pos: true,
      dashboard: false,
      inventory: false,
      repack: false,
      expiry_return: false,
      customer_khata: true,
      supplier_khata: false,
      ledger: false,
      payments: true,
      expenses: false,
      grafino_ai: true,
      trial: true,
      accounts: false,
      users_admin: false,
      audit: false,
      audit_log: false,
      purchaseRate: false,
      view_purchase_rates: false,
      approve_credit_override: false,
      unlock: false,
      unlock_vouchers: false,
    };
  }
  return {
    pos: false,
    dashboard: false,
    inventory: true,
    repack: true,
    expiry_return: true,
    customer_khata: false,
    supplier_khata: false,
    ledger: false,
    payments: false,
    expenses: false,
    grafino_ai: false,
    trial: false,
    accounts: false,
    users_admin: false,
    audit: false,
    audit_log: false,
    purchaseRate: false,
    view_purchase_rates: false,
    approve_credit_override: false,
    unlock: false,
    unlock_vouchers: false,
  };
}

export function normalizePermissions(raw: Partial<UserPermissions> | undefined, role: UserRole): UserPermissions {
  const base = defaultPermsForRole(role);
  const src = raw || {};
  const audit = src.audit_log ?? src.audit ?? base.audit;
  const purchaseRate = src.view_purchase_rates ?? src.purchaseRate ?? base.purchaseRate;
  const unlock = src.unlock_vouchers ?? src.unlock ?? base.unlock;
  const customerKhata = src.customer_khata ?? (src.trial ?? src.ledger ?? base.customer_khata);
  const supplierKhata = src.supplier_khata ?? (src.ledger ?? (role === 'Owner' || role === 'Manager'));
  const repack = src.repack ?? (src.inventory ?? base.repack);
  const expiryReturn = src.expiry_return ?? (src.inventory ?? base.expiry_return);

  return {
    pos: Boolean(src.pos ?? base.pos),
    dashboard: Boolean(src.dashboard ?? base.dashboard),
    inventory: Boolean(src.inventory ?? base.inventory),
    repack: Boolean(repack),
    expiry_return: Boolean(expiryReturn),
    customer_khata: Boolean(customerKhata),
    supplier_khata: Boolean(supplierKhata),
    ledger: Boolean(src.ledger ?? base.ledger),
    payments: Boolean(src.payments ?? base.payments),
    expenses: Boolean(src.expenses ?? (role === 'Owner' || role === 'Manager')),
    grafino_ai: Boolean(src.grafino_ai ?? base.grafino_ai),
    trial: Boolean(src.trial ?? base.trial),
    accounts: Boolean(src.accounts ?? base.accounts),
    users_admin: Boolean(src.users_admin ?? base.users_admin),
    audit: Boolean(audit),
    audit_log: Boolean(audit),
    purchaseRate: Boolean(purchaseRate),
    view_purchase_rates: Boolean(purchaseRate),
    approve_credit_override: Boolean(src.approve_credit_override ?? base.approve_credit_override),
    unlock: Boolean(unlock),
    unlock_vouchers: Boolean(unlock),
  };
}

export function hashPin(pin: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(pin, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPin(pin: string, storedHash: string): boolean {
  if (!storedHash || typeof storedHash !== 'string') return false;
  const parts = storedHash.split(':');
  if (parts.length !== 2) return false;
  const [salt, keyHex] = parts;
  if (!salt || !keyHex) return false;
  try {
    const derived = crypto.scryptSync(pin, salt, 64);
    const stored = Buffer.from(keyHex, 'hex');
    if (derived.length !== stored.length) return false;
    return crypto.timingSafeEqual(derived, stored);
  } catch {
    return false;
  }
}

export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export function createSession(db: DatabaseSync, userId: string): { token: string; expiresAt: number } {
  db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(Date.now());
  const token = crypto.randomBytes(32).toString('base64url');
  const tokenHash = hashToken(token);
  const expiresAt = Date.now() + SESSION_TTL_MS;
  db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)').run(
    tokenHash,
    userId,
    expiresAt
  );
  return { token, expiresAt };
}

export function deleteSession(db: DatabaseSync, tokenHash: string): void {
  db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
}

export function deleteUserSessions(db: DatabaseSync, userId: string): void {
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
}

export function setSessionCookie(res: Response, token: string, expiresAt: number): void {
  const maxAge = Math.max(0, Math.floor((expiresAt - Date.now()) / 1000));
  res.setHeader(
    'Set-Cookie',
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=None; Partitioned`
  );
}

export function clearSessionCookie(res: Response): void {
  res.setHeader(
    'Set-Cookie',
    `${SESSION_COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=None; Partitioned`
  );
}

interface SessionUserRow {
  id: string;
  name: string;
  username: string;
  role: UserRole;
  perms_json: string;
  is_active: number;
  expires_at: number;
}

export function extractBearerToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) return null;
  const token = header.slice(7).trim();
  return token.length > 0 ? token : null;
}

export function extractCookieToken(req: Request): string | null {
  const raw = req.headers.cookie;
  if (!raw) return null;
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    if (key === SESSION_COOKIE_NAME) {
      const val = part.slice(idx + 1).trim();
      return val ? decodeURIComponent(val) : null;
    }
  }
  return null;
}

function isMutationMethod(method: string): boolean {
  return ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method.toUpperCase());
}

function passesCsrfCheck(req: Request): boolean {
  if (req.headers['x-requested-with'] === 'AgriLedger') return true;
  const origin = req.headers.origin;
  const host = (req.headers['x-forwarded-host'] as string | undefined) || req.headers.host;
  if (origin && host) {
    try {
      const parsed = new URL(origin);
      const expectedHost = host.split(',')[0].trim();
      if (parsed.host === expectedHost) return true;
    } catch {
      return false;
    }
  }
  return false;
}

export function resolveSessionUser(
  db: DatabaseSync,
  req: Request
): { user: SafeUser; tokenHash: string; source: 'bearer' | 'cookie' } | null {
  const bearer = extractBearerToken(req);
  const cookieTok = bearer ? null : extractCookieToken(req);
  const token = bearer || cookieTok;
  const source: 'bearer' | 'cookie' = bearer ? 'bearer' : 'cookie';
  if (!token) return null;

  const tokenHash = hashToken(token);
  const row = dbGet<SessionUserRow>(
    db,
    `SELECT u.id, u.name, u.username, u.role, u.perms_json, COALESCE(u.is_active, 1) as is_active, s.expires_at
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ?`,
    tokenHash
  );
  if (!row) return null;
  if (row.expires_at <= Date.now() || row.is_active !== 1) {
    deleteSession(db, tokenHash);
    return null;
  }

  let parsedPerms: Partial<UserPermissions> = {};
  try {
    parsedPerms = JSON.parse(row.perms_json) as Partial<UserPermissions>;
  } catch {
    parsedPerms = {};
  }
  const perms = normalizePermissions(parsedPerms, row.role);

  return {
    tokenHash,
    source,
    user: {
      id: row.id,
      name: row.name,
      username: row.username,
      role: row.role,
      isActive: row.is_active === 1,
      perms,
    },
  };
}

export function requireAuth(db: DatabaseSync) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
    const resolved = resolveSessionUser(db, req);
    if (!resolved) {
      res.status(401).json({ error: 'Authentication required. Please sign in.' });
      return;
    }
    if (resolved.source === 'cookie' && isMutationMethod(req.method) && !passesCsrfCheck(req)) {
      res.status(403).json({ error: 'Request origin check failed.' });
      return;
    }
    req.user = resolved.user;
    req.sessionTokenHash = resolved.tokenHash;
    req.authSource = resolved.source;
    next();
  };
}

export function requirePermission(perm: keyof UserPermissions) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    if (!req.user.perms[perm]) {
      res.status(403).json({ error: `Access denied. Permission '${perm}' is required for this action.` });
      return;
    }
    next();
  };
}

export function requireOwner(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  if (!req.user) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }
  if (req.user.role !== 'Owner' || !req.user.perms.dashboard) {
    res.status(403).json({ error: 'Owner access required. This resource is strictly hidden from staff.' });
    return;
  }
  next();
}

export function requireUsersAdmin(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  if (!req.user) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }
  if (req.user.role !== 'Owner' && !req.user.perms.users_admin) {
    res.status(403).json({ error: 'Owner/Admin permission required to manage users.' });
    return;
  }
  next();
}
