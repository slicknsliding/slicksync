'use client';

import { useBellFold } from '@/lib/arrange';
import { ToggleSwitch } from '@/components/ui/ToggleSwitch';

/**
 * Settings → Notifications → One row per show: in the bell, someone's rows
 * for one show close together ("started watching", "watched") fold into one
 * row with how many it holds. Saved to the account; on to start with.
 */
export function BellFoldSetting() {
  const { on, setOn } = useBellFold();
  return (
    <div data-setting="One row per show" className="flex items-center gap-3.5">
      <div className="flex-1 min-w-0">
        <p className="font-medium text-sm text-default">One row per show</p>
        <p className="text-xs text-muted">In the bell, someone’s rows for one show in one sitting fold into a single row, “Sam is watching Severance”, with how many it holds. Press it to see each one.</p>
      </div>
      <ToggleSwitch checked={on} onChange={() => setOn(!on)} />
    </div>
  );
}
