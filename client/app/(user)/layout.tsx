'use client';

import { useEffect, useState } from 'react';
import { usePathname } from 'next/navigation';
import { UserAuthProvider, useUserAuth } from '@/lib/hooks/useUserAuth';
import { PersonArrangeProvider } from '@/lib/arrange';
import { UserAuthGate } from '@/components/user/UserAuthGate';
import { PersonTopbar } from '@/components/user/PersonTopbar';
import { UserPageContainer } from '@/components/user/UserPageContainer';
import { UserMobileMenuContext } from '@/lib/hooks/useUserMobileMenu';
import { PersonSidebar } from '@/components/user/PersonSidebar';
import { useLayoutMode } from '@/lib/layout-mode';
import { TVBackButton } from '@/components/tv/TVBackButton';

/**
 * User panel layout: the same top bar as the admin pages (PersonTopbar)
 *
 * All user pages (home, library, activity, etc.) use this layout.
 * Requires Stremio OAuth authentication.
 */
export default function UserLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const pathname = usePathname();
  const [isMobileMenuOpen, setIsMobileMenuOpen] = useState(false);
  // Original layout: the sidebar from tablets up; phones keep the top bar.
  const { layoutMode } = useLayoutMode();
  const sidebar = layoutMode === 'current';

  useEffect(() => {
    if (typeof document === 'undefined') return;

    const path = pathname || '/user';

    let section = 'Home';
    if (path.startsWith('/user/library')) section = 'Library';
    else if (path.startsWith('/user/activity')) section = 'Activity';
    else if (path.startsWith('/user/addons')) section = 'Addons';
    else if (path.startsWith('/user/settings')) section = 'Settings';

    document.title = `SlickSync - ${section}`;
  }, [pathname]);

  // Close mobile menu on route change
  useEffect(() => {
    setIsMobileMenuOpen(false);
  }, [pathname]);

  // globals.css gives the body overflow-x: hidden, which makes it the box a
  // sticky element measures against - and the top bar would scroll away with
  // the page. Unset while these pages are open, as AdminClientLayout does, so
  // the bar stays pinned.
  useEffect(() => {
    document.body.style.overflow = 'unset';
    return () => {
      document.body.style.overflow = '';
    };
  }, []);

  const handleOpen = () => setIsMobileMenuOpen(true);
  const handleClose = () => setIsMobileMenuOpen(false);

  return (
    <UserAuthProvider>
      <UserAuthGate>
        <PersonArrange>
        <UserMobileMenuContext.Provider value={{ isOpen: isMobileMenuOpen, onOpen: handleOpen, onClose: handleClose }}>
          <div className="relative min-h-screen">
            {/* The TV remote's Back: closes an open window first, then goes back
                a page, and only leaves the app from the first page. */}
            <TVBackButton />
            {/* The collapsed nav opens inside the bar, so nothing locks the page
                behind it the way the old side drawer did. */}
            {sidebar && <PersonSidebar />}
            {sidebar ? <div className="md:hidden"><PersonTopbar /></div> : <PersonTopbar />}
            <UserPageContainer sidebar={sidebar}>
              {children}
            </UserPageContainer>
          </div>
        </UserMobileMenuContext.Provider>
        </PersonArrange>
      </UserAuthGate>
    </UserAuthProvider>
  );
}

// Their own arrangement of their pages, saved to them (lib/arrange.tsx).
function PersonArrange({ children }: { children: React.ReactNode }) {
  const { userId, authKey } = useUserAuth();
  return <PersonArrangeProvider userId={userId} authKey={authKey}>{children}</PersonArrangeProvider>;
}
