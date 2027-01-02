import React, { useCallback, useEffect, useState } from 'react';
import {
  ArrowLeft,
  Edit3,
  KeyRound,
  LogOut,
  Menu,
  Power,
  ShieldCheck,
  UserPlus,
} from 'lucide-react';
import { Modal } from './ui/Modal.tsx';
import {
  createUser,
  fetchUsers,
  resetUserPin,
  toggleUserActive,
  updateUser,
} from '../lib/api.ts';
import type { ManagedUser, SafeUser, UserPermissions, UserRole } from '../types/domain.ts';

interface UsersViewProps {
  currentUser: SafeUser;
  onOpenMenu: () => void;
  onBackPos: () => void;
  onLogout: () => void;
  onNotify: (msg: string, tone?: 'success' | 'warning' | 'error' | 'info') => void;
  onUsersChanged: () => Promise<void>;
}

const PERM_GROUPS: Array<{
  title: string;
  items: Array<{ key: keyof UserPermissions; label: string; ownerSensitive?: boolean }>;
}> = [
  {
    title: 'Billing & Inventory',
    items: [
      { key: 'pos', label: 'POS Billing' },
      { key: 'inventory', label: 'Inventory & Stock' },
      { key: 'repack', label: 'Carton-to-Bottle Repack' },
      { key: 'expiry_return', label: 'Supplier Expiry Return' },
    ],
  },
  {
    title: 'Khata, Ledger & Payments',
    items: [
      { key: 'customer_khata', label: 'Customer Khata' },
      { key: 'supplier_khata', label: 'Supplier Khata' },
      { key: 'ledger', label: '15-Col Partner Ledger' },
      { key: 'payments', label: 'Receive / Pay (Khata)' },
      { key: 'expenses', label: 'Shop Expenses' },
      { key: 'trial', label: 'Trial Balance & Udhar' },
      { key: 'accounts', label: 'Accounts & Policies' },
      { key: 'grafino_ai', label: 'Grafino 2.0 (AI)' },
    ],
  },
  {
    title: 'Owner & Security Controls',
    items: [
      { key: 'dashboard', label: 'Owner Dashboard', ownerSensitive: true },
      { key: 'view_purchase_rates', label: 'View Purchase Rates', ownerSensitive: true },
      { key: 'approve_credit_override', label: 'Approve Credit Overrides', ownerSensitive: true },
      { key: 'unlock_vouchers', label: 'Unlock Vouchers', ownerSensitive: true },
      { key: 'audit_log', label: 'Audit & Override Logs' },
      { key: 'users_admin', label: 'User Management Admin', ownerSensitive: true },
    ],
  },
];

function roleDefaults(role: UserRole): UserPermissions {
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
    expenses: isOwner || isMgr,
    grafino_ai: isOwner || isMgr || isCash,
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

export function UsersView({
  currentUser,
  onOpenMenu,
  onBackPos,
  onLogout,
  onNotify,
  onUsersChanged,
}: UsersViewProps) {
  const [users, setUsers] = useState<ManagedUser[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  // Create / Edit User modal
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<ManagedUser | null>(null);
  const [name, setName] = useState('');
  const [username, setUsername] = useState('');
  const [pin, setPin] = useState('');
  const [role, setRole] = useState<UserRole>('Cashier');
  const [perms, setPerms] = useState<UserPermissions>(roleDefaults('Cashier'));
  const [busy, setBusy] = useState(false);

  // Reset PIN modal
  const [resetTarget, setResetTarget] = useState<ManagedUser | null>(null);
  const [newPin, setNewPin] = useState('');
  const [resetBusy, setResetBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await fetchUsers();
      setUsers(res.users);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load users.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  function openCreate() {
    setEditing(null);
    setName('');
    setUsername('');
    setPin('');
    setRole('Cashier');
    setPerms(roleDefaults('Cashier'));
    setFormOpen(true);
  }

  function openEdit(u: ManagedUser) {
    setEditing(u);
    setName(u.name);
    setUsername(u.username);
    setPin('');
    setRole(u.role);
    setPerms({ ...roleDefaults(u.role), ...u.perms });
    setFormOpen(true);
  }

  function togglePerm(key: keyof UserPermissions) {
    setPerms((prev) => {
      const nextVal = !prev[key];
      const next: UserPermissions = { ...prev, [key]: nextVal };
      if (key === 'audit_log' || key === 'audit') {
        next.audit = nextVal;
        next.audit_log = nextVal;
      }
      if (key === 'view_purchase_rates' || key === 'purchaseRate') {
        next.purchaseRate = nextVal;
        next.view_purchase_rates = nextVal;
      }
      if (key === 'unlock_vouchers' || key === 'unlock') {
        next.unlock = nextVal;
        next.unlock_vouchers = nextVal;
      }
      return next;
    });
  }

  async function handleSaveUser(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      if (editing) {
        await updateUser(editing.id, { name: name.trim(), role, perms });
        onNotify(`Updated user ${name.trim()}.`);
      } else {
        await createUser({
          name: name.trim(),
          username: username.trim().toUpperCase(),
          pin: pin.trim(),
          role,
          perms,
        });
        onNotify(`Created ${role} user ${username.trim().toUpperCase()}.`);
      }
      setFormOpen(false);
      await load();
      await onUsersChanged();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to save user.', 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handleResetPin(e: React.FormEvent) {
    e.preventDefault();
    if (!resetTarget) return;
    setResetBusy(true);
    try {
      await resetUserPin(resetTarget.id, newPin.trim());
      onNotify(`PIN reset for ${resetTarget.name}. Active sessions revoked.`);
      setResetTarget(null);
      setNewPin('');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to reset PIN.', 'error');
    } finally {
      setResetBusy(false);
    }
  }

  async function handleToggleActive(u: ManagedUser) {
    try {
      const res = await toggleUserActive(u.id);
      onNotify(`${u.name} is now ${res.isActive ? 'Active' : 'Disabled'}.`);
      await load();
      await onUsersChanged();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Action blocked.', 'error');
    }
  }

  function countEnabledPerms(u: ManagedUser): number {
    const keys: Array<keyof UserPermissions> = [
      'pos', 'dashboard', 'inventory', 'repack', 'expiry_return',
      'customer_khata', 'supplier_khata', 'ledger', 'payments', 'expenses', 'trial',
      'accounts', 'grafino_ai', 'users_admin', 'audit_log', 'view_purchase_rates',
      'approve_credit_override', 'unlock_vouchers',
    ];
    return keys.filter((k) => Boolean(u.perms[k])).length;
  }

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
            <h1 className="text-base font-bold text-slate-900">User Management &amp; Access Control</h1>
            <p className="text-[11px] text-slate-500">
              Owner/Admin only · Granular permissions, PIN resets, and last-Owner protection
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={openCreate}
            className="px-3 py-2 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold inline-flex items-center gap-1.5 whitespace-nowrap"
          >
            <UserPlus className="w-3.5 h-3.5" />
            <span>Add User</span>
          </button>
          <button
            type="button"
            onClick={onBackPos}
            className="px-3 py-2 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold inline-flex items-center gap-1.5 whitespace-nowrap"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span>POS</span>
          </button>
          <button
            type="button"
            onClick={onLogout}
            className="px-3 py-2 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 text-xs font-semibold inline-flex items-center gap-1.5 whitespace-nowrap"
          >
            <LogOut className="w-3.5 h-3.5" />
            <span>Logout</span>
          </button>
        </div>
      </header>

      <div className="p-5 max-w-6xl mx-auto space-y-4">
        {loading && <div className="h-48 bg-white rounded-xl border border-slate-200 animate-pulse" />}
        {!loading && error && (
          <div className="p-4 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs">{error}</div>
        )}

        {!loading && !error && (
          <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                  <tr>
                    <th className="px-4 py-2.5 text-left font-semibold">Staff Member</th>
                    <th className="px-4 py-2.5 text-left font-semibold">Role</th>
                    <th className="px-4 py-2.5 text-left font-semibold">Status</th>
                    <th className="px-4 py-2.5 text-left font-semibold">Access Scope</th>
                    <th className="px-4 py-2.5 text-right font-semibold">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {users.map((u) => (
                    <tr key={u.id} className={!u.isActive ? 'bg-slate-50/70 opacity-75' : 'hover:bg-slate-50'}>
                      <td className="px-4 py-3">
                        <div className="font-semibold text-slate-900">
                          {u.name}
                          {u.id === currentUser.id ? <span className="text-[11px] font-normal text-emerald-700"> · You</span> : null}
                        </div>
                        <div className="font-mono text-[11px] text-slate-500">{u.username}</div>
                      </td>
                      <td className="px-4 py-3 font-medium text-slate-800 whitespace-nowrap">{u.role}</td>
                      <td className="px-4 py-3 whitespace-nowrap">
                        <span className={`font-semibold ${u.isActive ? 'text-emerald-700' : 'text-rose-700'}`}>
                          {u.isActive ? 'Active' : 'Disabled'}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-slate-600 tabular-nums">
                        {countEnabledPerms(u)} / 18 permissions
                        {u.perms.view_purchase_rates ? ' · Purchase Rates' : ''}
                        {u.perms.approve_credit_override ? ' · Override PIN' : ''}
                      </td>
                      <td className="px-4 py-3 text-right whitespace-nowrap space-x-1.5">
                        <button
                          type="button"
                          onClick={() => openEdit(u)}
                          className="px-2.5 py-1 rounded-md border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 text-[11px] font-semibold inline-flex items-center gap-1"
                        >
                          <Edit3 className="w-3 h-3" />
                          <span>Edit / Perms</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setResetTarget(u);
                            setNewPin('');
                          }}
                          className="px-2.5 py-1 rounded-md border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 text-[11px] font-semibold inline-flex items-center gap-1"
                        >
                          <KeyRound className="w-3 h-3" />
                          <span>Reset PIN</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => handleToggleActive(u)}
                          className={`px-2.5 py-1 rounded-md text-[11px] font-semibold inline-flex items-center gap-1 ${
                            u.isActive
                              ? 'bg-rose-50 border border-rose-200 text-rose-800 hover:bg-rose-100'
                              : 'bg-emerald-50 border border-emerald-200 text-emerald-800 hover:bg-emerald-100'
                          }`}
                        >
                          <Power className="w-3 h-3" />
                          <span>{u.isActive ? 'Disable' : 'Activate'}</span>
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>

      {/* Add / Edit User Modal */}
      <Modal
        open={formOpen}
        title={editing ? `Edit User: ${editing.username}` : 'Create New Staff User'}
        onClose={() => setFormOpen(false)}
        maxWidthClass="max-w-2xl"
        footer={
          <>
            <button
              type="button"
              onClick={() => setFormOpen(false)}
              className="px-3.5 py-1.5 rounded-lg border border-slate-200 text-xs font-medium"
            >
              Cancel
            </button>
            <button
              type="submit"
              form="user-admin-form"
              disabled={busy}
              className="px-4 py-1.5 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold disabled:opacity-60"
            >
              {busy ? 'Saving...' : editing ? 'Save Changes' : 'Create User'}
            </button>
          </>
        }
      >
        <form id="user-admin-form" onSubmit={handleSaveUser} className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label className="block text-[11px] font-semibold text-slate-700 mb-1">Full Name</label>
              <input
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. Salman Khan"
                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs"
              />
            </div>
            <div>
              <label className="block text-[11px] font-semibold text-slate-700 mb-1">Staff ID / Username</label>
              <input
                required
                disabled={Boolean(editing)}
                value={username}
                onChange={(e) => setUsername(e.target.value.toUpperCase())}
                placeholder="e.g. CASH2"
                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs font-mono uppercase disabled:bg-slate-100"
              />
            </div>
            <div>
              <label className="block text-[11px] font-semibold text-slate-700 mb-1">Role</label>
              <select
                value={role}
                onChange={(e) => {
                  const r = e.target.value as UserRole;
                  setRole(r);
                  if (!editing) setPerms(roleDefaults(r));
                }}
                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs bg-white"
              >
                <option value="Owner">Owner</option>
                <option value="Manager">Manager</option>
                <option value="Cashier">Cashier</option>
                <option value="Storekeeper">Storekeeper</option>
              </select>
            </div>
          </div>

          {!editing && (
            <div className="max-w-xs">
              <label className="block text-[11px] font-semibold text-slate-700 mb-1">Initial PIN (4–16 chars)</label>
              <input
                required
                minLength={4}
                maxLength={16}
                type="password"
                value={pin}
                onChange={(e) => setPin(e.target.value)}
                placeholder="Enter PIN"
                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs font-mono"
              />
            </div>
          )}

          <div className="space-y-3 pt-2 border-t border-slate-200">
            <div className="flex items-center gap-1.5 text-xs font-bold text-slate-900">
              <ShieldCheck className="w-4 h-4 text-emerald-700" />
              <span>Granular Permissions</span>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              {PERM_GROUPS.map((g) => (
                <div key={g.title} className="space-y-1.5">
                  <div className="text-[11px] font-bold text-slate-600">{g.title}</div>
                  {g.items.map((it) => (
                    <label key={it.key} className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={Boolean(perms[it.key])}
                        onChange={() => togglePerm(it.key)}
                        className="rounded border-slate-300 text-emerald-700 focus:ring-emerald-600"
                      />
                      <span className={it.ownerSensitive ? 'font-medium text-slate-900' : ''}>{it.label}</span>
                    </label>
                  ))}
                </div>
              ))}
            </div>
          </div>
        </form>
      </Modal>

      {/* Reset PIN Modal */}
      <Modal
        open={Boolean(resetTarget)}
        title={`Reset PIN: ${resetTarget?.name || ''}`}
        onClose={() => setResetTarget(null)}
        maxWidthClass="max-w-sm"
        footer={
          <>
            <button
              type="button"
              onClick={() => setResetTarget(null)}
              className="px-3.5 py-1.5 rounded-lg border border-slate-200 text-xs font-medium"
            >
              Cancel
            </button>
            <button
              type="submit"
              form="reset-pin-form"
              disabled={resetBusy}
              className="px-4 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold disabled:opacity-60"
            >
              {resetBusy ? 'Updating...' : 'Save New PIN'}
            </button>
          </>
        }
      >
        <form id="reset-pin-form" onSubmit={handleResetPin} className="space-y-3">
          <p className="text-[11px] text-slate-600">
            Setting a new PIN immediately revokes existing active sessions for{' '}
            <strong>{resetTarget?.username}</strong>.
          </p>
          <div>
            <label className="block text-[11px] font-semibold text-slate-700 mb-1">New PIN (4–16 chars)</label>
            <input
              required
              minLength={4}
              maxLength={16}
              type="password"
              autoFocus
              value={newPin}
              onChange={(e) => setNewPin(e.target.value)}
              className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm font-mono tracking-widest"
            />
          </div>
        </form>
      </Modal>
    </div>
  );
}
