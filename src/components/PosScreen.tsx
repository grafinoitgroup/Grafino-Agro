import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  FileCheck,
  LogOut,
  Menu,
  MessageCircle,
  MessageSquare,
  Search,
  User,
  UserPlus,
  X,
} from 'lucide-react';
import { CashShiftModal, type CashShiftModalMode } from './CashShiftModal.tsx';
import { CreditOverrideModal } from './CreditOverrideModal.tsx';
import { KisanShopReceipt } from './KisanShopReceipt.tsx';
import { ReceiptPreviewModal } from './ReceiptPreviewModal.tsx';
import { Modal } from './ui/Modal.tsx';
import { fetchCashShiftStatus, fetchCustomerLastPrices, runCreditCheck, submitDayOpen, type CashShiftStatus } from '../lib/api.ts';
import { GRAFINO_AGRO_BRAND, GrafinoAgroHeaderBadge } from '../lib/branding.tsx';
import { daysLeft, fmt, generateIdempotencyKey, getFefoBatch, getValidStock } from '../lib/format.ts';
import { tr, type Lang } from '../lib/i18n.ts';
import { printKisanReceipt, resolveReceiptSettings, saveKisanReceiptPdf } from '../lib/receiptPrint.ts';
import type {
  Account,
  AppStatus,
  Batch,
  CartItem,
  CreditCheckResponse,
  CustomerLastPricesMap,
  HeldOrder,
  Policy,
  Product,
  ReceiptData,
  ReceiptSettings,
  SafeUser,
  Store,
  StoreLocation,
  UserRole,
} from '../types/domain.ts';

interface PosScreenProps {
  shopName: string;
  logoDataUrl?: string;
  receiptSettings?: Partial<ReceiptSettings> | null;
  receiptFooter?: string;
  appStatus?: AppStatus;
  workingDate: string;
  lang: Lang;
  onToggleLang: () => void;
  user: SafeUser | null;
  roleCards?: Array<{ id: string; username: string; name: string; role: UserRole }>;
  stores: Store[];
  areas: string[];
  categories: string[];
  policies: Policy[];
  products: Product[];
  batches: Batch[];
  accounts: Account[];
  heldOrders: HeldOrder[];
  isOnline: boolean;
  fromCache: boolean;
  onOpenMenu: () => void;
  onOpenPin: () => void;
  onLogout?: () => void;
  onOpenUdhar: () => void;
  canUseAi?: boolean;
  onOpenAi?: () => void;
  onNotify: (msg: string, tone?: 'success' | 'warning' | 'error' | 'info') => void;
  onWhatsApp: (phone: string | undefined, message: string, title?: string) => void;
  onQuickCreateCustomer?: (
    payload: Record<string, unknown>,
    idempotencyKey: string,
    label: string
  ) => Promise<string | void>;
  onSaveInvoice: (
    payload: Record<string, unknown>,
    idempotencyKey: string,
    label: string
  ) => Promise<{
    queued: boolean;
    voucherNo?: string;
    total: number;
    cashReceived: number;
    updatedBalance?: number;
    accountName: string;
    accountPhone?: string;
    type: string;
  }>;
  onHoldOrder: (order: { accountId: string; policy: string; billMode: 'Sales' | 'Sales Return' | 'Purchase Return'; items: CartItem[] }) => Promise<void>;
  onResumeOrder: (id: string) => Promise<void>;
}

type BillMode = 'Sales' | 'Sales Return' | 'Purchase Return';

interface SplitPlanItem {
  batch: Batch;
  takeQty: number;
}

interface OverflowPromptState {
  product: Product;
  requestedUnits: number;
  requestedUnitMode: 'unit' | 'carton';
  requestedPackQty: number;
  primaryStore: string;
  plan: SplitPlanItem[];
  totalAvailable: number;
}

function accountHasRole(a: Account, role: 'Customer' | 'Supplier' | 'Banking' | 'Other'): boolean {
  if (a.roles?.length) return a.roles.includes(role);
  if (role === 'Banking') return a.category === 'Bank';
  return a.category === role;
}

export function PosScreen({
  shopName,
  logoDataUrl,
  receiptSettings,
  receiptFooter,
  appStatus,
  workingDate,
  lang,
  onToggleLang,
  user,
  roleCards = [],
  stores,
  areas,
  categories,
  policies,
  products,
  batches,
  accounts,
  heldOrders,
  isOnline: _isOnline,
  fromCache: _fromCache,
  onOpenMenu,
  onOpenPin,
  onLogout,
  onOpenUdhar,
  canUseAi,
  onOpenAi,
  onNotify,
  onWhatsApp,
  onQuickCreateCustomer,
  onSaveInvoice,
  onHoldOrder,
  onResumeOrder,
}: PosScreenProps) {
  const searchInputRef = useRef<HTMLInputElement>(null);

  const activeStores = useMemo(() => {
    const active = stores.filter((s) => s.isActive);
    if (active.length) return active;
    // Fallback derived from live batch store names (never hardcoded)
    const names = Array.from(new Set(batches.map((b) => b.store).filter(Boolean)));
    return names.map((name) => ({ id: name, name, code: name.toUpperCase(), isActive: true }));
  }, [stores, batches]);

  const [search, setSearch] = useState('');
  const [cat, setCat] = useState('All Items');
  const [storeView, setStoreView] = useState<string>('Total');
  const [unitMode, setUnitMode] = useState<'unit' | 'carton'>('unit');
  const [billMode, setBillMode] = useState<BillMode>('Sales');
  const [accountId, setAccountId] = useState('acc_walkin');
  const [policyCode, setPolicyCode] = useState('NGS+NRSG-26');
  const [cart, setCart] = useState<CartItem[]>([]);
  const [selectedRow, setSelectedRow] = useState(-1);

  // Last-price hints for selected non-walk-in customer (read-only)
  const [lastPrices, setLastPrices] = useState<CustomerLastPricesMap>({});

  // Default storeView to first active store once loaded
  useEffect(() => {
    if (storeView !== 'Total' && !activeStores.some((s) => s.name === storeView)) {
      setStoreView(activeStores[0]?.name || 'Total');
    }
  }, [activeStores, storeView]);

  useEffect(() => {
    if (policies.length && !policies.some((p) => p.code === policyCode)) {
      setPolicyCode(policies[0].code);
    }
  }, [policies, policyCode]);

  // Modals & POS discount mode (Fixed Amount PKR by default, optional % switch)
  const [discMode, setDiscMode] = useState<'fixed' | 'percent'>('fixed');
  const [showDiscModal, setShowDiscModal] = useState(false);
  const [bulkDiscMode, setBulkDiscMode] = useState<'fixed' | 'percent'>('fixed');
  const [bulkDisc, setBulkDisc] = useState('');
  const [showPolicyModal, setShowPolicyModal] = useState(false);
  const [showCustomerModal, setShowCustomerModal] = useState(false);
  const [showQuickAdd, setShowQuickAdd] = useState(false);
  const [qaName, setQaName] = useState('');
  const [qaPhone, setQaPhone] = useState('');
  const [qaArea, setQaArea] = useState(areas[0] || '');
  const [qaGuarantor, setQaGuarantor] = useState('');
  const [qaBusy, setQaBusy] = useState(false);

  const [overflowPrompt, setOverflowPrompt] = useState<OverflowPromptState | null>(null);

  const [showCheckoutModal, setShowCheckoutModal] = useState(false);
  const [chkMode, setChkMode] = useState<'Cash' | 'Online Banking' | 'Partial' | 'Udhar'>('Cash');
  const [chkCash, setChkCash] = useState('0');
  const [chkBankId, setChkBankId] = useState('');
  const [chkPromise, setChkPromise] = useState('');
  const [chkRemarks, setChkRemarks] = useState('');
  const [chkBusy, setChkBusy] = useState(false);
  const [customerSearch, setCustomerSearch] = useState('');
  const [creditCheck, setCreditCheck] = useState<CreditCheckResponse | null>(null);
  const [creditCheckLoading, setCreditCheckLoading] = useState(false);
  const [showOverrideModal, setShowOverrideModal] = useState(false);
  const [pendingInvoiceKey, setPendingInvoiceKey] = useState<string | null>(null);
  const [cashShift, setCashShift] = useState<CashShiftStatus | null>(null);
  const [cashShiftModalMode, setCashShiftModalMode] = useState<CashShiftModalMode | null>(null);
  const pendingCheckoutAfterOpenRef = useRef(false);
  const autoPromptedShiftKeyRef = useRef<string | null>(null);

  // Check shift status on sign-in / POS load and auto-open Day Open Count once if not yet opened/skipped/closed
  useEffect(() => {
    if (!user) {
      setCashShift(null);
      setCashShiftModalMode(null);
      autoPromptedShiftKeyRef.current = null;
      return;
    }
    let active = true;
    const promptKey = `${user.id}:${workingDate}`;
    fetchCashShiftStatus()
      .then((res) => {
        if (!active) return;
        setCashShift(res.shift);
        if (
          res.shift.needsOpenPrompt &&
          res.shift.openedDate !== workingDate &&
          res.shift.shiftStatus === 'NOT_OPENED' &&
          autoPromptedShiftKeyRef.current !== promptKey
        ) {
          autoPromptedShiftKeyRef.current = promptKey;
          pendingCheckoutAfterOpenRef.current = false;
          setCashShiftModalMode('open');
        }
      })
      .catch(() => {
        // Non-blocking in offline mode
      });
    return () => {
      active = false;
    };
  }, [user?.id, workingDate]);

  // Kisan Shop Receipt preview & Auto-Print state
  const [previewReceipt, setPreviewReceipt] = useState<ReceiptData | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [lastSavedReceipt, setLastSavedReceipt] = useState<ReceiptData | null>(null);
  const [pendingAutoPrintReceipt, setPendingAutoPrintReceipt] = useState<ReceiptData | null>(null);
  const silentReceiptRef = useRef<HTMLDivElement>(null);

  const resolvedReceiptSettings = useMemo(
    () => resolveReceiptSettings(receiptSettings),
    [receiptSettings]
  );

  // Execute silent print once hidden receipt DOM node mounts with bundled Urdu font
  useEffect(() => {
    if (!pendingAutoPrintReceipt || !silentReceiptRef.current) return;
    const target = pendingAutoPrintReceipt;
    const html = silentReceiptRef.current.outerHTML;
    setPendingAutoPrintReceipt(null);

    printKisanReceipt({
      receiptHtml: html,
      paperSize: resolvedReceiptSettings.paperSize,
      deviceName: resolvedReceiptSettings.printerName,
      silent: true,
      title: `Bill ${target.voucherNo}`,
    })
      .then((res) => {
        if (res.ok) {
          onNotify(`Bill ${target.voucherNo} saved & sent to printer.`);
        } else {
          onNotify(`Bill saved, printer error: ${res.error || 'check printer'}. Opening preview.`, 'warning');
          setPreviewReceipt(target);
          setPreviewOpen(true);
        }
      })
      .catch(() => {
        onNotify(`Bill saved, could not auto-print. Opening preview.`, 'warning');
        setPreviewReceipt(target);
        setPreviewOpen(true);
      });
  }, [pendingAutoPrintReceipt, resolvedReceiptSettings, onNotify]);

  useEffect(() => {
    if (!qaArea && areas[0]) setQaArea(areas[0]);
  }, [areas, qaArea]);

  const walkinAccount = useMemo(
    () =>
      accounts.find((a) => a.isSystem) || {
        id: 'acc_walkin',
        code: '00000000001',
        name: 'Cash Sales Account',
        category: 'Customer' as const,
        roles: ['Customer' as const],
        area: 'General',
        phone: '',
        guarantor: '',
        limitAmount: 0,
        openDr: 0,
        openCr: 0,
        lastTally: workingDate,
        isSystem: true,
        balance: 0,
      },
    [accounts, workingDate]
  );

  const party = useMemo(() => {
    const found = accounts.find((a) => a.id === accountId);
    return found || walkinAccount;
  }, [accounts, accountId, walkinAccount]);

  const partyBalance = party.isSystem ? 0 : Number(party.balance || 0);
  const udharCount = useMemo(
    () => accounts.filter((a) => !a.isSystem && accountHasRole(a, 'Customer') && Number(a.balance || 0) > 0).length,
    [accounts]
  );
  const cashAccounts = useMemo(() => accounts.filter((a) => a.category === 'Cash'), [accounts]);
  const bankAccounts = useMemo(
    () => accounts.filter((a) => a.category === 'Bank' || accountHasRole(a, 'Banking')),
    [accounts]
  );

  useEffect(() => {
    if (!chkBankId && bankAccounts[0]) setChkBankId(bankAccounts[0].id);
  }, [bankAccounts, chkBankId]);

  // Fetch read-only last prices for the selected customer
  useEffect(() => {
    if (!user || party.isSystem) {
      setLastPrices({});
      return;
    }
    let active = true;
    fetchCustomerLastPrices(party.id)
      .then((res) => {
        if (active) setLastPrices(res || {});
      })
      .catch(() => {
        if (active) setLastPrices({});
      });
    return () => {
      active = false;
    };
  }, [user, party.id, party.isSystem]);

  const orderedCats = useMemo(
    () => ['Seed', 'Fertilizer', 'All Items', ...categories.filter((c) => c !== 'Seed' && c !== 'Fertilizer')],
    [categories]
  );

  const filteredProducts = useMemo(() => {
    const q = search.trim().toLowerCase();
    return products.filter((p) => {
      if (cat !== 'All Items' && p.category !== cat) return false;
      if (!q) return true;
      return `${p.name} ${p.category} ${p.groupName} ${p.company}`.toLowerCase().includes(q);
    });
  }, [products, cat, search]);

  const round2 = (n: number) => Math.round((Number(n || 0) + Number.EPSILON) * 100) / 100;
  const subtotal = useMemo(() => round2(cart.reduce((s, i) => s + i.qty * Number(i.rate || 0), 0)), [cart]);
  const grandTotal = useMemo(() => round2(cart.reduce((s, i) => s + Number(i.amount || 0), 0)), [cart]);
  const discTotal = round2(Math.max(0, subtotal - grandTotal));

  // Keyboard shortcuts matching baseline HTML (F3 Search, F2 Discount, F10 Next/Payment)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'F3') {
        e.preventDefault();
        searchInputRef.current?.focus();
      } else if (e.key === 'F2') {
        e.preventDefault();
        if (!cart.length) {
          onNotify('Cart is empty', 'warning');
          return;
        }
        setBulkDiscMode(discMode);
        setBulkDisc(discMode === 'fixed' ? (discTotal > 0 ? String(discTotal) : '') : '');
        setShowDiscModal(true);
      } else if (e.key === 'F10') {
        e.preventDefault();
        openCheckout();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  function calcLine(item: CartItem, overrideMode?: 'fixed' | 'percent'): CartItem {
    const qty = item.unitMode === 'carton' ? item.packQty * item.unitsPerCarton : item.packQty;
    const gross = round2(qty * Number(item.rate || 0));
    const mode: 'fixed' | 'percent' = overrideMode || item.discMode || discMode;
    if (mode === 'fixed') {
      const rawFixed = Number(item.discAmount ?? 0);
      const discAmount = round2(Math.min(gross, Math.max(0, Number.isFinite(rawFixed) ? rawFixed : 0)));
      const discPct = gross > 0 ? round2((discAmount / gross) * 100) : 0;
      const amount = round2(Math.max(0, gross - discAmount));
      return { ...item, qty, discMode: 'fixed', discAmount, discPct, amount };
    }
    const rawPct = Number(item.discPct || 0);
    const discPct = Math.min(100, Math.max(0, Number.isFinite(rawPct) ? rawPct : 0));
    const discAmount = round2((gross * discPct) / 100);
    const amount = round2(Math.max(0, gross - discAmount));
    return { ...item, qty, discMode: 'percent', discAmount, discPct, amount };
  }

  function handleToggleDiscMode(nextMode: 'fixed' | 'percent') {
    if (nextMode === discMode) return;
    setDiscMode(nextMode);
    setCart((prev) => prev.map((it) => calcLine({ ...it, discMode: nextMode }, nextMode)));
  }

  function buildSplitPlan(prodId: string, neededQty: number, preferredStore: string | null): { plan: SplitPlanItem[]; totalAvailable: number } {
    const valid = batches
      .filter((b) => b.productId === prodId && b.qty > 0 && daysLeft(workingDate, b.expiry) >= 0)
      .sort((a, b) => {
        const aPref = preferredStore && a.store === preferredStore ? 0 : 1;
        const bPref = preferredStore && b.store === preferredStore ? 0 : 1;
        if (aPref !== bPref) return aPref - bPref;
        return a.expiry.localeCompare(b.expiry) || a.id.localeCompare(b.id);
      });

    const totalAvailable = valid.reduce((sum, b) => sum + Number(b.qty), 0);
    const alreadyInCartByBatch = new Map<string, number>();
    for (const c of cart) {
      if (c.batchId) {
        alreadyInCartByBatch.set(c.batchId, (alreadyInCartByBatch.get(c.batchId) || 0) + c.qty);
      }
    }

    const plan: SplitPlanItem[] = [];
    let remaining = neededQty;
    for (const b of valid) {
      if (remaining <= 0) break;
      const availInBatch = Math.max(0, Number(b.qty) - (alreadyInCartByBatch.get(b.id) || 0));
      if (availInBatch <= 0) continue;
      const take = Math.min(remaining, availInBatch);
      plan.push({ batch: b, takeQty: take });
      remaining -= take;
    }

    const remainingTotal = Math.max(
      0,
      valid.reduce((sum, b) => sum + Math.max(0, Number(b.qty) - (alreadyInCartByBatch.get(b.id) || 0)), 0)
    );
    return { plan, totalAvailable: remainingTotal > 0 ? remainingTotal : totalAvailable };
  }

  function addProductToCart(prod: Product) {
    const storeFilter: StoreLocation | null = storeView === 'Total' ? null : storeView;
    const pol = policies.find((p) => p.code === policyCode);
    const discPct = pol ? Number(pol.disc || 0) : 0;
    const addUnits = unitMode === 'carton' ? prod.unitsPerCarton : 1;

    // 1. Click-to-increment existing cart row for same product (and compatible mode/batch)
    const existingIdx = cart.findIndex((it) => it.productId === prod.id);
    if (existingIdx >= 0) {
      const existing = cart[existingIdx];
      const nextUnits = existing.qty + addUnits;
      if (billMode === 'Sales') {
        const matchedBatch = batches.find((b) => b.id === existing.batchId);
        const batchExpired = matchedBatch ? daysLeft(workingDate, matchedBatch.expiry) < 0 : false;
        if (batchExpired) {
          onNotify(`Batch ${existing.batchNo} is expired and blocked from billing.`, 'error');
          return;
        }
        const batchCap = matchedBatch ? Number(matchedBatch.qty) : 0;
        const alreadyOtherRowsForBatch = cart.reduce(
          (s, row, idx) => (idx !== existingIdx && row.batchId === existing.batchId ? s + row.qty : s),
          0
        );
        if (nextUnits + alreadyOtherRowsForBatch > batchCap) {
          const { plan, totalAvailable } = buildSplitPlan(prod.id, addUnits, storeFilter);
          if (plan.reduce((s, x) => s + x.takeQty, 0) < addUnits) {
            onNotify(
              `Insufficient valid non-expired stock for ${prod.name} (only ${totalAvailable} pcs remaining across valid batches).`,
              'error'
            );
            return;
          }
          setOverflowPrompt({
            product: prod,
            requestedUnits: addUnits,
            requestedUnitMode: unitMode,
            requestedPackQty: 1,
            primaryStore: storeFilter || 'All Stores',
            plan,
            totalAvailable,
          });
          return;
        }
      }

      // Increment cleanly respecting current row's unit/carton mode
      const nextIsCarton = existing.unitMode === 'carton' && nextUnits % existing.unitsPerCarton === 0;
      updateCartItem(existingIdx, {
        unitMode: nextIsCarton ? 'carton' : 'unit',
        packQty: nextIsCarton ? nextUnits / existing.unitsPerCarton : nextUnits,
      });
      setSelectedRow(existingIdx);
      return;
    }

    // 2. Fresh item - check FEFO earliest valid non-expired batch
    const fefo = getFefoBatch(batches, workingDate, prod.id, storeFilter);
    if (billMode === 'Sales') {
      const totalValidAllStores = getValidStock(batches, workingDate, prod.id, null);
      if (totalValidAllStores <= 0) {
        onNotify(`No valid non-expired stock for ${prod.name}. Expired batches are strictly blocked.`, 'error');
        return;
      }
      if (!fefo || addUnits > fefo.qty) {
        const { plan, totalAvailable } = buildSplitPlan(prod.id, addUnits, storeFilter);
        if (plan.reduce((s, x) => s + x.takeQty, 0) < addUnits) {
          onNotify(
            `Only ${totalAvailable} valid non-expired pcs available for ${prod.name}.`,
            'error'
          );
          return;
        }
        setOverflowPrompt({
          product: prod,
          requestedUnits: addUnits,
          requestedUnitMode: unitMode,
          requestedPackQty: 1,
          primaryStore: storeFilter || 'All Stores',
          plan,
          totalAvailable,
        });
        return;
      }
    }

    const initialGross = round2(addUnits * Number(prod.salePrice || 0));
    const initialDiscAmount = round2((initialGross * discPct) / 100);
    const newItem = calcLine({
      productId: prod.id,
      name: prod.name,
      pack: prod.pack,
      unitsPerCarton: prod.unitsPerCarton,
      unitMode,
      packQty: 1,
      qty: addUnits,
      batchId: fefo ? fefo.id : null,
      batchNo: fefo ? fefo.batchNo : 'RET',
      expiry: fefo ? fefo.expiry : '2028-06-30',
      rate: prod.salePrice, // Default sale price pre-filled & inline editable!
      discPct,
      discMode,
      discAmount: initialDiscAmount,
      amount: 0,
    });

    setCart((prev) => {
      const next = [...prev, newItem];
      setSelectedRow(next.length - 1);
      return next;
    });
  }

  function applyOverflowSplit() {
    if (!overflowPrompt) return;
    const pol = policies.find((p) => p.code === policyCode);
    const discPct = pol ? Number(pol.disc || 0) : 0;
    const prod = overflowPrompt.product;

    setCart((prev) => {
      const next = [...prev];
      for (const piece of overflowPrompt.plan) {
        const matchIdx = next.findIndex((it) => it.productId === prod.id && it.batchId === piece.batch.id);
        if (matchIdx >= 0) {
          const cur = next[matchIdx];
          const updatedUnits = cur.qty + piece.takeQty;
          const asCarton = cur.unitMode === 'carton' && updatedUnits % cur.unitsPerCarton === 0;
          next[matchIdx] = calcLine({
            ...cur,
            unitMode: asCarton ? 'carton' : 'unit',
            packQty: asCarton ? updatedUnits / cur.unitsPerCarton : updatedUnits,
          });
        } else {
          const asCarton = piece.takeQty % prod.unitsPerCarton === 0 && overflowPrompt.requestedUnitMode === 'carton';
          const pieceGross = round2(piece.takeQty * Number(prod.salePrice || 0));
          next.push(
            calcLine({
              productId: prod.id,
              name: prod.name,
              pack: prod.pack,
              unitsPerCarton: prod.unitsPerCarton,
              unitMode: asCarton ? 'carton' : 'unit',
              packQty: asCarton ? piece.takeQty / prod.unitsPerCarton : piece.takeQty,
              qty: piece.takeQty,
              batchId: piece.batch.id,
              batchNo: piece.batch.batchNo,
              expiry: piece.batch.expiry,
              rate: prod.salePrice,
              discPct,
              discMode,
              discAmount: round2((pieceGross * discPct) / 100),
              amount: 0,
            })
          );
        }
      }
      setSelectedRow(next.length - 1);
      return next;
    });
    setOverflowPrompt(null);
    onNotify(`Split ${overflowPrompt.requestedUnits} pcs across ${overflowPrompt.plan.length} valid FEFO batch(es).`);
  }

  function updateCartItem(idx: number, patch: Partial<CartItem>) {
    setCart((prev) =>
      prev.map((it, i) => {
        if (i !== idx) return it;
        return calcLine({ ...it, ...patch });
      })
    );
  }

  function applyBulkDiscount() {
    if (bulkDiscMode === 'fixed') {
      const targetFixed = round2(Math.min(subtotal, Math.max(0, Number(bulkDisc || 0))));
      setDiscMode('fixed');
      setCart((prev) => {
        const grosses = prev.map((it) => round2(it.qty * Number(it.rate || 0)));
        const totalGross = round2(grosses.reduce((s, g) => s + g, 0));
        let lastPositiveIdx = -1;
        for (let i = 0; i < grosses.length; i++) {
          if (grosses[i] > 0) lastPositiveIdx = i;
        }
        let allocated = 0;
        return prev.map((it, i) => {
          let lineDisc = 0;
          if (totalGross > 0 && grosses[i] > 0) {
            if (i === lastPositiveIdx) {
              lineDisc = round2(Math.min(grosses[i], Math.max(0, targetFixed - allocated)));
            } else {
              lineDisc = round2(Math.min(grosses[i], (grosses[i] / totalGross) * targetFixed));
              allocated = round2(allocated + lineDisc);
            }
          }
          return calcLine({ ...it, discMode: 'fixed', discAmount: lineDisc }, 'fixed');
        });
      });
      setShowDiscModal(false);
      onNotify(`Applied Rs. ${fmt(targetFixed)} fixed discount to cart`);
      return;
    }

    const pct = Math.min(100, Math.max(0, Number(bulkDisc || 0)));
    setDiscMode('percent');
    setCart((prev) => prev.map((it) => calcLine({ ...it, discMode: 'percent', discPct: pct }, 'percent')));
    setShowDiscModal(false);
    onNotify(`Applied ${pct}% discount to cart`);
  }

  function proceedOpenCheckout() {
    setChkMode('Cash');
    setChkCash(String(Math.round(grandTotal)));
    setChkPromise('');
    setChkRemarks('');
    if (bankAccounts[0] && !chkBankId) setChkBankId(bankAccounts[0].id);
    setShowCheckoutModal(true);
  }

  function openCheckout() {
    if (!user) {
      onNotify('Please sign in with your PIN to save bills.', 'info');
      onOpenPin();
      return;
    }
    if (!cart.length) {
      onNotify('Add items to cart first.', 'warning');
      return;
    }
    if (cashShift?.needsOpenPrompt) {
      pendingCheckoutAfterOpenRef.current = true;
      setCashShiftModalMode('open');
      return;
    }
    proceedOpenCheckout();
  }

  // Live server-side credit safety check whenever Checkout modal opens or payment amount changes
  useEffect(() => {
    if (!showCheckoutModal || !user || billMode !== 'Sales') {
      setCreditCheck(null);
      return;
    }
    const cashNum = Math.max(0, Number(chkCash || 0));
    const creditAdd = Math.max(0, grandTotal - cashNum);
    let active = true;
    setCreditCheckLoading(true);
    runCreditCheck({ accountId: party.id, newCredit: creditAdd, type: billMode })
      .then((res) => {
        if (active) setCreditCheck(res);
      })
      .catch(() => {
        if (active) setCreditCheck(null);
      })
      .finally(() => {
        if (active) setCreditCheckLoading(false);
      });
    return () => {
      active = false;
    };
  }, [showCheckoutModal, user, billMode, party.id, chkCash, grandTotal]);

  async function submitCheckoutInvoice(override?: {
    supervisorUsername: string;
    supervisorPin: string;
    reason: string;
  }) {
    if (!user) return;
    const cashNum = Math.max(0, Number(chkCash || 0));
    const idempotencyKey = pendingInvoiceKey || generateIdempotencyKey('inv');
    const label = `${billMode} · ${party.name} · Rs. ${fmt(grandTotal)}`;
    const defaultCashId = cashAccounts[0]?.id;
    const defaultBankId = bankAccounts[0]?.id;

    const res = await onSaveInvoice(
      {
        type: billMode,
        accountId: party.id,
        policy: policyCode,
        mode: chkMode,
        counterId: chkMode === 'Online Banking' ? chkBankId || defaultBankId : defaultCashId,
        cashReceived: cashNum,
        promiseDate: chkPromise,
        remarks: chkRemarks.trim() || chkMode,
        items: cart.map((c) => ({
          productId: c.productId,
          batchId: c.batchId,
          qty: c.qty,
          rate: Number(c.rate || 0),
          discPct: Number(c.discPct || 0),
          discAmount: round2(Number(c.discAmount || 0)),
          unitMode: c.unitMode,
          packQty: c.packQty,
        })),
        ...(override ? { override } : {}),
      },
      idempotencyKey,
      label
    );

    const snapshotReceipt: ReceiptData = {
      voucherNo: res.voucherNo || 'SAVED',
      date: workingDate,
      type: res.type || billMode,
      customerName: res.accountName || party.name,
      customerPhone: res.accountPhone || party.phone,
      items: cart.map((c) => ({
        name: c.name,
        qty: c.packQty,
        unitLabel: c.unitMode === 'carton' ? 'ctn' : 'pcs',
        rate: c.unitMode === 'carton' ? Number(c.rate || 0) * c.unitsPerCarton : Number(c.rate || 0),
        discPct: Number(c.discPct || 0),
        amount: Number(c.amount || 0),
        batchNo: c.batchNo,
        expiry: c.expiry,
      })),
      subtotal,
      discountTotal: discTotal,
      grandTotal: res.total || grandTotal,
      cashReceived: res.cashReceived ?? cashNum,
      updatedBalance: res.updatedBalance,
      remarks: chkRemarks.trim() || chkMode,
    };

    setPendingInvoiceKey(null);
    setCart([]);
    setBillMode('Sales');
    setSelectedRow(-1);
    setShowCheckoutModal(false);
    setShowOverrideModal(false);

    setLastSavedReceipt(snapshotReceipt);
    if (resolvedReceiptSettings.autoPrint) {
      onNotify(`Bill ${res.voucherNo} saved. Sending to printer...`);
      setPendingAutoPrintReceipt(snapshotReceipt);
    } else {
      onNotify(`Saved ${res.voucherNo}`);
      setPreviewReceipt(snapshotReceipt);
      setPreviewOpen(true);
    }
  }

  async function handleCheckoutSave() {
    if (!user) return;
    const cashNum = Math.max(0, Number(chkCash || 0));
    const creditAdd = Math.max(0, grandTotal - cashNum);

    if (billMode === 'Sales' && creditAdd > 0 && party.isSystem) {
      onNotify('Anonymous Udhar is blocked. Select a verified Customer account.', 'error');
      return;
    }

    if (billMode === 'Sales' && creditAdd > 0) {
      setChkBusy(true);
      try {
        const check = await runCreditCheck({
          accountId: party.id,
          newCredit: creditAdd,
          type: billMode,
        });
        setCreditCheck(check);
        if (check.blockedAnonymous) {
          onNotify('Anonymous Udhar is blocked. Select a verified Customer account.', 'error');
          return;
        }
        if (check.requiresOverride) {
          setPendingInvoiceKey(generateIdempotencyKey('inv'));
          setShowOverrideModal(true);
          return;
        }
      } catch {
        // Offline fallback
      } finally {
        setChkBusy(false);
      }
    }

    setChkBusy(true);
    try {
      await submitCheckoutInvoice();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to save bill.';
      if (msg.includes('CREDIT_OVERRIDE_REQUIRED')) {
        try {
          const check = await runCreditCheck({
            accountId: party.id,
            newCredit: Math.max(0, grandTotal - Number(chkCash || 0)),
            type: billMode,
          });
          setCreditCheck(check);
        } catch {
          // ignore
        }
        setPendingInvoiceKey(generateIdempotencyKey('inv'));
        setShowOverrideModal(true);
      } else {
        onNotify(msg, 'error');
      }
    } finally {
      setChkBusy(false);
    }
  }

  async function handleQuickAddCustomerSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!onQuickCreateCustomer || !qaName.trim()) return;
    setQaBusy(true);
    try {
      const newId = await onQuickCreateCustomer(
        {
          name: qaName.trim(),
          category: 'Customer',
          roles: ['Customer'],
          area: qaArea || areas[0] || 'General',
          phone: qaPhone.trim(),
          guarantor: qaGuarantor.trim(),
          limitAmount: 0,
        },
        generateIdempotencyKey('cust'),
        `Quick add customer: ${qaName.trim()}`
      );
      if (typeof newId === 'string' && newId) {
        setAccountId(newId);
      }
      setQaName('');
      setQaPhone('');
      setQaGuarantor('');
      setShowQuickAdd(false);
      setShowCustomerModal(false);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Could not add customer.', 'error');
    } finally {
      setQaBusy(false);
    }
  }

  async function handleHoldOrResume() {
    if (!user) {
      onOpenPin();
      return;
    }
    if (cart.length) {
      await onHoldOrder({ accountId: party.id, policy: policyCode, billMode, items: cart });
      setCart([]);
      setSelectedRow(-1);
      onNotify('Order held.');
    } else if (heldOrders.length) {
      const latest = heldOrders[0];
      setAccountId(latest.accountId);
      setPolicyCode(latest.policy);
      setBillMode(latest.billMode);
      setCart(latest.items);
      await onResumeOrder(latest.id);
      onNotify('Held order resumed.');
    } else {
      onNotify('No held orders.', 'info');
    }
  }

  const customerList = useMemo(() => {
    const q = customerSearch.trim().toLowerCase();
    return accounts
      .filter((a) =>
        billMode === 'Purchase Return'
          ? accountHasRole(a, 'Supplier')
          : accountHasRole(a, 'Customer')
      )
      .filter((a) => !q || `${a.name} ${a.area} ${a.code} ${a.phone}`.toLowerCase().includes(q));
  }, [accounts, billMode, customerSearch]);

  return (
    <div className="min-h-[100dvh] md:min-h-0 md:h-full w-full max-w-full flex flex-col bg-slate-100 overflow-x-clip overflow-y-auto md:overflow-hidden">
      {/* Slim POS Header (matches baseline wireframe) */}
      <header className="no-print w-full max-w-full min-w-0 bg-white border-b border-slate-200 px-2.5 sm:px-3 py-1.5 safe-pt flex flex-wrap items-center justify-between gap-2 sm:gap-3 shrink-0">
        <div className="flex items-center gap-1.5 sm:gap-3 min-w-0 flex-1">
          <button
            type="button"
            onClick={onOpenMenu}
            className="px-2.5 sm:px-3 py-1.5 min-h-[36px] rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors"
          >
            <Menu className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">{tr(lang, 'menu')}</span>
          </button>
          {logoDataUrl && (
            <img
              src={logoDataUrl}
              alt="Shop logo"
              className="w-6 h-6 rounded object-contain bg-white border border-slate-200 shrink-0"
            />
          )}
          <GrafinoAgroHeaderBadge compact className="shrink-0 hidden sm:inline-flex" />
          <span className="hidden sm:inline text-xs text-slate-300" aria-hidden="true">|</span>
          <span className="text-xs font-bold text-slate-900 whitespace-nowrap truncate min-w-0">{shopName}</span>
          <span className="hidden md:inline text-xs text-slate-400" aria-hidden="true">·</span>
          <span className="hidden md:inline text-xs font-medium text-emerald-800 font-mono whitespace-nowrap truncate">
            {policyCode}
          </span>
          {billMode !== 'Sales' && (
            <>
              <span className="text-xs text-slate-400" aria-hidden="true">·</span>
              <span className="text-xs font-bold text-rose-700 whitespace-nowrap shrink-0">{billMode}</span>
            </>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-end gap-1.5 sm:gap-2 min-w-0 max-w-full">
          {canUseAi && onOpenAi && (
            <button
              type="button"
              onClick={onOpenAi}
              className="px-2 sm:px-2.5 py-1 min-h-[32px] rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold inline-flex items-center gap-1 whitespace-nowrap shrink-0 transition-colors"
            >
              <MessageSquare className="w-3.5 h-3.5 text-emerald-400" />
              <span className="hidden sm:inline">Grafino 2.0</span>
            </button>
          )}
          <button
            type="button"
            onClick={onToggleLang}
            className="px-2 sm:px-2.5 py-1 min-h-[32px] rounded-lg border border-slate-200 bg-slate-50 hover:bg-slate-100 text-xs font-semibold text-slate-800 whitespace-nowrap shrink-0"
          >
            {lang === 'en' ? 'اردو' : 'EN'}
          </button>
          {cashShift?.shiftStatus === 'CLOSED' && (
            <button
              type="button"
              onClick={() => {
                pendingCheckoutAfterOpenRef.current = false;
                setCashShiftModalMode('reopen');
              }}
              className="px-2 sm:px-2.5 py-1 min-h-[32px] rounded-lg border border-amber-300 bg-amber-50 hover:bg-amber-100 text-amber-900 text-[11px] font-semibold whitespace-nowrap shrink-0"
            >
              Re-Open Day
            </button>
          )}
          <button
            type="button"
            onClick={onOpenPin}
            className={`px-2.5 sm:px-3 py-1 min-h-[32px] rounded-lg text-xs font-semibold inline-flex items-center min-w-0 max-w-[120px] sm:max-w-none transition-colors ${
              user
                ? 'bg-slate-100 hover:bg-slate-200 text-slate-900'
                : 'bg-emerald-700 hover:bg-emerald-800 text-white'
            }`}
          >
            <span className="truncate whitespace-nowrap">
              {user ? `${user.name} (${user.role})` : tr(lang, 'signIn')}
            </span>
          </button>
          {user && onLogout && (
            <button
              type="button"
              onClick={onLogout}
              title="Logout"
              className="px-2 sm:px-2.5 py-1 min-h-[32px] rounded-lg border border-slate-200 bg-white hover:bg-rose-50 hover:border-rose-200 hover:text-rose-700 text-slate-700 text-xs font-semibold inline-flex items-center gap-1 whitespace-nowrap shrink-0 transition-colors"
            >
              <LogOut className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Logout</span>
            </button>
          )}
        </div>
      </header>

      {appStatus && appStatus !== 'Active' && (
        <div
          className={`no-print px-4 py-1.5 text-[11px] font-semibold border-b flex items-center justify-center gap-2 shrink-0 ${
            appStatus === 'Maintenance'
              ? 'bg-rose-50 border-rose-200 text-rose-800'
              : 'bg-amber-50 border-amber-200 text-amber-900'
          }`}
        >
          <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
          <span>
            {appStatus === 'Maintenance'
              ? 'Maintenance mode is active: new changes are temporarily paused. Contact support (03336305066).'
              : 'Read-Only mode is active: viewing and printing are available, new changes are paused.'}
          </span>
        </div>
      )}

      {/* TOP SECTION: Stacked on mobile (< md), 54% split 72%/28% on desktop (md+) */}
      <div className="w-full max-w-full min-w-0 md:h-[54%] md:min-h-0 flex flex-col md:flex-row border-b border-slate-300 bg-white shrink-0 md:shrink">
        <div className="w-full max-w-full min-w-0 flex flex-col md:flex-[72] md:border-r border-b md:border-b-0 border-slate-200 min-h-0">
          {/* Search + Unit/Carton Toggle */}
          <div className="w-full min-w-0 p-2 border-b border-slate-200 bg-slate-50 flex flex-wrap items-center gap-2 shrink-0">
            <div className="relative w-full sm:w-auto sm:flex-1 min-w-0">
              <Search className="w-4 h-4 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                ref={searchInputRef}
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={tr(lang, 'searchPh')}
                className="w-full min-w-0 bg-white pl-8 pr-3 py-2 sm:py-1.5 rounded-lg border border-slate-300 text-xs focus:outline-none focus:border-emerald-600 focus:ring-1 focus:ring-emerald-600"
              />
            </div>
            <div className="grid grid-cols-2 sm:flex w-full sm:w-auto bg-slate-200/80 p-0.5 rounded-lg text-[11px] font-semibold shrink-0">
              <button
                type="button"
                onClick={() => setUnitMode('unit')}
                className={`px-2.5 py-1.5 sm:py-1 rounded-md transition-colors whitespace-nowrap ${
                  unitMode === 'unit' ? 'bg-emerald-700 text-white' : 'text-slate-700 hover:text-slate-900'
                }`}
              >
                {tr(lang, 'unit')} (pcs)
              </button>
              <button
                type="button"
                onClick={() => setUnitMode('carton')}
                className={`px-2.5 py-1.5 sm:py-1 rounded-md transition-colors whitespace-nowrap ${
                  unitMode === 'carton' ? 'bg-emerald-700 text-white' : 'text-slate-700 hover:text-slate-900'
                }`}
              >
                {tr(lang, 'carton')} (ctn)
              </button>
            </div>
          </div>

          {/* Selected Customer Balance & Credit Limit Strip */}
          {!party.isSystem ? (
            <div
              className={`px-3 py-1.5 border-b flex items-center justify-between gap-2 text-[11px] shrink-0 ${
                partyBalance > 0
                  ? 'bg-amber-50 border-amber-200 text-amber-900'
                  : 'bg-emerald-50/70 border-emerald-200 text-emerald-900'
              }`}
            >
              <span className="font-semibold truncate tabular-nums">
                {party.name}:{' '}
                {partyBalance > 0
                  ? `Udhar Rs. ${fmt(partyBalance)} (بنام)`
                  : partyBalance < 0
                  ? `Advance Rs. ${fmt(Math.abs(partyBalance))} (جمع)`
                  : 'Clear Rs. 0'}
                {' · '}Limit: Rs. {fmt(party.limitAmount)}
              </span>
              {partyBalance > 0 && (
                <button
                  type="button"
                  onClick={() =>
                    onWhatsApp(
                      party.phone,
                      `Assalam-o-Alaikum ${party.name},\n${shopName} credit reminder: Pending Udhar Rs. ${fmt(partyBalance)}.`,
                      'Manual WhatsApp Reminder'
                    )
                  }
                  className="px-2.5 py-1 rounded-md bg-emerald-700 hover:bg-emerald-800 text-white font-semibold flex items-center gap-1 whitespace-nowrap shrink-0"
                >
                  <MessageCircle className="w-3 h-3" />
                  <span>{tr(lang, 'waOneClick')}</span>
                </button>
              )}
            </div>
          ) : null}

          {/* Editable Cart Table (inner-only horizontal scroll) */}
          <div className="w-full min-w-0 flex-1 max-h-[42vh] md:max-h-none overflow-y-auto min-h-[140px] md:min-h-0 overscroll-contain flex flex-col">
            <div className="overflow-x-auto w-full min-w-0">
              <table className="w-full min-w-[390px] md:min-w-0 text-xs">
                <thead className="bg-emerald-800 text-white sticky top-0 text-[10px] sm:text-[11px] z-10">
                  <tr>
                    <th className="px-1.5 sm:px-2.5 py-1.5 text-left font-semibold whitespace-nowrap">
                      <span className="sm:hidden">Item / Batch</span>
                      <span className="hidden sm:inline">{tr(lang, 'itemHeader')}</span>
                    </th>
                    <th className="px-1 sm:px-2 py-1.5 text-center font-semibold whitespace-nowrap">{tr(lang, 'qtyHeader')}</th>
                    <th className="px-1 sm:px-2 py-1.5 text-right font-semibold whitespace-nowrap">
                      <span className="sm:hidden">Price</span>
                      <span className="hidden sm:inline">{tr(lang, 'rateHeader')}</span>
                    </th>
                    <th className="px-1 sm:px-2 py-1.5 text-right font-semibold whitespace-nowrap">
                      <div className="inline-flex items-center gap-1">
                        <span>Disc</span>
                        <div className="inline-flex rounded bg-emerald-950/60 p-0.5 text-[9px] font-bold">
                          <button
                            type="button"
                            onClick={() => handleToggleDiscMode('fixed')}
                            title="Fixed Amount (PKR)"
                            className={`px-1 py-0.2 rounded transition-colors ${
                              discMode === 'fixed' ? 'bg-white text-emerald-900' : 'text-emerald-100 hover:text-white'
                            }`}
                          >
                            Rs.
                          </button>
                          <button
                            type="button"
                            onClick={() => handleToggleDiscMode('percent')}
                            title="Percentage (%)"
                            className={`px-1 py-0.2 rounded transition-colors ${
                              discMode === 'percent' ? 'bg-white text-emerald-900' : 'text-emerald-100 hover:text-white'
                            }`}
                          >
                            %
                          </button>
                        </div>
                      </div>
                    </th>
                    <th className="px-1.5 sm:px-2.5 py-1.5 text-right font-semibold whitespace-nowrap">{tr(lang, 'amountHeader')}</th>
                    <th className="px-1 sm:px-1.5 py-1.5 w-7 sm:w-8" />
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {cart.length ? (
                  cart.map((it, idx) => {
                    const lastHint = !party.isSystem ? lastPrices[it.productId] : undefined;
                    return (
                      <tr
                        key={`${it.productId}-${it.batchId}-${idx}`}
                        onClick={() => setSelectedRow(idx)}
                        className={idx === selectedRow ? 'bg-emerald-50/80' : 'hover:bg-slate-50'}
                      >
                        <td className="px-1.5 sm:px-2.5 py-1.5">
                          <div className="font-semibold text-slate-900">
                            {it.name}{' '}
                            <span className="text-[10px] font-normal text-slate-500">({it.pack})</span>
                          </div>
                          <div
                            className={`text-[10px] font-mono ${
                              it.expiry && daysLeft(workingDate, it.expiry) <= 45
                                ? 'text-amber-700 font-semibold'
                                : 'text-emerald-800'
                            }`}
                          >
                            FEFO: {it.batchNo} · Exp {it.expiry}
                            {it.expiry && daysLeft(workingDate, it.expiry) <= 45
                              ? ` (${daysLeft(workingDate, it.expiry)}d left!)`
                              : ''}
                          </div>
                        </td>
                        <td className="px-1 sm:px-2 py-1.5 text-center whitespace-nowrap">
                          <div className="inline-flex items-center gap-0.5 sm:gap-1">
                            <input
                              type="number"
                              min={1}
                              value={it.packQty}
                              onChange={(e) => {
                                const nextPack = Math.max(1, Number(e.target.value || 1));
                                updateCartItem(idx, { packQty: nextPack });
                              }}
                              aria-label={`Quantity for ${it.name}`}
                              className="w-10 sm:w-12 px-1 py-0.5 border border-slate-300 rounded text-center font-semibold tabular-nums bg-white"
                            />
                            <select
                              value={it.unitMode}
                              aria-label={`Unit mode for ${it.name}`}
                              onChange={(e) => {
                                const nextMode = e.target.value as 'unit' | 'carton';
                                updateCartItem(idx, { unitMode: nextMode });
                              }}
                              className="px-0.5 sm:px-1 py-0.5 border border-slate-300 rounded text-[10px] font-semibold bg-white text-slate-700"
                            >
                              <option value="unit">pcs</option>
                              <option value="carton">ctn</option>
                            </select>
                          </div>
                          {it.unitMode === 'carton' && (
                            <div className="text-[9px] text-slate-500 tabular-nums mt-0.5">
                              = {it.qty} pcs
                            </div>
                          )}
                        </td>
                        <td className="px-1 sm:px-2 py-1.5 text-right">
                          <input
                            type="number"
                            min={0}
                            value={it.rate}
                            onChange={(e) =>
                              updateCartItem(idx, { rate: Math.max(0, Number(e.target.value || 0)) })
                            }
                            aria-label={`Editable sale price for ${it.name}`}
                            className="w-16 sm:w-20 px-1 sm:px-1.5 py-0.5 border border-emerald-500 bg-emerald-50/50 rounded text-right font-bold tabular-nums focus:outline-none focus:ring-1 focus:ring-emerald-600"
                          />
                          {lastHint && (
                            <div
                              title={`Last sold on ${lastHint.date} (${lastHint.voucherNo})`}
                              className="text-[9px] text-indigo-700 font-medium tabular-nums mt-0.5 whitespace-nowrap"
                            >
                              Last: Rs. {fmt(lastHint.rate)}
                            </div>
                          )}
                        </td>
                        <td className="px-1 sm:px-2 py-1.5 text-right whitespace-nowrap">
                          {discMode === 'fixed' ? (
                            <div className="inline-flex items-center gap-0.5">
                              <span className="text-[9px] text-slate-500">Rs.</span>
                              <input
                                type="number"
                                min={0}
                                max={round2(it.qty * Number(it.rate || 0))}
                                step="0.01"
                                value={it.discAmount ?? 0}
                                onChange={(e) => {
                                  const gross = round2(it.qty * Number(it.rate || 0));
                                  updateCartItem(idx, {
                                    discMode: 'fixed',
                                    discAmount: Math.min(gross, Math.max(0, Number(e.target.value || 0))),
                                  });
                                }}
                                aria-label={`Discount PKR for ${it.name}`}
                                className="w-12 sm:w-16 px-1 py-0.5 border border-slate-300 rounded text-right tabular-nums bg-white"
                              />
                            </div>
                          ) : (
                            <div className="inline-flex items-center gap-0.5">
                              <input
                                type="number"
                                min={0}
                                max={100}
                                step="0.01"
                                value={it.discPct}
                                onChange={(e) =>
                                  updateCartItem(idx, {
                                    discMode: 'percent',
                                    discPct: Math.min(100, Math.max(0, Number(e.target.value || 0))),
                                  })
                                }
                                aria-label={`Discount percent for ${it.name}`}
                                className="w-10 sm:w-12 px-1 py-0.5 border border-slate-300 rounded text-right tabular-nums bg-white"
                              />
                              <span className="text-[9px] text-slate-500">%</span>
                            </div>
                          )}
                        </td>
                        <td className="px-1.5 sm:px-2.5 py-1.5 text-right font-bold text-slate-900 tabular-nums whitespace-nowrap">
                          Rs. {fmt(it.amount)}
                        </td>
                        <td className="px-1 sm:px-1.5 py-1.5 text-center">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setCart((prev) => prev.filter((_, i) => i !== idx));
                            }}
                            aria-label={`Remove ${it.name}`}
                            className="text-rose-600 hover:bg-rose-50 p-1 rounded"
                          >
                            <X className="w-3.5 h-3.5" />
                          </button>
                        </td>
                      </tr>
                    );
                  })
                  ) : null}
                </tbody>
              </table>
            </div>
            {!cart.length && (
              <div
                className={`flex-1 flex items-center justify-center px-4 py-8 text-center text-slate-400 text-xs ${
                  lang === 'ur' ? 'urdu-font' : ''
                }`}
              >
                {tr(lang, 'cartEmpty')}
              </div>
            )}
          </div>

          {/* Cart Totals Footer */}
          <div className="px-3 py-2 bg-slate-50 border-t border-slate-200 flex flex-wrap items-center justify-between gap-2 text-xs shrink-0">
            <div className="flex items-center gap-2 min-w-0">
              <span className="font-semibold text-slate-800 truncate">{party.name}</span>
              <button
                type="button"
                onClick={handleHoldOrResume}
                className="px-2.5 py-1 rounded-md bg-white border border-slate-300 hover:bg-slate-100 text-[11px] font-semibold text-slate-700 whitespace-nowrap"
              >
                {tr(lang, 'hold')} ({heldOrders.length})
              </button>
              <button
                type="button"
                onClick={() =>
                  setBillMode((m) => (m === 'Sales Return' ? 'Sales' : 'Sales Return'))
                }
                className={`px-2.5 py-1 rounded-md border text-[11px] font-semibold whitespace-nowrap ${
                  billMode === 'Sales Return'
                    ? 'bg-rose-700 border-rose-700 text-white'
                    : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-100'
                }`}
              >
                {tr(lang, 'returnBtn')}
              </button>
            </div>
            <div className="flex items-center gap-4 tabular-nums">
              <span className="text-slate-600">
                {tr(lang, 'subtotal')}: <strong className="text-slate-900">Rs. {fmt(subtotal)}</strong>
              </span>
              <span className="text-emerald-800">
                {tr(lang, 'discount')}: <strong>Rs. {fmt(discTotal)}</strong>
              </span>
              <span className="text-base font-bold text-slate-900">
                {tr(lang, 'totalAmt')}: Rs. {fmt(grandTotal)}
              </span>
            </div>
          </div>
        </div>

        {/* Right 2x3 Action Grid on desktop, compact 3x2 reachable bar on mobile */}
        <div className="p-2 bg-slate-50 grid grid-cols-3 grid-rows-2 md:flex-[28] md:grid-cols-2 md:grid-rows-3 gap-1.5 sm:gap-2 min-w-0">
          <button
            type="button"
            onClick={() => searchInputRef.current?.focus()}
            className="min-h-[52px] md:min-h-0 py-1.5 px-1 rounded-xl bg-white border border-slate-300 hover:border-emerald-600 hover:bg-emerald-50/30 flex flex-col items-center justify-center font-bold text-slate-800 transition-colors"
          >
            <Search className="w-4 h-4 sm:w-5 sm:h-5 text-emerald-700 mb-0.5 sm:mb-1" />
            <span className="text-[11px] sm:text-xs whitespace-nowrap">{tr(lang, 'searchBtn')} (F3)</span>
          </button>
          <button
            type="button"
            onClick={() => {
              if (!cart.length) {
                onNotify('Cart is empty', 'warning');
                return;
              }
              setBulkDiscMode(discMode);
              setBulkDisc(discMode === 'fixed' ? (discTotal > 0 ? String(discTotal) : '') : '');
              setShowDiscModal(true);
            }}
            className="min-h-[52px] md:min-h-0 py-1.5 px-1 rounded-xl bg-white border border-slate-300 hover:border-emerald-600 hover:bg-emerald-50/30 flex flex-col items-center justify-center font-bold text-slate-800 transition-colors"
          >
            <span className="text-base sm:text-lg leading-none text-emerald-700 mb-0.5 sm:mb-1">
              {discMode === 'fixed' ? 'Rs.' : '%'}
            </span>
            <span className="text-[11px] sm:text-xs whitespace-nowrap">{tr(lang, 'discountBtn')} (F2)</span>
          </button>
          <button
            type="button"
            onClick={() => setShowPolicyModal(true)}
            className="min-h-[52px] md:min-h-0 py-1.5 px-1 rounded-xl bg-white border border-slate-300 hover:border-emerald-600 hover:bg-emerald-50/30 flex flex-col items-center justify-center font-bold text-slate-800 transition-colors"
          >
            <FileCheck className="w-4 h-4 sm:w-5 sm:h-5 text-slate-700 mb-0.5 sm:mb-1" />
            <span className="text-[11px] sm:text-xs whitespace-nowrap">{tr(lang, 'policy')}</span>
          </button>
          <button
            type="button"
            onClick={() => {
              if (!user) {
                onNotify('Sign in with your PIN to load partner accounts.', 'info');
                onOpenPin();
                return;
              }
              setCustomerSearch('');
              setShowCustomerModal(true);
            }}
            className="min-h-[52px] md:min-h-0 py-1.5 px-1 rounded-xl bg-white border border-slate-300 hover:border-emerald-600 hover:bg-emerald-50/30 flex flex-col items-center justify-center font-bold text-slate-800 transition-colors"
          >
            <User className="w-4 h-4 sm:w-5 sm:h-5 text-slate-700 mb-0.5 sm:mb-1" />
            <span className="text-[11px] sm:text-xs whitespace-nowrap">{tr(lang, 'customer')}</span>
          </button>
          <button
            type="button"
            onClick={onOpenUdhar}
            className="min-h-[52px] md:min-h-0 py-1.5 px-1 rounded-xl bg-amber-50 border border-amber-300 hover:bg-amber-100 flex flex-col items-center justify-center font-bold text-amber-900 transition-colors"
          >
            <span className="text-xs sm:text-sm tabular-nums whitespace-nowrap">
              {tr(lang, 'udhar')} {user ? `(${udharCount})` : ''}
            </span>
            <span className="text-[10px] sm:text-[11px] font-medium text-amber-800 whitespace-nowrap">
              {tr(lang, 'creditList')}
            </span>
          </button>
          <button
            type="button"
            onClick={openCheckout}
            className="min-h-[52px] md:min-h-0 py-1.5 px-1 rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white flex flex-col items-center justify-center font-bold transition-colors"
          >
            <span className="text-sm sm:text-base whitespace-nowrap">{tr(lang, 'next')} (F10)</span>
            <span className="text-[10px] sm:text-[11px] font-medium opacity-90 whitespace-nowrap">
              {tr(lang, 'payBtn')}
            </span>
          </button>
        </div>
      </div>

      {/* BOTTOM SECTION (~46% on desktop): Category Pills + Dynamic Store Toggle + Responsive Product Grid */}
      <div className="w-full max-w-full min-w-0 flex-1 md:flex-none md:h-[46%] md:min-h-0 flex flex-col bg-slate-100 p-2 gap-2">
        <div className="w-full max-w-full min-w-0 bg-white rounded-xl border border-slate-200 px-2.5 sm:px-3 py-1.5 flex flex-col sm:flex-row sm:items-center justify-between gap-1.5 sm:gap-2 shrink-0">
          <div className="flex items-center gap-1.5 overflow-x-auto whitespace-nowrap flex-nowrap w-full sm:w-auto min-w-0 max-w-full pb-0.5 sm:pb-0">
            <span className="text-xs font-bold text-slate-700 mr-1 whitespace-nowrap shrink-0">
              {tr(lang, 'allCat')}
            </span>
            {orderedCats.map((c) => (
              <button
                key={c}
                type="button"
                onClick={() => setCat(c)}
                className={`px-2.5 py-1.5 sm:py-1 rounded-lg text-xs font-semibold shrink-0 whitespace-nowrap transition-colors ${
                  cat === c
                    ? 'bg-emerald-700 text-white'
                    : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                }`}
              >
                {c}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-1 w-full sm:w-auto min-w-0 max-w-full shrink-0 overflow-x-auto whitespace-nowrap flex-nowrap pb-0.5 sm:pb-0">
            <span className="text-xs font-bold text-slate-700 mr-1 whitespace-nowrap shrink-0">
              {tr(lang, 'store')}
            </span>
            {activeStores.map((st) => (
              <button
                key={st.id}
                type="button"
                onClick={() => setStoreView(st.name)}
                className={`px-2.5 py-1.5 sm:py-1 rounded-lg text-xs font-bold whitespace-nowrap shrink-0 transition-colors ${
                  storeView === st.name
                    ? 'bg-slate-900 text-white'
                    : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                }`}
              >
                {st.name}
              </button>
            ))}
            <button
              type="button"
              onClick={() => setStoreView('Total')}
              className={`px-2.5 py-1.5 sm:py-1 rounded-lg text-xs font-bold whitespace-nowrap shrink-0 transition-colors ${
                storeView === 'Total'
                  ? 'bg-slate-900 text-white'
                  : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
              }`}
            >
              {tr(lang, 'total')}
            </button>
          </div>
        </div>

        <div className="w-full min-w-0 flex-1 md:overflow-y-auto grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2 content-start min-h-0">
          {filteredProducts.map((p) => {
            const storeFilter: StoreLocation | null = storeView === 'Total' ? null : storeView;
            const qty = getValidStock(batches, workingDate, p.id, storeFilter);
            const fefo = getFefoBatch(batches, workingDate, p.id, storeFilter);
            const expDays = fefo ? daysLeft(workingDate, fefo.expiry) : null;
            const expiringSoon = expDays !== null && expDays >= 0 && expDays <= 45;
            const isOut = qty <= 0;
            const isLow = qty > 0 && qty <= p.minStock;
            return (
              <button
                key={p.id}
                type="button"
                onClick={() => addProductToCart(p)}
                className={`bg-white rounded-xl border p-2.5 text-left flex flex-col justify-between min-h-[96px] transition-colors ${
                  isOut
                    ? 'border-rose-200 opacity-75 hover:border-rose-400'
                    : expiringSoon
                    ? 'border-amber-400 hover:border-amber-600'
                    : isLow
                    ? 'border-amber-300 hover:border-amber-500'
                    : 'border-slate-200 hover:border-emerald-600'
                }`}
              >
                <div>
                  <div className="text-xs font-bold text-slate-900 leading-tight">{p.name}</div>
                  <div className="text-[11px] text-slate-500 mt-1">
                    {p.category} · {p.pack}
                  </div>
                  {expiringSoon && (
                    <div className="text-[10px] font-semibold text-amber-700 mt-1 flex items-center gap-1">
                      <AlertTriangle className="w-3 h-3 shrink-0" />
                      <span>Exp {expDays}d ({fefo?.batchNo})</span>
                    </div>
                  )}
                </div>
                <div className="flex items-end justify-between gap-1 pt-2 mt-1 border-t border-slate-100">
                  <span className="text-xs font-bold text-emerald-800 tabular-nums whitespace-nowrap">
                    Rs. {fmt(p.salePrice)}
                  </span>
                  <span
                    className={`text-[11px] font-semibold tabular-nums whitespace-nowrap ${
                      isOut ? 'text-rose-700' : isLow ? 'text-amber-700' : 'text-slate-600'
                    }`}
                  >
                    {isOut ? 'Out' : `${qty} pcs`}
                  </span>
                </div>
              </button>
            );
          })}
          {!filteredProducts.length && (
            <div className="col-span-full py-8 text-center text-xs text-slate-500">
              No products match your search or category filter.
            </div>
          )}
        </div>
      </div>

      {/* Multi-Batch Overflow / Split Prompt Modal */}
      <Modal
        open={Boolean(overflowPrompt)}
        title="Multi-Batch / Store Overflow Split"
        onClose={() => setOverflowPrompt(null)}
        maxWidthClass="max-w-md"
        footer={
          <>
            <button
              type="button"
              onClick={() => setOverflowPrompt(null)}
              className="px-3.5 py-1.5 rounded-lg border border-slate-200 bg-white text-xs font-medium"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={applyOverflowSplit}
              className="px-4 py-1.5 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold"
            >
              Split Across Valid Batches
            </button>
          </>
        }
      >
        {overflowPrompt && (
          <div className="space-y-3 text-xs">
            <p className="text-slate-700">
              The selected store/batch does not have enough stock for{' '}
              <strong>+{overflowPrompt.requestedUnits} pcs</strong> of{' '}
              <strong>{overflowPrompt.product.name}</strong>. Confirm splitting across these earliest
              valid non-expired FEFO batches:
            </p>
            <div className="rounded-lg border border-slate-200 divide-y divide-slate-100">
              {overflowPrompt.plan.map((item) => (
                <div key={item.batch.id} className="px-3 py-2 flex items-center justify-between">
                  <div>
                    <div className="font-mono font-semibold text-slate-900">
                      {item.batch.batchNo} ({item.batch.store})
                    </div>
                    <div className="text-[11px] text-slate-500">Exp: {item.batch.expiry}</div>
                  </div>
                  <span className="font-bold text-emerald-800 tabular-nums">+{item.takeQty} pcs</span>
                </div>
              ))}
            </div>
          </div>
        )}
      </Modal>

      {/* Discount Modal (Fixed Amount PKR default, optional % switch) */}
      <Modal
        open={showDiscModal}
        title={bulkDiscMode === 'fixed' ? 'Apply Cart Discount (PKR)' : 'Apply Cart Discount (%)'}
        onClose={() => setShowDiscModal(false)}
        maxWidthClass="max-w-sm"
        footer={
          <>
            <button
              type="button"
              onClick={() => setShowDiscModal(false)}
              className="px-3.5 py-1.5 rounded-lg border border-slate-200 bg-white text-xs font-medium"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={applyBulkDiscount}
              className="px-4 py-1.5 rounded-lg bg-emerald-700 text-white text-xs font-semibold hover:bg-emerald-800"
            >
              Apply
            </button>
          </>
        }
      >
        <div className="space-y-3 text-xs">
          <div className="grid grid-cols-2 gap-1.5 p-1 bg-slate-100 rounded-lg font-semibold">
            <button
              type="button"
              onClick={() => {
                setBulkDiscMode('fixed');
                setBulkDisc(discTotal > 0 ? String(discTotal) : '');
              }}
              className={`py-1.5 rounded-md transition-colors ${
                bulkDiscMode === 'fixed' ? 'bg-emerald-700 text-white' : 'text-slate-700 hover:text-slate-900'
              }`}
            >
              Fixed Amount (PKR)
            </button>
            <button
              type="button"
              onClick={() => {
                setBulkDiscMode('percent');
                setBulkDisc('');
              }}
              className={`py-1.5 rounded-md transition-colors ${
                bulkDiscMode === 'percent' ? 'bg-emerald-700 text-white' : 'text-slate-700 hover:text-slate-900'
              }`}
            >
              Percentage (%)
            </button>
          </div>
          <div>
            <label htmlFor="bulk-disc-inp" className="block font-semibold text-slate-800 mb-1.5">
              {bulkDiscMode === 'fixed'
                ? `Fixed Discount Amount (Rs. 0–${fmt(subtotal)})`
                : 'Discount Percentage (0–100%)'}
            </label>
            <input
              id="bulk-disc-inp"
              type="number"
              min={0}
              max={bulkDiscMode === 'fixed' ? subtotal : 100}
              step="0.01"
              autoFocus
              value={bulkDisc}
              onChange={(e) => setBulkDisc(e.target.value)}
              placeholder={bulkDiscMode === 'fixed' ? 'e.g. 250' : 'e.g. 5'}
              className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm tabular-nums"
            />
          </div>
          <div className="p-2.5 rounded-lg bg-slate-50 border border-slate-200 space-y-1 tabular-nums text-[11px]">
            <div className="flex justify-between">
              <span className="text-slate-600">Subtotal:</span>
              <span className="font-semibold">Rs. {fmt(subtotal)}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-slate-600">Discount:</span>
              <span className="font-bold text-emerald-800">
                Rs.{' '}
                {fmt(
                  bulkDiscMode === 'fixed'
                    ? round2(Math.min(subtotal, Math.max(0, Number(bulkDisc || 0))))
                    : round2((subtotal * Math.min(100, Math.max(0, Number(bulkDisc || 0)))) / 100)
                )}
              </span>
            </div>
            <div className="flex justify-between pt-1 border-t border-slate-200 font-bold text-slate-900">
              <span>New Grand Total:</span>
              <span>
                Rs.{' '}
                {fmt(
                  round2(
                    Math.max(
                      0,
                      subtotal -
                        (bulkDiscMode === 'fixed'
                          ? round2(Math.min(subtotal, Math.max(0, Number(bulkDisc || 0))))
                          : round2((subtotal * Math.min(100, Math.max(0, Number(bulkDisc || 0)))) / 100))
                    )
                  )
                )}
              </span>
            </div>
          </div>
        </div>
      </Modal>

      {/* Policy Modal */}
      <Modal
        open={showPolicyModal}
        title="Select Trade Policy"
        onClose={() => setShowPolicyModal(false)}
        maxWidthClass="max-w-md"
      >
        <div className="space-y-2">
          {policies.map((pol) => (
            <button
              key={pol.code}
              type="button"
              onClick={() => {
                setPolicyCode(pol.code);
                setShowPolicyModal(false);
              }}
              className={`w-full p-3 rounded-lg border text-left transition-colors ${
                pol.code === policyCode
                  ? 'border-emerald-600 bg-emerald-50'
                  : 'border-slate-200 hover:bg-slate-50'
              }`}
            >
              <div className="font-bold text-slate-900 font-mono text-xs">{pol.code}</div>
              <div className="text-[11px] text-slate-600 mt-0.5">
                {pol.name} · {pol.type} · Default Disc {pol.disc}%
              </div>
            </button>
          ))}
        </div>
      </Modal>

      {/* Customer Selector + Quick Add Customer */}
      <Modal
        open={showCustomerModal}
        title={billMode === 'Purchase Return' ? 'Select Supplier' : 'Select Customer'}
        onClose={() => setShowCustomerModal(false)}
        maxWidthClass="max-w-lg"
      >
        <div className="flex items-center gap-2 mb-3">
          <input
            type="text"
            value={customerSearch}
            onChange={(e) => setCustomerSearch(e.target.value)}
            placeholder="Filter by name, area, phone, or code..."
            autoFocus
            className="flex-1 px-3 py-2 border border-slate-300 rounded-lg text-xs"
          />
          {billMode !== 'Purchase Return' && onQuickCreateCustomer && (
            <button
              type="button"
              onClick={() => setShowQuickAdd(true)}
              className="px-3 py-2 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold inline-flex items-center gap-1 whitespace-nowrap"
            >
              <UserPlus className="w-3.5 h-3.5" />
              <span>Quick Add</span>
            </button>
          )}
        </div>
        <div className="space-y-1.5 max-h-80 overflow-y-auto">
          {customerList.map((a) => {
            const bal = a.isSystem ? 0 : Number(a.balance || 0);
            return (
              <button
                key={a.id}
                type="button"
                onClick={() => {
                  setAccountId(a.id);
                  setShowCustomerModal(false);
                }}
                className={`w-full p-2.5 rounded-lg border text-left flex items-center justify-between gap-3 transition-colors ${
                  a.id === accountId ? 'border-emerald-600 bg-emerald-50' : 'border-slate-200 hover:bg-slate-50'
                }`}
              >
                <div className="min-w-0">
                  <div className="font-semibold text-slate-900 truncate">
                    {a.name}
                    {a.isSystem && <span className="ml-1.5 text-[10px] text-slate-500 font-normal">(Walk-in)</span>}
                  </div>
                  <div className="text-[11px] text-slate-500 truncate">
                    {a.area} · {a.code}
                    {a.limitAmount > 0 ? ` · Limit: Rs. ${fmt(a.limitAmount)}` : ''}
                  </div>
                </div>
                <div className="text-right shrink-0 tabular-nums">
                  <div className={`font-bold text-xs ${bal > 0 ? 'text-amber-800' : 'text-slate-900'}`}>
                    Rs. {fmt(Math.abs(bal))}
                  </div>
                  {!a.isSystem && (
                    <div className="text-[10px] text-slate-500">
                      {Math.round(bal) === 0 ? 'Settled' : bal > 0 ? 'Dr / بنام' : 'Cr / جمع'}
                    </div>
                  )}
                </div>
              </button>
            );
          })}
        </div>
      </Modal>

      {/* Quick Add Customer Modal */}
      <Modal
        open={showQuickAdd}
        title="Quick Add Customer"
        onClose={() => setShowQuickAdd(false)}
        maxWidthClass="max-w-sm"
        footer={
          <>
            <button
              type="button"
              onClick={() => setShowQuickAdd(false)}
              className="px-3.5 py-1.5 rounded-lg border border-slate-200 text-xs"
            >
              Cancel
            </button>
            <button
              type="submit"
              form="pos-quick-cust-form"
              disabled={qaBusy}
              className="px-4 py-1.5 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold disabled:opacity-60"
            >
              {qaBusy ? 'Saving...' : 'Create & Select'}
            </button>
          </>
        }
      >
        <form id="pos-quick-cust-form" onSubmit={handleQuickAddCustomerSubmit} className="space-y-3">
          <div>
            <label className="block text-[11px] font-semibold text-slate-700 mb-1">Customer Name</label>
            <input
              required
              autoFocus
              value={qaName}
              onChange={(e) => setQaName(e.target.value)}
              placeholder="e.g. Muhammad Iqbal"
              className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs"
            />
          </div>
          <div>
            <label className="block text-[11px] font-semibold text-slate-700 mb-1">Phone / WhatsApp</label>
            <input
              value={qaPhone}
              onChange={(e) => setQaPhone(e.target.value)}
              placeholder="e.g. 923001234567"
              className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs"
            />
          </div>
          <div>
            <label className="block text-[11px] font-semibold text-slate-700 mb-1">City / Area</label>
            <select
              value={qaArea}
              onChange={(e) => setQaArea(e.target.value)}
              className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs bg-white"
            >
              {areas.map((a) => (
                <option key={a} value={a}>{a}</option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-[11px] font-semibold text-slate-700 mb-1">Guarantor / C/o (optional)</label>
            <input
              value={qaGuarantor}
              onChange={(e) => setQaGuarantor(e.target.value)}
              placeholder="Reference person"
              className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs"
            />
          </div>
          <p className="text-[10px] text-slate-500">
            Quick-added customers start with Rs. 0 credit limit. Owner/Manager can raise credit limit in Accounts &amp; Policies.
          </p>
        </form>
      </Modal>

      {/* Checkout / Payment Modal */}
      <Modal
        open={showCheckoutModal}
        title={`Checkout / ${billMode}`}
        onClose={() => setShowCheckoutModal(false)}
        maxWidthClass="max-w-lg"
        footer={
          <>
            <button
              type="button"
              onClick={() => setShowCheckoutModal(false)}
              className="px-4 py-2 rounded-lg border border-slate-200 bg-white text-xs font-medium"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={chkBusy}
              onClick={handleCheckoutSave}
              className="px-4 py-2 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold disabled:opacity-60"
            >
              {chkBusy ? 'Saving...' : 'Save Bill & WhatsApp'}
            </button>
          </>
        }
      >
        <div className="space-y-4">
          <div className="p-3 rounded-lg bg-slate-50 border border-slate-200 flex items-center justify-between">
            <div>
              <div className="text-[11px] text-slate-500">Party</div>
              <div className="text-xs font-bold text-slate-900">{party.name}</div>
            </div>
            <div className="text-right">
              <div className="text-[11px] text-slate-500">Bill Total</div>
              <div className="text-base font-bold text-emerald-800 tabular-nums">
                Rs. {fmt(grandTotal)}
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                Payment Mode
              </label>
              <select
                value={chkMode}
                onChange={(e) => {
                  const m = e.target.value as typeof chkMode;
                  setChkMode(m);
                  if (m === 'Udhar') setChkCash('0');
                  else if (m === 'Cash' || m === 'Online Banking') setChkCash(String(Math.round(grandTotal)));
                }}
                className="w-full px-2.5 py-2 border border-slate-300 rounded-lg text-xs bg-white"
              >
                <option value="Cash">Cash</option>
                <option value="Online Banking">Online Banking</option>
                <option value="Partial">Partial</option>
                <option value="Udhar">Udhar</option>
              </select>
            </div>

            <div>
              <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                Cash / Bank Received
              </label>
              <input
                type="number"
                min={0}
                value={chkCash}
                onChange={(e) => setChkCash(e.target.value)}
                className="w-full px-2.5 py-2 border border-slate-300 rounded-lg text-xs font-bold tabular-nums"
              />
            </div>

            {chkMode === 'Online Banking' && (
              <div className="sm:col-span-2">
                <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                  Destination Bank Account
                </label>
                <select
                  value={chkBankId}
                  onChange={(e) => setChkBankId(e.target.value)}
                  className="w-full px-2.5 py-2 border border-slate-300 rounded-lg text-xs bg-white"
                >
                  {bankAccounts.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.name} ({b.code})
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div>
              <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                Promise Date
              </label>
              <input
                type="date"
                value={chkPromise}
                onChange={(e) => setChkPromise(e.target.value)}
                className="w-full px-2.5 py-2 border border-slate-300 rounded-lg text-xs"
              />
            </div>

            <div>
              <label className="block text-[11px] font-semibold text-slate-700 mb-1">Remarks</label>
              <input
                type="text"
                value={chkRemarks}
                onChange={(e) => setChkRemarks(e.target.value)}
                placeholder="Optional note or slip #"
                className="w-full px-2.5 py-2 border border-slate-300 rounded-lg text-xs"
              />
            </div>
          </div>

          {billMode === 'Sales' && creditCheckLoading && (
            <div className="text-[11px] text-slate-500">Checking credit limit and overdue status...</div>
          )}

          {billMode === 'Sales' && !creditCheckLoading && creditCheck && (creditCheck.blockedAnonymous || creditCheck.requiresOverride || creditCheck.warnings.length > 0) && (
            <div
              className={`p-3 rounded-lg border text-[11px] space-y-1 ${
                creditCheck.blockedAnonymous || creditCheck.requiresOverride
                  ? 'bg-rose-50 border-rose-200 text-rose-900'
                  : 'bg-amber-50 border-amber-200 text-amber-900'
              }`}
            >
              {creditCheck.blockedAnonymous && (
                <div className="font-semibold">
                  Anonymous Udhar Blocked: Select a verified Customer account for credit sales.
                </div>
              )}
              {creditCheck.requiresOverride && (
                <div className="font-semibold">
                  Supervisor PIN Override Required ({creditCheck.overrideType})
                </div>
              )}
              {creditCheck.reasons.map((r, i) => (
                <div key={`r-${i}`}>{r}</div>
              ))}
              {creditCheck.warnings.map((w, i) => (
                <div key={`w-${i}`} className="flex items-start gap-1">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                  <span>{w}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </Modal>

      <CreditOverrideModal
        open={showOverrideModal}
        partyName={party.name}
        creditCheck={creditCheck}
        roleCards={roleCards}
        onClose={() => setShowOverrideModal(false)}
        onApprove={async (override) => {
          await submitCheckoutInvoice(override);
        }}
      />

      {/* Non-blocking 1-click Save PDF / Reprint bar after Auto-Print */}
      {lastSavedReceipt && !previewOpen && (
        <div className="no-print fixed bottom-3 left-3 z-40 max-w-[calc(100vw-1.5rem)] flex flex-wrap items-center gap-2 bg-slate-900 text-white px-3.5 py-2 rounded-xl shadow-lg text-xs">
          <span className="font-semibold tabular-nums">Last Bill: {lastSavedReceipt.voucherNo}</span>
          <button
            type="button"
            onClick={() => {
              setPreviewReceipt(lastSavedReceipt);
              setPreviewOpen(true);
            }}
            className="px-2.5 py-1 rounded-md bg-slate-700 hover:bg-slate-600 text-white font-semibold"
          >
            Preview / Print
          </button>
          <button
            type="button"
            onClick={async () => {
              if (!silentReceiptRef.current) {
                setPreviewReceipt(lastSavedReceipt);
                setPreviewOpen(true);
                return;
              }
              const res = await saveKisanReceiptPdf({
                receiptHtml: silentReceiptRef.current.outerHTML,
                paperSize: resolvedReceiptSettings.paperSize,
                defaultFileName: `KisanShop-${lastSavedReceipt.voucherNo.replace(/[^a-zA-Z0-9_-]/g, '_')}.pdf`,
                title: `Bill ${lastSavedReceipt.voucherNo}`,
              });
              if (res.ok && !res.canceled) {
                onNotify(res.filePath ? `Saved PDF: ${res.filePath}` : 'Choose "Save as PDF" in the print dialog.');
              } else if (!res.canceled) {
                onNotify(res.error || 'Could not save PDF.', 'error');
              }
            }}
            className="px-2.5 py-1 rounded-md bg-emerald-700 hover:bg-emerald-600 text-white font-semibold"
          >
            Save PDF
          </button>
          <button
            type="button"
            onClick={() => setLastSavedReceipt(null)}
            aria-label="Dismiss last bill bar"
            className="p-0.5 text-slate-400 hover:text-white"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Offscreen Kisan Shop Receipt host for silent Auto-Print & 1-click Save PDF */}
      {(pendingAutoPrintReceipt || lastSavedReceipt) && (
        <div
          aria-hidden="true"
          style={{
            position: 'fixed',
            left: '-9999px',
            top: 0,
            width:
              resolvedReceiptSettings.paperSize === '58mm'
                ? '54mm'
                : resolvedReceiptSettings.paperSize === '80mm'
                ? '74mm'
                : resolvedReceiptSettings.paperSize === 'A4'
                ? '194mm'
                : '136mm',
            pointerEvents: 'none',
          }}
        >
          <KisanShopReceipt
            ref={silentReceiptRef}
            receipt={(pendingAutoPrintReceipt || lastSavedReceipt)!}
            settings={resolvedReceiptSettings}
            paperSize={resolvedReceiptSettings.paperSize}
            shopLogoDataUrl={logoDataUrl}
            receiptFooter={receiptFooter}
          />
        </div>
      )}

      {/* Bill Generated / Receipt Preview Modal (when Auto-Print is OFF) */}
      <ReceiptPreviewModal
        open={previewOpen}
        receipt={previewReceipt}
        receiptSettings={resolvedReceiptSettings}
        shopLogoDataUrl={logoDataUrl}
        receiptFooter={receiptFooter}
        onClose={() => setPreviewOpen(false)}
        onNotify={onNotify}
        onWhatsApp={
          previewReceipt?.customerPhone
            ? () => {
                const r = previewReceipt;
                const msg = `${shopName}\n${r.type}: ${r.voucherNo}\nParty: ${r.customerName}\nTotal: Rs. ${fmt(r.grandTotal)}\nPaid: Rs. ${fmt(r.cashReceived)}${r.updatedBalance !== undefined ? `\nBalance: Rs. ${fmt(r.updatedBalance)}` : ''}\n\n${GRAFINO_AGRO_BRAND.sentVia}`;
                onWhatsApp(r.customerPhone, msg, 'WhatsApp Receipt Ready');
              }
            : undefined
        }
      />
      {/* Auto / Skippable Day Open Count & Re-Open Day Modal */}
      <CashShiftModal
        open={cashShiftModalMode !== null}
        mode={cashShiftModalMode || 'open'}
        status={cashShift}
        onSwitchMode={(nextMode) => setCashShiftModalMode(nextMode)}
        onClose={() => {
          const closingMode = cashShiftModalMode;
          const shouldContinueCheckout = pendingCheckoutAfterOpenRef.current;
          pendingCheckoutAfterOpenRef.current = false;
          setCashShiftModalMode(null);
          if (closingMode === 'open' && cashShift?.needsOpenPrompt) {
            submitDayOpen({ skipped: true })
              .then((res) => setCashShift(res.shift))
              .catch(() => {
                setCashShift((prev) =>
                  prev
                    ? { ...prev, openedDate: workingDate, shiftStatus: 'SKIPPED', needsOpenPrompt: false }
                    : prev
                );
              });
          }
          if (closingMode === 'open' && shouldContinueCheckout) {
            proceedOpenCheckout();
          }
        }}
        onUpdated={(next, updatedMode) => {
          const shouldContinueCheckout = pendingCheckoutAfterOpenRef.current;
          pendingCheckoutAfterOpenRef.current = false;
          setCashShift(next);
          setCashShiftModalMode(null);
          if (updatedMode === 'open' && shouldContinueCheckout) {
            proceedOpenCheckout();
          }
        }}
        onNotify={onNotify}
      />
    </div>
  );
}
