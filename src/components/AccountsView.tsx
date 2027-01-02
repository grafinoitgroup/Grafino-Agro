import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  Building2,
  Edit3,
  FileText,
  KeyRound,
  Lock,
  MapPin,
  Menu,
  Plus,
  Power,
  Trash2,
  Unlock,
  UserPlus,
  Users,
} from 'lucide-react';
import { Modal } from './ui/Modal.tsx';
import {
  createArea,
  createPolicy,
  createUser,
  deleteAccount,
  deleteArea,
  deletePolicy,
  deleteUser,
  fetchUsers,
  resetUserPin,
  toggleUserActive,
  updateAccount,
  updatePolicy,
  updateUser,
  verifyOwnerPin,
} from '../lib/api.ts';
import { fmt, formatDrCr, generateIdempotencyKey } from '../lib/format.ts';
import type {
  Account,
  AccountCategory,
  AccountRole,
  ManagedUser,
  Policy,
  SafeUser,
  UserPermissions,
  UserRole,
} from '../types/domain.ts';

type AccountsTab = 'entities' | 'banks' | 'policies' | 'areas' | 'users';

const ALL_ENTITY_ROLES: AccountRole[] = ['Customer', 'Supplier', 'Banking', 'Other'];

interface AccountsViewProps {
  areas: string[];
  accounts: Account[];
  policies: Policy[];
  currentUser: SafeUser;
  onOpenMenu: () => void;
  onBackPos: () => void;
  onNotify: (msg: string, tone?: 'success' | 'warning' | 'error' | 'info') => void;
  onRefresh: () => Promise<void>;
  onCreateAccount: (
    payload: Record<string, unknown>,
    idempotencyKey: string,
    label: string
  ) => Promise<void>;
}

function getEffectiveRoles(a: Account): AccountRole[] {
  if (a.roles?.length) return a.roles;
  if (a.category === 'Bank') return ['Banking'];
  if (a.category === 'Cash') return ['Other'];
  return [a.category as AccountRole];
}

function roleToCategory(roles: AccountRole[]): AccountCategory {
  if (roles.includes('Customer')) return 'Customer';
  if (roles.includes('Supplier')) return 'Supplier';
  if (roles.includes('Banking')) return 'Bank';
  return 'Other';
}

function defaultPermsForRole(role: UserRole): UserPermissions {
  const isOwner = role === 'Owner';
  const isMgr = role === 'Manager';
  const isCash = role === 'Cashier';
  const isStore = role === 'Storekeeper';
  return {
    pos: isOwner || isMgr || isCash,
    dashboard: isOwner,
    inventory: isOwner || isMgr || isStore,
    repack: isOwner || isMgr || isStore,
    expiry_return: isOwner || isMgr || isStore,
    customer_khata: isOwner || isMgr || isCash,
    supplier_khata: isOwner || isMgr,
    ledger: isOwner || isMgr,
    payments: isOwner || isMgr || isCash,
    trial: isOwner || isMgr || isCash,
    accounts: isOwner || isMgr,
    users_admin: isOwner,
    audit: isOwner || isMgr,
    audit_log: isOwner || isMgr,
    purchaseRate: isOwner,
    view_purchase_rates: isOwner,
    approve_credit_override: isOwner || isMgr,
    unlock: isOwner,
    unlock_vouchers: isOwner,
  };
}

export function AccountsView({
  areas,
  accounts,
  policies,
  currentUser,
  onOpenMenu,
  onBackPos,
  onNotify,
  onRefresh,
  onCreateAccount,
}: AccountsViewProps) {
  const canManageUsers = Boolean(currentUser.role === 'Owner' || currentUser.perms.users_admin);
  const [tab, setTab] = useState<AccountsTab>('entities');

  // Entity CRUD state
  const [entitySearch, setEntitySearch] = useState('');
  const [entitiesUnlocked, setEntitiesUnlocked] = useState(false);
  const [unlockModalOpen, setUnlockModalOpen] = useState(false);
  const [unlockPin, setUnlockPin] = useState('');
  const [unlockError, setUnlockError] = useState('');
  const [unlockBusy, setUnlockBusy] = useState(false);
  const [editingAcc, setEditingAcc] = useState<Account | null>(null);
  const [accName, setAccName] = useState('');
  const [accRoles, setAccRoles] = useState<AccountRole[]>(['Customer']);
  const [accPhone, setAccPhone] = useState('');
  const [accArea, setAccArea] = useState(areas[0] || '');
  const [accGuarantor, setAccGuarantor] = useState('');
  const [accLimit, setAccLimit] = useState('');
  const [accOpeningBalance, setAccOpeningBalance] = useState('0');
  const [accOpeningSide, setAccOpeningSide] = useState<'DR' | 'CR'>('DR');
  const [accSideManual, setAccSideManual] = useState(false);
  const [accShowSecondOpening, setAccShowSecondOpening] = useState(false);
  const [accOpeningBalance2, setAccOpeningBalance2] = useState('');
  const [accOpeningSide2, setAccOpeningSide2] = useState<'DR' | 'CR'>('CR');
  const [accSide2Manual, setAccSide2Manual] = useState(false);
  const [accBusy, setAccBusy] = useState(false);

  // Bank CRUD state
  const [editingBank, setEditingBank] = useState<Account | null>(null);
  const [bankName, setBankName] = useState('');
  const [bankCode, setBankCode] = useState('');
  const [bankOpenDr, setBankOpenDr] = useState('0');
  const [bankPhone, setBankPhone] = useState('');
  const [bankBusy, setBankBusy] = useState(false);

  // Policy CRUD state
  const [editingPolicy, setEditingPolicy] = useState<Policy | null>(null);
  const [polCode, setPolCode] = useState('');
  const [polName, setPolName] = useState('');
  const [polType, setPolType] = useState('Cash');
  const [polDisc, setPolDisc] = useState('0');
  const [polBusy, setPolBusy] = useState(false);

  // Area CRUD state
  const [newAreaName, setNewAreaName] = useState('');
  const [areaBusy, setAreaBusy] = useState(false);

  // Users CRUD state (loaded when tab === 'users')
  const [users, setUsers] = useState<ManagedUser[]>([]);
  const [usersLoading, setUsersLoading] = useState(false);
  const [userFormOpen, setUserFormOpen] = useState(false);
  const [editingUser, setEditingUser] = useState<ManagedUser | null>(null);
  const [uName, setUName] = useState('');
  const [uUsername, setUUsername] = useState('');
  const [uPin, setUPin] = useState('');
  const [uRole, setURole] = useState<UserRole>('Cashier');
  const [uBusy, setUBusy] = useState(false);
  const [resetUserTarget, setResetUserTarget] = useState<ManagedUser | null>(null);
  const [resetPinVal, setResetPinVal] = useState('');

  useEffect(() => {
    if (!accArea && areas[0]) setAccArea(areas[0]);
  }, [areas, accArea]);

  useEffect(() => {
    setEntitiesUnlocked(false);
    setUnlockModalOpen(false);
    setUnlockPin('');
    setUnlockError('');
  }, [currentUser.id]);

  const loadUsers = useCallback(async () => {
    if (!canManageUsers) return;
    setUsersLoading(true);
    try {
      const res = await fetchUsers();
      setUsers(res.users);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Could not load users.', 'error');
    } finally {
      setUsersLoading(false);
    }
  }, [canManageUsers, onNotify]);

  useEffect(() => {
    if (tab === 'users' && canManageUsers) {
      loadUsers();
    }
  }, [tab, canManageUsers, loadUsers]);

  const bankAccounts = useMemo(
    () => accounts.filter((a) => a.category === 'Bank' || getEffectiveRoles(a).includes('Banking')),
    [accounts]
  );

  const entityAccounts = useMemo(() => {
    const q = entitySearch.trim().toLowerCase();
    return accounts
      .filter((a) => !a.isSystem)
      .filter((a) => {
        if (!q) return true;
        return `${a.name} ${a.code} ${a.area} ${a.phone} ${getEffectiveRoles(a).join(' ')}`.toLowerCase().includes(q);
      });
  }, [accounts, entitySearch]);

  function defaultSideForRoles(roles: AccountRole[]): 'DR' | 'CR' {
    if (roles.includes('Supplier') && !roles.includes('Customer')) return 'CR';
    return 'DR';
  }

  function resetEntityForm() {
    setEditingAcc(null);
    setAccName('');
    setAccRoles(['Customer']);
    setAccPhone('');
    setAccArea(areas[0] || '');
    setAccGuarantor('');
    setAccLimit('');
    setAccOpeningBalance('0');
    setAccOpeningSide('DR');
    setAccSideManual(false);
    setAccShowSecondOpening(false);
    setAccOpeningBalance2('');
    setAccOpeningSide2('CR');
    setAccSide2Manual(false);
  }

  function startEditAccount(a: Account) {
    setEditingAcc(a);
    setAccName(a.name);
    setAccRoles(getEffectiveRoles(a));
    setAccPhone(a.phone || '');
    setAccArea(a.area || areas[0] || '');
    setAccGuarantor(a.guarantor || '');
    setAccLimit(String(Math.round(Number(a.limitAmount || 0))));
  }

  function applyRoles(next: AccountRole[]) {
    setAccRoles(next);
    const nextPrimarySide = accSideManual ? accOpeningSide : defaultSideForRoles(next);
    if (!accSideManual) {
      setAccOpeningSide(nextPrimarySide);
    }
    if (!accSide2Manual) {
      setAccOpeningSide2(nextPrimarySide === 'DR' ? 'CR' : 'DR');
    }
    if (next.includes('Customer') && next.includes('Supplier')) {
      setAccShowSecondOpening(true);
    }
  }

  function toggleRole(r: AccountRole) {
    setAccRoles((prev) => {
      const next = prev.includes(r)
        ? (() => {
            const filtered = prev.filter((x) => x !== r);
            return filtered.length ? filtered : [r];
          })()
        : [...prev, r];
      const nextPrimarySide = accSideManual ? accOpeningSide : defaultSideForRoles(next);
      if (!accSideManual) {
        setAccOpeningSide(nextPrimarySide);
      }
      if (!accSide2Manual) {
        setAccOpeningSide2(nextPrimarySide === 'DR' ? 'CR' : 'DR');
      }
      if (next.includes('Customer') && next.includes('Supplier')) {
        setAccShowSecondOpening(true);
      }
      return next;
    });
  }

  async function handleSaveEntity(e: React.FormEvent) {
    e.preventDefault();
    if (!accName.trim()) return;
    if (!accRoles.length) {
      onNotify('Select at least one role.', 'warning');
      return;
    }
    setAccBusy(true);
    try {
      const category = roleToCategory(accRoles);
      if (editingAcc) {
        await updateAccount(editingAcc.id, {
          name: accName.trim(),
          category,
          roles: accRoles,
          area: accArea || areas[0] || 'General',
          phone: accPhone.trim(),
          guarantor: accGuarantor.trim(),
          limitAmount: Number(accLimit || 0),
        });
        onNotify(`Updated ${accName.trim()}.`);
        await onRefresh();
      } else {
        const parsedOpen = accOpeningBalance.trim() === '' ? 0 : Math.round(Number(accOpeningBalance.replace(/[^0-9]/g, '') || 0));
        if (!Number.isFinite(parsedOpen) || parsedOpen < 0) {
          onNotify('Enter a valid non-negative integer opening balance.', 'warning');
          setAccBusy(false);
          return;
        }
        const parsedOpen2 =
          accShowSecondOpening && accOpeningBalance2.trim() !== ''
            ? Math.round(Number(accOpeningBalance2.replace(/[^0-9]/g, '') || 0))
            : 0;
        if (!Number.isFinite(parsedOpen2) || parsedOpen2 < 0) {
          onNotify('Enter a valid non-negative integer 2nd opening balance.', 'warning');
          setAccBusy(false);
          return;
        }
        const payload: Record<string, unknown> = {
          name: accName.trim(),
          category,
          roles: accRoles,
          area: accArea || areas[0] || 'General',
          phone: accPhone.trim(),
          guarantor: accGuarantor.trim(),
          limitAmount: Math.round(Math.max(0, Number(accLimit || 0))),
          openingBalance: parsedOpen,
          openingSide: accOpeningSide,
        };
        if (parsedOpen2 > 0) {
          payload.secondaryOpeningBalance = parsedOpen2;
          payload.secondaryOpeningSide = accOpeningSide2;
        }
        await onCreateAccount(
          payload,
          generateIdempotencyKey('acc'),
          `Create entity: ${accName.trim()}`
        );
      }
      resetEntityForm();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to save account.', 'error');
    } finally {
      setAccBusy(false);
    }
  }

  async function handleUnlockEntities(e: React.FormEvent) {
    e.preventDefault();
    if (!unlockPin.trim()) {
      setUnlockError('Enter Owner password / PIN.');
      return;
    }
    setUnlockBusy(true);
    setUnlockError('');
    try {
      await verifyOwnerPin(unlockPin.trim());
      setEntitiesUnlocked(true);
      setUnlockModalOpen(false);
      setUnlockPin('');
      onNotify('All Entities list unlocked for this session.');
    } catch (err) {
      setUnlockError(err instanceof Error ? err.message : 'Invalid Owner password / PIN.');
    } finally {
      setUnlockBusy(false);
    }
  }

  async function handleDeleteAccount(a: Account) {
    try {
      await deleteAccount(a.id);
      onNotify(`Removed ${a.name}.`);
      if (editingAcc?.id === a.id) resetEntityForm();
      if (editingBank?.id === a.id) {
        setEditingBank(null);
        setBankName('');
        setBankCode('');
        setBankOpenDr('0');
        setBankPhone('');
      }
      await onRefresh();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Cannot delete account.', 'error');
    }
  }

  async function handleSaveBank(e: React.FormEvent) {
    e.preventDefault();
    if (!bankName.trim()) return;
    setBankBusy(true);
    try {
      if (editingBank) {
        await updateAccount(editingBank.id, {
          name: bankName.trim(),
          category: 'Bank',
          roles: Array.from(new Set([...getEffectiveRoles(editingBank), 'Banking'])),
          area: editingBank.area || areas[0] || 'City',
          phone: bankPhone.trim(),
          limitAmount: 0,
        });
        onNotify(`Updated bank ${bankName.trim()}.`);
        await onRefresh();
      } else {
        await onCreateAccount(
          {
            name: bankName.trim(),
            code: bankCode.trim() || undefined,
            category: 'Bank',
            roles: ['Banking'],
            area: areas[0] || 'City',
            phone: bankPhone.trim(),
            openDr: Math.max(0, Number(bankOpenDr || 0)),
            limitAmount: 0,
          },
          generateIdempotencyKey('bank'),
          `Add Bank: ${bankName.trim()}`
        );
      }
      setEditingBank(null);
      setBankName('');
      setBankCode('');
      setBankOpenDr('0');
      setBankPhone('');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to save bank.', 'error');
    } finally {
      setBankBusy(false);
    }
  }

  async function handleSavePolicy(e: React.FormEvent) {
    e.preventDefault();
    if (!polCode.trim() || !polName.trim()) return;
    setPolBusy(true);
    try {
      if (editingPolicy) {
        await updatePolicy(editingPolicy.code, {
          name: polName.trim(),
          type: polType.trim() || 'Cash',
          disc: Number(polDisc || 0),
        });
        onNotify(`Updated policy ${editingPolicy.code}.`);
      } else {
        await createPolicy({
          code: polCode.trim().toUpperCase(),
          name: polName.trim(),
          type: polType.trim() || 'Cash',
          disc: Number(polDisc || 0),
        });
        onNotify(`Created policy ${polCode.trim().toUpperCase()}.`);
      }
      setEditingPolicy(null);
      setPolCode('');
      setPolName('');
      setPolType('Cash');
      setPolDisc('0');
      await onRefresh();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Policy save failed.', 'error');
    } finally {
      setPolBusy(false);
    }
  }

  async function handleDeletePolicy(code: string) {
    try {
      await deletePolicy(code);
      onNotify(`Removed policy ${code}.`);
      if (editingPolicy?.code === code) {
        setEditingPolicy(null);
        setPolCode('');
        setPolName('');
        setPolDisc('0');
      }
      await onRefresh();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Cannot delete policy.', 'error');
    }
  }

  async function handleAddArea(e: React.FormEvent) {
    e.preventDefault();
    if (!newAreaName.trim()) return;
    setAreaBusy(true);
    try {
      await createArea(newAreaName.trim());
      setNewAreaName('');
      onNotify(`Added city / area: ${newAreaName.trim()}.`);
      await onRefresh();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to add area.', 'error');
    } finally {
      setAreaBusy(false);
    }
  }

  async function handleDeleteArea(name: string) {
    try {
      await deleteArea(name);
      onNotify(`Removed area: ${name}.`);
      await onRefresh();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to remove area.', 'error');
    }
  }

  async function handleSaveUser(e: React.FormEvent) {
    e.preventDefault();
    setUBusy(true);
    try {
      if (editingUser) {
        await updateUser(editingUser.id, {
          name: uName.trim(),
          role: uRole,
          perms: editingUser.perms,
        });
        onNotify(`Updated user ${uName.trim()}.`);
      } else {
        await createUser({
          name: uName.trim(),
          username: uUsername.trim().toUpperCase(),
          pin: uPin.trim(),
          role: uRole,
          perms: defaultPermsForRole(uRole),
        });
        onNotify(`Created user ${uUsername.trim().toUpperCase()}.`);
      }
      setUserFormOpen(false);
      await loadUsers();
      await onRefresh();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'User save failed.', 'error');
    } finally {
      setUBusy(false);
    }
  }

  async function handleDeleteUser(u: ManagedUser) {
    try {
      await deleteUser(u.id);
      onNotify(`Deleted user ${u.username}.`);
      await loadUsers();
      await onRefresh();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Cannot delete user.', 'error');
    }
  }

  const tabs: Array<{ id: AccountsTab; label: string; icon: React.ComponentType<{ className?: string }>; show: boolean }> = [
    { id: 'entities', label: 'Entities / Accounts', icon: Users, show: true },
    { id: 'banks', label: 'Banks', icon: Building2, show: true },
    { id: 'policies', label: 'Policies', icon: FileText, show: true },
    { id: 'areas', label: 'Cities / Areas', icon: MapPin, show: true },
    { id: 'users', label: 'Users', icon: UserPlus, show: canManageUsers },
  ];

  return (
    <div className="h-full overflow-y-auto bg-slate-50">
      <header className="bg-white border-b border-slate-200 px-5 py-3 flex flex-wrap items-center justify-between gap-3 sticky top-0 z-10">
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
            <h1 className="text-base font-bold text-slate-900">Accounts &amp; Policies</h1>
            <p className="text-[11px] text-slate-500">
              Manage multi-role entities, banks, trade policies, cities/areas, and staff users
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={onBackPos}
          className="px-3.5 py-2 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold flex items-center gap-1.5"
        >
          <ArrowLeft className="w-3.5 h-3.5" />
          <span>Back to POS</span>
        </button>
      </header>

      <div className="p-5 max-w-6xl mx-auto space-y-5">
        {/* Tabs */}
        <div className="flex flex-wrap gap-1.5 bg-white p-1.5 rounded-xl border border-slate-200 w-fit">
          {tabs
            .filter((t) => t.show)
            .map((t) => {
              const Icon = t.icon;
              const active = tab === t.id;
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setTab(t.id)}
                  className={`px-3 py-1.5 rounded-lg text-xs font-semibold inline-flex items-center gap-1.5 whitespace-nowrap transition-colors ${
                    active ? 'bg-slate-900 text-white' : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                  }`}
                >
                  <Icon className="w-3.5 h-3.5" />
                  <span>{t.label}</span>
                </button>
              );
            })}
        </div>

        {/* ENTITIES TAB */}
        {tab === 'entities' && (
          <div className="space-y-4">
            <form onSubmit={handleSaveEntity} className="bg-white p-5 rounded-xl border border-slate-200 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-sm font-bold text-slate-900">
                  {editingAcc ? `Edit Entity: ${editingAcc.name}` : 'Create Multi-Role Entity / Account'}
                </h2>
                {editingAcc && (
                  <button
                    type="button"
                    onClick={resetEntityForm}
                    className="text-xs font-medium text-slate-600 hover:text-slate-900"
                  >
                    Cancel Edit
                  </button>
                )}
              </div>

              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                <input
                  required
                  type="text"
                  value={accName}
                  onChange={(e) => setAccName(e.target.value)}
                  placeholder="Account / Party Name"
                  className="px-3 py-2 border border-slate-300 rounded-lg text-xs"
                />
                <input
                  type="text"
                  value={accPhone}
                  onChange={(e) => setAccPhone(e.target.value)}
                  placeholder="WhatsApp phone (e.g. 92300...)"
                  className="px-3 py-2 border border-slate-300 rounded-lg text-xs"
                />
                <select
                  value={accArea}
                  onChange={(e) => setAccArea(e.target.value)}
                  className="px-3 py-2 border border-slate-300 rounded-lg text-xs bg-white"
                >
                  {areas.map((ar) => (
                    <option key={ar} value={ar}>
                      {ar}
                    </option>
                  ))}
                </select>
                <input
                  type="text"
                  value={accGuarantor}
                  onChange={(e) => setAccGuarantor(e.target.value)}
                  placeholder="Guarantor / C/o (optional)"
                  className="px-3 py-2 border border-slate-300 rounded-lg text-xs"
                />
                <input
                  type="number"
                  min={0}
                  step={1}
                  value={accLimit}
                  onChange={(e) => setAccLimit(e.target.value)}
                  placeholder="Credit Limit (PKR)"
                  className="px-3 py-2 border border-slate-300 rounded-lg text-xs tabular-nums"
                />
                {!editingAcc && (
                  <div className="flex gap-2">
                    <div className="flex-1 min-w-0">
                      <label className="sr-only" htmlFor="acc-opening-balance">
                        Opening Balance (PKR)
                      </label>
                      <input
                        id="acc-opening-balance"
                        type="text"
                        inputMode="numeric"
                        pattern="[0-9]*"
                        value={accOpeningBalance}
                        onChange={(e) => {
                          const digits = e.target.value.replace(/[^0-9]/g, '');
                          setAccOpeningBalance(digits === '' ? '' : String(parseInt(digits, 10)));
                        }}
                        placeholder="Opening Balance (PKR)"
                        aria-label="Opening Balance (PKR)"
                        className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs tabular-nums"
                      />
                    </div>
                    <select
                      aria-label="Opening Balance Side"
                      value={accOpeningSide}
                      onChange={(e) => {
                        const nextSide = e.target.value as 'DR' | 'CR';
                        setAccOpeningSide(nextSide);
                        setAccSideManual(true);
                        if (!accSide2Manual) {
                          setAccOpeningSide2(nextSide === 'DR' ? 'CR' : 'DR');
                        }
                      }}
                      className="px-2.5 py-2 border border-slate-300 rounded-lg text-xs font-semibold bg-white shrink-0"
                    >
                      <option value="DR">Dr</option>
                      <option value="CR">Cr</option>
                    </select>
                  </div>
                )}
              </div>
              {!editingAcc && (
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center gap-2">
                    {!accShowSecondOpening ? (
                      <button
                        type="button"
                        onClick={() => {
                          setAccShowSecondOpening(true);
                          if (!accSide2Manual) {
                            setAccOpeningSide2(accOpeningSide === 'DR' ? 'CR' : 'DR');
                          }
                        }}
                        className="px-2.5 py-1 rounded-lg border border-dashed border-slate-300 bg-slate-50 hover:bg-slate-100 text-[11px] font-semibold text-slate-700 inline-flex items-center gap-1"
                      >
                        <Plus className="w-3 h-3" />
                        <span>Add 2nd Opening (Cr/Dr)</span>
                      </button>
                    ) : (
                      <div className="flex flex-wrap items-center gap-2">
                        <div className="w-56">
                          <label className="sr-only" htmlFor="acc-opening-balance-2">
                            2nd Opening Balance (PKR)
                          </label>
                          <input
                            id="acc-opening-balance-2"
                            type="text"
                            inputMode="numeric"
                            pattern="[0-9]*"
                            value={accOpeningBalance2}
                            onChange={(e) => {
                              const digits = e.target.value.replace(/[^0-9]/g, '');
                              setAccOpeningBalance2(digits === '' ? '' : String(parseInt(digits, 10)));
                            }}
                            placeholder="2nd Opening Balance (optional)"
                            aria-label="2nd Opening Balance (PKR)"
                            className="w-full px-3 py-1.5 border border-slate-300 rounded-lg text-xs tabular-nums"
                          />
                        </div>
                        <select
                          aria-label="2nd Opening Balance Side"
                          value={accOpeningSide2}
                          onChange={(e) => {
                            setAccOpeningSide2(e.target.value as 'DR' | 'CR');
                            setAccSide2Manual(true);
                          }}
                          className="px-2.5 py-1.5 border border-slate-300 rounded-lg text-xs font-semibold bg-white shrink-0"
                        >
                          <option value="DR">Dr</option>
                          <option value="CR">Cr</option>
                        </select>
                        <button
                          type="button"
                          onClick={() => {
                            setAccShowSecondOpening(false);
                            setAccOpeningBalance2('');
                            setAccSide2Manual(false);
                          }}
                          className="text-[11px] font-medium text-slate-500 hover:text-slate-800"
                        >
                          Remove
                        </button>
                      </div>
                    )}
                    {(() => {
                      const p1 = accOpeningBalance.trim() === '' ? 0 : Math.round(Number(accOpeningBalance.replace(/[^0-9]/g, '') || 0));
                      const p2 = accShowSecondOpening && accOpeningBalance2.trim() !== '' ? Math.round(Number(accOpeningBalance2.replace(/[^0-9]/g, '') || 0)) : 0;
                      if (p1 > 0 && p2 > 0) {
                        const netDr = (accOpeningSide === 'DR' ? p1 : 0) + (accOpeningSide2 === 'DR' ? p2 : 0);
                        const netCr = (accOpeningSide === 'CR' ? p1 : 0) + (accOpeningSide2 === 'CR' ? p2 : 0);
                        const net = netDr - netCr;
                        return (
                          <span className="text-[11px] font-medium text-emerald-700 tabular-nums">
                            Net Opening: Rs. {formatDrCr(net)}
                          </span>
                        );
                      }
                      return null;
                    })()}
                  </div>
                  <p className="text-[11px] text-slate-500">
                    Enter manual 2026 register closing balance once when creating the 2027 account; do not re-enter if old vouchers are already imported.
                  </p>
                </div>
              )}

              {/* Multi-role checkboxes */}
              <div className="pt-1 flex flex-wrap items-center gap-3">
                <span className="text-[11px] font-bold text-slate-700">Roles:</span>
                {ALL_ENTITY_ROLES.map((r) => (
                  <label key={r} className="inline-flex items-center gap-1.5 text-xs text-slate-800 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={accRoles.includes(r)}
                      onChange={() => toggleRole(r)}
                      className="rounded border-slate-300 text-emerald-700 focus:ring-emerald-600"
                    />
                    <span>{r}</span>
                  </label>
                ))}
                <button
                  type="button"
                  onClick={() => applyRoles([...ALL_ENTITY_ROLES])}
                  className="px-2 py-0.5 rounded border border-slate-300 bg-slate-50 hover:bg-slate-100 text-[11px] font-semibold text-slate-700"
                >
                  All / Multi
                </button>
                <button
                  type="button"
                  onClick={() => applyRoles(['Customer', 'Supplier'])}
                  className="px-2 py-0.5 rounded border border-slate-300 bg-slate-50 hover:bg-slate-100 text-[11px] font-semibold text-slate-700"
                >
                  Customer + Supplier
                </button>
              </div>

              <div className="pt-1">
                <button
                  type="submit"
                  disabled={accBusy}
                  className="px-4 py-2 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold disabled:opacity-60"
                >
                  {accBusy ? 'Saving...' : editingAcc ? 'Save Entity Changes' : 'Create Entity'}
                </button>
              </div>
            </form>

            {!entitiesUnlocked ? (
              <div className="bg-white rounded-xl border border-slate-200 p-6 flex flex-wrap items-center justify-between gap-4">
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-xl bg-slate-100 border border-slate-200 flex items-center justify-center text-slate-600">
                    <Lock className="w-5 h-5" />
                  </div>
                  <div>
                    <h2 className="text-sm font-bold text-slate-900">All Entities (Locked)</h2>
                    <p className="text-xs text-slate-500">
                      Hidden by default to protect entity directory &amp; balances. Enter Owner password/PIN to view.
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setUnlockPin('');
                    setUnlockError('');
                    setUnlockModalOpen(true);
                  }}
                  className="px-4 py-2 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold inline-flex items-center gap-1.5"
                >
                  <Unlock className="w-3.5 h-3.5" />
                  <span>Unlock with Owner Password</span>
                </button>
              </div>
            ) : (
            <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
              <div className="px-4 py-3 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-bold text-slate-900">All Entities ({entityAccounts.length})</h2>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={entitySearch}
                    onChange={(e) => setEntitySearch(e.target.value)}
                    placeholder="Search name, role, city..."
                    className="px-3 py-1.5 border border-slate-300 rounded-lg text-xs w-56"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      setEntitiesUnlocked(false);
                      setEntitySearch('');
                    }}
                    className="px-3 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 text-xs font-semibold inline-flex items-center gap-1 whitespace-nowrap"
                  >
                    <Lock className="w-3 h-3" />
                    <span>Lock / Hide</span>
                  </button>
                </div>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                    <tr>
                      <th className="px-3 py-2 text-left font-semibold">Code</th>
                      <th className="px-3 py-2 text-left font-semibold">Name</th>
                      <th className="px-3 py-2 text-left font-semibold">Roles</th>
                      <th className="px-3 py-2 text-left font-semibold">City / Area</th>
                      <th className="px-3 py-2 text-right font-semibold">Limit</th>
                      <th className="px-3 py-2 text-right font-semibold">Balance</th>
                      <th className="px-3 py-2 text-right font-semibold">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {entityAccounts.map((a) => (
                      <tr key={a.id} className="hover:bg-slate-50">
                        <td className="px-3 py-2 font-mono text-slate-500">{a.code}</td>
                        <td className="px-3 py-2 font-semibold text-slate-900">{a.name}</td>
                        <td className="px-3 py-2 text-slate-700">{getEffectiveRoles(a).join(', ')}</td>
                        <td className="px-3 py-2 text-slate-600">{a.area}</td>
                        <td className="px-3 py-2 text-right tabular-nums">
                          {a.limitAmount > 0 ? `Rs. ${fmt(a.limitAmount)}` : '-'}
                        </td>
                        <td className="px-3 py-2 text-right tabular-nums font-semibold whitespace-nowrap">
                          Rs. {formatDrCr(a.balance || 0)}
                        </td>
                        <td className="px-3 py-2 text-right whitespace-nowrap space-x-1.5">
                          <button
                            type="button"
                            onClick={() => startEditAccount(a)}
                            className="px-2 py-1 rounded border border-slate-300 bg-white hover:bg-slate-50 text-[11px] font-semibold inline-flex items-center gap-1"
                          >
                            <Edit3 className="w-3 h-3" />
                            <span>Edit</span>
                          </button>
                          {a.category !== 'Cash' && (
                            <button
                              type="button"
                              onClick={() => handleDeleteAccount(a)}
                              className="px-2 py-1 rounded border border-rose-200 bg-rose-50 hover:bg-rose-100 text-rose-700 text-[11px] font-semibold inline-flex items-center gap-1"
                            >
                              <Trash2 className="w-3 h-3" />
                              <span>Remove</span>
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
            )}
          </div>
        )}

        {/* BANKS TAB */}
        {tab === 'banks' && (
          <div className="space-y-4">
            <form onSubmit={handleSaveBank} className="bg-white p-5 rounded-xl border border-slate-200 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-sm font-bold text-slate-900">
                  {editingBank ? `Edit Bank: ${editingBank.name}` : 'Add Bank Account'}
                </h2>
                {editingBank && (
                  <button
                    type="button"
                    onClick={() => {
                      setEditingBank(null);
                      setBankName('');
                      setBankCode('');
                      setBankOpenDr('0');
                      setBankPhone('');
                    }}
                    className="text-xs text-slate-600 hover:text-slate-900"
                  >
                    Cancel Edit
                  </button>
                )}
              </div>
              <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
                <input
                  required
                  value={bankName}
                  onChange={(e) => setBankName(e.target.value)}
                  placeholder="Bank Name (e.g. Meezan Bank Main)"
                  className="px-3 py-2 border border-slate-300 rounded-lg text-xs"
                />
                <input
                  disabled={Boolean(editingBank)}
                  value={bankCode}
                  onChange={(e) => setBankCode(e.target.value)}
                  placeholder="Account Code / IBAN Suffix"
                  className="px-3 py-2 border border-slate-300 rounded-lg text-xs font-mono disabled:bg-slate-100"
                />
                <input
                  value={bankPhone}
                  onChange={(e) => setBankPhone(e.target.value)}
                  placeholder="Branch Contact / Note"
                  className="px-3 py-2 border border-slate-300 rounded-lg text-xs"
                />
                {!editingBank && (
                  <input
                    type="number"
                    min={0}
                    value={bankOpenDr}
                    onChange={(e) => setBankOpenDr(e.target.value)}
                    placeholder="Opening Balance (PKR)"
                    className="px-3 py-2 border border-slate-300 rounded-lg text-xs tabular-nums"
                  />
                )}
              </div>
              <button
                type="submit"
                disabled={bankBusy}
                className="px-4 py-2 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold disabled:opacity-60 inline-flex items-center gap-1.5"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>{bankBusy ? 'Saving...' : editingBank ? 'Save Bank' : 'Add Bank'}</span>
              </button>
            </form>

            <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
              <div className="px-4 py-3 border-b border-slate-200">
                <h2 className="text-sm font-bold text-slate-900">Active Banks ({bankAccounts.length})</h2>
              </div>
              <div className="overflow-x-auto">
              <table className="w-full min-w-[580px] text-xs">
                <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                  <tr>
                    <th className="px-4 py-2 text-left font-semibold">Code</th>
                    <th className="px-4 py-2 text-left font-semibold">Bank Name</th>
                    <th className="px-4 py-2 text-left font-semibold">Contact / Note</th>
                    <th className="px-4 py-2 text-right font-semibold">Current Balance</th>
                    <th className="px-4 py-2 text-right font-semibold">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {bankAccounts.map((b) => (
                    <tr key={b.id} className="hover:bg-slate-50">
                      <td className="px-4 py-2.5 font-mono text-slate-500">{b.code}</td>
                      <td className="px-4 py-2.5 font-semibold text-slate-900">{b.name}</td>
                      <td className="px-4 py-2.5 text-slate-600">{b.phone || '-'}</td>
                      <td className="px-4 py-2.5 text-right font-bold tabular-nums text-emerald-800 whitespace-nowrap">
                        Rs. {formatDrCr(b.balance ?? 0)}
                      </td>
                      <td className="px-4 py-2.5 text-right space-x-1.5 whitespace-nowrap">
                        <button
                          type="button"
                          onClick={() => {
                            setEditingBank(b);
                            setBankName(b.name);
                            setBankCode(b.code);
                            setBankPhone(b.phone || '');
                          }}
                          className="px-2 py-1 rounded border border-slate-300 bg-white hover:bg-slate-50 text-[11px] font-semibold"
                        >
                          Edit
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDeleteAccount(b)}
                          className="px-2 py-1 rounded border border-rose-200 bg-rose-50 hover:bg-rose-100 text-rose-700 text-[11px] font-semibold"
                        >
                          Remove
                        </button>
                      </td>
                    </tr>
                  ))}
                  {!bankAccounts.length && (
                    <tr>
                      <td colSpan={5} className="py-8 text-center text-slate-400">
                        No banks added yet.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
              </div>
            </div>
          </div>
        )}

        {/* POLICIES TAB */}
        {tab === 'policies' && (
          <div className="space-y-4">
            <form onSubmit={handleSavePolicy} className="bg-white p-5 rounded-xl border border-slate-200 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-sm font-bold text-slate-900">
                  {editingPolicy ? `Edit Policy: ${editingPolicy.code}` : 'Add Trade Policy'}
                </h2>
                {editingPolicy && (
                  <button
                    type="button"
                    onClick={() => {
                      setEditingPolicy(null);
                      setPolCode('');
                      setPolName('');
                      setPolType('Cash');
                      setPolDisc('0');
                    }}
                    className="text-xs text-slate-600 hover:text-slate-900"
                  >
                    Cancel Edit
                  </button>
                )}
              </div>
              <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
                <input
                  required
                  disabled={Boolean(editingPolicy)}
                  value={polCode}
                  onChange={(e) => setPolCode(e.target.value.toUpperCase())}
                  placeholder="Code (e.g. RABI-27)"
                  className="px-3 py-2 border border-slate-300 rounded-lg text-xs font-mono uppercase disabled:bg-slate-100"
                />
                <input
                  required
                  value={polName}
                  onChange={(e) => setPolName(e.target.value)}
                  placeholder="Policy Name"
                  className="px-3 py-2 border border-slate-300 rounded-lg text-xs"
                />
                <select
                  value={polType}
                  onChange={(e) => setPolType(e.target.value)}
                  className="px-3 py-2 border border-slate-300 rounded-lg text-xs bg-white"
                >
                  <option value="Cash">Cash</option>
                  <option value="Credit">Credit</option>
                  <option value="Seasonal">Seasonal</option>
                  <option value="Company">Company</option>
                </select>
                <input
                  type="number"
                  min={0}
                  max={100}
                  step="0.5"
                  value={polDisc}
                  onChange={(e) => setPolDisc(e.target.value)}
                  placeholder="Default Disc %"
                  className="px-3 py-2 border border-slate-300 rounded-lg text-xs tabular-nums"
                />
              </div>
              <button
                type="submit"
                disabled={polBusy}
                className="px-4 py-2 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold disabled:opacity-60"
              >
                {polBusy ? 'Saving...' : editingPolicy ? 'Save Policy' : 'Add Policy'}
              </button>
            </form>

            <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
              <div className="px-4 py-3 border-b border-slate-200">
                <h2 className="text-sm font-bold text-slate-900">Trade Policies ({policies.length})</h2>
              </div>
              <div className="overflow-x-auto">
              <table className="w-full min-w-[540px] text-xs">
                <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                  <tr>
                    <th className="px-4 py-2 text-left font-semibold">Code</th>
                    <th className="px-4 py-2 text-left font-semibold">Name</th>
                    <th className="px-4 py-2 text-left font-semibold">Type</th>
                    <th className="px-4 py-2 text-right font-semibold">Default Disc</th>
                    <th className="px-4 py-2 text-right font-semibold">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {policies.map((p) => (
                    <tr key={p.code} className="hover:bg-slate-50">
                      <td className="px-4 py-2.5 font-mono font-bold text-slate-900">{p.code}</td>
                      <td className="px-4 py-2.5 text-slate-800">{p.name}</td>
                      <td className="px-4 py-2.5 text-slate-600">{p.type}</td>
                      <td className="px-4 py-2.5 text-right tabular-nums font-semibold">{p.disc}%</td>
                      <td className="px-4 py-2.5 text-right space-x-1.5 whitespace-nowrap">
                        <button
                          type="button"
                          onClick={() => {
                            setEditingPolicy(p);
                            setPolCode(p.code);
                            setPolName(p.name);
                            setPolType(p.type);
                            setPolDisc(String(p.disc));
                          }}
                          className="px-2 py-1 rounded border border-slate-300 bg-white hover:bg-slate-50 text-[11px] font-semibold"
                        >
                          Edit
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDeletePolicy(p.code)}
                          className="px-2 py-1 rounded border border-rose-200 bg-rose-50 hover:bg-rose-100 text-rose-700 text-[11px] font-semibold"
                        >
                          Remove
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              </div>
            </div>
          </div>
        )}

        {/* AREAS / CITIES TAB */}
        {tab === 'areas' && (
          <div className="space-y-4">
            <form onSubmit={handleAddArea} className="bg-white p-5 rounded-xl border border-slate-200 flex flex-wrap items-end gap-3">
              <div className="flex-1 min-w-[220px]">
                <label className="block text-[11px] font-semibold text-slate-700 mb-1">Add City / Village / Area</label>
                <input
                  required
                  value={newAreaName}
                  onChange={(e) => setNewAreaName(e.target.value)}
                  placeholder="e.g. Chishtian, Fort Abbas, Chak 142..."
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs"
                />
              </div>
              <button
                type="submit"
                disabled={areaBusy}
                className="px-4 py-2 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold disabled:opacity-60 inline-flex items-center gap-1.5"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>{areaBusy ? 'Adding...' : 'Add Area'}</span>
              </button>
            </form>

            <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
              <div className="px-4 py-3 border-b border-slate-200">
                <h2 className="text-sm font-bold text-slate-900">Cities &amp; Areas ({areas.length})</h2>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-2 p-4">
                {areas.map((area) => (
                  <div
                    key={area}
                    className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg border border-slate-200 bg-slate-50"
                  >
                    <span className="text-xs font-semibold text-slate-800 truncate">{area}</span>
                    <button
                      type="button"
                      onClick={() => handleDeleteArea(area)}
                      aria-label={`Remove ${area}`}
                      className="p-1 rounded text-rose-600 hover:bg-rose-100"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}

        {/* USERS TAB */}
        {tab === 'users' && canManageUsers && (
          <div className="space-y-4">
            <div className="flex items-center justify-between">
              <p className="text-xs text-slate-600">
                Add, edit, disable, reset PIN, or remove staff users. The last active Owner cannot be disabled or deleted.
              </p>
              <button
                type="button"
                onClick={() => {
                  setEditingUser(null);
                  setUName('');
                  setUUsername('');
                  setUPin('');
                  setURole('Cashier');
                  setUserFormOpen(true);
                }}
                className="px-3.5 py-2 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold inline-flex items-center gap-1.5"
              >
                <UserPlus className="w-3.5 h-3.5" />
                <span>Add User</span>
              </button>
            </div>

            <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
              {usersLoading ? (
                <div className="p-8 text-center text-xs text-slate-400">Loading users...</div>
              ) : (
                <div className="overflow-x-auto">
                <table className="w-full min-w-[560px] text-xs">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                    <tr>
                      <th className="px-4 py-2.5 text-left font-semibold">Staff</th>
                      <th className="px-4 py-2.5 text-left font-semibold">Role</th>
                      <th className="px-4 py-2.5 text-left font-semibold">Status</th>
                      <th className="px-4 py-2.5 text-right font-semibold">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {users.map((u) => (
                      <tr key={u.id} className={!u.isActive ? 'bg-slate-50 opacity-70' : 'hover:bg-slate-50'}>
                        <td className="px-4 py-2.5">
                          <div className="font-semibold text-slate-900">
                            {u.name}
                            {u.id === currentUser.id && <span className="text-[11px] text-emerald-700 font-normal"> · You</span>}
                          </div>
                          <div className="font-mono text-[11px] text-slate-500">{u.username}</div>
                        </td>
                        <td className="px-4 py-2.5 font-medium">{u.role}</td>
                        <td className="px-4 py-2.5">
                          <span className={u.isActive ? 'text-emerald-700 font-semibold' : 'text-rose-700 font-semibold'}>
                            {u.isActive ? 'Active' : 'Disabled'}
                          </span>
                        </td>
                        <td className="px-4 py-2.5 text-right space-x-1.5 whitespace-nowrap">
                          <button
                            type="button"
                            onClick={() => {
                              setEditingUser(u);
                              setUName(u.name);
                              setUUsername(u.username);
                              setURole(u.role);
                              setUserFormOpen(true);
                            }}
                            className="px-2 py-1 rounded border border-slate-300 bg-white hover:bg-slate-50 text-[11px] font-semibold"
                          >
                            Edit
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setResetUserTarget(u);
                              setResetPinVal('');
                            }}
                            className="px-2 py-1 rounded border border-slate-300 bg-white hover:bg-slate-50 text-[11px] font-semibold inline-flex items-center gap-1"
                          >
                            <KeyRound className="w-3 h-3" />
                            <span>PIN</span>
                          </button>
                          <button
                            type="button"
                            onClick={async () => {
                              try {
                                const res = await toggleUserActive(u.id);
                                onNotify(`${u.name} is now ${res.isActive ? 'Active' : 'Disabled'}.`);
                                await loadUsers();
                                await onRefresh();
                              } catch (err) {
                                onNotify(err instanceof Error ? err.message : 'Action blocked.', 'error');
                              }
                            }}
                            className="px-2 py-1 rounded border border-slate-300 bg-white hover:bg-slate-50 text-[11px] font-semibold inline-flex items-center gap-1"
                          >
                            <Power className="w-3 h-3" />
                            <span>{u.isActive ? 'Disable' : 'Enable'}</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => handleDeleteUser(u)}
                            className="px-2 py-1 rounded border border-rose-200 bg-rose-50 hover:bg-rose-100 text-rose-700 text-[11px] font-semibold inline-flex items-center gap-1"
                          >
                            <Trash2 className="w-3 h-3" />
                            <span>Remove</span>
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* User Add / Edit Modal */}
      <Modal
        open={userFormOpen}
        title={editingUser ? `Edit User: ${editingUser.username}` : 'Add Staff User'}
        onClose={() => setUserFormOpen(false)}
        maxWidthClass="max-w-md"
        footer={
          <>
            <button type="button" onClick={() => setUserFormOpen(false)} className="px-3.5 py-1.5 rounded-lg border border-slate-200 text-xs">
              Cancel
            </button>
            <button type="submit" form="acc-user-form" disabled={uBusy} className="px-4 py-1.5 rounded-lg bg-emerald-700 text-white text-xs font-semibold disabled:opacity-60">
              {uBusy ? 'Saving...' : 'Save User'}
            </button>
          </>
        }
      >
        <form id="acc-user-form" onSubmit={handleSaveUser} className="space-y-3">
          <input
            required
            value={uName}
            onChange={(e) => setUName(e.target.value)}
            placeholder="Full Name"
            className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs"
          />
          <input
            required
            disabled={Boolean(editingUser)}
            value={uUsername}
            onChange={(e) => setUUsername(e.target.value.toUpperCase())}
            placeholder="Username / Staff ID"
            className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs font-mono uppercase disabled:bg-slate-100"
          />
          <select
            value={uRole}
            onChange={(e) => setURole(e.target.value as UserRole)}
            className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs bg-white"
          >
            <option value="Owner">Owner</option>
            <option value="Manager">Manager</option>
            <option value="Cashier">Cashier</option>
            <option value="Storekeeper">Storekeeper</option>
          </select>
          {!editingUser && (
            <input
              required
              type="password"
              minLength={4}
              maxLength={16}
              value={uPin}
              onChange={(e) => setUPin(e.target.value)}
              placeholder="Initial PIN (4-16 chars)"
              className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs font-mono"
            />
          )}
        </form>
      </Modal>

      {/* Reset PIN Modal */}
      <Modal
        open={Boolean(resetUserTarget)}
        title={`Reset PIN: ${resetUserTarget?.name || ''}`}
        onClose={() => setResetUserTarget(null)}
        maxWidthClass="max-w-sm"
        footer={
          <>
            <button type="button" onClick={() => setResetUserTarget(null)} className="px-3.5 py-1.5 rounded-lg border border-slate-200 text-xs">
              Cancel
            </button>
            <button
              type="button"
              onClick={async () => {
                if (!resetUserTarget || resetPinVal.trim().length < 4) return;
                try {
                  await resetUserPin(resetUserTarget.id, resetPinVal.trim());
                  onNotify(`PIN reset for ${resetUserTarget.name}.`);
                  setResetUserTarget(null);
                  setResetPinVal('');
                } catch (err) {
                  onNotify(err instanceof Error ? err.message : 'PIN reset failed.', 'error');
                }
              }}
              className="px-4 py-1.5 rounded-lg bg-slate-900 text-white text-xs font-semibold"
            >
              Update PIN
            </button>
          </>
        }
      >
        <input
          type="password"
          minLength={4}
          maxLength={16}
          value={resetPinVal}
          onChange={(e) => setResetPinVal(e.target.value)}
          placeholder="New PIN (4-16 chars)"
          className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm font-mono"
        />
      </Modal>

      {/* Unlock All Entities (Owner Password / PIN Gate) */}
      <Modal
        open={unlockModalOpen}
        title="Unlock All Entities"
        onClose={() => {
          setUnlockModalOpen(false);
          setUnlockPin('');
          setUnlockError('');
        }}
        maxWidthClass="max-w-sm"
        footer={
          <>
            <button
              type="button"
              onClick={() => {
                setUnlockModalOpen(false);
                setUnlockPin('');
                setUnlockError('');
              }}
              className="px-3.5 py-1.5 rounded-lg border border-slate-200 text-xs font-medium"
            >
              Cancel
            </button>
            <button
              type="submit"
              form="unlock-entities-form"
              disabled={unlockBusy}
              className="px-4 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold disabled:opacity-60"
            >
              {unlockBusy ? 'Verifying...' : 'Unlock'}
            </button>
          </>
        }
      >
        <form id="unlock-entities-form" onSubmit={handleUnlockEntities} className="space-y-3">
          <p className="text-xs text-slate-600">
            Enter the Owner password / PIN to reveal the All Entities directory for this session.
          </p>
          <input
            type="password"
            autoFocus
            autoComplete="new-password"
            value={unlockPin}
            onChange={(e) => setUnlockPin(e.target.value)}
            placeholder="Owner Password / PIN"
            className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm font-mono"
          />
          {unlockError && (
            <div className="text-xs font-medium text-rose-700 bg-rose-50 border border-rose-200 rounded-lg px-3 py-2">
              {unlockError}
            </div>
          )}
        </form>
      </Modal>
    </div>
  );
}
