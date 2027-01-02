import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { defaultPermsForRole, hashPin } from './auth.ts';
import type { AppStatus, KhataSettings, LicenseMode, LicenseState, ShopSettings, StorageHistoryRow, StorageSummary, Store } from '../src/types/domain.ts';

const DATA_DIR = process.env.AGRILEDGER_DATA_DIR
  ? path.resolve(process.env.AGRILEDGER_DATA_DIR)
  : path.resolve(process.cwd(), 'data');
const DB_PATH = path.resolve(DATA_DIR, 'agriledger.sqlite');
const SCHEMA_CANDIDATES = [
  process.env.AGRILEDGER_SCHEMA_PATH || '',
  path.resolve(process.cwd(), 'server', 'schema.sql'),
  path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), 'schema.sql'),
].filter(Boolean);
const SCHEMA_PATH = SCHEMA_CANDIDATES.find((p) => fs.existsSync(p)) || SCHEMA_CANDIDATES[0];

export const APP_SCHEMA_VERSION = '2027.01-dual-firebase-v2';

export const DEFAULT_CATEGORIES = ['Seed', 'Fertilizer', 'Herbicide', 'Insecticide', 'Fungicide', 'Granules'];
export const DEFAULT_AREAS = ['Haroonabad', 'Moza Tahli Wala', 'Dunga Bunga', 'Kot Haidar Shah', 'Fort Abbas'];
export const DEFAULT_EXPENSE_CATEGORIES = ['Rent', 'Electricity', 'Fuel', 'Labor', 'Tea / Misc'];

let dbInstance: DatabaseSync | null = null;

export function getDbPathInfo(): { dataDir: string; dbPath: string; dbExists: boolean } {
  return {
    dataDir: DATA_DIR,
    dbPath: DB_PATH,
    dbExists: fs.existsSync(DB_PATH),
  };
}

export function getDb(): DatabaseSync {
  if (dbInstance) return dbInstance;
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  const db = new DatabaseSync(DB_PATH);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');

  const schemaSql = fs.readFileSync(SCHEMA_PATH, 'utf8');
  runInTransaction(db, () => {
    migrateLegacyColumns(db);
    db.exec(schemaSql);

    const appliedVersion = dbGet<{ value: string }>(
      db,
      "SELECT value FROM settings WHERE key = 'last_migration_version'"
    )?.value;

    if (appliedVersion !== APP_SCHEMA_VERSION) {
      const nowIso = new Date().toISOString();
      const upsertSetting = db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)');
      upsertSetting.run('last_migration_version', APP_SCHEMA_VERSION);
      upsertSetting.run('last_migration_at', nowIso);

      const workingDate =
        dbGet<{ value: string }>(db, "SELECT value FROM settings WHERE key = 'working_date'")?.value ||
        nowIso.slice(0, 10);
      const hhmm = new Date().toTimeString().slice(0, 5);
      const prevLabel = appliedVersion ? `from ${appliedVersion}` : 'initial baseline';
      db.prepare(
        'INSERT INTO audit_logs (ts, user_name, module, voucher, action, details) VALUES (?, ?, ?, ?, ?, ?)'
      ).run(
        `${workingDate} ${hhmm}`,
        'System',
        'System',
        '-',
        'UPGRADE_MIGRATION_OK',
        `Non-destructive schema migration verified (${APP_SCHEMA_VERSION}, ${prevLabel})`
      );
    }
  });

  seedIfEmpty(db);
  ensureDefaultStores(db);
  ensureDefaultKhataSettings(db);
  ensureExpenseAccountId(db);
  dbInstance = db;
  return db;
}

function migrateLegacyColumns(db: DatabaseSync): void {
  const userTable = dbGet<{ name: string }>(
    db,
    "SELECT name FROM sqlite_master WHERE type='table' AND name='users'"
  );
  if (userTable) {
    const uCols = new Set(dbAll<{ name: string }>(db, 'PRAGMA table_info(users)').map((c) => c.name));
    if (!uCols.has('is_active')) {
      db.exec('ALTER TABLE users ADD COLUMN is_active INTEGER NOT NULL DEFAULT 1;');
    }
    if (!uCols.has('updated_at')) {
      db.exec('ALTER TABLE users ADD COLUMN updated_at TEXT;');
    }
  }

  const accTable = dbGet<{ name: string }>(
    db,
    "SELECT name FROM sqlite_master WHERE type='table' AND name='accounts'"
  );
  if (accTable) {
    const aCols = new Set(dbAll<{ name: string }>(db, 'PRAGMA table_info(accounts)').map((c) => c.name));
    if (!aCols.has('roles_json')) {
      db.exec("ALTER TABLE accounts ADD COLUMN roles_json TEXT NOT NULL DEFAULT '[]';");
    }
  }

  const prodTable = dbGet<{ name: string }>(
    db,
    "SELECT name FROM sqlite_master WHERE type='table' AND name='products'"
  );
  if (prodTable) {
    const pCols = new Set(dbAll<{ name: string }>(db, 'PRAGMA table_info(products)').map((c) => c.name));
    if (!pCols.has('supplier_return_enabled')) {
      db.exec('ALTER TABLE products ADD COLUMN supplier_return_enabled INTEGER NOT NULL DEFAULT 0;');
    }
  }

  const txTable = dbGet<{ name: string }>(
    db,
    "SELECT name FROM sqlite_master WHERE type='table' AND name='transactions'"
  );
  if (!txTable) return;
  const cols = new Set(dbAll<{ name: string }>(db, 'PRAGMA table_info(transactions)').map((c) => c.name));
  if (!cols.has('locked_at')) {
    db.exec('ALTER TABLE transactions ADD COLUMN locked_at TEXT;');
  }
  if (!cols.has('ref_voucher_no')) {
    db.exec("ALTER TABLE transactions ADD COLUMN ref_voucher_no TEXT NOT NULL DEFAULT '';");
  }
  if (!cols.has('labor_cost')) {
    db.exec('ALTER TABLE transactions ADD COLUMN labor_cost REAL NOT NULL DEFAULT 0;');
  }
  if (!cols.has('freight_cost')) {
    db.exec('ALTER TABLE transactions ADD COLUMN freight_cost REAL NOT NULL DEFAULT 0;');
  }
  if (!cols.has('driver_ref')) {
    db.exec("ALTER TABLE transactions ADD COLUMN driver_ref TEXT NOT NULL DEFAULT '';");
  }
}

function ensureDefaultStores(db: DatabaseSync): void {
  const cnt = dbGet<{ cnt: number }>(db, 'SELECT COUNT(*) as cnt FROM stores')?.cnt || 0;
  if (cnt === 0) {
    const insert = db.prepare(
      'INSERT OR IGNORE INTO stores (id, name, code, is_active) VALUES (?, ?, ?, 1)'
    );
    insert.run('st_shop', 'Shop', 'SHOP');
  }
}

function ensureDefaultKhataSettings(db: DatabaseSync): void {
  db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('hard_block_overdue', '0')").run();
  db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('overdue_grace_days', '30')").run();
  db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('storage_quota_mb', '500')").run();
  db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('enforce_hard_limit', '1')").run();
  db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('app_status', 'Active')").run();
  db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('shop_tagline', 'Agro & Pesticide Center')").run();
  db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('shop_address', '')").run();
  db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('shop_phone', '')").run();
  db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('shop_ntn', '')").run();
  db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('shop_receipt_footer', 'Thank you for your business!')").run();
  db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('shop_logo_data_url', '')").run();
  db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('expense_categories', ?)").run(
    JSON.stringify(DEFAULT_EXPENSE_CATEGORIES)
  );
  // AI Credits defaults (editable per shop from isolated support console)
  db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('ai_monthly_allowance', '100')").run();
  db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('ai_credits_remaining', '100')").run();
  db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('ai_cost_chat', '1')").run();
  db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('ai_cost_import', '5')").run();
  db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('ai_auto_reset', '1')").run();
  db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('ai_reset_date', ?)").run(nextMonthIso());
  // Software trial / license defaults (7-day local trial on fresh install)
  const nowIso = new Date().toISOString();
  const trialExpiresIso = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
  db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('license_mode', 'trial_7d')").run();
  db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('license_trial_started_at', ?)").run(nowIso);
  db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('license_expires_at', ?)").run(trialExpiresIso);
  db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('license_last_seen_at', ?)").run(nowIso);
  db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('license_clock_tampered', '0')").run();
}

export function nextMonthIso(): string {
  const now = new Date();
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  return next.toISOString().slice(0, 10);
}

export function getExpenseCategories(db: DatabaseSync): string[] {
  const row = dbGet<{ value: string }>(db, "SELECT value FROM settings WHERE key = 'expense_categories'");
  if (!row) return [...DEFAULT_EXPENSE_CATEGORIES];
  try {
    const parsed = JSON.parse(row.value);
    return Array.isArray(parsed) && parsed.length > 0 ? parsed.map(String) : [...DEFAULT_EXPENSE_CATEGORIES];
  } catch {
    return [...DEFAULT_EXPENSE_CATEGORIES];
  }
}

export function saveExpenseCategories(db: DatabaseSync, categories: string[]): string[] {
  const cleaned = Array.from(new Set(categories.map((c) => c.trim()).filter(Boolean)));
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run('expense_categories', JSON.stringify(cleaned));
  return cleaned;
}

export function ensureExpenseAccountId(db: DatabaseSync): string {
  const existing = dbGet<{ id: string }>(db, "SELECT id FROM accounts WHERE id = 'acc_expenses'");
  if (existing) return existing.id;
  db.prepare(
    `INSERT OR IGNORE INTO accounts (id, code, name, category, roles_json, area, phone, guarantor, limit_amount, open_dr, open_cr, last_tally, is_system)
     VALUES ('acc_expenses', 'EXP-001', 'Shop Operating Expenses', 'Other', '["Other"]', 'General', '', '', 0, 0, 0, ?, 0)`
  ).run(getShopSettings(db).workingDate);
  return 'acc_expenses';
}

export function getAiQuotaConfig(db: DatabaseSync): import('../src/types/domain.ts').AiQuotaConfig {
  const rows = dbAll<{ key: string; value: string }>(
    db,
    "SELECT key, value FROM settings WHERE key LIKE 'ai_%'"
  );
  const map = new Map(rows.map((r) => [r.key, r.value]));
  const monthlyAllowance = Math.max(0, Math.floor(Number(map.get('ai_monthly_allowance') ?? '100')));
  let creditsRemaining = Math.max(0, Math.floor(Number(map.get('ai_credits_remaining') ?? String(monthlyAllowance))));
  const costChat = Math.max(0, Math.floor(Number(map.get('ai_cost_chat') ?? '1')));
  const costImport = Math.max(0, Math.floor(Number(map.get('ai_cost_import') ?? '5')));
  let resetDate = map.get('ai_reset_date') || nextMonthIso();
  const autoReset = (map.get('ai_auto_reset') ?? '1') === '1';

  // Automatic monthly reset check
  const todayIso = new Date().toISOString().slice(0, 10);
  if (autoReset && resetDate && todayIso >= resetDate) {
    creditsRemaining = monthlyAllowance;
    resetDate = nextMonthIso();
    const upsert = db.prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
    );
    upsert.run('ai_credits_remaining', String(creditsRemaining));
    upsert.run('ai_reset_date', resetDate);
  }

  return { creditsRemaining, monthlyAllowance, costChat, costImport, resetDate, autoReset };
}

export function setAiQuotaConfig(
  db: DatabaseSync,
  patch: Partial<import('../src/types/domain.ts').AiQuotaConfig>
): import('../src/types/domain.ts').AiQuotaConfig {
  const current = getAiQuotaConfig(db);
  const next = {
    creditsRemaining:
      patch.creditsRemaining !== undefined
        ? Math.max(0, Math.floor(Number(patch.creditsRemaining)))
        : current.creditsRemaining,
    monthlyAllowance:
      patch.monthlyAllowance !== undefined
        ? Math.max(0, Math.floor(Number(patch.monthlyAllowance)))
        : current.monthlyAllowance,
    costChat:
      patch.costChat !== undefined ? Math.max(0, Math.floor(Number(patch.costChat))) : current.costChat,
    costImport:
      patch.costImport !== undefined
        ? Math.max(0, Math.floor(Number(patch.costImport)))
        : current.costImport,
    resetDate: patch.resetDate !== undefined && /^\d{4}-\d{2}-\d{2}$/.test(patch.resetDate)
      ? patch.resetDate
      : current.resetDate,
    autoReset: patch.autoReset !== undefined ? Boolean(patch.autoReset) : current.autoReset,
  };
  const upsert = db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  );
  upsert.run('ai_credits_remaining', String(next.creditsRemaining));
  upsert.run('ai_monthly_allowance', String(next.monthlyAllowance));
  upsert.run('ai_cost_chat', String(next.costChat));
  upsert.run('ai_cost_import', String(next.costImport));
  upsert.run('ai_reset_date', next.resetDate);
  upsert.run('ai_auto_reset', next.autoReset ? '1' : '0');
  return next;
}

const INTERNAL_CIPHER_SETTING = 'internal_cipher_key';
const GEMINI_KEY_SETTING = 'gemini_api_key_enc';

function getOrCreateCipherKey(db: DatabaseSync): Buffer {
  const envSecret = process.env.DEV_KEY_SECRET?.trim() || process.env.SESSION_SECRET?.trim();
  if (envSecret) {
    return crypto.createHash('sha256').update(envSecret).digest();
  }
  const existing = dbGet<{ value: string }>(
    db,
    'SELECT value FROM settings WHERE key = ?',
    INTERNAL_CIPHER_SETTING
  );
  if (existing?.value && /^[0-9a-f]{64}$/i.test(existing.value)) {
    return Buffer.from(existing.value, 'hex');
  }
  const fresh = crypto.randomBytes(32);
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(INTERNAL_CIPHER_SETTING, fresh.toString('hex'));
  return fresh;
}

function encryptSecret(db: DatabaseSync, plain: string): string {
  const key = getOrCreateCipherKey(db);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${tag.toString('hex')}:${enc.toString('hex')}`;
}

function decryptSecret(db: DatabaseSync, payload: string): string {
  const parts = payload.split(':');
  if (parts.length !== 3) return '';
  const [ivHex, tagHex, dataHex] = parts;
  if (!ivHex || !tagHex || !dataHex) return '';
  try {
    const key = getOrCreateCipherKey(db);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    const dec = Buffer.concat([decipher.update(Buffer.from(dataHex, 'hex')), decipher.final()]);
    return dec.toString('utf8').trim();
  } catch {
    return '';
  }
}

export function setGeminiApiKey(db: DatabaseSync, rawKey: string): {
  configured: boolean;
  source: 'database' | 'env' | 'none';
  maskedLast4: string | null;
} {
  const trimmed = String(rawKey || '').trim();
  if (!trimmed) {
    db.prepare('DELETE FROM settings WHERE key = ?').run(GEMINI_KEY_SETTING);
  } else {
    const encrypted = encryptSecret(db, trimmed);
    db.prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
    ).run(GEMINI_KEY_SETTING, encrypted);
  }
  return getGeminiApiKeyStatus(db);
}

export function getGeminiApiKey(db: DatabaseSync): string {
  const row = dbGet<{ value: string }>(
    db,
    'SELECT value FROM settings WHERE key = ?',
    GEMINI_KEY_SETTING
  );
  if (row?.value) {
    const decrypted = decryptSecret(db, row.value);
    if (decrypted) return decrypted;
  }
  return process.env.GEMINI_API_KEY?.trim() || '';
}

export function getGeminiApiKeyStatus(db: DatabaseSync): {
  configured: boolean;
  source: 'database' | 'env' | 'none';
  maskedLast4: string | null;
} {
  const row = dbGet<{ value: string }>(
    db,
    'SELECT value FROM settings WHERE key = ?',
    GEMINI_KEY_SETTING
  );
  if (row?.value) {
    const decrypted = decryptSecret(db, row.value);
    if (decrypted) {
      return {
        configured: true,
        source: 'database',
        maskedLast4: decrypted.slice(-4),
      };
    }
  }
  const envKey = process.env.GEMINI_API_KEY?.trim() || '';
  if (envKey) {
    return {
      configured: true,
      source: 'env',
      maskedLast4: envKey.slice(-4),
    };
  }
  return { configured: false, source: 'none', maskedLast4: null };
}

function seedMinimalCleanBase(db: DatabaseSync): void {
  const upsertSetting = db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  );
  upsertSetting.run('shop_name', 'Kisan Shop');
  upsertSetting.run('shop_company', 'Grafino Agro');
  upsertSetting.run('shop_tagline', 'Agrochemical POS & Khata');
  upsertSetting.run('shop_address', '');
  upsertSetting.run('shop_city', 'Haroonabad');
  upsertSetting.run('shop_phone', '');
  upsertSetting.run('shop_ntn', '');
  upsertSetting.run('shop_receipt_footer', '');
  upsertSetting.run('shop_logo_data_url', '');
  upsertSetting.run('working_date', new Date().toISOString().slice(0, 10));
  upsertSetting.run('seq', '0');
  upsertSetting.run('categories', JSON.stringify(DEFAULT_CATEGORIES));
  upsertSetting.run('areas', JSON.stringify(DEFAULT_AREAS));
  upsertSetting.run('expense_categories', JSON.stringify(DEFAULT_EXPENSE_CATEGORIES));

  // Keep minimal Owner account (PIN 1234) so the app stays immediately usable
  db.prepare(
    `INSERT INTO users (id, name, username, pin_hash, role, perms_json, is_active)
     VALUES (?, ?, ?, ?, ?, ?, 1)`
  ).run('u_owner', 'Owner', 'OWNER', hashPin('1234'), 'Owner', JSON.stringify(defaultPermsForRole('Owner')));

  // Default cash policy
  db.prepare(
    'INSERT INTO policies (code, name, type, ref_code, disc) VALUES (?, ?, ?, ?, ?)'
  ).run('NGS+NRSG-26', 'General Cash & Regular', 'Cash', '', 0);

  // Minimal required system/cash/expense accounts so POS & Expenses function immediately
  const today = new Date().toISOString().slice(0, 10);
  const insertAcc = db.prepare(
    `INSERT INTO accounts (id, code, name, category, roles_json, area, phone, guarantor, limit_amount, open_dr, open_cr, last_tally, is_system)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  insertAcc.run('acc_walkin', '00000000001', 'Cash Sales Account', 'Customer', '["Customer"]', 'General', '', '', 0, 0, 0, today, 1);
  insertAcc.run('acc_cash', 'CSH-001', 'Shop Cash Counter', 'Cash', '["Cash"]', 'General', '', '', 0, 0, 0, today, 0);
  insertAcc.run('acc_expenses', 'EXP-001', 'Shop Operating Expenses', 'Other', '["Other"]', 'General', '', '', 0, 0, 0, today, 0);
}

export function resetDatabaseToDemo(
  db: DatabaseSync,
  actorLabel = 'System Support'
): { deletedCounts: Record<string, number> } {
  const preserveKeys = [
    'storage_quota_mb',
    'enforce_hard_limit',
    'app_status',
    'ai_monthly_allowance',
    'ai_credits_remaining',
    'ai_cost_chat',
    'ai_cost_import',
    'ai_reset_date',
    'ai_auto_reset',
    'license_mode',
    'license_trial_started_at',
    'license_expires_at',
    'license_last_seen_at',
    'license_clock_tampered',
    INTERNAL_CIPHER_SETTING,
    GEMINI_KEY_SETTING,
  ];
  const preserved: Array<{ key: string; value: string }> = [];
  for (const k of preserveKeys) {
    const row = dbGet<{ key: string; value: string }>(db, 'SELECT key, value FROM settings WHERE key = ?', k);
    if (row) preserved.push(row);
  }

  // Dynamically discover all non-internal base tables so no live table is ever missed.
  // Keep dev_sessions intact so the current maintenance session can read the confirmation response.
  const allTables = dbAll<{ name: string }>(
    db,
    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name != 'dev_sessions'"
  ).map((t) => t.name);

  const deletedCounts: Record<string, number> = {};

  db.exec('PRAGMA foreign_keys = OFF;');
  try {
    runInTransaction(db, () => {
      db.exec('DROP TRIGGER IF EXISTS trg_prevent_posted_tx_update;');
      db.exec('DROP TRIGGER IF EXISTS trg_prevent_posted_tx_delete;');

      for (const tableName of allTables) {
        if (!/^[a-zA-Z0-9_]+$/.test(tableName)) continue;
        const countRow = dbGet<{ cnt: number }>(db, `SELECT COUNT(*) as cnt FROM "${tableName}"`);
        const beforeCount = Number(countRow?.cnt || 0);
        if (tableName === 'settings') {
          const delRes = db.prepare(
            `DELETE FROM settings WHERE key NOT IN (${preserveKeys.map(() => '?').join(', ')})`
          ).run(...preserveKeys);
          deletedCounts[tableName] = Number(delRes.changes || 0);
        } else {
          db.exec(`DELETE FROM "${tableName}";`);
          deletedCounts[tableName] = beforeCount;
        }
      }

      // Reset AUTOINCREMENT counters if sqlite_sequence exists
      const hasSeq = dbGet<{ name: string }>(
        db,
        "SELECT name FROM sqlite_master WHERE type='table' AND name='sqlite_sequence'"
      );
      if (hasSeq) {
        db.exec('DELETE FROM sqlite_sequence;');
      }

      // Re-seed clean minimal base (Owner + Walk-in Cash + Shop Cash + Expenses account; zero old live records)
      seedMinimalCleanBase(db);

      const upsert = db.prepare(
        'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
      );
      for (const p of preserved) {
        upsert.run(p.key, p.value);
      }

      db.exec(`
        CREATE TRIGGER IF NOT EXISTS trg_prevent_posted_tx_update
        BEFORE UPDATE ON transactions
        WHEN OLD.is_locked = 1
        BEGIN
          SELECT RAISE(ABORT, 'Posted voucher is immutable. Create a Reversal or Adjustment voucher instead.');
        END;
        CREATE TRIGGER IF NOT EXISTS trg_prevent_posted_tx_delete
        BEFORE DELETE ON transactions
        WHEN OLD.is_locked = 1
        BEGIN
          SELECT RAISE(ABORT, 'Posted voucher cannot be deleted. Create a Reversal or Adjustment voucher instead.');
        END;
      `);
    });
  } finally {
    db.exec('PRAGMA foreign_keys = ON;');
  }

  ensureDefaultStores(db);
  ensureDefaultKhataSettings(db);
  ensureExpenseAccountId(db);
  writeAuditLog(db, actorLabel, 'System', '-', 'RemoveAllData', 'All live records cleared and database reset to clean state');
  recordStorageSnapshot(db, 'All data removed');

  // Truncate SQLite WAL so .sqlite-wal does not retain stale pages
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  } catch {
    // Non-fatal if DB is in-memory or non-WAL mode
  }

  return { deletedCounts };
}

export function runInTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore rollback error if transaction already aborted
    }
    throw err;
  }
}

export type SqlParam = string | number | bigint | Uint8Array | null;

export function dbGet<T>(db: DatabaseSync, sql: string, ...params: SqlParam[]): T | undefined {
  return db.prepare(sql).get(...params) as unknown as T | undefined;
}

export function dbAll<T>(db: DatabaseSync, sql: string, ...params: SqlParam[]): T[] {
  return db.prepare(sql).all(...params) as unknown as T[];
}

export const DEFAULT_RECEIPT_PARTNER_LOGOS = [
  { name: 'ALTIGA' },
  { name: 'Arysta LifeScience' },
  { name: 'FMC shop' },
  { name: 'JAFFER GROUP' },
  { name: 'BAYER' },
];

export function getReceiptSettings(db: DatabaseSync) {
  const rows = dbAll<{ key: string; value: string }>(
    db,
    "SELECT key, value FROM settings WHERE key LIKE 'receipt_%'"
  );
  const map = new Map(rows.map((r) => [r.key, r.value]));
  const rawSize = map.get('receipt_paper_size');
  const paperSize: '80mm' | '58mm' | 'A5' | 'A4' =
    rawSize === '80mm' || rawSize === '58mm' || rawSize === 'A5' || rawSize === 'A4'
      ? rawSize
      : 'A5';

  let partnerLogos: Array<{ name: string; dataUrl?: string }> = DEFAULT_RECEIPT_PARTNER_LOGOS;
  const rawLogos = map.get('receipt_partner_logos_json');
  if (rawLogos) {
    try {
      const parsed = JSON.parse(rawLogos);
      if (Array.isArray(parsed) && parsed.length > 0) {
        partnerLogos = parsed
          .filter((item) => item && typeof item.name === 'string')
          .slice(0, 8)
          .map((item) => ({
            name: String(item.name).trim(),
            ...(typeof item.dataUrl === 'string' && item.dataUrl ? { dataUrl: item.dataUrl } : {}),
          }));
      }
    } catch {
      partnerLogos = DEFAULT_RECEIPT_PARTNER_LOGOS;
    }
  }

  return {
    shopBoxTitle: map.get('receipt_shop_box_title') ?? 'KISAN SHOP',
    urduTitle: map.get('receipt_urdu_title') ?? 'کسان شاپ',
    urduAddress: map.get('receipt_urdu_address') ?? 'چمن بازار ہارون آباد',
    phonePrimary: map.get('receipt_phone_primary') ?? '0300-5099088',
    phoneSecondary: map.get('receipt_phone_secondary') ?? '0306-6312233',
    showUrduLabels: map.get('receipt_show_urdu_labels') !== '0',
    printerName: map.get('receipt_printer_name') ?? '',
    paperSize,
    autoPrint: map.get('receipt_auto_print') === '1',
    partnerLogos,
  };
}

export function getShopSettings(db: DatabaseSync): ShopSettings {
  const rows = dbAll<{ key: string; value: string }>(db, 'SELECT key, value FROM settings');
  const map = new Map(rows.map((r) => [r.key, r.value]));
  const rawStatus = map.get('app_status');
  const appStatus: AppStatus =
    rawStatus === 'Read-Only' || rawStatus === 'Maintenance' ? rawStatus : 'Active';
  return {
    name: map.get('shop_name') || 'Khadam Spray Center',
    company: map.get('shop_company') || 'Greenlet International',
    tagline: map.get('shop_tagline') ?? 'Agro & Pesticide Center',
    address: map.get('shop_address') ?? '',
    city: map.get('shop_city') || 'Haroonabad',
    phone: map.get('shop_phone') ?? '',
    ntn: map.get('shop_ntn') ?? '',
    receiptFooter: map.get('shop_receipt_footer') ?? 'Thank you for your business!',
    logoDataUrl: map.get('shop_logo_data_url') ?? '',
    receipt: getReceiptSettings(db),
    appStatus,
    workingDate: map.get('working_date') || '2026-12-29',
    seq: Number(map.get('seq') || '34102'),
  };
}

export function saveShopProfile(
  db: DatabaseSync,
  patch: Partial<{
    name: string;
    company: string;
    tagline: string;
    address: string;
    city: string;
    phone: string;
    ntn: string;
    receiptFooter: string;
    logoDataUrl: string;
    receipt: Partial<{
      shopBoxTitle: string;
      urduTitle: string;
      urduAddress: string;
      phonePrimary: string;
      phoneSecondary: string;
      showUrduLabels: boolean;
      printerName: string;
      paperSize: '80mm' | '58mm' | 'A5' | 'A4';
      autoPrint: boolean;
      partnerLogos: Array<{ name: string; dataUrl?: string }>;
    }>;
  }>
): ShopSettings {
  const upsert = db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  );
  if (patch.name !== undefined) upsert.run('shop_name', patch.name.trim());
  if (patch.company !== undefined) upsert.run('shop_company', patch.company.trim());
  if (patch.tagline !== undefined) upsert.run('shop_tagline', patch.tagline.trim());
  if (patch.address !== undefined) upsert.run('shop_address', patch.address.trim());
  if (patch.city !== undefined) upsert.run('shop_city', patch.city.trim());
  if (patch.phone !== undefined) upsert.run('shop_phone', patch.phone.trim());
  if (patch.ntn !== undefined) upsert.run('shop_ntn', patch.ntn.trim());
  if (patch.receiptFooter !== undefined) upsert.run('shop_receipt_footer', patch.receiptFooter.trim());
  if (patch.logoDataUrl !== undefined) upsert.run('shop_logo_data_url', patch.logoDataUrl);
  if (patch.receipt) {
    const r = patch.receipt;
    if (r.shopBoxTitle !== undefined) upsert.run('receipt_shop_box_title', r.shopBoxTitle.trim());
    if (r.urduTitle !== undefined) upsert.run('receipt_urdu_title', r.urduTitle.trim());
    if (r.urduAddress !== undefined) upsert.run('receipt_urdu_address', r.urduAddress.trim());
    if (r.phonePrimary !== undefined) upsert.run('receipt_phone_primary', r.phonePrimary.trim());
    if (r.phoneSecondary !== undefined) upsert.run('receipt_phone_secondary', r.phoneSecondary.trim());
    if (r.showUrduLabels !== undefined) upsert.run('receipt_show_urdu_labels', r.showUrduLabels ? '1' : '0');
    if (r.printerName !== undefined) upsert.run('receipt_printer_name', r.printerName.trim());
    if (r.paperSize !== undefined) upsert.run('receipt_paper_size', r.paperSize);
    if (r.autoPrint !== undefined) upsert.run('receipt_auto_print', r.autoPrint ? '1' : '0');
    if (Array.isArray(r.partnerLogos)) {
      upsert.run(
        'receipt_partner_logos_json',
        JSON.stringify(
          r.partnerLogos.slice(0, 8).map((item) => ({
            name: String(item.name || '').trim(),
            ...(item.dataUrl ? { dataUrl: item.dataUrl } : {}),
          }))
        )
      );
    }
  }
  return getShopSettings(db);
}

export function getAppStatus(db: DatabaseSync): AppStatus {
  const row = dbGet<{ value: string }>(db, "SELECT value FROM settings WHERE key = 'app_status'");
  if (row?.value === 'Read-Only' || row?.value === 'Maintenance') return row.value;
  return 'Active';
}

export function setAppStatus(db: DatabaseSync, status: AppStatus): AppStatus {
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run('app_status', status);
  return status;
}

const CLOCK_ROLLBACK_TOLERANCE_MS = 5 * 60 * 1000; // 5 minutes

export function getLicenseState(db: DatabaseSync, touch = true): LicenseState {
  const rows = dbAll<{ key: string; value: string }>(
    db,
    "SELECT key, value FROM settings WHERE key IN ('license_mode','license_trial_started_at','license_expires_at','license_last_seen_at','license_clock_tampered','app_status')"
  );
  const map = new Map(rows.map((r) => [r.key, r.value]));
  const upsert = db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  );

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const rawMode = map.get('license_mode');
  const mode: LicenseMode =
    rawMode === 'licensed' || rawMode === 'expired' || rawMode === 'trial_7d' ? rawMode : 'trial_7d';

  let trialStartedAt = map.get('license_trial_started_at') || '';
  if (!Number.isFinite(Date.parse(trialStartedAt))) {
    trialStartedAt = nowIso;
    if (touch) upsert.run('license_trial_started_at', trialStartedAt);
  }

  let expiresAt = map.get('license_expires_at') || '';
  if (!Number.isFinite(Date.parse(expiresAt))) {
    expiresAt = new Date(Date.parse(trialStartedAt) + 7 * 24 * 60 * 60 * 1000).toISOString();
    if (touch) upsert.run('license_expires_at', expiresAt);
  }

  let lastSeenAt = map.get('license_last_seen_at') || '';
  let lastSeenMs = Date.parse(lastSeenAt);
  if (!Number.isFinite(lastSeenMs)) {
    lastSeenAt = nowIso;
    lastSeenMs = nowMs;
    if (touch) upsert.run('license_last_seen_at', lastSeenAt);
  }

  let clockTampered = map.get('license_clock_tampered') === '1';
  if (nowMs < lastSeenMs - CLOCK_ROLLBACK_TOLERANCE_MS) {
    if (!clockTampered) {
      clockTampered = true;
      upsert.run('license_clock_tampered', '1');
    }
  } else if (touch && nowMs - lastSeenMs > 30_000) {
    lastSeenAt = nowIso;
    lastSeenMs = nowMs;
    upsert.run('license_last_seen_at', lastSeenAt);
  }

  const maintenanceLocked = map.get('app_status') === 'Maintenance';
  const expiresMs = Date.parse(expiresAt);
  const msRemaining = Math.max(0, expiresMs - nowMs);
  const daysRemaining = Math.ceil(msRemaining / (24 * 60 * 60 * 1000));
  const isPastExpiry = Number.isFinite(expiresMs) && nowMs > expiresMs;

  let blockReason: LicenseState['blockReason'] = 'none';
  if (maintenanceLocked) {
    blockReason = 'maintenance';
  } else if (clockTampered) {
    blockReason = 'clock_tamper';
  } else if (mode === 'expired') {
    blockReason = 'expired';
  } else if (isPastExpiry) {
    blockReason = mode === 'trial_7d' ? 'trial_expired' : 'expired';
  }

  return {
    mode,
    trialStartedAt,
    expiresAt,
    lastSeenAt,
    clockTampered,
    maintenanceLocked,
    blocked: blockReason !== 'none',
    blockReason,
    daysRemaining: blockReason === 'none' ? daysRemaining : 0,
  };
}

export function updateLicenseState(
  db: DatabaseSync,
  patch: {
    mode: LicenseMode;
    expiresAt?: string;
    clearMaintenance?: boolean;
  }
): LicenseState {
  const upsert = db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  );
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  let nextExpiresAt = patch.expiresAt?.trim() || '';
  if (nextExpiresAt) {
    const normalized = /^\d{4}-\d{2}-\d{2}$/.test(nextExpiresAt)
      ? `${nextExpiresAt}T23:59:59.999Z`
      : nextExpiresAt;
    if (!Number.isFinite(Date.parse(normalized))) {
      throw new Error('Invalid expiry date.');
    }
    nextExpiresAt = new Date(Date.parse(normalized)).toISOString();
  } else if (patch.mode === 'trial_7d') {
    nextExpiresAt = new Date(nowMs + 7 * 24 * 60 * 60 * 1000).toISOString();
    upsert.run('license_trial_started_at', nowIso);
  } else if (patch.mode === 'licensed') {
    nextExpiresAt = new Date(nowMs + 365 * 24 * 60 * 60 * 1000).toISOString();
  } else {
    nextExpiresAt = nowIso;
  }

  upsert.run('license_mode', patch.mode);
  upsert.run('license_expires_at', nextExpiresAt);
  upsert.run('license_last_seen_at', nowIso);
  upsert.run('license_clock_tampered', '0');
  if (patch.clearMaintenance && patch.mode !== 'expired') {
    upsert.run('app_status', 'Active');
  }
  return getLicenseState(db, false);
}

export function resetLicenseClockTamper(db: DatabaseSync): LicenseState {
  const upsert = db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  );
  upsert.run('license_clock_tampered', '0');
  upsert.run('license_last_seen_at', new Date().toISOString());
  return getLicenseState(db, false);
}

export function getStorageConfig(db: DatabaseSync): { quotaMb: number; enforceHardLimit: boolean } {
  const quotaRow = dbGet<{ value: string }>(db, "SELECT value FROM settings WHERE key = 'storage_quota_mb'");
  const enforceRow = dbGet<{ value: string }>(db, "SELECT value FROM settings WHERE key = 'enforce_hard_limit'");
  const quotaMb = Math.max(1, Number(quotaRow?.value || '500'));
  const enforceHardLimit = enforceRow ? enforceRow.value === '1' : true;
  return { quotaMb, enforceHardLimit };
}

export function setStorageConfig(
  db: DatabaseSync,
  quotaMb: number,
  enforceHardLimit: boolean
): { quotaMb: number; enforceHardLimit: boolean } {
  const cleanQuota = Math.max(1, Math.min(102400, Number(quotaMb)));
  const upsert = db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  );
  upsert.run('storage_quota_mb', String(cleanQuota));
  upsert.run('enforce_hard_limit', enforceHardLimit ? '1' : '0');
  return { quotaMb: cleanQuota, enforceHardLimit };
}

function safeFileSize(filePath: string): number {
  try {
    return fs.existsSync(filePath) ? fs.statSync(filePath).size : 0;
  } catch {
    return 0;
  }
}

export function computeStorageMetrics(db: DatabaseSync): StorageSummary {
  const dbBytes = safeFileSize(DB_PATH);
  const walBytes = safeFileSize(`${DB_PATH}-wal`) + safeFileSize(`${DB_PATH}-shm`);
  const logoRow = dbGet<{ value: string }>(db, "SELECT value FROM settings WHERE key = 'shop_logo_data_url'");
  const logoBytes = Buffer.byteLength(logoRow?.value || '', 'utf8');
  const auditRow = dbGet<{ bytes: number }>(
    db,
    'SELECT COALESCE(SUM(LENGTH(ts) + LENGTH(user_name) + LENGTH(module) + LENGTH(voucher) + LENGTH(action) + LENGTH(details)), 0) as bytes FROM audit_logs'
  );
  const txRow = dbGet<{ bytes: number }>(
    db,
    'SELECT COALESCE(SUM(LENGTH(voucher_no) + LENGTH(remarks) + LENGTH(policy) + LENGTH(pr_no)), 0) as bytes FROM transactions'
  );
  const auditBytes = Number(auditRow?.bytes || 0);
  const txBytes = Number(txRow?.bytes || 0);

  // Total allocated on disk (DB + WAL/SHM) — logo/audit/tx live inside SQLite,
  // so take max(onDisk, logicalSum) to avoid double counting while ensuring accurate byte tracking.
  const logicalBytes = logoBytes + auditBytes + txBytes;
  const totalUsedBytes = Math.max(dbBytes + walBytes, logicalBytes);
  const totalUsedMb = Number((totalUsedBytes / (1024 * 1024)).toFixed(2));
  const { quotaMb, enforceHardLimit } = getStorageConfig(db);
  const percentUsed = Number(Math.min(100, (totalUsedMb / Math.max(1, quotaMb)) * 100).toFixed(1));
  const isExceeded = totalUsedBytes >= quotaMb * 1024 * 1024;
  return {
    dbBytes,
    walBytes,
    logoBytes,
    auditBytes,
    txBytes,
    totalUsedBytes,
    totalUsedMb,
    quotaMb,
    percentUsed,
    enforceHardLimit,
    isExceeded,
    appStatus: getAppStatus(db),
  };
}

export function recordStorageSnapshot(db: DatabaseSync, note: string): void {
  const m = computeStorageMetrics(db);
  db.prepare(
    'INSERT INTO storage_usage_history (ts, used_mb, quota_mb, enforce_hard_limit, app_status, note) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(new Date().toISOString(), m.totalUsedMb, m.quotaMb, m.enforceHardLimit ? 1 : 0, m.appStatus, note);
}

export function getStorageUsageHistory(db: DatabaseSync, limit = 30): StorageHistoryRow[] {
  return dbAll<{
    id: number;
    ts: string;
    used_mb: number;
    quota_mb: number;
    enforce_hard_limit: number;
    app_status: string;
    note: string;
  }>(db, 'SELECT * FROM storage_usage_history ORDER BY id DESC LIMIT ?', limit).map((r) => ({
    id: r.id,
    ts: r.ts,
    usedMb: Number(r.used_mb),
    quotaMb: Number(r.quota_mb),
    enforceHardLimit: r.enforce_hard_limit === 1,
    appStatus:
      r.app_status === 'Read-Only' || r.app_status === 'Maintenance'
        ? r.app_status
        : 'Active',
    note: r.note,
  }));
}

export function getStores(db: DatabaseSync): Store[] {
  return dbAll<{ id: string; name: string; code: string; is_active: number; created_at: string }>(
    db,
    'SELECT id, name, code, is_active, created_at FROM stores ORDER BY created_at ASC, name ASC'
  ).map((s) => ({
    id: s.id,
    name: s.name,
    code: s.code,
    isActive: s.is_active === 1,
    createdAt: s.created_at,
  }));
}

export function nextVoucherSeq(db: DatabaseSync): number {
  const row = dbGet<{ value: string }>(db, 'SELECT value FROM settings WHERE key = ?', 'seq');
  const next = Number(row?.value || '34102') + 1;
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run('seq', String(next));
  return next;
}

export function getCategories(db: DatabaseSync): string[] {
  const row = dbGet<{ value: string }>(db, 'SELECT value FROM settings WHERE key = ?', 'categories');
  if (!row) return [...DEFAULT_CATEGORIES];
  try {
    const parsed = JSON.parse(row.value);
    return Array.isArray(parsed) ? parsed.map(String) : [...DEFAULT_CATEGORIES];
  } catch {
    return [...DEFAULT_CATEGORIES];
  }
}

export function saveCategories(db: DatabaseSync, categories: string[]): string[] {
  const cleaned = Array.from(new Set(categories.map((c) => c.trim()).filter(Boolean)));
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run('categories', JSON.stringify(cleaned));
  return cleaned;
}

export function getAreas(db: DatabaseSync): string[] {
  const row = dbGet<{ value: string }>(db, 'SELECT value FROM settings WHERE key = ?', 'areas');
  if (!row) return [...DEFAULT_AREAS];
  try {
    const parsed = JSON.parse(row.value);
    return Array.isArray(parsed) ? parsed.map(String) : [...DEFAULT_AREAS];
  } catch {
    return [...DEFAULT_AREAS];
  }
}

export function saveAreas(db: DatabaseSync, areas: string[]): string[] {
  const cleaned = Array.from(new Set(areas.map((a) => a.trim()).filter(Boolean)));
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run('areas', JSON.stringify(cleaned));
  return cleaned;
}

export function getKhataSettings(db: DatabaseSync): KhataSettings {
  const hard = dbGet<{ value: string }>(db, 'SELECT value FROM settings WHERE key = ?', 'hard_block_overdue');
  const grace = dbGet<{ value: string }>(db, 'SELECT value FROM settings WHERE key = ?', 'overdue_grace_days');
  return {
    hardBlockOverdue: hard?.value === '1',
    overdueGraceDays: Math.max(0, Number(grace?.value ?? '30')),
  };
}

export function setKhataSettings(db: DatabaseSync, next: Partial<KhataSettings>): KhataSettings {
  const current = getKhataSettings(db);
  const updated: KhataSettings = {
    hardBlockOverdue: next.hardBlockOverdue ?? current.hardBlockOverdue,
    overdueGraceDays:
      next.overdueGraceDays !== undefined
        ? Math.max(0, Math.floor(next.overdueGraceDays))
        : current.overdueGraceDays,
  };
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run('hard_block_overdue', updated.hardBlockOverdue ? '1' : '0');
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run('overdue_grace_days', String(updated.overdueGraceDays));
  return updated;
}

export function getDefaultCashAccountId(db: DatabaseSync): string {
  const row = dbGet<{ id: string }>(
    db,
    "SELECT id FROM accounts WHERE category = 'Cash' ORDER BY CASE WHEN id = 'acc_cash' THEN 0 ELSE 1 END, name ASC LIMIT 1"
  );
  return row?.id || 'acc_cash';
}

export function getDefaultBankAccountId(db: DatabaseSync): string | null {
  const row = dbGet<{ id: string }>(
    db,
    "SELECT id FROM accounts WHERE category = 'Bank' OR roles_json LIKE '%\"Banking\"%' ORDER BY name ASC LIMIT 1"
  );
  return row?.id || null;
}

export function writeAuditLog(
  db: DatabaseSync,
  userName: string,
  module: string,
  voucher: string,
  action: string,
  details: string
): void {
  const workingDate = getShopSettings(db).workingDate;
  const hhmm = new Date().toTimeString().slice(0, 5);
  db.prepare(
    'INSERT INTO audit_logs (ts, user_name, module, voucher, action, details) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(`${workingDate} ${hhmm}`, userName, module, voucher, action, details);
}

function seedIfEmpty(db: DatabaseSync): void {
  const userCount = dbGet<{ cnt: number }>(db, 'SELECT COUNT(*) as cnt FROM users')?.cnt || 0;
  if (userCount > 0) return;
  runInTransaction(db, () => {
    seedDemoRows(db);
  });
}

function seedDemoRows(db: DatabaseSync): void {
    const insertSetting = db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)');
    insertSetting.run('shop_name', 'Khadam Spray Center');
    insertSetting.run('shop_company', 'Greenlet International');
    insertSetting.run('shop_city', 'Haroonabad');
    insertSetting.run('working_date', '2026-12-29');
    insertSetting.run('seq', '34102');
    insertSetting.run('categories', JSON.stringify(DEFAULT_CATEGORIES));
    insertSetting.run('areas', JSON.stringify(DEFAULT_AREAS));

    const insertStore = db.prepare('INSERT OR IGNORE INTO stores (id, name, code, is_active) VALUES (?, ?, ?, 1)');
    insertStore.run('st_shop', 'Shop', 'SHOP');

    const insertUser = db.prepare(
      'INSERT INTO users (id, name, username, pin_hash, role, perms_json) VALUES (?, ?, ?, ?, ?, ?)'
    );
    const seedUsers = [
      { id: 'u_owner', name: 'Arif Mahmood', username: 'OWNER', pin: '1234', role: 'Owner' as const },
      { id: 'u_mgr', name: 'Bilal Ahmed', username: 'MGR', pin: '2222', role: 'Manager' as const },
      { id: 'u_cash', name: 'Usman Tariq', username: 'CASHIER', pin: '3333', role: 'Cashier' as const },
      { id: 'u_store', name: 'Kamran Ali', username: 'STORE', pin: '4444', role: 'Storekeeper' as const },
    ];
    for (const u of seedUsers) {
      insertUser.run(u.id, u.name, u.username, hashPin(u.pin), u.role, JSON.stringify(defaultPermsForRole(u.role)));
    }

    const insertPolicy = db.prepare(
      'INSERT INTO policies (code, name, type, ref_code, disc) VALUES (?, ?, ?, ?, ?)'
    );
    const seedPolicies = [
      ['NGS+NRSG-26', 'General Cash & Regular', 'Cash', '', 0],
      ['NFU01G-26', 'Credit Agro Policy', 'Credit', '', 10],
      ['NBP01G-26', 'Bulk Booking', 'Cash', '', 20],
      ['NGS+NRSG-26 (SEC-2)', 'Secure Reserve T2', 'Secure Reserve', 'NAB01G-26', 0],
    ] as const;
    for (const p of seedPolicies) {
      insertPolicy.run(p[0], p[1], p[2], p[3], p[4]);
    }

    const insertAccount = db.prepare(
      `INSERT INTO accounts (id, code, name, category, roles_json, area, phone, guarantor, limit_amount, open_dr, open_cr, last_tally, is_system)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const seedAccounts = [
      ['acc_walkin', '00000000001', 'Cash Sales Account', 'Customer', '["Customer"]', 'Haroonabad', '', '', 0, 0, 0, '2026-12-29', 1],
      ['acc_khadam', '02029025376', 'Khadam Spray Center', 'Customer', '["Customer","Supplier"]', 'Haroonabad', '923006544878', 'C/o Ch. Akhtar', 3000000, 4998488.3, 4016521.1, '2026-11-03', 0],
      ['acc_aamir', '02029025410', 'Aamir Yar Girwa', 'Customer', '["Customer"]', 'Moza Tahli Wala', '923186444878', 'C/o Umar Hayat', 150000, 82340, 0, '2026-12-15', 0],
      ['acc_basharat', '02029025422', 'Basharat Spray Center', 'Customer', '["Customer"]', 'Dunga Bunga', '923017788990', 'C/o Mazhar', 500000, 145000, 0, '2026-12-10', 0],
      ['acc_greenlet', 'SUP-1001', 'Greenlet International', 'Supplier', '["Supplier"]', 'Haroonabad', '92616539001', 'Multan', 0, 0, 607350, '2026-12-20', 0],
      ['acc_cropag', 'SUP-1002', 'Crop AG Chemicals', 'Supplier', '["Supplier"]', 'Haroonabad', '92423578112', 'Lahore', 0, 0, 239605, '2026-12-18', 0],
      ['acc_hbl', 'BNK-5203', 'HBL 5203 Main', 'Bank', '["Banking"]', 'Haroonabad', '', '', 0, 420000, 0, '2026-12-28', 0],
      ['acc_meezan', 'BNK-0811', 'Meezan Bank Agro', 'Bank', '["Banking"]', 'Haroonabad', '', '', 0, 185000, 0, '2026-12-28', 0],
      ['acc_cash', 'CSH-001', 'Shop Cash Counter', 'Cash', '["Cash"]', 'Haroonabad', '', '', 0, 85400, 0, '2026-12-29', 0],
      ['acc_expenses', 'EXP-001', 'Shop Operating Expenses', 'Other', '["Other"]', 'General', '', '', 0, 0, 0, '2026-12-29', 0],
    ] as const;
    for (const a of seedAccounts) {
      insertAccount.run(...a);
    }

    const insertProduct = db.prepare(
      `INSERT INTO products (id, name, group_name, category, company, pack, units_per_carton, sale_price, purchase_price, min_stock, supplier_return_enabled)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const seedProducts = [
      ['p1', 'Wheat Seed Akbar-2026', 'Rabi Seed', 'Seed', 'Greenlet International', '50 kg', 1, 4800, 4200, 10, 0],
      ['p2', 'DAP Fertilizer', 'Base NPK', 'Fertilizer', 'Crop AG Chemicals', '50 kg', 1, 12600, 11800, 12, 0],
      ['p3', 'AEGIS ESR 800 ML', 'Post Weed', 'Herbicide', 'Greenlet International', '800 ml', 12, 1690, 1380, 24, 1],
      ['p4', 'Acetamaprid 20% SP', 'Sucking Pest', 'Insecticide', 'Crop AG Chemicals', '250 gm', 20, 1300, 1020, 30, 1],
      ['p5', 'RESCUE 80 WP', 'Blight Control', 'Fungicide', 'Greenlet International', '250 gm', 24, 460, 350, 40, 0],
      ['p6', 'STONER 4 G', 'Root Borer', 'Granules', 'Crop AG Chemicals', '9 kg', 4, 2750, 2300, 30, 1],
      ['p7', 'BLAN 20% EC', 'Broadleaf', 'Herbicide', 'Greenlet International', '800 ml', 12, 2870, 2420, 25, 1],
      ['p8', 'FINDER CHELATED 5%', 'Micronutrient', 'Fertilizer', 'Greenlet International', '2 kg', 10, 1990, 1610, 20, 0],
      ['p9', 'Cotton Seed FH-142', 'Kharif Seed', 'Seed', 'Crop AG Chemicals', '5 kg', 6, 2100, 1750, 18, 0],
      ['p10', 'HYDRAL 15% EC', 'Whitefly', 'Insecticide', 'Greenlet International', '500 ml', 12, 1360, 1100, 45, 1],
    ] as const;
    for (const p of seedProducts) {
      insertProduct.run(...p);
    }

    const insertBatch = db.prepare(
      `INSERT INTO batches (id, product_id, batch_no, store, expiry, qty, pack_type, parent_batch_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`
    );
    const insertMove = db.prepare(
      `INSERT INTO stock_movements (id, batch_id, product_id, movement_type, qty_delta, store, voucher_no, remarks, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const seedBatches = [
      ['b1', 'p1', 'SD-2601', 'Shop', '2027-09-30', 45, 'Carton'],
      ['b2', 'p1', 'SD-2602', 'Shop', '2027-11-30', 120, 'Carton'],
      ['b3', 'p2', 'FZ-2601', 'Shop', '2028-05-01', 30, 'Carton'],
      ['b4', 'p2', 'FZ-2602', 'Shop', '2028-07-01', 95, 'Carton'],
      ['b5', 'p3', 'GL-2508A', 'Shop', '2027-02-01', 48, 'Carton'],
      ['b6', 'p3', 'GL-2603B', 'Shop', '2027-10-15', 120, 'Carton'],
      ['b7', 'p4', 'CA-2409X', 'Shop', '2026-11-10', 12, 'Loose'], // Expired + supplierReturnEnabled=1
      ['b8', 'p4', 'CA-2604C', 'Shop', '2027-06-20', 85, 'Carton'],
      ['b9', 'p5', 'GL-2601E', 'Shop', '2027-01-18', 36, 'Carton'], // Expiring soon + supplierReturnEnabled=0 + Low stock (36 <= 40)
      ['b10', 'p6', 'CA-2605K', 'Shop', '2027-08-01', 24, 'Carton'], // Low stock (24 <= 30)
      ['b11', 'p7', 'GL-2602D', 'Shop', '2027-04-12', 22, 'Carton'], // Low stock (22 <= 25)
      ['b12', 'p8', 'GL-2606F', 'Shop', '2028-02-01', 110, 'Carton'],
      ['b13', 'p9', 'SD-2609', 'Shop', '2027-05-01', 60, 'Carton'],
      ['b14', 'p10', 'GL-2605H', 'Shop', '2027-09-10', 40, 'Carton'], // Low stock (40 <= 45)
    ] as const;
    for (const b of seedBatches) {
      insertBatch.run(...b);
      insertMove.run(
        `mv_open_${b[0]}`,
        b[0],
        b[1],
        'OPENING',
        b[5],
        b[3],
        'OPENING-2026',
        `Opening stock batch ${b[2]}`,
        'OWNER',
        '2026-12-29 08:55'
      );
    }

    const insertTx = db.prepare(
      `INSERT INTO transactions (id, voucher_no, type, date, account_id, counter_id, policy, ref_policy, ref_voucher_no, pr_no, remarks, cash_received, debit, credit, promise_date, is_locked, locked_at, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const insertTxItem = db.prepare(
      `INSERT INTO transaction_items (id, transaction_id, product_id, batch_id, name, batch_no, expiry, qty, rate, disc_pct, amount, unit_mode, pack_qty, units_per_carton)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );

    insertTx.run('tx1', 'SICRD/2026/002325', 'Sales', '2026-12-29', 'acc_aamir', 'acc_cash', 'NFU01G-26', '', '', '', 'Wheat spray credit', 5000, 0, 0, '2027-01-05', 1, '2026-12-29 09:30', 'CASHIER');
    insertTxItem.run('txi1', 'tx1', 'p4', 'b8', 'Acetamaprid 20% SP', 'CA-2604C', '2027-06-20', 10, 1250, 0, 12500, 'unit', 10, 20);

    insertTx.run('tx2', 'SICSH/2026/034101', 'Sales', '2026-12-29', 'acc_walkin', 'acc_cash', 'NGS+NRSG-26', '', '', '', 'Walk-in cash', 14350, 0, 0, '', 1, '2026-12-29 10:15', 'CASHIER');
    insertTxItem.run('txi2', 'tx2', 'p7', 'b11', 'BLAN 20% EC', 'GL-2602D', '2027-04-12', 5, 2870, 0, 14350, 'unit', 5, 12);

    insertTx.run('tx3', 'CR/2026/00041', 'Cash Receipt', '2026-12-29', 'acc_basharat', 'acc_cash', 'NGS+NRSG-26', '', '', 'GLPR/26/12/55012', 'Cash recovery', 0, 0, 35000, '', 1, '2026-12-29 11:05', 'CASHIER');
    insertTx.run('tx4', 'CP/2026/00019', 'Cash Payment', '2026-12-29', 'acc_greenlet', 'acc_cash', 'NGS+NRSG-26', '', '', '', 'Supplier cash', 0, 45000, 0, '', 1, '2026-12-29 11:40', 'OWNER');

    // Overdue promise date bill on Basharat Spray Center
    insertTx.run('tx5', 'SICRD/2026/002290', 'Sales', '2026-11-20', 'acc_basharat', 'acc_cash', 'NFU01G-26', '', '', '', 'Overdue winter spray bill', 0, 0, 0, '2026-12-10', 1, '2026-11-20 14:20', 'CASHIER');
    insertTxItem.run('txi5', 'tx5', 'p3', 'b5', 'AEGIS ESR 800 ML', 'GL-2508A', '2027-02-01', 10, 1650, 0, 16500, 'unit', 10, 12);

    db.prepare(
      'INSERT INTO audit_logs (ts, user_name, module, voucher, action, details) VALUES (?, ?, ?, ?, ?, ?)'
    ).run('2026-12-29 09:00', 'Arif Mahmood', 'System', '-', 'Init', 'AgriLedger Pro SQLite database initialized with Pakistani agro seed data');
}
