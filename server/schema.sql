-- AgriLedger Pro — Unified Credit-Safe Khata & Ledger Schema (SQLite 3 / Node node:sqlite)
-- Portable with PostgreSQL (swap INTEGER PRIMARY KEY AUTOINCREMENT -> BIGSERIAL, REAL -> NUMERIC(14,2))

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS stores (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  code TEXT NOT NULL UNIQUE,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  username TEXT NOT NULL UNIQUE,
  pin_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('Owner', 'Manager', 'Cashier', 'Storekeeper')),
  perms_json TEXT NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS dev_sessions (
  token_hash TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS storage_usage_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  used_mb REAL NOT NULL,
  quota_mb REAL NOT NULL,
  enforce_hard_limit INTEGER NOT NULL DEFAULT 1,
  app_status TEXT NOT NULL DEFAULT 'Active',
  note TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS policies (
  code TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  ref_code TEXT NOT NULL DEFAULT '',
  disc REAL NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('Customer', 'Supplier', 'Bank', 'Cash', 'Other')),
  roles_json TEXT NOT NULL DEFAULT '[]',
  area TEXT NOT NULL DEFAULT 'Haroonabad',
  phone TEXT NOT NULL DEFAULT '',
  guarantor TEXT NOT NULL DEFAULT '',
  limit_amount REAL NOT NULL DEFAULT 0,
  open_dr REAL NOT NULL DEFAULT 0,
  open_cr REAL NOT NULL DEFAULT 0,
  last_tally TEXT NOT NULL,
  is_system INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS products (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  group_name TEXT NOT NULL DEFAULT 'General',
  category TEXT NOT NULL,
  company TEXT NOT NULL DEFAULT 'Greenlet International',
  pack TEXT NOT NULL DEFAULT 'Unit',
  units_per_carton INTEGER NOT NULL DEFAULT 1,
  sale_price REAL NOT NULL DEFAULT 0,
  purchase_price REAL NOT NULL DEFAULT 0,
  min_stock INTEGER NOT NULL DEFAULT 10,
  supplier_return_enabled INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS batches (
  id TEXT PRIMARY KEY,
  product_id TEXT NOT NULL,
  batch_no TEXT NOT NULL,
  store TEXT NOT NULL,
  expiry TEXT NOT NULL,
  qty REAL NOT NULL DEFAULT 0 CHECK (qty >= 0),
  pack_type TEXT NOT NULL DEFAULT 'Carton' CHECK (pack_type IN ('Carton', 'Loose')),
  parent_batch_id TEXT,
  FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS stock_movements (
  id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  movement_type TEXT NOT NULL,
  qty_delta REAL NOT NULL,
  store TEXT NOT NULL,
  voucher_no TEXT NOT NULL,
  remarks TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS transactions (
  id TEXT PRIMARY KEY,
  voucher_no TEXT NOT NULL UNIQUE,
  type TEXT NOT NULL,
  date TEXT NOT NULL,
  account_id TEXT NOT NULL,
  counter_id TEXT,
  policy TEXT NOT NULL DEFAULT '',
  ref_policy TEXT NOT NULL DEFAULT '',
  ref_voucher_no TEXT NOT NULL DEFAULT '',
  pr_no TEXT NOT NULL DEFAULT '',
  remarks TEXT NOT NULL DEFAULT '',
  cash_received REAL NOT NULL DEFAULT 0,
  debit REAL NOT NULL DEFAULT 0,
  credit REAL NOT NULL DEFAULT 0,
  labor_cost REAL NOT NULL DEFAULT 0,
  freight_cost REAL NOT NULL DEFAULT 0,
  driver_ref TEXT NOT NULL DEFAULT '',
  promise_date TEXT NOT NULL DEFAULT '',
  is_locked INTEGER NOT NULL DEFAULT 1,
  locked_at TEXT,
  created_by TEXT NOT NULL,
  idempotency_key TEXT UNIQUE,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (account_id) REFERENCES accounts(id)
);

CREATE TABLE IF NOT EXISTS transaction_items (
  id TEXT PRIMARY KEY,
  transaction_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  batch_id TEXT,
  name TEXT NOT NULL,
  batch_no TEXT NOT NULL DEFAULT '',
  expiry TEXT NOT NULL DEFAULT '',
  qty REAL NOT NULL,
  rate REAL NOT NULL,
  disc_pct REAL NOT NULL DEFAULT 0,
  amount REAL NOT NULL,
  unit_mode TEXT NOT NULL DEFAULT 'unit',
  pack_qty REAL NOT NULL DEFAULT 0,
  units_per_carton INTEGER NOT NULL DEFAULT 1,
  FOREIGN KEY (transaction_id) REFERENCES transactions(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS credit_overrides (
  id TEXT PRIMARY KEY,
  voucher_no TEXT NOT NULL,
  account_id TEXT NOT NULL,
  requested_by TEXT NOT NULL,
  approved_by TEXT NOT NULL,
  approved_role TEXT NOT NULL,
  override_type TEXT NOT NULL CHECK (override_type IN ('LIMIT_EXCEEDED', 'OVERDUE_BLOCK', 'BOTH')),
  previous_balance REAL NOT NULL,
  new_credit REAL NOT NULL,
  projected_balance REAL NOT NULL,
  credit_limit REAL NOT NULL,
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (account_id) REFERENCES accounts(id)
);

CREATE TABLE IF NOT EXISTS held_orders (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  policy TEXT NOT NULL,
  bill_mode TEXT NOT NULL DEFAULT 'Sales',
  items_json TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  user_name TEXT NOT NULL,
  module TEXT NOT NULL,
  voucher TEXT NOT NULL,
  action TEXT NOT NULL,
  details TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sync_queue (
  idempotency_key TEXT PRIMARY KEY,
  action TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'processed',
  response_json TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Canonical compatibility views mapping unified khata terminology
CREATE VIEW IF NOT EXISTS khata_policies AS
  SELECT code, name, type, ref_code, disc FROM policies;

CREATE VIEW IF NOT EXISTS vouchers AS
  SELECT
    id,
    voucher_no,
    type,
    date,
    account_id,
    counter_id,
    policy,
    ref_policy,
    ref_voucher_no,
    pr_no,
    remarks,
    cash_received,
    debit,
    credit,
    labor_cost,
    freight_cost,
    driver_ref,
    promise_date,
    is_locked,
    locked_at,
    created_by,
    idempotency_key,
    created_at
  FROM transactions;

CREATE VIEW IF NOT EXISTS voucher_lines AS
  SELECT
    id,
    transaction_id AS voucher_id,
    product_id,
    batch_id,
    name,
    batch_no,
    expiry,
    qty,
    rate,
    disc_pct,
    amount,
    unit_mode,
    pack_qty,
    units_per_carton
  FROM transaction_items;

-- Database-level immutability guards for posted vouchers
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

CREATE TABLE IF NOT EXISTS expenses (
  id TEXT PRIMARY KEY,
  voucher_no TEXT NOT NULL UNIQUE,
  date TEXT NOT NULL,
  category TEXT NOT NULL,
  amount REAL NOT NULL CHECK (amount > 0),
  payment_mode TEXT NOT NULL CHECK (payment_mode IN ('Cash', 'Bank')),
  counter_id TEXT NOT NULL,
  reference TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  idempotency_key TEXT UNIQUE,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (counter_id) REFERENCES accounts(id)
);

CREATE TABLE IF NOT EXISTS ai_credit_ledger (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  action_type TEXT NOT NULL,
  credits_charged INTEGER NOT NULL DEFAULT 0,
  model TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_batches_product_expiry ON batches(product_id, expiry);
CREATE INDEX IF NOT EXISTS idx_transactions_account_date ON transactions(account_id, date);
CREATE INDEX IF NOT EXISTS idx_transactions_counter_date ON transactions(counter_id, date);
CREATE INDEX IF NOT EXISTS idx_transactions_promise_date ON transactions(promise_date);
CREATE INDEX IF NOT EXISTS idx_tx_items_tx ON transaction_items(transaction_id);
CREATE INDEX IF NOT EXISTS idx_movements_product ON stock_movements(product_id, created_at);
CREATE INDEX IF NOT EXISTS idx_credit_overrides_acc ON credit_overrides(account_id, created_at);
CREATE INDEX IF NOT EXISTS idx_expenses_date ON expenses(date);
CREATE INDEX IF NOT EXISTS idx_ai_credit_ledger_created ON ai_credit_ledger(created_at);
