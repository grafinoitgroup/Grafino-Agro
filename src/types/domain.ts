export type UserRole = 'Owner' | 'Manager' | 'Cashier' | 'Storekeeper';

export interface UserPermissions {
  pos: boolean;
  dashboard: boolean;
  inventory: boolean;
  repack?: boolean;
  expiry_return?: boolean;
  customer_khata?: boolean;
  supplier_khata?: boolean;
  ledger: boolean;
  payments: boolean;
  expenses?: boolean;
  grafino_ai?: boolean;
  trial: boolean;
  accounts: boolean;
  users_admin?: boolean;
  audit: boolean;
  audit_log?: boolean;
  purchaseRate: boolean;
  view_purchase_rates?: boolean;
  approve_credit_override?: boolean;
  unlock: boolean;
  unlock_vouchers?: boolean;
}

export interface SafeUser {
  id: string;
  name: string;
  username: string;
  role: UserRole;
  isActive?: boolean;
  perms: UserPermissions;
}

export interface ManagedUser extends SafeUser {
  isActive: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export type AppStatus = 'Active' | 'Read-Only' | 'Maintenance';

export type LicenseMode = 'trial_7d' | 'licensed' | 'expired';

export type LicenseStatus = 'active' | 'suspended' | 'expired';

export type LicenseBlockReason =
  | 'none'
  | 'trial_expired'
  | 'expired'
  | 'suspended'
  | 'kicked'
  | 'seat_limit'
  | 'maintenance'
  | 'clock_tamper';

export interface ClientFirebaseConfig {
  apiKey: string;
  authDomain: string;
  projectId: string;
  storageBucket: string;
  messagingSenderId: string;
  appId: string;
}

export interface LicenseQuotas {
  storageMb: number;
  monthlyAiCredits: number;
  maxUsers?: number;
}

export interface InitialOwnerConfig {
  name: string;
  username: string;
  pinHash: string;
  updatedAt: string;
  resetAt?: string;
}

export interface LicenseSession {
  mode: 'local_only' | 'licensed';
  deviceId: string;
  deviceLabel?: string;
  licenseKey?: string;
  tenantId?: string;
  shopId?: string;
  shopName?: string;
  status: LicenseStatus;
  expiresAt: string;
  maxDevices: number;
  maxUsers?: number;
  quotas?: LicenseQuotas;
  clientConfig?: ClientFirebaseConfig | null;
  cloudSyncEnabled?: boolean;
  initialOwner?: InitialOwnerConfig | null;
  kicked?: boolean;
  seatLimitExceeded?: boolean;
  lastVerifiedAt?: string;
  lastHeartbeatAt?: string;
  offlineGraceActive?: boolean;
}

export interface TenantLicenseRecord {
  id: string;
  licenseKey: string;
  shopId: string;
  shopName: string;
  ownerPhone?: string;
  status: LicenseStatus;
  expiresAt: string;
  maxDevices: number;
  maxUsers?: number;
  quotas: LicenseQuotas;
  clientConfig?: ClientFirebaseConfig | null;
  cloudSyncEnabled: boolean;
  initialOwner?: InitialOwnerConfig | null;
  notes?: string;
  createdAt: string;
  updatedAt: string;
}

export interface TenantDeviceRecord {
  id: string;
  tenantId: string;
  licenseKey: string;
  deviceId: string;
  deviceLabel: string;
  appVersion?: string;
  kicked: boolean;
  kickedReason?: string;
  firstSeenAt: string;
  lastSeenAt: string;
  lastHeartbeatAt?: string;
}

export interface LicenseAuditRecord {
  id: string;
  tenantId?: string;
  licenseKey?: string;
  deviceId?: string;
  actorUid?: string;
  action: string;
  details: string;
  ts: string;
}

export interface LicenseState {
  mode: LicenseMode;
  trialStartedAt: string;
  expiresAt: string;
  lastSeenAt: string;
  clockTampered: boolean;
  maintenanceLocked: boolean;
  blocked: boolean;
  blockReason: LicenseBlockReason;
  daysRemaining: number;
  licenseKey?: string;
  shopName?: string;
  remoteStatus?: LicenseStatus;
}

export type PaperSizeOption = '80mm' | '58mm' | 'A5' | 'A4';

export interface ReceiptPartnerLogo {
  name: string;
  dataUrl?: string;
}

export interface ReceiptSettings {
  shopBoxTitle: string;
  urduTitle: string;
  urduAddress: string;
  phonePrimary: string;
  phoneSecondary: string;
  showUrduLabels: boolean;
  printerName: string;
  paperSize: PaperSizeOption;
  autoPrint: boolean;
  partnerLogos: ReceiptPartnerLogo[];
}

export interface ReceiptLineItem {
  name: string;
  qty: number;
  unitLabel?: string;
  rate: number;
  discPct?: number;
  amount: number;
  batchNo?: string;
  expiry?: string;
}

export interface ReceiptData {
  voucherNo: string;
  date: string;
  type: string;
  customerName: string;
  customerPhone?: string;
  items: ReceiptLineItem[];
  subtotal: number;
  discountTotal: number;
  grandTotal: number;
  cashReceived: number;
  previousBalance?: number;
  updatedBalance?: number;
  remarks?: string;
}

export interface ProductDeleteInfo {
  id: string;
  name: string;
  voucherLineCount: number;
  batchCount: number;
  stockQty: number;
}

export interface SalesHistoryRow {
  id: string;
  voucherNo: string;
  date: string;
  type: string;
  accountId: string;
  customerName: string;
  customerPhone: string;
  customerArea: string;
  policy: string;
  paymentMode: 'Cash' | 'Credit' | 'Partial';
  itemCount: number;
  itemsSummary: string;
  items: ReceiptLineItem[];
  subtotal: number;
  discountTotal: number;
  grandTotal: number;
  cashReceived: number;
  creditAmount: number;
  remarks: string;
  createdBy: string;
}

export interface DesktopPrinter {
  name: string;
  displayName: string;
  isDefault: boolean;
  status: number;
}

export interface ShopSettings {
  name: string;
  company: string;
  tagline?: string;
  address?: string;
  city: string;
  phone?: string;
  ntn?: string;
  receiptFooter?: string;
  logoDataUrl?: string;
  receipt?: ReceiptSettings;
  appStatus?: AppStatus;
  workingDate: string;
  seq: number;
}

export interface StorageSummary {
  dbBytes: number;
  walBytes: number;
  logoBytes: number;
  auditBytes: number;
  txBytes: number;
  totalUsedBytes: number;
  totalUsedMb: number;
  quotaMb: number;
  percentUsed: number;
  enforceHardLimit: boolean;
  isExceeded: boolean;
  appStatus: AppStatus;
}

export interface StorageHistoryRow {
  id: number;
  ts: string;
  usedMb: number;
  quotaMb: number;
  enforceHardLimit: boolean;
  appStatus: AppStatus;
  note: string;
}

export interface DevStorageReport extends StorageSummary {
  usageHistory: StorageHistoryRow[];
}

export interface DevSystemInfo {
  appVersion: string;
  dataDir: string;
  dbPath: string;
  dbExists: boolean;
  workingDate: string;
  nodeVersion: string;
  auditLogCount: number;
  errorLogCount: number;
  serverPendingSyncCount: number;
  oneDriveConfiguredDir: string;
}

export interface Store {
  id: string;
  name: string;
  code: string;
  isActive: boolean;
  createdAt?: string;
}

export interface Policy {
  code: string;
  name: string;
  type: 'Cash' | 'Credit' | 'Secure Reserve' | string;
  ref: string;
  disc: number;
}

export type AccountCategory = 'Customer' | 'Supplier' | 'Bank' | 'Cash' | 'Other';
export type AccountRole = 'Customer' | 'Supplier' | 'Banking' | 'Cash' | 'Other';

export interface Account {
  id: string;
  code: string;
  name: string;
  category: AccountCategory;
  roles?: AccountRole[];
  area: string;
  phone: string;
  guarantor: string;
  limitAmount: number;
  openDr: number;
  openCr: number;
  lastTally: string;
  isSystem: boolean;
  balance?: number;
}

export interface Product {
  id: string;
  name: string;
  groupName: string;
  category: string;
  company: string;
  pack: string;
  unitsPerCarton: number;
  salePrice: number;
  /** Strictly omitted by server for non-Owner / non-purchaseRate roles */
  purchasePrice?: number;
  minStock: number;
  supplierReturnEnabled?: boolean;
  storeQtys?: Record<string, number>;
  shopQty?: number;
  godownQty?: number;
  totalQty?: number;
}

export type StoreLocation = string;
export type PackType = 'Carton' | 'Loose';

export interface Batch {
  id: string;
  productId: string;
  batchNo: string;
  store: StoreLocation;
  expiry: string;
  qty: number;
  packType: PackType;
  parentBatchId?: string | null;
}

export interface StockMovement {
  id: string;
  batchId: string;
  productId: string;
  movementType: 'SALE' | 'SALE_RETURN' | 'PURCHASE' | 'PURCHASE_RETURN' | 'REPACK_OUT' | 'REPACK_IN' | 'EXPIRY_RETURN' | 'OPENING';
  qtyDelta: number;
  store: StoreLocation;
  voucherNo: string;
  remarks: string;
  createdBy: string;
  createdAt: string;
}

export type TransactionType =
  | 'Sales'
  | 'Sales Return'
  | 'Purchase'
  | 'Purchase Return'
  | 'Cash Receipt'
  | 'Cash Payment'
  | 'Online Banking'
  | 'Bank Receipt'
  | 'Bank Payment'
  | 'Policy Adjustment'
  | 'Manual Entry';

export interface TransactionItem {
  id?: string;
  transactionId?: string;
  productId: string;
  batchId?: string | null;
  name: string;
  batchNo: string;
  expiry?: string;
  qty: number;
  rate: number;
  discPct: number;
  amount: number;
  unitMode?: 'unit' | 'carton';
  packQty?: number;
  unitsPerCarton?: number;
}

export interface Transaction {
  id: string;
  voucherNo: string;
  type: TransactionType;
  date: string;
  accountId: string;
  counterId?: string | null;
  policy: string;
  refPolicy: string;
  prNo: string;
  remarks: string;
  cashReceived: number;
  debit: number;
  credit: number;
  laborCost?: number;
  freightCost?: number;
  driverRef?: string;
  promiseDate: string;
  isLocked: boolean;
  lockedAt?: string | null;
  refVoucherNo?: string;
  createdBy: string;
  items?: TransactionItem[];
  createdAt?: string;
}

export interface CartItem {
  productId: string;
  name: string;
  pack: string;
  unitsPerCarton: number;
  unitMode: 'unit' | 'carton';
  packQty: number;
  qty: number;
  batchId: string | null;
  batchNo: string;
  expiry: string;
  rate: number;
  discPct: number;
  discMode?: 'fixed' | 'percent';
  discAmount?: number;
  amount: number;
}

export interface HeldOrder {
  id: string;
  accountId: string;
  policy: string;
  billMode: 'Sales' | 'Sales Return' | 'Purchase Return';
  items: CartItem[];
  note: string;
  createdBy: string;
  createdAt: string;
}

export interface AuditLog {
  id: number;
  ts: string;
  userName: string;
  module: string;
  voucher: string;
  action: string;
  details: string;
}

export interface CreditOverrideLog {
  id: string;
  voucherNo: string;
  accountId: string;
  accountName: string;
  requestedBy: string;
  approvedBy: string;
  approvedRole: string;
  overrideType: 'LIMIT_EXCEEDED' | 'OVERDUE_BLOCK' | 'BOTH';
  previousBalance: number;
  newCredit: number;
  projectedBalance: number;
  creditLimit: number;
  reason: string;
  createdAt: string;
}

export interface KhataSettings {
  hardBlockOverdue: boolean;
  overdueGraceDays: number;
}

export interface CreditCheckRequest {
  accountId: string;
  newCredit: number;
  type?: 'Sales' | 'Sales Return' | 'Purchase' | 'Purchase Return';
}

export interface CreditCheckResponse {
  allowed: boolean;
  requiresOverride: boolean;
  overrideType: 'LIMIT_EXCEEDED' | 'OVERDUE_BLOCK' | 'BOTH' | null;
  blockedAnonymous: boolean;
  reasons: string[];
  warnings: string[];
  currentBalance: number;
  newCredit: number;
  projectedBalance: number;
  creditLimit: number;
  isOverdue: boolean;
  overdueDays: number;
  earliestOverduePromise: string | null;
  hardBlockOverdue: boolean;
}

export interface KhataSummaryRow extends Account {
  openingBalance: number;
  periodDebit: number;
  periodCredit: number;
  closingBalance: number;
  canonicalBalance: number;
  consistent: boolean;
  isOverdue: boolean;
  overdueDays: number;
  earliestOverduePromise: string | null;
  creditUsedPct: number;
  txCount: number;
}

export interface KhataSummaryResponse {
  workingDate: string;
  from: string;
  to: string;
  partyType: 'Customer' | 'Supplier' | 'Both';
  settings: KhataSettings;
  rows: KhataSummaryRow[];
  totals: {
    totalReceivable: number;
    totalPayable: number;
    netKhata: number;
    overdueCount: number;
    overdueAmount: number;
    periodDebit: number;
    periodCredit: number;
  };
}

export interface LedgerRow {
  txId?: string;
  txItemId?: string | null;
  entryKind?: 'tx' | 'item' | 'counter';
  voucherNo: string;
  date: string;
  type: string;
  policy: string;
  refPolicy: string;
  refVoucherNo?: string;
  prNo: string;
  remarks: string;
  product: string;
  qty: number;
  rate: number;
  discPct: number;
  discAmount: number;
  tax: number;
  debit: number;
  credit: number;
  balance: number;
  isLocked?: boolean;
  lockedAt?: string | null;
  createdBy?: string;
}

export interface LedgerCellEditPayload {
  accountId: string;
  voucherNo: string;
  txId?: string;
  txItemId?: string | null;
  entryKind?: 'tx' | 'item' | 'counter';
  date?: string;
  policy?: string;
  prNo?: string;
  remarks?: string;
  debit?: number;
  credit?: number;
  reason?: string;
  auditAction?: 'LedgerCellEdit' | 'LedgerCellEditUndo' | 'LedgerCellEditRedo';
}

export interface LedgerCellEditResponse {
  ok: boolean;
  voucherNo: string;
  txId: string;
  txItemId: string | null;
  entryKind: 'tx' | 'item' | 'counter';
  before: {
    date: string;
    policy: string;
    prNo: string;
    remarks: string;
    debit: number;
    credit: number;
  };
  after: {
    date: string;
    policy: string;
    prNo: string;
    remarks: string;
    debit: number;
    credit: number;
  };
  updatedBalance: number;
  auditDetails: string;
}

export interface ManualLedgerRowPayload {
  accountId: string;
  date: string;
  voucherNo?: string;
  refVoucherNo?: string;
  policy?: string;
  prNo?: string;
  remarks?: string;
  product?: string;
  qty?: number;
  rate?: number;
  debit: number;
  credit: number;
  reason?: string;
}

export interface ManualLedgerRowResponse {
  ok: boolean;
  txId: string;
  txItemId: string | null;
  entryKind: 'tx' | 'item';
  voucherNo: string;
  date: string;
  policy: string;
  refVoucherNo: string;
  prNo: string;
  remarks: string;
  product: string;
  qty: number;
  rate: number;
  debit: number;
  credit: number;
  updatedBalance: number;
  auditDetails: string;
}

export interface KhataBillRow {
  voucherNo: string;
  type: string;
  date: string;
  promiseDate: string;
  total: number;
  cashReceived: number;
  creditAmount: number;
  remarks: string;
  isOverdue: boolean;
  overdueDays: number;
}

export interface KhataSummaryStats {
  totalSales: number;
  totalCollected: number;
  totalPurchases: number;
  totalPaid: number;
  totalReturns: number;
  creditUsedPct: number;
}

export type BalanceSide = 'Dr' | 'Cr' | 'Settled';

export interface PartnerLedgerResponse {
  account: Account;
  from: string;
  to: string;
  normalSide?: 'Dr' | 'Cr';
  openingBalance: number;
  openingSide?: BalanceSide;
  periodDebit: number;
  periodCredit: number;
  closingBalance: number;
  closingSide?: BalanceSide;
  canonicalBalance: number;
  consistent: boolean;
  isOverdue: boolean;
  overdueDays: number;
  earliestOverduePromise: string | null;
  bills?: KhataBillRow[];
  summaryStats?: KhataSummaryStats;
  rows: LedgerRow[];
}

export interface TrialAccountRow extends Account {
  balance: number;
  balanceSide?: BalanceSide;
  closingDr: number;
  closingCr: number;
  ledgerMatches: boolean;
}

export interface TrialResponse {
  accounts: TrialAccountRow[];
  cashAndBanks: TrialAccountRow[];
  totals: {
    totalReceivable: number;
    totalPayable: number;
    totalCashInHand: number;
    totalBankBalance: number;
    totalExpenses?: number;
    totalDebitSide: number;
    totalCreditSide: number;
  };
}

export interface ReconciliationAccountCheck {
  id: string;
  code: string;
  name: string;
  nature: 'Cash' | 'Bank' | 'Expense' | 'Party';
  roles: AccountRole[];
  openingNet: number;
  periodDelta: number;
  ledgerClosing: number;
  canonicalBalance: number;
  balanceSide: BalanceSide;
  matches: boolean;
}

export interface ReconciliationReport {
  checkedAt: string;
  ok: boolean;
  accountCount: number;
  driftCount: number;
  sumReceivables: number;
  dashboardTotalUdhar: number;
  receivablesMatchDashboard: boolean;
  sumPayables: number;
  dashboardTotalPayable: number;
  payablesMatchDashboard: boolean;
  cashAndBankMatchesFlows: boolean;
  totalCashInHand: number;
  totalBankBalance: number;
  totalExpenses: number;
  accounts: ReconciliationAccountCheck[];
}

export interface ExpiryAlertRow {
  batchId: string;
  productId: string;
  productName: string;
  category: string;
  company: string;
  batchNo: string;
  store: string;
  expiry: string;
  qty: number;
  daysLeft: number;
  supplierReturnEnabled: boolean;
}

export interface LowStockAlertRow {
  productId: string;
  productName: string;
  category: string;
  pack: string;
  totalQty: number;
  minStock: number;
  storeQtys: Record<string, number>;
}

export interface OwnerDashboardResponse {
  workingDate: string;
  totalSales: number;
  totalSalesReturns: number;
  netSales: number;
  todaySales: number;
  cashInHand: number;
  bankBalance: number;
  totalUdhar: number;
  totalPayable: number;
  estimatedGrossProfit: number;
  stockUnitsValid: number;
  stockCostValue: number;
  stockSaleValue: number;
  expiredBatchCount: number;
  expiringSoonBatchCount: number;
  lowStockCount: number;
  expiryAlerts: ExpiryAlertRow[];
  lowStockAlerts: LowStockAlertRow[];
  stockSummary: Array<{
    id: string;
    name: string;
    category: string;
    shopQty: number;
    godownQty: number;
    totalQty: number;
    purchasePrice: number;
    salePrice: number;
    costValue: number;
    saleValue: number;
  }>;
  recentAudit: AuditLog[];
}

export interface CustomerLastPricesMap {
  [productId: string]: {
    rate: number;
    date: string;
    voucherNo: string;
    qty: number;
  };
}

export interface SyncQueueItem {
  idempotencyKey: string;
  action: 'INVOICE' | 'PURCHASE' | 'VOUCHER' | 'REPACK' | 'RETURN_SUPPLIER' | 'CREATE_ACCOUNT' | 'CREATE_PRODUCT' | 'REVERSE_VOUCHER';
  payload: Record<string, unknown>;
  label: string;
  createdAt: string;
  status: 'pending' | 'failed';
  lastError?: string;
}

export interface PublicCatalogResponse {
  shop: Omit<ShopSettings, 'seq'>;
  stores: Store[];
  categories: string[];
  areas: string[];
  policies: Policy[];
  products: Product[];
  batches: Batch[];
  roleCards: Array<{ id: string; username: string; name: string; role: UserRole }>;
  license?: LicenseState;
}

export interface BootstrapResponse extends PublicCatalogResponse {
  user: SafeUser;
  accounts: Account[];
  heldOrders: HeldOrder[];
  transactions: Transaction[];
  auditLogs: AuditLog[];
  stockMovements: StockMovement[];
  creditOverrides: CreditOverrideLog[];
  khataSettings: KhataSettings;
  canSeeOwnerDashboard: boolean;
  canSeePurchaseRates: boolean;
}

export interface ExpenseRecord {
  id: string;
  voucherNo: string;
  date: string;
  category: string;
  amount: number;
  paymentMode: 'Cash' | 'Bank';
  counterId: string;
  counterName: string;
  reference: string;
  notes: string;
  createdBy: string;
  createdAt: string;
}

export interface AiQuotaConfig {
  creditsRemaining: number;
  monthlyAllowance: number;
  costChat: number;
  costImport: number;
  resetDate: string;
  autoReset: boolean;
}

export interface AiUsageLogRow {
  id: string;
  idempotencyKey: string;
  actionType: 'chat' | 'import_products' | 'apply_action' | 'confirm_import';
  creditsCharged: number;
  model: string;
  summary: string;
  createdBy: string;
  createdAt: string;
}

export interface AiDevReport extends AiQuotaConfig {
  recentUsage: AiUsageLogRow[];
}

export interface AiProposedAction {
  kind: 'CREATE_EXPENSE' | 'NAVIGATE_HINT' | 'NONE';
  title: string;
  summary: string;
  expense?: {
    category: string;
    amount: number;
    paymentMode: 'Cash' | 'Bank';
    date?: string;
    reference?: string;
    notes?: string;
  };
  targetView?: string;
}

export interface AiChatResponse {
  reply: string;
  proposedAction: AiProposedAction | null;
  creditsCharged: number;
  creditsRemaining: number;
  idempotencyKey: string;
}

export interface AiImportItem {
  name: string;
  category: string;
  company: string;
  pack: string;
  unitsPerCarton: number;
  batchNo: string;
  expiry: string;
  purchasePrice: number;
  salePrice: number;
  shopQty: number;
  godownQty: number;
  storeSplits?: Array<{ store: string; qty: number }>;
  notes?: string;
}

export interface AiImportResponse {
  summary: string;
  items: AiImportItem[];
  creditsCharged: number;
  creditsRemaining: number;
  idempotencyKey: string;
}

export interface BackupValidationPreview {
  valid: boolean;
  schemaVersion: number;
  versionLabel: string;
  exportedAt: string;
  checksumValid: boolean | null;
  counts: {
    stores: number;
    policies: number;
    accounts: number;
    products: number;
    batches: number;
    transactions: number;
    expenses: number;
    users: number;
    auditLogs: number;
  };
  warnings: string[];
}
