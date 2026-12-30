'use client';

// Opens from a profile that isn't matched yet: who on the other apps is the
// same person.

import { AnchoredPopup } from '@/components/user/AnchoredPopup';
import { APPS } from '@/lib/appNames';
import type { InStepApp } from '@/lib/api';
import { useIsTV } from '@/lib/hooks/useIsTV';

export function SamePicker({ anchorRef, name, options, onPick, onClose }: {
  anchorRef: React.RefObject<HTMLElement | null>;
  name: string;
  options: { row: number; name: string; app: InStepApp }[];
  onPick: (row: number) => void;
  onClose: () => void;
}) {
  const isTV = useIsTV();
  return (
    <AnchoredPopup anchorRef={anchorRef} onClose={onClose} title={`${name} is the same person as`} width={290} caret remote rows>
      <div className="-mx-2.5 -mb-2">
        {options.map((o, i) => (
          // On a TV the remote starts on the first one, not on the X.
          <button key={o.row} type="button" data-tv-initial={isTV && i === 0 ? '' : undefined} onClick={() => onPick(o.row)} className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-sm text-default transition-colors hover:bg-surface-hover">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={APPS[o.app].logo} alt={APPS[o.app].name} className="h-5 w-5 shrink-0 rounded-[5px] object-contain" />
            <span className="min-w-0 flex-1 truncate">{o.name}</span>
          </button>
        ))}
      </div>
    </AnchoredPopup>
  );
}
