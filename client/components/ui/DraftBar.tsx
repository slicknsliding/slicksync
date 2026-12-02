'use client';

// Pages and cards → Half-filled windows come back: the line on top of a
// window that opened with what was typed in it last time (lib/drafts.ts).

export function DraftBar({ onStartOver, secretGone = false }: {
  onStartOver: () => void;
  /** It had a password or key, which was not kept. */
  secretGone?: boolean;
}) {
  return (
    <div className="draft-bar" role="status">
      <span className="grow">Picked up where you left off{secretGone ? '. Type the password or key again' : ''}</span>
      <button type="button" onClick={onStartOver}>Start over</button>
    </div>
  );
}
