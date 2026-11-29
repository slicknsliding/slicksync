// Profiles as cards on the Users page: every profile of a Nuvio login, a
// Stremio account or an AIOStreams / AIOMetadata household that is not its
// own person becomes an entry here, drawn as a card like a person's. One that
// was separated into its own person keeps that person's card; it is listed in
// `separated` so the card can carry the Profile pill (where Merge back lives).
// The rules behind each action live in server/utils/nuvioProfiles.js,
// stremioProfiles.js and jellyfinProfiles.js.

import type { HouseholdProfile, HouseholdPersonal, ProfilesView, User } from '@/lib/api';
import { pinFirst } from '@/lib/arrange-core';
import type { BlockItem } from '@/lib/blockMove';

export type ProfileApp = 'Nuvio' | 'Stremio' | 'AIOStreams' | 'AIOMetadata';

/**
 * tracked: what is watched on it counts for someone. untracked: nothing on it
 * is recorded. locked: a Stremio profile with a PIN nobody has entered here.
 * needs-pin / needs-sign-in: a household user SlickSync has no sign-in for yet.
 */
export type ProfileState = 'tracked' | 'untracked' | 'locked' | 'needs-pin' | 'needs-sign-in';

export interface HouseholdData {
  profiles: HouseholdProfile[];
  kind: string | null;
  canManage?: boolean;
  canPin?: boolean;
  personal?: Record<string, HouseholdPersonal> | null;
  managedOn?: string | null;
}

interface Where {
  /** A Nuvio login or Stremio account (its profiles by index), or a household (its users by id). */
  source: 'account' | 'household';
  /** The main person: the login's or account's main profile, or the household's owner. */
  anchorId: string;
  mainName: string;
  app: ProfileApp;
  name: string;
  index?: number;
  profileId?: string;
}

export interface ProfileEntry extends Where {
  /** Its key in the page's arrangement (hide, pin, order). */
  key: string;
  state: ProfileState;
  /** Who it counts for when tracked (the main person, or someone it was moved to). */
  countsFor: { id: string; name: string } | null;
  avatarUrl: string | null;
  colorIndex: number;
  limitId: string | null;
  watchMinutes: number;
  lastSeen: string | null;
}

/** A person who is a profile separated out of someone's account or household. */
export type SeparatedProfile = Where;

export function profileKey(source: 'account' | 'household', anchorId: string, id: number | string) {
  return source === 'account' ? `pf:${anchorId}:${id}` : `hh:${id}`;
}

export const isProfileKey = (key: string) => key.startsWith('pf:') || key.startsWith('hh:');

/** The people whose account or household has profiles to read. */
export function profileSources(users: User[]) {
  // One per Nuvio login: everyone on it shares its email, and the person on
  // its lowest profile - normally the main one - stands for it.
  const byLogin = new Map<string, User[]>();
  for (const u of users) {
    if (u.providerType !== 'nuvio') continue;
    const key = (u.email || u.id).toLowerCase();
    if (!byLogin.has(key)) byLogin.set(key, []);
    byLogin.get(key)!.push(u);
  }
  const nuvio = [...byLogin.values()].map((people) => [...people].sort((a, b) => (a.nuvioProfileId ?? 1) - (b.nuvioProfileId ?? 1))[0].id);
  // One per Stremio account with more than its main profile; the count comes with the list.
  const stremio = users
    .filter((u) => (u.providerType || 'stremio') === 'stremio' && !u.stremioProfileId && (u.stremioProfiles ?? 0) > 1)
    .map((u) => u.id);
  // Everyone signed in to an AIOStreams or AIOMetadata configuration.
  const households = users
    .filter((u) => u.providerType === 'jellyfin' && (u.jellyfinServerKind === 'aiostreams' || u.jellyfinServerKind === 'aiometadata'))
    .map((u) => u.id);
  return { accounts: [...nuvio, ...stremio], households };
}

// A profile's avatar color: its own, near its main person's.
function hashOf(text: string) {
  let h = 0;
  for (let i = 0; i < text.length; i++) h = (h * 31 + text.charCodeAt(i)) >>> 0;
  return h;
}

export function buildProfiles(
  users: User[],
  views: Record<string, ProfilesView | undefined>,
  households: Record<string, HouseholdData | undefined>,
) {
  const byId = new Map(users.map((u) => [u.id, u]));
  const nameOf = (id: string | null | undefined) => (id ? byId.get(id)?.username || null : null);
  const entries: ProfileEntry[] = [];
  const separated = new Map<string, SeparatedProfile>();
  const { accounts, households: owners } = profileSources(users);

  for (const anchorId of accounts) {
    const view = views[anchorId];
    const anchor = byId.get(anchorId);
    if (!view || !anchor || (view.profiles?.length ?? 0) < 2) continue;
    const app: ProfileApp = view.provider === 'stremio' ? 'Stremio' : 'Nuvio';
    const mainName = anchor.username || 'This person';
    for (const p of view.profiles) {
      const name = p.name || `Profile ${p.index}`;
      const where: Where = { source: 'account', anchorId, mainName, app, name, index: p.index };
      if (p.ownPersonId) {
        if (p.ownPersonId !== anchorId) separated.set(p.ownPersonId, where);
        continue;
      }
      const state: ProfileState = p.locked ? 'locked' : p.ownerId ? 'tracked' : 'untracked';
      const owner = p.ownerId ? view.persons.find((x) => x.id === p.ownerId) : undefined;
      entries.push({
        ...where,
        key: profileKey('account', anchorId, p.index),
        state,
        countsFor: state === 'tracked' && p.ownerId ? { id: p.ownerId, name: owner?.username || nameOf(p.ownerId) || mainName } : null,
        avatarUrl: null,
        colorIndex: (anchor.colorIndex || 0) + p.index,
        limitId: p.limitId || null,
        watchMinutes: p.watchMinutes || 0,
        lastSeen: p.lastSeen || null,
      });
    }
  }

  for (const ownerId of owners) {
    const data = households[ownerId];
    const owner = byId.get(ownerId);
    if (!data || !owner) continue;
    const app: ProfileApp = owner.jellyfinServerKind === 'aiometadata' ? 'AIOMetadata' : 'AIOStreams';
    const mainName = owner.username || 'This person';
    for (const p of data.profiles || []) {
      const where: Where = { source: 'household', anchorId: ownerId, mainName, app, name: p.name, profileId: p.id };
      if (p.status === 'own') {
        if (p.person) separated.set(p.person.id, where);
        continue;
      }
      entries.push({
        ...where,
        key: profileKey('household', ownerId, p.id),
        state: p.status,
        countsFor: p.status === 'tracked' ? { id: ownerId, name: mainName } : null,
        avatarUrl: p.avatarUrl || null,
        colorIndex: (owner.colorIndex || 0) + 1 + (hashOf(p.name) % 7),
        limitId: p.limitId || null,
        watchMinutes: p.watchMinutes || 0,
        lastSeen: p.lastSeen || null,
      });
    }
  }
  return { entries, separated };
}

/**
 * People in their order, each followed by its own profiles; a profile whose
 * person is not among them comes at the end. Pinned people and profiles go
 * first, in the order they were pinned. With `anchorOf` (whose account a
 * separated profile came from), people separated from someone shown here sit
 * right after that person wherever they are in the order, and the profiles
 * follow them.
 */
export function withProfiles<P>(people: P[], idOf: (p: P) => string, profiles: ProfileEntry[], pinned: string[] = [], anchorOf?: (p: P) => string | undefined) {
  type Item = { kind: 'person'; p: P; key: string } | { kind: 'profile'; e: ProfileEntry; key: string };
  const ids = new Set(people.map(idOf));
  const attachedTo = (p: P) => { const a = anchorOf?.(p); return a && a !== idOf(p) && ids.has(a) ? a : undefined; };
  const placed = new Set<string>();
  const out: Item[] = [];
  for (const p of people) {
    if (attachedTo(p)) continue;
    const id = idOf(p);
    out.push({ kind: 'person', p, key: id });
    for (const q of people) if (attachedTo(q) === id) out.push({ kind: 'person', p: q, key: idOf(q) });
    for (const e of profiles) if (e.anchorId === id && !placed.has(e.key)) { out.push({ kind: 'profile', e, key: e.key }); placed.add(e.key); }
  }
  for (const e of profiles) if (!placed.has(e.key)) out.push({ kind: 'profile', e, key: e.key });
  return pinFirst(out, (x) => x.key, pinned);
}

/**
 * The cards of one drag list (a SortableContext's keys, in page order) as
 * lib/blockMove.ts sees them. `pinned` and `separatedAnchor` must be what the
 * page drew them with: a pinned card is at the front on its own; with
 * `separatedAnchor`, a separated person travels with the person they came
 * from (only when that person is in the list, unless `anyAnchor`: the Profiles
 * tab, which leaves the main people out).
 */
export function blockItemsFor(keys: string[], o: {
  pinned: string[];
  profileAnchor: (key: string) => string | undefined;
  separatedAnchor?: (key: string) => string | undefined;
  anyAnchor?: boolean;
}): BlockItem[] {
  const pins = new Set(o.pinned);
  const shown = new Set(keys);
  return keys.map((key): BlockItem => {
    if (pins.has(key)) return { key, block: key, role: 'pin' };
    const pa = o.profileAnchor(key);
    if (pa) return { key, block: pa, role: 'profile' };
    const sa = o.separatedAnchor?.(key);
    if (sa && sa !== key && (o.anyAnchor || shown.has(sa))) return { key, block: sa, role: 'member' };
    return { key, block: key, role: 'head' };
  });
}

/** Whose card a profile's History and Caught up act for: who it counts for, else its main person. */
export function actingFor(entry: ProfileEntry) {
  return entry.countsFor?.id || entry.anchorId;
}

/** The one button on a profile's card, in plain words. */
export function nextStep(entry: ProfileEntry): { label: string; action: ProfileAction } {
  switch (entry.state) {
    case 'tracked': return { label: 'Separate', action: 'separate' };
    case 'untracked': return { label: 'Track it', action: 'track' };
    case 'locked': return { label: 'Enter PIN', action: 'unlock' };
    case 'needs-pin': return { label: 'Enter PIN', action: 'sign-in' };
    default: return { label: 'Sign in', action: 'sign-in' };
  }
}

export type ProfileAction = 'separate' | 'track' | 'stop' | 'unlock' | 'sign-in';

/** How the card names its state, when it is not tracked. */
export const STATE_WORDS: Record<ProfileState, string> = {
  tracked: 'Tracked',
  untracked: 'Not tracked',
  locked: 'Locked with a PIN',
  'needs-pin': 'Needs its PIN',
  'needs-sign-in': 'Needs signing in',
};
