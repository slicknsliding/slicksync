'use client';

import { useBackCloses } from '@/lib/hooks/useBackCloses';
import { usePickToggle } from '@/lib/hooks/usePickToggle';
import { LoadError, EmptyState } from '@/components/ui/LoadState';
import { useState, useCallback, useEffect, useMemo, useRef, Fragment } from 'react';
import { motion, AnimatePresence, LayoutGroup } from 'framer-motion';
import { useRouter } from 'next/navigation';
import { IntentLink as Link } from '@/components/layout/IntentLink';
import { Header } from '@/components/layout/Header';
import { NebulaPageHeading, NEBULA_GLASS_CLASS, nebulaGlassStyle, NebulaGlassStripe } from '@/components/layout/NebulaTopbar';
import { useLayoutMode } from '@/lib/layout-mode';
import { copyToClipboard } from '@/lib/clipboard';
import { TwoStepButton } from '@/components/ui/TwoStepButton';
import { showDeletedWithUndo } from '@/components/ui/undoToast';
import { ShareButton, shareNatively, useCanNativeShare } from '@/components/ui/ShareButton';
import { useIsTV } from '@/lib/hooks/useIsTV';
import { TVPageProvider } from '@/components/tv/TVPageProvider';
import { TVModalContext, useTVModal } from '@/components/tv/useTVModal';
import { TVFocusable } from '@/components/tv/TVFocusable';
import { useTVSelectionBar } from '@/components/tv/useTVSelectionBar';
import { useBottomBarUp } from '@/lib/pageHeader';
import { useIsMobile } from '@/lib/hooks/useIsMobile';
import { TVLink } from '@/components/tv/TVLink';
import { Button, Card, Badge, Avatar, Modal, Input, Select, ConfirmModal, ToggleSwitch, DateTimePicker, UserAvatar, ContextMenu, useContextMenu, SelectAllCheckbox, SelectionCheckbox, PageToolbar } from '@/components/ui';
import { Dialog, DialogPanel } from '@headlessui/react';
import { StaggerContainer, StaggerItem } from '@/components/layout/PageContainer';
import { toast } from '@/components/ui/Toast';
import { api, Invitation, Group } from '@/lib/api';
import { InviteJellyfinAccountPicker } from '@/components/jellyfin/InviteJellyfinAccountPicker';
import { EditInvitationForm } from '@/components/invitations/EditInvitationForm';
import { autoApproveNote } from '@/lib/inviteAutoApprove';
import { displayEmail } from '@/lib/providers';
import { useLastKnown } from '@/lib/hooks/useLastKnown';
import { useDefaultViewMode } from '@/lib/viewMode';
import { helperOn } from '@/lib/effects';
import { dropDraft, readDraft, useDraftSaver } from '@/lib/drafts';
import { DraftBar } from '@/components/ui/DraftBar';
import { useHelperOn, usePageArrangement, usePageDesign } from '@/lib/arrange';
import { useListRefresh } from '@/lib/listRefresh';
import { ArrangeBar, ArrangeButton, ArrangePanel, HiddenTray } from '@/components/ui/Arrange';
import { InvitationsV2, INVITE_SECTIONS, type V2Invite, type V2Request } from '@/components/v2/InvitationsV2';
import {
  PlusIcon,
  EnvelopeIcon,
  ClipboardIcon,
  QrCodeIcon,
  ShareIcon,
  CheckIcon,
  XMarkIcon,
  ClockIcon,
  UsersIcon,
  TrashIcon,
  EllipsisVerticalIcon,
  EyeIcon,
  DocumentDuplicateIcon,
  PencilIcon,
  ArrowPathIcon,
  ArrowUturnLeftIcon,
  LinkIcon,
  ExclamationTriangleIcon,
} from '@heroicons/react/24/outline';

// Invitation display type
interface InvitationDisplay {
  id: string;
  name?: string;
  code: string;
  groupId?: string;
  groupName?: string;
  groupColor?: string;
  /** Its group was deleted (or renamed before renames carried over): joiners land in no group. */
  groupMissing?: boolean;
  maxUses?: number;
  uses: number;
  expiresAt?: string;
  syncOnJoin: boolean;
  /** Approves a sign-in at once; needs a use limit or an end date. */
  autoApprove?: boolean;
  membershipDuration?: number;
  createdAt: string;
  isActive?: boolean;
  jellyfinServerKey?: string | null;
  welcomeLine?: string | null;
}

// Request display type
interface RequestDisplay {
  id: string;
  invitationId: string;
  email?: string;
  username?: string;
  status: 'pending' | 'accepted' | 'rejected' | 'joined' | 'expired' | 'renewed' | 'removed';
  createdAt: string;
  respondedAt?: string;
  oauthCode?: string;
  oauthLink?: string;
  oauthExpiresAt?: string;
  userId?: string;
}

export default function InvitationsPage() {
  const { layoutMode } = useLayoutMode();
  const isTV = useIsTV();
  const Wrapper = isTV ? TVPageProvider : Fragment;
  const [activeTab, setActiveTab] = useState<'invitations' | 'requests'>('invitations');
  const { viewMode, setViewMode } = useDefaultViewMode();
  const [isCreateModalOpen, setIsCreateModalOpen] = useState(false);

  // Data state
  const [invitations, setInvitations] = useState<Invitation[]>([]);
  const [groups, setGroups] = useState<Group[]>([]);
  // Only once the groups are known can an invitation's group be called missing.
  const [groupsLoaded, setGroupsLoaded] = useState(false);
  const [requests, setRequests] = useState<any[]>([]);
  const [isLoading, setIsLoading] = useState(true);

  // Instant navigation: last-known invitations and groups shown at once
  // while the fetch below refreshes them - see useLastKnown's comment.
  useLastKnown<Invitation[]>('/invitations', (cached) => { setInvitations(cached); setIsLoading(false); });
  useLastKnown<Group[]>('/groups', (cached) => { setGroups(cached); setGroupsLoaded(true); });
  const [error, setError] = useState<Error | null>(null);

  // Multi-select state - NO isSelectMode, just selectedIds
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [isDeleteModalOpen, setIsDeleteModalOpen] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);

  // Single item delete state (for quick action menu)

  // Edit state
  const [editTarget, setEditTarget] = useState<InvitationDisplay | null>(null);

  // Duplicate state
  const [duplicateTarget, setDuplicateTarget] = useState<InvitationDisplay | null>(null);

  // QR for an invite chosen from a v2 card's ⋯ menu (Classic's card has its own).
  const [qrTarget, setQrTarget] = useState<V2Invite | null>(null);

  // Fetch invitations, groups, and requests
  const fetchAll = useCallback(async () => {
        const [invitationsData, groupsData] = await Promise.all([
          api.getInvitations(),
          api.getGroups(),
        ]);
        setInvitations(invitationsData);
        setGroups(groupsData);
        setGroupsLoaded(true);

        // Extract requests from invitations (they may be embedded)
        const allRequests: any[] = [];
        for (const inv of invitationsData) {
          if (inv.requests && Array.isArray(inv.requests)) {
            allRequests.push(...inv.requests.map((req: any) => ({
              ...req,
              invitationId: inv.id,
            })));
          } else {
            // Try to fetch requests if not embedded
            try {
              const invRequests = await api.getInvitationRequests(inv.id);
              if (Array.isArray(invRequests)) {
                allRequests.push(...invRequests.map((req: any) => ({
                  ...req,
                  invitationId: inv.id,
                })));
              }
            } catch {
              // Skip if requests can't be fetched for this invitation
            }
          }
        }
        setRequests(allRequests);
  }, []);

  useEffect(() => {
    const fetchData = async () => {
      setIsLoading(true);
      setError(null);
      try {
        await fetchAll();
      } catch (err) {
        setError(err as Error);
      } finally {
        setIsLoading(false);
      }
    };

    fetchData();
  }, [fetchAll]);

  // Pages and cards → Lists refresh when you come back: the same data, quietly.
  useListRefresh(fetchAll, { busy: isLoading || selectedIds.size > 0 });

  // Transform invitations for display
  const invitationsDisplay = useMemo<InvitationDisplay[]>(() => {
    // Map groups by name so we can recover color/id from invitation.groupName
    const groupByName = new Map(groups.map(g => [g.name, g]));

    // Group requests by invitation ID
    const requestsByInvitation = new Map<string, any[]>();
    for (const req of requests) {
      const invId = String(req.invitationId || req.invitation?.id || '');
      if (invId) {
        if (!requestsByInvitation.has(invId)) {
          requestsByInvitation.set(invId, []);
        }
        requestsByInvitation.get(invId)!.push(req);
      }
    }

    return (invitations || []).map((inv: any) => {
      const code = inv.code || inv.inviteCode || '';
      const rawGroupName = inv.groupName || '';
      const group = rawGroupName ? groupByName.get(rawGroupName) : undefined;

      const maxUses: number | undefined =
        typeof inv.maxUses === 'number' ? inv.maxUses : undefined;

      // Calculate base uses from backend
      const baseUses: number =
        typeof inv.uses === 'number'
          ? inv.uses
          : typeof inv.currentUses === 'number'
            ? inv.currentUses
            : 0;

      // Add accepted requests count (since they occupy a slot but might not be fully joined yet)
      const invitationRequests = requestsByInvitation.get(String(inv.id)) || [];
      const acceptedRequests = invitationRequests.filter((r: any) => r.status === 'accepted').length;
      const uses = baseUses + acceptedRequests;

      const membershipDuration: number | undefined =
        typeof inv.membershipDuration === 'number'
          ? inv.membershipDuration
          : typeof inv.membershipDurationDays === 'number'
            ? inv.membershipDurationDays
            : undefined;

      return {
        id: String(inv.id),
        name: inv.name || code,
        code,
        groupId: group?.id,
        groupName: rawGroupName || group?.name,
        groupColor: group?.color,
        groupMissing: groupsLoaded && !!rawGroupName && !group,
        maxUses,
        uses,
        expiresAt: inv.expiresAt || undefined,
        syncOnJoin: inv.syncOnJoin === true,
        autoApprove: inv.autoApprove === true,
        membershipDuration,
        createdAt: inv.createdAt || new Date().toISOString(),
        isActive: inv.isActive !== false,
        jellyfinServerKey: (inv as { jellyfinServerKey?: string | null }).jellyfinServerKey || null,
        welcomeLine: inv.welcomeLine || null,
      };
    });
  }, [invitations, groups, groupsLoaded, requests]);

  // Transform requests for display
  const requestsDisplay = useMemo<RequestDisplay[]>(() => {
    return (requests || []).map((req: any) => ({
      id: req.id,
      invitationId: req.invitationId || req.invitation?.id || '',
      email: req.email,
      username: req.username,
      status: req.status || 'pending',
      createdAt: req.createdAt || req.requestedAt || new Date().toISOString(),
    }));
  }, [requests]);

  const pendingRequests = requestsDisplay.filter(r => r.status === 'pending');

  // v2: one page - people waiting to join first, then the invites. Sections
  // move, fold and hide; single invites hide (lib/arrange.tsx).
  const { design } = usePageDesign();
  const v2 = design === 'v2' && !isTV;
  const sectionArrange = usePageArrangement('invitations', useMemo(() => INVITE_SECTIONS.map((x) => x.key), []));
  const inviteArrangeOwn = usePageArrangement('invitations-items', useMemo(() => invitationsDisplay.map((i) => i.id), [invitationsDisplay]));
  const inviteArrange = { ...inviteArrangeOwn, arranging: sectionArrange.arranging };
  // Classic: its two tabs are the sections. At rest only the open tab shows;
  // while arranging both show, in order, so they can be moved, folded or hidden.
  const classicArrange = usePageArrangement('invitations-classic', useMemo(() => ['invitations', 'requests'], []));
  const arrangeButton = isTV ? undefined : <ArrangeButton arrange={v2 ? sectionArrange : classicArrange} />;
  const pageArrange = { ...sectionArrange, isDefault: sectionArrange.isDefault && inviteArrangeOwn.isDefault, reset: () => { sectionArrange.reset(); inviteArrangeOwn.reset(); } };
  const [busyRequests, setBusyRequests] = useState<Set<string>>(new Set());
  const [renderedAt] = useState(() => Date.now());
  const v2Requests = useMemo<V2Request[]>(() => {
    const invById = new Map(invitationsDisplay.map((i) => [i.id, i]));
    return requestsDisplay
      .filter((r) => r.status === 'pending' || r.status === 'accepted')
      .map((r) => ({
        id: r.id,
        invitationId: r.invitationId,
        name: r.username || displayEmail(r.email) || 'Someone',
        email: r.email,
        groupName: invById.get(String(r.invitationId))?.groupName,
        createdAt: r.createdAt,
        status: r.status === 'accepted' ? 'accepted' as const : 'pending' as const,
      }));
  }, [requestsDisplay, invitationsDisplay]);
  const v2Invites = useMemo<V2Invite[]>(() => {
    const groupById = new Map(groups.map((g) => [g.id, g]));
    return invitationsDisplay.map((i) => ({
      id: i.id,
      code: i.code,
      name: i.name,
      groupName: i.groupName,
      groupColorIndex: i.groupId ? groupById.get(i.groupId)?.colorIndex : undefined,
      groupAvatarUrl: i.groupId ? (groupById.get(i.groupId) as { avatarUrl?: string | null } | undefined)?.avatarUrl : undefined,
      groupMissing: i.groupMissing,
      uses: i.uses,
      maxUses: i.maxUses,
      expiresAt: i.expiresAt,
      autoApprove: i.autoApprove,
      isActive: i.isActive !== false,
    }));
  }, [invitationsDisplay, groups]);
  const answerRequest = async (r: V2Request, action: 'accept' | 'reject') => {
    setBusyRequests((prev) => new Set(prev).add(r.id));
    try {
      if (action === 'accept') await api.acceptInviteRequest(r.id);
      else await api.rejectInviteRequest(r.id);
      // Reflect the answer here at once; the full list refreshes behind it.
      setRequests((prev) => prev.map((x) => (x.id === r.id ? { ...x, status: action === 'accept' ? 'accepted' : 'rejected' } : x)));
      toast.success(action === 'accept' ? `Approved ${r.name}` : `Rejected ${r.name}`, action === 'accept' ? { line: 'They can sign in now.' } : undefined);
      api.getInvitations().then(setInvitations).catch(() => {});
    } catch (err) {
      toast.error(action === 'accept' ? `Couldn’t approve ${r.name}` : `Couldn’t reject ${r.name}`, { line: err instanceof Error ? err.message : undefined });
    } finally {
      setBusyRequests((prev) => { const n = new Set(prev); n.delete(r.id); return n; });
    }
  };
  const subtitle = isLoading ? 'Loading...'
    : v2 ? `${invitations.length} invite${invitations.length === 1 ? '' : 's'}${pendingRequests.length ? ` · ${pendingRequests.length} ${pendingRequests.length === 1 ? 'person' : 'people'} waiting` : ''}`
    : `${invitations.length} active invite${invitations.length !== 1 ? 's' : ''} • ${pendingRequests.length} pending request${pendingRequests.length !== 1 ? 's' : ''}`;

  // One card, or with Shift a run of them (Pages and cards → Shift-click picks a range).
  const toggleSelect = usePickToggle(setSelectedIds);

  const selectAll = useCallback(() => {
    setSelectedIds(new Set(invitationsDisplay.map(i => i.id)));
  }, [invitationsDisplay]);

  const deselectAll = useCallback(() => {
    setSelectedIds(new Set());
  }, []);

  const handleDeleteSelected = useCallback(async () => {
    setIsDeleting(true);
    const ids = Array.from(selectedIds);
    let success = 0;

    for (const id of ids) {
      try {
        await api.deleteInvitation(id);
        success++;
      } catch (err) {
        console.error('Failed to delete invitation:', err);
      }
    }

    setIsDeleting(false);
    setIsDeleteModalOpen(false);
    if (success > 0) {
      toast.success(`Deleted ${success} invitation${success !== 1 ? 's' : ''} successfully`);
      // Refresh invitations
      try {
        const invitationsData = await api.getInvitations();
        setInvitations(invitationsData);
      } catch (err) {
        console.error('Failed to refresh invitations:', err);
      }
    }
    setSelectedIds(new Set());
  }, [selectedIds]);

  // Delete single invitation (from quick action menu). The menu asked twice
  // already ("Delete?"), so this goes at once and Undo brings it back from the Trash.
  const handleDeleteSingle = useCallback(async (target: InvitationDisplay) => {
    const refresh = async () => {
      try {
        const invitationsData = await api.getInvitations();
        setInvitations(invitationsData);
      } catch (err) {
        console.error('Failed to refresh invitations:', err);
      }
    };
    try {
      const res = await api.deleteInvitation(target.id);
      showDeletedWithUndo(`invitation ${target.code}`, res?.trashId, refresh);
      await refresh();
    } catch (err) {
      toast.error(`Failed to delete invitation ${target.code}`);
      console.error('Failed to delete invitation:', err);
    }
  }, []);

  // Reset selection when switching tabs
  const handleTabChange = (tab: 'invitations' | 'requests') => {
    setActiveTab(tab);
    setSelectedIds(new Set());
  };

  const hasSelection = selectedIds.size > 0;
  // TV: Down from the last row moves the remote into the selection bar.
  const selectionBar = useRef<HTMLDivElement>(null);
  useTVSelectionBar(hasSelection, selectionBar);
  // Phones and tablets: while anything is picked, the round + and the account
  // picture step aside so neither sits on the selection bar.
  const plusShown = useIsMobile(1024);
  useBottomBarUp(hasSelection && plusShown);

  const classicInvitesBody = (
    <>
              {isLoading ? (
                <div className="text-center py-16">
                  <div className="w-16 h-16 mx-auto rounded-2xl flex items-center justify-center mb-4 bg-surface-hover">
                    <div className="w-8 h-8 border-2 border-current border-t-transparent rounded-full animate-spin text-primary" />
                  </div>
                  <p className="text-muted">Loading invitations...</p>
                </div>
              ) : error ? (
                <LoadError what="your invitations" error={error} />
              ) : (
                <LayoutGroup>
                  <AnimatePresence mode="popLayout">
                    {viewMode === 'grid' ? (
                      <StaggerContainer key="grid" className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-6">
                        <AnimatePresence mode="popLayout">
                          {invitationsDisplay.map((invite) => (
                            <StaggerItem key={invite.id}>
                              <InvitationCard
                                invitation={invite}
                                isSelected={selectedIds.has(invite.id)}
                                onToggleSelect={(e) => toggleSelect(invite.id, e)}
                                onDelete={() => handleDeleteSingle(invite)}
                                onEdit={() => setEditTarget(invite)}
                                onDuplicate={() => setDuplicateTarget(invite)}
                                focusable={isTV}
                              />
                            </StaggerItem>
                          ))}
                        </AnimatePresence>
                      </StaggerContainer>
                    ) : (
                      <motion.div
                        key="list"
                        layout
                        initial={{ opacity: 0 }}
                        animate={{ opacity: 1 }}
                        exit={{ opacity: 0 }}
                        className="rounded-2xl overflow-hidden bg-surface border border-default overflow-x-auto"
                      >
                        <table className="w-full min-w-[500px]">
                          <thead>
                            <tr className="border-b border-default">
                              <th className="px-4 py-4 text-left w-12">
                                <div
                                  className={`w-5 h-5 rounded border-2 flex items-center justify-center cursor-pointer transition-all ${hasSelection && selectedIds.size === invitationsDisplay.length
                                    ? 'bg-primary-solid border-primary-solid'
                                    : 'border-default hover:border-primary'
                                    }`}
                                  onClick={() => hasSelection && selectedIds.size === invitationsDisplay.length ? deselectAll() : selectAll()}
                                >
                                  {hasSelection && selectedIds.size === invitationsDisplay.length && (
                                    <CheckIcon className="w-3 h-3 text-white" />
                                  )}
                                </div>
                              </th>
                              <th className="px-6 py-4 text-left text-sm font-medium text-muted">Invitation</th>
                              <th className="px-6 py-4 text-left text-sm font-medium text-muted">Group</th>
                              <th className="px-6 py-4 text-left text-sm font-medium text-muted">Uses</th>
                              <th className="px-6 py-4 text-left text-sm font-medium text-muted">Expires</th>
                              <th className="px-6 py-4 text-left text-sm font-medium text-muted">Actions</th>
                            </tr>
                          </thead>
                          <tbody>
                            <AnimatePresence mode="popLayout">
                              {invitationsDisplay.map((invite) => (
                                <motion.tr
                                  key={invite.id}
                                  initial={{ opacity: 0 }}
                                  animate={{ opacity: 1 }}
                                  exit={{ opacity: 0 }}
                                  className={`transition-colors border-b border-default cursor-pointer ${selectedIds.has(invite.id) ? 'bg-primary-muted' : 'row-hover'
                                    }`}
                                  onClick={(e) => toggleSelect(invite.id, e)}
                                  data-pick-id={invite.id}
                                >
                                  <td className="px-4 py-4">
                                    <div
                                      className={`w-5 h-5 rounded border-2 flex items-center justify-center transition-all ${selectedIds.has(invite.id)
                                        ? 'bg-primary-solid border-primary-solid'
                                        : 'border-default'
                                        }`}
                                    >
                                      {selectedIds.has(invite.id) && (
                                        <CheckIcon className="w-3 h-3 text-white" />
                                      )}
                                    </div>
                                  </td>
                                  <td className="px-6 py-4">
                                    <div>
                                      <p className="font-medium text-default truncate" style={{ maxWidth: '200px' }}>{invite.name || invite.code}</p>
                                      <p className="text-sm text-muted font-mono">{invite.code}</p>
                                    </div>
                                  </td>
                                  <td className={`px-6 py-4 ${invite.groupMissing ? 'text-warning' : 'text-muted'}`}>
                                    {invite.groupName || 'No group'}{invite.groupMissing ? ' (deleted)' : ''}
                                  </td>
                                  <td className="px-6 py-4 text-muted">
                                    {invite.uses}/{invite.maxUses || '∞'}
                                  </td>
                                  <td className="px-6 py-4 text-muted">
                                    {invite.expiresAt
                                      ? new Date(invite.expiresAt).toLocaleDateString()
                                      : 'Never'}
                                  </td>
                                  <td className="px-6 py-4">
                                    <Button
                                      variant="ghost"
                                      size="sm"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        const origin = typeof window !== 'undefined' ? window.location.origin : '';
                                        copyToClipboard(`${origin}/invite/${invite.code}`);
                                        toast.success('Invite link copied');
                                      }}
                                    >
                                      <ClipboardIcon className="w-4 h-4" />
                                    </Button>
                                    <ShareButton payload={{ title: 'Join my SlickSync', text: invite.name ? `Join ${invite.name} on SlickSync` : 'Join me on SlickSync', url: `${typeof window !== 'undefined' ? window.location.origin : ''}/invite/${invite.code}` }} />
                                  </td>
                                </motion.tr>
                              ))}
                            </AnimatePresence>
                          </tbody>
                        </table>
                      </motion.div>
                    )}
                  </AnimatePresence>
                </LayoutGroup>
              )}

              {!isLoading && !error && invitationsDisplay.length === 0 && (
                <EmptyState
                  icon={<EnvelopeIcon className="w-7 h-7" />}
                  title="No invitations"
                  line="Create an invitation to start inviting users"
                  action={<Button variant="primary" onClick={() => setIsCreateModalOpen(true)}>Create Invite</Button>}
                />
              )}
    </>
  );

  const classicRequestsBody = (
    <>
              {/* Request Status Summary */}
              {!isLoading && requestsDisplay.length > 0 && (
                <div className="mb-6">
                  <Card padding="md">
                    <div className="flex items-center justify-between">
                      <h3 className="font-medium text-default">Request Summary</h3>
                      <div className="flex items-center gap-4">
                        <div className="flex items-center gap-2">
                          <div className="w-3 h-3 rounded-full bg-warning" />
                          <span className="text-sm text-muted">
                            {requestsDisplay.filter(r => r.status === 'pending').length} pending
                          </span>
                        </div>
                        <div className="flex items-center gap-2">
                          <div className="w-3 h-3 rounded-full bg-success" />
                          <span className="text-sm text-muted">
                            {requestsDisplay.filter(r => r.status === 'accepted' || r.status === 'joined').length} accepted
                          </span>
                        </div>
                        <div className="flex items-center gap-2">
                          <div className="w-3 h-3 rounded-full bg-error" />
                          <span className="text-sm text-muted">
                            {requestsDisplay.filter(r => r.status === 'rejected').length} rejected
                          </span>
                        </div>
                      </div>
                    </div>
                  </Card>
                </div>
              )}

              {isLoading ? (
                <div className="text-center py-16">
                  <div className="w-16 h-16 mx-auto rounded-2xl flex items-center justify-center mb-4 bg-surface-hover">
                    <div className="w-8 h-8 border-2 border-current border-t-transparent rounded-full animate-spin text-primary" />
                  </div>
                  <p className="text-muted">Loading requests...</p>
                </div>
              ) : (
                <StaggerContainer className="space-y-4">
                  {requestsDisplay.map((request) => (
                    <StaggerItem key={request.id}>
                      <RequestCard
                        request={request}
                        onUpdate={() => {
                          // Refresh invitations to get updated requests
                          api.getInvitations().then(setInvitations).catch(console.error);
                        }}
                      />
                    </StaggerItem>
                  ))}
                </StaggerContainer>
              )}

              {!isLoading && requestsDisplay.length === 0 && (
                <div className="text-center py-16">
                  <div className="w-16 h-16 mx-auto rounded-2xl flex items-center justify-center mb-4 bg-surface-hover">
                    <EnvelopeIcon className="w-8 h-8 text-subtle" />
                  </div>
                  <h3 className="text-lg font-medium mb-2 text-default">No pending requests</h3>
                  <p className="text-muted">
                    Invite requests will appear here when users try to join
                  </p>
                </div>
              )}
    </>
  );

  return (
    <Wrapper>
      {layoutMode !== 'nebula' && (
        <Header
          title="Invitations"
          subtitle={subtitle}
          actions={arrangeButton}
        />
      )}

      <div className={layoutMode === 'nebula' ? 'px-4 md:px-6 pb-8 pt-6' : 'p-8'}>
      <div className={layoutMode === 'nebula' ? 'mx-auto' : ''} style={layoutMode === 'nebula' ? { maxWidth: 'min(120rem, 92vw)' } : undefined}>
      {layoutMode === 'nebula' && (
        <NebulaPageHeading
          title="Invitations"
          subtitle={subtitle}
          actions={arrangeButton}
        />
      )}
      {v2 ? <ArrangeBar arrange={pageArrange} /> : !isTV && <ArrangeBar arrange={classicArrange} />}
      <div className={layoutMode === 'nebula' && !v2 ? `${NEBULA_GLASS_CLASS} p-5` : ''} style={layoutMode === 'nebula' && !v2 ? nebulaGlassStyle : undefined}>
      {layoutMode === 'nebula' && !v2 && <NebulaGlassStripe />}
        {/* Filters */}
        <PageToolbar
          selectionConfig={activeTab === 'invitations' ? {
            totalCount: invitationsDisplay.length,
            selectedCount: selectedIds.size,
            onSelectAll: selectAll,
            onDeselectAll: deselectAll,
          } : undefined}
          filterTabs={v2 ? undefined : {
            options: [
              { key: 'invitations', label: 'Invitations' },
              {
                key: 'requests',
                label: 'Requests',
                badge: pendingRequests.length > 0 ? { value: pendingRequests.length, variant: 'error' as const } : undefined
              },
            ],
            activeKey: activeTab,
            onChange: (key) => handleTabChange(key as 'invitations' | 'requests'),
            layoutId: 'invitations-filter-tabs',
          }}
          primaryAction={(() => {
            const btn = (
              <Button
                variant="primary"
                leftIcon={<PlusIcon className="w-5 h-5" />}
                onClick={() => setIsCreateModalOpen(true)}
              >
                Add
              </Button>
            );
            return isTV ? <TVFocusable onEnterPress={() => setIsCreateModalOpen(true)}>{btn}</TVFocusable> : btn;
          })()}
        />

        {v2 ? (
          isLoading ? (
            <p className="text-muted text-center py-16">Loading invitations...</p>
          ) : (
            <>
              <InvitationsV2
                requests={v2Requests}
                invites={v2Invites}
                arrange={sectionArrange}
                inviteArrange={inviteArrange}
                view={viewMode === 'list' ? 'list' : 'grid'}
                busy={busyRequests}
                onApprove={(r) => answerRequest(r, 'accept')}
                onReject={(r) => answerRequest(r, 'reject')}
                onCopy={(i) => {
                  copyToClipboard(`${window.location.origin}/invite/${i.code}`);
                  toast.success('Invite link copied', { line: i.code });
                }}
                onEdit={(i) => { const d = invitationsDisplay.find((x) => x.id === i.id); if (d) setEditTarget(d); }}
                onDuplicate={(i) => { const d = invitationsDisplay.find((x) => x.id === i.id); if (d) setDuplicateTarget(d); }}
                onCopyCode={(i) => {
                  copyToClipboard(i.code);
                  toast.success('Invitation code copied to clipboard');
                }}
                onShowQr={(i) => setQrTarget(i)}
                onDelete={(i) => { const d = invitationsDisplay.find((x) => x.id === i.id); if (d) handleDeleteSingle(d); }}
                now={renderedAt}
              />
              <HiddenTray
                arrange={sectionArrange}
                labelOf={(key) => `${INVITE_SECTIONS.find((x) => x.key === key)?.label ?? 'Section'} (section)`}
                extra={inviteArrangeOwn.hidden.map((id) => ({ id: `i:${id}`, label: invitationsDisplay.find((i) => i.id === id)?.code ?? 'An invite', show: () => inviteArrangeOwn.show(id) }))}
                note="Hidden only here: invites keep working. Tap one to bring it back."
              />
              {v2Requests.length === 0 && v2Invites.length === 0 && (
                <EmptyState
                  icon={<EnvelopeIcon className="w-7 h-7" />}
                  title="No invitations"
                  line="Create an invitation to start inviting people"
                  action={<Button variant="primary" onClick={() => setIsCreateModalOpen(true)}>Create Invite</Button>}
                />
              )}
            </>
          )
        ) : classicArrange.arranging ? (
          <>
            <div className="space-y-6">
              {classicArrange.shown.map((id) => (
                <ArrangePanel key={id} arrange={classicArrange} id={id} label={id === 'requests' ? 'Requests' : 'Invitations'} ownHeading={false}>
                  {id === 'requests' ? classicRequestsBody : classicInvitesBody}
                </ArrangePanel>
              ))}
            </div>
            <HiddenTray arrange={classicArrange} labelOf={(key) => `${key === 'requests' ? 'Requests' : 'Invitations'} (section)`} />
          </>
        ) : (
        <AnimatePresence mode="wait">
          {activeTab === 'invitations' ? (
            <motion.div
              key="invitations"
              initial={{ opacity: 0, x: -20 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: 20 }}
            >
              {isTV ? classicInvitesBody : classicArrange.shown.includes('invitations') && (
                <ArrangePanel arrange={classicArrange} id="invitations" label="Invitations" ownHeading={false}>
                  {classicInvitesBody}
                </ArrangePanel>
              )}
            </motion.div>
          ) : (
            <motion.div
              key="requests"
              initial={{ opacity: 0, x: 20 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: -20 }}
            >
              {isTV ? classicRequestsBody : classicArrange.shown.includes('requests') && (
                <ArrangePanel arrange={classicArrange} id="requests" label="Requests" ownHeading={false}>
                  {classicRequestsBody}
                </ArrangePanel>
              )}
            </motion.div>
          )}
        </AnimatePresence>
        )}
      </div>
      </div>
      </div>

      {/* Floating Action Bar */}
      <AnimatePresence>
        {hasSelection && (
          <motion.div
            initial={{ opacity: 0, y: 100 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 100 }}
            className="fixed bottom-8 left-1/2 -translate-x-1/2 z-50"
          >
            <div ref={selectionBar} className="flex items-center gap-4 px-6 py-4 rounded-2xl shadow-2xl bg-surface border border-default backdrop-blur-xl">
              <div className="flex items-center gap-2 pr-4 border-r border-default">
                <div className="w-8 h-8 rounded-lg bg-primary-muted flex items-center justify-center">
                  <span className="text-sm font-bold text-primary">{selectedIds.size}</span>
                </div>
                <span className="text-sm text-muted">selected</span>
              </div>

              <div className="flex items-center gap-2">
                <Button
                  variant="danger"
                  size="sm"
                  leftIcon={<TrashIcon className="w-4 h-4" />}
                  onClick={() => setIsDeleteModalOpen(true)}
                >
                  Delete
                </Button>
              </div>

              <button
                onClick={deselectAll}
                aria-label="Clear selection"
                className="p-2 rounded-lg text-muted hover:bg-surface-hover transition-colors"
              >
                <XMarkIcon className="w-5 h-5" />
              </button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Floating Add Button - Mobile Only */}
      <button
        onClick={() => setIsCreateModalOpen(true)}
        className={`lg:hidden fixed bottom-4 right-4 z-50 w-14 h-14 rounded-full flex items-center justify-center shadow-lg bg-surface border border-default nav-item-hover-pill transition-[opacity,transform] duration-200 ${hasSelection ? 'opacity-0 translate-y-3 pointer-events-none' : ''}`}
        tabIndex={hasSelection ? -1 : undefined}
        aria-hidden={hasSelection || undefined}
        style={{ boxShadow: '0 10px 25px -5px rgba(0, 0, 0, 0.2), 0 8px 10px -6px rgba(0, 0, 0, 0.1)' }}
      >
        <PlusIcon className="w-6 h-6" />
      </button>

      {/* Create Invitation Modal */}
      <CreateInvitationModal
        isOpen={isCreateModalOpen}
        onClose={() => setIsCreateModalOpen(false)}
        groups={groups}
      />

      {/* Delete Confirmation Modal (bulk) */}
      <ConfirmModal
        isOpen={isDeleteModalOpen}
        onClose={() => setIsDeleteModalOpen(false)}
        onConfirm={handleDeleteSelected}
        title="Delete Invitations"
        description={`Are you sure you want to delete ${selectedIds.size} invitation${selectedIds.size !== 1 ? 's' : ''}? This will invalidate the invite codes.`}
        confirmText={isDeleting ? 'Deleting...' : 'Delete Invitations'}
        variant="danger"
        isLoading={isDeleting}
      />

      {/* Edit Invitation Modal */}
      <Modal
        isOpen={!!editTarget}
        onClose={() => setEditTarget(null)}
        title="Edit Invitation"
        description={`Update settings for invitation ${editTarget?.code}`}
        size="md"
      >
        {editTarget && (
          <EditInvitationForm
            invitation={editTarget}
            groups={groups}
            onClose={() => setEditTarget(null)}
          />
        )}
      </Modal>

      <Modal isOpen={!!qrTarget} onClose={() => setQrTarget(null)} title="Scan to join" size="sm">
        {qrTarget && (() => {
          const url = `${typeof window !== 'undefined' ? window.location.origin : ''}/invite/${qrTarget.code}`;
          return (
            <div className="text-center space-y-3">
              <div className="inline-block p-3 rounded-xl bg-white">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={`/api/qr?data=${encodeURIComponent(url)}`} alt={`QR code for invitation ${qrTarget.name || qrTarget.code}`} width={240} height={240} />
              </div>
              <p className="text-sm text-muted">
                Point a phone camera at this. It opens the invite, they connect their own account, and sync sets them up - nothing to type, no credentials through you.
              </p>
              <code className="block text-xs text-subtle break-all">{url}</code>
            </div>
          );
        })()}
      </Modal>

      {/* Duplicate Invitation Modal */}
      <Modal
        isOpen={!!duplicateTarget}
        onClose={() => setDuplicateTarget(null)}
        title="Duplicate Invitation"
        description={`Create a new invitation based on ${duplicateTarget?.code}`}
        size="md"
      >
        {duplicateTarget && (
          <DuplicateInvitationForm
            invitation={duplicateTarget}
            groups={groups}
            onClose={() => setDuplicateTarget(null)}
          />
        )}
      </Modal>

    </Wrapper>
  );
}

// Invitation Card - with click-to-toggle selection
function InvitationCard({
  invitation,
  isSelected,
  onToggleSelect,
  onDelete,
  onEdit,
  onDuplicate,
  focusable = false,
}: {
  invitation: InvitationDisplay;
  isSelected: boolean;
  onToggleSelect: (e?: React.MouseEvent) => void;
  onDelete: () => void;
  onEdit: () => void;
  onDuplicate: () => void;
  /** TV mode: wraps the card in a D-pad-focusable container. Enter/OK
   *  opens the invitation, the same as a click. */
  focusable?: boolean;
}) {
  const router = useRouter();
  const [copiedLink, setCopiedLink] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);
  const canShare = useCanNativeShare();
  const { isOpen, position, handleContextMenu, close } = useContextMenu();

  // Add touch handling for mobile context menu
  const touchTimerRef = useRef<NodeJS.Timeout | null>(null);
  // A long press opens the menu; the tap that ends it must not also open
  // the invitation underneath.
  const longPressedRef = useRef(false);

  // Where the finger went down: moving it (a scroll) drops the hold, as on every other card.
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);

  const handleTouchStart = (e: React.TouchEvent) => {
    const touch = e.touches[0];
    if (!touch) return;
    longPressedRef.current = false;
    touchStartRef.current = { x: touch.clientX, y: touch.clientY };
    touchTimerRef.current = setTimeout(() => {
      longPressedRef.current = true;
      // Create a synthetic mouse event-like object for handleContextMenu
      const syntheticEvent = {
        preventDefault: () => { },
        clientX: touch.clientX,
        clientY: touch.clientY,
      } as unknown as React.MouseEvent;

      handleContextMenu(syntheticEvent);
    }, 500); // 500ms long press
  };

  const handleTouchEnd = () => {
    if (touchTimerRef.current) {
      clearTimeout(touchTimerRef.current);
      touchTimerRef.current = null;
    }
  };

  const handleTouchMove = (e: React.TouchEvent) => {
    const t = e.touches[0];
    const from = touchStartRef.current;
    if (!t || !from || !touchTimerRef.current) return;
    if (Math.abs(t.clientX - from.x) > 10 || Math.abs(t.clientY - from.y) > 10) handleTouchEnd();
  };

  // QR onboarding: hand a phone the invite without typing anything - point
  // the camera, open the link, connect the provider, and the existing
  // invite flow does the rest (group assignment + sync-on-join).
  const [qrOpen, setQrOpen] = useState(false);
  const inviteUrl = `${typeof window !== 'undefined' ? window.location.origin : ''}/invite/${invitation.code}`;

  const handleCopy = (e: React.MouseEvent) => {
    e.stopPropagation();
    close();
    const origin = typeof window !== 'undefined' ? window.location.origin : '';
    copyToClipboard(`${origin}/invite/${invitation.code}`);
    setCopiedLink(true);
    toast.success('Invite link copied to clipboard');
    setTimeout(() => setCopiedLink(false), 2000);
  };

  const handleCopyCode = (e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    copyToClipboard(invitation.code);
    setCopiedCode(true);
    toast.success('Invitation code copied to clipboard');
    setTimeout(() => setCopiedCode(false), 2000);
  };

  // One click opens the invitation, like a person, group or addon card;
  // the checkbox in the corner selects it.
  const handleClick = (e: React.MouseEvent) => {
    if ((e.target as HTMLElement).closest('button')) {
      return;
    }
    if (longPressedRef.current) {
      longPressedRef.current = false;
      return;
    }
    router.push(`/invitations/${invitation.id}`);
  };

  const handleEdit = (e: React.MouseEvent) => {
    e.stopPropagation();
    close();
    onEdit();
  };

  const handleDuplicate = (e: React.MouseEvent) => {
    e.stopPropagation();
    close();
    onDuplicate();
  };

  const handleViewDetail = (e: React.MouseEvent) => {
    e.stopPropagation();
    close();
    router.push(`/invitations/${invitation.id}`);
  };

  const usagePercentage = invitation.maxUses
    ? (invitation.uses / invitation.maxUses) * 100
    : 0;

  const isExpiringSoon = invitation.expiresAt
    ? new Date(invitation.expiresAt).getTime() - Date.now() < 7 * 24 * 60 * 60 * 1000
    : false;

  const cardElement = (
      <Card
        padding="none"
        className={`relative cursor-pointer transition-all group ${isSelected ? 'ring-2 ring-primary' : ''}`}
        onClick={handleClick}
      >
        <div
          onContextMenu={handleContextMenu}
          data-hold=""
          onTouchStart={handleTouchStart}
          onTouchMove={handleTouchMove}
          onTouchEnd={handleTouchEnd}
          onTouchCancel={handleTouchEnd}
          className="h-full w-full"
        >
          {/* Selection indicator */}
          <div className="absolute top-4 right-4 z-10">
            <SelectionCheckbox
              checked={isSelected}
              onChange={onToggleSelect}
              pickId={invitation.id}
            />
          </div>

          {/* Header + usage (addon-card style) */}
          <div className="relative p-6 pb-4 border-b border-default overflow-hidden">
            {/* Subtle color accent */}
            <div
              className="absolute inset-0 opacity-10"
              style={{ background: `linear-gradient(135deg, ${invitation.groupColor || '#4b5563'}40 0%, transparent 60%)` }}
            />
            <div className="relative flex items-start gap-4">
              {/* Envelope icon */}
              <div className="w-14 h-14 rounded-xl flex items-center justify-center shrink-0 bg-primary-muted text-primary">
                <EnvelopeIcon className="w-7 h-7" />
              </div>

              {/* Info */}
              <div className="flex-1 min-w-0 pr-8">
                <div className="flex items-center gap-2 mb-1 flex-wrap">
                  <h3 className="text-lg font-semibold truncate text-default">
                    {invitation.name || invitation.code}
                  </h3>
                  {/* Invitation status badges */}
                  {(() => {
                    const isExpired = invitation.expiresAt && new Date(invitation.expiresAt) < new Date();
                    const isFull = invitation.maxUses && invitation.uses >= invitation.maxUses;

                    if (isExpired) {
                      return <Badge variant="error" size="sm">Expired</Badge>;
                    }
                    if (isFull) {
                      return <Badge variant="error" size="sm">Full</Badge>;
                    }
                    return null;
                  })()}
                </div>
                {invitation.groupMissing ? (
                  <p className="text-xs mb-2 flex items-center gap-1 text-warning" title="People who join with this invitation won't be put in a group. Edit it to pick one.">
                    <ExclamationTriangleIcon className="w-3.5 h-3.5 shrink-0" />
                    <span className="truncate">{invitation.groupName} was deleted</span>
                  </p>
                ) : (
                  <p className="text-xs text-muted mb-2">
                    {invitation.groupName || 'No group'}
                  </p>
                )}

                {/* Progress bar for uses - Industrial Precision Design */}
                {invitation.maxUses && (
                  <div className="mt-4 group">
                    {/* Status indicator */}
                    <div className="flex items-center justify-between mb-2">
                      <span className="text-[10px] uppercase tracking-widest font-semibold text-muted">Usage</span>
                      <span
                        className={`text-[10px] font-bold tabular-nums ${usagePercentage >= 80 ? 'text-error' : usagePercentage >= 50 ? 'text-warning' : 'text-primary'}`}
                      >
                        {Math.round(usagePercentage)}%
                      </span>
                    </div>

                    {/* Track with depth */}
                    <div className="relative h-6 rounded-lg overflow-hidden bg-surface-hover shadow-inner">
                      {/* Inner shadow overlay */}
                      <div className="absolute inset-0 rounded-lg shadow-[inset_0_1px_3px_rgba(0,0,0,0.3)] pointer-events-none z-10" />

                      {/* Background track with remaining count */}
                      <div className="absolute inset-0 flex items-center justify-end pr-2">
                        <span className="text-[10px] font-bold text-default tabular-nums">
                          {(invitation.maxUses || 0) - (invitation.uses || 0)}
                        </span>
                      </div>

                      {/* Filled bar with color-coded gradient */}
                      <motion.div
                        className={`h-full rounded-lg relative flex items-center justify-center ${usagePercentage >= 80 ? 'usage-bar-hot' : 'usage-bar-ok'}`}
                        initial={{ width: 0 }}
                        animate={{ width: `${Math.min(usagePercentage, 100)}%` }}
                        transition={{ duration: 0.8, ease: [0.22, 1, 0.36, 1] }}
                      >
                        {/* Uses count in center of used portion (only show if > 0) */}
                        {(invitation.uses || 0) > 0 && (
                          <span className="text-[10px] font-bold text-white tabular-nums drop-shadow-md">
                            {invitation.uses || 0}
                          </span>
                        )}

                        {/* Shimmer effect - sliding gradient overlay */}
                        <div className="absolute inset-0 overflow-hidden rounded-lg">
                          <div className="absolute inset-0 bg-gradient-to-r from-transparent via-white/25 to-transparent w-full h-full animate-shimmer" />
                        </div>

                        {/* Glow on hover */}
                        <div
                          className={`absolute inset-0 rounded-lg opacity-0 group-hover:opacity-100 transition-opacity duration-300 ${usagePercentage >= 80 ? 'usage-glow-hot' : 'usage-glow-ok'}`}
                        />
                      </motion.div>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* Footer with summary stats and copyable code */}
          <div className="px-6 py-4 flex items-center justify-between border-t border-default">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted">
              {[
                invitation.autoApprove && 'Lets people straight in',
                invitation.syncOnJoin && 'Auto-sync',
                invitation.jellyfinServerKey && 'Makes a Jellyfin account',
                invitation.expiresAt
                  ? `Expires ${new Date(invitation.expiresAt).toLocaleDateString()}`
                  : 'Never expires',
                invitation.membershipDuration
                  ? `${invitation.membershipDuration} days`
                  : 'Permanent',
              ].filter(Boolean).map((item, i) => (
                <Fragment key={String(item)}>
                  {i > 0 && <span aria-hidden="true">•</span>}
                  <span>{item}</span>
                </Fragment>
              ))}
            </div>

            <motion.button
              whileHover={{ scale: 1.05 }}
              whileTap={{ scale: 0.95 }}
              onClick={handleCopyCode}
              className="flex items-center gap-2 px-3 py-1.5 rounded-lg text-xs font-mono tracking-wide bg-surface-hover text-primary border border-default"
              aria-label={copiedCode ? 'Code copied to clipboard' : 'Copy invitation code'}
            >
              <span>{invitation.code}</span>
              {copiedCode ? (
                <CheckIcon className="w-4 h-4" />
              ) : (
                <ClipboardIcon className="w-4 h-4" />
              )}
            </motion.button>
          </div>
        </div>
      </Card>
  );

  return (
    <>
      {focusable ? (
        <TVFocusable onEnterPress={() => router.push(`/invitations/${invitation.id}`)}>
          {cardElement}
        </TVFocusable>
      ) : cardElement}

      <ContextMenu isOpen={isOpen} position={position} onClose={close}>
        <button
          onClick={handleViewDetail}
          className="w-full flex items-center gap-2 px-3 py-2 text-sm text-default hover:bg-surface-hover transition-colors"
        >
          <EyeIcon className="w-4 h-4" />
          View Details
        </button>
        <button
          onClick={handleEdit}
          className="w-full flex items-center gap-2 px-3 py-2 text-sm text-default hover:bg-surface-hover transition-colors"
        >
          <PencilIcon className="w-4 h-4" />
          Edit
        </button>
        <button
          onClick={handleDuplicate}
          className="w-full flex items-center gap-2 px-3 py-2 text-sm text-default hover:bg-surface-hover transition-colors"
        >
          <DocumentDuplicateIcon className="w-4 h-4" />
          Duplicate
        </button>
        <button
          onClick={handleCopy}
          className="w-full flex items-center gap-2 px-3 py-2 text-sm text-default hover:bg-surface-hover transition-colors"
        >
          <ClipboardIcon className="w-4 h-4" />
          Copy Link
        </button>
        {canShare && (
          <button
            onClick={(e) => {
              e.stopPropagation();
              close();
              shareNatively({ title: 'Join my SlickSync', text: invitation.name ? `Join ${invitation.name} on SlickSync` : 'Join me on SlickSync', url: inviteUrl }).catch(() => toast.error('Couldn’t open the share sheet'));
            }}
            className="w-full flex items-center gap-2 px-3 py-2 text-sm text-default hover:bg-surface-hover transition-colors"
          >
            <ShareIcon className="w-4 h-4" />
            Share
          </button>
        )}
        <button
          onClick={(e) => { e.stopPropagation(); close(); setQrOpen(true); }}
          className="w-full flex items-center gap-2 px-3 py-2 text-sm text-default hover:bg-surface-hover transition-colors"
        >
          <QrCodeIcon className="w-4 h-4" />
          Show QR
        </button>
        <div className="my-1 border-t border-default" />
        <TwoStepButton
          onConfirm={() => { close(); onDelete(); }}
          label="Delete"
          icon={<TrashIcon className="w-4 h-4" />}
          className="w-full flex items-center gap-2 px-3 py-2 text-sm text-error hover:bg-error-muted transition-colors"
        />
      </ContextMenu>

      <Modal isOpen={qrOpen} onClose={() => setQrOpen(false)} title="Scan to join" size="sm">
        <div className="text-center space-y-3">
          {/* Served by /api/qr (allowlisted), so this renders even on the
              pre-login page a scanned phone lands on. White padding behind
              the PNG keeps it scannable on dark themes. */}
          <div className="inline-block p-3 rounded-xl bg-white">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={`/api/qr?data=${encodeURIComponent(inviteUrl)}`}
              alt={`QR code for invitation ${invitation.name || invitation.code}`}
              width={240}
              height={240}
            />
          </div>
          <p className="text-sm text-muted">
            Point a phone camera at this. It opens the invite, they connect their own account, and sync sets them up - nothing to type, no credentials through you.
          </p>
          <code className="block text-xs text-subtle break-all">{inviteUrl}</code>
        </div>
      </Modal>
    </>
  );
}

// OAuth Countdown Timer Component
function OAuthCountdown({ expiresAt }: { expiresAt: string }) {
  const [timeLeft, setTimeLeft] = useState('');
  const [isExpired, setIsExpired] = useState(false);

  useEffect(() => {
    const updateCountdown = () => {
      const now = new Date().getTime();
      const expiry = new Date(expiresAt).getTime();
      const diff = expiry - now;

      if (diff <= 0) {
        setIsExpired(true);
        setTimeLeft('Expired');
        return;
      }

      const minutes = Math.floor(diff / 60000);
      const seconds = Math.floor((diff % 60000) / 1000);
      setTimeLeft(`${minutes}:${seconds.toString().padStart(2, '0')}`);
    };

    updateCountdown();
    const interval = setInterval(updateCountdown, 1000);
    return () => clearInterval(interval);
  }, [expiresAt]);

  return (
    <span className={`font-mono text-sm ${isExpired ? 'text-error' : 'text-muted'}`}>
      {timeLeft}
    </span>
  );
}

// Request Card with enhanced features
function RequestCard({ request, onUpdate }: { request: RequestDisplay; onUpdate?: () => void }) {
  const isTV = useIsTV();
  const [isProcessing, setIsProcessing] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);

  const handleAction = async (action: 'accept' | 'reject') => {
    setIsProcessing(true);
    try {
      if (action === 'accept') {
        await api.acceptInviteRequest(request.id);
        toast.success(`${request.username || displayEmail(request.email)} accepted`);
      } else {
        await api.rejectInviteRequest(request.id);
        toast.success(`${request.username || displayEmail(request.email)} rejected`);
      }
      // Refresh data
      if (onUpdate) {
        onUpdate();
      }
    } catch (err: any) {
      toast.error(err.message || `Failed to ${action} request`);
      console.error(`Failed to ${action} request:`, err);
    } finally {
      setIsProcessing(false);
    }
  };

  const handleUndoReject = async () => {
    setIsProcessing(true);
    try {
      // Re-accept a rejected request (undo rejection)
      await api.acceptInviteRequest(request.id);
      toast.success(`${request.username || displayEmail(request.email)} rejection undone`);
      if (onUpdate) {
        onUpdate();
      }
    } catch (err: any) {
      toast.error(err.message || 'Failed to undo rejection');
    } finally {
      setIsProcessing(false);
    }
  };

  const handleRefreshOAuth = async () => {
    setIsRefreshing(true);
    try {
      const result = await api.refreshInvitationOAuth(request.id);
      toast.success('OAuth link refreshed');
      if (onUpdate) {
        onUpdate();
      }
    } catch (err: any) {
      toast.error(err.message || 'Failed to refresh OAuth');
    } finally {
      setIsRefreshing(false);
    }
  };

  const handleCopyCode = () => {
    if (request.oauthCode) {
      copyToClipboard(request.oauthCode);
      setCopiedCode(true);
      toast.success('OAuth code copied');
      setTimeout(() => setCopiedCode(false), 2000);
    }
  };

  const handleCopyLink = () => {
    if (request.oauthLink) {
      copyToClipboard(request.oauthLink);
      setCopiedLink(true);
      toast.success('OAuth link copied');
      setTimeout(() => setCopiedLink(false), 2000);
    }
  };

  const isPending = request.status === 'pending';
  const isRejected = request.status === 'rejected';
  const isAccepted = request.status === 'accepted';
  const hasOAuth = request.oauthCode && request.oauthExpiresAt;

  // Status badge variant
  const getStatusVariant = () => {
    switch (request.status) {
      case 'pending': return 'warning';
      case 'accepted': return 'success';
      case 'joined': return 'primary';
      case 'rejected': return 'error';
      case 'expired': return 'muted';
      case 'renewed': return 'secondary';
      case 'removed': return 'error';
      default: return 'muted';
    }
  };

  return (
    <Card padding="md" className={isRejected ? 'opacity-60' : ''}>
      <div className="flex items-center gap-4">
        {/* userId is required by UserAvatar's props but unused here - it only
            looks a user up by id when no email is given, and this always
            passes one. InviteRequest has no userId field at all (it's not
            tied to a managed User record), so request.id just fills the
            required prop without referencing a property that doesn't exist. */}
        <UserAvatar userId={request.id} name={request.username || 'Unknown'} email={request.email} size="lg" />

        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <h3 className="font-semibold text-default">{request.username || 'Unknown'}</h3>
            <Badge variant={getStatusVariant()} size="sm">
              {request.status}
            </Badge>
          </div>
          <p className="text-sm text-muted">{displayEmail(request.email)}</p>
          <p className="text-xs mt-1 text-subtle">
            Requested {new Date(request.createdAt).toLocaleDateString()} at{' '}
            {new Date(request.createdAt).toLocaleTimeString()}
          </p>
          {request.respondedAt && (
            <p className="text-xs text-subtle">
              Responded: {new Date(request.respondedAt).toLocaleString()}
            </p>
          )}
        </div>

        {/* OAuth section for accepted requests */}
        {isAccepted && hasOAuth && (
          <div className="flex items-center gap-3 p-3 rounded-xl bg-surface-hover">
            <div className="text-center">
              <p className="text-xs text-muted mb-1">OAuth Code</p>
              <div className="flex items-center gap-2">
                <code className="font-mono text-sm text-primary">{request.oauthCode}</code>
                <button
                  onClick={handleCopyCode}
                  className="p-1 rounded hover:bg-surface-hover"
                  title="Copy code"
                >
                  {copiedCode ? <CheckIcon className="w-4 h-4 text-success" /> : <ClipboardIcon className="w-4 h-4 text-muted" />}
                </button>
              </div>
            </div>
            <div className="text-center border-l border-default pl-3">
              <p className="text-xs text-muted mb-1">Expires</p>
              <OAuthCountdown expiresAt={request.oauthExpiresAt!} />
            </div>
            <div className="flex flex-col gap-1">
              <button
                onClick={handleCopyLink}
                className="p-1.5 rounded-lg bg-surface-hover hover:bg-primary-muted text-muted hover:text-primary transition-colors"
                title="Copy OAuth link"
              >
                {copiedLink ? <CheckIcon className="w-4 h-4" /> : <LinkIcon className="w-4 h-4" />}
              </button>
              <button
                onClick={handleRefreshOAuth}
                disabled={isRefreshing}
                className="p-1.5 rounded-lg bg-surface-hover hover:bg-secondary-muted text-muted hover:text-secondary transition-colors disabled:opacity-50"
                title="Refresh OAuth link"
              >
                <ArrowPathIcon className={`w-4 h-4 ${isRefreshing ? 'animate-spin' : ''}`} />
              </button>
            </div>
          </div>
        )}

        {/* Actions for pending requests */}
        {isPending && (
          <div className="flex items-center gap-2">
            {(() => {
              const btn = (
                <motion.button
                  whileHover={{ scale: 1.05 }}
                  whileTap={{ scale: 0.95 }}
                  onClick={() => handleAction('accept')}
                  disabled={isProcessing}
                  className="p-3 rounded-xl transition-colors disabled:opacity-50 bg-success-muted text-success"
                  aria-label={`Accept request from ${request.username}`}
                >
                  <CheckIcon className="w-5 h-5" />
                </motion.button>
              );
              return isTV ? <TVFocusable onEnterPress={() => handleAction('accept')}>{btn}</TVFocusable> : btn;
            })()}
            {(() => {
              const btn = (
                <motion.button
                  whileHover={{ scale: 1.05 }}
                  whileTap={{ scale: 0.95 }}
                  onClick={() => handleAction('reject')}
                  disabled={isProcessing}
                  className="p-3 rounded-xl transition-colors disabled:opacity-50 bg-error-muted text-error"
                  aria-label={`Reject request from ${request.username}`}
                >
                  <XMarkIcon className="w-5 h-5" />
                </motion.button>
              );
              return isTV ? <TVFocusable onEnterPress={() => handleAction('reject')}>{btn}</TVFocusable> : btn;
            })()}
          </div>
        )}

        {/* Undo button for rejected requests */}
        {isRejected && (
          <motion.button
            whileHover={{ scale: 1.05 }}
            whileTap={{ scale: 0.95 }}
            onClick={handleUndoReject}
            disabled={isProcessing}
            className="flex items-center gap-2 px-4 py-2 rounded-xl transition-colors disabled:opacity-50 bg-surface-hover text-muted hover:text-default"
          >
            <ArrowUturnLeftIcon className="w-4 h-4" />
            Undo
          </motion.button>
        )}
      </div>
    </Card>
  );
}

// Quick expiration presets
const expirationPresets = [
  { label: '5m', minutes: 5 },
  { label: '30m', minutes: 30 },
  { label: '1h', minutes: 60 },
  { label: '12h', minutes: 720 },
  { label: '1d', minutes: 1440 },
  { label: '1w', minutes: 10080 },
  { label: '2w', minutes: 20160 },
  { label: '30d', minutes: 43200 },
];

// Membership duration presets
const membershipPresets = [
  { label: '1 day', days: 1 },
  { label: '7 days', days: 7 },
  { label: '30 days', days: 30 },
  { label: '90 days', days: 90 },
  { label: '1 year', days: 365 },
  { label: 'Lifetime', days: 0 },
];

// Create Invitation Modal - Premium styled
const INVITE_DRAFT = 'invitation-new';
// The joining page quotes it; the server keeps 200 characters at most too.
const WELCOME_LINE_MAX = 200;

function CreateInvitationModal({
  isOpen,
  onClose,
  groups,
}: {
  isOpen: boolean;
  onClose: () => void;
  groups: Group[];
}) {
  const [isLoading, setIsLoading] = useState(false);
  // Pages and cards → Back closes the open window.
  useBackCloses(isOpen, onClose);
  // TV: the remote moves through the window's fields, as in every Modal
  // (this window is built on the Dialog directly, so it says so itself).
  const isTV = useIsTV();
  const tvPanelRef = useRef<HTMLDivElement>(null);
  useTVModal(isTV && isOpen, tvPanelRef, onClose);
  const [formData, setFormData] = useState({
    name: '',
    welcomeLine: '',
    groupId: '',
    maxUses: '',
    expiresAt: '',
    membershipDuration: '',
    syncOnJoin: true,
    autoApprove: false,
  });
  const [jellyfinServerKey, setJellyfinServerKey] = useState<string | null>(null);
  const [useCustomExpiration, setUseCustomExpiration] = useState(false);
  const [selectedPreset, setSelectedPreset] = useState<number | null>(null);
  const [showSuccess, setShowSuccess] = useState(false);

  // Pages and cards → Half-filled windows come back.
  const [restored, setRestored] = useState(false);
  const draftsOn = useHelperOn('drafts');
  // Opening puts back what was typed last time; closing forgets that it did.
  const [wasOpen, setWasOpen] = useState(isOpen);
  if (wasOpen !== isOpen) {
    setWasOpen(isOpen);
    const d = isOpen && helperOn('drafts') ? readDraft<{ formData: typeof formData; useCustomExpiration: boolean; selectedPreset: number | null }>(INVITE_DRAFT) : null;
    if (d?.formData) {
      setFormData((prev) => ({ ...prev, ...d.formData }));
      setUseCustomExpiration(!!d.useCustomExpiration);
      setSelectedPreset(d.selectedPreset ?? null);
    }
    setRestored(!!d?.formData);
  }
  const inviteDraft = useMemo(() => ({ formData, useCustomExpiration, selectedPreset }), [formData, useCustomExpiration, selectedPreset]);
  useDraftSaver(INVITE_DRAFT, isOpen && !showSuccess, inviteDraft, (d) => !d.formData.name.trim() && !(d.formData.welcomeLine || '').trim() && !d.formData.groupId && !d.formData.maxUses && !d.formData.expiresAt && !d.formData.membershipDuration, draftsOn);
  const startOver = () => {
    dropDraft(INVITE_DRAFT);
    setRestored(false);
    setFormData({ name: '', welcomeLine: '', groupId: '', maxUses: '', expiresAt: '', membershipDuration: '', syncOnJoin: true, autoApprove: false });
    setUseCustomExpiration(false);
    setSelectedPreset(null);
  };

  // Reset state when modal closes
  useEffect(() => {
    if (!isOpen) {
      setTimeout(() => {
        setFormData({
          name: '',
          welcomeLine: '',
          groupId: '',
          maxUses: '',
          expiresAt: '',
          membershipDuration: '',
          syncOnJoin: true,
          autoApprove: false,
        });
        setJellyfinServerKey(null);
        setUseCustomExpiration(false);
        setSelectedPreset(null);
        setShowSuccess(false);
      }, 300);
    }
  }, [isOpen]);

  const handlePresetClick = (minutes: number) => {
    const expiresAt = new Date();
    expiresAt.setMinutes(expiresAt.getMinutes() + minutes);
    setFormData({ ...formData, expiresAt: expiresAt.toISOString() });
    setSelectedPreset(minutes);
    setUseCustomExpiration(false);
  };

  const handleMembershipPresetClick = (days: number) => {
    setFormData({ ...formData, membershipDuration: days === 0 ? '' : days.toString() });
  };

  const autoApproveNeedsLimit = formData.autoApprove && !(parseInt(formData.maxUses) > 0) && !formData.expiresAt;

  const handleSubmit = async () => {
    setIsLoading(true);
    try {
      const selectedGroup = groups.find(g => g.id === formData.groupId);
      const created = await api.createInvitation({
        name: formData.name || undefined,
        welcomeLine: formData.welcomeLine.trim() || undefined,
        groupId: formData.groupId || undefined,
        groupName: selectedGroup?.name || undefined,
        maxUses: formData.maxUses ? parseInt(formData.maxUses) : undefined,
        expiresAt: formData.expiresAt || undefined,
        membershipDuration: formData.membershipDuration ? parseInt(formData.membershipDuration) : undefined,
        syncOnJoin: formData.syncOnJoin,
        autoApprove: formData.autoApprove,
        jellyfinServerKey,
      });
      dropDraft(INVITE_DRAFT);
      setShowSuccess(true);
      setTimeout(() => {
        onClose();
        // No dedicated invitation detail page yet; keep user on list for now.
        window.location.reload();
      }, 800);
    } catch (err: any) {
      toast.error(err.message || 'Failed to create invitation');
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <AnimatePresence>
      {isOpen && (
        <Dialog open={isOpen} onClose={onClose} className="relative z-50">
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0"
            style={{
              background: 'radial-gradient(ellipse at center, rgba(0,0,0,0.6) 0%, rgba(0,0,0,0.85) 100%)',
              backdropFilter: 'blur(8px)'
            }}
          />

          {/* Top-aligned and scrollable: a centred panel taller than a phone
              would start above the screen with no way to reach its top. */}
          <div className="fixed inset-0 flex items-start justify-center p-4 overflow-y-auto">
            <motion.div
              className="my-auto w-full flex justify-center"
              initial={{ opacity: 0, scale: 0.9, y: 20 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95, y: 10 }}
              transition={{ type: 'spring', damping: 25, stiffness: 300 }}
            >
              <DialogPanel
                ref={tvPanelRef}
                className="w-full overflow-hidden my-8"
                style={{
                  background: 'var(--color-surface)',
                  borderRadius: '24px',
                  border: '1px solid var(--color-surface-border)',
                  maxWidth: '512px',
                  boxShadow: '0 0 0 1px rgba(255,255,255,0.05), 0 40px 80px -20px rgba(0,0,0,0.5)'
                }}
              >
                <div
                  className="h-1.5 w-full"
                  style={{
                    background: 'linear-gradient(90deg, var(--color-primary) 0%, color-mix(in srgb, var(--color-primary) 60%, var(--color-secondary)) 50%, var(--color-secondary) 100%)'
                  }}
                />

                <TVModalContext.Provider value={isTV}>
                <div className="p-8">
                  <AnimatePresence mode="wait">
                    {!showSuccess ? (
                      <motion.div
                        key="form"
                        initial={{ opacity: 0, x: -20 }}
                        animate={{ opacity: 1, x: 0 }}
                        exit={{ opacity: 0, x: 20 }}
                      >
                        {/* Header */}
                        <div className="text-center mb-8">
                          <motion.div
                            initial={{ scale: 0 }}
                            animate={{ scale: 1 }}
                            transition={{ type: 'spring', delay: 0.1 }}
                            className="w-16 h-16 mx-auto mb-4 rounded-2xl flex items-center justify-center"
                            style={{
                              background: 'linear-gradient(135deg, var(--color-primary) 0%, color-mix(in srgb, var(--color-primary) 70%, var(--color-secondary)) 100%)',
                              boxShadow: '0 8px 32px -8px var(--color-primary)'
                            }}
                          >
                            <EnvelopeIcon className="w-8 h-8 text-white" />
                          </motion.div>
                          <h2 className="text-2xl font-bold mb-2" style={{ color: 'var(--color-text)' }}>
                            Create Invitation
                          </h2>
                          <p className="text-sm" style={{ color: 'var(--color-text-muted)' }}>
                            Generate an invite code for new users
                          </p>
                        </div>

                        {restored && <DraftBar onStartOver={startOver} />}

                        {/* Form */}
                        <div className="space-y-5">
                          <div>
                            <label className="block text-sm font-medium mb-2" style={{ color: 'var(--color-text-muted)' }}>
                              Invitation Name
                            </label>
                            <input
                              type="text"
                              placeholder="e.g., Friends & Family"
                              value={formData.name}
                              onChange={(e) => setFormData({ ...formData, name: e.target.value })}
                              className="w-full px-4 py-3.5 rounded-xl transition-all duration-200 focus:outline-none"
                              style={{
                                background: 'var(--color-subtle)',
                                border: '1px solid var(--color-surface-border)',
                                color: 'var(--color-text)'
                              }}
                            />
                            <p className="mt-1.5 text-xs" style={{ color: 'var(--color-text-subtle)' }}>
                              Optional. If empty, the invite code will be used.
                            </p>
                          </div>

                          <div>
                            <label htmlFor="invite-welcome-line" className="block text-sm font-medium mb-2" style={{ color: 'var(--color-text-muted)' }}>
                              Welcome line
                            </label>
                            <textarea
                              id="invite-welcome-line"
                              rows={2}
                              maxLength={WELCOME_LINE_MAX}
                              placeholder="e.g., Welcome! Movie night is Fridays."
                              value={formData.welcomeLine}
                              onChange={(e) => setFormData({ ...formData, welcomeLine: e.target.value.replace(/[\r\n]+/g, ' ') })}
                              className="w-full px-4 py-3 rounded-xl transition-all duration-200 focus:outline-none resize-none"
                              style={{
                                background: 'var(--color-subtle)',
                                border: '1px solid var(--color-surface-border)',
                                color: 'var(--color-text)'
                              }}
                            />
                            <p className="mt-1.5 text-xs" style={{ color: 'var(--color-text-subtle)' }}>
                              Optional. Shown on the “You’re in” card after someone joins.
                            </p>
                          </div>

                          <div>
                            <label className="block text-sm font-medium mb-2" style={{ color: 'var(--color-text-muted)' }}>
                              Assign to Group
                            </label>
                            <select
                              value={formData.groupId}
                              onChange={(e) => setFormData({ ...formData, groupId: e.target.value })}
                              className="w-full px-4 py-3.5 rounded-xl transition-all duration-200 focus:outline-none appearance-none"
                              style={{
                                background: 'var(--color-subtle)',
                                border: '1px solid var(--color-surface-border)',
                                color: 'var(--color-text)'
                              }}
                            >
                              <option value="">No group (assign later)</option>
                              {groups.map(g => (
                                <option key={g.id} value={g.id}>{g.name}</option>
                              ))}
                            </select>
                          </div>

                          <div>
                            <label className="block text-sm font-medium mb-2" style={{ color: 'var(--color-text-muted)' }}>
                              Max Uses
                            </label>
                            <input
                              type="number"
                              placeholder="Unlimited"
                              value={formData.maxUses}
                              onChange={(e) => setFormData({ ...formData, maxUses: e.target.value })}
                              className="w-full px-4 py-3.5 rounded-xl transition-all duration-200 focus:outline-none"
                              style={{
                                background: 'var(--color-subtle)',
                                border: '1px solid var(--color-surface-border)',
                                color: 'var(--color-text)'
                              }}
                            />
                          </div>

                          {/* Expiration presets */}
                          <div>
                            <label className="block text-sm font-medium mb-3" style={{ color: 'var(--color-text-muted)' }}>Expiration</label>
                            <div className="flex flex-wrap gap-2 mb-3">
                              {expirationPresets.map((preset) => (
                                <motion.button
                                  key={preset.label}
                                  type="button"
                                  whileHover={{ scale: 1.05 }}
                                  whileTap={{ scale: 0.95 }}
                                  onClick={() => handlePresetClick(preset.minutes)}
                                  className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-all ${selectedPreset === preset.minutes && !useCustomExpiration ? 'seg-on' : 'seg-off-subtle'}`}
                                >
                                  {preset.label}
                                </motion.button>
                              ))}
                              <motion.button
                                type="button"
                                whileHover={{ scale: 1.05 }}
                                whileTap={{ scale: 0.95 }}
                                onClick={() => {
                                  setFormData({ ...formData, expiresAt: '' });
                                  setSelectedPreset(null);
                                  setUseCustomExpiration(false);
                                }}
                                className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-all ${!formData.expiresAt && !useCustomExpiration ? 'seg-on-secondary' : 'seg-off-subtle'}`}
                              >
                                Never
                              </motion.button>
                            </div>
                            {formData.expiresAt && (
                              <p className="text-xs" style={{ color: 'var(--color-text-muted)' }}>
                                Expires: {new Date(formData.expiresAt).toLocaleString()}
                              </p>
                            )}
                          </div>

                          {/* Membership Duration */}
                          <div>
                            <label className="block text-sm font-medium mb-3" style={{ color: 'var(--color-text-muted)' }}>Membership Duration</label>
                            <div className="flex flex-wrap gap-2">
                              {membershipPresets.map((preset) => (
                                <motion.button
                                  key={preset.label}
                                  type="button"
                                  whileHover={{ scale: 1.05 }}
                                  whileTap={{ scale: 0.95 }}
                                  onClick={() => handleMembershipPresetClick(preset.days)}
                                  className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-all ${(preset.days === 0 && !formData.membershipDuration) || formData.membershipDuration === preset.days.toString() ? 'seg-on' : 'seg-off-subtle'}`}
                                >
                                  {preset.label}
                                </motion.button>
                              ))}
                            </div>
                          </div>

                          {/* Sync on Join */}
                          <motion.button
                            type="button"
                            whileHover={{ scale: 1.01 }}
                            whileTap={{ scale: 0.99 }}
                            onClick={() => formData.groupId && setFormData({ ...formData, syncOnJoin: !formData.syncOnJoin })}
                            className={`w-full flex items-center gap-3 p-4 rounded-xl transition-all cursor-pointer ${!formData.groupId ? 'opacity-50 cursor-not-allowed' : ''} ${formData.syncOnJoin && formData.groupId ? 'opt-row-on' : 'opt-row-off'}`}
                            disabled={!formData.groupId}
                          >
                            <div
                              className={`w-5 h-5 rounded-md flex items-center justify-center transition-all ${formData.syncOnJoin && formData.groupId ? 'opt-box-on' : 'opt-box-off'}`}
                            >
                              {formData.syncOnJoin && formData.groupId && <CheckIcon className="w-3 h-3 text-white" />}
                            </div>
                            <div className="text-left">
                              <p className="font-medium" style={{ color: 'var(--color-text)' }}>Sync on Join</p>
                              <p className="text-xs" style={{ color: 'var(--color-text-muted)' }}>
                                {formData.groupId ? 'Automatically sync addons when user joins' : 'Select a group first'}
                              </p>
                            </div>
                          </motion.button>

                          {/* Let people in right away */}
                          <motion.button
                            type="button"
                            whileHover={{ scale: 1.01 }}
                            whileTap={{ scale: 0.99 }}
                            onClick={() => setFormData({ ...formData, autoApprove: !formData.autoApprove })}
                            className={`w-full flex items-center gap-3 p-4 rounded-xl transition-all cursor-pointer ${formData.autoApprove ? 'opt-row-on' : 'opt-row-off'}`}
                          >
                            <div
                              className={`w-5 h-5 rounded-md flex items-center justify-center transition-all ${formData.autoApprove ? 'opt-box-on' : 'opt-box-off'}`}
                            >
                              {formData.autoApprove && <CheckIcon className="w-3 h-3 text-white" />}
                            </div>
                            <div className="text-left">
                              <p className="font-medium" style={{ color: 'var(--color-text)' }}>Let people in right away</p>
                              <p className="text-xs" style={{ color: 'var(--color-text-muted)' }}>
                                No Approve needed: they get their group and end date as soon as they sign in
                              </p>
                            </div>
                          </motion.button>
                          {formData.autoApprove && (() => {
                            const note = autoApproveNote(parseInt(formData.maxUses) || undefined, formData.expiresAt || undefined);
                            return (
                              <p className="text-xs px-1 -mt-1" style={{ color: note.warn ? 'var(--color-warning,#f59e0b)' : 'var(--color-text-muted)' }}>
                                {note.text}
                              </p>
                            );
                          })()}

                          <InviteJellyfinAccountPicker value={jellyfinServerKey} onChange={setJellyfinServerKey} />
                        </div>

                        {/* Actions */}
                        <div className="flex gap-3 mt-8">
                          <button
                            type="button"
                            onClick={() => { dropDraft(INVITE_DRAFT); onClose(); }}
                            className="flex-1 py-3.5 text-sm font-medium rounded-xl transition-colors"
                            style={{
                              background: 'var(--color-subtle)',
                              color: 'var(--color-text)'
                            }}
                          >
                            Cancel
                          </button>
                          <Button
                            variant="primary"
                            className="flex-1"
                            onClick={handleSubmit}
                            isLoading={isLoading}
                            disabled={autoApproveNeedsLimit}
                            data-save-window=""
                          >
                            Generate Invite
                          </Button>
                        </div>
                      </motion.div>
                    ) : (
                      <motion.div
                        key="success"
                        initial={{ opacity: 0, scale: 0.9 }}
                        animate={{ opacity: 1, scale: 1 }}
                        className="text-center py-8"
                      >
                        <motion.div
                          initial={{ scale: 0 }}
                          animate={{ scale: 1 }}
                          transition={{ type: 'spring', delay: 0.1, damping: 10 }}
                          className="w-20 h-20 mx-auto mb-6 rounded-full flex items-center justify-center"
                          style={{
                            background: 'linear-gradient(135deg, var(--color-secondary) 0%, color-mix(in srgb, var(--color-secondary) 80%, var(--color-primary)) 100%)',
                            boxShadow: '0 12px 40px -8px var(--color-secondary)'
                          }}
                        >
                          <CheckIcon className="w-10 h-10 text-white" />
                        </motion.div>
                        <h3 className="text-2xl font-bold mb-2" style={{ color: 'var(--color-text)' }}>
                          Invitation Created!
                        </h3>
                        <p className="text-sm" style={{ color: 'var(--color-text-muted)' }}>
                          {formData.name || 'New invite'} is ready to share
                        </p>
                      </motion.div>
                    )}
                  </AnimatePresence>
                </div>
                </TVModalContext.Provider>
              </DialogPanel>
            </motion.div>
          </div>
        </Dialog>
      )}
    </AnimatePresence>
  );
}

// Duplicate Invitation Form
function DuplicateInvitationForm({
  invitation,
  groups,
  onClose,
}: {
  invitation: InvitationDisplay;
  groups: Group[];
  onClose: () => void;
}) {
  const [isLoading, setIsLoading] = useState(false);
  const [formData, setFormData] = useState({
    name: invitation.name ? `${invitation.name} (Copy)` : '',
    groupId: invitation.groupId || '',
    maxUses: invitation.maxUses?.toString() || '',
    expiresIn: '',
    membershipDuration: invitation.membershipDuration?.toString() || '',
    syncOnJoin: invitation.syncOnJoin,
  });

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsLoading(true);

    try {
      // Calculate expiresAt from expiresIn
      let expiresAt: Date | undefined;
      if (formData.expiresIn) {
        const days = parseInt(formData.expiresIn);
        expiresAt = new Date();
        expiresAt.setDate(expiresAt.getDate() + days);
      }

      const selectedGroup = groups.find(g => g.id === formData.groupId);
      await api.createInvitation({
        name: formData.name || undefined,
        groupId: formData.groupId || undefined,
        groupName: selectedGroup?.name || undefined,
        maxUses: formData.maxUses ? parseInt(formData.maxUses) : undefined,
        expiresAt: expiresAt?.toISOString(),
        membershipDuration: formData.membershipDuration ? parseInt(formData.membershipDuration) : undefined,
        syncOnJoin: formData.syncOnJoin,
      });
      toast.success('Invitation duplicated successfully');
      onClose();
      // Refresh page to show new invitation
      window.location.reload();
    } catch (err: any) {
      toast.error(err.message || 'Failed to duplicate invitation');
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <form onSubmit={handleSubmit} className="space-y-6" data-save-window="">
      <div className="p-4 rounded-xl bg-subtle border border-default">
        <p className="text-sm text-muted mb-1">Based on</p>
        <code className="text-lg font-mono text-primary">{invitation.code}</code>
        <p className="text-xs text-subtle mt-1">A new code will be generated</p>
      </div>

      <Select
        label="Assign to Group"
        options={[
          { value: '', label: 'No group (assign later)' },
          ...groups.map(g => ({ value: g.id, label: g.name })),
        ]}
        value={formData.groupId}
        onChange={(value) => setFormData({ ...formData, groupId: value })}
      />

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <Input
          label="Max Uses"
          type="number"
          placeholder="Unlimited"
          value={formData.maxUses}
          onChange={(e) => setFormData({ ...formData, maxUses: e.target.value })}
          hint="Leave empty for unlimited"
        />
        <Select
          label="Expires In"
          options={[
            { value: '', label: 'Never' },
            { value: '7', label: '7 days' },
            { value: '14', label: '14 days' },
            { value: '30', label: '30 days' },
            { value: '90', label: '90 days' },
          ]}
          value={formData.expiresIn}
          onChange={(value) => setFormData({ ...formData, expiresIn: value })}
        />
      </div>

      <Select
        label="Membership Duration"
        options={[
          { value: '', label: 'Permanent' },
          { value: '7', label: '7 days' },
          { value: '30', label: '30 days' },
          { value: '90', label: '90 days' },
          { value: '365', label: '1 year' },
        ]}
        value={formData.membershipDuration}
        onChange={(value) => setFormData({ ...formData, membershipDuration: value })}
      />

      <label className="flex items-center gap-3 cursor-pointer">
        <input
          type="checkbox"
          checked={formData.syncOnJoin}
          onChange={(e) => setFormData({ ...formData, syncOnJoin: e.target.checked })}
          className="w-5 h-5 rounded bg-subtle border-default accent-primary"
        />
        <div>
          <p className="font-medium text-default">Sync on Join</p>
          <p className="text-sm text-muted">Automatically sync addons when user joins</p>
        </div>
      </label>

      <div className="flex gap-3 justify-end pt-4">
        <Button type="button" variant="secondary" onClick={onClose}>
          Cancel
        </Button>
        <Button type="submit" variant="primary" isLoading={isLoading}>
          Create Duplicate
        </Button>
      </div>
    </form>
  );
}
