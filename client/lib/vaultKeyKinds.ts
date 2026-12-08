// Which Vault keys fit an addon setting, judged from the setting's name.
//
// The addon settings window (components/addons/AddonConfigModal) offers "From
// Vault" on every key-like field. A field called tmdbApiKey wants a TMDb key;
// realdebrid_key wants a Real-Debrid one. The Vault stores the service by
// name in an entry's provider (debrid and metadata kinds, see vaultKinds.ts)
// and, for the services SlickSync can ask directly, in its check (testType).
// A field whose service cannot be guessed (apiKey, token) lists every key.
//
// This only matches what is already in the Vault. It never looks at the
// addons themselves for keys (the Vault's Magic Import scan was removed on
// purpose, see lib/addonConfig.ts).

import type { VaultPickerKey } from '@/lib/api';

interface KeyKind {
  /** Said in "<label> keys in your Vault". */
  label: string;
  /** The setting's name (lowercase, letters and digits only) is for this service. */
  field: RegExp;
  /** An entry's provider, name or check (lowercase, letters and digits only) is this service. */
  entry: RegExp;
  /** Matched against the entry's words too, for short names like "RD". */
  words?: RegExp;
}

// Specific services first; the generic "debrid" last.
const KINDS: KeyKind[] = [
  { label: 'TMDB', field: /tmdb|themoviedb/, entry: /tmdb|themoviedb/ },
  { label: 'RPDB', field: /rpdb|ratingposterdb/, entry: /rpdb|ratingposterdb/ },
  { label: 'OMDb', field: /omdb/, entry: /omdb/ },
  { label: 'MDBList', field: /mdblist/, entry: /mdblist/ },
  { label: 'Trakt', field: /trakt/, entry: /trakt/ },
  { label: 'SIMKL', field: /simkl/, entry: /simkl/ },
  { label: 'Fanart', field: /fanart/, entry: /fanart/ },
  { label: 'Real-Debrid', field: /realdebrid|^rd(key|token|apikey|api)?$/, entry: /realdebrid/, words: /\brd\b/ },
  { label: 'TorBox', field: /torbox/, entry: /torbox/ },
  { label: 'AllDebrid', field: /alldebrid|^ad(key|apikey)$/, entry: /alldebrid/ },
  { label: 'Premiumize', field: /premiumize/, entry: /premiumize/ },
  { label: 'Debrid-Link', field: /debridlink/, entry: /debridlink/ },
  { label: 'Offcloud', field: /offcloud/, entry: /offcloud/ },
  { label: 'Put.io', field: /putio/, entry: /putio/ },
  { label: 'Debrid', field: /debrid/, entry: /debrid/ },
];

const flat = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/** The service a setting's name points at, or null when it cannot be told. */
export function keyKindFor(fieldKey: string): KeyKind | null {
  const k = flat(fieldKey);
  return KINDS.find((kind) => kind.field.test(k)) ?? null;
}

function entryFits(kind: KeyKind, e: VaultPickerKey): boolean {
  const hay = flat(`${e.provider ?? ''} ${e.name} ${e.testType ?? ''}`);
  if (kind.entry.test(hay)) return true;
  if (kind.label === 'Debrid') return e.category === 'debrid';
  return !!kind.words && kind.words.test(`${e.provider ?? ''} ${e.name}`.toLowerCase());
}

/** What the "From Vault" list shows for one setting: its title, whether the kind was guessed, and the fitting keys. */
export function vaultKeysFor(fieldKey: string, all: VaultPickerKey[]): { kind: string | null; keys: VaultPickerKey[] } {
  const kind = keyKindFor(fieldKey);
  if (!kind) return { kind: null, keys: all };
  return { kind: kind.label, keys: all.filter((e) => entryFits(kind, e)) };
}
