'use client';

import { useBellFold } from '@/lib/arrange';
import { ToggleSwitch } from '@/components/ui/ToggleSwitch';

/**
 * Settings → Notifications → One notification for several episodes: in the bell, someone's rows
 * for one show close together ("started watching", "watched") fold into one
 * row with how many it holds. Saved to the account; on to start with.
 */
export function BellFoldSetting() {
  const { on, setOn } = useBellFold();
  return (
    <div data-setting="One notification for several episodes" className="flex items-center gap-3.5">
      <div className="flex-1 min-w-0">
        <p className="font-medium text-sm text-default">One notification for several episodes</p>
        <p className="text-xs text-muted">When someone watches several episodes of a show in one sitting, the bell shows one notification, “Sam is watching Severance · S2E5 to S2E7”, with how many it covers. Press it to see each episode.</p>
      </div>
      <ToggleSwitch checked={on} onChange={() => setOn(!on)} />
    </div>
  );
}
