import React from 'react';
import {
  BookOpen,
  FileSpreadsheet,
  KeyRound,
  LayoutDashboard,
  LogOut,
  MessageSquare,
  Package,
  Receipt,
  Settings,
  ShieldCheck,
  ShoppingCart,
  Sprout,
  UserCog,
  Users,
  X,
} from 'lucide-react';
import { BrandingFooter } from './BrandingFooter.tsx';
import type { SafeUser } from '../types/domain.ts';

export type ViewId = 'pos' | 'dashboard' | 'khata' | 'inventory' | 'ledger' | 'expense' | 'accounts' | 'users' | 'audit' | 'settings';

interface DrawerProps {
  open: boolean;
  view: ViewId;
  user: SafeUser | null;
  shopName: string;
  shopCity: string;
  logoDataUrl?: string;
  onClose: () => void;
  onNavigate: (view: ViewId) => void;
  onOpenPin: () => void;
  onLogout: () => void;
  onExportBackup: () => void;
  onRestoreBackup: (file: File) => void;
  onOpenAi?: () => void;
  onOpenSupport?: () => void;
}

export function Drawer({
  open,
  view,
  user,
  shopName,
  shopCity,
  logoDataUrl,
  onClose,
  onNavigate,
  onOpenPin,
  onLogout,
  onExportBackup,
  onRestoreBackup,
  onOpenAi,
  onOpenSupport,
}: DrawerProps) {
  const isOwner = user?.role === 'Owner' && Boolean(user.perms.dashboard);
  const canKhata = Boolean(
    user &&
      (user.role === 'Owner' ||
        user.perms.customer_khata ||
        user.perms.supplier_khata ||
        user.perms.trial ||
        user.perms.ledger)
  );
  const canUsersAdmin = Boolean(user && (user.role === 'Owner' || user.perms.users_admin));

  const canExpense = Boolean(user && (user.role === 'Owner' || user.perms.expenses));
  const canUseAi = Boolean(user && (user.role === 'Owner' || user.perms.grafino_ai));

  const allNavItems: Array<{
    id: ViewId;
    label: string;
    icon: React.ComponentType<{ className?: string }>;
    allowed: boolean;
  }> = [
    { id: 'pos', label: 'Sale POS (Main)', icon: ShoppingCart, allowed: !user || user.perms.pos },
    { id: 'dashboard', label: 'Owner Dashboard', icon: LayoutDashboard, allowed: isOwner },
    { id: 'khata', label: 'Khata (Customer & Supplier)', icon: BookOpen, allowed: canKhata },
    { id: 'inventory', label: 'Inventory, Purchase & Alerts', icon: Package, allowed: Boolean(user?.perms.inventory) },
    { id: 'ledger', label: 'General / Partner Ledger', icon: FileSpreadsheet, allowed: Boolean(user?.perms.ledger) },
    { id: 'expense', label: 'Expense', icon: Receipt, allowed: canExpense },
    { id: 'accounts', label: 'Accounts & Policies', icon: Users, allowed: Boolean(user?.perms.accounts) },
    { id: 'users', label: 'User Management', icon: UserCog, allowed: canUsersAdmin },
    { id: 'audit', label: 'Access & Audit Log', icon: ShieldCheck, allowed: Boolean(user?.perms.audit || user?.perms.audit_log || user?.role === 'Owner') },
    { id: 'settings', label: 'Settings', icon: Settings, allowed: Boolean(user) },
  ];
  const navItems = allNavItems.filter((item) => item.allowed);

  return (
    <>
      {open && (
        <div
          className="no-print fixed inset-0 z-40 bg-slate-900/40"
          onClick={onClose}
          aria-hidden="true"
        />
      )}
      <aside
        className={`no-print fixed top-0 left-0 z-50 h-[100dvh] w-72 max-w-[85vw] sm:w-72 bg-slate-900 text-slate-200 flex flex-col safe-pt safe-pb transition-transform duration-200 ease-out ${
          open ? 'translate-x-0' : '-translate-x-full'
        }`}
        aria-label="Application navigation"
      >
        <div className="px-5 py-4 border-b border-slate-800 flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            {logoDataUrl ? (
              <img
                src={logoDataUrl}
                alt="Shop logo"
                className="w-8 h-8 rounded-lg object-contain bg-white p-0.5 shrink-0"
              />
            ) : (
              <div className="w-8 h-8 rounded-lg bg-[#047857] flex items-center justify-center shrink-0">
                <Sprout className="w-4 h-4 text-white" />
              </div>
            )}
            <div className="min-w-0">
              <div className="text-sm font-bold text-white truncate">Grafino Agro</div>
              <div className="text-[10px] text-emerald-300/90 truncate">Agrochemical POS &amp; Khata</div>
              <div className="text-[11px] text-slate-400 truncate">
                {shopName} · {shopCity}
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close menu"
            className="p-2 min-w-[40px] min-h-[40px] flex items-center justify-center rounded-lg text-slate-400 hover:bg-slate-800 hover:text-white shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <nav className="flex-1 p-3 space-y-1 overflow-y-auto overscroll-contain">
          {navItems.map((n) => {
            const Icon = n.icon;
            const active = view === n.id;
            return (
              <button
                key={n.id}
                type="button"
                onClick={() => {
                  onNavigate(n.id);
                  onClose();
                }}
                className={`w-full flex items-center gap-2.5 px-3 py-2.5 min-h-[44px] md:min-h-0 rounded-lg text-xs font-medium transition-colors text-left whitespace-nowrap ${
                  active ? 'bg-emerald-700 text-white' : 'text-slate-300 hover:bg-slate-800 hover:text-white'
                }`}
              >
                <Icon className="w-4 h-4 shrink-0" />
                <span className="truncate">{n.label}</span>
              </button>
            );
          })}
          {canUseAi && onOpenAi && (
            <button
              type="button"
              onClick={() => {
                onClose();
                onOpenAi();
              }}
              className="w-full flex items-center gap-2.5 px-3 py-2.5 rounded-lg text-xs font-semibold bg-emerald-950/70 hover:bg-emerald-900 border border-emerald-700/60 text-emerald-200 transition-colors text-left whitespace-nowrap mt-2"
            >
              <MessageSquare className="w-4 h-4 text-emerald-400 shrink-0" />
              <span className="truncate">Grafino 2.0 (AI)</span>
            </button>
          )}
        </nav>

        <div className="p-3 border-t border-slate-800 space-y-2 shrink-0">
          <button
            type="button"
            onClick={() => {
              onClose();
              onOpenPin();
            }}
            className="w-full p-2.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-left flex items-center justify-between gap-2 transition-colors"
          >
            <div className="min-w-0">
              <div className="text-xs font-semibold text-white truncate">
                {user ? user.name : 'Counter Guest'}
              </div>
              <div className="text-[11px] text-emerald-400 truncate">
                {user ? `${user.role} · Switch PIN` : 'Tap to Sign In'}
              </div>
            </div>
            <KeyRound className="w-4 h-4 text-slate-400 shrink-0" />
          </button>

          {user && (
            <button
              type="button"
              onClick={() => {
                onLogout();
                onClose();
              }}
              className="w-full px-3 py-1.5 rounded-lg border border-slate-700 hover:bg-slate-800 text-slate-300 text-[11px] font-medium flex items-center justify-center gap-1.5"
            >
              <LogOut className="w-3.5 h-3.5" />
              <span>Lock Session / Sign Out</span>
            </button>
          )}

          {isOwner && (
            <div className="grid grid-cols-2 gap-1.5 pt-1">
              <button
                type="button"
                onClick={onExportBackup}
                className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-[11px] font-medium text-slate-200 whitespace-nowrap"
              >
                Backup JSON
              </button>
              <label className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-[11px] font-medium text-slate-200 text-center cursor-pointer whitespace-nowrap">
                Restore
                <input
                  type="file"
                  accept=".json,application/json"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) onRestoreBackup(f);
                    e.currentTarget.value = '';
                  }}
                />
              </label>
            </div>
          )}

          <div className="pt-2 border-t border-slate-800">
            <BrandingFooter
              onActivate={onOpenSupport}
              className="text-slate-400 block w-full text-center"
            />
          </div>
        </div>
      </aside>
    </>
  );
}
