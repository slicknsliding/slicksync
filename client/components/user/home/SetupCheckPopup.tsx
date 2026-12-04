'use client';

// What "Check my setup" found, as a short list: a green tick or a red cross, a
// label and a plain-words detail, with Sign in again under the one it fixes.
// An anchored popup under the button on a computer and a phone; a window on a
// TV, where the remote moves through a window's buttons (components/ui/Modal).
// Closes by its X, Escape, a press outside, or Back.

import { RefObject } from 'react';
import { CheckCircleIcon, XCircleIcon } from '@heroicons/react/20/solid';
import { AnchoredPopup } from '@/components/user/AnchoredPopup';
import { Modal } from '@/components/ui/Modal';
import { useIsTV } from '@/lib/hooks/useIsTV';
import type { SetupCheckResult } from '@/lib/user-api';

function whenLabel(checkedAt: string): string {
  const mins = Math.floor((Date.now() - new Date(checkedAt).getTime()) / 60000);
  if (!Number.isFinite(mins) || mins < 1) return 'Checked just now';
  return mins === 1 ? 'Checked a minute ago' : `Checked ${mins} minutes ago`;
}

function Body({ result, app, onSignInAgain }: { result: SetupCheckResult; app: string; onSignInAgain: (app: string) => void }) {
  return (
    <div>
      <div className="mt-1">
        {result.results.map((r) => (
          <div key={r.key} className="flex items-start gap-2.5 py-1.5">
            {r.ok
              ? <CheckCircleIcon className="w-4 h-4 mt-0.5 shrink-0" style={{ color: 'var(--color-success)' }} aria-label="Fine" />
              : <XCircleIcon className="w-4 h-4 mt-0.5 shrink-0" style={{ color: 'var(--color-error)' }} aria-label="Not working" />}
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium text-default">{r.label}</p>
              <p className="text-xs text-muted break-words">{r.detail}</p>
              {r.action === 'signin' && (
                <button
                  type="button"
                  onClick={() => onSignInAgain(app)}
                  className="mt-2 px-3 py-1.5 rounded-full text-xs font-medium"
                  style={{ background: 'var(--color-primary)', color: 'white' }}
                >
                  Sign in again
                </button>
              )}
            </div>
          </div>
        ))}
      </div>
      {result.adminTold && (
        <p className="text-xs text-muted mt-2 pt-2 border-t border-default">Your admin has been told too.</p>
      )}
    </div>
  );
}

export function SetupCheckPopup({ anchorRef, result, onClose, onSignInAgain }: {
  anchorRef: RefObject<HTMLElement | null>;
  result: SetupCheckResult;
  onClose: () => void;
  onSignInAgain: (app: string) => void;
}) {
  const isTV = useIsTV();
  const title = whenLabel(result.checkedAt);
  const app = result.status.app;
  if (isTV) {
    return (
      <Modal isOpen onClose={onClose} title={title} size="sm">
        <Body result={result} app={app} onSignInAgain={onSignInAgain} />
      </Modal>
    );
  }
  return (
    <AnchoredPopup anchorRef={anchorRef} onClose={onClose} title={title} width={330} align="end" caret>
      <Body result={result} app={app} onSignInAgain={onSignInAgain} />
    </AnchoredPopup>
  );
}
