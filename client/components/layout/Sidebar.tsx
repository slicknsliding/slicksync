'use client';

import { useState, useEffect, useMemo } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { IntentLink } from './IntentLink';
import { SlickSyncLogo } from '@/components/ui/SlickSyncLogo';
import { motion, AnimatePresence } from 'framer-motion';
import { useDroppable } from '@dnd-kit/core';
import { SIDEBAR_ADDONS_DROPZONE_ID } from '@/components/providers/VaultDragContext';
import {
  HomeIcon,
  UsersIcon,
  UserGroupIcon,
  PuzzlePieceIcon,
  EnvelopeIcon,
  Cog6ToothIcon,
  ChartBarIcon,
  ClockIcon,
  QueueListIcon,
  DocumentTextIcon,
  XMarkIcon,
  ShieldCheckIcon,
  MagnifyingGlassIcon,
  SwatchIcon,
  RectangleStackIcon,
  ChevronDownIcon,
} from '@heroicons/react/24/outline';
import { PanelSwitcher } from './PanelSwitcher';
import { api } from '@/lib/api';
import { IN_STEP_PAGE, useMenuArrangement, usePurpose } from '@/lib/arrange';
import { IN_STEP_MENU, IN_STEP_MORE, arrangeMenu, menuIsArranged, type MenuItem } from '@/lib/adminMenu';

interface SidebarProps {
  isOpen?: boolean;
  onClose?: () => void;
}

// Navigation structure with grouped sections
const navigationSections = [
  {
    id: 'overview',
    label: 'Overview',
    items: [
      { name: 'Dashboard', href: '/', icon: HomeIcon },
      { name: 'Discover', href: '/discover', icon: MagnifyingGlassIcon },
      { name: 'Catalogs', href: '/catalogs', icon: RectangleStackIcon },
      { name: 'Activity', href: '/activity', icon: ClockIcon },
      { name: 'Metrics', href: '/metrics', icon: ChartBarIcon },
    ],
  },
  {
    id: 'management',
    label: 'Management',
    items: [
      { name: 'Users', href: '/users', icon: UsersIcon },
      { name: 'Groups', href: '/groups', icon: UserGroupIcon },
      { name: 'Addons', href: '/addons', icon: PuzzlePieceIcon },
      { name: 'Vault', href: '/vault', icon: ShieldCheckIcon },
      { name: 'Invitations', href: '/invitations', icon: EnvelopeIcon },
    ],
  },
  {
    id: 'system',
    label: 'System',
    items: [
      { name: 'Tasks', href: '/tasks', icon: QueueListIcon },
      { name: 'Settings', href: '/settings', icon: Cog6ToothIcon },
      { name: 'Changelog', href: '/changelog', icon: DocumentTextIcon },
    ],
  },
];

interface NavItemProps {
  name: string;
  href: string;
  icon: React.ComponentType<{ className?: string }>;
  isActive: boolean;
  index: number;
  onNavigate?: () => void;
}

function NavItem({ name, href, icon: Icon, isActive, index, onNavigate }: NavItemProps) {
  const isAddonsLink = href === '/addons';
  const { setNodeRef, isOver } = useDroppable({ id: SIDEBAR_ADDONS_DROPZONE_ID, disabled: !isAddonsLink });

  return (
    <motion.div
      ref={isAddonsLink ? setNodeRef : undefined}
      initial={{ opacity: 0, x: -20 }}
      animate={{ opacity: 1, x: 0 }}
      transition={{ delay: index * 0.03 }}
    >
      <IntentLink
        href={href}
        onClick={onNavigate}
        className={`nav-item-hover-pill relative flex items-center gap-3 px-3 py-2.5 rounded-xl group overflow-hidden ${isActive ? 'text-primary' : 'text-muted'} ${isOver ? 'side-link-over' : ''}`}
        style={{
          transition: 'background 0.15s ease, box-shadow 0.15s ease',
        }}
      >
        {isActive && (
          <span
            aria-hidden
            className="absolute left-0 top-1/2 -translate-y-1/2 w-[3px] h-5 rounded-r-full"
            style={{ background: 'var(--color-primary)' }}
          />
        )}

        <Icon
          className="nav-item-icon w-[18px] h-[18px] relative z-10 transition-colors"
        />
        <span
          className={`nav-item-label text-base font-medium relative z-10 font-display transition-colors ${isActive ? 'text-default' : ''}`}
          style={{ fontWeight: isActive ? 600 : 500 }}
        >
          {name}
        </span>
        {isOver && (
          <span className="ml-auto text-xs font-medium relative z-10" style={{ color: 'var(--color-primary)' }}>
            Drop to move
          </span>
        )}
      </IntentLink>
    </motion.div>
  );
}

interface NavSectionProps {
  label: string;
  children: React.ReactNode;
  delay?: number;
  /** Closed until its name is tapped (the short menu's More). */
  folded?: boolean;
}

function NavSection({ label, children, delay = 0, folded = false }: NavSectionProps) {
  const [open, setOpen] = useState(false);
  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={{ delay }}
      className="space-y-0.5"
    >
      <h3
        className="px-3 py-2 text-xs font-semibold uppercase tracking-wider"
        style={{ color: 'var(--color-text-subtle)' }}
      >
        {folded ? (
          <button type="button" onClick={() => setOpen(!open)} aria-expanded={open} className="w-full flex items-center justify-between uppercase tracking-wider">
            {label}
            <ChevronDownIcon className={`w-4 h-4 transition-transform ${open ? 'rotate-180' : ''}`} />
          </button>
        ) : label}
      </h3>
      {(!folded || open) && children}
    </motion.div>
  );
}

export function Sidebar({ isOpen = false, onClose }: SidebarProps) {
  const pathname = usePathname();
  const router = useRouter();
  const [accountInfo, setAccountInfo] = useState<{ username?: string; email?: string | null; uuid?: string | null; linkedProvider?: 'stremio' | 'nuvio' | null; avatarUrl?: string | null } | null>(null);

  const isPublicInstance = (process.env.NEXT_PUBLIC_INSTANCE_TYPE || 'private') === 'public';

  useEffect(() => {
    api.getAccountStats()
      .then(stats => {
        const uuid = stats.uuid || null;
        const email = stats.email || null;
        setAccountInfo({
          username: isPublicInstance ? (uuid || email || 'Admin') : 'Administrator',
          email: email,
          uuid: uuid,
          linkedProvider: stats.linkedProvider || null,
          avatarUrl: stats.avatarUrl || null,
        });
      })
      .catch(() => { });
  }, []);

  // The account's own menu order (Themes → Layout → Arrange the menu), the
  // same list the top bar uses: its pages in that order, then the ones it
  // hid under More. Without one, the sidebar's own two groups.
  const { menu } = useMenuArrangement();
  const { inStep } = usePurpose();
  const sections = useMemo(() => {
    const toItem = (i: MenuItem) => ({ name: i.label, href: i.href, icon: i.icon });
    if (inStep) return [
      { id: 'pages', label: 'Pages', items: IN_STEP_MENU.map(toItem) },
      { id: 'more', label: 'More', items: IN_STEP_MORE.map(toItem), folded: true },
    ];
    if (!menuIsArranged(menu)) return navigationSections;
    const { shown, more } = arrangeMenu(menu);
    return [
      { id: 'pages', label: 'Pages', items: shown.map(toItem) },
      ...(more.length ? [{ id: 'more', label: 'More', items: more.map(toItem) }] : []),
      navigationSections[2],
    ];
  }, [menu, inStep]);

  const isItemActive = (href: string) => {
    if (href === '/') {
      return pathname === '/';
    }
    return pathname === href || pathname.startsWith(href + '/');
  };

  // Ends the session on the server too (api.logout) - dropping the local
  // token alone left the cookies, and so the session, alive.
  const handleLogout = async () => {
    await api.logout();
    window.location.href = '/login?mode=admin';
  };

  return (
    <SidebarFrame
      sections={sections}
      homeHref={inStep ? IN_STEP_PAGE : '/'}
      isOpen={isOpen}
      onClose={onClose}
      isItemActive={isItemActive}
      account={<PanelSwitcher mode="admin" userInfo={accountInfo} onLogout={handleLogout} />}
    />
  );
}

/**
 * The sidebar itself, for the admin pages (Sidebar) and a person's own pages
 * (PersonSidebar): logo, the sections of links, the version, and the account
 * button at the foot.
 */
export function SidebarFrame({ sections, homeHref, isOpen = false, onClose, isItemActive, account }: {
  sections: { id: string; label: string; folded?: boolean; items: { name: string; href: string; icon: React.ComponentType<{ className?: string }> }[] }[];
  homeHref: string;
  isOpen?: boolean;
  onClose?: () => void;
  isItemActive: (href: string) => boolean;
  account: React.ReactNode;
}) {
  const handleNavigate = () => {
    if (onClose) {
      onClose();
    }
  };

  let globalIndex = 0;

  return (
    <>
      {/* Mobile Backdrop */}
      <AnimatePresence>
        {isOpen && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.2 }}
            className="fixed inset-0 bg-black/50 z-40 md:hidden"
            onClick={onClose}
          />
        )}
      </AnimatePresence>

      {/* Sidebar */}
      <motion.aside
        initial={{ x: -280 }}
        animate={{ x: 0 }}
        transition={{ type: 'spring', stiffness: 300, damping: 30 }}
        className={`
          fixed left-0 top-0 bottom-0 w-60 flex flex-col z-50
          md:z-40 md:translate-x-0 md:flex
          ${isOpen ? 'translate-x-0' : '-translate-x-full'}
        `}
        style={{
          background: 'linear-gradient(180deg, var(--color-surface) 0%, var(--color-bg) 100%)',
          borderRight: '1px solid var(--color-surface-border)',
          boxShadow: '4px 0 24px -12px rgba(0,0,0,0.5)',
        }}
      >
        {/* Mobile Close Button */}
        <div className="flex items-center justify-between p-4 md:hidden">
          <span className="text-sm font-medium text-muted">Menu</span>
          <button
            onClick={onClose}
            aria-label="Close menu"
            className="p-2 rounded-lg hover:bg-surface-hover transition-colors"
          >
            <XMarkIcon className="w-5 h-5 text-muted" />
          </button>
        </div>

        {/* Logo */}
        <div
          className="p-5 hidden md:block"
          style={{ borderBottom: '1px solid var(--color-surface-border)' }}
        >
          <IntentLink href={homeHref} className="flex items-center gap-3">
            <motion.div
              whileHover={{ scale: 1.08, rotate: 3 }}
              transition={{ duration: 0.2 }}
              data-fx-logo=""
              className="w-14 h-14 rounded-xl flex items-center justify-center overflow-hidden"
              style={{
                background: 'linear-gradient(135deg, var(--color-primary) 0%, var(--color-secondary) 100%)',
                boxShadow: '0 8px 24px -6px var(--color-primary)',
              }}
            >
              <SlickSyncLogo className="w-10 h-10" />
            </motion.div>
            <div>
              <h1
                className="text-2xl font-bold font-display tracking-tight"
                style={{
                  background: 'linear-gradient(135deg, var(--color-text) 0%, var(--color-primary) 100%)',
                  WebkitBackgroundClip: 'text',
                  WebkitTextFillColor: 'transparent',
                  backgroundClip: 'text',
                }}
              >
                SlickSync
              </h1>
            </div>
          </IntentLink>
        </div>

        {/* Navigation Sections. overscroll-contain stops scroll chaining -
            without it, dragging past this list's own top/bottom edge (or
            even a small drag when there's barely anything to scroll)
            hands the gesture off to whatever scrollable ancestor is next,
            which on mobile meant the page underneath took over mid-drag
            even with the body-scroll lock in place (that lock stops the
            page from scrolling on its own, but doesn't stop an in-progress
            touch gesture from chaining into it once this list runs out of
            room to move). Confirmed live: touching over the nav and
            dragging moved the page instead once the list had little/no
            room left to scroll in that direction. */}
        <nav className="flex-1 p-3 space-y-5 overflow-y-auto overscroll-contain custom-scrollbar">
          {sections.map((section, sectionIndex) => (
            <NavSection key={section.id} label={section.label} folded={section.folded} delay={sectionIndex * 0.1}>
              {section.items.map((item) => {
                const itemIndex = globalIndex++;
                return (
                  <NavItem
                    key={item.href}
                    name={item.name}
                    href={item.href}
                    icon={item.icon}
                    isActive={isItemActive(item.href)}
                    index={itemIndex}
                    onNavigate={handleNavigate}
                  />
                );
              })}
            </NavSection>
          ))}
        </nav>

        {/* Version */}
        <div
          className="mt-auto px-4 py-2 flex items-center justify-center"
          style={{ borderTop: '1px solid var(--color-surface-border)' }}
        >
          <span
            className="text-[10px] font-medium tracking-wide"
            style={{ color: 'var(--color-text-subtle)' }}
          >
            v{(process.env.NEXT_PUBLIC_APP_VERSION as string) || 'dev'}
          </span>
        </div>

        {/* Panel Switcher - TorBox referral moved into its dropdown (System
            group, alongside Tasks/Settings/Themes/Changelog) instead of
            floating here as its own badge - one stable spot instead of a
            positioning pass on every layout. */}
        <div
          className="p-3 flex flex-col items-start gap-2"
          style={{ borderTop: '1px solid var(--color-surface-border)' }}
        >
          <div className="w-full min-w-0">
            {account}
          </div>
        </div>
      </motion.aside>
    </>
  );
}
