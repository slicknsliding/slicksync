'use client';

import { motion, HTMLMotionProps } from 'framer-motion';
import clsx from 'clsx';
import { useLayoutMode } from '@/lib/layout-mode';
import { FxNumber } from './FxNumber';

interface CardProps extends HTMLMotionProps<'div'> {
  variant?: 'default' | 'elevated' | 'bordered' | 'interactive' | 'aurora';
  padding?: 'none' | 'sm' | 'md' | 'lg';
  children: React.ReactNode;
}

const paddingStyles = {
  none: '',
  sm: 'p-3',
  md: 'p-4',
  lg: 'p-5',
};

// Card and StatCard both check layoutMode directly rather than requiring
// every page that renders one to pass a prop through - pages like Settings
// and Tasks are built almost entirely out of independent <Card> sections
// (not the toolbar+grid shape Dashboard/Activity/Users/Groups/Addons have),
// so making the shared component itself Nebula-aware upgrades all of them
// to the glass-panel look for free, instead of needing a second styled
// copy of every section on every such page.
export function Card({
  variant = 'default',
  padding = 'md',
  children,
  className,
  style,
  ...props
}: CardProps) {
  const { layoutMode } = useLayoutMode();
  const isInteractive = variant === 'interactive';
  const isAurora = variant === 'aurora';
  const isNebula = layoutMode === 'nebula' && !isAurora;

  return (
    <motion.div
      whileHover={isInteractive ? { scale: 1.015, y: -2 } : undefined}
      transition={{ type: 'spring', stiffness: 300, damping: 22 }}
      className={clsx(
        'rounded-2xl relative overflow-hidden ss-card',
        // Rises by itself under a mouse (whileHover); Effects → Cards rise under the pointer only adds the shadow.
        isInteractive && 'fx-rises',
        paddingStyles[padding],
        variant === 'bordered' && 'accent-border',
        !isAurora && (isNebula ? 'card-bg-nebula' : 'card-bg-plain'),
        className
      )}
      style={{
        background: isAurora
          ? 'linear-gradient(135deg, var(--color-primary) 0%, var(--color-secondary) 100%)'
          : undefined,
        backdropFilter: isNebula ? 'blur(18px)' : undefined,
        WebkitBackdropFilter: isNebula ? 'blur(18px)' : undefined,
        border: isAurora ? 'none' : '1px solid var(--color-surface-border)',
        boxShadow: isAurora
          ? '0 12px 32px -12px var(--color-primary)'
          : '0 1px 0 0 rgba(255,255,255,0.02) inset, 0 8px 24px -16px rgba(0,0,0,0.4)',
        ...style,
      }}
      {...props}
    >
      {!isAurora && (
        <div
          aria-hidden
          className="absolute top-0 left-0 right-0 h-[3px]"
          style={{ background: 'linear-gradient(90deg, var(--color-primary), var(--color-secondary))' }}
        />
      )}
      {children}
    </motion.div>
  );
}

// Stat Card Component
interface StatCardProps {
  label: string;
  value: string | number;
  icon?: React.ReactNode;
  trend?: { value: number; isPositive: boolean };
  delay?: number;
  onClick?: () => void;
}

export function StatCard({ label, value, icon, trend, delay = 0, onClick }: StatCardProps) {
  const { layoutMode } = useLayoutMode();
  const isNebula = layoutMode === 'nebula';
  return (
    <motion.div
      initial={{ opacity: 0, y: 20 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.4, delay }}
      whileHover={{ y: -2, scale: onClick ? 1.02 : 1 }}
      onClick={onClick}
      className={`rounded-xl p-4 relative overflow-hidden h-[100px] group ${onClick ? 'cursor-pointer' : ''} ${isNebula ? 'card-bg-nebula' : 'card-bg-plain'}`}
      style={{
        backdropFilter: isNebula ? 'blur(18px)' : undefined,
        WebkitBackdropFilter: isNebula ? 'blur(18px)' : undefined,
        border: '1px solid var(--color-surface-border)',
      }}
    >
      {isNebula && (
        <div
          aria-hidden
          className="absolute top-0 left-0 right-0 h-[2px]"
          style={{ background: 'linear-gradient(90deg, var(--color-primary), var(--color-secondary))' }}
        />
      )}
      {/* Hover glow */}
      <div 
        className="absolute inset-0 opacity-0 group-hover:opacity-100 transition-opacity duration-300"
        style={{ background: 'var(--color-primaryMuted)' }}
      />

      <div className="relative flex items-start justify-between h-full">
        <div className="flex flex-col justify-between h-full">
          <p className="text-xs font-medium" style={{ color: 'var(--color-text-muted)' }}>
            {label}
          </p>
          <div>
            <motion.p
              className="text-2xl font-bold font-display"
              style={{ color: 'var(--color-text)' }}
              initial={{ scale: 0.8 }}
              animate={{ scale: 1 }}
              transition={{ type: 'spring', stiffness: 200, delay: delay + 0.1 }}
            >
              <FxNumber value={typeof value === 'number' ? value.toLocaleString() : value} />
            </motion.p>
            {trend ? (
              <div 
                className={`flex items-center gap-1 text-xs font-medium mt-0.5 ${trend.isPositive ? 'text-success' : 'text-error'}`}
              >
                <span>{trend.isPositive ? '↑' : '↓'}</span>
                <span>{Math.abs(trend.value)}%</span>
              </div>
            ) : (
              <div className="h-4" /> /* Spacer for consistent height */
            )}
          </div>
        </div>
        {icon && (
          <div 
            className="w-9 h-9 rounded-lg flex items-center justify-center"
            style={{ 
              background: 'var(--color-primaryMuted)',
              color: 'var(--color-primary)'
            }}
          >
            {icon}
          </div>
        )}
      </div>
    </motion.div>
  );
}
