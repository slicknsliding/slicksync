'use client';

import { IntentLink as Link } from '@/components/layout/IntentLink';
import { useRouter } from 'next/navigation';
import { Badge } from '@/components/ui';
import { useIsTV } from '@/lib/hooks/useIsTV';

/** The main profile's person on the sign-in a separated profile belongs to (server/utils/nuvioProfiles.js profileMainOf). */
export type ProfileOwner = { id: string; username: string };

/**
 * On a separated profile: whose profile it is ("Sam's profile"). A press
 * opens that person. Inside a card or row that is itself a link it can't be a
 * link too, so it opens them by hand there. On a TV, and while picking cards,
 * it is only a label.
 */
export function ProfileOwnerPill({ owner, name, look = 'badge', insideLink = false, linked = true }: {
  owner: ProfileOwner;
  /** The separated profile's own name. */
  name: string;
  /** 'badge' beside the Classic pills, 'v2' beside the newer design's app pill. */
  look?: 'badge' | 'v2';
  insideLink?: boolean;
  linked?: boolean;
}) {
  const isTV = useIsTV();
  const router = useRouter();
  const text = `${owner.username}'s profile`;
  const line = `${name} is a profile on ${owner.username}'s account`;
  const pill = look === 'v2'
    ? <span className="v2-chip profile-owner-pill"><span className="truncate min-w-0">{text}</span></span>
    : <Badge variant="secondary" size="sm" className="min-w-0 max-w-full"><span className="truncate min-w-0">{text}</span></Badge>;

  if (isTV || !linked) return <span className="inline-flex min-w-0 max-w-full" title={line}>{pill}</span>;
  const title = `${line}. Opens ${owner.username}`;
  if (insideLink) {
    return (
      <span
        role="link"
        title={title}
        className="inline-flex min-w-0 max-w-full cursor-pointer rounded-full"
        onClick={(e) => { e.preventDefault(); e.stopPropagation(); router.push(`/users/${owner.id}`); }}
      >
        {pill}
      </span>
    );
  }
  return (
    <Link
      href={`/users/${owner.id}`}
      title={title}
      className="inline-flex min-w-0 max-w-full rounded-full focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
      onClick={(e) => e.stopPropagation()}
    >
      {pill}
    </Link>
  );
}
