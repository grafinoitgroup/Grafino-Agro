import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  Edit3,
  Menu,
  MessageSquare,
  PackagePlus,
  PackageX,
  Plus,
  Power,
  RotateCcw,
  Store as StoreIcon,
  Tag,
  Trash2,
  Truck,
} from 'lucide-react';
import { Modal } from './ui/Modal.tsx';
import {
  createCategory,
  createStore,
  deleteCategory,
  deleteProduct,
  fetchProductDeleteInfo,
  postPurchaseSplit,
  toggleStoreActive,
  updateProduct,
  updateStore,
} from '../lib/api.ts';
import { daysLeft, fmt, generateIdempotencyKey } from '../lib/format.ts';
import type { Account, Batch, Product, ProductDeleteInfo, StockMovement, Store } from '../types/domain.ts';

type InventoryTab = 'stock' | 'purchase' | 'alerts' | 'stores' | 'movements';

interface PurchaseLineDraft {
  id: string;
  productId: string;
  batchNo: string;
  expiry: string;
  unitMode: 'unit' | 'carton';
  rateBasis: 'unit' | 'carton';
  purchaseRate: string;
  splits: Record<string, string>;
}

function safeUnitsPerCarton(prod?: Product): number {
  const n = Math.floor(Number(prod?.unitsPerCarton || 1));
  return Number.isFinite(n) && n > 1 ? n : 1;
}

function computePurchaseLine(line: PurchaseLineDraft, prod?: Product) {
  const upc = safeUnitsPerCarton(prod);
  const canCarton = upc > 1;
  const effectiveMode: 'unit' | 'carton' = line.unitMode === 'carton' && canCarton ? 'carton' : 'unit';
  const effectiveRateBasis: 'unit' | 'carton' =
    effectiveMode === 'carton' && line.rateBasis === 'carton' ? 'carton' : 'unit';
  const rawPackQty = Object.values(line.splits).reduce((s, v) => {
    const n = Number(v || 0);
    return s + (Number.isFinite(n) && n > 0 ? n : 0);
  }, 0);
  const totalUnits = effectiveMode === 'carton' ? rawPackQty * upc : rawPackQty;
  const enteredRateRaw = Number(line.purchaseRate || 0);
  const enteredRate = Number.isFinite(enteredRateRaw) && enteredRateRaw > 0 ? enteredRateRaw : 0;
  const unitRate = effectiveRateBasis === 'carton' ? enteredRate / upc : enteredRate;
  const cartonRate = effectiveRateBasis === 'carton' ? enteredRate : enteredRate * upc;
  const lineTotal =
    effectiveRateBasis === 'carton' ? rawPackQty * enteredRate : totalUnits * enteredRate;
  return {
    upc,
    canCarton,
    effectiveMode,
    effectiveRateBasis,
    rawPackQty,
    totalUnits,
    enteredRate,
    unitRate,
    cartonRate,
    lineTotal,
  };
}

interface InventoryViewProps {
  workingDate: string;
  stores: Store[];
  categories: string[];
  areas: string[];
  accounts: Account[];
  products: Product[];
  batches: Batch[];
  stockMovements: StockMovement[];
  canSeePurchaseRates: boolean;
  initialTab?: InventoryTab;
  onOpenMenu: () => void;
  onBackPos: () => void;
  onOpenAi?: () => void;
  onNotify: (msg: string, tone?: 'success' | 'warning' | 'error' | 'info') => void;
  onRefresh: () => Promise<void>;
  onReturnSupplier: (
    payload: { batchId: string; supplierId?: string; remarks?: string },
    idempotencyKey: string,
    label: string
  ) => Promise<void>;
  onCreateProduct: (
    payload: Record<string, unknown>,
    idempotencyKey: string,
    label: string
  ) => Promise<void>;
  onQuickCreateSupplier: (
    payload: Record<string, unknown>,
    idempotencyKey: string,
    label: string
  ) => Promise<string | void>;
}

function accountHasRole(acc: Account, role: string): boolean {
  if (acc.roles?.length) return acc.roles.includes(role as never);
  if (role === 'Banking') return acc.category === 'Bank';
  return acc.category === role;
}

export function InventoryView({
  workingDate,
  stores,
  categories,
  areas,
  accounts,
  products,
  batches,
  stockMovements,
  canSeePurchaseRates,
  initialTab = 'stock',
  onOpenMenu,
  onBackPos,
  onOpenAi,
  onNotify,
  onRefresh,
  onReturnSupplier,
  onCreateProduct,
  onQuickCreateSupplier,
}: InventoryViewProps) {
  const [tab, setTab] = useState<InventoryTab>(initialTab);
  const [expandedProductIds, setExpandedProductIds] = useState<Record<string, boolean>>({});
  const [searchQ, setSearchQ] = useState('');
  const [busy, setBusy] = useState(false);

  const activeStores = useMemo(() => stores.filter((s) => s.isActive), [stores]);
  const suppliers = useMemo(
    () => accounts.filter((a) => !a.isSystem && accountHasRole(a, 'Supplier')),
    [accounts]
  );
  const banks = useMemo(
    () => accounts.filter((a) => !a.isSystem && (a.category === 'Bank' || accountHasRole(a, 'Banking'))),
    [accounts]
  );
  const cashAccounts = useMemo(
    () => accounts.filter((a) => !a.isSystem && (a.category === 'Cash' || accountHasRole(a, 'Cash'))),
    [accounts]
  );

  // Add / Edit Product Modal
  const [prodModalOpen, setProdModalOpen] = useState(false);
  const [editingProduct, setEditingProduct] = useState<Product | null>(null);
  const [pName, setPName] = useState('');
  const [pCat, setPCat] = useState(categories[0] || '');
  const [pCompany, setPCompany] = useState(suppliers[0]?.name || '');
  const [pPack, setPPack] = useState('Unit');
  const [pUpc, setPUpc] = useState('1');
  const [pSale, setPSale] = useState('');
  const [pPur, setPPur] = useState('');
  const [pMin, setPMin] = useState('10');
  const [pReturnPolicy, setPReturnPolicy] = useState(false);
  const [pOpenQty, setPOpenQty] = useState('0');
  const [pOpenStore, setPOpenStore] = useState(activeStores[0]?.name || 'Shop');
  const [pOpenBatch, setPOpenBatch] = useState('');
  const [pOpenExp, setPOpenExp] = useState('2028-06-30');

  // Category Manager Modal
  const [catModalOpen, setCatModalOpen] = useState(false);
  const [newCatName, setNewCatName] = useState('');

  // Owner-PIN Product Delete Modal
  const [delProdTarget, setDelProdTarget] = useState<ProductDeleteInfo | null>(null);
  const [delProdPin, setDelProdPin] = useState('');
  const [delProdError, setDelProdError] = useState('');
  const [delProdBusy, setDelProdBusy] = useState(false);

  // Quick Add Supplier Modal
  const [supModalOpen, setSupModalOpen] = useState(false);
  const [supName, setSupName] = useState('');
  const [supPhone, setSupPhone] = useState('');
  const [supArea, setSupArea] = useState(areas[0] || '');

  // Purchase / Split Receiving State
  const [purSupplierId, setPurSupplierId] = useState(suppliers[0]?.id || '');
  const [purDate, setPurDate] = useState(workingDate);
  const [purDriverRef, setPurDriverRef] = useState('');
  const [purLabor, setPurLabor] = useState('0');
  const [purFreight, setPurFreight] = useState('0');
  const [purRemarks, setPurRemarks] = useState('');
  const [purPaymentMode, setPurPaymentMode] = useState<'Credit' | 'Cash' | 'Online Banking'>('Credit');
  const [purCounterId, setPurCounterId] = useState('');
  const [purPaidAmt, setPurPaidAmt] = useState('');
  const [purUnitMode, setPurUnitMode] = useState<'unit' | 'carton'>('unit');
  const [purLines, setPurLines] = useState<PurchaseLineDraft[]>(() => [
    {
      id: `pl_${Date.now()}`,
      productId: products[0]?.id || '',
      batchNo: '',
      expiry: '2028-06-30',
      unitMode: 'unit',
      rateBasis: 'unit',
      purchaseRate: products[0]?.purchasePrice !== undefined ? String(products[0].purchasePrice) : '',
      splits: Object.fromEntries(activeStores.map((s) => [s.name, ''])),
    },
  ]);

  // Stores CRUD state
  const [newStoreName, setNewStoreName] = useState('');
  const [newStoreCode, setNewStoreCode] = useState('');
  const [editingStore, setEditingStore] = useState<Store | null>(null);
  const [editStoreName, setEditStoreName] = useState('');
  const [editStoreCode, setEditStoreCode] = useState('');

  const filteredProducts = useMemo(() => {
    const q = searchQ.trim().toLowerCase();
    if (!q) return products;
    return products.filter((p) =>
      `${p.name} ${p.category} ${p.company} ${p.pack}`.toLowerCase().includes(q)
    );
  }, [products, searchQ]);

  const expiryBatches = useMemo(() => {
    const prodMap = new Map(products.map((p) => [p.id, p]));
    return batches
      .filter((b) => b.qty > 0)
      .map((b) => {
        const prod = prodMap.get(b.productId);
        return {
          ...b,
          product: prod,
          days: daysLeft(workingDate, b.expiry),
        };
      })
      .filter((b) => b.days <= 45)
      .sort((a, b) => a.days - b.days);
  }, [batches, products, workingDate]);

  const lowStockProducts = useMemo(
    () =>
      products
        .filter((p) => Number(p.totalQty || 0) <= Number(p.minStock || 0))
        .sort((a, b) => Number(a.totalQty || 0) - Number(b.totalQty || 0)),
    [products]
  );

  const productMap = useMemo(() => new Map(products.map((p) => [p.id, p])), [products]);

  const purchaseTotals = useMemo(() => {
    let goods = 0;
    let totalUnits = 0;
    let totalCartons = 0;
    let allCarton = purLines.length > 0;
    let allUnit = purLines.length > 0;
    for (const line of purLines) {
      const calc = computePurchaseLine(line, productMap.get(line.productId));
      totalUnits += calc.totalUnits;
      if (calc.effectiveMode === 'carton') {
        totalCartons += calc.rawPackQty;
        allUnit = false;
      } else {
        allCarton = false;
      }
      goods += calc.lineTotal;
    }
    const labor = Math.max(0, Number(purLabor || 0));
    const freight = Math.max(0, Number(purFreight || 0));
    const grandTotal = goods + labor + freight;
    const avgLanded = totalUnits > 0 ? grandTotal / totalUnits : 0;
    return {
      goods,
      labor,
      freight,
      grandTotal,
      totalUnits,
      totalCartons,
      avgLanded,
      allCarton,
      allUnit,
    };
  }, [purLines, purLabor, purFreight, productMap]);

  function applyGlobalPurchaseMode(nextMode: 'unit' | 'carton') {
    setPurUnitMode(nextMode);
    setPurLines((prev) =>
      prev.map((l) => {
        const upc = safeUnitsPerCarton(productMap.get(l.productId));
        const targetMode: 'unit' | 'carton' = nextMode === 'carton' && upc > 1 ? 'carton' : 'unit';
        let nextRate = l.purchaseRate;
        let nextRateBasis = l.rateBasis;
        if (targetMode === 'unit' && l.rateBasis === 'carton') {
          const parsed = Number(l.purchaseRate);
          if (l.purchaseRate !== '' && Number.isFinite(parsed) && parsed >= 0) {
            nextRate = String(Math.round((parsed / upc) * 100) / 100);
          }
          nextRateBasis = 'unit';
        }
        return { ...l, unitMode: targetMode, rateBasis: nextRateBasis, purchaseRate: nextRate };
      })
    );
  }

  function switchLineUnitMode(lineId: string, nextMode: 'unit' | 'carton') {
    setPurLines((prev) =>
      prev.map((l) => {
        if (l.id !== lineId) return l;
        const upc = safeUnitsPerCarton(productMap.get(l.productId));
        const targetMode: 'unit' | 'carton' = nextMode === 'carton' && upc > 1 ? 'carton' : 'unit';
        let nextRate = l.purchaseRate;
        let nextRateBasis = l.rateBasis;
        if (targetMode === 'unit' && l.rateBasis === 'carton') {
          const parsed = Number(l.purchaseRate);
          if (l.purchaseRate !== '' && Number.isFinite(parsed) && parsed >= 0) {
            nextRate = String(Math.round((parsed / upc) * 100) / 100);
          }
          nextRateBasis = 'unit';
        }
        return { ...l, unitMode: targetMode, rateBasis: nextRateBasis, purchaseRate: nextRate };
      })
    );
  }

  function switchLineRateBasis(lineId: string, nextBasis: 'unit' | 'carton') {
    setPurLines((prev) =>
      prev.map((l) => {
        if (l.id !== lineId || l.rateBasis === nextBasis) return l;
        const upc = safeUnitsPerCarton(productMap.get(l.productId));
        if (upc <= 1) return { ...l, rateBasis: 'unit' };
        let nextRate = l.purchaseRate;
        const parsed = Number(l.purchaseRate);
        if (l.purchaseRate !== '' && Number.isFinite(parsed) && parsed >= 0) {
          const converted = nextBasis === 'carton' ? parsed * upc : parsed / upc;
          nextRate = String(Math.round(converted * 100) / 100);
        }
        return { ...l, rateBasis: nextBasis, purchaseRate: nextRate };
      })
    );
  }

  function openAddProduct() {
    setEditingProduct(null);
    setPName('');
    setPCat(categories[0] || '');
    setPCompany(suppliers[0]?.name || '');
    setPPack('Unit');
    setPUpc('1');
    setPSale('');
    setPPur('');
    setPMin('10');
    setPReturnPolicy(false);
    setPOpenQty('0');
    setPOpenStore(activeStores[0]?.name || 'Shop');
    setPOpenBatch('');
    setPOpenExp('2028-06-30');
    setProdModalOpen(true);
  }

  function openEditProduct(p: Product) {
    setEditingProduct(p);
    setPName(p.name);
    setPCat(p.category);
    setPCompany(p.company);
    setPPack(p.pack);
    setPUpc(String(p.unitsPerCarton || 1));
    setPSale(String(p.salePrice));
    setPPur(p.purchasePrice !== undefined ? String(p.purchasePrice) : '');
    setPMin(String(p.minStock));
    setPReturnPolicy(Boolean(p.supplierReturnEnabled));
    setProdModalOpen(true);
  }

  async function handleSaveProduct(e: React.FormEvent) {
    e.preventDefault();
    if (!pName.trim()) return;
    setBusy(true);
    try {
      if (editingProduct) {
        await updateProduct(editingProduct.id, {
          name: pName.trim(),
          category: pCat,
          company: pCompany.trim(),
          pack: pPack.trim(),
          unitsPerCarton: Math.max(1, Number(pUpc || 1)),
          salePrice: Number(pSale || 0),
          minStock: Math.max(0, Number(pMin || 0)),
          supplierReturnEnabled: pReturnPolicy,
          ...(canSeePurchaseRates && pPur !== '' ? { purchasePrice: Number(pPur || 0) } : {}),
        });
        await onRefresh();
        onNotify(`Updated product "${pName.trim()}"`);
      } else {
        await onCreateProduct(
          {
            name: pName.trim(),
            category: pCat || categories[0] || 'General',
            company: pCompany.trim(),
            pack: pPack.trim() || 'Unit',
            unitsPerCarton: Math.max(1, Number(pUpc || 1)),
            salePrice: Number(pSale || 0),
            purchasePrice: canSeePurchaseRates ? Number(pPur || 0) : 0,
            minStock: Math.max(0, Number(pMin || 0)),
            supplierReturnEnabled: pReturnPolicy,
            openingQty: Math.max(0, Number(pOpenQty || 0)),
            openingStore: pOpenStore,
            openingBatchNo: pOpenBatch.trim(),
            openingExpiry: pOpenExp,
          },
          generateIdempotencyKey('prod'),
          `Create Product: ${pName.trim()}`
        );
      }
      setProdModalOpen(false);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to save product.', 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteProduct(p: Product) {
    setBusy(true);
    try {
      const info = await fetchProductDeleteInfo(p.id);
      setDelProdTarget(info);
      setDelProdPin('');
      setDelProdError('');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Could not inspect product links.', 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handleConfirmDeleteProduct(e: React.FormEvent) {
    e.preventDefault();
    if (!delProdTarget) return;
    if (!delProdPin.trim()) {
      setDelProdError('Owner PIN is required.');
      return;
    }
    setDelProdBusy(true);
    setDelProdError('');
    try {
      await deleteProduct(delProdTarget.id, delProdPin.trim());
      onNotify(`Deleted product "${delProdTarget.name}"`);
      setDelProdTarget(null);
      setDelProdPin('');
      await onRefresh();
    } catch (err) {
      setDelProdError(err instanceof Error ? err.message : 'Delete failed.');
    } finally {
      setDelProdBusy(false);
    }
  }

  async function handleAddCategory(e: React.FormEvent) {
    e.preventDefault();
    if (!newCatName.trim()) return;
    setBusy(true);
    try {
      await createCategory(newCatName.trim());
      setNewCatName('');
      await onRefresh();
      onNotify(`Category "${newCatName.trim()}" created.`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to add category.', 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteCategory(cat: string) {
    setBusy(true);
    try {
      await deleteCategory(cat);
      await onRefresh();
      onNotify(`Category "${cat}" deleted.`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Delete blocked.', 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handleQuickAddSupplier(e: React.FormEvent) {
    e.preventDefault();
    if (!supName.trim()) return;
    setBusy(true);
    try {
      const createdId = await onQuickCreateSupplier(
        {
          name: supName.trim(),
          category: 'Supplier',
          roles: ['Supplier'],
          area: supArea || areas[0] || 'Haroonabad',
          phone: supPhone.trim(),
        },
        generateIdempotencyKey('sup'),
        `Quick Supplier: ${supName.trim()}`
      );
      if (createdId) setPurSupplierId(createdId);
      setSupName('');
      setSupPhone('');
      setSupModalOpen(false);
      await onRefresh();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to add supplier.', 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handleSubmitPurchase(e: React.FormEvent) {
    e.preventDefault();
    if (!purSupplierId) {
      onNotify('Select a supplier account first.', 'warning');
      return;
    }
    const items = purLines.map((l) => {
      const calc = computePurchaseLine(l, productMap.get(l.productId));
      return {
        productId: l.productId,
        batchNo: l.batchNo.trim(),
        expiry: l.expiry,
        unitMode: calc.effectiveMode,
        rateMode: calc.effectiveRateBasis,
        purchaseRate: calc.enteredRate,
        splits: activeStores.map((st) => {
          const rawVal = Number(l.splits[st.name] || 0);
          const packQty = Number.isFinite(rawVal) && rawVal > 0 ? rawVal : 0;
          const normalizedQty = calc.effectiveMode === 'carton' ? packQty * calc.upc : packQty;
          return {
            store: st.name,
            qty: normalizedQty,
            packQty,
          };
        }),
      };
    });

    const paidAmount =
      purPaymentMode === 'Credit'
        ? 0
        : purPaidAmt !== ''
        ? Math.max(0, Number(purPaidAmt))
        : purchaseTotals.grandTotal;
    const chosenCounter =
      purPaymentMode === 'Credit'
        ? null
        : purCounterId ||
          (purPaymentMode === 'Online Banking' ? banks[0]?.id : cashAccounts[0]?.id) ||
          null;

    setBusy(true);
    try {
      const res = await postPurchaseSplit(
        {
          supplierId: purSupplierId,
          date: purDate,
          laborCost: purchaseTotals.labor,
          freightCost: purchaseTotals.freight,
          driverRef: purDriverRef.trim(),
          remarks: purRemarks.trim(),
          paidAmount,
          paymentMode: purPaymentMode,
          counterId: chosenCounter,
          items,
        },
        generateIdempotencyKey('pur'),
        `Purchase Split-In · Rs. ${fmt(purchaseTotals.grandTotal)}`
      );
      await onRefresh();
      if (res.queued) {
        onNotify('Offline: Purchase entry queued for sync.', 'warning');
      } else {
        onNotify(`Posted ${res.data?.voucherNo} · Landed Rs. ${fmt(res.data?.grandTotal || 0)}`);
      }
      setPurDriverRef('');
      setPurLabor('0');
      setPurFreight('0');
      setPurRemarks('');
      setPurPaidAmt('');
      const firstProd = products[0];
      const firstUpc = safeUnitsPerCarton(firstProd);
      setPurLines([
        {
          id: `pl_${Date.now()}`,
          productId: firstProd?.id || '',
          batchNo: '',
          expiry: '2028-06-30',
          unitMode: purUnitMode === 'carton' && firstUpc > 1 ? 'carton' : 'unit',
          rateBasis: 'unit',
          purchaseRate: firstProd?.purchasePrice !== undefined ? String(firstProd.purchasePrice) : '',
          splits: Object.fromEntries(activeStores.map((s) => [s.name, ''])),
        },
      ]);
      setTab('stock');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to post purchase.', 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handleAddStore(e: React.FormEvent) {
    e.preventDefault();
    if (!newStoreName.trim()) return;
    setBusy(true);
    try {
      await createStore({ name: newStoreName.trim(), code: newStoreCode.trim() || undefined });
      setNewStoreName('');
      setNewStoreCode('');
      await onRefresh();
      onNotify(`Store "${newStoreName.trim()}" added.`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to add store.', 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveStoreEdit(e: React.FormEvent) {
    e.preventDefault();
    if (!editingStore || !editStoreName.trim()) return;
    setBusy(true);
    try {
      await updateStore(editingStore.id, {
        name: editStoreName.trim(),
        code: editStoreCode.trim() || editingStore.code,
      });
      setEditingStore(null);
      await onRefresh();
      onNotify(`Store updated to "${editStoreName.trim()}"`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to update store.', 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleStore(s: Store) {
    setBusy(true);
    try {
      await toggleStoreActive(s.id);
      await onRefresh();
      onNotify(`Store "${s.name}" ${s.isActive ? 'deactivated' : 'activated'}.`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to toggle store.', 'error');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="h-full overflow-y-auto bg-slate-50">
      <header className="bg-white border-b border-slate-200 px-5 py-3 flex items-center justify-between gap-4 sticky top-0 z-10">
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={onOpenMenu}
            className="p-2 rounded-lg border border-slate-200 hover:bg-slate-50 text-slate-700"
            aria-label="Open menu"
          >
            <Menu className="w-4 h-4" />
          </button>
          <div>
            <h1 className="text-base font-bold text-slate-900">Inventory, Purchase &amp; Alerts</h1>
            <p className="text-[11px] text-slate-500">
              All stock tracked in total units (pcs) across {activeStores.length} active store(s) · Working Date {workingDate}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          {onOpenAi && (
            <button
              type="button"
              onClick={onOpenAi}
              className="px-3.5 py-2 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold inline-flex items-center gap-1.5 whitespace-nowrap"
            >
              <MessageSquare className="w-3.5 h-3.5 text-emerald-400" />
              <span>Grafino 2.0 AI</span>
            </button>
          )}
          <button
            type="button"
            onClick={onBackPos}
            className="px-3.5 py-2 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span>Back to POS</span>
          </button>
        </div>
      </header>

      <div className="p-5 max-w-7xl mx-auto space-y-4">
        <div className="flex flex-wrap items-center gap-2 border-b border-slate-200 pb-3">
          {[
            { id: 'stock', label: `Stock & Products (${products.length})` },
            { id: 'purchase', label: 'New Purchase / Stock-In' },
            {
              id: 'alerts',
              label: `Expiry & Low Stock Alert (${expiryBatches.length + lowStockProducts.length})`,
            },
            { id: 'stores', label: `Stores (${stores.length})` },
            { id: 'movements', label: 'Stock Movement Log' },
          ].map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setTab(t.id as InventoryTab)}
              className={`px-3.5 py-2 rounded-lg text-xs font-semibold border transition-colors whitespace-nowrap ${
                tab === t.id
                  ? 'bg-emerald-700 text-white border-emerald-700'
                  : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>

        {/* TAB 1: STOCK & PRODUCTS (with inline expandable batches + Edit/Delete + Categories CRUD) */}
        {tab === 'stock' && (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <input
                type="text"
                value={searchQ}
                onChange={(e) => setSearchQ(e.target.value)}
                placeholder="Search products, category, company..."
                className="w-72 px-3 py-2 border border-slate-300 rounded-lg text-xs bg-white"
              />
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setCatModalOpen(true)}
                  className="px-3 py-2 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 text-xs font-semibold inline-flex items-center gap-1.5"
                >
                  <Tag className="w-3.5 h-3.5" />
                  <span>Categories ({categories.length})</span>
                </button>
                <button
                  type="button"
                  onClick={openAddProduct}
                  className="px-3.5 py-2 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold inline-flex items-center gap-1.5"
                >
                  <PackagePlus className="w-3.5 h-3.5" />
                  <span>Add Product</span>
                </button>
              </div>
            </div>

            <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                    <tr>
                      <th className="px-3 py-2.5 text-left font-semibold w-8"></th>
                      <th className="px-3 py-2.5 text-left font-semibold">Product</th>
                      <th className="px-3 py-2.5 text-left font-semibold">Category</th>
                      <th className="px-3 py-2.5 text-left font-semibold">Pack / Ctn Helper</th>
                      {activeStores.map((st) => (
                        <th key={st.id} className="px-3 py-2.5 text-right font-semibold">
                          {st.name}
                        </th>
                      ))}
                      <th className="px-3 py-2.5 text-right font-semibold">Total (pcs)</th>
                      <th className="px-3 py-2.5 text-right font-semibold">Sale Price</th>
                      {canSeePurchaseRates && (
                        <th className="px-3 py-2.5 text-right font-semibold">Purchase</th>
                      )}
                      <th className="px-3 py-2.5 text-center font-semibold">Return Policy</th>
                      <th className="px-3 py-2.5 text-right font-semibold">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {filteredProducts.map((p) => {
                      const prodBatches = batches.filter((b) => b.productId === p.id && b.qty > 0);
                      const isExpanded = Boolean(expandedProductIds[p.id]);
                      const isLow = Number(p.totalQty || 0) <= Number(p.minStock || 0);
                      const hasExpired = prodBatches.some((b) => daysLeft(workingDate, b.expiry) < 0);
                      return (
                        <React.Fragment key={p.id}>
                          <tr className="hover:bg-slate-50">
                            <td className="px-2 py-2 text-center">
                              <button
                                type="button"
                                onClick={() =>
                                  setExpandedProductIds((prev) => ({ ...prev, [p.id]: !prev[p.id] }))
                                }
                                className="p-1 rounded hover:bg-slate-200 text-slate-600"
                                title="Show all batches & expiry dates"
                              >
                                {isExpanded ? (
                                  <ChevronDown className="w-3.5 h-3.5" />
                                ) : (
                                  <ChevronRight className="w-3.5 h-3.5" />
                                )}
                              </button>
                            </td>
                            <td className="px-3 py-2">
                              <div className="font-semibold text-slate-900">{p.name}</div>
                              <div className="text-[11px] text-slate-500">
                                {p.company} · {prodBatches.length} batch(es)
                                {hasExpired && (
                                  <span className="ml-1.5 text-rose-700 font-semibold">· Expired batch</span>
                                )}
                              </div>
                            </td>
                            <td className="px-3 py-2 text-slate-700">{p.category}</td>
                            <td className="px-3 py-2 text-slate-600">
                              {p.pack}
                              {p.unitsPerCarton > 1 && (
                                <span className="text-[11px] text-slate-400"> · 1 ctn = {p.unitsPerCarton}</span>
                              )}
                            </td>
                            {activeStores.map((st) => (
                              <td key={st.id} className="px-3 py-2 text-right tabular-nums text-slate-700">
                                {p.storeQtys?.[st.name] || 0}
                              </td>
                            ))}
                            <td
                              className={`px-3 py-2 text-right font-bold tabular-nums ${
                                isLow ? 'text-rose-700' : 'text-emerald-800'
                              }`}
                            >
                              {p.totalQty || 0}
                              {isLow && <span className="block text-[10px] font-medium">Low (≤{p.minStock})</span>}
                            </td>
                            <td className="px-3 py-2 text-right tabular-nums font-semibold text-slate-900">
                              Rs. {fmt(p.salePrice)}
                            </td>
                            {canSeePurchaseRates && (
                              <td className="px-3 py-2 text-right tabular-nums text-slate-600">
                                {p.purchasePrice !== undefined ? `Rs. ${fmt(p.purchasePrice)}` : '-'}
                              </td>
                            )}
                            <td className="px-3 py-2 text-center">
                              <span
                                className={`px-2 py-0.5 rounded-full text-[10px] font-semibold ${
                                  p.supplierReturnEnabled
                                    ? 'bg-emerald-50 text-emerald-800 border border-emerald-200'
                                    : 'bg-slate-100 text-slate-500'
                                }`}
                              >
                                {p.supplierReturnEnabled ? 'Allowed' : 'Off'}
                              </span>
                            </td>
                            <td className="px-3 py-2 text-right whitespace-nowrap space-x-1">
                              <button
                                type="button"
                                onClick={() => openEditProduct(p)}
                                className="p-1.5 rounded border border-slate-200 hover:bg-slate-100 text-slate-700"
                                title="Edit product"
                              >
                                <Edit3 className="w-3.5 h-3.5" />
                              </button>
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => handleDeleteProduct(p)}
                                className="p-1.5 rounded border border-rose-200 hover:bg-rose-50 text-rose-700"
                                title="Delete product"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </td>
                          </tr>
                          {isExpanded && (
                            <tr className="bg-slate-50/70">
                              <td colSpan={activeStores.length + (canSeePurchaseRates ? 9 : 8)} className="px-6 py-2.5">
                                {prodBatches.length === 0 ? (
                                  <div className="text-[11px] text-slate-500">No active batches with positive quantity.</div>
                                ) : (
                                  <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2">
                                    {prodBatches.map((b) => {
                                      const d = daysLeft(workingDate, b.expiry);
                                      const expired = d < 0;
                                      const soon = d >= 0 && d <= 45;
                                      return (
                                        <div
                                          key={b.id}
                                          className={`p-2 rounded-lg border text-[11px] flex items-center justify-between gap-2 ${
                                            expired
                                              ? 'bg-rose-50 border-rose-200'
                                              : soon
                                              ? 'bg-amber-50 border-amber-200'
                                              : 'bg-white border-slate-200'
                                          }`}
                                        >
                                          <div>
                                            <div className="font-mono font-bold text-slate-900">{b.batchNo}</div>
                                            <div className="text-slate-600">
                                              {b.store} · Exp <span className="font-mono">{b.expiry}</span>
                                            </div>
                                          </div>
                                          <div className="text-right">
                                            <div className="font-bold tabular-nums">{b.qty} pcs</div>
                                            <div
                                              className={`font-semibold ${
                                                expired ? 'text-rose-700' : soon ? 'text-amber-700' : 'text-emerald-700'
                                              }`}
                                            >
                                              {expired ? `Expired (${Math.abs(d)}d)` : soon ? `${d}d left` : 'Valid'}
                                            </div>
                                          </div>
                                        </div>
                                      );
                                    })}
                                  </div>
                                )}
                              </td>
                            </tr>
                          )}
                        </React.Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}

        {/* TAB 2: NEW PURCHASE / SPLIT RECEIVING WITH LANDED COST */}
        {tab === 'purchase' && (
          <form onSubmit={handleSubmitPurchase} className="bg-white rounded-xl border border-slate-200 p-5 space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 pb-3">
              <div>
                <h2 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                  <Truck className="w-4 h-4 text-emerald-700" />
                  <span>New Purchase / Split Stock-In</span>
                </h2>
                <p className="text-[11px] text-slate-500">
                  Receive in total units (pcs) split across multiple stores · Automatically calculates Landed Cost (Rate + Labor + Freight)
                </p>
              </div>
              <button
                type="button"
                onClick={() => setSupModalOpen(true)}
                className="px-3 py-1.5 rounded-lg border border-emerald-300 bg-emerald-50 hover:bg-emerald-100 text-emerald-800 text-xs font-semibold inline-flex items-center gap-1"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Quick Add Supplier</span>
              </button>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
              <div>
                <label className="block text-[11px] font-semibold text-slate-600 mb-1">Supplier / Company *</label>
                <select
                  required
                  value={purSupplierId}
                  onChange={(e) => setPurSupplierId(e.target.value)}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs bg-white"
                >
                  <option value="">Select Supplier...</option>
                  {suppliers.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name} ({s.area})
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-slate-600 mb-1">Purchase Date *</label>
                <input
                  type="date"
                  required
                  value={purDate}
                  onChange={(e) => setPurDate(e.target.value)}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs"
                />
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-slate-600 mb-1">Driver / Vehicle Ref</label>
                <input
                  type="text"
                  value={purDriverRef}
                  onChange={(e) => setPurDriverRef(e.target.value)}
                  placeholder="e.g. LHR-4821 / Ali"
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs"
                />
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-slate-600 mb-1">Remarks / Bilty #</label>
                <input
                  type="text"
                  value={purRemarks}
                  onChange={(e) => setPurRemarks(e.target.value)}
                  placeholder="Optional note / bilty no"
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs"
                />
              </div>
            </div>

            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-3">
                  <h3 className="text-xs font-bold text-slate-800">
                    Receiving Lines (Normalized to Total Units / pcs)
                  </h3>
                  <div
                    role="group"
                    aria-label="Purchase unit mode"
                    className="flex bg-slate-200/80 p-0.5 rounded-lg text-[11px] font-semibold shrink-0"
                  >
                    <button
                      type="button"
                      onClick={() => applyGlobalPurchaseMode('unit')}
                      className={`px-2.5 py-1 rounded-md transition-colors whitespace-nowrap ${
                        purUnitMode === 'unit'
                          ? 'bg-emerald-700 text-white'
                          : 'text-slate-700 hover:text-slate-900'
                      }`}
                    >
                      Unit (pcs)
                    </button>
                    <button
                      type="button"
                      onClick={() => applyGlobalPurchaseMode('carton')}
                      className={`px-2.5 py-1 rounded-md transition-colors whitespace-nowrap ${
                        purUnitMode === 'carton'
                          ? 'bg-emerald-700 text-white'
                          : 'text-slate-700 hover:text-slate-900'
                      }`}
                    >
                      Carton (ctn)
                    </button>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    const firstProd = products[0];
                    const firstUpc = safeUnitsPerCarton(firstProd);
                    setPurLines((prev) => [
                      ...prev,
                      {
                        id: `pl_${Date.now()}_${prev.length}`,
                        productId: firstProd?.id || '',
                        batchNo: '',
                        expiry: '2028-06-30',
                        unitMode: purUnitMode === 'carton' && firstUpc > 1 ? 'carton' : 'unit',
                        rateBasis: 'unit',
                        purchaseRate:
                          firstProd?.purchasePrice !== undefined ? String(firstProd.purchasePrice) : '',
                        splits: Object.fromEntries(activeStores.map((s) => [s.name, ''])),
                      },
                    ]);
                  }}
                  className="px-2.5 py-1 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-xs font-semibold inline-flex items-center gap-1"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Add Item</span>
                </button>
              </div>

              <div className="overflow-x-auto border border-slate-200 rounded-xl">
                <table className="w-full text-xs">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                    <tr>
                      <th className="px-2.5 py-2 text-left font-semibold min-w-[220px]">Product / Mode</th>
                      <th className="px-2.5 py-2 text-left font-semibold w-28">Batch #</th>
                      <th className="px-2.5 py-2 text-left font-semibold w-36">Expiry Date</th>
                      <th className="px-2.5 py-2 text-right font-semibold w-32">Rate</th>
                      {activeStores.map((st) => (
                        <th key={st.id} className="px-2.5 py-2 text-right font-semibold w-24">
                          {st.name} ({purchaseTotals.allCarton ? 'ctn' : purchaseTotals.allUnit ? 'pcs' : 'pcs/ctn'})
                        </th>
                      ))}
                      <th className="px-2.5 py-2 text-right font-semibold w-28">Line Qty</th>
                      <th className="px-2.5 py-2 text-right font-semibold w-28">Base Total</th>
                      <th className="px-2 py-2 w-10"></th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {purLines.map((line, idx) => {
                      const prod = productMap.get(line.productId);
                      const calc = computePurchaseLine(line, prod);
                      return (
                        <tr key={line.id} className="align-top">
                          <td className="px-2 py-2 space-y-1.5">
                            <select
                              required
                              value={line.productId}
                              onChange={(e) => {
                                const pid = e.target.value;
                                const nextProd = products.find((p) => p.id === pid);
                                const nextUpc = safeUnitsPerCarton(nextProd);
                                setPurLines((prev) =>
                                  prev.map((l) => {
                                    if (l.id !== line.id) return l;
                                    const nextMode: 'unit' | 'carton' =
                                      nextUpc > 1 && l.unitMode === 'carton' ? 'carton' : 'unit';
                                    return {
                                      ...l,
                                      productId: pid,
                                      unitMode: nextMode,
                                      rateBasis: 'unit',
                                      purchaseRate:
                                        nextProd?.purchasePrice !== undefined
                                          ? String(nextProd.purchasePrice)
                                          : l.purchaseRate,
                                    };
                                  })
                                );
                              }}
                              className="w-full px-2 py-1.5 border border-slate-300 rounded text-xs bg-white"
                            >
                              {products.map((p) => (
                                <option key={p.id} value={p.id}>
                                  {p.name} ({p.pack})
                                </option>
                              ))}
                            </select>
                            <div className="flex items-center justify-between gap-2">
                              <div className="inline-flex bg-slate-200/80 p-0.5 rounded text-[10px] font-semibold">
                                <button
                                  type="button"
                                  onClick={() => switchLineUnitMode(line.id, 'unit')}
                                  aria-label={`Unit mode for line ${idx + 1}`}
                                  className={`px-2 py-0.5 rounded transition-colors ${
                                    calc.effectiveMode === 'unit'
                                      ? 'bg-emerald-700 text-white'
                                      : 'text-slate-600 hover:text-slate-900'
                                  }`}
                                >
                                  pcs
                                </button>
                                <button
                                  type="button"
                                  disabled={!calc.canCarton}
                                  onClick={() => switchLineUnitMode(line.id, 'carton')}
                                  aria-label={`Carton mode for line ${idx + 1}`}
                                  title={
                                    calc.canCarton
                                      ? `1 carton = ${calc.upc} pcs`
                                      : 'Set units per carton (> 1) on this product to enable carton mode'
                                  }
                                  className={`px-2 py-0.5 rounded transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${
                                    calc.effectiveMode === 'carton'
                                      ? 'bg-emerald-700 text-white'
                                      : 'text-slate-600 hover:text-slate-900'
                                  }`}
                                >
                                  ctn
                                </button>
                              </div>
                              <span className="text-[10px] text-slate-500 tabular-nums">
                                {calc.canCarton ? `1×${calc.upc} pcs` : '1×1 unit'}
                              </span>
                            </div>
                          </td>
                          <td className="px-2 py-2">
                            <input
                              required
                              type="text"
                              value={line.batchNo}
                              onChange={(e) =>
                                setPurLines((prev) =>
                                  prev.map((l) => (l.id === line.id ? { ...l, batchNo: e.target.value } : l))
                                )
                              }
                              placeholder="BATCH-01"
                              className="w-full px-2 py-1.5 border border-slate-300 rounded text-xs font-mono"
                            />
                          </td>
                          <td className="px-2 py-2">
                            <input
                              required
                              type="date"
                              value={line.expiry}
                              onChange={(e) =>
                                setPurLines((prev) =>
                                  prev.map((l) => (l.id === line.id ? { ...l, expiry: e.target.value } : l))
                                )
                              }
                              className="w-full px-2 py-1.5 border border-slate-300 rounded text-xs"
                            />
                          </td>
                          <td className="px-2 py-2 space-y-1">
                            <input
                              required
                              type="number"
                              min={0}
                              step="any"
                              value={line.purchaseRate}
                              onChange={(e) =>
                                setPurLines((prev) =>
                                  prev.map((l) =>
                                    l.id === line.id ? { ...l, purchaseRate: e.target.value } : l
                                  )
                                )
                              }
                              placeholder="0"
                              aria-label={`Purchase rate per ${calc.effectiveRateBasis === 'carton' ? 'carton' : 'unit'}`}
                              className="w-full px-2 py-1.5 border border-slate-300 rounded text-xs text-right tabular-nums"
                            />
                            {calc.effectiveMode === 'carton' ? (
                              <div className="flex items-center justify-between gap-1 text-[10px]">
                                <button
                                  type="button"
                                  onClick={() =>
                                    switchLineRateBasis(
                                      line.id,
                                      calc.effectiveRateBasis === 'carton' ? 'unit' : 'carton'
                                    )
                                  }
                                  className="px-1.5 py-0.5 rounded bg-slate-100 hover:bg-slate-200 text-slate-700 font-semibold border border-slate-200 whitespace-nowrap"
                                  title="Toggle between entering Rate per Unit and Rate per Carton"
                                >
                                  / {calc.effectiveRateBasis === 'carton' ? 'ctn' : 'pc'}
                                </button>
                                <span className="text-slate-500 tabular-nums truncate">
                                  {calc.effectiveRateBasis === 'carton'
                                    ? `Rs. ${fmt(calc.unitRate)}/pc`
                                    : `Rs. ${fmt(calc.cartonRate)}/ctn`}
                                </span>
                              </div>
                            ) : (
                              <div className="text-[10px] text-slate-400 text-right">/ pc</div>
                            )}
                          </td>
                          {activeStores.map((st) => {
                            const rawStoreVal = Number(line.splits[st.name] || 0);
                            const storePack = Number.isFinite(rawStoreVal) && rawStoreVal > 0 ? rawStoreVal : 0;
                            const storePcs = storePack * calc.upc;
                            return (
                              <td key={st.id} className="px-2 py-2">
                                <input
                                  type="number"
                                  min={0}
                                  step="any"
                                  value={line.splits[st.name] || ''}
                                  onChange={(e) =>
                                    setPurLines((prev) =>
                                      prev.map((l) =>
                                        l.id === line.id
                                          ? {
                                              ...l,
                                              splits: { ...l.splits, [st.name]: e.target.value },
                                            }
                                          : l
                                      )
                                    )
                                  }
                                  placeholder={calc.effectiveMode === 'carton' ? '0 ctn' : '0'}
                                  aria-label={`${st.name} quantity in ${calc.effectiveMode === 'carton' ? 'cartons' : 'pcs'}`}
                                  className="w-full px-2 py-1.5 border border-slate-300 rounded text-xs text-right tabular-nums"
                                />
                                {calc.effectiveMode === 'carton' && storePack > 0 && (
                                  <div className="text-[10px] text-emerald-700 font-medium text-right tabular-nums mt-0.5">
                                    = {storePcs} pcs
                                  </div>
                                )}
                              </td>
                            );
                          })}
                          <td className="px-2.5 py-2 text-right tabular-nums whitespace-nowrap">
                            {calc.effectiveMode === 'carton' ? (
                              <div>
                                <div className="font-bold text-slate-900">{calc.rawPackQty} ctn</div>
                                <span className="inline-block mt-0.5 px-1.5 py-0.5 rounded bg-emerald-50 border border-emerald-200 text-emerald-800 text-[10px] font-semibold">
                                  = {calc.totalUnits} pcs
                                </span>
                              </div>
                            ) : (
                              <span className="font-bold text-slate-900">{calc.totalUnits} pcs</span>
                            )}
                          </td>
                          <td className="px-2.5 py-2 text-right tabular-nums font-semibold whitespace-nowrap">
                            Rs. {fmt(calc.lineTotal)}
                          </td>
                          <td className="px-2 py-2 text-center">
                            {purLines.length > 1 && (
                              <button
                                type="button"
                                onClick={() => setPurLines((prev) => prev.filter((_, i) => i !== idx))}
                                className="p-1 text-rose-600 hover:bg-rose-50 rounded"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Landed Cost & Payment Row */}
            <div className="grid grid-cols-1 md:grid-cols-12 gap-4 items-start bg-slate-50 p-4 rounded-xl border border-slate-200">
              <div className="md:col-span-7 grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block text-[11px] font-semibold text-slate-600 mb-1">Labor Cost (Rs.)</label>
                  <input
                    type="number"
                    min={0}
                    step="any"
                    value={purLabor}
                    onChange={(e) => setPurLabor(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs bg-white tabular-nums"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-slate-600 mb-1">Freight / Transport (Rs.)</label>
                  <input
                    type="number"
                    min={0}
                    step="any"
                    value={purFreight}
                    onChange={(e) => setPurFreight(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs bg-white tabular-nums"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-slate-600 mb-1">Payment Mode</label>
                  <select
                    value={purPaymentMode}
                    onChange={(e) => {
                      const next = e.target.value as 'Credit' | 'Cash' | 'Online Banking';
                      setPurPaymentMode(next);
                      setPurCounterId(
                        next === 'Online Banking'
                          ? banks[0]?.id || ''
                          : next === 'Cash'
                          ? cashAccounts[0]?.id || ''
                          : ''
                      );
                    }}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs bg-white"
                  >
                    <option value="Credit">Full Credit (Supplier Khata)</option>
                    <option value="Cash">Cash Payment</option>
                    <option value="Online Banking">Online / Bank Transfer</option>
                  </select>
                </div>

                {purPaymentMode !== 'Credit' && (
                  <>
                    <div>
                      <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                        {purPaymentMode === 'Online Banking' ? 'Select Bank' : 'Select Cash Account'}
                      </label>
                      <select
                        value={purCounterId}
                        onChange={(e) => setPurCounterId(e.target.value)}
                        className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs bg-white"
                      >
                        {(purPaymentMode === 'Online Banking' ? banks : cashAccounts).map((acc) => (
                          <option key={acc.id} value={acc.id}>
                            {acc.name}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="block text-[11px] font-semibold text-slate-600 mb-1">Paid Now (Rs.)</label>
                      <input
                        type="number"
                        min={0}
                        step="any"
                        value={purPaidAmt}
                        onChange={(e) => setPurPaidAmt(e.target.value)}
                        placeholder={String(Math.round(purchaseTotals.grandTotal))}
                        className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs bg-white tabular-nums"
                      />
                    </div>
                  </>
                )}
              </div>

              <div className="md:col-span-5 bg-white border border-slate-200 rounded-lg p-3 space-y-1.5 text-xs">
                <div className="flex justify-between text-slate-600">
                  <span>
                    Goods Subtotal (
                    {purchaseTotals.totalCartons > 0
                      ? `${purchaseTotals.totalCartons} ctn · ${purchaseTotals.totalUnits} pcs`
                      : `${purchaseTotals.totalUnits} pcs`}
                    )
                  </span>
                  <span className="tabular-nums font-medium">Rs. {fmt(purchaseTotals.goods)}</span>
                </div>
                <div className="flex justify-between text-slate-600">
                  <span>Labor + Freight</span>
                  <span className="tabular-nums font-medium">
                    Rs. {fmt(purchaseTotals.labor + purchaseTotals.freight)}
                  </span>
                </div>
                <div className="flex justify-between text-sm font-bold text-emerald-900 border-t border-slate-200 pt-1.5">
                  <span>Grand Landed Total</span>
                  <span className="tabular-nums">Rs. {fmt(purchaseTotals.grandTotal)}</span>
                </div>
                <div className="flex justify-between text-[11px] text-slate-500">
                  <span>Avg Landed Cost / pc</span>
                  <span className="tabular-nums">Rs. {fmt(purchaseTotals.avgLanded)}</span>
                </div>
                <button
                  type="submit"
                  disabled={busy}
                  className="w-full mt-2 py-2.5 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-bold disabled:opacity-50"
                >
                  {busy ? 'Posting Purchase...' : 'Post Purchase & Receive Stock'}
                </button>
              </div>
            </div>
          </form>
        )}

        {/* TAB 3: EXPIRY & LOW STOCK ALERT */}
        {tab === 'alerts' && (
          <div className="space-y-5">
            {/* Section 1: Expiry Alert */}
            <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
              <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between bg-rose-50/60">
                <h2 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                  <AlertTriangle className="w-4 h-4 text-rose-600" />
                  <span>Expiry Alert (Expired &amp; Expiring Within 45 Days)</span>
                </h2>
                <span className="text-xs font-semibold text-rose-800 tabular-nums">
                  {expiryBatches.length} batch(es)
                </span>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                    <tr>
                      <th className="px-3 py-2.5 text-left font-semibold">Product</th>
                      <th className="px-3 py-2.5 text-left font-semibold">Batch</th>
                      <th className="px-3 py-2.5 text-left font-semibold">Store</th>
                      <th className="px-3 py-2.5 text-left font-semibold">Expiry</th>
                      <th className="px-3 py-2.5 text-right font-semibold">Qty (pcs)</th>
                      <th className="px-3 py-2.5 text-left font-semibold">Status</th>
                      <th className="px-3 py-2.5 text-right font-semibold">Return Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {expiryBatches.length === 0 ? (
                      <tr>
                        <td colSpan={7} className="px-4 py-8 text-center text-slate-500">
                          No expired or expiring batches found.
                        </td>
                      </tr>
                    ) : (
                      expiryBatches.map((b) => {
                        const expired = b.days < 0;
                        const canReturn = Boolean(b.product?.supplierReturnEnabled);
                        return (
                          <tr key={b.id} className={expired ? 'bg-rose-50/40' : 'bg-amber-50/30'}>
                            <td className="px-3 py-2.5">
                              <div className="font-semibold text-slate-900">{b.product?.name || b.productId}</div>
                              <div className="text-[11px] text-slate-500">{b.product?.company}</div>
                            </td>
                            <td className="px-3 py-2.5 font-mono font-semibold text-slate-800">{b.batchNo}</td>
                            <td className="px-3 py-2.5 text-slate-700">{b.store}</td>
                            <td className="px-3 py-2.5 font-mono text-slate-700">{b.expiry}</td>
                            <td className="px-3 py-2.5 text-right font-bold tabular-nums">{b.qty}</td>
                            <td className="px-3 py-2.5">
                              <span
                                className={`px-2 py-0.5 rounded-full text-[10px] font-semibold ${
                                  expired ? 'bg-rose-100 text-rose-800' : 'bg-amber-100 text-amber-800'
                                }`}
                              >
                                {expired ? `EXPIRED (${Math.abs(b.days)}d ago)` : `${b.days}d left`}
                              </span>
                            </td>
                            <td className="px-3 py-2.5 text-right whitespace-nowrap">
                              {canReturn ? (
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={async () => {
                                    setBusy(true);
                                    try {
                                      await onReturnSupplier(
                                        { batchId: b.id },
                                        generateIdempotencyKey('exp'),
                                        `Expiry Return: ${b.batchNo}`
                                      );
                                    } finally {
                                      setBusy(false);
                                    }
                                  }}
                                  className="px-2.5 py-1.5 rounded-lg bg-rose-700 hover:bg-rose-800 text-white text-[11px] font-semibold inline-flex items-center gap-1"
                                >
                                  <RotateCcw className="w-3 h-3" />
                                  <span>Return to Supplier</span>
                                </button>
                              ) : (
                                <span className="text-[11px] text-slate-400 font-medium">
                                  Return policy disabled
                                </span>
                              )}
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Section 2: Low Stock */}
            <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
              <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between bg-amber-50/60">
                <h2 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                  <PackageX className="w-4 h-4 text-amber-600" />
                  <span>Low Stock</span>
                </h2>
                <span className="text-xs font-semibold text-amber-800 tabular-nums">
                  {lowStockProducts.length} product(s) at or below threshold
                </span>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                    <tr>
                      <th className="px-3 py-2.5 text-left font-semibold">Product</th>
                      <th className="px-3 py-2.5 text-left font-semibold">Category</th>
                      <th className="px-3 py-2.5 text-left font-semibold">By Store</th>
                      <th className="px-3 py-2.5 text-right font-semibold">Valid Stock</th>
                      <th className="px-3 py-2.5 text-right font-semibold">Min Threshold</th>
                      <th className="px-3 py-2.5 text-right font-semibold">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {lowStockProducts.length === 0 ? (
                      <tr>
                        <td colSpan={6} className="px-4 py-8 text-center text-slate-500">
                          All products are stocked above their minimum threshold.
                        </td>
                      </tr>
                    ) : (
                      lowStockProducts.map((p) => {
                        const breakdown = Object.entries(p.storeQtys || {})
                          .map(([st, q]) => `${st}: ${q}`)
                          .join(' · ');
                        return (
                          <tr key={p.id} className="hover:bg-slate-50">
                            <td className="px-3 py-2.5 font-semibold text-slate-900">{p.name}</td>
                            <td className="px-3 py-2.5 text-slate-600">{p.category}</td>
                            <td className="px-3 py-2.5 text-[11px] text-slate-600">
                              {breakdown || 'Out of stock'}
                            </td>
                            <td className="px-3 py-2.5 text-right font-bold tabular-nums text-rose-700">
                              {p.totalQty || 0} pcs
                            </td>
                            <td className="px-3 py-2.5 text-right tabular-nums text-slate-600">
                              {p.minStock} pcs
                            </td>
                            <td className="px-3 py-2.5 text-right">
                              <button
                                type="button"
                                onClick={() => {
                                  const pUpc = safeUnitsPerCarton(p);
                                  setPurLines([
                                    {
                                      id: `pl_${Date.now()}`,
                                      productId: p.id,
                                      batchNo: '',
                                      expiry: '2028-06-30',
                                      unitMode: purUnitMode === 'carton' && pUpc > 1 ? 'carton' : 'unit',
                                      rateBasis: 'unit',
                                      purchaseRate:
                                        p.purchasePrice !== undefined ? String(p.purchasePrice) : '',
                                      splits: Object.fromEntries(activeStores.map((s) => [s.name, ''])),
                                    },
                                  ]);
                                  setTab('purchase');
                                }}
                                className="px-2.5 py-1 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-[11px] font-semibold"
                              >
                                Order Stock
                              </button>
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}

        {/* TAB 4: DYNAMIC STORES CRUD */}
        {tab === 'stores' && (
          <div className="space-y-4">
            <form onSubmit={handleAddStore} className="bg-white rounded-xl border border-slate-200 p-4 flex flex-wrap items-end gap-3">
              <div className="flex-1 min-w-[200px]">
                <label className="block text-[11px] font-semibold text-slate-600 mb-1">Store / Warehouse Name *</label>
                <input
                  required
                  type="text"
                  value={newStoreName}
                  onChange={(e) => setNewStoreName(e.target.value)}
                  placeholder="e.g. Shop, Godown, Branch 2"
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs"
                />
              </div>
              <div className="w-40">
                <label className="block text-[11px] font-semibold text-slate-600 mb-1">Short Code</label>
                <input
                  type="text"
                  value={newStoreCode}
                  onChange={(e) => setNewStoreCode(e.target.value)}
                  placeholder="e.g. BR2"
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs font-mono uppercase"
                />
              </div>
              <button
                type="submit"
                disabled={busy}
                className="px-4 py-2 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold inline-flex items-center gap-1.5"
              >
                <StoreIcon className="w-3.5 h-3.5" />
                <span>Add Store</span>
              </button>
            </form>

            <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
              <div className="overflow-x-auto">
              <table className="w-full min-w-[540px] text-xs">
                <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                  <tr>
                    <th className="px-4 py-2.5 text-left font-semibold">Store Name</th>
                    <th className="px-4 py-2.5 text-left font-semibold">Code</th>
                    <th className="px-4 py-2.5 text-left font-semibold">Status</th>
                    <th className="px-4 py-2.5 text-right font-semibold">Stock Units (pcs)</th>
                    <th className="px-4 py-2.5 text-right font-semibold">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {stores.map((st) => {
                    const totalInStore = batches
                      .filter((b) => b.store === st.name && b.qty > 0)
                      .reduce((s, b) => s + Number(b.qty), 0);
                    return (
                      <tr key={st.id} className="hover:bg-slate-50">
                        <td className="px-4 py-2.5 font-semibold text-slate-900">{st.name}</td>
                        <td className="px-4 py-2.5 font-mono text-slate-600">{st.code}</td>
                        <td className="px-4 py-2.5">
                          <span
                            className={`px-2 py-0.5 rounded-full text-[10px] font-semibold ${
                              st.isActive ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-200 text-slate-600'
                            }`}
                          >
                            {st.isActive ? 'Active' : 'Inactive'}
                          </span>
                        </td>
                        <td className="px-4 py-2.5 text-right tabular-nums font-semibold">{totalInStore}</td>
                        <td className="px-4 py-2.5 text-right space-x-1.5 whitespace-nowrap">
                          <button
                            type="button"
                            onClick={() => {
                              setEditingStore(st);
                              setEditStoreName(st.name);
                              setEditStoreCode(st.code);
                            }}
                            className="px-2.5 py-1 rounded border border-slate-200 hover:bg-slate-100 text-slate-700 text-[11px] font-medium inline-flex items-center gap-1"
                          >
                            <Edit3 className="w-3 h-3" />
                            <span>Edit</span>
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => handleToggleStore(st)}
                            className={`px-2.5 py-1 rounded border text-[11px] font-medium inline-flex items-center gap-1 ${
                              st.isActive
                                ? 'border-rose-200 text-rose-700 hover:bg-rose-50'
                                : 'border-emerald-200 text-emerald-700 hover:bg-emerald-50'
                            }`}
                          >
                            <Power className="w-3 h-3" />
                            <span>{st.isActive ? 'Deactivate' : 'Activate'}</span>
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              </div>
            </div>
          </div>
        )}

        {/* TAB 5: STOCK MOVEMENT LOG */}
        {tab === 'movements' && (
          <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                  <tr>
                    <th className="px-3 py-2.5 text-left font-semibold">Timestamp</th>
                    <th className="px-3 py-2.5 text-left font-semibold">Type</th>
                    <th className="px-3 py-2.5 text-left font-semibold">Store</th>
                    <th className="px-3 py-2.5 text-left font-semibold">Voucher</th>
                    <th className="px-3 py-2.5 text-right font-semibold">Qty Delta</th>
                    <th className="px-3 py-2.5 text-left font-semibold">Remarks</th>
                    <th className="px-3 py-2.5 text-left font-semibold">By</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {stockMovements.map((m) => (
                    <tr key={m.id} className="hover:bg-slate-50">
                      <td className="px-3 py-2 font-mono text-[11px] text-slate-500">{m.createdAt}</td>
                      <td className="px-3 py-2 font-semibold text-slate-800">{m.movementType}</td>
                      <td className="px-3 py-2 text-slate-700">{m.store}</td>
                      <td className="px-3 py-2 font-mono text-slate-700">{m.voucherNo}</td>
                      <td
                        className={`px-3 py-2 text-right font-bold tabular-nums ${
                          m.qtyDelta >= 0 ? 'text-emerald-700' : 'text-rose-700'
                        }`}
                      >
                        {m.qtyDelta >= 0 ? `+${m.qtyDelta}` : m.qtyDelta}
                      </td>
                      <td className="px-3 py-2 text-slate-600">{m.remarks}</td>
                      <td className="px-3 py-2 text-slate-500">{m.createdBy}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>

      {/* Add / Edit Product Modal */}
      <Modal
        open={prodModalOpen}
        title={editingProduct ? `Edit Product: ${editingProduct.name}` : 'Add New Product'}
        onClose={() => setProdModalOpen(false)}
        maxWidthClass="max-w-xl"
      >
        <form onSubmit={handleSaveProduct} className="space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="sm:col-span-2">
              <label className="block text-[11px] font-semibold text-slate-600 mb-1">Product Name *</label>
              <input
                required
                type="text"
                value={pName}
                onChange={(e) => setPName(e.target.value)}
                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs"
              />
            </div>
            <div>
              <label className="block text-[11px] font-semibold text-slate-600 mb-1">Category *</label>
              <select
                value={pCat}
                onChange={(e) => setPCat(e.target.value)}
                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs bg-white"
              >
                {categories.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-[11px] font-semibold text-slate-600 mb-1">Company / Supplier</label>
              <input
                type="text"
                value={pCompany}
                onChange={(e) => setPCompany(e.target.value)}
                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs"
              />
            </div>
            <div>
              <label className="block text-[11px] font-semibold text-slate-600 mb-1">Pack Label</label>
              <input
                type="text"
                value={pPack}
                onChange={(e) => setPPack(e.target.value)}
                placeholder="e.g. 500 ml, 250 gm"
                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs"
              />
            </div>
            <div>
              <label className="block text-[11px] font-semibold text-slate-600 mb-1">Units per Carton (Helper)</label>
              <input
                type="number"
                min={1}
                value={pUpc}
                onChange={(e) => setPUpc(e.target.value)}
                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs tabular-nums"
              />
            </div>
            <div>
              <label className="block text-[11px] font-semibold text-slate-600 mb-1">Default Sale Price (Rs.) *</label>
              <input
                required
                type="number"
                min={0}
                step="any"
                value={pSale}
                onChange={(e) => setPSale(e.target.value)}
                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs tabular-nums"
              />
            </div>
            {canSeePurchaseRates && (
              <div>
                <label className="block text-[11px] font-semibold text-slate-600 mb-1">Purchase Price (Rs.)</label>
                <input
                  type="number"
                  min={0}
                  step="any"
                  value={pPur}
                  onChange={(e) => setPPur(e.target.value)}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs tabular-nums"
                />
              </div>
            )}
            <div>
              <label className="block text-[11px] font-semibold text-slate-600 mb-1">Low Stock Threshold (pcs)</label>
              <input
                type="number"
                min={0}
                value={pMin}
                onChange={(e) => setPMin(e.target.value)}
                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs tabular-nums"
              />
            </div>
            <label className="sm:col-span-2 flex items-center gap-2 p-2.5 rounded-lg bg-slate-50 border border-slate-200 cursor-pointer">
              <input
                type="checkbox"
                checked={pReturnPolicy}
                onChange={(e) => setPReturnPolicy(e.target.checked)}
                className="rounded border-slate-300 text-emerald-700"
              />
              <span className="text-xs font-medium text-slate-800">
                Enable Supplier Expiry Return Policy for this product
              </span>
            </label>

            {!editingProduct && (
              <>
                <div>
                  <label className="block text-[11px] font-semibold text-slate-600 mb-1">Opening Qty (pcs)</label>
                  <input
                    type="number"
                    min={0}
                    value={pOpenQty}
                    onChange={(e) => setPOpenQty(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs tabular-nums"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-slate-600 mb-1">Opening Store</label>
                  <select
                    value={pOpenStore}
                    onChange={(e) => setPOpenStore(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs bg-white"
                  >
                    {activeStores.map((st) => (
                      <option key={st.id} value={st.name}>
                        {st.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-slate-600 mb-1">Opening Batch #</label>
                  <input
                    type="text"
                    value={pOpenBatch}
                    onChange={(e) => setPOpenBatch(e.target.value)}
                    placeholder="Optional"
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs font-mono"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-slate-600 mb-1">Opening Expiry</label>
                  <input
                    type="date"
                    value={pOpenExp}
                    onChange={(e) => setPOpenExp(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs"
                  />
                </div>
              </>
            )}
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={() => setProdModalOpen(false)}
              className="px-4 py-2 rounded-lg border border-slate-200 text-xs font-medium"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={busy}
              className="px-4 py-2 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold"
            >
              {editingProduct ? 'Save Changes' : 'Create Product'}
            </button>
          </div>
        </form>
      </Modal>

      {/* Dynamic Categories Manager Modal */}
      <Modal
        open={catModalOpen}
        title="Manage Product Categories"
        onClose={() => setCatModalOpen(false)}
        maxWidthClass="max-w-md"
      >
        <form onSubmit={handleAddCategory} className="flex gap-2 mb-4">
          <input
            required
            type="text"
            value={newCatName}
            onChange={(e) => setNewCatName(e.target.value)}
            placeholder="New category name..."
            className="flex-1 px-3 py-2 border border-slate-300 rounded-lg text-xs"
          />
          <button
            type="submit"
            disabled={busy}
            className="px-4 py-2 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold"
          >
            Add
          </button>
        </form>
        <div className="divide-y divide-slate-100 border border-slate-200 rounded-lg max-h-72 overflow-y-auto">
          {categories.map((cat) => {
            const count = products.filter((p) => p.category.toLowerCase() === cat.toLowerCase()).length;
            return (
              <div key={cat} className="px-3 py-2 flex items-center justify-between text-xs">
                <div>
                  <span className="font-semibold text-slate-800">{cat}</span>
                  <span className="ml-2 text-[11px] text-slate-500">({count} item{count === 1 ? '' : 's'})</span>
                </div>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => handleDeleteCategory(cat)}
                  className="p-1 text-rose-600 hover:bg-rose-50 rounded"
                  title="Delete category"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            );
          })}
        </div>
      </Modal>

      {/* Quick Add Supplier Modal */}
      <Modal
        open={supModalOpen}
        title="Quick Add Supplier"
        onClose={() => setSupModalOpen(false)}
        maxWidthClass="max-w-sm"
      >
        <form onSubmit={handleQuickAddSupplier} className="space-y-3">
          <input
            required
            type="text"
            value={supName}
            onChange={(e) => setSupName(e.target.value)}
            placeholder="Supplier / Company Name *"
            className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs"
          />
          <input
            type="text"
            value={supPhone}
            onChange={(e) => setSupPhone(e.target.value)}
            placeholder="WhatsApp / Phone"
            className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs"
          />
          <select
            value={supArea}
            onChange={(e) => setSupArea(e.target.value)}
            className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs bg-white"
          >
            {areas.map((a) => (
              <option key={a} value={a}>
                {a}
              </option>
            ))}
          </select>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setSupModalOpen(false)}
              className="px-3.5 py-2 rounded-lg border border-slate-200 text-xs"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={busy}
              className="px-4 py-2 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold"
            >
              Save Supplier
            </button>
          </div>
        </form>
      </Modal>

      {/* Edit Store Modal */}
      <Modal
        open={Boolean(editingStore)}
        title={`Edit Store: ${editingStore?.name || ''}`}
        onClose={() => setEditingStore(null)}
        maxWidthClass="max-w-sm"
      >
        <form onSubmit={handleSaveStoreEdit} className="space-y-3">
          <div>
            <label className="block text-[11px] font-semibold text-slate-600 mb-1">Store Name *</label>
            <input
              required
              type="text"
              value={editStoreName}
              onChange={(e) => setEditStoreName(e.target.value)}
              className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs"
            />
          </div>
          <div>
            <label className="block text-[11px] font-semibold text-slate-600 mb-1">Code</label>
            <input
              type="text"
              value={editStoreCode}
              onChange={(e) => setEditStoreCode(e.target.value)}
              className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs font-mono uppercase"
            />
          </div>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setEditingStore(null)}
              className="px-3.5 py-2 rounded-lg border border-slate-200 text-xs"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={busy}
              className="px-4 py-2 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold"
            >
              Save
            </button>
          </div>
        </form>
      </Modal>

      {/* Owner-PIN Product Delete Override Modal */}
      <Modal
        open={Boolean(delProdTarget)}
        title={`Delete Product: ${delProdTarget?.name || ''}`}
        onClose={() => {
          setDelProdTarget(null);
          setDelProdPin('');
          setDelProdError('');
        }}
        maxWidthClass="max-w-md"
        footer={
          <>
            <button
              type="button"
              onClick={() => {
                setDelProdTarget(null);
                setDelProdPin('');
                setDelProdError('');
              }}
              className="px-3.5 py-1.5 rounded-lg border border-slate-200 text-xs font-medium"
            >
              Cancel
            </button>
            <button
              type="submit"
              form="delete-product-form"
              disabled={delProdBusy}
              className="px-4 py-1.5 rounded-lg bg-rose-700 hover:bg-rose-800 text-white text-xs font-semibold disabled:opacity-60"
            >
              {delProdBusy ? 'Deleting...' : 'Confirm Delete Product'}
            </button>
          </>
        }
      >
        {delProdTarget && (
          <form id="delete-product-form" onSubmit={handleConfirmDeleteProduct} className="space-y-3">
            <div className="p-3 rounded-lg bg-rose-50 border border-rose-200 text-xs text-rose-900 space-y-1">
              <div className="font-bold flex items-center gap-1.5">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                <span>Product Delete Warning</span>
              </div>
              <p>
                Deleting <strong>{delProdTarget.name}</strong> will remove{' '}
                <strong>{delProdTarget.batchCount}</strong> batch record(s) (
                <strong>{delProdTarget.stockQty}</strong> unit(s) in stock). It is referenced in{' '}
                <strong>{delProdTarget.voucherLineCount}</strong> historical voucher line(s), which remain preserved
                in ledger history. Logged as <code className="font-mono">PRODUCT_DELETED</code>.
              </p>
            </div>
            <div>
              <label className="block text-[11px] font-semibold text-slate-700 mb-1">Owner PIN *</label>
              <input
                type="password"
                autoFocus
                autoComplete="new-password"
                value={delProdPin}
                onChange={(e) => setDelProdPin(e.target.value)}
                placeholder="Enter Owner PIN to confirm"
                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm font-mono"
              />
            </div>
            {delProdError && (
              <div className="text-xs font-medium text-rose-700 bg-rose-50 border border-rose-200 rounded-lg px-3 py-2">
                {delProdError}
              </div>
            )}
          </form>
        )}
      </Modal>
    </div>
  );
}
