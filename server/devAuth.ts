import crypto from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import type { DatabaseSync } from 'node:sqlite';
import { dbGet } from './db.ts';
import { hashToken } from './auth.ts';

export const DEV_SESSION_COOKIE_NAME = 'agriledger_dev_sid';
const DEV_SESSION_TTL_MS = 60 * 60 * 1000; // 1 hour temporary verification session

// Precomputed server-side hashes for local fallback when env vars are unset.
// Environment variables DEVELOPER_EMAIL and DEVELOPER_PASSWORD always take priority.
const FALLBACK_EMAIL_SHA256 = 'c1c69c0117534578223b7b0d9b9b7599b6dd0dc8a879039eb55165ffc8340fd3';
const FALLBACK_PASS_SCRYPT =
  '44124bac711e2b3d705c56fa6d4de788:0f96b62de2f93e842c03e6a03ee129fba0deba2a653cefd52d352e805ee856b4bd22bef191e5b5ae547971e1fa290c6f6fb24d97cb4e58774a6f4a46e92ab3a7';

function safeHexEqual(aHex: string, bHex: string): boolean {
  if (aHex.length !== bHex.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(aHex, 'hex'), Buffer.from(bHex, 'hex'));
  } catch {
    return false;
  }
}

function verifyScryptHash(plain: string, stored: string): boolean {
  const parts = stored.split(':');
  if (parts.length !== 2) return false;
  const [salt, keyHex] = parts;
  if (!salt || !keyHex) return false;
  try {
    const derived = crypto.scryptSync(plain, salt, 64);
    const expected = Buffer.from(keyHex, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

function safeStringEqual(a: string, b: string): boolean {
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

export function verifyDeveloperCredentials(emailRaw: string, passwordRaw: string): boolean {
  const normalizedEmail = String(emailRaw || '').trim().toLowerCase();
  const password = String(passwordRaw || '');
  if (!normalizedEmail || !password) return false;

  const envEmail = process.env.DEVELOPER_EMAIL?.trim().toLowerCase();
  const envPass = process.env.DEVELOPER_PASSWORD;

  const emailOk = envEmail
    ? safeStringEqual(normalizedEmail, envEmail)
    : safeHexEqual(crypto.createHash('sha256').update(normalizedEmail).digest('hex'), FALLBACK_EMAIL_SHA256);

  const passOk = envPass
    ? safeStringEqual(password, envPass)
    : verifyScryptHash(password, FALLBACK_PASS_SCRYPT);

  return emailOk && passOk;
}

export function createDevSession(db: DatabaseSync): { token: string; expiresAt: number } {
  db.prepare('DELETE FROM dev_sessions WHERE expires_at <= ?').run(Date.now());
  const token = crypto.randomBytes(32).toString('base64url');
  const tokenHash = hashToken(token);
  const expiresAt = Date.now() + DEV_SESSION_TTL_MS;
  db.prepare('INSERT INTO dev_sessions (token_hash, expires_at) VALUES (?, ?)').run(tokenHash, expiresAt);
  return { token, expiresAt };
}

export function deleteDevSession(db: DatabaseSync, tokenHash: string): void {
  db.prepare('DELETE FROM dev_sessions WHERE token_hash = ?').run(tokenHash);
}

export function setDevSessionCookie(res: Response, token: string, expiresAt: number): void {
  const maxAge = Math.max(0, Math.floor((expiresAt - Date.now()) / 1000));
  res.append(
    'Set-Cookie',
    `${DEV_SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=None; Partitioned`
  );
}

export function clearDevSessionCookie(res: Response): void {
  res.append(
    'Set-Cookie',
    `${DEV_SESSION_COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=None; Partitioned`
  );
}

export function extractDevCookieToken(req: Request): string | null {
  const raw = req.headers.cookie;
  if (!raw) return null;
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    if (key === DEV_SESSION_COOKIE_NAME) {
      const val = part.slice(idx + 1).trim();
      return val ? decodeURIComponent(val) : null;
    }
  }
  return null;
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

export interface DevRequest extends Request {
  devTokenHash?: string;
}

export function requireDevAuth(db: DatabaseSync) {
  return (req: DevRequest, res: Response, next: NextFunction): void => {
    const authHeader = req.headers.authorization;
    const bearer = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
    const cookieTok = bearer ? null : extractDevCookieToken(req);
    const token = bearer || cookieTok;
    if (!token) {
      res.status(401).json({ error: 'Verification required.' });
      return;
    }
    const tokenHash = hashToken(token);
    const row = dbGet<{ token_hash: string; expires_at: number }>(
      db,
      'SELECT token_hash, expires_at FROM dev_sessions WHERE token_hash = ?',
      tokenHash
    );
    if (!row || row.expires_at <= Date.now()) {
      if (row) deleteDevSession(db, tokenHash);
      res.status(401).json({ error: 'Session expired. Please verify again.' });
      return;
    }
    if (!bearer && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method.toUpperCase()) && !passesCsrfCheck(req)) {
      res.status(403).json({ error: 'Request origin check failed.' });
      return;
    }
    req.devTokenHash = tokenHash;
    next();
  };
}
