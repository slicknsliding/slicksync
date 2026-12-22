'use client';

// Adding a Jellyfin server on the Addons page, and changing one later. The
// server is given to groups like an addon: when a group syncs, everyone in it
// gets their own account on it (server/utils/jellyfinHouseholdServers.js).
// SlickSync needs an administrator's say-so to make accounts - Quick Connect,
// an API key from the server's dashboard, or a username (password optional,
// as a Jellyfin account may have none). Servers people here already sign in
// with are offered at the top; where one of them is an administrator there,
// SlickSync connects with their sign-in and nothing is typed.

import { useEffect, useRef, useState } from 'react';
import { IntentLink as Link } from '@/components/layout/IntentLink';
import { ArrowPathIcon, CheckCircleIcon, ChevronDownIcon, EyeIcon, EyeSlashIcon, TrashIcon, XMarkIcon } from '@heroicons/react/24/outline';
import { Modal, Button, ConfirmModal, ToggleSwitch } from '@/components/ui';
import { AnchoredPopup } from '@/components/user/AnchoredPopup';
import { libraryPill } from './JellyfinServerCard';
import { toast } from '@/components/ui/Toast';
import { JellyfinLogo } from '@/components/jellyfin/JellyfinLogo';
import { api, type HouseholdServer, type HouseholdServerChange, type KnownHouseholdServer } from '@/lib/api';

type Method = 'quickconnect' | 'apikey' | 'username' | 'person';
type Group = { id: string; name: string; color?: string; description?: string };

const field = 'w-full px-4 py-3 rounded-xl text-sm bg-[var(--color-bg)] border border-default text-default placeholder:text-subtle';
const label = 'block text-sm font-medium mb-2 text-default';
const hint = 'text-xs mt-2 text-muted';

/** "Made an account for Sarah · linked Gary" - what a sync did, in a sentence. */
export function describeChanges(changes: HouseholdServerChange[]) {
  const names = (action: HouseholdServerChange['action']) => changes.filter((c) => c.action === action).map((c) => c.name);
  const list = (xs: string[]) => (xs.length <= 2 ? xs.join(' and ') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`);
  const parts: string[] = [];
  const made = names('made');
  const linked = names('linked');
  const on = names('on');
  const off = names('off');
  const libraries = names('libraries');
  if (made.length) parts.push(`made an account for ${list(made)}`);
  if (linked.length) parts.push(`linked ${list(linked)}'s own account${linked.length > 1 ? 's' : ''}`);
  if (on.length) parts.push(`switched ${list(on)} back on`);
  if (off.length) parts.push(`switched ${list(off)} off`);
  if (libraries.length) parts.push(`changed the libraries ${list(libraries)} sees`);
  const text = parts.join(' · ');
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : '';
}

const libId = (id: string) => id.replace(/-/g, '').toLowerCase();

function GroupPicker({ groups, selected, onChange, picks, total, onPill }: {
  groups: Group[];
  selected: Set<string>;
  onChange: (next: Set<string>) => void;
  /** Libraries ticked per group, when changing a server that is already added. */
  picks?: Record<string, string[]>;
  total?: number | null;
  onPill?: (groupId: string, anchor: HTMLElement) => void;
}) {
  if (!groups.length) {
    return <p className="text-sm text-muted">No groups yet - make one on the Groups page, then give the server to it here.</p>;
  }
  return (
    <div className="space-y-2 max-h-48 overflow-y-auto p-1">
      {groups.map((group) => {
        const on = selected.has(group.id);
        const toggle = () => {
          const next = new Set(selected);
          if (on) next.delete(group.id); else next.add(group.id);
          onChange(next);
        };
        return (
          <div
            key={group.id}
            role="button"
            tabIndex={0}
            aria-pressed={on}
            onClick={toggle}
            onKeyDown={(e) => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); toggle(); } }}
            className={`w-full flex items-center gap-3 p-3 rounded-xl text-left border transition-colors cursor-pointer ${on ? 'sync-chip-on' : 'sync-chip-off'}`}
          >
            <span className="w-3 h-3 rounded-full shrink-0" style={{ background: group.color || 'var(--color-primary)' }} />
            <span className="flex-1 min-w-0 font-medium truncate text-default">{group.name}</span>
            {on && onPill && (
              <button
                type="button"
                onClick={(e) => { e.stopPropagation(); onPill(group.id, e.currentTarget); }}
                aria-haspopup="dialog"
                aria-label={`Libraries for ${group.name}`}
                className="shrink-0 inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-medium border border-default text-default bg-surface-hover whitespace-nowrap"
              >
                {libraryPill(picks?.[group.id]?.length, total)} <ChevronDownIcon className="w-3 h-3 text-muted" />
              </button>
            )}
            <span className={`shrink-0 w-5 h-5 rounded-full border-2 flex items-center justify-center ${on ? 'bg-primary-solid border-primary-solid' : 'border-default'}`}>
              {on && <span className="w-2 h-2 rounded-full bg-white" />}
            </span>
          </div>
        );
      })}
    </div>
  );
}

/** "Libraries for <group>": the server's libraries with ticks; at least one stays on. */
function LibraryPopup({ anchor, group, libraries, state, picked, onChange, onClose }: {
  anchor: HTMLElement;
  group: Group;
  libraries: { id: string; name: string }[] | null;
  state: 'loading' | 'ready' | 'failed';
  /** Ticked ids; none means all of them. */
  picked: string[] | undefined;
  onChange: (next: string[] | null) => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLElement | null>(anchor);
  const ticked = (id: string) => !picked?.length || picked.includes(libId(id));
  const press = (id: string) => {
    if (!libraries) return;
    const now = libraries.map((l) => libId(l.id)).filter((l) => (picked?.length ? picked.includes(l) : true));
    const key = libId(id);
    const next = now.includes(key) ? now.filter((l) => l !== key) : [...now, key];
    if (!next.length) return; // at least one stays on
    onChange(next.length === libraries.length ? null : next);
  };
  return (
    <AnchoredPopup anchorRef={ref} onClose={onClose} label={`Libraries for ${group.name}`} width={300} align="start" caret closeButton={false} remote>
      <div className="flex items-start justify-between gap-2">
        <div className="text-[15px] font-bold text-default">Libraries for {group.name}</div>
        <button type="button" onClick={onClose} aria-label="Close" className="p-1 -m-1 text-muted"><XMarkIcon className="w-4 h-4" /></button>
      </div>
      <p className="text-xs text-muted mt-1">What people in this group see in their Jellyfin apps. Collections show only titles from the ticked libraries.</p>
      {state === 'loading' && <div className="py-4 flex justify-center"><span className="w-5 h-5 border-2 border-current border-t-transparent rounded-full animate-spin text-primary" /></div>}
      {state === 'failed' && <p className="text-sm text-error mt-3">Could not read the libraries from the server.</p>}
      {state === 'ready' && libraries && (
        <div className="mt-3 space-y-2 max-h-[18rem] overflow-y-auto p-0.5" role="group" aria-label="Libraries">
          {libraries.map((l) => {
            const on = ticked(l.id);
            return (
              <button
                key={l.id}
                type="button"
                role="checkbox"
                aria-checked={on}
                onClick={() => press(l.id)}
                className={`w-full flex items-center gap-3 px-3.5 py-2.5 rounded-xl text-left border transition-colors ${on ? 'sync-chip-on' : 'sync-chip-off'}`}
              >
                <span className="flex-1 min-w-0 font-medium truncate text-default">{l.name}</span>
                <span className={`shrink-0 w-5 h-5 rounded-full border-2 flex items-center justify-center ${on ? 'bg-primary-solid border-primary-solid' : 'border-default'}`}>
                  {on && <span className="w-2 h-2 rounded-full bg-white" />}
                </span>
              </button>
            );
          })}
        </div>
      )}
      {state === 'ready' && <p className="text-xs text-muted mt-3">Read from the server just now. At least one stays on.</p>}
    </AnchoredPopup>
  );
}

export function JellyfinServerModal({ isOpen, onClose, groups, server, onSaved }: {
  isOpen: boolean;
  onClose: () => void;
  groups: Group[];
  /** Changing one already added; adding a new one without. */
  server?: HouseholdServer | null;
  onSaved: () => void;
}) {
  const editing = !!server;
  const [address, setAddress] = useState('');
  const [checked, setChecked] = useState<{ serverUrl: string; display: string; quickConnect: boolean } | null>(null);
  const [checking, setChecking] = useState(false);
  const [name, setName] = useState('');
  const [method, setMethod] = useState<Method>('username');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [showApiKey, setShowApiKey] = useState(false);
  const [apiKey, setApiKey] = useState('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  // Which libraries each group sees (a group not here sees all), and whether accounts already on the server follow.
  const [picks, setPicks] = useState<Record<string, string[]>>({});
  const [alsoExisting, setAlsoExisting] = useState(false);
  const [libs, setLibs] = useState<{ id: string; name: string }[] | null>(null);
  const [libState, setLibState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [libPopup, setLibPopup] = useState<{ groupId: string; anchor: HTMLElement } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [quick, setQuick] = useState<{ code: string; secret: string; device: string; serverUrl: string } | null>(null);
  const [quickState, setQuickState] = useState<'idle' | 'starting' | 'waiting' | 'approved' | 'expired'>('idle');
  const [known, setKnown] = useState<KnownHouseholdServer[] | null>(null);
  // The address is AIOStreams or AIOMetadata: already an addon here, its people on the Users page.
  const [otherKind, setOtherKind] = useState<string | null>(null);
  const [picked, setPicked] = useState<KnownHouseholdServer | null>(null);
  const poll = useRef<ReturnType<typeof setInterval> | null>(null);
  const stopPoll = () => { if (poll.current) clearInterval(poll.current); poll.current = null; };

  useEffect(() => {
    if (!isOpen) { stopPoll(); return; }
    setAddress(''); setChecked(null); setName(server?.name || ''); setMethod('username'); setUsername(''); setPassword('');
    setShowPassword(false); setApiKey(''); setSelected(new Set(server?.groupIds || [])); setError(null);
    setPicks({ ...(server?.libraries || {}) }); setAlsoExisting(!!server?.alsoExisting); setLibs(null); setLibPopup(null);
    setQuick(null); setQuickState('idle'); setSaving(false); setSyncing(false); setPicked(null); setKnown(null); setOtherKind(null);
    if (!server) api.householdServersKnown().then((r) => setKnown(r.servers || [])).catch(() => setKnown([]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, server?.id]);
  useEffect(() => () => stopPoll(), []);

  const openLibraries = (groupId: string, anchor: HTMLElement) => {
    if (libPopup?.groupId === groupId) { setLibPopup(null); return; }
    setLibPopup({ groupId, anchor });
    if (!server) return;
    // Read from the server each time it opens, so a library added since shows.
    setLibState('loading');
    api.householdServerLibraries(server.id)
      .then((r) => { setLibs(r.libraries); setLibState('ready'); })
      .catch(() => setLibState('failed'));
  };

  const check = async (typed?: string) => {
    const value = (typed ?? address).trim();
    if (!value) { setError('Enter the server address'); return null; }
    if (checked && (value === checked.serverUrl || value === checked.display)) return checked;
    setChecking(true);
    setError(null);
    try {
      const info = await api.checkHouseholdServer(value);
      if (info.kind !== 'jellyfin') { setOtherKind(info.kindLabel); setChecked(null); return null; }
      setOtherKind(null);
      const next = { serverUrl: info.serverUrl, display: info.display, quickConnect: info.quickConnect };
      setChecked(next);
      setAddress(info.serverUrl);
      if (!name.trim()) setName(info.suggestedName || info.display);
      return next;
    } catch (e) {
      setChecked(null);
      setError((e as Error)?.message || 'Could not reach the server');
      return null;
    } finally {
      setChecking(false);
    }
  };

  const finish = async (body: Parameters<typeof api.addHouseholdServer>[0]) => {
    setSaving(true);
    setError(null);
    try {
      const result = await api.addHouseholdServer(body);
      const said = describeChanges(result.changes || []);
      toast.success(said ? `${result.name} added · ${said}` : `${result.name} added`);
      onSaved();
      onClose();
    } catch (e) {
      setError((e as Error)?.message || 'Could not add the server');
      if (method === 'quickconnect') setQuickState('expired');
    } finally {
      setSaving(false);
    }
  };

  const startQuick = async () => {
    const at = await check();
    if (!at) return;
    if (!at.quickConnect) { setError('Quick Connect is turned off on this server - use an API key or a username'); return; }
    stopPoll();
    setQuickState('starting');
    setError(null);
    try {
      const started = await api.householdServerQuickConnect(at.serverUrl);
      setQuick(started);
      setQuickState('waiting');
      poll.current = setInterval(async () => {
        try {
          const status = await api.householdServerQuickConnectStatus({ serverUrl: started.serverUrl, secret: started.secret, device: started.device });
          if (status.expired) { stopPoll(); setQuickState('expired'); return; }
          if (!status.authenticated) return;
          stopPoll();
          setQuickState('approved');
          await finish({ serverUrl: started.serverUrl, name: name.trim(), groupIds: [...selected], method: 'quickconnect', secret: started.secret, device: started.device });
        } catch { /* a blip isn't a failure; keep waiting */ }
      }, 3000);
    } catch (e) {
      setQuickState('idle');
      setError((e as Error)?.message || 'Could not start Quick Connect');
    }
  };

  // One of the servers people already use: address and name filled in, and
  // their administrator's sign-in when there is one.
  const pickKnown = (k: KnownHouseholdServer) => {
    if (picked?.url === k.url) { setPicked(null); setAddress(''); setChecked(null); setName(''); setMethod('username'); return; }
    stopPoll(); setQuick(null); setQuickState('idle'); setError(null);
    setPicked(k);
    setAddress(k.url);
    setChecked(null);
    setName(k.name);
    setMethod(k.admin ? 'person' : 'username');
    check(k.url);
  };

  const pick = (next: Method) => {
    setMethod(next);
    setError(null);
    if (next !== 'quickconnect') { stopPoll(); setQuick(null); setQuickState('idle'); }
  };

  const submit = async () => {
    if (editing && server) {
      setSaving(true);
      setError(null);
      try {
        const libraries: Record<string, string[] | null> = {};
        for (const g of selected) libraries[g] = picks[g]?.length ? picks[g] : null;
        const saved = await api.updateHouseholdServer(server.id, { name: name.trim(), groupIds: [...selected], libraries, alsoExisting });
        const said = describeChanges(saved.changes || []);
        toast.success('Saved', { line: said || 'Sync a group to give its people their accounts.' });
        onSaved();
        onClose();
      } catch (e) {
        setError((e as Error)?.message || 'Could not save');
      } finally {
        setSaving(false);
      }
      return;
    }
    if (!revealed) { await check(); return; }
    if (method === 'person' && picked?.admin) {
      await finish({ serverUrl: picked.url, name: name.trim(), groupIds: [...selected], method: 'person', personId: picked.admin.id });
      return;
    }
    if (method === 'quickconnect') { startQuick(); return; }
    const at = await check();
    if (!at) return;
    if (method === 'apikey' && !apiKey.trim()) { setError('Paste the API key'); return; }
    if (method === 'username' && !username.trim()) { setError('Enter the administrator’s username'); return; }
    await finish({
      serverUrl: at.serverUrl, name: name.trim(), groupIds: [...selected], method,
      ...(method === 'apikey' ? { apiKey: apiKey.trim() } : { username: username.trim(), password }),
    });
  };

  const syncNow = async () => {
    if (!server) return;
    setSyncing(true);
    try {
      const { changes } = await api.syncHouseholdServer(server.id);
      const failed = changes.filter((c) => c.action === 'failed');
      const said = describeChanges(changes);
      if (failed.length) toast.error(failed[0].detail ? `${failed[0].name}: ${failed[0].detail}` : `Couldn't finish for ${failed.map((f) => f.name).join(', ')}`);
      else toast.success(said || 'Everyone already has their account');
      onSaved();
    } catch (e) {
      toast.error((e as Error)?.message || 'Could not sync');
    } finally {
      setSyncing(false);
    }
  };

  const remove = async () => {
    if (!server) return;
    try {
      await api.removeHouseholdServer(server.id);
      toast.success(`${server.name} removed`);
      onSaved();
      onClose();
    } catch (e) {
      toast.error((e as Error)?.message || 'Could not remove it');
    }
  };

  // With servers to offer, the form opens with just them and an address;
  // the rest follows once one is picked or an address is found.
  const offering = !editing && !!known?.length;
  const revealed = !otherKind && (editing || !offering || !!picked || !!checked);

  const seg = (m: Method, text: string) => (
    <button
      type="button"
      onClick={() => pick(m)}
      className={`flex-1 min-w-0 py-2 px-1 rounded-xl text-[13px] font-medium whitespace-nowrap border transition-colors ${method === m ? 'sync-chip-on text-default' : 'sync-chip-off text-muted'}`}
    >
      {text}
    </button>
  );

  return (
    <>
      <Modal isOpen={isOpen} onClose={() => { stopPoll(); onClose(); }} size="md">
        <div className="space-y-4">
          <div>
            <h2 className="text-xl font-bold text-default flex items-center gap-2.5">
              <JellyfinLogo size={24} /> {editing ? server?.name : 'Add a Jellyfin server'}
            </h2>
            <p className="text-sm text-muted mt-1">
              {editing
                ? `${server?.address} · everyone in the groups it's given to gets their own account on it, for any Jellyfin app.`
                : 'Everyone in the groups you give it to gets their own account on it, for any Jellyfin app.'}
            </p>
          </div>

          {offering && (
            <div>
              <span className={label}>Already in SlickSync</span>
              <div className="space-y-2">
                {known!.map((k) => {
                  const on = picked?.url === k.url;
                  const who = k.people.length <= 2 ? k.people.join(' and ') : `${k.people.slice(0, 2).join(', ')} and ${k.people.length - 2} more`;
                  return (
                    <button
                      key={k.url}
                      type="button"
                      onClick={() => pickKnown(k)}
                      aria-pressed={on}
                      className={`w-full flex flex-wrap sm:flex-nowrap items-center gap-x-3 gap-y-1.5 p-3 rounded-2xl text-left border transition-colors ${on ? 'sync-chip-on' : 'sync-chip-off'}`}
                    >
                      <span className="w-10 h-10 rounded-[11px] flex items-center justify-center shrink-0" style={{ background: '#000b25', border: '1px solid rgba(120,130,220,.35)' }}>
                        <JellyfinLogo size={22} />
                      </span>
                      <span className="min-w-0 flex-1 basis-[calc(100%-3.25rem)] sm:basis-auto">
                        <span className="block font-semibold text-default truncate">{k.name}</span>
                        <span className="block text-[12.5px] text-muted">{k.address !== k.name ? `${k.address} · ` : ''}{who} sign{k.people.length === 1 ? 's' : ''} in here</span>
                      </span>
                      <span className={`ml-[3.25rem] sm:ml-auto shrink-0 text-[11.5px] px-2.5 py-0.5 rounded-full border whitespace-nowrap ${k.admin ? 'border-[rgba(63,185,80,.35)] quick-approved' : 'border-default text-muted'}`}>
                        {k.admin ? `${k.admin.name} is an admin` : 'No admin here'}
                      </span>
                    </button>
                  );
                })}
              </div>
              {!picked && (
                <div className="flex items-center gap-2.5 text-[12.5px] text-muted mt-4 before:content-[''] before:flex-1 before:h-px before:bg-[var(--color-surface-border)] after:content-[''] after:flex-1 after:h-px after:bg-[var(--color-surface-border)]">
                  or type another one
                </div>
              )}
            </div>
          )}

          {!editing && !picked && (
            <div>
              <label htmlFor="jf-server-address" className={label}>Server address</label>
              <input
                id="jf-server-address"
                type="text"
                inputMode="url"
                autoComplete="url"
                value={address}
                onChange={(e) => { setAddress(e.target.value); setChecked(null); setOtherKind(null); }}
                onBlur={() => { if (address.trim() && !checked) check(); }}
                onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); check(); } }}
                placeholder="jellyfin.example.com"
                className={field}
              />
              {checking && <p className={hint}>Checking…</p>}
              {checked && !checking && <p className="text-xs mt-2 flex items-center gap-1 quick-approved"><CheckCircleIcon className="w-4 h-4" /> Found it</p>}
              {otherKind && !checking && (
                <div className="mt-3 rounded-xl border border-default bg-surface-hover p-3 text-sm text-default">
                  <p className="font-semibold">That&apos;s {otherKind}.</p>
                  <p className="text-muted mt-1">
                    It&apos;s a Jellyfin server and an addon in one, so it&apos;s added on this page as an addon, and its card says it&apos;s a Jellyfin server too.
                    Its people are profiles of the configuration, on the <b className="text-default">Users</b> page - add one there with + Add.
                  </p>
                  <Link href="/users" onClick={onClose} className="inline-block mt-2 text-sm font-medium text-primary">Open Users →</Link>
                </div>
              )}
            </div>
          )}

          {revealed && (
          <div>
            <label htmlFor="jf-server-name" className={label}>Display name</label>
            <input id="jf-server-name" type="text" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} placeholder="Home Jellyfin" className={field} />
            <p className={hint}>What people see in SlickSync.{editing || picked ? '' : ' Filled in from the server’s own name.'}</p>
          </div>
          )}

          {revealed && !editing && method === 'person' && picked?.admin && (
            <div>
              <span className={label}>Connect as an administrator</span>
              <div className="flex items-center gap-3 p-3 rounded-xl border sync-chip-on">
                <span className="w-8 h-8 rounded-full flex items-center justify-center text-sm font-bold bg-surface-hover text-default shrink-0">{picked.admin.name.charAt(0).toUpperCase()}</span>
                <span className="min-w-0">
                  <span className="block font-semibold text-default">With {picked.admin.name}&apos;s sign-in</span>
                  <span className="block text-[12.5px] text-muted">{picked.admin.name} is an administrator on this server - nothing to type</span>
                </span>
              </div>
              <button type="button" onClick={() => pick('username')} className="text-[12.5px] text-muted underline underline-offset-4 mt-2.5">
                Use Quick Connect, an API key or a username instead
              </button>
            </div>
          )}

          {revealed && !editing && method !== 'person' && (
            <div>
              <span className={label}>Connect as an administrator</span>
              {picked?.admin && (
                <button type="button" onClick={() => pick('person')} className="text-[12.5px] text-muted underline underline-offset-4 mb-2.5 block">
                  Connect with {picked.admin.name}&apos;s sign-in instead
                </button>
              )}
              <div className="flex gap-1.5">
                {seg('quickconnect', 'Quick Connect')}
                {seg('apikey', 'API key')}
                {seg('username', 'Username')}
              </div>
              {method === 'username' && (
                <div className="space-y-3 mt-3">
                  <div>
                    <label htmlFor="jf-admin-user" className={label}>Username</label>
                    <input id="jf-admin-user" type="text" autoComplete="off" value={username} onChange={(e) => setUsername(e.target.value)} className={field} />
                  </div>
                  <div>
                    <label htmlFor="jf-admin-pw" className={label}>Password <span className="font-normal text-muted">(optional)</span></label>
                    <div className="relative">
                      <input
                        id="jf-admin-pw"
                        type={showPassword ? 'text' : 'password'}
                        autoComplete="off"
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        placeholder="Empty if it has none"
                        className={`${field} pr-12`}
                      />
                      <button type="button" onClick={() => setShowPassword((v) => !v)} className="absolute right-3 top-1/2 -translate-y-1/2 p-1 text-muted" aria-label={showPassword ? 'Hide password' : 'Show password'}>
                        {showPassword ? <EyeSlashIcon className="w-5 h-5" /> : <EyeIcon className="w-5 h-5" />}
                      </button>
                    </div>
                  </div>
                </div>
              )}
              {method === 'apikey' && (
                <div className="mt-3">
                  <div className="relative">
                    <input type={showApiKey ? 'text' : 'password'} autoComplete="off" value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder="API key" className={`${field} pr-12`} aria-label="API key" />
                    <button type="button" onClick={() => setShowApiKey((v) => !v)} className="absolute right-3 top-1/2 -translate-y-1/2 p-1 text-muted" aria-label={showApiKey ? 'Hide API key' : 'Show API key'}>
                      {showApiKey ? <EyeSlashIcon className="w-5 h-5" /> : <EyeIcon className="w-5 h-5" />}
                    </button>
                  </div>
                  <p className={hint}>Dashboard → API Keys on the server, then + to make one.</p>
                </div>
              )}
              {method === 'quickconnect' && (
                <div className="mt-3 text-center space-y-2">
                  {quickState === 'idle' && <p className="text-sm text-muted text-left">You&apos;ll get a code to approve in a Jellyfin app signed in as an administrator.</p>}
                  {quickState === 'starting' && <div className="py-4 flex justify-center"><span className="w-6 h-6 border-2 border-current border-t-transparent rounded-full animate-spin text-primary" /></div>}
                  {(quickState === 'waiting' || quickState === 'approved') && quick && (
                    <>
                      <div className="py-3 rounded-2xl bg-surface-hover border border-default">
                        <div className="text-3xl font-bold tracking-[0.3em] font-mono text-default">{quick.code}</div>
                      </div>
                      <p className="text-sm text-muted">In a Jellyfin app signed in as an administrator: Settings, then Quick Connect.</p>
                      <div className={`flex items-center justify-center gap-2 text-sm ${quickState === 'approved' ? 'quick-approved' : 'text-muted'}`}>
                        {quickState === 'approved'
                          ? <><CheckCircleIcon className="w-5 h-5" /> Approved, adding…</>
                          : <><span className="w-3.5 h-3.5 border-2 border-current border-t-transparent rounded-full animate-spin" /> Waiting for approval</>}
                      </div>
                    </>
                  )}
                  {quickState === 'expired' && (
                    <Button variant="secondary" leftIcon={<ArrowPathIcon className="w-4 h-4" />} onClick={startQuick}>Get a new code</Button>
                  )}
                </div>
              )}
              <p className={hint}>Jellyfin only lets administrators make accounts, so SlickSync makes each person&apos;s with this.</p>
            </div>
          )}

          {revealed && (
          <div>
            <span className={label}>Give it to groups</span>
            <GroupPicker
              groups={groups}
              selected={selected}
              onChange={setSelected}
              {...(editing ? { picks, total: libs?.length ?? server?.libraryCount ?? null, onPill: openLibraries } : {})}
            />
          </div>
          )}

          {revealed && editing && (
            <div
              role="button"
              tabIndex={0}
              aria-pressed={alsoExisting}
              onClick={() => setAlsoExisting((v) => !v)}
              onKeyDown={(e) => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); setAlsoExisting((v) => !v); } }}
              className="flex items-start gap-3 p-3.5 rounded-2xl border border-default bg-surface-hover cursor-pointer"
            >
              <span className="flex-1 min-w-0">
                <span className="block text-sm font-semibold text-default">Also change accounts already on the server</span>
                <span className="block text-xs text-muted mt-1">Off: only the accounts SlickSync makes follow the libraries above. Changed on the Jellyfin dashboard? SlickSync puts it back on the next sync.</span>
              </span>
              <ToggleSwitch checked={alsoExisting} onChange={() => setAlsoExisting((v) => !v)} title="Also change accounts already on the server" className="mt-1" />
            </div>
          )}

          {error && <p className="text-sm text-error">{error}</p>}

          {editing && (
            <div className="flex flex-wrap gap-2 pt-1">
              <Button variant="secondary" size="sm" leftIcon={<ArrowPathIcon className={`w-4 h-4 ${syncing ? 'animate-spin' : ''}`} />} onClick={syncNow} isLoading={syncing}>
                Sync now
              </Button>
              <Button variant="ghost" size="sm" leftIcon={<TrashIcon className="w-4 h-4" />} onClick={() => setConfirmRemove(true)}>
                Remove
              </Button>
            </div>
          )}

          <div className="flex gap-3 pt-1">
            <Button variant="secondary" className="flex-1" onClick={() => { stopPoll(); onClose(); }}>Cancel</Button>
            <Button
              variant="primary"
              className="flex-1"
              onClick={submit}
              isLoading={saving}
              disabled={checking || !!otherKind || (!editing && method === 'quickconnect' && (quickState === 'waiting' || quickState === 'starting' || quickState === 'approved'))}
            >
              {editing ? 'Save' : !revealed ? 'Continue' : method === 'quickconnect' && quickState === 'idle' ? 'Get a code' : 'Add server'}
            </Button>
          </div>
        </div>
      </Modal>
      {libPopup && (() => {
        const group = groups.find((g) => g.id === libPopup.groupId);
        return group ? (
          <LibraryPopup
            anchor={libPopup.anchor}
            group={group}
            libraries={libs}
            state={libState}
            picked={picks[group.id]}
            onChange={(next) => setPicks((p) => {
              const out = { ...p };
              if (next) out[group.id] = next; else delete out[group.id];
              return out;
            })}
            onClose={() => setLibPopup(null)}
          />
        ) : null;
      })()}
      <ConfirmModal
        isOpen={confirmRemove}
        onClose={() => setConfirmRemove(false)}
        onConfirm={() => { setConfirmRemove(false); remove(); }}
        title={`Remove ${server?.name || 'this server'}?`}
        description="SlickSync stops managing it. The accounts on the server stay as they are - nobody is signed out of their apps - but SlickSync stops tracking what's watched through them."
        confirmText="Remove"
        variant="danger"
      />
    </>
  );
}
