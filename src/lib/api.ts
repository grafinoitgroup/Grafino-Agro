import type {
  AuditLog,
  BootstrapResponse,
  CreditCheckRequest,
  CreditCheckResponse,
  CreditOverrideLog,
  CustomerLastPricesMap,
  KhataSettings,
  KhataSummaryResponse,
  LedgerCellEditPayload,
  LedgerCellEditResponse,
  LicenseMode,
  LicenseState,
  ManagedUser,
  ManualLedgerRowPayload,
  ManualLedgerRowResponse,
  OwnerDashboardResponse,
  PartnerLedgerResponse,
  Policy,
  PublicCatalogResponse,
  SafeUser,
  StockMovement,
  Store,
  TrialResponse,
  UserPermissions,
  UserRole,
} from '../types/domain.ts';
import { isNativePlatform } from './capacitor.ts';
import { LocalRouterError, routeLocalApiRequest } from './dataRouter.ts';
import { readCachedStaffCredentials, readOfflineAuthSession, verifyPinAgainstHash } from './offlineAuth.ts';
import {
  cachePublicCatalog,
  readCachedPublicCatalog,
} from './offlineDb.ts';
import { flushSyncOutbox } from './realtimeSync.ts';

// Session token lives strictly in JS memory (never persisted to localStorage / sessionStorage)
let authToken: string | null = null;
// Time-bounded cooldown after a non-Electron host returns 405/501/HTML on an /api/* probe
// so a single transient glitch, timeout, 404, or cold-start 502 never permanently kills live API calls.
const STATIC_HOST_COOLDOWN_MS = 15_000;
let staticHostNoApiUntil = 0;

function isElectronBackend(): boolean {
  return typeof window !== 'undefined' && Boolean(window.grafinoDesktop?.isDesktop);
}

export function isStaticNoApiHost(): boolean {
  return isNativePlatform() || (!isElectronBackend() && Date.now() < staticHostNoApiUntil);
}

/** True when operating in Option 2 Serverless Local+Cloud Mode (IndexedDB + Client Firebase). */
export function isServerlessLocalMode(): boolean {
  return isStaticNoApiHost();
}

function canUseLocalRouter(url: string): boolean {
  if (!url.startsWith('/api/')) return false;
  if (isElectronBackend()) return false;
  // Never emulate server-only AI or hidden support endpoints locally
  if (url.startsWith('/api/dev/') || url.startsWith('/api/ai/')) return false;
  return true;
}

async function runLocalRouter<T>(
  url: string,
  options: RequestInit = {},
  idempotencyKey?: string
): Promise<T> {
  const method = (options.method || 'GET').toUpperCase();
  try {
    return await routeLocalApiRequest<T>(url, options, idempotencyKey);
  } catch (err) {
    if (err instanceof LocalRouterError) {
      throw new ApiClientError(err.message, err.status, false, {
        endpoint: url,
        method,
        codeLabel: `LOCAL_${err.status}`,
      });
    }
    throw new ApiClientError(
      err instanceof Error ? err.message : 'Local database operation failed.',
      500,
      false,
      { endpoint: url, method, codeLabel: 'LOCAL_ERROR' }
    );
  }
}

export function markStaticNoApiHost(): void {
  if (!isElectronBackend()) {
    staticHostNoApiUntil = Date.now() + STATIC_HOST_COOLDOWN_MS;
  }
}

export function resetStaticNoApiHost(): void {
  if (!isNativePlatform()) {
    staticHostNoApiUntil = 0;
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('online', () => {
    resetStaticNoApiHost();
  });
}

export function setAuthToken(token: string | null): void {
  authToken = token;
}

export function getAuthToken(): string | null {
  return authToken;
}

export class ApiClientError extends Error {
  status: number;
  isOffline: boolean;
  endpoint?: string;
  method?: string;
  codeLabel?: string;
  constructor(
    message: string,
    status = 0,
    isOffline = false,
    meta?: { endpoint?: string; method?: string; codeLabel?: string }
  ) {
    super(message);
    this.status = status;
    this.isOffline = isOffline;
    this.endpoint = meta?.endpoint;
    this.method = meta?.method;
    this.codeLabel = meta?.codeLabel;
  }
}

export function isOfflineOrStaticHostError(err: unknown): boolean {
  if (!(err instanceof ApiClientError)) return false;
  return (
    err.isOffline ||
    err.status === 0 ||
    err.status === 404 ||
    err.status === 405 ||
    err.status === 501 ||
    err.status === 502 ||
    err.status === 503 ||
    err.status === 504
  );
}

export function formatApiDiagnostic(err: unknown, fallbackEndpoint = '/api/catalog/public'): string {
  if (err instanceof ApiClientError) {
    const method = err.method || 'GET';
    const endpoint = err.endpoint || fallbackEndpoint;
    const code = err.codeLabel || (err.status ? String(err.status) : err.isOffline ? 'OFFLINE' : 'ERROR');
    return `${method} ${endpoint} · ${code} — ${err.message}`;
  }
  if (err instanceof Error) {
    return `GET ${fallbackEndpoint} · ERROR — ${err.message}`;
  }
  return `GET ${fallbackEndpoint} · OFFLINE`;
}

export function resolveApiUrl(url: string): string {
  return url;
}

async function request<T>(
  url: string,
  options: RequestInit = {},
  idempotencyKey?: string,
  timeoutMs?: number
): Promise<T> {
  const method = (options.method || 'GET').toUpperCase();
  if (url.startsWith('/api/') && isStaticNoApiHost()) {
    if (canUseLocalRouter(url)) {
      return runLocalRouter<T>(url, options, idempotencyKey);
    }
    throw new ApiClientError('Endpoint requires a live server backend.', 0, true, {
      endpoint: url,
      method,
      codeLabel: 'STATIC_LOCAL',
    });
  }
  const headers = new Headers(options.headers || {});
  if (!headers.has('X-Requested-With')) {
    headers.set('X-Requested-With', 'AgriLedger');
  }
  if (options.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  if (authToken) {
    headers.set('Authorization', `Bearer ${authToken}`);
  }
  if (idempotencyKey) {
    headers.set('Idempotency-Key', idempotencyKey);
  }

  let controller: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (timeoutMs && timeoutMs > 0 && typeof AbortController !== 'undefined' && !options.signal) {
    controller = new AbortController();
    timer = setTimeout(() => controller?.abort(), timeoutMs);
  }

  let res: Response;
  try {
    res = await fetch(resolveApiUrl(url), {
      ...options,
      headers,
      credentials: 'include',
      ...(controller ? { signal: controller.signal } : {}),
    });
  } catch (err) {
    if (canUseLocalRouter(url)) {
      // Network unreachable on non-Electron host: switch cleanly to Serverless Local+Cloud Mode
      return runLocalRouter<T>(url, options, idempotencyKey);
    }
    const isAbort = err instanceof Error && err.name === 'AbortError';
    const isBrowserOffline = typeof navigator !== 'undefined' && !navigator.onLine;
    const codeLabel = isAbort ? 'TIMEOUT' : isBrowserOffline ? 'OFFLINE' : 'CORS/NETWORK';
    const msg = isAbort
      ? 'Connection timed out. Working in local browser storage.'
      : 'Network unavailable. Working in local browser storage.';
    throw new ApiClientError(msg, 0, true, { endpoint: url, method, codeLabel });
  } finally {
    if (timer) clearTimeout(timer);
  }

  const text = await res.text();
  const contentType = res.headers.get('content-type') || '';
  const trimmed = text.trim();
  const looksHtml =
    contentType.includes('text/html') ||
    /^<!doctype html/i.test(trimmed) ||
    /^<html/i.test(trimmed);

  let json: Record<string, unknown> = {};
  let parsedOk = false;
  if (trimmed && !looksHtml) {
    try {
      json = JSON.parse(trimmed);
      parsedOk = true;
    } catch {
      parsedOk = false;
    }
  }

  if (url.startsWith('/api/') && parsedOk && !looksHtml) {
    resetStaticNoApiHost();
  }

  if (!res.ok) {
    const isGatewayDown = res.status === 502 || res.status === 503 || res.status === 504;
    const isStaticHost =
      res.status === 405 ||
      res.status === 501 ||
      (res.status === 404 && (!parsedOk || looksHtml));
    // Only engage Serverless Local+Cloud Mode for genuine static-host responses
    // (405/501, HTML/non-JSON 404), never for live Node API JSON 404s or 401s.
    if (isStaticHost && canUseLocalRouter(url)) {
      markStaticNoApiHost();
      return runLocalRouter<T>(url, options, idempotencyKey);
    }
    if ((res.status === 405 || res.status === 501) && url.startsWith('/api/')) {
      markStaticNoApiHost();
    }
    const message =
      typeof json.error === 'string' && json.error.trim()
        ? json.error
        : isStaticHost
          ? 'Local browser storage active (static host).'
          : isGatewayDown
            ? 'Local database service is starting up. Please retry in a moment.'
            : `Request failed (${res.status})`;
    throw new ApiClientError(message, res.status, isGatewayDown || isStaticHost, {
      endpoint: url,
      method,
      codeLabel: looksHtml ? `${res.status}/HTML` : String(res.status),
    });
  }
  if (looksHtml || (trimmed && !parsedOk)) {
    if (url.startsWith('/api/')) {
      markStaticNoApiHost();
    }
    if (canUseLocalRouter(url)) {
      return runLocalRouter<T>(url, options, idempotencyKey);
    }
    throw new ApiClientError(
      'Local browser storage active (static host).',
      res.status,
      true,
      {
        endpoint: url,
        method,
        codeLabel: res.status ? `${res.status}/HTML` : 'HTML_RESPONSE',
      }
    );
  }
  return json as T;
}

export async function fetchPublicCatalog(): Promise<{ data: PublicCatalogResponse; fromCache: boolean }> {
  if (isStaticNoApiHost()) {
    try {
      const localData = await runLocalRouter<PublicCatalogResponse>('/api/catalog/public');
      if (localData && localData.shop && Array.isArray(localData.products)) {
        await cachePublicCatalog(localData);
        return { data: localData, fromCache: true };
      }
    } catch {
      // Fallback to legacy cached catalog below
    }
    const cached = await readCachedPublicCatalog();
    if (cached && cached.shop && Array.isArray(cached.products)) {
      return { data: cached, fromCache: true };
    }
    throw new ApiClientError('Local browser storage initialized.', 0, true, {
      endpoint: '/api/catalog/public',
      method: 'GET',
      codeLabel: 'STATIC_LOCAL',
    });
  }
  try {
    const data = await request<PublicCatalogResponse>('/api/catalog/public', {}, undefined, 15000);
    if (!data || !data.shop || !Array.isArray(data.products)) {
      throw new ApiClientError('Invalid catalog response from server.', 0, true, {
        endpoint: '/api/catalog/public',
        method: 'GET',
        codeLabel: 'INVALID_JSON',
      });
    }
    await cachePublicCatalog(data);
    return { data, fromCache: false };
  } catch (err) {
    const cached = await readCachedPublicCatalog();
    if (cached && cached.shop && Array.isArray(cached.products)) {
      return { data: cached, fromCache: true };
    }
    throw err instanceof ApiClientError
      ? err
      : new ApiClientError('Cannot reach server and no cached catalog found.', 0, true, {
          endpoint: '/api/catalog/public',
          method: 'GET',
          codeLabel: typeof navigator !== 'undefined' && !navigator.onLine ? 'OFFLINE' : 'CORS/NETWORK',
        });
  }
}

export async function loginWithPin(
  username: string,
  pin: string
): Promise<{ token: string; user: SafeUser; expiresAt: number }> {
  resetStaticNoApiHost();
  const data = await request<{ token: string; user: SafeUser; expiresAt: number }>('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ username, pin }),
  });
  setAuthToken(data.token);
  return data;
}

export async function logoutSession(): Promise<void> {
  if (isStaticNoApiHost()) {
    await runLocalRouter('/api/auth/logout', { method: 'POST' }).catch(() => {});
    setAuthToken(null);
    return;
  }
  try {
    await request('/api/auth/logout', { method: 'POST' });
  } catch {
    // Never block explicit logout on missing/unreachable backend
  } finally {
    setAuthToken(null);
  }
}

export async function fetchCurrentUser(): Promise<SafeUser | null> {
  if (isStaticNoApiHost()) {
    return readOfflineAuthSession();
  }
  try {
    const res = await request<{ user: SafeUser }>('/api/auth/me', {}, undefined, 6000);
    return res.user;
  } catch (err) {
    if (err instanceof ApiClientError && (err.status === 401 || err.status === 403)) {
      return null;
    }
    throw err;
  }
}

export async function fetchBootstrap(): Promise<BootstrapResponse> {
  return request<BootstrapResponse>('/api/bootstrap');
}

async function mutateWithOfflineQueue<T>(
  url: string,
  _action: string,
  _label: string,
  payload: Record<string, unknown>,
  idempotencyKey: string
): Promise<{ queued: boolean; data?: T }> {
  // 100% offline local-only mode: commit strictly to local SQLite immediately without queueing.
  const data = await request<T>(
    url,
    { method: 'POST', body: JSON.stringify({ ...payload, idempotencyKey }) },
    idempotencyKey
  );
  scheduleAutoOneDriveBackup('voucher');
  return { queued: false, data };
}

export function postInvoice(
  payload: Record<string, unknown>,
  idempotencyKey: string,
  label: string
) {
  return mutateWithOfflineQueue<{
    voucherNo: string;
    total: number;
    cashReceived: number;
    updatedBalance: number;
    accountName: string;
    accountPhone?: string;
    type: string;
  }>('/api/invoices', 'INVOICE', label, payload, idempotencyKey);
}

export function postVoucher(
  payload: Record<string, unknown>,
  idempotencyKey: string,
  label: string
) {
  return mutateWithOfflineQueue<{
    voucherNo: string;
    updatedBalance: number;
    accountName: string;
  }>('/api/vouchers', 'VOUCHER', label, payload, idempotencyKey);
}

export function postRepack(
  payload: Record<string, unknown>,
  idempotencyKey: string,
  label: string
) {
  return mutateWithOfflineQueue<{
    voucherNo: string;
    productName: string;
    cartonsConverted: number;
    unitsMoved: number;
    sourceBatch: { batchNo: string; remainingQty: number };
    looseBatch: { batchNo: string; qty: number };
  }>('/api/batches/repack', 'REPACK', label, payload, idempotencyKey);
}

export function postReturnSupplier(
  payload: Record<string, unknown>,
  idempotencyKey: string,
  label: string
) {
  return mutateWithOfflineQueue<{
    voucherNo: string;
    batchNo: string;
    productName: string;
    supplierName: string;
    returnedQty: number;
    returnValue?: number;
  }>('/api/batches/return-supplier', 'RETURN_SUPPLIER', label, payload, idempotencyKey);
}

export function postCreateProduct(
  payload: Record<string, unknown>,
  idempotencyKey: string,
  label: string
) {
  return mutateWithOfflineQueue<{ id: string; name: string }>(
    '/api/products',
    'CREATE_PRODUCT',
    label,
    payload,
    idempotencyKey
  );
}

export function postCreateAccount(
  payload: Record<string, unknown>,
  idempotencyKey: string,
  label: string
) {
  return mutateWithOfflineQueue<{ id: string; code: string; name: string }>(
    '/api/accounts',
    'CREATE_ACCOUNT',
    label,
    payload,
    idempotencyKey
  );
}

export async function postAddBatch(payload: {
  productId: string;
  batchNo: string;
  store: string;
  expiry: string;
  qty: number;
  packType?: 'Carton' | 'Loose';
}) {
  return request('/api/batches', { method: 'POST', body: JSON.stringify(payload) });
}

export async function postHoldOrder(payload: {
  accountId: string;
  policy: string;
  billMode: string;
  items: unknown[];
  note?: string;
}) {
  return request<{ id: string; createdAt: string }>('/api/held-orders', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function deleteHoldOrder(id: string) {
  return request(`/api/held-orders/${id}`, { method: 'DELETE' });
}

export async function fetchPartnerLedger(accountId: string, from: string, to: string): Promise<PartnerLedgerResponse> {
  const q = new URLSearchParams({ from, to });
  return request<PartnerLedgerResponse>(`/api/accounts/${encodeURIComponent(accountId)}/ledger?${q.toString()}`);
}

export async function fetchTrialBalance(): Promise<TrialResponse> {
  return request<TrialResponse>('/api/trial');
}

export async function fetchOwnerDashboard(): Promise<OwnerDashboardResponse> {
  return request<OwnerDashboardResponse>('/api/dashboard/owner');
}

export async function fetchOwnerSalesHistory(): Promise<{
  workingDate: string;
  sales: import('../types/domain.ts').SalesHistoryRow[];
}> {
  return request('/api/owner/sales-history');
}

export async function verifyOwnerPin(pin: string): Promise<{ ok: boolean; ownerName: string }> {
  return request('/api/auth/verify-owner-pin', {
    method: 'POST',
    body: JSON.stringify({ pin }),
  });
}

export async function fetchAuditLogs(): Promise<{ auditLogs: AuditLog[] }> {
  return request<{ auditLogs: AuditLog[] }>('/api/audit-logs');
}

export async function fetchStockMovements(): Promise<{ stockMovements: StockMovement[] }> {
  return request<{ stockMovements: StockMovement[] }>('/api/stock-movements');
}

export async function flushOfflineSyncQueue(): Promise<{ synced: number; failed: number; remaining: number }> {
  const res = await flushSyncOutbox();
  return { synced: res.pushed, failed: res.failed, remaining: res.remaining };
}

export async function exportBackupJson(): Promise<Blob> {
  if (isStaticNoApiHost()) {
    const snapshot = await runLocalRouter<Record<string, unknown>>('/api/backup/export', { method: 'GET' });
    return new Blob([JSON.stringify(snapshot, null, 2)], { type: 'application/json' });
  }
  const headers: Record<string, string> = { 'X-Requested-With': 'AgriLedger' };
  if (authToken) headers.Authorization = `Bearer ${authToken}`;
  const res = await fetch(resolveApiUrl('/api/backup/export'), {
    headers,
    credentials: 'include',
  });
  if (!res.ok) {
    if (res.status === 405 || res.status === 501 || res.status === 404) {
      const snapshot = await runLocalRouter<Record<string, unknown>>('/api/backup/export', { method: 'GET' });
      return new Blob([JSON.stringify(snapshot, null, 2)], { type: 'application/json' });
    }
    const text = await res.text();
    let msg = `Backup export failed (${res.status})`;
    try {
      const parsed = JSON.parse(text);
      if (parsed.error) msg = parsed.error;
    } catch {
      // ignore
    }
    throw new ApiClientError(msg, res.status);
  }
  const contentType = res.headers.get('content-type') || '';
  if (contentType.includes('text/html')) {
    const snapshot = await runLocalRouter<Record<string, unknown>>('/api/backup/export', { method: 'GET' });
    return new Blob([JSON.stringify(snapshot, null, 2)], { type: 'application/json' });
  }
  return res.blob();
}

export async function restoreBackupJson(data: unknown): Promise<{ ok: boolean }> {
  return request<{ ok: boolean }>('/api/backup/restore', {
    method: 'POST',
    body: JSON.stringify(data),
  });
}

export async function fetchKhataSummary(params: {
  partyType?: 'Customer' | 'Supplier' | 'Both';
  q?: string;
  area?: string;
  from?: string;
  to?: string;
  overdueOnly?: boolean;
}): Promise<KhataSummaryResponse> {
  const qs = new URLSearchParams();
  if (params.partyType) qs.set('partyType', params.partyType);
  if (params.q?.trim()) qs.set('q', params.q.trim());
  if (params.area && params.area !== 'ALL') qs.set('area', params.area);
  if (params.from) qs.set('from', params.from);
  if (params.to) qs.set('to', params.to);
  if (params.overdueOnly) qs.set('overdueOnly', 'true');
  return request<KhataSummaryResponse>(`/api/khata/summary?${qs.toString()}`);
}

export async function fetchKhataLedger(
  accountId: string,
  from: string,
  to: string
): Promise<PartnerLedgerResponse> {
  const qs = new URLSearchParams({ from, to });
  return request<PartnerLedgerResponse>(`/api/khata/${encodeURIComponent(accountId)}/ledger?${qs.toString()}`);
}

export async function runCreditCheck(payload: CreditCheckRequest): Promise<CreditCheckResponse> {
  return request<CreditCheckResponse>('/api/khata/credit-check', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function updateKhataSettings(payload: Partial<KhataSettings>): Promise<KhataSettings> {
  return request<KhataSettings>('/api/khata/settings', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function postVoucherPayment(
  payload: Record<string, unknown>,
  idempotencyKey: string,
  label: string
) {
  return mutateWithOfflineQueue<{
    voucherNo: string;
    updatedBalance: number;
    accountName: string;
  }>('/api/vouchers/payment', 'VOUCHER', label, payload, idempotencyKey);
}

export function postReverseVoucher(
  payload: {
    refVoucherNo: string;
    accountId: string;
    amount: number;
    direction: 'debit' | 'credit';
    reason: string;
    date?: string;
    policy?: string;
    adjustmentType?: 'standard' | 'discount';
    discountMode?: 'fixed' | 'percent';
    discountValue?: number;
    baseAmount?: number;
  },
  idempotencyKey: string,
  label: string
) {
  return mutateWithOfflineQueue<{
    id?: string;
    voucherNo: string;
    refVoucherNo: string;
    debit?: number;
    credit?: number;
    updatedBalance: number;
    accountName: string;
  }>('/api/vouchers/reverse', 'REVERSE_VOUCHER', label, payload, idempotencyKey);
}

export async function postLedgerCellEdit(
  payload: LedgerCellEditPayload
): Promise<LedgerCellEditResponse> {
  const res = await request<LedgerCellEditResponse>('/api/ledger/cell-edit', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  scheduleAutoOneDriveBackup('voucher');
  return res;
}

export async function postUndoAdjVoucher(payload: {
  voucherNo: string;
  accountId: string;
  action: 'undo' | 'redo';
  restoreData?: {
    refVoucherNo: string;
    amount: number;
    direction: 'debit' | 'credit';
    reason: string;
    policy?: string;
    adjustmentType?: 'standard' | 'discount';
    discountMode?: 'fixed' | 'percent';
    discountValue?: number;
    baseAmount?: number;
  };
}): Promise<{ ok: boolean; voucherNo: string; updatedBalance: number }> {
  const res = await request<{ ok: boolean; voucherNo: string; updatedBalance: number }>('/api/ledger/adj-undo-redo', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  scheduleAutoOneDriveBackup('voucher');
  return res;
}

export async function postAddManualLedgerRow(
  payload: ManualLedgerRowPayload
): Promise<ManualLedgerRowResponse> {
  const res = await request<ManualLedgerRowResponse>('/api/ledger/manual-row', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  scheduleAutoOneDriveBackup('voucher');
  return res;
}

export async function postUndoManualLedgerRow(payload: {
  voucherNo: string;
  accountId: string;
  action: 'undo' | 'redo';
  restoreData?: ManualLedgerRowPayload;
}): Promise<{ ok: boolean; voucherNo: string; updatedBalance: number }> {
  const res = await request<{ ok: boolean; voucherNo: string; updatedBalance: number }>(
    '/api/ledger/manual-row-undo-redo',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    }
  );
  scheduleAutoOneDriveBackup('voucher');
  return res;
}

export async function fetchLicenseState(): Promise<{ license: LicenseState }> {
  return request<{ license: LicenseState }>('/api/license');
}

export async function postUnlockLicense(payload: {
  pin: string;
  mode: LicenseMode;
  expiresAt?: string;
  clearMaintenance?: boolean;
}): Promise<{ ok: boolean; license: LicenseState }> {
  return request<{ ok: boolean; license: LicenseState }>('/api/license/unlock', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function fetchCreditOverrides(): Promise<{ creditOverrides: CreditOverrideLog[] }> {
  return request<{ creditOverrides: CreditOverrideLog[] }>('/api/credit-overrides');
}

export async function fetchUsers(): Promise<{ users: ManagedUser[] }> {
  return request<{ users: ManagedUser[] }>('/api/users');
}

export async function createUser(payload: {
  name: string;
  username: string;
  pin: string;
  role: UserRole;
  perms?: Partial<UserPermissions>;
}): Promise<{ user: ManagedUser }> {
  return request<{ user: ManagedUser }>('/api/users', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function updateUser(
  id: string,
  payload: {
    name?: string;
    role?: UserRole;
    isActive?: boolean;
    perms?: Partial<UserPermissions>;
  }
): Promise<{ user: ManagedUser }> {
  return request<{ user: ManagedUser }>(`/api/users/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
}

export async function resetUserPin(id: string, pin: string): Promise<{ ok: boolean }> {
  return request<{ ok: boolean }>(`/api/users/${encodeURIComponent(id)}/reset-pin`, {
    method: 'POST',
    body: JSON.stringify({ pin }),
  });
}

export async function toggleUserActive(id: string): Promise<{ ok: boolean; isActive: boolean }> {
  return request<{ ok: boolean; isActive: boolean }>(`/api/users/${encodeURIComponent(id)}/toggle-active`, {
    method: 'POST',
  });
}

export async function deleteUser(id: string): Promise<{ ok: boolean }> {
  return request<{ ok: boolean }>(`/api/users/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
}

// Dynamic Stores CRUD
export async function createStore(payload: { name: string; code?: string }): Promise<{ store: Store; stores: Store[] }> {
  return request<{ store: Store; stores: Store[] }>('/api/stores', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function updateStore(
  id: string,
  payload: { name: string; code?: string; isActive?: boolean }
): Promise<{ stores: Store[] }> {
  return request<{ stores: Store[] }>(`/api/stores/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
}

export async function toggleStoreActive(id: string): Promise<{ ok: boolean; isActive: boolean; stores: Store[] }> {
  return request<{ ok: boolean; isActive: boolean; stores: Store[] }>(
    `/api/stores/${encodeURIComponent(id)}/toggle-active`,
    { method: 'POST' }
  );
}

// Dynamic Categories CRUD
export async function createCategory(name: string): Promise<{ categories: string[] }> {
  return request<{ categories: string[] }>('/api/categories', {
    method: 'POST',
    body: JSON.stringify({ name }),
  });
}

export async function deleteCategory(name: string): Promise<{ categories: string[] }> {
  return request<{ categories: string[] }>(`/api/categories/${encodeURIComponent(name)}`, {
    method: 'DELETE',
  });
}

// Dynamic Cities / Areas CRUD
export async function createArea(name: string): Promise<{ areas: string[] }> {
  return request<{ areas: string[] }>('/api/areas', {
    method: 'POST',
    body: JSON.stringify({ name }),
  });
}

export async function deleteArea(name: string): Promise<{ areas: string[] }> {
  return request<{ areas: string[] }>(`/api/areas/${encodeURIComponent(name)}`, {
    method: 'DELETE',
  });
}

// Dynamic Policies CRUD
export async function createPolicy(payload: {
  code: string;
  name: string;
  type: string;
  ref?: string;
  disc?: number;
}): Promise<{ policies: Policy[] }> {
  return request<{ policies: Policy[] }>('/api/policies', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function updatePolicy(
  code: string,
  payload: { name?: string; type?: string; ref?: string; disc?: number }
): Promise<{ policies: Policy[] }> {
  return request<{ policies: Policy[] }>(`/api/policies/${encodeURIComponent(code)}`, {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
}

export async function deletePolicy(code: string): Promise<{ policies: Policy[] }> {
  return request<{ policies: Policy[] }>(`/api/policies/${encodeURIComponent(code)}`, {
    method: 'DELETE',
  });
}

// Product Edit / Delete
export async function updateProduct(
  id: string,
  payload: Record<string, unknown>
): Promise<{ ok: boolean }> {
  return request<{ ok: boolean }>(`/api/products/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  });
}

export async function fetchProductDeleteInfo(
  id: string
): Promise<import('../types/domain.ts').ProductDeleteInfo> {
  return request(`/api/products/${encodeURIComponent(id)}/delete-info`);
}

export async function deleteProduct(id: string, ownerPin?: string): Promise<{ ok: boolean }> {
  const headers: Record<string, string> = {};
  if (ownerPin) headers['X-Owner-Pin'] = ownerPin;
  return request<{ ok: boolean }>(`/api/products/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    headers,
    ...(ownerPin ? { body: JSON.stringify({ ownerPin }) } : {}),
  });
}

// Account / Bank Edit & Delete
export async function updateAccount(
  id: string,
  payload: Record<string, unknown>
): Promise<{ ok: boolean }> {
  return request<{ ok: boolean }>(`/api/accounts/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
}

export async function deleteAccount(
  id: string,
  ownerPin?: string,
  isKhata?: boolean
): Promise<{ ok: boolean }> {
  const headers: Record<string, string> = {};
  if (ownerPin) headers['X-Owner-Pin'] = ownerPin;
  const qs = isKhata ? '?khata=1' : '';
  return request<{ ok: boolean }>(`/api/accounts/${encodeURIComponent(id)}${qs}`, {
    method: 'DELETE',
    headers,
    ...(ownerPin ? { body: JSON.stringify({ ownerPin }) } : {}),
  });
}

// Atomic Purchase / Split Receiving with Landed Cost
export function postPurchaseSplit(
  payload: Record<string, unknown>,
  idempotencyKey: string,
  label: string
) {
  return mutateWithOfflineQueue<{
    voucherNo: string;
    supplierName: string;
    goodsSubtotal: number;
    laborCost: number;
    freightCost: number;
    grandTotal: number;
    paidAmount: number;
    updatedBalance: number;
  }>('/api/purchases', 'PURCHASE', label, payload, idempotencyKey);
}

// Read-only Last Sale Price Hint per Product for selected Customer
export async function fetchCustomerLastPrices(accountId: string): Promise<CustomerLastPricesMap> {
  const res = await request<{ prices: CustomerLastPricesMap }>(
    `/api/customers/${encodeURIComponent(accountId)}/last-prices`
  );
  return res.prices || {};
}

// Shop Settings & Storage Summary
export async function fetchShopSettings(): Promise<{
  shop: Omit<import('../types/domain.ts').ShopSettings, 'seq'>;
  storage: import('../types/domain.ts').StorageSummary;
}> {
  return request('/api/settings');
}

export async function updateShopSettings(payload: {
  name?: string;
  company?: string;
  tagline?: string;
  address?: string;
  city?: string;
  phone?: string;
  ntn?: string;
  receiptFooter?: string;
  logoDataUrl?: string;
  receipt?: Partial<import('../types/domain.ts').ReceiptSettings>;
}): Promise<{
  shop: Omit<import('../types/domain.ts').ShopSettings, 'seq'>;
  storage: import('../types/domain.ts').StorageSummary;
}> {
  return request('/api/settings', {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
}

export async function fetchStorageSummary(): Promise<import('../types/domain.ts').StorageSummary> {
  return request('/api/storage/summary');
}

// Isolated Support Session & Storage Quota Controls (never exposed in navigation)
export async function verifySupportAccess(email: string, password: string): Promise<{ ok: boolean }> {
  return request('/api/dev/auth/verify', {
    method: 'POST',
    body: JSON.stringify({ email, password }),
  });
}

export async function logoutSupportAccess(): Promise<{ ok: boolean }> {
  return request('/api/dev/auth/logout', { method: 'POST' });
}

export async function fetchSupportStorage(): Promise<import('../types/domain.ts').DevStorageReport> {
  return request('/api/dev/storage');
}

export async function updateSupportQuota(payload: {
  quotaMb: number;
  enforceHardLimit: boolean;
}): Promise<import('../types/domain.ts').DevStorageReport> {
  return request('/api/dev/quota', {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
}

export async function updateSupportAppStatus(
  appStatus: import('../types/domain.ts').AppStatus
): Promise<import('../types/domain.ts').DevStorageReport> {
  return request('/api/dev/status', {
    method: 'PUT',
    body: JSON.stringify({ appStatus }),
  });
}

export async function fetchSupportAuditLogs(): Promise<{ logs: import('../types/domain.ts').AuditLog[] }> {
  return request('/api/dev/audit');
}

export async function downloadSupportBackup(): Promise<Blob> {
  const res = await fetch(resolveApiUrl('/api/dev/backup'), {
    method: 'GET',
    credentials: 'include',
    headers: { 'X-Requested-With': 'AgriLedger' },
  });
  if (!res.ok) throw new Error('Backup export failed.');
  return res.blob();
}

// ---------------- Expenses ----------------
export async function fetchExpenses(params?: {
  from?: string;
  to?: string;
  category?: string;
  paymentMode?: string;
  q?: string;
}): Promise<{
  expenses: import('../types/domain.ts').ExpenseRecord[];
  categories: string[];
  totals: { totalAmount: number; totalCash: number; totalBank: number; count: number };
}> {
  const qs = new URLSearchParams();
  if (params?.from) qs.set('from', params.from);
  if (params?.to) qs.set('to', params.to);
  if (params?.category && params.category !== 'ALL') qs.set('category', params.category);
  if (params?.paymentMode && params.paymentMode !== 'ALL') qs.set('paymentMode', params.paymentMode);
  if (params?.q?.trim()) qs.set('q', params.q.trim());
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  return request(`/api/expenses${suffix}`);
}

export async function postExpense(
  payload: {
    date: string;
    category: string;
    amount: number;
    paymentMode: 'Cash' | 'Bank';
    counterId?: string;
    reference?: string;
    notes?: string;
  },
  idempotencyKey?: string
): Promise<{
  expense: import('../types/domain.ts').ExpenseRecord;
  categories: string[];
}> {
  const res = await request<{
    expense: import('../types/domain.ts').ExpenseRecord;
    categories: string[];
  }>(
    '/api/expenses',
    {
      method: 'POST',
      body: JSON.stringify({ ...payload, idempotencyKey }),
    },
    idempotencyKey
  );
  scheduleAutoOneDriveBackup('voucher');
  return res;
}

// ---------------- Grafino 2.0 AI (Metered Gemini Advisor & Action) ----------------
export async function fetchAiStatus(): Promise<
  import('../types/domain.ts').AiQuotaConfig & { enabled: boolean; configured: boolean }
> {
  return request('/api/ai/status');
}

export async function sendAiChat(
  message: string,
  idempotencyKey: string
): Promise<import('../types/domain.ts').AiChatResponse> {
  return request(
    '/api/ai/chat',
    {
      method: 'POST',
      body: JSON.stringify({ message, idempotencyKey }),
    },
    idempotencyKey
  );
}

export async function importProductsWithAi(
  payload: {
    text?: string;
    attachmentDataUrl?: string;
    attachmentMimeType?: string;
  },
  idempotencyKey: string
): Promise<import('../types/domain.ts').AiImportResponse> {
  return request(
    '/api/ai/import-products',
    {
      method: 'POST',
      body: JSON.stringify({ ...payload, idempotencyKey }),
    },
    idempotencyKey
  );
}

export async function applyAiAction(payload: {
  kind: 'CREATE_EXPENSE';
  expense: {
    category: string;
    amount: number;
    paymentMode: 'Cash' | 'Bank';
    date?: string;
    reference?: string;
    notes?: string;
  };
  idempotencyKey?: string;
}): Promise<{ ok: boolean; expense: import('../types/domain.ts').ExpenseRecord }> {
  return request('/api/ai/apply-action', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function confirmAiImport(items: Array<{
  name: string;
  category: string;
  company?: string;
  pack?: string;
  unitsPerCarton?: number;
  batchNo: string;
  expiry: string;
  purchasePrice: number;
  salePrice: number;
  shopQty: number;
  godownQty: number;
}>): Promise<{
  ok: boolean;
  productsCreated: number;
  productsMatched: number;
  batchesAdded: number;
  totalUnits: number;
}> {
  return request('/api/ai/confirm-import', {
    method: 'POST',
    body: JSON.stringify({ items }),
  });
}

// ---------------- Backup v2 Validate & Import ----------------
export async function validateBackupJson(
  data: unknown
): Promise<import('../types/domain.ts').BackupValidationPreview> {
  return request('/api/backup/validate', {
    method: 'POST',
    body: JSON.stringify(data),
  });
}

export async function importBackupJson(
  data: unknown,
  mode: 'replace' | 'merge'
): Promise<{
  ok: boolean;
  mode: 'replace' | 'merge';
  preview: import('../types/domain.ts').BackupValidationPreview;
}> {
  return request('/api/backup/import', {
    method: 'POST',
    body: JSON.stringify({ mode, data }),
  });
}

// ---------------- Support Console: AI Credits & Reset Demo ----------------
export async function fetchSupportAiQuota(): Promise<import('../types/domain.ts').AiDevReport> {
  return request('/api/dev/ai-quota');
}

export async function updateSupportAiQuota(payload: {
  creditsRemaining?: number;
  monthlyAllowance?: number;
  costChat?: number;
  costImport?: number;
  resetDate?: string;
  autoReset?: boolean;
}): Promise<import('../types/domain.ts').AiDevReport> {
  return request('/api/dev/ai-quota', {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
}

export async function fetchSupportAiConfig(): Promise<{
  configured: boolean;
  source: 'database' | 'env' | 'none';
  maskedLast4: string | null;
}> {
  return request('/api/dev/ai-config');
}

export async function saveSupportAiConfig(geminiApiKey: string): Promise<{
  configured: boolean;
  source: 'database' | 'env' | 'none';
  maskedLast4: string | null;
}> {
  return request('/api/dev/ai-config', {
    method: 'PUT',
    body: JSON.stringify({ geminiApiKey }),
  });
}

export async function testSupportAiConfig(geminiApiKey?: string): Promise<{
  ok: boolean;
  source: 'input' | 'database' | 'env' | 'none';
  maskedLast4: string | null;
  model: string;
  message: string;
}> {
  return request('/api/dev/ai-config/test', {
    method: 'POST',
    body: JSON.stringify(geminiApiKey ? { geminiApiKey } : {}),
  });
}

export async function fetchSupportLicense(): Promise<{
  license: import('../types/domain.ts').LicenseState;
}> {
  return request('/api/dev/license');
}

export async function updateSupportLicense(payload: {
  mode?: import('../types/domain.ts').LicenseMode;
  expiresAt?: string;
  clearMaintenance?: boolean;
  resetClockTamper?: boolean;
  triggerMaintenanceLock?: boolean;
}): Promise<{ ok: boolean; license: import('../types/domain.ts').LicenseState }> {
  return request('/api/dev/license', {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
}

export async function fetchSupportSystemInfo(): Promise<import('../types/domain.ts').DevSystemInfo> {
  return request('/api/dev/system-info');
}

export async function restoreSupportBackupJson(data: unknown): Promise<{
  ok: boolean;
  mode: 'replace' | 'merge';
  preview: import('../types/domain.ts').BackupValidationPreview;
}> {
  return request('/api/dev/backup/restore', {
    method: 'POST',
    body: JSON.stringify(data),
  });
}

export async function resetDemoViaSupport(confirmText: string): Promise<{
  ok: boolean;
  deletedCounts: Record<string, number>;
  storage: import('../types/domain.ts').DevStorageReport;
  aiQuota: import('../types/domain.ts').AiQuotaConfig;
}> {
  return request('/api/dev/reset-demo', {
    method: 'POST',
    body: JSON.stringify({ confirmText }),
  });
}

// ---------------- Cloud Retention (Rolling 6-Month) & OneDrive Backup ----------------
export interface SyncStatusResponse {
  firebaseEnabled: boolean;
  shopId: string;
  firebaseQuotaMb: number;
  firebaseUsedBytes: number;
  firebaseUsedMb: number;
  firebasePercentUsed: number;
  lastFirebaseSyncAt: string;
  lastFirebasePruneAt: string;
  lastPrunedCloudDocs: number;
  oneDriveBackupDir: string;
  lastOneDriveBackupAt: string;
  lastOneDriveBackupFile: string;
  cutoffDate: string;
  localTotalTransactions: number;
  localOlderThanCutoffTransactions: number;
  localTotalExpenses: number;
  localHasLiveData: boolean;
}

export async function fetchSyncStatus(): Promise<{
  sync: SyncStatusResponse;
  storage: import('../types/domain.ts').StorageSummary;
}> {
  return request('/api/sync/status');
}

export async function updateSyncConfigApi(payload: {
  firebaseEnabled?: boolean;
  shopId?: string;
  firebaseQuotaMb?: number;
  oneDriveBackupDir?: string;
}): Promise<{ ok: boolean; sync: SyncStatusResponse }> {
  return request('/api/sync/config', {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
}

export async function fetchFirebaseRetentionBundle(): Promise<import('./firebase.ts').CloudRetentionBundle> {
  return request('/api/sync/firebase-bundle');
}

export async function reportFirebaseSyncResult(payload: {
  pushedTransactions: number;
  pushedExpenses: number;
  pushedCheckpoints: number;
  prunedCloudTransactions: number;
  prunedCloudExpenses: number;
  estimatedCloudBytes: number;
  cutoffDate: string;
}): Promise<{ ok: boolean; sync: SyncStatusResponse }> {
  return request('/api/sync/firebase-report', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function recordOneDriveBackupApi(fileName: string, folderPath: string): Promise<{
  ok: boolean;
  sync: SyncStatusResponse;
}> {
  return request('/api/sync/onedrive-record', {
    method: 'POST',
    body: JSON.stringify({ fileName, folderPath }),
  });
}

export async function fetchOneDriveSnapshotGuarded(): Promise<{
  ok: boolean;
  hasLiveData: boolean;
  snapshot: Record<string, unknown>;
}> {
  return request('/api/sync/onedrive-snapshot');
}

// ---------------- Day Open / Close Check ----------------
export interface CashShiftStatus {
  workingDate: string;
  openedDate: string | null;
  shiftStatus: 'NOT_OPENED' | 'OPEN' | 'SKIPPED' | 'CLOSED' | 'REOPENED';
  drawerAccountId: string;
  drawerAccountName: string;
  expectedDrawerCash: number;
  open: {
    status: 'opened' | 'skipped';
    expectedCash: number;
    actualCount: number | null;
    variance: number;
    note: string;
    at: string;
    by: string;
  } | null;
  close: {
    expectedCash: number;
    actualDrawerCash: number;
    variance: number;
    note: string;
    at: string;
    by: string;
  } | null;
  reopened: {
    at: string;
    by: string;
    approvedBy: string;
    note: string;
  } | null;
  needsOpenPrompt: boolean;
}

const LOCAL_CASH_SHIFT_KEY = 'grafino_local_cash_shift_v1';

function getTodayYmdLocal(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function readLocalCashShift(): CashShiftStatus {
  const today = getTodayYmdLocal();
  const fallback: CashShiftStatus = {
    workingDate: today,
    openedDate: null,
    shiftStatus: 'NOT_OPENED',
    drawerAccountId: 'acc_cash',
    drawerAccountName: 'Cash Drawer',
    expectedDrawerCash: 0,
    open: null,
    close: null,
    reopened: null,
    needsOpenPrompt: true,
  };
  try {
    if (typeof window === 'undefined') return fallback;
    const raw = window.localStorage.getItem(LOCAL_CASH_SHIFT_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as CashShiftStatus;
    if (!parsed || parsed.workingDate !== today) return fallback;
    return parsed;
  } catch {
    return fallback;
  }
}

function writeLocalCashShift(shift: CashShiftStatus): CashShiftStatus {
  try {
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(LOCAL_CASH_SHIFT_KEY, JSON.stringify(shift));
    }
  } catch {
    // Ignore storage quota errors
  }
  return shift;
}

export async function fetchCashShiftStatus(): Promise<{ shift: CashShiftStatus }> {
  if (isStaticNoApiHost()) {
    return { shift: readLocalCashShift() };
  }
  try {
    return await request('/api/cash-shift/status');
  } catch (err) {
    if (isOfflineOrStaticHostError(err)) {
      return { shift: readLocalCashShift() };
    }
    throw err;
  }
}

export async function submitDayOpen(payload: {
  skipped: boolean;
  actualCount?: number;
  note?: string;
}): Promise<{ ok: boolean; shift: CashShiftStatus }> {
  const applyLocal = () => {
    const cur = readLocalCashShift();
    const actor = readOfflineAuthSession()?.username || 'OFFLINE';
    const expected = cur.expectedDrawerCash;
    const actual = payload.skipped ? null : Math.round(Number(payload.actualCount || 0));
    const next = writeLocalCashShift({
      ...cur,
      openedDate: cur.workingDate,
      shiftStatus: payload.skipped ? 'SKIPPED' : 'OPEN',
      open: {
        status: payload.skipped ? 'skipped' : 'opened',
        expectedCash: expected,
        actualCount: actual,
        variance: actual === null ? 0 : Math.round(actual - expected),
        note: (payload.note || '').trim(),
        at: new Date().toISOString(),
        by: actor,
      },
      needsOpenPrompt: false,
    });
    return { ok: true, shift: next };
  };
  if (isStaticNoApiHost()) return applyLocal();
  try {
    return await request('/api/cash-shift/open', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  } catch (err) {
    if (isOfflineOrStaticHostError(err)) return applyLocal();
    throw err;
  }
}

export async function submitDayClose(payload: {
  actualDrawerCash: number;
  note?: string;
}): Promise<{ ok: boolean; shift: CashShiftStatus }> {
  const applyLocal = () => {
    const cur = readLocalCashShift();
    const actor = readOfflineAuthSession()?.username || 'OFFLINE';
    const actual = Math.round(Number(payload.actualDrawerCash || 0));
    const expected = cur.expectedDrawerCash;
    const next = writeLocalCashShift({
      ...cur,
      openedDate: cur.workingDate,
      shiftStatus: 'CLOSED',
      close: {
        expectedCash: expected,
        actualDrawerCash: actual,
        variance: Math.round(actual - expected),
        note: (payload.note || '').trim(),
        at: new Date().toISOString(),
        by: actor,
      },
      needsOpenPrompt: false,
    });
    return { ok: true, shift: next };
  };
  if (isStaticNoApiHost()) return applyLocal();
  try {
    const res = await request<{ ok: boolean; shift: CashShiftStatus }>('/api/cash-shift/close', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    scheduleAutoOneDriveBackup('day_close');
    return res;
  } catch (err) {
    if (isOfflineOrStaticHostError(err)) return applyLocal();
    throw err;
  }
}

let autoBackupTimer: number | null = null;

export function scheduleAutoOneDriveBackup(reason: 'voucher' | 'day_close' | 'interval' = 'voucher'): void {
  if (typeof window === 'undefined' || !authToken || !window.grafinoDesktop?.writeAutoOneDriveBackup) return;
  if (autoBackupTimer !== null) {
    window.clearTimeout(autoBackupTimer);
    autoBackupTimer = null;
  }
  const delayMs = reason === 'day_close' || reason === 'interval' ? 200 : 3000;
  autoBackupTimer = window.setTimeout(async () => {
    autoBackupTimer = null;
    try {
      const cfg = await window.grafinoDesktop?.getBackupConfig?.();
      if (!cfg?.autoSaveEnabled || !cfg.oneDriveBackupDir) return;
      const guarded = await fetchOneDriveSnapshotGuarded();
      const jsonText = JSON.stringify(guarded.snapshot, null, 2);
      const written = await window.grafinoDesktop?.writeAutoOneDriveBackup?.({ reason, jsonText });
      if (written?.ok && written.fileName) {
        await recordOneDriveBackupApi(written.fileName, cfg.oneDriveBackupDir).catch(() => {});
        window.dispatchEvent(new CustomEvent('grafino:onedrive-backup-saved', { detail: written }));
      }
    } catch {
      // Auto-backup must never interrupt POS, Khata, or Day Close flows
    }
  }, delayMs);
}

export async function submitDayReopen(payload: {
  pin: string;
  note?: string;
}): Promise<{ ok: boolean; shift: CashShiftStatus }> {
  const applyLocal = async () => {
    const owners = readCachedStaffCredentials().filter((c) => c.role === 'Owner');
    let approvedBy = '';
    for (const owner of owners) {
      if (await verifyPinAgainstHash(payload.pin.trim(), owner.pinHash)) {
        approvedBy = owner.username;
        break;
      }
    }
    if (!approvedBy) {
      throw new ApiClientError('Invalid Owner PIN.', 403, false, {
        endpoint: '/api/cash-shift/reopen',
        method: 'POST',
        codeLabel: 'INVALID_OWNER_PIN',
      });
    }
    const cur = readLocalCashShift();
    const actor = readOfflineAuthSession()?.username || approvedBy;
    const next = writeLocalCashShift({
      ...cur,
      openedDate: cur.workingDate,
      shiftStatus: 'REOPENED',
      reopened: {
        at: new Date().toISOString(),
        by: actor,
        approvedBy,
        note: (payload.note || '').trim(),
      },
      needsOpenPrompt: false,
    });
    return { ok: true, shift: next };
  };
  if (isStaticNoApiHost()) return applyLocal();
  try {
    return await request('/api/cash-shift/reopen', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  } catch (err) {
    if (isOfflineOrStaticHostError(err)) return applyLocal();
    throw err;
  }
}



