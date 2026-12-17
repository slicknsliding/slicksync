'use client';

import { useState, useEffect, useCallback, useRef } from 'react';
import {
  BoltIcon,
  PlusIcon,
  TrashIcon,
  PencilIcon,
  PlayIcon,
  CheckCircleIcon,
  XCircleIcon,
  BellIcon,
  GlobeAltIcon,
  ExclamationTriangleIcon,
} from '@heroicons/react/24/outline';
import { Card, Button, Badge, Modal, ConfirmModal, ToggleSwitch } from '@/components/ui';
import { AnchoredPopup } from '@/components/user/AnchoredPopup';
import { toast } from '@/components/ui/Toast';
import { api } from '@/lib/api';
import { AUTOMATION_RECIPES } from './automationRecipes';
import type {
  AutomationRegistry, AutomationRule, AutomationRun, AutomationCondition, AutomationActionConfig, AutomationRuleHealth,
} from '@/lib/api';

// Index matches what the server stores in triggerConfig.days and what JS
// getDay() returns (0 = Sunday) - see automation/scheduler.js's WEEKDAYS.
const WEEKDAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

// A rule builder for the automation engine (server/utils/automation/) - every
// trigger/action/operator here is read live from GET /api/automation/registry
// rather than hardcoded, so a new one shows up without touching this file.
//
// Lives inside a Modal launched from the Tasks page rather than its own
// nav-level route - this is operator tooling (same category as backups,
// snapshots, disaster recovery kit already on that page), not a page most
// admins need parked in the sidebar every day.
// One rule as one readable sentence: "When a vault credential stops working,
// only when Category is debrid, then send a notification." This is the core
// of making the panel approachable - the data model (trigger/conditions/
// actions) is fine, but describing a rule in its own jargon ("2 conditions
// -> 1 action") made every rule look like configuration instead of a plain
// statement of intent. Used by the rule list AND as the live preview while
// editing, so what you read later is exactly what you watched yourself say.
function describeRule(
  registry: AutomationRegistry,
  triggerType: string,
  conditions: AutomationCondition[],
  actions: AutomationActionConfig[],
) {
  const trigger = registry.triggers.find((t) => t.type === triggerType);
  const fields = trigger?.fields || [];
  const condText = conditions
    .map((c) => {
      const f = fields.find((x) => x.name === c.field);
      const op = registry.operators.find((o) => o.op === c.op);
      if (!f || !op) return null;
      // The registry marks value-less operators (is true / is false) as
      // unary - same flag ConditionBuilder itself uses to hide the input.
      const unary = !!(op as { unary?: boolean }).unary;
      // An unfilled value renders as an ellipsis, not a bare "" - the
      // sentence previews while you're still typing the condition.
      const val = c.value === undefined || c.value === '' ? '…' : c.value;
      return `${f.label.toLowerCase()} ${op.label}${unary ? '' : ` "${val}"`}`;
    })
    .filter(Boolean)
    .join(' and ');
  const actText = actions
    .map((a) => registry.actions.find((x) => x.type === a.type)?.label.toLowerCase())
    .filter(Boolean)
    .join(', then ');
  const when = (trigger?.label || triggerType).toLowerCase();
  return {
    when,
    cond: condText || null,
    then: actText || 'do nothing yet',
  };
}

// "3 hours ago" as words in a sentence.
function agoWords(iso: string): string {
  const mins = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 60000));
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} minute${mins === 1 ? '' : 's'} ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`;
  const days = Math.floor(hours / 24);
  return days === 1 ? 'yesterday' : `${days} days ago`;
}

function dayWords(iso: string): string {
  const d = new Date(iso);
  const today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return 'today';
  if (d.toDateString() === yesterday.toDateString()) return 'yesterday';
  return `on ${d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}`;
}

const timesWords = (n: number) => (n === 1 ? 'once' : n === 2 ? 'twice' : `${n} times`);

// A broken rule says why and that it will tell you once more; a recovered one
// says so for a day (the server stops sending it after that).
function RuleHealthNote({ health }: { health?: AutomationRuleHealth | null }) {
  if (!health) return null;
  if (health.state === 'broken') {
    return (
      <p className="mt-2 rounded-lg border border-warning/40 bg-warning-muted px-3 py-2 text-[13px] leading-snug text-default">
        <strong>Stopped {agoWords(health.since)}.</strong> {health.reason} It tells you once, and again when it works.
      </p>
    );
  }
  const at = new Date(health.recoveredAt).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  return (
    <p className="mt-2 rounded-lg border border-success/40 bg-success-muted px-3 py-2 text-[13px] leading-snug text-default">
      <strong>It ran fine at {at}.</strong> Failed {timesWords(health.failures || 1)} {dayWords(health.lastFailAt)} before that. This note goes away on its own.
    </p>
  );
}

function RuleSentence({ registry, triggerType, conditions, actions }: {
  registry: AutomationRegistry;
  triggerType: string;
  conditions: AutomationCondition[];
  actions: AutomationActionConfig[];
}) {
  const d = describeRule(registry, triggerType, conditions, actions);
  return (
    <p className="text-sm text-muted">
      When <span className="text-default font-medium">{d.when}</span>
      {d.cond && <> — only when <span className="text-default">{d.cond}</span> — </>}
      {!d.cond && ', '}
      <span className="text-default font-medium">{d.then}</span>.
    </p>
  );
}

// ---- Test confirm ------------------------------------------------------------
//
// Test runs the rule's real actions straight away (server/routes/automation.js),
// skipping the "when" and using made-up details. One press could push to the
// household, promote a backup key or deactivate someone, so it asks first,
// every time: what a rule does can change whenever it is edited. Actions that
// change something get the amber row. Only "Run test" sends the request.

// Actions that change something in SlickSync rather than just telling someone.
const CHANGING_ACTIONS = new Set([
  'addon.disable', 'addon.enable', 'keys.promote_backup',
  'user.add_to_group', 'user.remove_from_group', 'user.deactivate', 'user.sync',
]);

type Names = { users: Map<string, string>; groups: Map<string, string>; addons: Map<string, string> };

function TestActionLine({ action, registry, triggerType, names }: {
  action: AutomationActionConfig;
  registry: AutomationRegistry;
  triggerType: string;
  names: Names;
}) {
  const cfg = action.config || {};
  const label = registry.actions.find((x) => x.type === action.type)?.label || action.type;
  const fields = registry.triggers.find((t) => t.type === triggerType)?.fields || [];
  // {{field}} in a message becomes the field's name, since the real value is made up in a test.
  const fill = (text: string) => text.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, f: string) => `[${fields.find((x) => x.name === f)?.label || f}]`);
  const user = (id?: string) => (id ? <b>{names.users.get(id) || 'the chosen person'}</b> : <>the person in the trigger</>);
  const group = (id?: string) => <b>{(id && names.groups.get(id)) || 'the chosen group'}</b>;
  const addon = (id?: string) => (id ? <b>{names.addons.get(id) || 'the chosen addon'}</b> : <>the addon in the trigger</>);
  const host = (() => { try { return new URL(String(cfg.url || '')).host; } catch { return ''; } })();

  let text: React.ReactNode;
  switch (action.type) {
    case 'notify': text = <>Sends a push and a bell notice{cfg.title ? <>: “{fill(cfg.title)}”</> : null}</>; break;
    case 'person.message': text = <>Would message the person{cfg.title ? <>: “{fill(cfg.title)}”</> : null}. A test run messages nobody</>; break;
    case 'webhook': text = <>Calls <b>{host || 'the webhook address'}</b> with made-up details</>; break;
    case 'addon.disable': text = <>Turns off {addon(cfg.addonId)}</>; break;
    case 'addon.enable': text = <>Turns on {addon(cfg.addonId)}</>; break;
    case 'keys.check': text = <>Checks your API keys now</>; break;
    case 'keys.promote_backup': text = <>Runs <b>{label}</b>: your backup key becomes the main one</>; break;
    case 'backup.run': text = <>Makes a backup now</>; break;
    case 'user.add_to_group': text = <>Adds {user(cfg.userId)} to {group(cfg.groupId)}</>; break;
    case 'user.remove_from_group': text = <>Takes {user(cfg.userId)} out of {group(cfg.groupId)}</>; break;
    case 'user.deactivate': text = <>Deactivates {user(cfg.userId)}</>; break;
    case 'user.sync':
      text = cfg.scope === 'all' ? <>Syncs <b>every active user</b></>
        : cfg.scope === 'group' ? <>Syncs everyone in {group(cfg.groupId)}</>
        : cfg.scope === 'user' ? <>Syncs {user(cfg.userId)}</>
        : <>Syncs the person in the trigger</>;
      break;
    default: text = <>Runs <b>{label}</b></>;
  }

  const changes = CHANGING_ACTIONS.has(action.type);
  const Icon = changes ? ExclamationTriangleIcon : action.type === 'notify' ? BellIcon : action.type === 'webhook' ? GlobeAltIcon : BoltIcon;
  return (
    <div
      className="flex gap-2.5 items-start px-[11px] py-[9px] rounded-[11px]"
      style={changes
        ? { background: 'color-mix(in srgb, var(--color-warning) 12%, transparent)', border: '1px solid color-mix(in srgb, var(--color-warning) 35%, transparent)' }
        : { background: 'var(--color-surface-hover)' }}
    >
      <Icon className="w-[18px] h-[18px] shrink-0" style={{ color: changes ? 'var(--color-warning)' : 'var(--color-primary)' }} />
      <span className="min-w-0 break-words">{text}</span>
    </div>
  );
}

function TestConfirm({ rule, registry, anchorRef, align, onClose, onRun }: {
  rule: AutomationRule;
  registry: AutomationRegistry;
  anchorRef: React.RefObject<HTMLElement | null>;
  align: 'start' | 'end';
  onClose: () => void;
  onRun: () => void;
}) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  // Names for any person, group or addon the actions point at, read only when needed.
  const [names, setNames] = useState<Names>({ users: new Map(), groups: new Map(), addons: new Map() });
  useEffect(() => {
    const cfgs = rule.actions.map((a) => a.config || {});
    const needUsers = cfgs.some((c) => c.userId);
    const needGroups = cfgs.some((c) => c.groupId);
    const needAddons = cfgs.some((c) => c.addonId);
    if (!needUsers && !needGroups && !needAddons) return;
    let cancelled = false;
    Promise.all([
      needUsers ? api.getUsers().catch(() => []) : Promise.resolve([]),
      needGroups ? api.getGroups().catch(() => []) : Promise.resolve([]),
      needAddons ? api.getAddons().catch(() => []) : Promise.resolve([]),
    ]).then(([users, groups, addons]) => {
      if (cancelled) return;
      setNames({
        users: new Map(users.map((u) => [u.id, u.username || u.name || u.email || 'Unnamed user'])),
        groups: new Map(groups.map((g) => [g.id, g.name])),
        addons: new Map(addons.map((a) => [a.id, a.name])),
      });
    });
    return () => { cancelled = true; };
  }, [rule.actions]);

  return (
    <AnchoredPopup
      anchorRef={anchorRef}
      onClose={onClose}
      title="Run this rule for real now?"
      width={360}
      align={align}
      caret
      closeButton={false}
      initialFocusRef={cancelRef}
    >
      <p className="text-[13px] text-muted mt-1 mb-2.5">Test skips the &quot;when&quot; and does exactly this, with made-up details:</p>
      <div className="flex flex-col gap-2 text-[13.5px] text-default">
        {rule.actions.length === 0
          ? <p className="text-muted">Nothing - this rule has no actions yet.</p>
          : rule.actions.map((a, i) => (
            <TestActionLine key={i} action={a} registry={registry} triggerType={rule.triggerType} names={names} />
          ))}
      </div>
      <p className="text-xs text-subtle mt-2.5">Shows in Run history as a Test run.</p>
      <div className="flex gap-2 mt-3">
        <button ref={cancelRef} type="button" className="v2-btn" style={{ flex: 1, justifyContent: 'center', padding: 9 }} onClick={onClose}>
          Cancel
        </button>
        <button type="button" className="v2-btn v2-btn-main" style={{ flex: 1, justifyContent: 'center', padding: 9 }} onClick={onRun}>
          Run test
        </button>
      </div>
    </AnchoredPopup>
  );
}

export function AutomationPanel() {
  // The "new rule" front door: a chooser offering the recipes first, with
  // "start from scratch" as the explicit escape hatch - not the reverse.
  // The blank editor with a name field, an 18-option trigger dropdown and
  // two builder sections is the power path, and leading with it is exactly
  // why this panel went unused ("seems very complicated" - direct quote).
  const [showChooser, setShowChooser] = useState(false);
  // The AI rule-writer input inside the chooser. Drafts open in the editor
  // exactly like a recipe - reviewed, never auto-created.
  const [composeText, setComposeText] = useState('');
  const [isComposing, setIsComposing] = useState(false);
  const handleCompose = async () => {
    if (!composeText.trim() || isComposing) return;
    setIsComposing(true);
    try {
      const { rule, warnings } = await api.composeAutomationRule(composeText.trim());
      setPrefill({ name: rule.name, triggerType: rule.triggerType, conditions: rule.conditions, actions: rule.actions });
      setEditingRule('new');
      setShowChooser(false);
      setComposeText('');
      if (warnings.length > 0) toast.success(`Drafted, with notes: ${warnings.join('; ')}`);
      else toast.success('Drafted - review the sentence at the top, then save');
    } catch (err: any) {
      toast.error(err.message || 'Could not draft a rule from that');
    } finally {
      setIsComposing(false);
    }
  };
  const [registry, setRegistry] = useState<AutomationRegistry | null>(null);
  const [rules, setRules] = useState<AutomationRule[]>([]);
  const [runs, setRuns] = useState<AutomationRun[]>([]);
  const [loading, setLoading] = useState(true);
  const [showHistory, setShowHistory] = useState(false);
  const [editingRule, setEditingRule] = useState<AutomationRule | 'new' | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<AutomationRule | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  // The rule whose Test popup is open, and the Test button it hangs from.
  const [confirmTestId, setConfirmTestId] = useState<string | null>(null);
  const testAnchorRef = useRef<HTMLElement | null>(null);
  // The popup hangs towards the middle of the screen from wherever Test sits.
  const [testAlign, setTestAlign] = useState<'start' | 'end'>('end');
  // New-rule defaults handed over by another page (e.g. an addon detail
  // page's "Automate" button pre-picking the addon.offline trigger scoped
  // to that addon). Read-and-clear from sessionStorage so a refresh of the
  // Tasks page later doesn't replay the handoff.
  const [prefill, setPrefill] = useState<{ name?: string; triggerType?: string; conditions?: AutomationCondition[]; actions?: AutomationActionConfig[] } | null>(null);
  useEffect(() => {
    const id = setTimeout(() => {
      try {
        const raw = sessionStorage.getItem('slicksync-automation-prefill');
        if (!raw) return;
        sessionStorage.removeItem('slicksync-automation-prefill');
        setPrefill(JSON.parse(raw));
        setEditingRule('new');
      } catch { /* corrupt handoff - just open the panel normally */ }
    }, 0);
    return () => clearTimeout(id);
  }, []);

  const loadAll = useCallback(async () => {
    try {
      const [reg, ruleList] = await Promise.all([
        api.getAutomationRegistry(),
        api.getAutomationRules(),
      ]);
      setRegistry(reg);
      setRules(ruleList);
    } catch (err: any) {
      toast.error(err.message || 'Failed to load automation');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { loadAll(); }, [loadAll]);

  const loadRuns = useCallback(async () => {
    try {
      setRuns(await api.getAutomationRuns());
    } catch (err: any) {
      toast.error(err.message || 'Failed to load run history');
    }
  }, []);

  useEffect(() => { if (showHistory) loadRuns(); }, [showHistory, loadRuns]);

  const handleToggleEnabled = async (rule: AutomationRule, next: boolean) => {
    setRules((prev) => prev.map((r) => (r.id === rule.id ? { ...r, enabled: next } : r)));
    try {
      await api.updateAutomationRule(rule.id, { enabled: next });
    } catch (err: any) {
      setRules((prev) => prev.map((r) => (r.id === rule.id ? { ...r, enabled: !next } : r)));
      toast.error(err.message || 'Failed to update rule');
    }
  };

  const handleTest = async (rule: AutomationRule) => {
    setTestingId(rule.id);
    try {
      const { results } = await api.testAutomationRule(rule.id);
      const failed = results.filter((r) => !r.ok);
      if (failed.length === 0) {
        toast.success(`Test passed: ${results.map((r) => r.message).join('; ')}`);
      } else {
        toast.error(`Test found a problem: ${failed.map((r) => r.message).join('; ')}`);
      }
    } catch (err: any) {
      toast.error(err.message || 'Test failed');
    } finally {
      setTestingId(null);
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    try {
      await api.deleteAutomationRule(deleteTarget.id);
      setRules((prev) => prev.filter((r) => r.id !== deleteTarget.id));
      toast.success(`Deleted "${deleteTarget.name}"`);
    } catch (err: any) {
      toast.error(err.message || 'Failed to delete rule');
    } finally {
      setDeleteTarget(null);
    }
  };

  return (
    <div>
      <div className="flex items-center justify-between gap-3 mb-4 flex-wrap">
        <p className="text-sm text-muted">When something happens, do something about it - without shipping code for every combination.</p>
        <div className="flex items-center gap-2 shrink-0">
          <Button variant="secondary" size="sm" onClick={() => setShowHistory((v) => !v)}>
            {showHistory ? 'Hide history' : 'Run history'}
          </Button>
          <Button variant="primary" size="sm" leftIcon={<PlusIcon className="w-4 h-4" />} onClick={() => setShowChooser(true)}>
            New rule
          </Button>
        </div>
      </div>

      {showHistory && (
        <Card padding="lg" className="mb-4">
          <h3 className="text-base font-semibold text-default mb-3">Recent activity</h3>
          {runs.length === 0 ? (
            <p className="text-sm text-muted">No rules have fired yet.</p>
          ) : (
            <div className="space-y-2">
              {runs.map((run) => (
                <div key={run.id} className="flex items-start gap-3 p-3 rounded-xl bg-surface-hover">
                  {run.ok ? (
                    <CheckCircleIcon className="w-5 h-5 text-success shrink-0 mt-0.5" />
                  ) : (
                    <XCircleIcon className="w-5 h-5 text-error shrink-0 mt-0.5" />
                  )}
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-medium text-default">
                      {run.ruleName}
                      {run.triggerType.startsWith('test:') && <Badge variant="muted" size="sm" className="ml-2">Test run</Badge>}
                    </p>
                    <p className="text-xs text-muted mt-0.5">
                      {run.results.map((r) => r.message).join(' · ')}
                    </p>
                  </div>
                  <span className="text-xs text-subtle shrink-0">{new Date(run.createdAt).toLocaleString()}</span>
                </div>
              ))}
            </div>
          )}
        </Card>
      )}

      {/* Recipe cards are deliberately dense - title + two clamped lines,
          three columns - so the whole catalogue is visible at once. The
          earlier two-column layout with full descriptions meant scrolling
          inside the modal to even learn what the options were, which is the
          reverse of what a menu is for. */}
      <Modal isOpen={showChooser} onClose={() => setShowChooser(false)} title="New Rule" size="full">
        <div className="space-y-3">
          <div className="flex items-center justify-between gap-3 flex-wrap">
            <p className="text-sm text-muted">
              Pick something ready-made - the editor opens filled in, nothing is created until you save.
            </p>
            <Button variant="secondary" size="sm" leftIcon={<PlusIcon className="w-4 h-4" />} onClick={() => { setShowChooser(false); setEditingRule('new'); }}>
              Start from scratch
            </Button>
          </div>
          {/* Describe-it row: the AI path sits above the recipes because a
              wish that fits no recipe is exactly when someone opens this. */}
          <div className="flex items-center gap-2">
            <input
              value={composeText}
              onChange={(e) => setComposeText(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') handleCompose(); }}
              placeholder='Or describe it: "if RPDB dies and has no backup, alert me loudly"'
              className="flex-1 px-3 py-2 rounded-xl text-sm focus:outline-none"
              style={{ background: 'var(--color-surface-hover)', border: '1px solid var(--color-surface-border)', color: 'var(--color-text)' }}
            />
            <Button variant="secondary" size="sm" isLoading={isComposing} onClick={handleCompose}>
              Draft it
            </Button>
          </div>
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {AUTOMATION_RECIPES.filter((r) => registry?.triggers.some((t) => t.type === r.triggerType)).map((r) => (
              <button
                key={r.id}
                type="button"
                onClick={() => {
                  setPrefill({ name: r.name, triggerType: r.triggerType, conditions: r.conditions, actions: r.actions });
                  setEditingRule('new');
                  setShowChooser(false);
                }}
                title={r.description}
                className="text-left p-2.5 rounded-xl transition-colors nav-item-hover-pill"
                style={{ background: 'var(--color-surface-hover)' }}
              >
                <span className="block text-sm font-medium text-default leading-snug">{r.title}</span>
                <span className="block text-xs text-muted mt-0.5 leading-snug" style={{ display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>{r.description}</span>
                {r.needs && (
                  <span className="block text-[11px] mt-0.5" style={{ color: 'var(--color-warning)' }}>{r.needs}</span>
                )}
              </button>
            ))}
          </div>
        </div>
      </Modal>

      {loading ? (
        <Card padding="lg"><p className="text-sm text-muted">Loading...</p></Card>
      ) : rules.length === 0 ? (
        <Card padding="lg">
          {/* No duplicate recipe grid here - the New Rule chooser is THE
              recipe surface, and rendering the same grid in the empty state
              put the identical list on screen twice, stacked, the moment
              someone clicked New rule. */}
          <div className="text-center py-8">
            <BoltIcon className="w-10 h-10 text-subtle mx-auto mb-3" />
            <p className="text-default font-medium mb-1">No automation rules yet</p>
            <p className="text-sm text-muted mb-4 max-w-md mx-auto">Each rule is one sentence: when something happens, do something about it. The ready-made recipes cover the ones people set up first.</p>
            <div className="flex items-center justify-center gap-2">
              <Button variant="primary" size="sm" onClick={() => setShowChooser(true)}>
                Browse recipes
              </Button>
              <Button variant="secondary" size="sm" leftIcon={<PlusIcon className="w-4 h-4" />} onClick={() => setEditingRule('new')}>
                Start from scratch
              </Button>
            </div>
          </div>
        </Card>
      ) : (
        <div className="space-y-3">
          {rules.map((rule) => (
            <Card key={rule.id} padding="lg">
              <div className="flex items-start justify-between gap-4 flex-wrap">
                <div className="flex items-start gap-3 min-w-0">
                  <div className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${rule.enabled ? 'bg-primary-muted' : 'bg-surface-hover'}`}>
                    <BoltIcon className={`w-5 h-5 ${rule.enabled ? 'text-primary' : 'text-subtle'}`} />
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 min-w-0 flex-wrap">
                      <p className="font-medium text-default truncate">{rule.name}</p>
                      {rule.health?.state === 'broken' && <Badge variant="warning" size="sm">Needs a fix</Badge>}
                      {rule.health?.state === 'recovered' && <Badge variant="success" size="sm">Working again</Badge>}
                    </div>
                    {registry && (
                      <RuleSentence registry={registry} triggerType={rule.triggerType} conditions={rule.conditions} actions={rule.actions} />
                    )}
                    <RuleHealthNote health={rule.health} />
                    <p className="text-xs text-subtle mt-1">
                      {rule.lastRunAt
                        ? <>{rule.health?.state === 'broken' ? 'Last tried' : 'Last fired'} {new Date(rule.lastRunAt).toLocaleString()} · {rule.runCount} total</>
                        : 'Never fired yet'}
                    </p>
                  </div>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <Button
                    variant="ghost"
                    size="sm"
                    isLoading={testingId === rule.id}
                    leftIcon={<PlayIcon className="w-4 h-4" />}
                    aria-haspopup="dialog"
                    aria-expanded={confirmTestId === rule.id}
                    onClick={(e) => {
                      testAnchorRef.current = e.currentTarget;
                      setTestAlign(e.currentTarget.getBoundingClientRect().left < window.innerWidth / 2 ? 'start' : 'end');
                      setConfirmTestId((id) => (id === rule.id ? null : rule.id));
                    }}
                  >
                    Test
                  </Button>
                  <Button variant="ghost" size="sm" leftIcon={<PencilIcon className="w-4 h-4" />} onClick={() => setEditingRule(rule)}>
                    Edit
                  </Button>
                  <button
                    onClick={() => setDeleteTarget(rule)}
                    className="p-2 rounded-lg text-muted hover:text-error hover:bg-error-muted transition-colors"
                    title="Delete rule"
                  >
                    <TrashIcon className="w-4 h-4" />
                  </button>
                  <ToggleSwitch checked={rule.enabled} onChange={() => handleToggleEnabled(rule, !rule.enabled)} title={`Toggle ${rule.name}`} />
                </div>
              </div>
            </Card>
          ))}
        </div>
      )}

      {(() => {
        const rule = confirmTestId ? rules.find((r) => r.id === confirmTestId) : null;
        if (!rule || !registry) return null;
        return (
          <TestConfirm
            rule={rule}
            registry={registry}
            anchorRef={testAnchorRef}
            align={testAlign}
            onClose={() => setConfirmTestId(null)}
            onRun={() => { setConfirmTestId(null); handleTest(rule); }}
          />
        );
      })()}

      {editingRule && registry && (
        <RuleEditorModal
          registry={registry}
          rule={editingRule === 'new' ? null : editingRule}
          prefill={editingRule === 'new' ? prefill : null}
          onClose={() => { setEditingRule(null); setPrefill(null); }}
          onSaved={(saved) => {
            setRules((prev) => {
              const exists = prev.some((r) => r.id === saved.id);
              return exists ? prev.map((r) => (r.id === saved.id ? saved : r)) : [saved, ...prev];
            });
            setEditingRule(null);
          }}
        />
      )}

      <ConfirmModal
        isOpen={!!deleteTarget}
        onClose={() => setDeleteTarget(null)}
        onConfirm={handleDelete}
        title="Delete Rule"
        description={`Delete "${deleteTarget?.name}"? This can't be undone.`}
        confirmText="Delete Rule"
        variant="danger"
      />
    </div>
  );
}

// ---- Rule editor -----------------------------------------------------------

function RuleEditorModal({
  registry, rule, prefill, onClose, onSaved,
}: {
  registry: AutomationRegistry;
  rule: AutomationRule | null;
  /** New-rule defaults handed over by another page - see AutomationPanel. */
  prefill?: { name?: string; triggerType?: string; conditions?: AutomationCondition[]; actions?: AutomationActionConfig[] } | null;
  onClose: () => void;
  onSaved: (rule: AutomationRule) => void;
}) {
  const [name, setName] = useState(rule?.name || prefill?.name || '');
  const [triggerType, setTriggerType] = useState(rule?.triggerType || prefill?.triggerType || registry.triggers[0]?.type || '');
  const [triggerConfig, setTriggerConfig] = useState<Record<string, unknown>>(rule?.triggerConfig || {});
  const [conditions, setConditions] = useState<AutomationCondition[]>(rule?.conditions || prefill?.conditions || []);
  const [actions, setActions] = useState<AutomationActionConfig[]>(rule?.actions || prefill?.actions || (registry.actions[0] ? [{ type: registry.actions[0].type, config: {} }] : []));
  const [saving, setSaving] = useState(false);

  const trigger = registry.triggers.find((t) => t.type === triggerType);

  // Changing the trigger invalidates any condition whose field belonged to the
  // old one - silently keeping a stale field around would save a rule that
  // fails validation the moment it's re-opened. Same for triggerConfig - a
  // leftover hour/minute from a previous time.daily selection has no meaning
  // once the trigger's changed to something else.
  const handleTriggerChange = (nextType: string) => {
    setTriggerType(nextType);
    setConditions([]);
    setTriggerConfig({});
  };

  const handleSave = async () => {
    if (!name.trim()) { toast.error('Give this rule a name'); return; }
    if (actions.length === 0) { toast.error('Add at least one action'); return; }
    for (const field of trigger?.triggerConfigFields || []) {
      if (field.required && (triggerConfig[field.name] === undefined || triggerConfig[field.name] === '')) {
        toast.error(`"${trigger?.label}" needs ${field.label}`);
        return;
      }
    }
    setSaving(true);
    try {
      const payload = { name: name.trim(), triggerType, triggerConfig, conditions, actions, enabled: rule?.enabled ?? true };
      const saved = rule
        ? await api.updateAutomationRule(rule.id, payload)
        : await api.createAutomationRule(payload);
      toast.success(rule ? 'Rule updated' : 'Rule created');
      onSaved(saved);
    } catch (err: any) {
      toast.error(err.message || 'Failed to save rule');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal isOpen onClose={onClose} title={rule ? 'Edit Rule' : 'New Rule'} size="lg">
      <div className="space-y-5">
        <div>
          <label className="block text-sm font-medium mb-2 text-muted">Name</label>
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder='e.g. "Notify me when a vault credential expires"'
            className="w-full px-4 py-3 rounded-xl focus:outline-none"
            style={{ background: 'var(--color-surface-hover)', border: '1px solid var(--color-surface-border)', color: 'var(--color-text)' }}
          />
        </div>

        {/* The rule read back as one sentence, live - so what the three
            sections below mean is never a mystery: this line is the rule. */}
        <div className="p-3 rounded-xl" style={{ background: 'var(--color-surface-hover)', border: '1px solid var(--color-surface-border)' }}>
          <p className="text-[10px] font-semibold uppercase tracking-wider mb-1" style={{ color: 'var(--color-text-subtle)' }}>This rule, in plain words</p>
          <RuleSentence registry={registry} triggerType={triggerType} conditions={conditions} actions={actions} />
        </div>

        <div>
          <label className="block text-sm font-medium mb-2 text-muted">When</label>
          <select
            value={triggerType}
            onChange={(e) => handleTriggerChange(e.target.value)}
            className="w-full px-4 py-3 rounded-xl focus:outline-none"
            style={{ background: 'var(--color-surface-hover)', border: '1px solid var(--color-surface-border)', color: 'var(--color-text)' }}
          >
            {registry.triggers.map((t) => <option key={t.type} value={t.type}>{t.label}</option>)}
          </select>
          {trigger && <p className="text-xs text-muted mt-1.5">{trigger.description}</p>}
        </div>

        {/* A trigger's own settings (time.daily's schedule, user.inactive's
            number of days) - not a condition on an event's payload, so they
            get their own small form here rather than living in
            ConditionBuilder below. */}
        {trigger && trigger.triggerConfigFields && trigger.triggerConfigFields.length > 0 && (
          <div className="space-y-3">
            <div className="flex gap-3">
              {trigger.triggerConfigFields.filter((f) => f.type !== 'weekdays').map((field) => (
                <div key={field.name} className="flex-1">
                  <label className="block text-xs font-medium mb-1.5 text-muted">{field.label}</label>
                  <input
                    type="number"
                    value={typeof triggerConfig[field.name] === 'number' ? (triggerConfig[field.name] as number) : ''}
                    onChange={(e) => setTriggerConfig({ ...triggerConfig, [field.name]: e.target.value === '' ? undefined : Number(e.target.value) })}
                    placeholder={field.label}
                    className="w-full px-4 py-2.5 rounded-xl focus:outline-none"
                    style={{ background: 'var(--color-surface-hover)', border: '1px solid var(--color-surface-border)', color: 'var(--color-text)' }}
                  />
                </div>
              ))}
            </div>
            {/* Day picker. Nothing selected = every day, which is both the
                sensible default and what rules saved before this existed
                have stored, so an untouched rule keeps its old behaviour. */}
            {trigger.triggerConfigFields.filter((f) => f.type === 'weekdays').map((field) => {
              const selected: number[] = Array.isArray(triggerConfig[field.name])
                ? (triggerConfig[field.name] as number[])
                : [];
              const toggle = (day: number) => {
                const next = selected.includes(day)
                  ? selected.filter((d) => d !== day)
                  : [...selected, day].sort((a, b) => a - b);
                setTriggerConfig({ ...triggerConfig, [field.name]: next });
              };
              return (
                <div key={field.name}>
                  <label className="block text-xs font-medium mb-1.5 text-muted">{field.label}</label>
                  <div className="flex flex-wrap gap-1.5">
                    {WEEKDAY_LABELS.map((label, day) => {
                      const on = selected.includes(day);
                      return (
                        <button
                          key={day}
                          type="button"
                          onClick={() => toggle(day)}
                          aria-pressed={on}
                          className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors ${on ? 'chip-solid-on' : 'chip-solid-off-hover'}`}
                        >
                          {label}
                        </button>
                      );
                    })}
                  </div>
                  <p className="text-xs text-subtle mt-1.5">
                    {selected.length === 0
                      ? 'Runs every day.'
                      : 'Runs on ' + selected.map((d) => WEEKDAY_LABELS[d]).join(', ') + ' only.'}
                  </p>
                </div>
              );
            })}
          </div>
        )}

        {trigger && (
          <ConditionBuilder
            trigger={trigger}
            operators={registry.operators}
            conditions={conditions}
            onChange={setConditions}
          />
        )}

        <ActionBuilder
          registry={registry}
          actions={actions}
          onChange={setActions}
        />

        <div className="flex gap-3 justify-end pt-2">
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button onClick={handleSave} isLoading={saving}>
            {rule ? 'Save Changes' : 'Create Rule'}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

function ConditionBuilder({
  trigger, operators, conditions, onChange,
}: {
  trigger: AutomationRegistry['triggers'][number];
  operators: AutomationRegistry['operators'];
  conditions: AutomationCondition[];
  onChange: (next: AutomationCondition[]) => void;
}) {
  const addCondition = () => {
    const field = trigger.fields[0];
    if (!field) return;
    onChange([...conditions, { field: field.name, op: 'eq', value: '' }]);
  };
  const updateCondition = (i: number, patch: Partial<AutomationCondition>) => {
    onChange(conditions.map((c, idx) => (idx === i ? { ...c, ...patch } : c)));
  };
  const removeCondition = (i: number) => {
    onChange(conditions.filter((_, idx) => idx !== i));
  };

  return (
    <div>
      <div className="flex items-center justify-between mb-2">
        <label className="text-sm font-medium text-muted">Only when (optional - leave empty and it runs every time)</label>
        <Button variant="ghost" size="sm" leftIcon={<PlusIcon className="w-3.5 h-3.5" />} onClick={addCondition}>
          Add condition
        </Button>
      </div>
      {conditions.length === 0 ? (
        <p className="text-xs text-subtle">No conditions - this rule runs every time the trigger fires.</p>
      ) : (
        <div className="space-y-2">
          {conditions.map((c, i) => {
            const operator = operators.find((o) => o.op === c.op);
            return (
              <div key={i} className="flex items-center gap-2 flex-wrap sm:flex-nowrap">
                <select
                  value={c.field}
                  onChange={(e) => updateCondition(i, { field: e.target.value })}
                  className="flex-1 min-w-0 px-3 py-2 rounded-lg text-sm focus:outline-none"
                  style={{ background: 'var(--color-surface-hover)', border: '1px solid var(--color-surface-border)', color: 'var(--color-text)' }}
                >
                  {trigger.fields.map((f) => <option key={f.name} value={f.name}>{f.label}</option>)}
                </select>
                <select
                  value={c.op}
                  onChange={(e) => updateCondition(i, { op: e.target.value })}
                  className="shrink-0 px-3 py-2 rounded-lg text-sm focus:outline-none"
                  style={{ background: 'var(--color-surface-hover)', border: '1px solid var(--color-surface-border)', color: 'var(--color-text)' }}
                >
                  {operators.map((o) => <option key={o.op} value={o.op}>{o.label}</option>)}
                </select>
                {!operator?.unary && (
                  <input
                    value={String(c.value ?? '')}
                    onChange={(e) => updateCondition(i, { value: e.target.value })}
                    placeholder="value"
                    className="flex-1 min-w-0 px-3 py-2 rounded-lg text-sm focus:outline-none"
                    style={{ background: 'var(--color-surface-hover)', border: '1px solid var(--color-surface-border)', color: 'var(--color-text)' }}
                  />
                )}
                <button
                  onClick={() => removeCondition(i)}
                  title="Remove this condition"
                  aria-label="Remove this condition"
                  className="p-2 rounded-lg text-muted hover:text-error hover:bg-error-muted transition-colors shrink-0 ml-auto sm:ml-0"
                >
                  <TrashIcon className="w-4 h-4" />
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function ActionBuilder({
  registry, actions, onChange,
}: {
  registry: AutomationRegistry;
  actions: AutomationActionConfig[];
  onChange: (next: AutomationActionConfig[]) => void;
}) {
  const addAction = () => {
    const first = registry.actions[0];
    if (!first) return;
    onChange([...actions, { type: first.type, config: {} }]);
  };
  const updateAction = (i: number, patch: Partial<AutomationActionConfig>) => {
    onChange(actions.map((a, idx) => (idx === i ? { ...a, ...patch } : a)));
  };
  const removeAction = (i: number) => {
    onChange(actions.filter((_, idx) => idx !== i));
  };

  return (
    <div>
      <div className="flex items-center justify-between mb-2">
        <label className="text-sm font-medium text-muted">Then do this</label>
        <Button variant="ghost" size="sm" leftIcon={<PlusIcon className="w-3.5 h-3.5" />} onClick={addAction}>
          Add action
        </Button>
      </div>
      <div className="space-y-3">
        {actions.map((action, i) => {
          const def = registry.actions.find((a) => a.type === action.type);
          return (
            <div key={i} className="p-3 rounded-xl bg-surface-hover space-y-2">
              <div className="flex items-center gap-2">
                <select
                  value={action.type}
                  onChange={(e) => updateAction(i, { type: e.target.value, config: {} })}
                  className="flex-1 px-3 py-2 rounded-lg text-sm focus:outline-none"
                  style={{ background: 'var(--color-surface)', border: '1px solid var(--color-surface-border)', color: 'var(--color-text)' }}
                >
                  {registry.actions.map((a) => <option key={a.type} value={a.type}>{a.label}</option>)}
                </select>
                <button onClick={() => removeAction(i)} className="p-2 rounded-lg text-muted hover:text-error hover:bg-error-muted transition-colors shrink-0">
                  <TrashIcon className="w-4 h-4" />
                </button>
              </div>
              {def?.description && <p className="text-xs text-muted">{def.description}</p>}
              {def?.configFields.map((field) => (
                <ActionConfigField
                  key={field.name}
                  field={field}
                  value={action.config[field.name] || ''}
                  onChange={(v) => updateAction(i, { config: { ...action.config, [field.name]: v } })}
                />
              ))}
            </div>
          );
        })}
        {actions.length === 0 && <p className="text-xs text-subtle">No actions yet - add at least one.</p>}
      </div>
    </div>
  );
}

function ActionConfigField({
  field, value, onChange,
}: {
  field: AutomationRegistry['actions'][number]['configFields'][number];
  value: string;
  onChange: (v: string) => void;
}) {
  const [options, setOptions] = useState<Array<{ id: string; name: string }>>([]);
  const [loadingOptions, setLoadingOptions] = useState(field.type === 'addon' || field.type === 'group' || field.type === 'user');

  useEffect(() => {
    let cancelled = false;
    async function load() {
      try {
        if (field.type === 'addon') {
          const addons = await api.getAddons();
          if (!cancelled) setOptions(addons.map((a) => ({ id: a.id, name: a.name })));
        } else if (field.type === 'group') {
          const groups = await api.getGroups();
          if (!cancelled) setOptions(groups.map((g) => ({ id: g.id, name: g.name })));
        } else if (field.type === 'user') {
          const users = await api.getUsers();
          if (!cancelled) setOptions(users.map((u) => ({ id: u.id, name: u.username || u.name || u.email || 'Unnamed user' })));
        }
      } catch { /* picker just shows empty - the text-level validation error on save still catches a missing required pick */ }
      finally { if (!cancelled) setLoadingOptions(false); }
    }
    if (field.type === 'addon' || field.type === 'group' || field.type === 'user') load();
    return () => { cancelled = true; };
  }, [field.type]);

  const inputStyle = { background: 'var(--color-surface)', border: '1px solid var(--color-surface-border)', color: 'var(--color-text)' };

  if (field.type === 'addon' || field.type === 'group' || field.type === 'user') {
    return (
      <div>
        <select
          value={value}
          onChange={(e) => onChange(e.target.value)}
          disabled={loadingOptions}
          className="w-full px-3 py-2 rounded-lg text-sm focus:outline-none"
          style={inputStyle}
        >
          <option value="">{loadingOptions ? 'Loading...' : `Select ${field.label.toLowerCase()}...`}</option>
          {options.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
        </select>
        {field.hint && <p className="text-xs text-subtle mt-1">{field.hint}</p>}
      </div>
    );
  }

  // Fixed set of choices defined by the action itself (e.g. the sync action's
  // "who to sync"), as opposed to the addon/group/user pickers above which
  // load their options from the account's own data.
  if (field.type === 'select' && Array.isArray(field.options)) {
    return (
      <div>
        <select
          value={value}
          onChange={(e) => onChange(e.target.value)}
          className="w-full px-3 py-2 rounded-lg text-sm focus:outline-none"
          style={inputStyle}
        >
          <option value="">Select...</option>
          {field.options.map((opt) => (
            <option key={opt.value} value={opt.value}>{opt.label}</option>
          ))}
        </select>
        {field.hint && <p className="text-xs text-subtle mt-1">{field.hint}</p>}
      </div>
    );
  }

  if (field.type === 'text') {
    return (
      <div>
        <textarea
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={field.label}
          rows={2}
          className="w-full px-3 py-2 rounded-lg text-sm focus:outline-none resize-none"
          style={inputStyle}
        />
        {field.hint && <p className="text-xs text-subtle mt-1">{field.hint}</p>}
      </div>
    );
  }

  return (
    <div>
      <input
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={field.label}
        className="w-full px-3 py-2 rounded-lg text-sm focus:outline-none"
        style={inputStyle}
      />
      {field.hint && <p className="text-xs text-subtle mt-1">{field.hint}</p>}
    </div>
  );
}
