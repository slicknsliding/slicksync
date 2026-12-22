'use client';

// Jellyfin collections (Jellyfin servers and AIOStreams), one page. An AIOStreams account and a
// household's own Jellyfin server are both picked here; a Jellyfin server
// opens components/jellyfin/ServerCollections (catalogs as server-wide
// Jellyfin collections). For an AIOStreams account, the rest of this note:
//
// AIOStreams Collections - which of SlickSync's catalogs show up as
// collections in an AIOStreams login's apps (and every Jellyfin app signed in
// to it), in what order, under what name and cover. The counterpart of Nuvio
// Collections, and laid out like it: pick the account, then the profile. A
// profile sees its account's collections until it's given its own - the
// first change on a profile sets that up in AIOStreams with a variant on that
// profile (server/utils/aioProfileVariants.js). Out of the box every catalog
// with titles is one collection; once arranged here, the arrangement is
// used. Served through the AIOStreams link - see server/utils/aioCollections.js
// and routes/traxAddon.js. A tile opens its own page ([collectionId]/page.tsx).

import { Fragment, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { IntentLink as Link } from '@/components/layout/IntentLink';
import {
  ArrowLeftIcon, PlusIcon, EyeSlashIcon, EyeIcon, TrashIcon, ArrowUturnLeftIcon, Squares2X2Icon,
  ArrowUpTrayIcon, DocumentDuplicateIcon,
} from '@heroicons/react/24/outline';
import { rectSortingStrategy, arrayMove } from '@dnd-kit/sortable';
import type { DragEndEvent } from '@dnd-kit/core';
import { Header, Breadcrumbs } from '@/components/layout/Header';
import { PageSection } from '@/components/layout/PageContainer';
import { NebulaPageHeading } from '@/components/layout/NebulaTopbar';
import { useLayoutMode } from '@/lib/layout-mode';
import { usePageDesign, usePageArrangement } from '@/lib/arrange';
import { useIsTV } from '@/lib/hooks/useIsTV';
import { TVPageProvider } from '@/components/tv/TVPageProvider';
import { TVFocusable } from '@/components/tv/TVFocusable';
import { TVLink } from '@/components/tv/TVLink';
import { V2DetailHead, V2Tiles, type V2MenuItem } from '@/components/v2/V2Detail';
import { V2Button, V2Status } from '@/components/v2/V2Bits';
import { ArrangeBar, ArrangeButton, ArrangeSection, HiddenTray } from '@/components/ui/Arrange';
import { JfLead, JfSwitcher, JfChoices, JfCollectionTile } from '@/components/v2/JellyfinCollectionsV2';
import { Avatar } from '@/components/ui/Avatar';
import { ServerStackIcon } from '@heroicons/react/24/outline';
import { ServerCollections } from '@/components/jellyfin/ServerCollections';
import {
  Card, Button, ConfirmModal, Badge, Modal,
  DndContext, closestCenter, SortableContext, useSortable, useSortableSensors, CSS,
} from '@/components/ui';
import { toast } from '@/components/ui/Toast';
import { ShareCodeDialog, PasteCodeDialog } from '@/components/ui/ShareCodeDialog';
import { encodeAioCollectionsShareCode, decodeShareCode } from '@/lib/shareCodes';
import { usePersonalFeatures } from '@/lib/hooks/usePersonalFeatures';
import { posterUrl, cachedImageUrl } from '@/lib/posterUrl';
import { api, type AioCollection, type AioCollectionAccount, type AioCollectionsView, type AioCollectionsExport, type JellyfinCollectionServer } from '@/lib/api';

const LIST = '/catalogs/aiostreams-collections';

// TV: one D-pad stop around a button; OK calls the same handler the click does.
// Renders its children untouched (no wrapper) off TV.
function TV({ onEnter, className, off, children }: { onEnter: () => void; className?: string; off?: boolean; children: ReactNode }) {
  const isTV = useIsTV();
  if (!isTV || off) return <>{children}</>;
  return <TVFocusable onEnterPress={onEnter} className={className}>{children}</TVFocusable>;
}

function Tile({ c, onOpen, onToggle, onRemove }: {
  c: AioCollection;
  onOpen: () => void;
  onToggle: () => void;
  onRemove: () => void;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: c.id });
  // A cover that is just a title's poster shows like that title's poster card.
  const { rpdbEnabled } = usePersonalFeatures();
  const coverSrc = c.coverTitleId ? posterUrl({ id: c.coverTitleId, poster: c.cover }, rpdbEnabled) : cachedImageUrl(c.cover, 342);
  return (
    <div
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition, zIndex: isDragging ? 10 : undefined }}
      {...attributes}
      {...listeners}
      role="button"
      tabIndex={0}
      onClick={onOpen}
      onKeyDown={(e) => { if (e.key === 'Enter' && e.target === e.currentTarget) onOpen(); }}
      aria-label={`Open ${c.name}`}
      title="Open, or drag to reorder"
      className={`group rounded-2xl overflow-hidden bg-surface-hover border border-default hover:border-primary/50 transition-colors cursor-pointer active:cursor-grabbing ${c.hidden ? 'opacity-50' : ''}`}
    >
      <TV onEnter={onOpen}>
      <div className="relative aspect-[2/3] bg-surface">
        {coverSrc
          // eslint-disable-next-line @next/next/no-img-element
          ? <img src={coverSrc} alt="" className="absolute inset-0 w-full h-full object-cover" draggable={false} />
          : <div className="absolute inset-0 flex items-center justify-center"><Squares2X2Icon className="w-10 h-10 text-muted" /></div>}
        {c.hidden && (
          <span className="absolute inset-0 flex items-center justify-center bg-black/40"><EyeSlashIcon className="w-8 h-8 text-white" /></span>
        )}
      </div>
      </TV>
      <div className="p-2.5">
        <p className="text-sm font-medium text-default truncate">{c.name}</p>
        <p className="text-[11px] text-muted truncate">
          {c.titles} title{c.titles === 1 ? '' : 's'}{c.catalogIds.length > 1 ? ` · ${c.catalogIds.length} catalogs` : ''}
        </p>
        <div className="flex items-center gap-1 mt-2" onClick={(e) => e.stopPropagation()} onPointerDown={(e) => e.stopPropagation()}>
          <TV onEnter={onToggle}>
            <button type="button" onClick={onToggle} className="p-1.5 rounded-lg text-muted hover:text-default hover:bg-surface" title={c.hidden ? 'Show' : 'Hide'} aria-label={c.hidden ? `Show ${c.name}` : `Hide ${c.name}`}>
              {c.hidden ? <EyeIcon className="w-4 h-4" /> : <EyeSlashIcon className="w-4 h-4" />}
            </button>
          </TV>
          <TV onEnter={onRemove} className="ml-auto">
            <button type="button" onClick={onRemove} className="p-1.5 rounded-lg text-muted hover:text-error hover:bg-surface ml-auto" title="Remove" aria-label={`Remove ${c.name}`}>
              <TrashIcon className="w-4 h-4" />
            </button>
          </TV>
        </div>
      </div>
    </div>
  );
}

export default function AiostreamsCollectionsPage() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const userId = searchParams.get('user') || '';
  const profileParam = searchParams.get('profile') || '';
  const { layoutMode } = useLayoutMode();
  // v2 page design (Themes → Layout → Page design); Classic stays as it is.
  const { design } = usePageDesign();
  const isTV = useIsTV();
  const v2 = design === 'v2' && !isTV;
  const Wrapper = isTV ? TVPageProvider : Fragment;
  const [accounts, setAccounts] = useState<AioCollectionAccount[] | null>(
    () => api.peekGet<{ accounts: AioCollectionAccount[] }>('/jellyfin/collections/accounts')?.accounts ?? null,
  );

  const serverKey = searchParams.get('server') || '';
  const [servers, setServers] = useState<JellyfinCollectionServer[] | null>(
    () => api.peekGet<{ servers: JellyfinCollectionServer[] }>('/jellyfin/server-collections/servers')?.servers ?? null,
  );

  const loadAccounts = useCallback(() => {
    api.getAioCollectionAccounts()
      .then((r) => setAccounts(r.accounts))
      .catch((e: any) => { toast.error(e?.message || 'Could not load the AIOStreams accounts'); setAccounts((a) => a ?? []); });
  }, []);
  useEffect(() => { loadAccounts(); }, [loadAccounts]);
  useEffect(() => {
    api.getJellyfinCollectionServers()
      .then((r) => setServers(r.servers))
      .catch(() => setServers((s) => s ?? []));
  }, []);

  const loading = accounts === null || servers === null;
  const choices = (accounts?.length || 0) + (servers?.length || 0);

  // Only one AIOStreams account or Jellyfin server: nothing to pick.
  useEffect(() => {
    if (userId || serverKey || loading || choices !== 1) return;
    if (accounts?.length) router.replace(`${LIST}?user=${encodeURIComponent(accounts[0].id)}`);
    else if (servers?.length) router.replace(`${LIST}?server=${encodeURIComponent(servers[0].key)}`);
  }, [accounts, servers, userId, serverKey, loading, choices, router]);

  const selected = accounts?.find((a) => a.id === userId) || null;
  const selectedServer = !selected ? servers?.find((s) => s.key === serverKey) || null : null;
  const profile = selected?.profiles.find((p) => p.id === profileParam) || null;
  const pick = (id: string) => router.push(id ? `${LIST}?user=${encodeURIComponent(id)}` : LIST);
  const pickServer = (key: string) => router.push(`${LIST}?server=${encodeURIComponent(key)}`);
  const pickProfile = (id: string | null) =>
    router.replace(`${LIST}?user=${encodeURIComponent(userId)}${id ? `&profile=${encodeURIComponent(id)}` : ''}`);

  const backButton = (
    <TV onEnter={() => router.push('/catalogs')}>
      <Button variant="ghost" size="sm" leftIcon={<ArrowLeftIcon className="w-4 h-4" />} onClick={() => router.push('/catalogs')}>
        Back
      </Button>
    </TV>
  );
  const subtitle = 'Which catalogs show up as collections in AIOStreams’ apps and on your own Jellyfin server';
  const switcher = (
    <JfSwitcher
      servers={servers || []}
      accounts={accounts || []}
      serverKey={selectedServer?.key || ''}
      accountId={selected?.id || ''}
      profileId={profile?.id || null}
      onPickServer={pickServer}
      onPickAccount={pick}
      onPickProfile={pickProfile}
    />
  );

  return (
    <Wrapper>
      {layoutMode !== 'nebula' && (
        <Header
          title={<Breadcrumbs items={[{ label: 'Catalogs', href: '/catalogs' }, { label: 'Jellyfin Collections' }]} className="text-xl font-semibold" />}
          subtitle={v2 ? '' : subtitle}
          actions={backButton}
        />
      )}
      <div className={layoutMode === 'nebula' ? 'px-4 md:px-6 pb-8 pt-6' : 'p-8'}>
        <div className={layoutMode === 'nebula' ? 'mx-auto' : ''} style={layoutMode === 'nebula' ? { maxWidth: 'min(120rem, 92vw)' } : undefined}>
          {layoutMode === 'nebula' && (
            v2
              ? <NebulaPageHeading title="Catalogs" leading={backButton} />
              : <NebulaPageHeading title="Jellyfin Collections" subtitle={subtitle} leading={backButton} />
          )}

          {v2 && (
            selectedServer ? (
              <ServerCollections key={selectedServer.key} server={selectedServer} canSwitch={choices > 1} onSwitch={() => pick('')} v2 switcher={switcher} />
            ) : selected ? (
              <AccountCollections
                key={`${selected.id}:${profile?.id || ''}`}
                account={selected}
                profile={profile}
                accounts={accounts || []}
                onProfileChanged={loadAccounts}
                v2
                switcher={switcher}
              />
            ) : (
              <>
                <V2DetailHead lead={<JfLead />} title="Jellyfin Collections" facts="collections on a Jellyfin server or AIOStreams" />
                <JfChoices
                  loading={loading || (!userId && !serverKey && choices === 1)}
                  servers={servers || []}
                  accounts={accounts || []}
                  onPickServer={pickServer}
                  onPickAccount={pick}
                />
              </>
            )
          )}

          {!v2 && <PageSection>
            {/* Same account grid -> compact strip as Nuvio Collections. */}
            {selectedServer ? (
              <ServerCollections key={selectedServer.key} server={selectedServer} canSwitch={choices > 1} onSwitch={() => pick('')} />
            ) : !selected ? (
              <Card padding="lg" className="mb-6">
                <label className="block text-xs font-medium text-muted mb-3">AIOStreams account or Jellyfin server</label>
                {loading || (!userId && !serverKey && choices === 1) ? (
                  <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-3">
                    {Array.from({ length: 4 }).map((_, i) => <div key={i} className="h-20 rounded-xl skeleton-fill" />)}
                  </div>
                ) : choices === 0 ? (
                  <p className="text-xs text-subtle">
                    Nobody here signs in with AIOStreams or to a Jellyfin server of their own yet. Add someone with Users &rarr; Add &rarr; Jellyfin.{' '}
                    <TVLink inline href="/guides/add-jellyfin-account" className="text-primary hover:underline">How</TVLink>
                  </p>
                ) : (
                  <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-3">
                    {(servers || []).map((s) => (
                      <TV key={s.key} onEnter={() => pickServer(s.key)} className="[&>button]:w-full">
                      <button
                        type="button"
                        onClick={() => pickServer(s.key)}
                        className="flex items-center gap-3 p-3 rounded-xl border border-default hover:border-primary/50 bg-subtle hover:bg-surface-hover transition-colors text-left"
                      >
                        <span className="w-10 h-10 rounded-xl bg-surface-hover flex items-center justify-center shrink-0"><ServerStackIcon className="w-5 h-5 text-muted" /></span>
                        <div className="min-w-0">
                          <p className="text-sm font-medium text-default truncate">{s.name}</p>
                          <p className="text-xs text-subtle truncate">{s.people.map((p) => p.username).join(', ')}</p>
                          <Badge variant="jellyfin" size="sm" className="mt-1">Jellyfin</Badge>
                        </div>
                      </button>
                      </TV>
                    ))}
                    {(accounts || []).map((a) => (
                      <TV key={a.id} onEnter={() => pick(a.id)} className="[&>button]:w-full">
                      <button
                        type="button"
                        onClick={() => pick(a.id)}
                        className="flex items-center gap-3 p-3 rounded-xl border border-default hover:border-primary/50 bg-subtle hover:bg-surface-hover transition-colors text-left"
                      >
                        <Avatar name={a.name} email={a.email || undefined} src={a.avatarUrl || undefined} useGravatar={a.useGravatar} colorIndex={a.colorIndex ?? undefined} size="md" />
                        <div className="min-w-0">
                          <p className="text-sm font-medium text-default truncate">{a.name}</p>
                          {a.profiles.length > 0 && <p className="text-xs text-subtle truncate">{a.profiles.map((p) => p.name).join(', ')}</p>}
                          <Badge variant="aiostreams" size="sm" className="mt-1">AIOStreams</Badge>
                        </div>
                      </button>
                      </TV>
                    ))}
                  </div>
                )}
              </Card>
            ) : (
              <Card padding="lg" className="mb-6">
                <div className="flex flex-wrap gap-x-6 gap-y-3 items-end">
                  <TV onEnter={() => (choices > 1 ? pick('') : undefined)} off={choices <= 1}>
                  <button
                    type="button"
                    onClick={() => (choices > 1 ? pick('') : undefined)}
                    className="flex items-center gap-3 pr-3 rounded-xl hover:bg-surface-hover transition-colors text-left"
                    title={choices > 1 ? 'Switch account' : undefined}
                  >
                    <Avatar name={selected.name} email={selected.email || undefined} src={selected.avatarUrl || undefined} useGravatar={selected.useGravatar} colorIndex={selected.colorIndex ?? undefined} size="md" />
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 min-w-0">
                        <p className="text-sm font-medium text-default truncate">{selected.name}</p>
                        <Badge variant="aiostreams" size="sm" className="shrink-0">AIOStreams</Badge>
                      </div>
                      {choices > 1 && <p className="text-xs text-primary">Switch account</p>}
                    </div>
                  </button>
                  </TV>

                  {selected.profiles.length > 0 && (
                    <div>
                      <label className="block text-xs font-medium text-muted mb-1.5">Profile</label>
                      {/* Same profile pills as Nuvio Collections. A profile still on its
                          account's collections says so; one with its own is marked. */}
                      <div className="flex flex-wrap gap-2">
                        {[{ id: null as string | null, name: selected.name, own: true }, ...selected.profiles].map((p) => {
                          const on = (p.id || null) === (profile?.id || null);
                          return (
                            <TV key={p.id || 'main'} onEnter={() => pickProfile(p.id)}>
                            <button
                              type="button"
                              onClick={() => pickProfile(p.id)}
                              aria-pressed={on}
                              className={`flex items-center gap-2 pl-1.5 pr-3 py-1.5 rounded-lg border text-sm transition-colors ${
                                on ? 'border-primary bg-primary/10 text-default' : 'border-default bg-subtle hover:bg-surface-hover text-subtle hover:text-default'
                              }`}
                            >
                              <Avatar name={p.name} size="xs" />
                              <span className="truncate" style={{ maxWidth: '120px' }}>{p.name}</span>
                              {p.id && !p.own && <span className="text-[10px] text-muted whitespace-nowrap">shared</span>}
                            </button>
                            </TV>
                          );
                        })}
                      </div>
                    </div>
                  )}

                </div>
              </Card>
            )}

            {selected && (
              <AccountCollections
                key={`${selected.id}:${profile?.id || ''}`}
                account={selected}
                profile={profile}
                accounts={accounts || []}
                onProfileChanged={loadAccounts}
              />
            )}
          </PageSection>}
        </div>
      </div>
    </Wrapper>
  );
}

/** Somewhere "Copy to" can send a set of collections: an account, or a profile on one. */
type CopyTarget = { userId: string; profileId: string | null; name: string; detail: string; blocked: string | null };

/** One AIOStreams account's (or profile's) collections: reorder, hide, remove, open. */
function AccountCollections({ account, profile, accounts, onProfileChanged, v2 = false, switcher }: {
  account: AioCollectionAccount;
  profile: AioCollectionAccount['profiles'][number] | null;
  /** Every AIOStreams account here - where "Copy to" can send these. */
  accounts: AioCollectionAccount[];
  onProfileChanged: () => void;
  /** The v2 page design: the same collections and actions, drawn as v2. */
  v2?: boolean;
  /** v2's button for which server, sign-in and profile this is. */
  switcher?: ReactNode;
}) {
  const router = useRouter();
  const sensors = useSortableSensors();
  const arrange = usePageArrangement('jellyfin-collections', ['collections']);
  const userId = account.id;
  const profileId = profile?.id || null;
  const path = api.aioCollectionsPath(userId, profileId);
  const [view, setView] = useState<AioCollectionsView | null>(() => api.peekGet<AioCollectionsView>(path) ?? null);
  const [collections, setCollections] = useState<AioCollection[]>(() => api.peekGet<AioCollectionsView>(path)?.collections ?? []);
  const [saving, setSaving] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const [removing, setRemoving] = useState<AioCollection | null>(null);
  // What the server last accepted, to fall back to if a save fails, and the
  // save in flight - each change waits for the one before so they land in order.
  const saved = useRef<AioCollection[]>(collections);
  const queue = useRef<Promise<unknown>>(Promise.resolve());

  const load = useCallback(async () => {
    try {
      const next = await api.getAioCollections(userId, profileId);
      setView(next);
      setCollections(next.collections);
      saved.current = next.collections;
    } catch (e: any) {
      toast.error(e?.message || 'Could not load the collections');
    }
  }, [userId, profileId]);
  useEffect(() => { load(); }, [load]);

  // A profile still on its account's collections: the first change gives it
  // its own (the server sets that up in AIOStreams first).
  const shared = !!profile && view?.profile?.own === false;

  // Every change on this page - hide, remove, reorder - saves straight away,
  // like a collection's own page does. There is no separate Save step to
  // forget: a removed collection used to come back on refresh without one.
  const change = (next: AioCollection[]) => {
    setCollections(next);
    queue.current = queue.current.then(async () => {
      try {
        await api.saveAioCollections(userId, next.map(({ id, name, coverUrl, catalogIds, hidden, order }) => ({ id, name, coverUrl, catalogIds, hidden, order })), profileId);
        saved.current = next;
        const becameOwn = !!profile && view?.profile?.own === false;
        setView((v) => (v ? { ...v, configured: true, profile: v.profile ? { ...v.profile, own: true } : v.profile } : v));
        if (becameOwn) {
          toast.success(`${profile.name} has their own collections now`);
          onProfileChanged();
        }
      } catch (e: any) {
        toast.error(e?.message || 'Could not save that change');
        setCollections(saved.current);
      }
    });
  };

  // Letting go of a dragged tile also lands as a tap on it - not an open.
  const draggedAt = useRef(0);
  const onDragEnd = (e: DragEndEvent) => {
    draggedAt.current = Date.now();
    const { active, over } = e;
    if (!over || active.id === over.id) return;
    const from = collections.findIndex((c) => c.id === active.id);
    const to = collections.findIndex((c) => c.id === over.id);
    if (from >= 0 && to >= 0) change(arrayMove(collections, from, to));
  };

  const open = async (id: string) => {
    if (Date.now() - draggedAt.current < 300) return;
    await queue.current;
    router.push(`${LIST}/${encodeURIComponent(id)}?user=${encodeURIComponent(userId)}${profileId ? `&profile=${encodeURIComponent(profileId)}` : ''}`);
  };

  // --- Transfer: copy to another profile or account, a file, a share code ---
  const [transferOpen, setTransferOpen] = useState(false);
  // Lined up with the button's right edge, but always kept on screen: the
  // toolbar wraps on a phone, which can put the button anywhere in the row.
  const [transferLeft, setTransferLeft] = useState(0);
  const toggleTransfer = () => {
    const box = transferRef.current?.getBoundingClientRect();
    if (box) {
      const width = 240;
      const wanted = Math.min(Math.max(box.right - width, 8), window.innerWidth - 8 - width);
      setTransferLeft(wanted - box.left);
    }
    setTransferOpen((v) => !v);
  };
  const transferRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!transferOpen) return;
    const close = (e: MouseEvent | TouchEvent) => {
      if (transferRef.current && !transferRef.current.contains(e.target as Node)) setTransferOpen(false);
    };
    document.addEventListener('mousedown', close);
    document.addEventListener('touchstart', close);
    return () => { document.removeEventListener('mousedown', close); document.removeEventListener('touchstart', close); };
  }, [transferOpen]);
  const [copyOpen, setCopyOpen] = useState(false);
  const [copyTo, setCopyTo] = useState<CopyTarget | null>(null);
  const [copying, setCopying] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [pasteOpen, setPasteOpen] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const here = profile ? profile.name : account.name;

  // Everywhere these could go: each account, and each profile on it.
  const targets: CopyTarget[] = accounts.flatMap((a) => [
    { userId: a.id, profileId: null, name: a.name, detail: 'Account', blocked: null },
    ...a.profiles.map((p) => ({
      userId: a.id,
      profileId: p.id,
      name: p.name,
      detail: `Profile on ${a.name}`,
      // A profile's first collections of its own are set up in AIOStreams,
      // which needs the configuration password SlickSync kept.
      blocked: !p.own && !a.canSplit ? `Sign ${a.name} in again with the AIOStreams password first` : null,
    })),
  ]).filter((t) => !(t.userId === userId && (t.profileId || null) === profileId));

  const doCopy = async () => {
    if (!copyTo) return;
    await queue.current;
    setCopying(true);
    try {
      await api.saveAioCollections(copyTo.userId, collections.map(({ id, name, coverUrl, catalogIds, hidden, order }) => ({ id, name, coverUrl, catalogIds, hidden, order })), copyTo.profileId);
      toast.success(`${copyTo.name} has ${here}'s collections now`);
      if (copyTo.profileId) onProfileChanged();
      setCopyTo(null);
      setCopyOpen(false);
    } catch (e: any) {
      toast.error(e?.message || 'Could not copy the collections');
    } finally {
      setCopying(false);
    }
  };

  const exportPayload = async (): Promise<AioCollectionsExport> => {
    await queue.current;
    return api.exportAioCollections(userId, profileId);
  };

  const exportFile = async () => {
    try {
      const payload = await exportPayload();
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `aiostreams-collections-${here.replace(/[^\w-]+/g, '-').toLowerCase()}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (e: any) {
      toast.error(e?.message || 'Could not export the collections');
    }
  };

  // A file or a code: its collections go after the ones already here.
  const importPayload = async (payload: AioCollectionsExport) => {
    await queue.current;
    const r = await api.importAioCollections(userId, payload, profileId);
    const made = r.catalogsCreated ? ` and ${r.catalogsCreated} new catalog${r.catalogsCreated === 1 ? '' : 's'}` : '';
    toast.success(`Added ${r.added} collection${r.added === 1 ? '' : 's'}${made}`);
    await load();
    if (profile) onProfileChanged();
  };

  const importFile = async (file: File) => {
    try {
      const payload = JSON.parse(await file.text());
      await importPayload(payload);
    } catch (e: any) {
      toast.error(e instanceof SyntaxError ? 'That file isn’t an AIOStreams collections export' : (e?.message || 'Could not import that file'));
    }
  };

  const reset = async () => {
    await queue.current;
    setSaving(true);
    try {
      await api.resetAioCollections(userId, profileId);
      toast.success(profile ? `${profile.name} sees ${account.name}'s collections again` : 'Back to one collection per catalog');
      await load();
      if (profile) onProfileChanged();
    } catch (e: any) {
      toast.error(e?.message || 'Could not reset');
    } finally {
      setSaving(false);
      setConfirmReset(false);
    }
  };

  const moreItems: V2MenuItem[] = [
    ...(profile
      ? (!shared && view?.profile ? [{ label: `Use ${account.name}’s collections`, icon: <ArrowUturnLeftIcon className="w-4 h-4" />, onClick: () => setConfirmReset(true) }] : [])
      : (view?.configured ? [{ label: 'One per catalog', icon: <ArrowUturnLeftIcon className="w-4 h-4" />, onClick: () => setConfirmReset(true) }] : [])),
    { label: 'Copy to another profile…', icon: <DocumentDuplicateIcon className="w-4 h-4" />, disabled: collections.length === 0 || targets.length === 0, onClick: () => setCopyOpen(true) },
    { label: 'Import from a file…', icon: <ArrowUpTrayIcon className="w-4 h-4" />, onClick: () => fileRef.current?.click() },
    { label: 'Export to a file', icon: <ArrowUpTrayIcon className="w-4 h-4" />, disabled: collections.length === 0, onClick: exportFile },
    { label: 'Paste a code…', icon: <DocumentDuplicateIcon className="w-4 h-4" />, onClick: () => setPasteOpen(true) },
    { label: 'Create a code…', icon: <DocumentDuplicateIcon className="w-4 h-4" />, disabled: collections.length === 0, onClick: () => setShareOpen(true) },
  ];

  const v2Status = !view ? undefined
    : shared ? <V2Status tone="off">Using {account.name}’s</V2Status>
      : view.configured ? <V2Status tone="ok">Arranged</V2Status>
        : <V2Status tone="off">One per catalog</V2Status>;

  return (
    <>
      {v2 && (
        <>
          <input
            ref={fileRef}
            type="file"
            accept="application/json"
            className="hidden"
            onChange={(e) => { const f = e.target.files?.[0]; if (f) importFile(f); e.target.value = ''; }}
          />
          <V2DetailHead
            lead={<JfLead />}
            title="Jellyfin Collections"
            status={v2Status}
            facts={`${collections.length} collection${collections.length === 1 ? '' : 's'} · AIOStreams`}
            actions={(
              <>
                <ArrangeButton arrange={arrange} />
                <V2Button primary icon={<PlusIcon className="w-4 h-4" />} onClick={() => open('new')}>New collection</V2Button>
              </>
            )}
            more={moreItems}
          />
          <ArrangeBar arrange={arrange} />
          {switcher && <div className="mb-5">{switcher}</div>}

          {view && !view.linked && (
            <div className="v2-box v2-box-pad mb-4">
              <p className="text-sm text-default">
                These reach AIOStreams through this account&rsquo;s AIOStreams watch history link. Turn it on (their page &rarr; Watch-tracking integrations) and add its link to AIOStreams.{' '}
                <Link href="/guides/aiostreams-watch-history" className="text-primary hover:underline">How</Link>
              </p>
            </div>
          )}

          {profile && view?.profile && (
            <div className="v2-box v2-box-pad mb-4">
              <p className="text-sm text-default">
                {shared
                  ? <>{profile.name} sees {account.name}&rsquo;s collections. Change anything below and {profile.name} gets their own &ndash; SlickSync sets that up for {profile.name} in AIOStreams.</>
                  : <>{profile.name} has their own collections. {account.name} and the other profiles don&rsquo;t see these.</>}
                {shared && !account.canSplit && <> To do that, SlickSync needs {account.name}&rsquo;s AIOStreams configuration password &ndash; sign {account.name} in again with it.</>}
              </p>
            </div>
          )}

          {arrange.shown.includes('collections') && (
            <ArrangeSection
              arrange={arrange}
              id="collections"
              title="Collections"
              meta={view ? `${collections.length} · drag to reorder` : undefined}
              noun="section"
            >
              {!view ? (
                <V2Tiles wide={4}>
                  {Array.from({ length: 4 }).map((_, i) => <div key={i} className="h-[170px] rounded-2xl skeleton-fill" />)}
                </V2Tiles>
              ) : collections.length === 0 ? (
                <div className="v2-box v2-box-pad">
                  <p className="text-sm text-muted text-center">
                    {view.configured
                      ? 'No collections. Add one with New collection, or go back to One per catalog (in ⋯).'
                      : 'No catalogs with titles yet. Make one on the Catalogs page.'}
                  </p>
                </div>
              ) : (
                <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd} onDragCancel={() => { draggedAt.current = Date.now(); }}>
                  <SortableContext items={collections.map((c) => c.id)} strategy={rectSortingStrategy}>
                    <V2Tiles wide={4}>
                      {collections.map((c) => (
                        <JfCollectionTile
                          key={c.id}
                          c={c}
                          onOpen={() => open(c.id)}
                          onToggle={() => change(collections.map((x) => (x.id === c.id ? { ...x, hidden: !x.hidden } : x)))}
                          onRemove={() => setRemoving(c)}
                        />
                      ))}
                    </V2Tiles>
                  </SortableContext>
                </DndContext>
              )}
            </ArrangeSection>
          )}
          <div className="mt-4"><HiddenTray arrange={arrange} labelOf={() => 'Collections'} /></div>
        </>
      )}
      {!v2 && (<>
            {view && !view.linked && (
              <Card padding="md" className="mb-4">
                <p className="text-sm text-default">
                  These reach AIOStreams through this account&rsquo;s AIOStreams watch history link. Turn it on (their page &rarr; Watch-tracking integrations) and add its link to AIOStreams.{' '}
                  <TVLink inline href="/guides/aiostreams-watch-history" className="text-primary hover:underline">How</TVLink>
                </p>
              </Card>
            )}

            {profile && view?.profile && (
              <Card padding="md" className="mb-4">
                <p className="text-sm text-default">
                  {shared
                    ? <>{profile.name} sees {account.name}&rsquo;s collections. Change anything below and {profile.name} gets their own &ndash; SlickSync sets that up for {profile.name} in AIOStreams.</>
                    : <>{profile.name} has their own collections. {account.name} and the other profiles don&rsquo;t see these.</>}
                  {shared && !account.canSplit && <> To do that, SlickSync needs {account.name}&rsquo;s AIOStreams configuration password &ndash; sign {account.name} in again with it.</>}
                </p>
              </Card>
            )}

            <div className="flex items-center justify-between gap-3 flex-wrap mb-4">
              <p className="text-sm text-muted">
                {view?.configured
                  ? 'Tap a collection to change it, or drag to reorder. Each one holds the titles of the catalogs in it.'
                  : 'Right now every catalog is its own collection. Tap one to change it, or drag to reorder.'}
              </p>
              <div className="flex items-center gap-2">
                {profile ? (
                  !shared && view?.profile && (
                    <TV onEnter={() => setConfirmReset(true)}>
                      <Button variant="ghost" size="sm" leftIcon={<ArrowUturnLeftIcon className="w-4 h-4" />} onClick={() => setConfirmReset(true)}>
                        Use {account.name}&rsquo;s
                      </Button>
                    </TV>
                  )
                ) : view?.configured && (
                  <TV onEnter={() => setConfirmReset(true)}>
                    <Button variant="ghost" size="sm" leftIcon={<ArrowUturnLeftIcon className="w-4 h-4" />} onClick={() => setConfirmReset(true)}>
                      One per catalog
                    </Button>
                  </TV>
                )}
                <input
                  ref={fileRef}
                  type="file"
                  accept="application/json"
                  className="hidden"
                  onChange={(e) => { const f = e.target.files?.[0]; if (f) importFile(f); e.target.value = ''; }}
                />
                <div className="relative" ref={transferRef}>
                  <TV onEnter={toggleTransfer}>
                    <Button variant="ghost" size="sm" leftIcon={<ArrowUpTrayIcon className="w-4 h-4" />} onClick={toggleTransfer} aria-expanded={transferOpen}>
                      Transfer
                    </Button>
                  </TV>
                  {transferOpen && (
                    <div data-mh-root="" className="absolute top-full mt-2 z-20 w-60 rounded-xl border border-default bg-surface shadow-xl p-1.5" style={{ left: transferLeft }}>
                      <TV onEnter={() => { setTransferOpen(false); setCopyOpen(true); }} off={collections.length === 0 || targets.length === 0}>
                      <button type="button" disabled={collections.length === 0 || targets.length === 0} onClick={() => { setTransferOpen(false); setCopyOpen(true); }}
                        className="w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-sm text-left text-default hover:bg-surface-hover disabled:opacity-40 disabled:pointer-events-none">
                        <DocumentDuplicateIcon className="w-4 h-4" /> Copy to another profile…
                      </button>
                      </TV>
                      <p className="px-3 pt-2 pb-1 text-[10px] uppercase tracking-wider font-semibold text-muted">As a file</p>
                      <TV onEnter={() => { setTransferOpen(false); fileRef.current?.click(); }}>
                        <button type="button" onClick={() => { setTransferOpen(false); fileRef.current?.click(); }} className="w-full px-3 py-2 rounded-lg text-sm text-left text-default hover:bg-surface-hover">Import from a file…</button>
                      </TV>
                      <TV onEnter={() => { setTransferOpen(false); exportFile(); }} off={collections.length === 0}>
                        <button type="button" disabled={collections.length === 0} onClick={() => { setTransferOpen(false); exportFile(); }} className="w-full px-3 py-2 rounded-lg text-sm text-left text-default hover:bg-surface-hover disabled:opacity-40 disabled:pointer-events-none">Export to a file</button>
                      </TV>
                      <p className="px-3 pt-2 pb-1 text-[10px] uppercase tracking-wider font-semibold text-muted">As a share code</p>
                      <TV onEnter={() => { setTransferOpen(false); setPasteOpen(true); }}>
                        <button type="button" onClick={() => { setTransferOpen(false); setPasteOpen(true); }} className="w-full px-3 py-2 rounded-lg text-sm text-left text-default hover:bg-surface-hover">Paste a code…</button>
                      </TV>
                      <TV onEnter={() => { setTransferOpen(false); setShareOpen(true); }} off={collections.length === 0}>
                        <button type="button" disabled={collections.length === 0} onClick={() => { setTransferOpen(false); setShareOpen(true); }} className="w-full px-3 py-2 rounded-lg text-sm text-left text-default hover:bg-surface-hover disabled:opacity-40 disabled:pointer-events-none">Create a code…</button>
                      </TV>
                    </div>
                  )}
                </div>
                <TV onEnter={() => open('new')}>
                  <Button variant="secondary" size="sm" leftIcon={<PlusIcon className="w-4 h-4" />} onClick={() => open('new')}>
                    New collection
                  </Button>
                </TV>
              </div>
            </div>

            {!view ? (
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 gap-3">
                {Array.from({ length: 6 }).map((_, i) => <div key={i} className="aspect-[2/3] rounded-2xl skeleton-fill" />)}
              </div>
            ) : collections.length === 0 ? (
              <Card padding="lg">
                <p className="text-sm text-muted text-center">
                  {view.configured
                    ? 'No collections. Add one with New collection, or go back to One per catalog.'
                    : 'No catalogs with titles yet. Make one on the Catalogs page.'}
                </p>
              </Card>
            ) : (
              <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd} onDragCancel={() => { draggedAt.current = Date.now(); }}>
                <SortableContext items={collections.map((c) => c.id)} strategy={rectSortingStrategy}>
                  <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 gap-3">
                    {collections.map((c) => (
                      <Tile
                        key={c.id}
                        c={c}
                        onOpen={() => open(c.id)}
                        onToggle={() => change(collections.map((x) => (x.id === c.id ? { ...x, hidden: !x.hidden } : x)))}
                        onRemove={() => setRemoving(c)}
                      />
                    ))}
                  </div>
                </SortableContext>
              </DndContext>
            )}
      </>)}

      <ConfirmModal
        isOpen={!!removing}
        onClose={() => setRemoving(null)}
        onConfirm={() => {
          if (removing) change(collections.filter((x) => x.id !== removing.id));
          setRemoving(null);
        }}
        title={`Remove ${removing?.name || 'this collection'}?`}
        description="It stops showing in AIOStreams' apps. The catalogs in it stay as they are."
        confirmText="Remove"
      />

      <Modal isOpen={copyOpen} onClose={() => { setCopyOpen(false); setCopyTo(null); }} title={`Copy ${here}'s collections to…`} size="md">
        <div className="space-y-4">
          {!copyTo ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {targets.map((t) => (
                <button
                  key={`${t.userId}:${t.profileId || ''}`}
                  type="button"
                  disabled={!!t.blocked}
                  onClick={() => setCopyTo(t)}
                  title={t.blocked || undefined}
                  className="flex items-center gap-3 p-3 rounded-xl border border-default bg-subtle hover:bg-surface-hover hover:border-primary/50 transition-colors text-left disabled:opacity-40 disabled:pointer-events-none"
                >
                  <Avatar name={t.name} size="sm" />
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-default truncate">{t.name}</p>
                    <p className={`text-xs text-subtle ${t.blocked ? '' : 'truncate'}`}>{t.blocked || t.detail}</p>
                  </div>
                </button>
              ))}
            </div>
          ) : (
            <>
              <p className="text-sm text-default">
                {copyTo.name}&rsquo;s collections are replaced with {here}&rsquo;s {collections.length}: the same names, covers, order and catalogs.
                {copyTo.profileId && <> If {copyTo.name} doesn&rsquo;t have collections of their own yet, SlickSync sets that up in AIOStreams.</>}
              </p>
              <div className="flex justify-end gap-2">
                <Button variant="ghost" size="sm" onClick={() => setCopyTo(null)} disabled={copying}>Back</Button>
                <Button variant="primary" size="sm" onClick={doCopy} isLoading={copying}>Copy to {copyTo.name}</Button>
              </div>
            </>
          )}
        </div>
      </Modal>

      <ShareCodeDialog
        isOpen={shareOpen}
        onClose={() => setShareOpen(false)}
        title="Share collections as a code"
        summary={`${here}'s ${collections.length} collection${collections.length === 1 ? '' : 's'} and the catalogs in them, titles included - pasted into another SlickSync, any catalog it doesn't have is made`}
        generate={async () => encodeAioCollectionsShareCode(await exportPayload())}
      />

      <PasteCodeDialog
        isOpen={pasteOpen}
        onClose={() => setPasteOpen(false)}
        title={`Add collections to ${here} from a code`}
        placeholder="Paste an SSJ1: collections code…"
        onImport={async (text) => {
          const decoded = decodeShareCode(text);
          if (!decoded || decoded.kind !== 'aioCollections') throw new Error('That code isn’t an AIOStreams collections code');
          await importPayload(decoded.payload as unknown as AioCollectionsExport);
        }}
      />

      <ConfirmModal
        isOpen={confirmReset}
        onClose={() => setConfirmReset(false)}
        onConfirm={reset}
        title={profile ? `Give ${profile.name} ${account.name}'s collections again?` : 'Go back to one collection per catalog?'}
        description={profile
          ? `${profile.name}'s own arrangement is cleared and ${profile.name} sees ${account.name}'s collections again. SlickSync takes its setup back out of AIOStreams.`
          : 'Your arrangement - names, covers, order and which catalogs are grouped - is cleared, and every catalog with titles shows as its own collection again.'}
        confirmText={profile ? 'Use theirs' : 'Reset'}
        isLoading={saving}
      />
    </>
  );
}
