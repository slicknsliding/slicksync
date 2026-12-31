'use client';

import { Fragment, useState, useEffect, useMemo } from 'react';
import { pageColumn } from '@/lib/pageColumn';
import { useColumnPages } from '@/lib/arrange';
import { motion } from 'framer-motion';
import { useParams, useRouter } from 'next/navigation';
import { IntentLink as Link } from '@/components/layout/IntentLink';
import { api, Invitation, Group, InviteRequest } from '@/lib/api';
import { copyToClipboard } from '@/lib/clipboard';
import { Header, Breadcrumbs } from '@/components/layout/Header';
import { NebulaPageHeading } from '@/components/layout/NebulaTopbar';
import { useLayoutMode } from '@/lib/layout-mode';
import { useIsTV } from '@/lib/hooks/useIsTV';
import { TVPageProvider } from '@/components/tv/TVPageProvider';
import { TVFocusable } from '@/components/tv/TVFocusable';
import { usePageArrangement, usePageDesign } from '@/lib/arrange';
import { ArrangeBar, ArrangeButton, HiddenTray } from '@/components/ui/Arrange';
import { GroupPicture } from '@/components/v2/GroupPicture';
import { V2DetailHead } from '@/components/v2/V2Detail';
import { V2Button } from '@/components/v2/V2Bits';
import { InviteV2, InviteStatus, inviteEnds, type InviteState } from '@/components/v2/InviteV2';
import { Button, Card, Badge, ConfirmModal, Modal, UserAvatar } from '@/components/ui';
import { EditInvitationForm } from '@/components/invitations/EditInvitationForm';
import { displayEmail } from '@/lib/providers';
import { PageSection, StaggerContainer, StaggerItem } from '@/components/layout/PageContainer';
import { toast } from '@/components/ui/Toast';
import {
  EnvelopeIcon,
  ClipboardIcon,
  CheckIcon,
  XMarkIcon,
  ClockIcon,
  UsersIcon,
  TrashIcon,
  ArrowPathIcon,
  PencilIcon,
  ArrowUturnLeftIcon,
  ArrowTopRightOnSquareIcon,
  LinkIcon,
  ChartPieIcon,
  ArrowLeftIcon,
  ExclamationTriangleIcon,
} from '@heroicons/react/24/outline';
import { format } from 'date-fns';

interface InvitationWithRequests extends Invitation {
  requests?: InviteRequest[];
}

export default function InvitationDetailPage() {
  const params = useParams();
  const router = useRouter();
  const invitationId = params.id as string;

  const [invitation, setInvitation] = useState<InvitationWithRequests | null>(null);
  const [groups, setGroups] = useState<Group[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [deleteUserConfirm, setDeleteUserConfirm] = useState<{
    open: boolean;
    request: InviteRequest | null;
  }>({ open: false, request: null });
  const [copiedLink, setCopiedLink] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const { layoutMode } = useLayoutMode();
  const isNebula = layoutMode === 'nebula';
  const isTV = useIsTV();
  const Wrapper = isTV ? TVPageProvider : Fragment;
  // The remote reaches a button through TVFocusable; OK runs the same handler as a click.
  const tvFocus = (node: React.ReactNode, onEnter: () => void) => (isTV ? <TVFocusable onEnterPress={onEnter}>{node}</TVFocusable> : node);
  const { design } = usePageDesign();
  const v2 = design === 'v2' && !isTV;
  const column = useColumnPages(v2);
  const arrange = usePageArrangement('invite', useMemo(() => ['link', 'people'], []));

  // Fetch invitation data
  useEffect(() => {
    const fetchData = async () => {
      setIsLoading(true);
      setError(null);
      try {
        const [invitationsData, groupsData] = await Promise.all([
          api.getInvitations(),
          api.getGroups(),
        ]);

        const foundInvitation = invitationsData.find((inv: any) => inv.id === invitationId);
        if (!foundInvitation) {
          throw new Error('Invitation not found');
        }

        // Fetch requests for this invitation
        let requests: InviteRequest[] = [];
        if (foundInvitation.requests && Array.isArray(foundInvitation.requests)) {
          requests = foundInvitation.requests;
        } else {
          try {
            const invRequests = await api.getInvitationRequests(invitationId);
            if (Array.isArray(invRequests)) {
              requests = invRequests;
            }
          } catch {
            // Skip if requests can't be fetched
          }
        }

        setInvitation({ ...foundInvitation, requests });
        setGroups(groupsData);
      } catch (err) {
        setError(err as Error);
        toast.error('Failed to load invitation');
      } finally {
        setIsLoading(false);
      }
    };

    if (invitationId) {
      fetchData();
    }
  }, [invitationId]);

  useEffect(() => {
    if (invitation) {
      document.title = `SlickSync - Invitation ${invitation.code || invitation.inviteCode || ''}`;
    }
  }, [invitation]);

  const handleCopyLink = () => {
    const origin = typeof window !== 'undefined' ? window.location.origin : '';
    copyToClipboard(`${origin}/invite/${invitation?.code || invitation?.inviteCode}`);
    setCopiedLink(true);
    toast.success('Invite link copied to clipboard');
    setTimeout(() => setCopiedLink(false), 2000);
  };

  const handleDelete = async () => {
    setIsDeleting(true);
    try {
      await api.deleteInvitation(invitationId);
      toast.success('Invitation deleted successfully');
      router.push('/invitations');
    } catch (err: any) {
      toast.error(err.message || 'Failed to delete invitation');
      setIsDeleting(false);
    }
  };

  const handleAcceptRequest = async (requestId: string) => {
    try {
      await api.acceptInviteRequest(requestId);
      toast.success('Request accepted');
      // Refresh data
      window.location.reload();
    } catch (err: any) {
      toast.error(err.message || 'Failed to accept request');
    }
  };

  const handleRejectRequest = async (requestId: string) => {
    try {
      await api.rejectInviteRequest(requestId);
      toast.success('Request rejected');
      window.location.reload();
    } catch (err: any) {
      toast.error(err.message || 'Failed to reject request');
    }
  };

  const handleDeleteUser = async (requestId: string) => {
    try {
      await api.rejectInviteRequest(requestId);
      toast.success('User removed');
      window.location.reload();
    } catch (err: any) {
      toast.error(err.message || 'Failed to remove user');
    }
  };

  const usagePercentage = useMemo(() => {
    if (!invitation?.maxUses) return 0;
    const uses = invitation.currentUses || invitation.uses || 0;
    return (uses / invitation.maxUses) * 100;
  }, [invitation]);

  const isExpired = invitation?.expiresAt && new Date(invitation.expiresAt) < new Date();
  const isFull = invitation?.maxUses && (invitation.currentUses || invitation.uses || 0) >= invitation.maxUses;
  const isActive = !isExpired && !isFull;

  if (isLoading) {
    return (
      <>
        {!isNebula && <Header title={<Breadcrumbs items={[{ label: 'Invitations', href: '/invitations' }, { label: 'Loading...' }]} />} />}
        <div className="p-8">
          <div className="flex items-center justify-center py-20">
            <div className="flex items-center gap-3 text-muted">
              <div className="w-5 h-5 border-2 border-current border-t-transparent rounded-full animate-spin" />
              <span>Loading invitation...</span>
            </div>
          </div>
        </div>
      </>
    );
  }

  if (error || !invitation) {
    return (
      <Wrapper>
        {!isNebula && <Header title={<Breadcrumbs items={[{ label: 'Invitations', href: '/invitations' }, { label: 'Error' }]} />} />}
        <div className="p-8">
          <Card padding="lg" className="text-center py-16">
            <div className="w-16 h-16 mx-auto mb-4 rounded-2xl flex items-center justify-center bg-error-muted">
              <XMarkIcon className="w-8 h-8 text-error" />
            </div>
            <h3 className="text-lg font-medium mb-2 text-default">Invitation Not Found</h3>
            <p className="text-muted mb-4">{error?.message || 'The invitation you are looking for does not exist.'}</p>
            {tvFocus(
              <Button variant="primary" onClick={() => router.push('/invitations')}>
                Back to Invitations
              </Button>,
              () => router.push('/invitations'),
            )}
          </Card>
        </div>
      </Wrapper>
    );
  }

  const code = invitation.code || invitation.inviteCode || '';
  const group = groups.find(g => g.name === invitation.groupName);

  const inviteUrl = `${typeof window !== 'undefined' ? window.location.origin : ''}/invite/${code}`;
  const usedCount = invitation.currentUses || invitation.uses || 0;
  const maxCount = typeof invitation.maxUses === 'number' && invitation.maxUses > 0 ? invitation.maxUses : null;
  const inviteState: InviteState = isExpired ? 'ended' : isFull ? 'full' : invitation.isActive === false ? 'off' : 'open';
  const groupGone = !!invitation.groupName && !group;
  const v2Facts = [
    groupGone ? 'Its group is gone' : invitation.groupName ? `Joins ${invitation.groupName}` : 'Joins no group',
    maxCount ? `${usedCount} of ${maxCount} used` : `${usedCount} used`,
    inviteEnds(invitation.expiresAt),
  ].join(' · ');

  const detailActions = (
    <div className="flex items-center gap-2">
      {tvFocus(
        <Button
          variant="ghost"
          size="sm"
          leftIcon={<PencilIcon className="w-4 h-4" />}
          onClick={() => setEditOpen(true)}
        >
          Edit
        </Button>,
        () => setEditOpen(true),
      )}
      {tvFocus(
        <Button
          variant="ghost"
          size="sm"
          leftIcon={<TrashIcon className="w-4 h-4" />}
          onClick={() => setDeleteConfirmOpen(true)}
        >
          Delete
        </Button>,
        () => setDeleteConfirmOpen(true),
      )}
    </div>
  );

  return (
    <Wrapper>
      {!isNebula && (
        <Header
          // v2: just Back; the page's own title (the code) sits under it.
          title={v2 ? '' : (
            <Breadcrumbs
              items={[
                { label: 'Invitations', href: '/invitations' },
                { label: code },
              ]}
              className="text-xl font-semibold"
            />
          )}
          leading={v2 ? (
            tvFocus(
              <Button variant="ghost" size="sm" leftIcon={<ArrowLeftIcon className="w-4 h-4" />} onClick={() => router.push('/invitations')}>
                Back
              </Button>,
              () => router.push('/invitations'),
            )
          ) : undefined}
          actions={v2 ? undefined : detailActions}
        />
      )}

      <div className={isNebula ? 'px-4 md:px-6 pb-8 pt-6' : 'p-8'}>
      <div {...pageColumn(isNebula ? 'nebula' : 'current', column)}>
        {isNebula && (
          <NebulaPageHeading
            title={v2 ? '' : invitation.name || code}
            subtitle={v2 ? undefined : 'Invitations'}
            leading={
              tvFocus(
                <Button variant="ghost" size="sm" leftIcon={<ArrowLeftIcon className="w-4 h-4" />} onClick={() => router.push('/invitations')}>
                  Back
                </Button>,
                () => router.push('/invitations'),
              )
            }
            actions={v2 ? undefined : detailActions}
          />
        )}
        {v2 ? (
          <>
            <V2DetailHead
              lead={group
                ? <GroupPicture name={group.name} avatarUrl={(group as { avatarUrl?: string | null }).avatarUrl} colorIndex={group.colorIndex} size="xl" />
                : <span className="w-16 h-16 rounded-[30%] shrink-0 border border-dashed border-default" />}
              title={<span className="font-mono tracking-[0.06em]">{code}</span>}
              status={<InviteStatus state={inviteState} />}
              facts={v2Facts}
              actions={(
                <>
                  <ArrangeButton arrange={arrange} />
                  <V2Button primary icon={copiedLink ? <CheckIcon className="w-4 h-4" /> : <ClipboardIcon className="w-4 h-4" />} onClick={handleCopyLink}>
                    {copiedLink ? 'Copied!' : 'Copy link'}
                  </V2Button>
                  <V2Button icon={<PencilIcon className="w-4 h-4" />} onClick={() => setEditOpen(true)}>Edit</V2Button>
                </>
              )}
              more={[{ label: 'Delete', icon: <TrashIcon className="w-4 h-4" />, danger: true, onClick: () => setDeleteConfirmOpen(true) }]}
              below={invitation.groupName && !group ? (
                <div className="flex flex-wrap items-center gap-2 text-sm text-warning">
                  <span className="inline-flex items-start gap-1.5">
                    <ExclamationTriangleIcon className="w-4 h-4 shrink-0 mt-0.5" />
                    <span>{invitation.groupName} was deleted, so people who join won&apos;t be put in a group.</span>
                  </span>
                  <Button variant="secondary" size="sm" onClick={() => setEditOpen(true)}>Pick a group</Button>
                </div>
              ) : undefined}
            />
            <ArrangeBar arrange={arrange} />
            <InviteV2
              arrange={arrange}
              inviteUrl={inviteUrl}
              used={usedCount}
              max={maxCount}
              requests={invitation.requests || []}
              onAccept={handleAcceptRequest}
              onReject={handleRejectRequest}
              onRemove={(request) => setDeleteUserConfirm({ open: true, request })}
            />
            <HiddenTray arrange={arrange} labelOf={(id) => (id === 'link' ? 'Invite link' : 'People who used it')} />
          </>
        ) : (
        <>
        {/* Hero Section - Invitation Info */}
        <PageSection className="mb-8">
          <Card padding="lg">
            <div className="flex items-start gap-6">
              {/* Envelope Icon */}
              <div className="w-16 h-16 rounded-2xl flex items-center justify-center shrink-0 bg-primary-muted text-primary">
                <EnvelopeIcon className="w-8 h-8" />
              </div>

              {/* Info */}
              <div className="flex-1 min-w-0">
                {/* A long code is one unbroken word: let it wrap, and the badge drop under it, on a narrow screen. */}
                <div className="flex flex-wrap items-center gap-3 mb-2">
                  <h1 className="min-w-0 break-all text-2xl font-bold font-display text-default">{code}</h1>
                  {isExpired ? (
                    <Badge variant="error">Expired</Badge>
                  ) : isFull ? (
                    <Badge variant="error">Full</Badge>
                  ) : (
                    <Badge variant="success">Active</Badge>
                  )}
                </div>

                {invitation.groupName && !group ? (
                  <div className="mb-4 flex flex-wrap items-center gap-2 text-sm text-warning">
                    <span className="inline-flex items-start gap-1.5">
                      <ExclamationTriangleIcon className="w-4 h-4 shrink-0 mt-0.5" />
                      <span>{invitation.groupName} was deleted, so people who join won&apos;t be put in a group.</span>
                    </span>
                    {tvFocus(
                      <Button variant="secondary" size="sm" onClick={() => setEditOpen(true)}>Pick a group</Button>,
                      () => setEditOpen(true),
                    )}
                  </div>
                ) : (
                  <p className="text-muted mb-4">
                    {invitation.groupName || 'No group assigned'}
                  </p>
                )}

                {/* Stats Row */}
                <div className="flex flex-wrap items-center gap-6 text-sm">
                  <div className="flex items-center gap-2">
                    <UsersIcon className="w-4 h-4 text-muted" />
                    <span className="text-default font-medium">{invitation.currentUses || invitation.uses || 0}</span>
                    <span className="text-muted">/</span>
                    <span className="text-muted">{invitation.maxUses || '∞'} uses</span>
                  </div>

                  {invitation.expiresAt && (
                    <div className="flex items-center gap-2">
                      <ClockIcon className="w-4 h-4 text-muted" />
                      <span className={isExpired ? 'text-error' : 'text-muted'}>
                        {isExpired ? 'Expired ' : 'Expires '}
                        {format(new Date(invitation.expiresAt), 'MMM d, yyyy')}
                      </span>
                    </div>
                  )}

                  <div className="flex items-center gap-2">
                    <ClockIcon className="w-4 h-4 text-muted" />
                    <span className="text-muted">
                      Created {format(new Date(invitation.createdAt), 'MMM d, yyyy')}
                    </span>
                  </div>
                </div>
              </div>
            </div>
          </Card>
        </PageSection>

        {/* Invite Link Section */}
        <PageSection delay={0.1} className="mb-8">
          <Card padding="lg">
            <div className="flex items-center justify-between mb-4">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl flex items-center justify-center bg-primary/20">
                  <LinkIcon className="w-5 h-5 text-primary" />
                </div>
                <div>
                  <h3 className="text-base font-semibold font-display text-default">Invite Link</h3>
                  <p className="text-sm text-muted">Share this link to invite users</p>
                </div>
              </div>
              {tvFocus(
                <Button
                  variant="secondary"
                  size="sm"
                  leftIcon={copiedLink ? <CheckIcon className="w-4 h-4" /> : <ClipboardIcon className="w-4 h-4" />}
                  onClick={handleCopyLink}
                >
                  {copiedLink ? 'Copied!' : 'Copy Link'}
                </Button>,
                handleCopyLink,
              )}
            </div>
            <div className="flex items-center gap-3 p-4 rounded-xl bg-surface-hover border border-default">
              <LinkIcon className="w-5 h-5 text-muted shrink-0" />
              <code className="flex-1 text-sm font-mono text-default truncate">
                {typeof window !== 'undefined' ? window.location.origin : ''}/invite/{code}
              </code>
            </div>
          </Card>
        </PageSection>

        {/* Usage Progress Section */}
        {invitation.maxUses != null && invitation.maxUses > 0 && (
          <PageSection delay={0.15} className="mb-8">
            <Card padding="lg">
              <div className="flex items-center justify-between mb-4">
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-xl flex items-center justify-center bg-secondary/20">
                    <ChartPieIcon className="w-5 h-5 text-secondary" />
                  </div>
                  <div>
                    <h3 className="text-base font-semibold font-display text-default">Usage</h3>
                    <p className="text-sm text-muted">
                      {invitation.currentUses || invitation.uses || 0} of {invitation.maxUses} uses
                    </p>
                  </div>
                </div>
                <span 
                  className={`text-sm font-bold tabular-nums ${usagePercentage >= 80 ? 'text-error' : usagePercentage >= 50 ? 'text-warning' : 'text-primary'}`}
                >
                  {Math.round(usagePercentage)}%
                </span>
              </div>
              
              <div className="relative h-8 rounded-lg overflow-hidden bg-surface-hover shadow-inner mb-3">
                <div className="absolute inset-0 rounded-lg shadow-[inset_0_1px_3px_rgba(0,0,0,0.3)] pointer-events-none z-10" />
                
                {/* Background track with unused count */}
                <div className="absolute inset-0 flex items-center justify-end pr-3">
                  <span className="text-xs font-bold text-default tabular-nums">
                    {(invitation.maxUses || 0) - (invitation.currentUses || invitation.uses || 0)}
                  </span>
                </div>
                
                <motion.div 
                  className={`h-full rounded-lg relative flex items-center justify-center ${usagePercentage >= 80 ? 'usage-bar-hot' : 'usage-bar-ok'}`}
                  initial={{ width: 0 }}
                  animate={{ width: `${Math.min(usagePercentage, 100)}%` }}
                  transition={{ duration: 0.8, ease: [0.22, 1, 0.36, 1] }}
                >
                  {/* Used count in center of used portion (only show if > 0) */}
                  {(invitation.currentUses || invitation.uses || 0) > 0 && (
                    <span className="text-xs font-bold text-white tabular-nums drop-shadow-md">
                      {invitation.currentUses || invitation.uses || 0}
                    </span>
                  )}
                  <div className="absolute inset-0 overflow-hidden rounded-lg">
                    <div className="absolute inset-0 bg-gradient-to-r from-transparent via-white/25 to-transparent w-full h-full animate-shimmer" />
                  </div>
                </motion.div>
              </div>
            </Card>
          </PageSection>
        )}

        {/* Invited Users Section */}
        <PageSection delay={0.2}>
          <Card padding="lg">
            <div className="flex items-center justify-between mb-6">
              <h3 className="text-lg font-semibold font-display text-default">
                <span className="text-muted font-normal mr-2">{invitation.requests?.length || 0}</span>
                Invited Users
              </h3>
            </div>

            {invitation.requests && invitation.requests.length > 0 ? (
              <StaggerContainer className="space-y-3">
                {invitation.requests.map((request, index) => (
                  <StaggerItem key={request.id}>
                    <motion.div
                      initial={{ opacity: 0, y: 10 }}
                      animate={{ opacity: 1, y: 0 }}
                      transition={{ delay: index * 0.05 }}
                      className="flex items-center gap-4 p-4 rounded-xl bg-surface-hover border border-default overflow-hidden"
                    >
                      <UserAvatar 
                        userId={request.id} 
                        name={request.username || displayEmail(request.email)} 
                        email={request.email}
                        size="md" 
                      />

                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="font-medium text-default">
                            {request.username || displayEmail(request.email)}
                          </span>
                          <Badge 
                            variant={
                              request.status === 'accepted' || request.status === 'joined'
                                ? 'success'
                                : request.status === 'rejected'
                                  ? 'error'
                                  : request.status === 'pending'
                                    ? 'warning'
                                    : 'muted'
                            }
                            size="sm"
                          >
                            {request.status}
                          </Badge>
                        </div>
                        <p className="text-xs text-muted mt-0.5">
                          {request.email && request.username !== request.email && (
                            <>{displayEmail(request.email)} • </>
                          )}
                          Requested {format(new Date(request.createdAt), 'MMM d, yyyy')}
                          {request.respondedAt && (
                            <> • Responded {format(new Date(request.respondedAt), 'MMM d, yyyy')}</>
                          )}
                        </p>

                        {/* OAuth Code Display */}
                        {request.oauthCode && request.status === 'accepted' && (
                          <div className="mt-2 flex items-center gap-2">
                            <code className="text-xs font-mono px-2 py-1 rounded bg-surface text-default">
                              {request.oauthCode}
                            </code>
                            {request.oauthLink && (
                              <a
                                href={request.oauthLink}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="text-xs text-primary hover:text-primary-hover flex items-center gap-1"
                              >
                                Open Link
                                <ArrowTopRightOnSquareIcon className="w-3 h-3" />
                              </a>
                            )}
                          </div>
                        )}
                      </div>

                      {/* Action Buttons */}
                      <div className="flex items-center gap-1">
                        {request.status === 'pending' && (
                          <>
                            {tvFocus(
                              <Button
                                variant="ghost"
                                size="sm"
                                onClick={() => handleAcceptRequest(request.id)}
                                leftIcon={<CheckIcon className="w-4 h-4" />}
                              >
                                Accept
                              </Button>,
                              () => handleAcceptRequest(request.id),
                            )}
                            {tvFocus(
                              <Button
                                variant="ghost"
                                size="sm"
                                onClick={() => handleRejectRequest(request.id)}
                                leftIcon={<XMarkIcon className="w-4 h-4" />}
                              >
                                Reject
                              </Button>,
                              () => handleRejectRequest(request.id),
                            )}
                          </>
                        )}
                        {request.status === 'rejected' && (
                          tvFocus(
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => handleAcceptRequest(request.id)}
                              leftIcon={<ArrowUturnLeftIcon className="w-4 h-4" />}
                            >
                              Undo
                            </Button>,
                            () => handleAcceptRequest(request.id),
                          )
                        )}
                        {(request.status === 'accepted' || request.status === 'joined') && (
                          tvFocus(
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => setDeleteUserConfirm({ open: true, request })}
                              leftIcon={<TrashIcon className="w-4 h-4 text-error" />}
                            >
                              Remove
                            </Button>,
                            () => setDeleteUserConfirm({ open: true, request }),
                          )
                        )}
                      </div>
                    </motion.div>
                  </StaggerItem>
                ))}
              </StaggerContainer>
            ) : (
              <div className="text-center py-12">
                <UsersIcon className="w-12 h-12 mx-auto text-muted mb-3" />
                <p className="text-muted">No users have been invited yet</p>
              </div>
            )}
          </Card>
        </PageSection>
        </>
        )}
      </div>
      </div>

      <Modal
        isOpen={editOpen}
        onClose={() => setEditOpen(false)}
        title="Edit Invitation"
        description={`Update settings for invitation ${code}`}
        size="md"
      >
        {editOpen && (
          <EditInvitationForm
            invitation={{
              id: invitation.id,
              name: invitation.name,
              code,
              groupId: invitation.groupId || group?.id,
              groupName: invitation.groupName,
              maxUses: typeof invitation.maxUses === 'number' ? invitation.maxUses : undefined,
              uses: invitation.currentUses || invitation.uses || 0,
              membershipDuration: invitation.membershipDuration ?? invitation.membershipDurationDays ?? undefined,
              syncOnJoin: invitation.syncOnJoin === true,
              autoApprove: invitation.autoApprove === true,
              expiresAt: invitation.expiresAt || undefined,
              jellyfinServerKey: (invitation as { jellyfinServerKey?: string | null }).jellyfinServerKey || null,
              welcomeLine: invitation.welcomeLine || null,
            }}
            groups={groups}
            onClose={() => setEditOpen(false)}
          />
        )}
      </Modal>

      {/* Delete Confirmation Modal */}
      <ConfirmModal
        isOpen={deleteConfirmOpen}
        onClose={() => setDeleteConfirmOpen(false)}
        onConfirm={handleDelete}
        title="Delete Invitation"
        description={`Are you sure you want to delete invitation "${code}"? This will invalidate the invite code and remove all associated users.`}
        confirmText={isDeleting ? 'Deleting...' : 'Delete Invitation'}
        variant="danger"
        isLoading={isDeleting}
      />

      {/* Remove User Confirmation Modal */}
      <ConfirmModal
        isOpen={deleteUserConfirm.open}
        onClose={() => setDeleteUserConfirm({ open: false, request: null })}
        onConfirm={() => {
          if (deleteUserConfirm.request) {
            handleDeleteUser(deleteUserConfirm.request.id);
          }
          setDeleteUserConfirm({ open: false, request: null });
        }}
        title="Remove User"
        description={`Are you sure you want to remove ${deleteUserConfirm.request?.username || displayEmail(deleteUserConfirm.request?.email)} from this invitation?`}
        confirmText="Remove User"
        variant="danger"
      />
    </Wrapper>
  );
}
