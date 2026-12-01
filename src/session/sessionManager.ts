import { isChatActivityUpdate, openTabsRecord, planRestore } from './openTabs';
import * as path from 'node:path';
import { EventEmitter } from 'node:events';
import * as vscode from 'vscode';
import { AcpClient } from '../acp/client';
import { classifyTurnEnd, turnEndNotice } from '../util/turnOutcome';
import {
  cancelOpenToolCalls,
  cancelStreamingThoughts,
  canonicalToolStatus,
  isTerminalToolStatus,
  mergeToolCallStatus,
} from '../util/toolStatus';
import {
  BACKGROUND_NOTICE_ID,
  syncBackgroundCommandNotice,
} from '../util/backgroundCommands';
import {
  extractWritePath,
  isProbablyBinary,
  isWriteLikeToolCall,
  unreadableLabel,
} from '../util/unreadable';
import { attentionNotice, type AttentionNotice } from '../util/attention';
import { permissionRequestFields } from '../util/hookAsk';
import {
  denyHookAskOutcome,
  permissionDecision,
  permissionDecisionLabel,
  pickAllowAlwaysOption,
  pickAllowOnceOption,
  pickRejectOption,
} from '../util/permissionOutcome';
import { promises as fsp } from 'node:fs';
import type {
  AgentMode,
  AvailableCommand,
  ChatMessage,
  ChatPlan,
  ChatToolCall,
  ContentBlock,
  CreateElicitationRequest,
  CreateElicitationResponse,
  ElicitationContentValue,
  PermissionOption,
  RequestPermissionResponse,
  SessionConfigOption,
  SessionModeState,
  SessionNotification,
  SessionUpdate,
  ToolCallContent,
  ToolCallUpdate,
  UsageInfo,
} from '../acp/types';
import {
  cancelElicitation,
  declineElicitation,
  acceptForm,
  acceptUrl,
  collectSchemaDefaults,
  extractUrlHost,
  isFormElicitation,
  isSuspiciousUrl,
  isUrlElicitation,
  validateFormContent,
} from '../acp/elicitation';
import type {
  AskUserQuestionRequest,
  AskUserQuestionResponse,
  PlanApprovalRequest,
  PlanApprovalResponse,
} from '../acp/extMethod';
import { acceptedQuestion, cancelledQuestion } from '../acp/extMethod';
import { getConfig, getWorkspaceCwd } from '../util/config';
import {
  buildHistorySeedTranscript,
  formatUserMessageWithAttachments,
  stripTrailingDecorations,
} from '../util/chatFormat';
import { applyTextWrite } from '../util/fileWriter';
import { getLogger } from '../util/logger';
import {
  formatModelLabel,
  loadModelCatalog,
  sessionModelContextBlock,
} from '../util/modelCatalog';
import type { EditController } from '../edits/editController';
import {
  SessionStore,
  normalizeCwdKey,
  sameCwd,
  type StoredSession,
} from './sessionStore';
import { ContextCollector } from '../context/contextCollector';
import {
  parseFileRangeMentions,
  rangeContextBlock,
  sliceLines,
} from '../util/fileRangeMention';
import {
  applyModelChanged,
  applyModelsUpdate,
  isModelSwitchSetup,
  retainConfigOptions,
  type GrokModelEntry,
  type GrokModelsUpdate,
  type ModelChangedUpdate,
} from '../util/configOptionsUi';
import { formatDisconnectNotice } from '../acp/stderrTail';
import { planModeTooOldHint, resolveInitialMode } from '../util/initialMode';
import { permissionRuleNoticeFromMeta } from '../util/permissionRuleWarnings';
import {
  contextWindowTokens,
  mergeUsage,
  usageFromPromptMeta,
  usageFromSessionUpdate,
  type UsagePatch,
} from '../util/usage';
import { pushNotice } from '../util/restoreNotices';
import { clearStaleStartErrors } from '../util/cliRecovery';
import {
  BUSY_ERROR,
  FollowUpGate,
  coerceQueuedImages,
  queueDisposition,
  settleTurn,
  type FollowUpQueueItem,
  type QueueDisposition,
  type QueuedImage,
  type QueuedPrompt,
} from './followUp';

/**
 * How much conversation memory the live CLI agent has.
 * UI history can exist independently of agent context.
 */
export type AgentContextStatus =
  | 'new' // empty / fresh agent session
  | 'resumed' // CLI session/resume succeeded — agent should remember
  | 'local-only' // UI shows history, agent started cold
  | 'seeded'; // local history was injected into agent prompt context

export interface SessionState {
  localId: string;
  agentSessionId?: string;
  title: string;
  mode: AgentMode;
  model?: string;
  cwd: string;
  createdAt: number;
  updatedAt: number;
  messages: ChatMessage[];
  toolCalls: ChatToolCall[];
  plan?: ChatPlan;
  usage?: UsageInfo;
  modes?: SessionModeState;
  configOptions?: SessionConfigOption[];
  /**
   * Last `_x.ai/models/update` catalog. Not persisted. Effort choices for a
   * `model_changed` model are rebuilt from this.
   */
  modelCatalog?: GrokModelEntry[];
  /**
   * Set once the first start has finished. `model_changed` before that is
   * the session/new model being set, not a removal. A cold start that never
   * sends `model_changed` still settles, and `configOptions` stay authoritative.
   */
  modelSettled?: boolean;
  /**
   * Previous model dropped by a catalog update, consumed by the following
   * `model_changed`. Not persisted.
   */
  droppedModel?: { from: string; to: string };
  /** Slash commands from ACP `available_commands_update` (+ local fallbacks) */
  availableCommands: AvailableCommand[];
  busy: boolean;
  status: 'idle' | 'connecting' | 'ready' | 'error';
  lastError?: string;
  /** Context chips attached for the next prompt */
  contextItems: ContextItem[];
  /** Agent memory vs UI history (shown as banner) */
  agentContext: AgentContextStatus;
  /**
   * When true, the next sendPrompt prepends a transcript of local messages
   * so the cold agent can "remember" the restored chat.
   */
  seedHistoryOnNextPrompt?: boolean;
  /** User closed the memory banner for this open */
  contextNoticeDismissed?: boolean;
  /**
   * Follow-ups typed while a turn is running. Sent one at a time after the
   * turn ends. Not persisted — a reload drops the queue with the live turn.
   */
  promptQueue: FollowUpQueueItem[];
}

/** Local slash commands always offered (extension UX), even before the agent advertises any. */
export const LOCAL_SLASH_COMMANDS: AvailableCommand[] = [
  {
    name: 'help',
    description: 'List available slash commands',
  },
  {
    name: 'plan',
    description: 'Switch to Plan mode (read-only suggestions)',
  },
  {
    name: 'execute',
    description: 'Switch to Execute mode (full agent)',
  },
  {
    name: 'model',
    description: 'Pick a model (if the agent exposes options)',
  },
  {
    name: 'context',
    description: 'Add file / symbol / git context',
  },
  {
    name: 'clear',
    description: 'Clear the local chat transcript (keeps agent session)',
  },
  {
    name: 'new',
    description: 'Start a new chat session',
  },
];

export interface ContextItem {
  id: string;
  kind: 'file' | 'selection' | 'symbol' | 'git' | 'folder' | 'image';
  label: string;
  path?: string;
  detail?: string;
  text?: string;
  /** 1-based inclusive line range for @file#start-end mentions */
  startLine?: number;
  endLine?: number;
  mimeType?: string;
  data?: string;
}

let sessionCounter = 0;

function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  message: string
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

function newLocalId(): string {
  return `local_${Date.now()}_${++sessionCounter}`;
}

function newMsgId(prefix: string): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Multi-session manager for the hybrid architecture:
 * each UI session owns its own `grok agent stdio` process (AcpClient).
 * Agent intelligence stays in the official CLI; we only orchestrate UI + ACP.
 */
export class SessionManager extends EventEmitter {
  private sessions = new Map<string, SessionState>();
  /** One ACP process (CLI subprocess) per local session id */
  private clients = new Map<string, AcpClient>();
  /** Folders the user chose to trust for Grok (spawned with top-level `--trust`). */
  private grokTrustedCwds = new Set<string>();
  private activeLocalId: string | null = null;
  private readonly log = getLogger();
  private readonly contextCollector = new ContextCollector();
  /** Debounced persists, one timer per session (a shared timer dropped other tabs' saves) */
  private persistTimers = new Map<string, NodeJS.Timeout>();
  /** Client-side follow-up queue per session (CLI default: queue, not steer). */
  private followUps = new Map<string, FollowUpGate>();
  /** Stop / Esc / Cancel Current Turn. Consumed when that turn ends. */
  private userStops = new Set<string>();
  /** Context chips captured with a queued follow-up, keyed by prompt id. */
  private queuedContext = new Map<string, Map<string, ContextItem[]>>();
  /** True while bootstrap reopens the saved tabs (do not overwrite the list mid-restore) */
  private restoringTabs = false;
  /** Prevents parallel bootstrap sessions from sidebar + editor webviews */
  private bootstrapInFlight: Promise<SessionState> | null = null;

  constructor(
    readonly store: SessionStore,
    private readonly editController: EditController
  ) {
    super();
    // Shared apply path for pending diffs (not tied to a single process)
    editController.setApplyWrite((filePath, content) =>
      applyTextWrite(filePath, content)
    );
    // Binary/unreadable write applied → flag the matching tool row (there is no
    // pending-edit row: writes are applied immediately and only status 'pending' is listed).
    editController.on('applied', (edit: { sessionId: string; path: string; oldUnreadable?: boolean }) => {
      if (!edit?.oldUnreadable) {
        return;
      }
      const state = [...this.sessions.values()].find((s) => s.agentSessionId === edit.sessionId);
      if (!state) {
        return;
      }
      const tc = [...state.toolCalls]
        .reverse()
        .find((t) => isWriteLikeToolCall(t as never) && sameFsPath(extractWritePath(t as never), edit.path));
      if (tc) {
        tc.unreadable = true;
        this.emitChange(state.localId);
      }
    });
  }

  /** Active session's ACP client (if any). Prefer getClient(localId). */
  get acp(): AcpClient | undefined {
    const id = this.activeLocalId;
    return id ? this.clients.get(id) : undefined;
  }

  getClient(localId: string): AcpClient | undefined {
    return this.clients.get(localId);
  }

  getActive(): SessionState | undefined {
    return this.activeLocalId
      ? this.sessions.get(this.activeLocalId)
      : undefined;
  }

  getSession(localId: string): SessionState | undefined {
    return this.sessions.get(localId);
  }

  listSessions(): SessionState[] {
    return [...this.sessions.values()].sort(
      (a, b) => b.updatedAt - a.updatedAt
    );
  }

  /** Number of live CLI agent processes */
  get processCount(): number {
    return this.clients.size;
  }

  setActive(localId: string): void {
    if (this.sessions.has(localId)) {
      this.activeLocalId = localId;
      const s = this.sessions.get(localId);
      if (s) {
        void this.store.setLastActiveLocalId(s.cwd, localId);
      }
      this.persistOpenTabs();
      this.emit('activeChanged', localId);
      this.emitChange(localId);
    }
  }

  /**
   * Ensure at least one session exists (safe under concurrent webview listeners).
   * Claude Code–style: reopen the last chat for this workspace (full text history).
   */
  async ensureBootstrapSession(): Promise<SessionState | undefined> {
    if (this.sessions.size > 0) {
      return this.getActive() ?? this.listSessions()[0];
    }
    if (this.bootstrapInFlight) {
      return this.bootstrapInFlight;
    }
    this.bootstrapInFlight = this.bootstrapForWorkspace().finally(() => {
      this.bootstrapInFlight = null;
    });
    return this.bootstrapInFlight;
  }

  /**
   * Restore last session for the open folder, or start a fresh chat.
   */
  private async bootstrapForWorkspace(): Promise<SessionState> {
    const cwd = getWorkspaceCwd();
    const plan = planRestore(
      this.store.getOpenTabs(cwd),
      (id) => {
        const s = this.store.get(id);
        return !!s && sameCwd(s.cwd, cwd);
      },
      this.store.findResumeTarget(cwd)?.localId
    );
    if (!plan.ids.length) {
      return this.createSession();
    }
    this.log.info(
      `Restoring ${plan.ids.length} session tab(s) for workspace (active ${plan.active ?? plan.ids[0]})`
    );
    // Register every tab synchronously (strip order), then activate the saved
    // one; agent processes connect in parallel.
    this.restoringTabs = true;
    let opened: Array<Promise<SessionState>>;
    try {
      opened = plan.ids.map((id) => {
        const stored = this.store.get(id)!;
        this.log.info(`Restoring session ${id} (${stored.messages?.length ?? 0} messages)`);
        return this.openStored(stored, true);
      });
    } finally {
      this.restoringTabs = false;
    }
    const activeId = plan.active ?? plan.ids[0];
    this.setActive(activeId);
    const activeIdx = Math.max(0, plan.ids.indexOf(activeId));
    for (const [i, p] of opened.entries()) {
      if (i !== activeIdx) {
        p.catch((err) => this.log.warn('Restoring session tab failed', plan.ids[i], err));
      }
    }
    return opened[activeIdx];
  }

  /** Store the open tabs + active tab of this folder right away (#51). */
  private persistOpenTabs(): void {
    if (this.restoringTabs) {
      return;
    }
    const cwd = getWorkspaceCwd();
    const ids = [...this.sessions.values()].filter((s) => sameCwd(s.cwd, cwd)).map((s) => s.localId);
    void this.store
      .setOpenTabs(cwd, openTabsRecord(ids, this.activeLocalId, Date.now()))
      .catch((err) => this.log.warn('Saving open tabs failed', err));
  }

  /** History entries for the current project (webview / QuickPick). */
  listHistoryForWorkspace(limit = 40): Array<{
    localId: string;
    title: string;
    preview?: string;
    updatedAt: number;
    messageCount: number;
    mode: string;
    model?: string;
    isOpen: boolean;
    isActive: boolean;
  }> {
    const cwd = getWorkspaceCwd();
    return this.store
      .listMetaForCwd(cwd)
      .slice(0, limit)
      .map((m) => ({
        localId: m.localId,
        title: m.title || 'Chat',
        preview: m.preview,
        updatedAt: m.updatedAt,
        messageCount: m.messageCount,
        mode: m.mode,
        model: m.model,
        isOpen: this.sessions.has(m.localId),
        isActive: this.activeLocalId === m.localId,
      }));
  }

  /** CLI usable again → drop stale start errors (#41). Returns reset count. */
  clearStaleCliErrors(): number {
    const n = clearStaleStartErrors(this.sessions.values());
    if (n > 0) {
      this.log.info(`CLI ready again — cleared start error on ${n} session(s)`);
      for (const s of this.sessions.values()) {
        this.emitChange(s.localId);
      }
    }
    return n;
  }

  async createSession(options?: { mode?: AgentMode }): Promise<SessionState> {
    const cfg = getConfig();
    // Optimistic start mode before the CLI version is known (#38);
    // corrected by applyCliStartMode() right after connect().
    let mode: AgentMode = resolveInitialMode({
      requestedMode: options?.mode,
      defaultMode: cfg.defaultMode,
      cliPermissionMode: cfg.cliPermissionMode,
      alwaysApprove: cfg.alwaysApprove,
    }).mode;
    const localId = newLocalId();
    const state: SessionState = {
      localId,
      title: 'New chat',
      mode,
      cwd: getWorkspaceCwd(),
      createdAt: Date.now(),
      updatedAt: Date.now(),
      messages: [],
      toolCalls: [],
      availableCommands: [...LOCAL_SLASH_COMMANDS],
      busy: false,
      status: 'connecting',
      contextItems: [],
      agentContext: 'new',
      promptQueue: [],
    };
    this.sessions.set(localId, state);
    this.activeLocalId = localId;
    // Persist eagerly so a new (even empty) tab survives a host restart (#51)
    void this.store.setLastActiveLocalId(state.cwd, localId);
    void this.persistNow(state);
    this.persistOpenTabs();
    this.emit('sessionCreated', state);
    this.emitChange(localId);

    try {
      const preferredModel = cfg.defaultModel?.trim() || undefined;
      state.model = preferredModel;
      const client = this.spawnClient(localId);
      await client.connect({ model: preferredModel, trustFolder: this.wantsGrokTrust() });
      // #38: cliPermissionMode=plan really starts in plan on CLI ≥ 1.0.65
      mode = this.applyCliStartMode(state, client, options?.mode);
      const res = await client.newSession({ cwd: state.cwd });
      state.agentSessionId = res.sessionId;
      state.modes = res.modes ?? undefined;
      // session/new carries current configOptions (including effort).
      // model_changed may already have seeded them during the await —
      // never replace that seed with an empty payload.
      const fromNew = normalizeConfigOptions(res.configOptions);
      state.configOptions = retainConfigOptions(state.configOptions, fromNew);
      const fromAgent = findModelConfigOption(state.configOptions);
      if (fromAgent?.currentValue && typeof fromAgent.currentValue === 'string') {
        state.model = fromAgent.currentValue;
      }
      state.status = 'ready';
      this.pushPermissionRuleWarnings(state, res);
      // Paint chips before mode/model awaits so the header does not wait
      // for a later update or a resume.
      this.emitChange(localId);

      await this.applyModePreference(state, client, mode);

      if (preferredModel && state.configOptions?.length) {
        await this.trySetModel(state, client, preferredModel);
      }
      state.configOptions = retainConfigOptions(
        fromNew ?? state.configOptions,
        state.configOptions
      );

      await this.persistNow(state);
      state.modelSettled = true;
      this.log.info(
        `Session ${localId} ready (agentSessionId=${state.agentSessionId}, processes=${this.clients.size})`
      );
      this.log.info(
        'Session config at start',
        (state.configOptions ?? [])
          .map((o) => `${o.id}=${String(o.currentValue ?? '')}`)
          .join(', ') || '(none)'
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      state.status = 'error';
      state.lastError = message;
      this.pushSystem(state, formatCliError(message));
      this.log.error('createSession failed', message);
      await this.teardownClient(localId);
    }

    this.emitChange(localId);
    return state;
  }

  async resumeFromStore(localId: string): Promise<SessionState | undefined> {
    const stored = this.store.get(localId);
    if (!stored) {
      return undefined;
    }
    return this.openStored(stored, true);
  }

  async openHistoryPicker(): Promise<SessionState | undefined> {
    const cwd = getWorkspaceCwd();
    const forProject = this.store.listMetaForCwd(cwd);
    const others = this.store
      .listMeta()
      .filter((m) => !sameCwd(m.cwd, cwd))
      .slice(0, 20);

    if (forProject.length === 0 && others.length === 0) {
      void vscode.window.showInformationMessage(
        'No saved Grok Build sessions for this project yet. Chats are saved automatically when you talk to Grok.'
      );
      return undefined;
    }

    type HistItem = vscode.QuickPickItem & { localId?: string };
    const items: HistItem[] = [];

    if (forProject.length > 0) {
      items.push({
        label: 'This project',
        kind: vscode.QuickPickItemKind.Separator,
      });
      for (const m of forProject) {
        const open = this.sessions.has(m.localId);
        items.push({
          label: (open ? '$(comment-discussion) ' : '') + (m.title || 'Chat'),
          description: new Date(m.updatedAt).toLocaleString(),
          detail: [
            m.preview || `${m.messageCount} messages`,
            m.mode,
            m.model,
            open ? 'open' : undefined,
          ]
            .filter(Boolean)
            .join(' · '),
          localId: m.localId,
        });
      }
    }

    if (others.length > 0) {
      items.push({
        label: 'Other folders',
        kind: vscode.QuickPickItemKind.Separator,
      });
      for (const m of others) {
        items.push({
          label: m.title || 'Chat',
          description: new Date(m.updatedAt).toLocaleString(),
          detail: `${m.preview || m.messageCount + ' messages'} · ${m.cwd}`,
          localId: m.localId,
        });
      }
    }

    const picked = await vscode.window.showQuickPick(items, {
      placeHolder: 'Continue a previous chat (saved per project folder)',
      matchOnDescription: true,
      matchOnDetail: true,
    });
    if (!picked?.localId) {
      return undefined;
    }
    return this.resumeFromStore(picked.localId);
  }

  private async openStored(
    stored: StoredSession,
    tryAgentResume: boolean
  ): Promise<SessionState> {
    const existing = this.sessions.get(stored.localId);
    if (existing) {
      this.setActive(existing.localId);
      return existing;
    }

    const hasLocalHistory = (stored.messages?.length ?? 0) > 0;
    const state: SessionState = {
      localId: stored.localId,
      agentSessionId: stored.agentSessionId,
      title: stored.title,
      mode: stored.mode,
      model: stored.model,
      cwd: stored.cwd,
      createdAt: stored.createdAt,
      updatedAt: stored.updatedAt,
      messages: stored.messages.filter((m) => m.id !== BACKGROUND_NOTICE_ID),
      toolCalls: stored.toolCalls,
      plan: stored.plan,
      usage: stored.usage,
      availableCommands: [...LOCAL_SLASH_COMMANDS],
      busy: false,
      status: 'connecting',
      contextItems: [],
      agentContext: hasLocalHistory ? 'local-only' : 'new',
      promptQueue: [],
    };
    // Show saved messages immediately (before CLI connects) — Claude Code style
    this.sessions.set(state.localId, state);
    this.activeLocalId = state.localId;
    void this.store.setLastActiveLocalId(state.cwd, state.localId);
    this.persistOpenTabs();
    this.emit('sessionCreated', state);
    this.emitChange(state.localId);

    try {
      const preferredModel =
        stored.model || getConfig().defaultModel?.trim() || undefined;
      state.model = preferredModel;
      const client = this.spawnClient(state.localId);
      await client.connect({ model: preferredModel, trustFolder: this.wantsGrokTrust() });
      this.applyCliStartMode(state, client, stored.mode);
      if (tryAgentResume && stored.agentSessionId) {
        try {
          const res = await client.resumeSession(stored.agentSessionId, {
            cwd: state.cwd,
          });
          state.modes = res.modes ?? undefined;
          state.configOptions = retainConfigOptions(state.configOptions, normalizeConfigOptions(res.configOptions));
          state.status = 'ready';
          state.modelSettled = true;
          state.agentContext = 'resumed';
          state.seedHistoryOnNextPrompt = false;
          this.pushSystem(
            state,
            '**Session resumed** — the agent has the previous conversation.'
          );
          this.pushPermissionRuleWarnings(state, res);
        } catch (err) {
          this.log.warn('Agent resume failed, creating new agent session', err);
          const res = await client.newSession({ cwd: state.cwd });
          state.agentSessionId = res.sessionId;
          state.modes = res.modes ?? undefined;
          state.configOptions = retainConfigOptions(state.configOptions, normalizeConfigOptions(res.configOptions));
          state.status = 'ready';
          state.modelSettled = true;
          if (hasLocalHistory) {
            state.agentContext = 'local-only';
            this.pushSystem(
              state,
              '**Local history loaded** — the agent starts cold and does not know the chat yet. ' +
                'Use “Load history into context” to pass the transcript on the next message.'
            );
            void this.promptSeedHistory(state);
          } else {
            state.agentContext = 'new';
          }
          this.pushPermissionRuleWarnings(state, res);
        }
      } else {
        const res = await client.newSession({ cwd: state.cwd });
        state.agentSessionId = res.sessionId;
        state.modes = res.modes ?? undefined;
        state.configOptions = retainConfigOptions(state.configOptions, normalizeConfigOptions(res.configOptions));
        state.status = 'ready';
        state.modelSettled = true;
        if (hasLocalHistory) {
          state.agentContext = 'local-only';
          this.pushSystem(
            state,
            '**Local history loaded** — no agent session to resume. ' +
              'The agent starts cold. Optionally load history into context.'
          );
          void this.promptSeedHistory(state);
        } else {
          state.agentContext = 'new';
        }
        this.pushPermissionRuleWarnings(state, res);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      state.status = 'error';
      state.lastError = message;
      this.pushSystem(state, formatCliError(message));
      await this.teardownClient(state.localId);
    }

    this.schedulePersist(state);
    this.emitChange(state.localId);
    return state;
  }

  /**
   * Ask the user whether to inject local transcript into the cold agent.
   */
  private async promptSeedHistory(state: SessionState): Promise<void> {
    const action = await vscode.window.showInformationMessage(
      'Chat history is visible in the UI, but the agent starts without memory. Load history into agent context?',
      'Load history into context',
      'Continue without context'
    );
    if (action === 'Load history into context') {
      this.enableHistorySeed(state.localId);
    } else if (action === 'Continue without context') {
      state.seedHistoryOnNextPrompt = false;
      this.pushSystem(
        state,
        'Continuing without context — the agent will not know earlier messages until you restate them.'
      );
      this.emitChange(state.localId);
    }
  }

  /** Mark session so the next user message includes a local transcript for the agent. */
  enableHistorySeed(localId: string): void {
    const state = this.sessions.get(localId);
    if (!state) {
      return;
    }
    if (state.agentContext === 'resumed' || state.agentContext === 'seeded') {
      this.pushSystem(
        state,
        state.agentContext === 'resumed'
          ? 'Agent session already resumed — extra context is not needed.'
          : 'History was already loaded into context.'
      );
      this.emitChange(localId);
      return;
    }
    const usable = (state.messages || []).filter(
      (m) =>
        (m.role === 'user' || m.role === 'agent') &&
        String(m.content || '').trim()
    );
    if (usable.length === 0) {
      this.pushSystem(state, 'No chat text available to load.');
      this.emitChange(localId);
      return;
    }
    state.seedHistoryOnNextPrompt = true;
    state.agentContext = 'local-only';
    state.contextNoticeDismissed = false;
    this.pushSystem(
      state,
      '**History will load into agent context with the next message.** ' +
        'Keep chatting — prior user/Grok messages are sent as background.'
    );
    this.emitChange(localId);
  }

  dismissHistoryBanner(localId: string): void {
    const state = this.sessions.get(localId);
    if (!state) {
      return;
    }
    if (state.seedHistoryOnNextPrompt) {
      state.seedHistoryOnNextPrompt = false;
      this.pushSystem(state, 'Context load cancelled.');
    }
    state.contextNoticeDismissed = true;
    this.emitChange(localId);
  }

  async closeSession(localId: string): Promise<void> {
    const state = this.sessions.get(localId);
    if (!state) {
      return;
    }
    const client = this.clients.get(localId);
    if (client && state.agentSessionId) {
      try {
        await client.closeSession(state.agentSessionId);
      } catch {
        /* ignore */
      }
    }
    await this.persistNow(state);
    await this.teardownClient(localId);
    this.sessions.delete(localId);
    this.dropFollowUp(localId);
    this.editController.clearSession(localId);
    if (this.activeLocalId === localId) {
      const remaining = this.listSessions();
      this.activeLocalId = remaining[0]?.localId ?? null;
    }
    this.cancelPersist(localId);
    this.persistOpenTabs();
    this.emit('sessionClosed', localId);
    this.log.info(`Session closed ${localId} (processes=${this.clients.size})`);
  }

  /**
   * Handle extension-local slash commands. Returns true if fully handled
   * (do not send to agent). Returns false to forward as normal prompt
   * (including agent slash commands like `/web …`).
   */
  async tryHandleLocalSlash(
    localId: string,
    text: string
  ): Promise<'handled' | 'forward'> {
    const trimmed = text.trim();
    if (!trimmed.startsWith('/')) {
      return 'forward';
    }
    const match = /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
    if (!match) {
      return 'forward';
    }
    const name = match[1].toLowerCase();
    const arg = (match[2] ?? '').trim();
    const state = this.sessions.get(localId);
    if (!state) {
      return 'forward';
    }

    switch (name) {
      case 'help': {
        const lines = (state.availableCommands ?? LOCAL_SLASH_COMMANDS).map(
          (c) => {
            const hint = c.input?.hint ? ` ‹${c.input.hint}›` : '';
            return `\`/${c.name}${hint}\` — ${c.description}`;
          }
        );
        this.pushSystem(
          state,
          `**Slash commands**\n\n${lines.join('\n')}\n\nType \`/\` in the input to pick a command.`
        );
        this.emitChange(localId);
        return 'handled';
      }
      case 'plan':
        await this.setMode(localId, 'plan');
        this.pushSystem(state, 'Mode set to **Plan**.');
        this.emitChange(localId);
        return 'handled';
      case 'execute':
      case 'agent':
      case 'code':
        await this.setMode(localId, 'execute');
        this.pushSystem(state, 'Mode set to **Execute**.');
        this.emitChange(localId);
        return 'handled';
      case 'model':
        await this.selectModel(localId);
        return 'handled';
      case 'context':
        // UI opens picker via webview message
        this.emit('requestContextPicker', localId);
        return 'handled';
      case 'clear':
        state.messages = [];
        state.toolCalls = [];
        state.plan = undefined;
        this.pushSystem(state, 'Local transcript cleared.');
        this.schedulePersist(state);
        this.emitChange(localId);
        return 'handled';
      case 'new':
        await this.createSession({ mode: state.mode });
        return 'handled';
      default:
        // Unknown or agent-defined command → send to CLI as prompt
        void arg;
        return 'forward';
    }
  }

  /**
   * Queue a follow-up while this session is busy. When it is idle, send it
   * immediately (the turn ended between the keypress and this message).
   * Does not call into a second concurrent `session/prompt`.
   */
  async enqueueFollowUp(
    localId: string,
    text: string,
    extras?: { images?: QueuedImage[] }
  ): Promise<void> {
    const state = this.sessions.get(localId);
    if (!state) {
      throw new Error('Session not found');
    }
    const images = coerceQueuedImages(extras?.images);
    const gate = this.followUpGate(state);
    if (!gate.busy && !state.busy) {
      await this.sendPrompt(localId, text, { images });
      return;
    }
    const chips = this.takeContextChips(state);
    let prompt: QueuedPrompt;
    try {
      prompt = gate.enqueue(text, images);
    } catch (err) {
      if (chips.length) {
        state.contextItems = [...chips, ...state.contextItems];
      }
      throw err;
    }
    this.rememberContext(state.localId, prompt.id, chips);
    this.syncQueue(state);
    this.emitChange(localId);
  }

  updateFollowUp(localId: string, id: string, text: string): void {
    const state = this.sessions.get(localId);
    if (!state || !id) {
      return;
    }
    const gate = this.followUpGate(state);
    if (gate.update(id, text) === 'missing') {
      return;
    }
    this.syncQueue(state);
    this.emitChange(localId);
  }

  removeFollowUp(localId: string, id: string): void {
    const state = this.sessions.get(localId);
    if (!state || !id) {
      return;
    }
    const gate = this.followUpGate(state);
    if (!gate.remove(id)) {
      return;
    }
    this.queuedContext.get(localId)?.delete(id);
    this.syncQueue(state);
    this.emitChange(localId);
  }

  /**
   * A queue row is open in the editor. Drain skips it so the turn ending
   * does not send a half-edited prompt (CLI `hold_edit`, client-side).
   */
  setFollowUpHold(localId: string, id: string, held: boolean): void {
    const state = this.sessions.get(localId);
    if (!state || !id) {
      return;
    }
    const gate = this.followUpGate(state);
    if (!gate.hold(id, held)) {
      return;
    }
    this.syncQueue(state);
    this.emitChange(localId);
    if (!held) {
      this.drainFollowUps(state);
    }
  }

  /**
   * Stop the current turn and send `id`, or the composer draft, or the top
   * queued row. Idle sessions just send. Does not start a second prompt
   * until the in-flight turn releases the gate.
   */
  sendFollowUpNow(
    localId: string,
    opts?: { text?: string; images?: QueuedImage[]; id?: string }
  ): void {
    const state = this.sessions.get(localId);
    if (!state) {
      throw new Error('Session not found');
    }
    const gate = this.followUpGate(state);
    const decision = gate.armSendNow({
      text: opts?.text ?? '',
      images: coerceQueuedImages(opts?.images),
      id: opts?.id,
    });
    if (decision.action === 'ignore') {
      return;
    }
    if (decision.origin === 'draft') {
      this.rememberContext(state.localId, decision.prompt.id, this.takeContextChips(state));
    }
    this.syncQueue(state);
    this.emitChange(localId);
    if (decision.action === 'send') {
      this.launchFollowUp(state, decision.prompt, { allowReconnect: true });
      return;
    }
    if (decision.action === 'queued') {
      return;
    }
    // Send-now cancels the running turn, then that prompt is next.
    // This is not a user Stop: the queue still drains.
    this.requestCancel(state.localId, false);
  }

  private followUpGate(state: SessionState): FollowUpGate {
    let gate = this.followUps.get(state.localId);
    if (!gate) {
      gate = new FollowUpGate();
      this.followUps.set(state.localId, gate);
    }
    return gate;
  }

  private syncQueue(state: SessionState): void {
    state.promptQueue = this.followUpGate(state).snapshot();
  }

  private rememberContext(localId: string, promptId: string, chips: ContextItem[]): void {
    if (!chips.length) {
      return;
    }
    let bag = this.queuedContext.get(localId);
    if (!bag) {
      bag = new Map();
      this.queuedContext.set(localId, bag);
    }
    bag.set(promptId, chips);
  }

  private takeContextChips(state: SessionState): ContextItem[] {
    if (!state.contextItems.length) {
      return [];
    }
    return state.contextItems.splice(0, state.contextItems.length);
  }

  private attachQueuedContext(state: SessionState, promptId: string): void {
    const bag = this.queuedContext.get(state.localId);
    const chips = bag?.get(promptId);
    bag?.delete(promptId);
    if (!chips?.length) {
      return;
    }
    const have = new Set(state.contextItems.map((c) => c.id));
    state.contextItems = [
      ...chips.filter((c) => !have.has(c.id)),
      ...state.contextItems,
    ];
  }

  private canDeliver(state: SessionState): boolean {
    if (state.status !== 'ready') {
      return false;
    }
    return !!this.clients.get(state.localId)?.isConnected;
  }

  /** Send a prompt the gate already removed. `allowReconnect` is for an explicit send now. */
  private launchFollowUp(
    state: SessionState,
    next: QueuedPrompt,
    opts?: { allowReconnect?: boolean }
  ): void {
    const gate = this.followUpGate(state);
    if (!opts?.allowReconnect && !this.canDeliver(state)) {
      gate.unshift(next);
      this.syncQueue(state);
      this.emitChange(state.localId);
      return;
    }
    void this.sendPrompt(state.localId, next.text, {
      images: next.images,
      queuedId: next.id,
    }).catch((err) => {
      const message = err instanceof Error ? err.message : String(err);
      // Rejected only when the turn never reached the agent (busy, not ready).
      // A prompt the agent actually ran resolves, including turn errors.
      gate.unshift(next);
      this.syncQueue(state);
      this.emitChange(state.localId);
      this.log.error('Queued follow-up failed', message);
    });
  }

  /** Run the next unheld follow-up when nothing is in flight (slash finished, edit closed). */
  private drainFollowUps(state: SessionState): void {
    const gate = this.followUpGate(state);
    if (gate.busy || state.busy) {
      return;
    }
    const next = gate.takeIfIdle();
    this.syncQueue(state);
    this.emitChange(state.localId);
    if (next) {
      this.launchFollowUp(state, next);
    }
  }

  private finishTurn(
    state: SessionState,
    dispatched: boolean,
    disposition: QueueDisposition = 'continue'
  ): void {
    const gate = this.followUpGate(state);
    const next = settleTurn(gate, dispatched, disposition);
    state.busy = false;
    state.updatedAt = Date.now();
    this.clearPendingPermissions(state.localId);
    this.syncQueue(state);
    void vscode.commands.executeCommand('setContext', 'grokBuild.isBusy', false);
    void this.persistNow(state);
    this.emitChange(state.localId);
    if (!next) {
      return;
    }
    if (!this.canDeliver(state)) {
      gate.unshift(next);
      this.syncQueue(state);
      this.emitChange(state.localId);
      return;
    }
    this.launchFollowUp(state, next);
  }

  private dropFollowUp(localId: string): void {
    this.followUps.delete(localId);
    this.queuedContext.delete(localId);
    this.userStops.delete(localId);
  }

  async sendPrompt(
    localId: string,
    text: string,
    extras?: { images?: QueuedImage[]; queuedId?: string }
  ): Promise<void> {
    const state = this.sessions.get(localId);
    if (!state) {
      throw new Error('Session not found');
    }
    const gate = this.followUpGate(state);
    // Second concurrent prompt is rejected. Follow-ups must be queued
    // (enqueueFollowUp) and are delivered only after this lock is released.
    if (gate.busy || state.busy) {
      throw new Error(BUSY_ERROR);
    }

    // Local slash commands (help, plan, clear, …). A queued slash arrives
    // here only once the previous turn has released the lock.
    if (
      (!extras?.images || extras.images.length === 0) &&
      text.trim().startsWith('/')
    ) {
      const result = await this.tryHandleLocalSlash(localId, text);
      if (result === 'handled') {
        this.drainFollowUps(state);
        return;
      }
    }

    let dispatched = false;
    let claimed = false;
    let stopReason: string | undefined;
    let cancellationCategory: string | undefined;
    try {
      gate.claimTurn();
      claimed = true;
      state.busy = true;
      void vscode.commands.executeCommand('setContext', 'grokBuild.isBusy', true);
      this.emitChange(localId);

      if (extras?.queuedId) {
        this.attachQueuedContext(state, extras.queuedId);
      }

    if (state.status !== 'ready' || !state.agentSessionId) {
      if (state.status === 'error' || state.status === 'idle') {
        await this.reconnect(state);
      }
      if (state.status !== 'ready' || !state.agentSessionId) {
        throw new Error(state.lastError ?? 'Session is not ready — is the Grok CLI installed?');
      }
    }

    const client = this.clients.get(localId);
    if (!client?.isConnected) {
      await this.reconnect(state);
    }
    const live = this.clients.get(localId);
    if (!live?.isConnected || !state.agentSessionId) {
      throw new Error(state.lastError ?? 'Agent process is not connected');
    }

    await this.attachMentionedRanges(state, text);

    const blocks: ContentBlock[] = [];
    // Inject restored local transcript so a cold agent can continue the chat
    if (state.seedHistoryOnNextPrompt) {
      const transcript = buildHistorySeedTranscript(state.messages);
      if (transcript) {
        blocks.push({ type: 'text', text: transcript });
        state.seedHistoryOnNextPrompt = false;
        state.agentContext = 'seeded';
        this.pushSystem(
          state,
          '**History loaded into agent context** — prior messages are attached as background for your request.'
        );
      } else {
        state.seedHistoryOnNextPrompt = false;
      }
    }
    const auto = await this.contextCollector.collectAutoContext();
    for (const item of [...state.contextItems, ...auto]) {
      const block = this.contextItemToBlock(item);
      if (block) {
        blocks.push(block);
      }
    }
    for (const img of extras?.images ?? []) {
      blocks.push({
        type: 'image',
        mimeType: img.mimeType,
        data: img.data,
      });
    }
    // Ground model identity: free-form self-report often invents wrong names
    // (e.g. "grok-code" / "composer only for subagents"). CLI -m sets inference;
    // this block forces an honest answer when asked "which model?".
    const modelMeta = sessionModelContextBlock(
      state.model || getConfig().defaultModel
    );
    if (modelMeta) {
      blocks.push({ type: 'text', text: modelMeta });
    }
    blocks.push({ type: 'text', text });

    // Visible @-refs in the chat bubble (context was silent before)
    const attached = [...state.contextItems].map((c) => {
      let relativePath: string | undefined;
      if (c.path) {
        try {
          relativePath = vscode.workspace
            .asRelativePath(c.path, false)
            .replace(/\\/g, '/');
        } catch {
          relativePath = undefined;
        }
      }
      return {
        kind: c.kind,
        label: c.label,
        path: c.path,
        relativePath,
        startLine: c.startLine,
        endLine: c.endLine,
      };
    });
    const displayText = formatUserMessageWithAttachments(text, attached);

    const userMsg: ChatMessage = {
      id: newMsgId('user'),
      role: 'user',
      content: displayText,
      timestamp: Date.now(),
      images: extras?.images?.map((i) => ({
        mimeType: i.mimeType,
        dataUrl: `data:${i.mimeType};base64,${i.data}`,
      })),
      attachments: attached.length ? attached : undefined,
    };
    state.messages.push(userMsg);
    if (state.title === 'New chat' && text.trim()) {
      state.title = text.trim().slice(0, 60) + (text.length > 60 ? '…' : '');
    }
    state.contextItems = [];
    state.updatedAt = Date.now();
    // Eager: the prompt and the new title survive a host restart mid-turn (#51)
    void this.persistNow(state);
    this.emitChange(localId);

    const agentMsg: ChatMessage = {
      id: newMsgId('agent'),
      role: 'agent',
      content: '',
      timestamp: Date.now(),
      streaming: true,
    };
    state.messages.push(agentMsg);
    this.emitChange(localId);

    dispatched = true;
    try {
      const result = await live.prompt(state.agentSessionId, blocks);
      agentMsg.streaming = false;
      agentMsg.timestamp = Date.now();
      // Strip trailing decorative rules / blank lines (UI “ruled paper” leftovers)
      if (agentMsg.content) {
        agentMsg.content = stripTrailingDecorations(agentMsg.content);
      }
      // Drop empty agent placeholder if nothing was said
      if (!agentMsg.content?.trim()) {
        state.messages = state.messages.filter((m) => m.id !== agentMsg.id);
      }
      // A thought stays streaming until the turn ends. Mark it cancelled
      // before clearing streaming, or the indicator renders as success.
      if (result.stopReason === 'cancelled') {
        cancelStreamingThoughts(state.messages);
      }
      // Finalize thoughts (stop “streaming” so they collapse cleanly)
      for (const m of state.messages) {
        if (m.role === 'thought') {
          m.streaming = false;
        }
      }
      // Remove empty thoughts
      state.messages = state.messages.filter(
        (m) => !(m.role === 'thought' && !m.content?.trim())
      );
      const outcome = classifyTurnEnd(result);
      stopReason = typeof result?.stopReason === 'string' ? result.stopReason : undefined;
      const category =
        result?._meta?.cancellationCategory ?? result?._meta?.['x.ai/cancellationCategory'];
      cancellationCategory = typeof category === 'string' ? category : undefined;
      const agentSpoke = state.messages.some((m) => m.id === agentMsg.id);
      const notice = turnEndNotice(outcome, agentSpoke, vscode.env.language);
      if (notice) {
        this.pushSystem(state, notice);
      }
      // CLI ≥ 1.0.50 marks open calls cancelled; if that update never arrives,
      // a cancelled turn still closes pending / in_progress rows (#29).
      if (result.stopReason === 'cancelled') {
        cancelOpenToolCalls(state.toolCalls);
      }
      this.applyBackgroundNotice(state, live.listRunningCommands(), true);
      if (outcome.kind === 'hook_stopped' || outcome.kind === 'hook_denied') {
        this.log.info(
          outcome.kind === 'hook_denied' ? 'Prompt blocked by failed hook' : 'Turn stopped by hook',
          outcome.hookName ?? '?',
          outcome.reason ?? ''
        );
      }
      this.applyObservedUsage(state, usageFromPromptMeta(result?._meta));
      this.log.info('Prompt finished', localId, result.stopReason);
    } catch (err) {
      agentMsg.streaming = false;
      agentMsg.timestamp = Date.now();
      const message = err instanceof Error ? err.message : String(err);
      if (!agentMsg.content) {
        agentMsg.content = `Error: ${message}`;
      } else {
        this.pushSystem(state, `Turn error: ${message}`);
      }
      this.log.error('prompt failed', message);
    }
    } finally {
      if (claimed) {
        const userStopped = this.userStops.delete(localId);
        this.finishTurn(
          state,
          dispatched,
          queueDisposition({ stopReason, cancellationCategory, userStopped })
        );
      }
    }
  }

  cancel(localId?: string): void {
    this.requestCancel(localId, true);
  }

  /** `userStop` keeps the queue without auto-sending. Send-now passes false. */
  private requestCancel(localId: string | undefined, userStop: boolean): void {
    const state = localId ? this.sessions.get(localId) : this.getActive();
    if (!state?.agentSessionId || !state.busy) {
      return;
    }
    if (userStop) {
      this.userStops.add(state.localId);
    } else {
      this.userStops.delete(state.localId);
    }
    // Mark before the processes die. A killed command can report `failed`
    // before the prompt returns, and `cancelled` must stick (#29).
    // client.cancel() kills and releases this session's terminals, then
    // sends session/cancel.
    const toolsChanged = cancelOpenToolCalls(state.toolCalls) > 0;
    const thoughtsChanged = cancelStreamingThoughts(state.messages) > 0;
    this.clients.get(state.localId)?.cancel(state.agentSessionId);
    if (toolsChanged || thoughtsChanged) {
      this.emitChange(state.localId);
      this.schedulePersist(state);
    }
  }

  async setMode(localId: string, mode: AgentMode): Promise<void> {
    const state = this.sessions.get(localId);
    if (!state) {
      return;
    }
    state.mode = mode;
    const client = this.clients.get(localId);
    if (client && state.agentSessionId && state.modes) {
      const match = this.resolveModeId(state, mode);
      if (match) {
        try {
          await client.setMode(state.agentSessionId, match);
        } catch (err) {
          this.log.warn('setMode failed', err);
        }
      }
    }
    this.emitChange(localId);
    this.schedulePersist(state);
  }

  async togglePlanMode(localId?: string): Promise<AgentMode> {
    const state = localId
      ? this.sessions.get(localId)
      : this.getActive();
    if (!state) {
      throw new Error('No active session');
    }
    const next: AgentMode = state.mode === 'plan' ? 'execute' : 'plan';
    await this.setMode(state.localId, next);
    return next;
  }

  addContext(localId: string, item: ContextItem): void {
    const state = this.sessions.get(localId);
    if (!state) {
      return;
    }
    state.contextItems = state.contextItems.filter(
      (c) =>
        !(c.kind === item.kind && c.path === item.path && c.label === item.label)
    );
    state.contextItems.push(item);
    this.emitChange(localId);
  }

  removeContext(localId: string, itemId: string): void {
    const state = this.sessions.get(localId);
    if (!state) {
      return;
    }
    state.contextItems = state.contextItems.filter((c) => c.id !== itemId);
    this.emitChange(localId);
  }

  /** Model choices for the webview bottom picker (no VS Code QuickPick). */
  getModelChoicesForUi(localId?: string): Array<{
    value: string;
    label: string;
    description?: string;
    selected?: boolean;
  }> {
    const state = localId
      ? this.sessions.get(localId)
      : this.getActive();
    if (!state) {
      return buildModelChoices(
        {
          model: getConfig().defaultModel,
          configOptions: undefined,
        } as SessionState,
        undefined
      ).map((c) => ({
        value: c.value,
        label: c.label.replace(/^\$\(check\)\s*/, ''),
        description: c.description,
        selected: c.label.startsWith('$(check)'),
      }));
    }
    const modelOpt = findModelConfigOption(state.configOptions);
    return buildModelChoices(state, modelOpt).map((c) => ({
      value: c.value,
      label: c.label.replace(/^\$\(check\)\s*/, ''),
      description: c.description,
      detail: c.detail,
      selected: c.label.startsWith('$(check)'),
    }));
  }

  getPermissionChoicesForUi(): Array<{
    value: string;
    label: string;
    description?: string;
    selected?: boolean;
  }> {
    const cfg = getConfig();
    return [
      {
        value: 'ask',
        label: 'Ask',
        description: 'Prompt for every tool permission',
        selected: cfg.permissionMode === 'ask' && !cfg.alwaysApprove,
      },
      {
        value: 'allow-once',
        label: 'Allow once',
        description: 'Auto-allow each request once',
        selected: cfg.permissionMode === 'allow-once' && !cfg.alwaysApprove,
      },
      {
        value: 'allow-session',
        label: 'Allow session',
        description: 'Auto-allow for this VS Code session',
        selected: cfg.permissionMode === 'allow-session' && !cfg.alwaysApprove,
      },
      {
        value: 'allow-always',
        label: 'Allow always',
        description: 'No prompts + CLI --always-approve',
        selected: cfg.permissionMode === 'allow-always' || cfg.alwaysApprove,
      },
    ];
  }

  async selectModel(localId?: string): Promise<void> {
    // Command palette fallback still uses QuickPick
    const state = localId
      ? this.sessions.get(localId)
      : this.getActive();
    if (!state) {
      void vscode.window.showWarningMessage('No active Grok session.');
      return;
    }
    const choices = this.getModelChoicesForUi(state.localId);
    const picked = await vscode.window.showQuickPick(
      choices.map((c) => ({
        label: c.selected ? `$(check) ${c.label}` : c.label,
        description: c.value,
        detail: c.description,
        value: c.value,
      })),
      { placeHolder: 'Select Grok model', title: 'Grok Build: Model' }
    );
    if (picked) {
      await this.applyModel(state.localId, picked.value);
    }
  }

  /**
   * Live session override for a non-model ACP config option
   * (`session/set_config_option`). Confirmed by the returned options
   * and later `config_option_update`. Does not rewrite settings.json
   * (that stays the default for new processes, e.g. reasoningEffort).
   */
  async applyConfigOption(
    localId: string,
    configId: string,
    value: string | boolean
  ): Promise<void> {
    const state = this.sessions.get(localId) ?? this.getActive();
    if (!state) {
      void vscode.window.showWarningMessage('No active Grok session.');
      return;
    }
    const opt = state.configOptions?.find((o) => o.id === configId);
    const label = opt?.name || configId;
    if (!state.agentSessionId || state.status !== 'ready') {
      this.pushSystem(
        state,
        `Cannot change **${label}** — session is not ready.`
      );
      this.emitChange(state.localId);
      return;
    }
    const client = this.clients.get(state.localId);
    if (!client?.isConnected) {
      this.pushSystem(state, `Cannot change **${label}** — agent is not connected.`);
      this.emitChange(state.localId);
      return;
    }
    try {
      const res = await client.setConfigOption(
        state.agentSessionId,
        configId,
        value
      );
      if (res?.configOptions) {
        state.configOptions = retainConfigOptions(state.configOptions, normalizeConfigOptions(res.configOptions));
      } else if (opt) {
        opt.currentValue = value;
      }
      const shown =
        typeof value === 'boolean' ? (value ? 'on' : 'off') : String(value);
      this.pushSystem(state, `**${label}** → ${shown}`);
      this.schedulePersist(state);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.log.warn('set_config_option failed', configId, message);
      this.pushSystem(state, `Could not set **${label}**: ${message}`);
    } finally {
      this.emitChange(state.localId);
    }
  }

  async applyModel(localId: string, modelId: string): Promise<void> {
    const state = this.sessions.get(localId) ?? this.getActive();
    if (!state) {
      void vscode.window.showWarningMessage('No active Grok session.');
      return;
    }
    const id = modelId.trim();
    if (!id) {
      return;
    }
    if (state.model === id && state.status === 'ready') {
      this.pushSystem(state, `Model already **${id}**.`);
      this.emitChange(state.localId);
      return;
    }

    const prevStatus = state.status;
    state.status = 'connecting';
    state.lastError = undefined;
    this.pushSystem(state, `Switching model to **${id}**…`);
    this.emitChange(state.localId);

    try {
      await withTimeout(
        this.respawnWithModel(state, id),
        45_000,
        `Model switch timed out after 45s (CLI not responding for \`${id}\`)`
      );
      this.log.info('Model applied via CLI -m --no-leader respawn', id);

      const client = this.clients.get(state.localId);
      const optAfter = findModelConfigOption(state.configOptions);
      if (client?.isConnected && state.agentSessionId) {
        try {
          const res = await client.setConfigOption(
            state.agentSessionId,
            optAfter?.id ?? 'model',
            id
          );
          if (res?.configOptions) {
            state.configOptions = retainConfigOptions(state.configOptions, normalizeConfigOptions(res.configOptions));
          }
        } catch (err) {
          this.log.debug('Post-respawn set_config_option(model) skipped', err);
        }
      }

      state.model = id;
      state.status = 'ready';
      state.modelSettled = true;
      try {
        await vscode.workspace
          .getConfiguration('grokBuild')
          .update('defaultModel', id, vscode.ConfigurationTarget.Global);
      } catch {
        /* ignore */
      }
      const label = formatModelLabel(id);
      this.pushSystem(
        state,
        `**Active session model: ${label}**\n` +
          `Agent restarted with \`grok agent --no-leader -m ${id} stdio\`.\n` +
          `When asked which model you are, use this id — not a free-form product nickname.`
      );
      this.schedulePersist(state);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      state.status = prevStatus === 'ready' ? 'error' : prevStatus;
      state.lastError = message;
      this.pushSystem(state, `Could not switch model: ${message}`);
      void vscode.window.showErrorMessage(`Could not switch model: ${message}`);
      // Best-effort reconnect on previous model
      try {
        if (!this.clients.get(state.localId)?.isConnected) {
          await this.reconnect(state);
        }
      } catch (reErr) {
        this.log.warn('Reconnect after failed model switch failed', reErr);
      }
    } finally {
      if (state.status === 'connecting') {
        state.status = 'ready';
      }
      this.emitChange(state.localId);
    }
  }

  async selectPermissionMode(localId?: string): Promise<void> {
    const choices = this.getPermissionChoicesForUi();
    const picked = await vscode.window.showQuickPick(
      choices.map((c) => ({
        label: c.selected ? `$(check) ${c.label}` : c.label,
        description: c.value,
        detail: c.description,
        value: c.value,
      })),
      {
        title: 'Grok Build: Permission mode',
        placeHolder: `Current: ${permissionModeLabel(getConfig())}`,
      }
    );
    if (picked) {
      await this.applyPermissionMode(localId, picked.value);
    }
  }

  async applyPermissionMode(
    localId: string | undefined,
    value: string
  ): Promise<void> {
    const state = localId
      ? this.sessions.get(localId)
      : this.getActive();
    const cfg = getConfig();
    const mode = value as
      | 'ask'
      | 'allow-once'
      | 'allow-session'
      | 'allow-always';
    if (!['ask', 'allow-once', 'allow-session', 'allow-always'].includes(mode)) {
      return;
    }
    const alwaysApprove = mode === 'allow-always';
    const conf = vscode.workspace.getConfiguration('grokBuild');
    await conf.update('permissionMode', mode, vscode.ConfigurationTarget.Global);
    await conf.update(
      'alwaysApprove',
      alwaysApprove,
      vscode.ConfigurationTarget.Global
    );

    if (state && cfg.alwaysApprove !== alwaysApprove) {
      try {
        const model =
          state.model || getConfig().defaultModel?.trim() || undefined;
        await this.respawnWithModel(state, model ?? '');
      } catch (err) {
        this.log.warn('Respawn after permission change failed', err);
      }
    }
    if (state) {
      const label =
        mode === 'allow-always'
          ? 'Allow always'
          : mode === 'allow-once'
            ? 'Allow once'
            : mode === 'allow-session'
              ? 'Allow session'
              : 'Ask';
      this.pushSystem(state, `Permission mode: **${label}** (\`${mode}\`).`);
      this.emitChange(state.localId);
    }
  }

  /** Tear down ACP process and start a new one with -m, reusing agent session if possible. */
  private async respawnWithModel(
    state: SessionState,
    modelId: string
  ): Promise<void> {
    const wasBusy = state.busy;
    if (wasBusy && state.agentSessionId) {
      this.clients.get(state.localId)?.cancel(state.agentSessionId);
    }
    await this.teardownClient(state.localId);
    state.status = 'connecting';
    this.emitChange(state.localId);

    const client = this.spawnClient(state.localId);
    await client.connect({ model: modelId, trustFolder: this.wantsGrokTrust() });

    // New agent process → new ACP session (model is process-level)
    const res = await client.newSession({ cwd: state.cwd });
    state.agentSessionId = res.sessionId;
    state.modes = res.modes ?? undefined;
    state.configOptions = retainConfigOptions(state.configOptions, normalizeConfigOptions(res.configOptions));
    state.status = 'ready';
    state.modelSettled = true;
    state.lastError = undefined;
    this.pushPermissionRuleWarnings(state, res);

    // Try to also set via config option if now advertised
    const modelOpt = findModelConfigOption(state.configOptions);
    if (modelOpt && state.agentSessionId) {
      try {
        const r = await client.setConfigOption(
          state.agentSessionId,
          modelOpt.id,
          modelId
        );
        if (r?.configOptions) {
          state.configOptions = retainConfigOptions(state.configOptions, normalizeConfigOptions(r.configOptions));
        }
      } catch {
        /* model already applied via -m */
      }
    }
  }

  /** True when new agent processes for the workspace folder get `--trust`. */
  wantsGrokTrust(cwd: string = getWorkspaceCwd()): boolean {
    return this.grokTrustedCwds.has(normalizeCwdKey(cwd));
  }

  /**
   * Grok persisted the grant (trusted_folders.toml): later starts need no
   * flag, and a revocation by the user (deleting the entry) is honoured.
   */
  clearGrokTrustRequest(cwd: string): void {
    this.grokTrustedCwds.delete(normalizeCwdKey(cwd));
  }

  /**
   * "Trust folder" (P1): remember the folder so every new agent process for
   * it starts with top-level `--trust` (Grok persists the grant in
   * `~/.grok/trusted_folders.toml`), then restart the idle agents of that
   * folder so they load the project's hooks, rules, skills and MCP servers.
   * A chat with a conversation resumes its agent session (conversation kept;
   * rules apply to new chats), an empty chat gets a fresh agent session. Busy
   * chats are not interrupted; they pick up trust on their next start.
   * Callers must check VS Code workspace trust first.
   */
  async trustFolderForGrok(cwd: string = getWorkspaceCwd()): Promise<{ restarted: number; busy: number }> {
    this.grokTrustedCwds.add(normalizeCwdKey(cwd));
    let restarted = 0;
    let busy = 0;
    for (const state of [...this.sessions.values()]) {
      if (!sameCwd(state.cwd, cwd)) {
        continue;
      }
      const client = this.clients.get(state.localId);
      if (!client) {
        continue; // not running: the next start uses --trust
      }
      if (state.busy) {
        busy++;
        this.pushSystem(
          state,
          '**Folder trusted for Grok** — this chat is busy; restart it (or reload the window) after the turn to load project hooks, rules and skills.'
        );
        this.emitChange(state.localId);
        continue;
      }
      // Grok reads project rules (AGENTS.md) when an agent session starts;
      // a resumed session keeps its old instructions (hooks do apply, verified
      // on 1.0.67). An empty chat gets a fresh agent session instead.
      const hasConversation = state.messages.some((m) => m.role === 'user');
      if (!hasConversation) {
        state.agentSessionId = undefined;
      }
      await this.teardownClient(state.localId);
      await this.reconnect(state);
      if (state.status === 'ready') {
        restarted++;
        this.pushSystem(
          state,
          hasConversation
            ? '**Folder trusted for Grok** — agent restarted with `--trust` and resumed this conversation. Project hooks and MCP servers are active now; project rules (AGENTS.md) and skills are read when a chat starts, so open a new chat (+) to apply them.'
            : '**Folder trusted for Grok** — agent restarted with `--trust`; project hooks, rules, skills and MCP servers are loaded.'
        );
      } else {
        this.pushSystem(
          state,
          `**Folder trusted for Grok** — agent restart failed: ${state.lastError ?? 'unknown error'}`
        );
      }
      this.schedulePersist(state);
      this.emitChange(state.localId);
    }
    return { restarted, busy };
  }

  async dispose(): Promise<void> {
    // Best effort: on an extension-host restart the main thread may already
    // be gone, which is why tabs and turns are persisted eagerly (#51).
    for (const t of this.persistTimers.values()) {
      clearTimeout(t);
    }
    this.persistTimers.clear();
    this.persistOpenTabs();
    for (const s of this.sessions.values()) {
      await this.persistNow(s);
    }
    for (const localId of [...this.clients.keys()]) {
      await this.teardownClient(localId);
    }
    this.sessions.clear();
    this.followUps.clear();
    this.queuedContext.clear();
  }

  // ─── Process lifecycle ────────────────────────────────────────────────────

  /**
   * Spawn a dedicated `grok agent stdio` process for this UI session.
   */
  private spawnClient(localId: string): AcpClient {
    // Tear down any stale client for this id
    void this.teardownClient(localId);

    let client!: AcpClient;
    client = new AcpClient(
      this.editController,
      (sid, tool, opts, meta) => this.handlePermission(sid, tool, opts, meta),
      (params) => this.handleElicitation(params),
      () => this.onBackgroundTerminalsChanged(localId, client),
      {
        planApproval: (request) => this.handlePlanApproval(request),
        question: (request) => this.handleQuestion(request),
      }
    );

    client.on('sessionUpdate', (n: SessionNotification) => {
      this.onSessionUpdate(localId, n);
    });
    client.on('disconnected', (_code, _signal, detail?: string) => {
      // A replaced client (model switch, restart) must not mark the session
      // of its successor as disconnected.
      if (this.clients.get(localId) !== client) {
        return;
      }
      const state = this.sessions.get(localId);
      if (state && state.status === 'ready') {
        state.status = 'idle';
        // Release the turn lock without auto-sending. The in-flight prompt's
        // finally also settles; settleTurn is a no-op the second time.
        const gate = this.followUps.get(localId);
        if (gate?.busy) {
          settleTurn(gate, false);
        }
        state.busy = false;
        this.syncQueue(state);
        const tail = typeof detail === 'string' ? detail.trim() : '';
        if (tail) {
          // Header status (idle + lastError) shows the same cause as the chat.
          state.lastError = tail;
        }
        this.pushSystem(state, formatDisconnectNotice(tail));
        this.emitChange(localId);
      }
    });
    client.on('modelsUpdate', (update: GrokModelsUpdate) => {
      if (this.clients.get(localId) !== client) {
        return;
      }
      const state = this.sessions.get(localId);
      if (!state) {
        return;
      }
      if (update.availableModels?.length) {
        state.modelCatalog = update.availableModels;
      }
      const previous = state.model;
      const res = applyModelsUpdate(state.configOptions, update);
      if (!res) {
        if (this.fillUsageContextWindow(state)) {
          this.emitChange(localId);
        }
        return;
      }
      const next = res.modelId;
      const stillListed = (update.availableModels ?? []).some((m) => m.modelId === previous);
      if (
        state.modelSettled &&
        previous &&
        next &&
        previous !== next &&
        !stillListed
      ) {
        state.droppedModel = { from: previous, to: next };
      }
      state.configOptions = res.options as SessionConfigOption[];
      if (res.modelId) {
        state.model = res.modelId;
      }
      this.fillUsageContextWindow(state);
      this.emitChange(localId);
    });
    client.on('error', (err: Error) => {
      this.log.error(`ACP client error [${localId}]`, err);
    });

    this.clients.set(localId, client);
    return client;
  }

  private async teardownClient(localId: string): Promise<void> {
    const client = this.clients.get(localId);
    if (!client) {
      return;
    }
    this.clients.delete(localId);
    try {
      await client.disconnect();
    } catch (err) {
      this.log.debug('teardownClient', err);
    }
  }

  private async reconnect(state: SessionState): Promise<void> {
    state.status = 'connecting';
    this.emitChange(state.localId);
    try {
      const model =
        state.model || getConfig().defaultModel?.trim() || undefined;
      const client = this.spawnClient(state.localId);
      await client.connect({ model, trustFolder: this.wantsGrokTrust() });
      if (state.agentSessionId) {
        try {
          const res = await client.resumeSession(state.agentSessionId, {
            cwd: state.cwd,
          });
          state.modes = res.modes ?? undefined;
          state.configOptions = retainConfigOptions(state.configOptions, normalizeConfigOptions(res.configOptions));
          this.pushPermissionRuleWarnings(state, res);
        } catch {
          const res = await client.newSession({ cwd: state.cwd });
          state.agentSessionId = res.sessionId;
          state.modes = res.modes ?? undefined;
          state.configOptions = retainConfigOptions(state.configOptions, normalizeConfigOptions(res.configOptions));
          this.pushPermissionRuleWarnings(state, res);
        }
      } else {
        const res = await client.newSession({ cwd: state.cwd });
        state.agentSessionId = res.sessionId;
        state.modes = res.modes ?? undefined;
        state.configOptions = retainConfigOptions(state.configOptions, normalizeConfigOptions(res.configOptions));
        this.pushPermissionRuleWarnings(state, res);
      }
      state.status = 'ready';
      state.modelSettled = true;
      state.lastError = undefined;
    } catch (err) {
      state.status = 'error';
      state.lastError = err instanceof Error ? err.message : String(err);
      await this.teardownClient(state.localId);
    }
    this.emitChange(state.localId);
  }

  private onSessionUpdate(localId: string, n: SessionNotification): void {
    // Prefer binding by local process owner; fall back to agent session id
    let state = this.sessions.get(localId);
    if (!state || (state.agentSessionId && state.agentSessionId !== n.sessionId)) {
      state = [...this.sessions.values()].find(
        (s) => s.agentSessionId === n.sessionId
      );
    }
    if (!state) {
      this.log.debug('Update for unknown session', n.sessionId);
      return;
    }
    this.applyUpdate(state, n.update);
    // Only chat activity reorders the tab strip (#51 follow-up)
    if (isChatActivityUpdate((n.update as { sessionUpdate?: string } | undefined)?.sessionUpdate)) {
      state.updatedAt = Date.now();
    }
    this.emitChange(state.localId);
  }

  private applyUpdate(state: SessionState, update: SessionUpdate): void {
    const u = update as SessionUpdate & Record<string, unknown>;
    const kind = String(u.sessionUpdate);
    // A catalog drop is explained only by the model_changed that follows it
    // (a config_option_update in between may restate the same model).
    // Any other update means that switch was not announced.
    const pendingDrop = state.droppedModel;
    if (kind !== 'model_changed' && kind !== 'model_switch') {
      state.droppedModel = undefined;
    }

    if (kind === 'agent_message_chunk') {
      const content = u.content as ContentBlock | undefined;
      const text = content?.type === 'text' ? content.text : '';
      let msg = [...state.messages]
        .reverse()
        .find((m) => m.role === 'agent' && m.streaming);
      if (!msg) {
        msg = {
          id: newMsgId('agent'),
          role: 'agent',
          content: '',
          timestamp: Date.now(),
          streaming: true,
        };
        state.messages.push(msg);
      }
      msg.content += text;
      // Keep agent bubble after tools in the timeline (Grok Build order)
      msg.timestamp = Date.now();
      return;
    }

    if (kind === 'user_message_chunk') {
      // We already insert the user message locally in sendPrompt().
      // The agent often echoes the same text via user_message_chunk → would
      // render the question twice. Deduplicate aggressively.
      const content = u.content as ContentBlock | undefined;
      const text = content?.type === 'text' ? content.text : '';
      if (!text) {
        return;
      }
      const trimmed = text.trim();
      const lastUser = [...state.messages]
        .reverse()
        .find((m) => m.role === 'user');

      if (lastUser) {
        const existing = lastUser.content.trim();
        // Same message, chunk append, or prefix/contains → merge or drop
        if (
          !existing ||
          existing === trimmed ||
          existing.includes(trimmed) ||
          trimmed.includes(existing) ||
          state.busy
        ) {
          // Streaming echo: only grow content if agent sends a longer full text
          if (trimmed.length > existing.length && trimmed.startsWith(existing)) {
            lastUser.content = text;
          } else if (!existing) {
            lastUser.content = text;
          }
          return;
        }
      }

      // True history replay (not busy, not a duplicate)
      if (state.busy) {
        return;
      }
      state.messages.push({
        id: newMsgId('user'),
        role: 'user',
        content: text,
        timestamp: Date.now(),
      });
      return;
    }

    if (kind === 'agent_thought_chunk' || kind === 'thought_message_chunk') {
      const content = u.content as ContentBlock | undefined;
      const text = content?.type === 'text' ? content.text : '';
      let msg = [...state.messages]
        .reverse()
        .find((m) => m.role === 'thought' && m.streaming);
      if (!msg) {
        msg = {
          id: newMsgId('thought'),
          role: 'thought',
          content: '',
          timestamp: Date.now(),
          streaming: true,
        };
        state.messages.push(msg);
      }
      msg.content += text;
      msg.timestamp = Date.now();
      return;
    }

    if (kind === 'tool_call') {
      const toolCallId = String(u.toolCallId ?? '');
      const title = String(u.title ?? u.kind ?? 'Tool call');
      const toolKind = (u.kind as ChatToolCall['kind']) ?? 'other';
      const status = (u.status as ChatToolCall['status']) ?? 'pending';
      // Do NOT push a chat bubble per tool — UI renders compact collapsible rows
      // from toolCalls (avoids scroll thrashing).
      const existing = state.toolCalls.find((t) => t.id === toolCallId);
      if (existing) {
        existing.title = title;
        existing.kind = toolKind;
        this.applyToolStatus(existing, status);
        if (u.content) {
          existing.content = u.content as ToolCallContent[];
        }
        if (u.rawInput !== undefined) {
          existing.rawInput = u.rawInput;
        }
      } else {
        const canonical = canonicalToolStatus(status) as ChatToolCall['status'];
        state.toolCalls.push({
          id: toolCallId,
          title,
          kind: toolKind,
          status: canonical,
          content: (u.content as ToolCallContent[]) ?? [],
          locations: u.locations as ChatToolCall['locations'],
          rawInput: u.rawInput,
          startedAt: Date.now(),
          finishedAt: isTerminalToolStatus(canonical) ? Date.now() : undefined,
        });
      }
      return;
    }

    if (kind === 'tool_call_update') {
      const toolCallId = String(u.toolCallId ?? '');
      const existing = state.toolCalls.find((t) => t.id === toolCallId);
      if (existing) {
        if (u.title) {
          existing.title = String(u.title);
        }
        if (u.kind) {
          existing.kind = u.kind as ChatToolCall['kind'];
        }
        if (u.status) {
          this.applyToolStatus(existing, u.status);
        }
        if (u.content) {
          existing.content = u.content as ToolCallContent[];
        }
        if (u.locations) {
          existing.locations = u.locations as ChatToolCall['locations'];
        }
        if (u.rawInput !== undefined) {
          existing.rawInput = u.rawInput;
        }
      }
      return;
    }

    if (kind === 'plan') {
      state.plan = { entries: (u.entries as ChatPlan['entries']) ?? [] };
      return;
    }

    if (kind === 'usage_update' || kind === 'turn_completed' || kind === 'turn_usage') {
      // 1.0.97 does not send usage_update. turn_completed.usage and the
      // prompt result _meta carry the totals; usage_update still applies
      // if a later CLI sends it.
      this.applyObservedUsage(state, usageFromSessionUpdate(u));
      return;
    }

    if (kind === 'current_mode_update' || kind === 'mode_change') {
      const currentModeId = String(u.currentModeId ?? '');
      if (state.modes) {
        state.modes = { ...state.modes, currentModeId };
      }
      const modeName =
        state.modes?.availableModes.find((m) => m.id === currentModeId)?.name ??
        currentModeId;
      if (/plan/i.test(modeName)) {
        state.mode = 'plan';
      } else if (/exec|code|agent/i.test(modeName)) {
        state.mode = 'execute';
      } else {
        state.mode = modeName;
      }
      return;
    }

    if (kind === 'config_option_update') {
      // Empty/partial updates must not clear chips already painted at start.
      const previous = state.model;
      state.configOptions = retainConfigOptions(
        state.configOptions,
        normalizeConfigOptions(u.configOptions)
      );
      const modelOpt = findModelConfigOption(state.configOptions);
      const next =
        modelOpt?.currentValue && typeof modelOpt.currentValue === 'string'
          ? modelOpt.currentValue
          : undefined;
      const ids = (modelOpt?.options ?? []).map((o) => o.value).filter((id) => !!id);
      if (
        state.modelSettled &&
        previous &&
        next &&
        previous !== next &&
        ids.length > 0 &&
        !ids.includes(previous)
      ) {
        // The list dropped the model. `model_changed` explains it; remember
        // the id in case this update already moved `state.model`.
        state.droppedModel = { from: previous, to: next };
      }
      if (next) {
        state.model = next;
      }
      if (!state.droppedModel && pendingDrop && next === pendingDrop.to) {
        state.droppedModel = pendingDrop;
      }
      return;
    }

    if (kind === 'model_changed' || kind === 'model_switch') {
      // Advertised at session start on `_x.ai/session_notification`
      // (often before session/new returns) with the live reasoning_effort.
      // CLI 1.0.90 also sends `model_changed` when the selected model is
      // removed and the session is switched. `model_switch` is only the
      // initial set. A cold start after a CLI upgrade sends neither;
      // configOptions from session/new stay authoritative.
      const dropped = state.droppedModel;
      const announced = String(u.model_id ?? u.modelId ?? '').trim();
      const previous =
        dropped && announced && dropped.to === announced ? dropped.from : state.model;
      const changed = u as ModelChangedUpdate;
      const res = applyModelChanged({
        options: state.configOptions,
        previousModel: previous,
        catalog: state.modelCatalog,
        update: { ...changed, sessionUpdate: kind },
        initial: !state.modelSettled || kind === 'model_switch' || isModelSwitchSetup(changed),
      });
      state.droppedModel = undefined;
      if (!res) {
        return;
      }
      state.configOptions = res.options as SessionConfigOption[];
      if (res.modelId) {
        state.model = res.modelId;
      }
      if (res.notice) {
        this.pushSystem(state, res.notice);
        void vscode.window.showInformationMessage(res.notice);
      }
      this.schedulePersist(state);
      return;
    }

    if (kind === 'session_info_update') {
      if (u.title) {
        state.title = String(u.title);
        this.schedulePersist(state);
      }
      return;
    }

    if (kind === 'available_commands_update' || kind === 'available_commands') {
      const raw =
        (u.availableCommands as AvailableCommand[] | undefined) ??
        (u.commands as AvailableCommand[] | undefined) ??
        [];
      const fromAgent = raw
        .filter((c) => c && typeof c.name === 'string')
        .map((c) => ({
          name: String(c.name).replace(/^\//, ''),
          description: String(c.description ?? ''),
          input: c.input ?? null,
        }));
      // Merge agent commands over local ones (agent wins on same name)
      const byName = new Map<string, AvailableCommand>();
      for (const c of LOCAL_SLASH_COMMANDS) {
        byName.set(c.name.toLowerCase(), c);
      }
      for (const c of fromAgent) {
        byName.set(c.name.toLowerCase(), c);
      }
      state.availableCommands = [...byName.values()].sort((a, b) =>
        a.name.localeCompare(b.name)
      );
      this.log.info(
        `Slash commands updated (${state.availableCommands.length})`,
        state.availableCommands.map((c) => c.name).join(', ')
      );
      return;
    }

    if (kind === 'model_catalog') {
      // Setup phase also arrives as x.ai/session/setup. Either way, no warning.
      this.log.debug('Session setup phase', 'model_catalog');
      return;
    }

    this.log.debug('Unhandled session update', kind);
  }

  private permissionWaiters = new Map<
    string,
    {
      resolve: (r: RequestPermissionResponse) => void;
      timer: ReturnType<typeof setTimeout>;
      localId?: string;
      options: Array<{ optionId: string; kind?: string }>;
    }
  >();

  private elicitationWaiters = new Map<
    string,
    {
      resolve: (r: CreateElicitationResponse) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();


  /**
   * Same modal warning a permission request already uses
   * (`showWarningMessage` with `modal: true`). Elicitation, question cards,
   * MCP input, and plan approval go through this too (CLI 1.0.85).
   */
  private showAttention(
    notice: AttentionNotice,
    actions: string[],
    detail?: string
  ): Thenable<string | undefined> {
    return vscode.window.showWarningMessage(
      notice.message,
      { modal: true, detail: detail ?? notice.detail },
      ...actions
    );
  }

  /** `x.ai/exit_plan_mode` — same modal attention as a permission request. */
  private async handlePlanApproval(request: PlanApprovalRequest): Promise<PlanApprovalResponse> {
    const state = [...this.sessions.values()].find(
      (s) => s.agentSessionId === request.sessionId
    );
    const plan = (request.planContent ?? '').trim();
    if (state) {
      this.pushSystem(
        state,
        plan ? `**Plan approval**\n\n${plan}` : '**Plan approval** — waiting for approval.'
      );
      this.emitChange(state.localId);
    }
    const choice = await this.showAttention(
      attentionNotice('plan-approval', plan),
      ['Approve', 'Reject']
    );
    if (choice === 'Approve') {
      return { outcome: 'approved' };
    }
    if (choice === 'Reject') {
      return { outcome: 'cancelled' };
    }
    return { outcome: 'abandoned' };
  }

  /**
   * `x.ai/ask_user_question` — one modal per question, the same attention
   * as a permission request. Answers are keyed by the question text.
   */
  private async handleQuestion(request: AskUserQuestionRequest): Promise<AskUserQuestionResponse> {
    const answers: Record<string, string[]> = {};
    for (const item of request.questions) {
      const notice = attentionNotice('elicitation', item.question);
      if (item.options.length === 0) {
        const text = await vscode.window.showInputBox({
          title: notice.message,
          prompt: notice.detail,
          ignoreFocusOut: true,
        });
        if (!text?.trim()) {
          return cancelledQuestion();
        }
        answers[item.question] = [text.trim()];
        continue;
      }
      const labels = item.options.slice(0, 6);
      const dismiss = labels.includes('Cancel') ? 'Dismiss' : 'Cancel';
      const choice = await this.showAttention(notice, [...labels, dismiss]);
      if (!choice || choice === dismiss || !labels.includes(choice)) {
        return cancelledQuestion();
      }
      answers[item.question] = [choice];
    }
    if (!Object.keys(answers).length) {
      return cancelledQuestion();
    }
    return acceptedQuestion(answers);
  }

  /**
   * ACP elicitation/create — form or URL consent via webview card.
   * Cancel/decline must always be available so chat is not permanently blocked.
   * The modal is the same attention as a permission request; the card still
   * collects the form or URL consent.
   */
  private async handleElicitation(
    params: CreateElicitationRequest
  ): Promise<CreateElicitationResponse> {
    const elicitId = `elicit_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const state = params.sessionId
      ? [...this.sessions.values()].find((s) => s.agentSessionId === params.sessionId)
      : this.getActive();
    const localId = state?.localId;

    const payload: Record<string, unknown> = {
      id: elicitId,
      localId,
      mode: params.mode,
      message: params.message,
      sessionId: params.sessionId,
      toolCallId: 'toolCallId' in params ? (params as { toolCallId?: string }).toolCallId : undefined,
    };

    if (isFormElicitation(params)) {
      payload.requestedSchema = params.requestedSchema;
      payload.defaults = collectSchemaDefaults(params.requestedSchema);
    } else if (isUrlElicitation(params)) {
      payload.elicitationId = params.elicitationId;
      payload.url = params.url;
      payload.urlHost = extractUrlHost(params.url);
      payload.suspiciousUrl = isSuspiciousUrl(params.url);
    }

    this.emit('elicitationRequest', payload);
    void this.showAttention(
      attentionNotice('elicitation', String(payload.message ?? '')),
      ['OK']
    );

    return new Promise<CreateElicitationResponse>((resolve) => {
      const timer = setTimeout(() => {
        this.log.warn('Elicitation timed out — cancel', params.mode);
        this.resolveElicitation(elicitId, cancelElicitation());
      }, 120_000);
      this.elicitationWaiters.set(elicitId, { resolve, timer });
    });
  }

  resolveElicitation(id: string, response: CreateElicitationResponse): void {
    const w = this.elicitationWaiters.get(id);
    if (!w) {
      return;
    }
    clearTimeout(w.timer);
    this.elicitationWaiters.delete(id);
    w.resolve(response);
    this.emit('elicitationResolved', id);
  }

  /** Webview response to elicitation card */
  respondElicitationFromUi(
    id: string,
    decision: 'accept' | 'decline' | 'cancel',
    content?: Record<string, ElicitationContentValue>,
    meta?: {
      mode?: string;
      requestedSchema?: import('../acp/types').ElicitationSchema;
    }
  ): void {
    if (decision === 'decline') {
      this.resolveElicitation(id, declineElicitation());
      return;
    }
    if (decision === 'cancel') {
      this.resolveElicitation(id, cancelElicitation());
      return;
    }
    if (meta?.mode === 'url') {
      this.resolveElicitation(id, acceptUrl());
      return;
    }
    if (meta?.requestedSchema) {
      const v = validateFormContent(meta.requestedSchema, content ?? {});
      if (!v.ok) {
        void vscode.window.showWarningMessage(
          `Elicitation form invalid: ${v.errors[0] ?? 'check fields'}`
        );
        // Re-show card so chat is not stuck waiting with a hidden prompt
        this.emit('elicitationRequest', {
          id,
          mode: 'form',
          message: `Please fix: ${v.errors[0] ?? 'invalid form'}`,
          requestedSchema: meta.requestedSchema,
          defaults: content ?? {},
        });
        return;
      }
      this.resolveElicitation(id, acceptForm(v.content));
      return;
    }
    this.resolveElicitation(id, acceptForm(content ?? {}));
  }

  /**
   * ACP session/request_permission — must not hang silently.
   * Prefer webview bottom card; fallback modal message; timeout auto-allows in execute mode.
   * A hook ask is never auto-allowed here (execute mode, or the 90s timeout);
   * the timeout rejects it instead (#30). `permissionMode: allow-always` is
   * answered upstream before this runs.
   */
  private async handlePermission(
    sessionId: string,
    toolCall: ToolCallUpdate,
    options: PermissionOption[],
    meta?: Record<string, unknown>
  ): Promise<RequestPermissionResponse> {
    const state = [...this.sessions.values()].find(
      (s) => s.agentSessionId === sessionId
    );
    const cfg = getConfig();
    const view = permissionRequestFields(toolCall.title, meta);

    const allowOpt = pickAllowOnceOption(options);
    const rejectOpt = pickRejectOption(options);

    // Execute mode: auto-allow tools (agentic default) unless disabled in settings.
    // Plan mode and explicit non-auto settings still prompt (modal + webview).
    // Hook asks always prompt — auto-allow would defeat the hook (#30).
    const isExecute =
      state?.mode === 'execute' ||
      (!state?.mode && cfg.defaultMode === 'execute');
    if (
      isExecute &&
      allowOpt &&
      cfg.autoAllowInExecuteMode &&
      cfg.permissionMode !== 'allow-always' && // already handled upstream
      !view.hookAsk
    ) {
      this.log.info('Auto-allow tool (execute mode)', toolCall.title, toolCall.kind);
      // No chat spam — tools show as compact collapsible rows
      return { outcome: { outcome: 'selected', optionId: allowOpt.optionId } };
    }

    if (!allowOpt && !rejectOpt) {
      return { outcome: { outcome: 'cancelled' } };
    }

    const permId = `perm_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const localId = state?.localId;
    const unreadable =
      view.unreadable ||
      (isWriteLikeToolCall(toolCall as never) &&
        (await isBinaryFileOnDisk(extractWritePath(toolCall as never))));
    if (unreadable && state) {
      const row = state.toolCalls.find((t) => t.id === toolCall.toolCallId);
      if (row) {
        row.unreadable = true;
        this.emitChange(state.localId);
      }
    }

    // Notify webview
    this.emit('permissionRequest', {
      id: permId,
      localId,
      sessionId,
      toolCall,
      // CLI 1.0.54+: "(unreadable, no preview)" suffix → clean title + hint, no diff.
      // CLI only flags some binaries (NUL bytes) → also detect on disk ourselves.
      // Hook ask: cleaned title (no ` — hook '…' asks:` suffix) plus _meta (#30).
      displayTitle: view.displayTitle,
      ...(view._meta ? { _meta: view._meta } : {}),
      ...(view.hookAsk ? { hookAsk: view.hookAsk } : {}),
      ...(unreadable
        ? { unreadable: true, unreadableLabel: unreadableLabel(vscode.env.language) }
        : {}),
      options: options.map((o) => ({
        optionId: o.optionId,
        name: o.name,
        kind: o.kind,
      })),
    });

    // Also show a modal that can't be missed (Extension Host often hides QuickPick).
    // Question, MCP input, and plan approval use this same dialog.
    const title = view.displayTitle || toolCall.kind || 'tool action';
    const modalDetail =
      (view.hookAsk ? `${view.hookAsk.label}\n` : '') +
      `Session tool permission (${toolCall.kind ?? 'other'})` +
      (unreadable ? ` — ${unreadableLabel(vscode.env.language)}` : '');
    void this.showAttention(attentionNotice('permission', title), ['Allow', 'Allow always', 'Reject'], modalDetail)
      .then((choice) => {
        if (!this.permissionWaiters.has(permId)) {
          return;
        }
        if (choice === 'Allow' && allowOpt) {
          this.resolvePermission(permId, {
            outcome: { outcome: 'selected', optionId: allowOpt.optionId },
          });
        } else if (choice === 'Allow always') {
          const always = pickAllowAlwaysOption(options);
          if (always) {
            this.resolvePermission(permId, {
              outcome: { outcome: 'selected', optionId: always.optionId },
            });
          }
        } else if (choice === 'Reject' && rejectOpt) {
          this.resolvePermission(permId, {
            outcome: { outcome: 'selected', optionId: rejectOpt.optionId },
          });
        } else if (!choice && view.hookAsk) {
          // Dismissed hook ask must not fall through to the execute-mode allow.
          this.resolvePermission(permId, { outcome: denyHookAskOutcome(options) });
        } else if (!choice && allowOpt && isExecute) {
          // Dismissed modal in execute → allow so work continues
          this.resolvePermission(permId, {
            outcome: { outcome: 'selected', optionId: allowOpt.optionId },
          });
        } else {
          this.resolvePermission(permId, { outcome: { outcome: 'cancelled' } });
        }
      });

    return new Promise<RequestPermissionResponse>((resolve) => {
      const timer = setTimeout(() => {
        if (view.hookAsk) {
          this.log.warn('Hook permission timed out — reject', title);
          this.resolvePermission(permId, { outcome: denyHookAskOutcome(options) });
          return;
        }
        this.log.warn('Permission timed out — auto-allow', title);
        if (allowOpt) {
          this.resolvePermission(permId, {
            outcome: { outcome: 'selected', optionId: allowOpt.optionId },
          });
        } else {
          this.resolvePermission(permId, { outcome: { outcome: 'cancelled' } });
        }
      }, 90_000);
      this.permissionWaiters.set(permId, {
        resolve,
        timer,
        localId,
        options: options.map((o) => ({ optionId: o.optionId, kind: o.kind })),
      });
    });
  }

  resolvePermission(
    permId: string,
    response: RequestPermissionResponse
  ): void {
    const w = this.permissionWaiters.get(permId);
    if (!w) {
      return;
    }
    clearTimeout(w.timer);
    this.permissionWaiters.delete(permId);
    w.resolve(response);
    // Tell every UI (inline card) which decision won — webview card, native modal,
    // timeout or turn end — so a stale "pending" card never lingers.
    const decision = permissionDecision(response, w.options);
    this.emit('permissionResolved', {
      id: permId,
      localId: w.localId,
      decision,
      label: permissionDecisionLabel(decision, vscode.env.language),
    });
  }

  /** Turn ended: cancel waiters still open for this session and clear their cards. */
  private clearPendingPermissions(localId: string): void {
    for (const [permId, w] of [...this.permissionWaiters]) {
      if (w.localId === localId) {
        this.resolvePermission(permId, { outcome: { outcome: 'cancelled' } });
      }
    }
    this.emit('permissionsCleared', { localId });
  }

  /** Webview / command response to a pending permission card */
  respondPermissionFromUi(
    permId: string,
    decision: 'allow' | 'allow_always' | 'reject' | 'cancel',
    options: PermissionOption[]
  ): void {
    const allowOpt = pickAllowOnceOption(options);
    const alwaysOpt = pickAllowAlwaysOption(options);
    const rejectOpt = pickRejectOption(options);
    if (decision === 'allow' && allowOpt) {
      this.resolvePermission(permId, {
        outcome: { outcome: 'selected', optionId: allowOpt.optionId },
      });
    } else if (decision === 'allow_always' && alwaysOpt) {
      this.resolvePermission(permId, {
        outcome: { outcome: 'selected', optionId: alwaysOpt.optionId },
      });
    } else if (decision === 'reject' && rejectOpt) {
      this.resolvePermission(permId, {
        outcome: { outcome: 'selected', optionId: rejectOpt.optionId },
      });
    } else {
      this.resolvePermission(permId, { outcome: { outcome: 'cancelled' } });
    }
  }


  /**
   * Resolve `@path#start-end` tokens in the composer into context items
   * (resource body + mention already present in the prompt text).
   */
  private async attachMentionedRanges(
    state: SessionState,
    text: string
  ): Promise<void> {
    const mentions = parseFileRangeMentions(text);
    if (!mentions.length) {
      return;
    }
    const root = state.cwd || '';
    for (const m of mentions) {
      const abs = path.isAbsolute(m.path)
        ? m.path
        : path.join(root, m.path);
      const already = state.contextItems.some(
        (c) =>
          c.path === abs &&
          c.startLine === m.startLine &&
          c.endLine === m.endLine
      );
      if (already) {
        continue;
      }
      const full = await this.contextCollector.readFileLimited(abs);
      if (full == null) {
        this.log.debug('Range mention file not readable', m.path);
        continue;
      }
      const sliced = sliceLines(full, m.startLine, m.endLine);
      if (sliced == null) {
        this.pushSystem(
          state,
          `Range ${m.raw} is outside the file — skipped.`
        );
        continue;
      }
      const truncated = full.includes('/* …truncated… */');
      const base = path.basename(m.path);
      state.contextItems.push({
        id: newMsgId('range'),
        kind: 'selection',
        label: `${base}#${m.startLine}-${m.endLine}`,
        path: abs,
        detail: `L${m.startLine}-L${m.endLine}`,
        text: rangeContextBlock(m.raw, sliced, truncated),
        mimeType: 'text/plain',
        startLine: m.startLine,
        endLine: m.endLine,
      });
    }
  }

  private contextItemToBlock(item: ContextItem): ContentBlock | null {
    if (item.kind === 'image' && item.data && item.mimeType) {
      return { type: 'image', data: item.data, mimeType: item.mimeType };
    }
    if (item.text && item.path) {
      return {
        type: 'resource',
        resource: {
          uri: pathToFileUri(item.path),
          mimeType: item.mimeType ?? 'text/plain',
          text: item.text,
        },
      };
    }
    if (item.path) {
      return {
        type: 'resource_link',
        uri: pathToFileUri(item.path),
        name: item.label,
        description: item.detail,
      };
    }
    if (item.text) {
      return {
        type: 'text',
        text: `[${item.kind}] ${item.label}\n${item.text}`,
      };
    }
    return null;
  }

  /**
   * Align the UI mode with the agent's real start mode (#38): with
   * `cliPermissionMode: plan` the CLI (≥ 1.0.65) starts in plan mode.
   * Returns the effective mode; later `current_mode_update` still wins.
   */
  private applyCliStartMode(
    state: SessionState,
    client: AcpClient,
    requestedMode?: AgentMode
  ): AgentMode {
    const cfg = getConfig();
    const res = resolveInitialMode({
      requestedMode,
      defaultMode: cfg.defaultMode,
      cliPermissionMode: cfg.cliPermissionMode,
      alwaysApprove: cfg.alwaysApprove,
      agentVersion: client.agentVersion,
    });
    if (res.reason === 'cli_plan' && state.mode !== 'plan') {
      this.log.info(
        `cliPermissionMode=plan (CLI ${res.version ?? 'unknown'}) → session starts in Plan mode`
      );
    }
    if (res.reason === 'cli_too_old') {
      this.pushSystem(state, planModeTooOldHint(res.version));
    }
    state.mode = res.mode;
    this.emitChange(state.localId);
    return res.mode;
  }

  private resolveModeId(state: SessionState, mode: AgentMode): string | null {
    if (!state.modes?.availableModes?.length) {
      return null;
    }
    const modes = state.modes.availableModes;
    if (mode === 'plan') {
      const m =
        modes.find((x) => /plan/i.test(x.id) || /plan/i.test(x.name)) ??
        modes.find((x) => /ask|read/i.test(x.id));
      return m?.id ?? null;
    }
    if (mode === 'execute') {
      const m =
        modes.find((x) => /exec|code|agent|default/i.test(x.id)) ??
        modes.find((x) => /exec|code|agent/i.test(x.name));
      return m?.id ?? modes[0]?.id ?? null;
    }
    return modes.find((x) => x.id === mode || x.name === mode)?.id ?? null;
  }

  private async applyModePreference(
    state: SessionState,
    client: AcpClient,
    mode: AgentMode
  ): Promise<void> {
    const id = this.resolveModeId(state, mode);
    if (id && state.agentSessionId) {
      try {
        await client.setMode(state.agentSessionId, id);
        if (state.modes) {
          state.modes = { ...state.modes, currentModeId: id };
        }
      } catch (err) {
        this.log.debug('Could not set initial mode', err);
      }
    }
  }

  private async trySetModel(
    state: SessionState,
    client: AcpClient,
    model: string
  ): Promise<void> {
    if (!state.configOptions || !state.agentSessionId) {
      return;
    }
    const modelOpt = findModelConfigOption(state.configOptions);
    if (!modelOpt) {
      return;
    }
    try {
      const res = await client.setConfigOption(
        state.agentSessionId,
        modelOpt.id,
        model
      );
      state.configOptions = retainConfigOptions(
        state.configOptions,
        normalizeConfigOptions(res?.configOptions)
      );
      state.model = model;
    } catch (err) {
      this.log.debug('Could not set default model', err);
    }
  }

  /**
   * Keep `cancelled` terminal (#29). A later `completed` must not restart the row.
   */
  private applyToolStatus(tool: ChatToolCall, incoming: unknown): void {
    const next = mergeToolCallStatus(tool.status, incoming);
    const changed = next !== tool.status;
    tool.status = next as ChatToolCall['status'];
    if (isTerminalToolStatus(tool.status) && (changed || tool.finishedAt == null)) {
      tool.finishedAt = Date.now();
    }
  }

  /**
   * One info line for terminals still running after a turn. `placeAtEnd` is
   * the prompt response; later exits update or remove that line in place.
   * A replaced client clears the line instead of publishing its own processes.
   */
  /**
   * Footer tokens. A turn total without a window keeps the previous window,
   * or the current model's `totalContextTokens` from the catalog.
   */
  private applyObservedUsage(state: SessionState, patch: UsagePatch | undefined): void {
    if (!patch) {
      return;
    }
    let next = patch;
    if (next.used != null && next.size == null) {
      const window = contextWindowTokens(state.modelCatalog, state.model);
      if (window) {
        next = { ...next, size: window };
      }
    }
    const merged = mergeUsage(state.usage, next);
    if (merged) {
      state.usage = merged;
    }
  }

  /** Fill a missing context window once the model catalog names this model. */
  private fillUsageContextWindow(state: SessionState): boolean {
    if (!state.usage || state.usage.size > 0) {
      return false;
    }
    const window = contextWindowTokens(state.modelCatalog, state.model);
    if (!window) {
      return false;
    }
    state.usage = { ...state.usage, size: window };
    return true;
  }

  private applyBackgroundNotice(
    state: SessionState,
    commands: readonly string[],
    placeAtEnd: boolean
  ): boolean {
    return syncBackgroundCommandNotice(state.messages, commands, { placeAtEnd });
  }

  private onBackgroundTerminalsChanged(localId: string, client: AcpClient): void {
    const state = this.sessions.get(localId);
    if (!state) {
      return;
    }
    const commands =
      this.clients.get(localId) === client ? client.listRunningCommands() : [];
    if (this.applyBackgroundNotice(state, commands, false)) {
      this.emitChange(localId);
    }
  }

  private pushSystem(state: SessionState, content: string): void {
    // Restore notices replace trailing copies of the same kind (#52).
    pushNotice(state.messages, {
      id: newMsgId('sys'),
      role: 'system',
      content,
      timestamp: Date.now(),
    });
  }

  /**
   * Broken project permission rules (CLI alpha ≥ 1.0.75) arrive on
   * `session/new` and `session/load` as `_meta["x.ai/permissionRuleWarnings"]`.
   * `session/resume` returns the same result type and falls back to load.
   * One warning notice per response; a later load replaces the trailing copy.
   */
  private pushPermissionRuleWarnings(
    state: SessionState,
    res: { _meta?: Record<string, unknown> } | null | undefined
  ): void {
    const notice = permissionRuleNoticeFromMeta(res?._meta);
    if (!notice) {
      return;
    }
    this.pushSystem(state, notice);
  }

  private emitChange(localId: string): void {
    const state = this.sessions.get(localId);
    if (state) {
      this.emit('sessionChanged', state);
    }
  }

  private schedulePersist(state: SessionState): void {
    this.cancelPersist(state.localId);
    this.persistTimers.set(
      state.localId,
      setTimeout(() => {
        this.persistTimers.delete(state.localId);
        void this.persistNow(state);
      }, 500)
    );
  }

  private cancelPersist(localId: string): void {
    const t = this.persistTimers.get(localId);
    if (t) {
      clearTimeout(t);
      this.persistTimers.delete(localId);
    }
  }

  private async persistNow(state: SessionState): Promise<void> {
    // The background-command line tracks live processes and must not survive a reload.
    const messages = state.messages
      .filter((m) => m.id !== BACKGROUND_NOTICE_ID)
      .map((m) => ({ ...m, streaming: false }));
    const stored: StoredSession = {
      localId: state.localId,
      agentSessionId: state.agentSessionId,
      title: state.title,
      mode: state.mode,
      model: state.model,
      cwd: state.cwd,
      createdAt: state.createdAt,
      updatedAt: state.updatedAt,
      messageCount: messages.length,
      messages,
      toolCalls: state.toolCalls,
      plan: state.plan,
      usage: state.usage,
    };
    await this.store.save(stored);
  }
}

function pathToFileUri(fsPath: string): string {
  const normalized = fsPath.replace(/\\/g, '/');
  if (/^[a-zA-Z]:/.test(normalized)) {
    return `file:///${normalized}`;
  }
  return `file://${normalized.startsWith('/') ? '' : '/'}${normalized}`;
}

function formatCliError(message: string): string {
  if (/ENOENT|not found|spawn/i.test(message)) {
    return (
      `Failed to start Grok CLI agent: ${message}\n\n` +
      'This extension uses the official CLI via ACP (`grok agent stdio`). ' +
      'Install from https://x.ai/cli or run **Grok Build: Check Grok CLI Status**.'
    );
  }
  return `Failed to start agent: ${message}`;
}

export function permissionModeLabel(cfg: {
  permissionMode: string;
  alwaysApprove: boolean;
}): string {
  if (cfg.alwaysApprove || cfg.permissionMode === 'allow-always') {
    return 'Always';
  }
  switch (cfg.permissionMode) {
    case 'allow-once':
      return 'Once';
    case 'allow-session':
      return 'Session';
    case 'ask':
    default:
      return 'Ask';
  }
}

/**
 * Extended catalog for the picker UI.
 * `grok models` / models_cache often lists only a subset (e.g. 4.5 + Composer).
 * We still offer known IDs so users can try them; the CLI will error if unknown.
 */
const FALLBACK_MODELS: Array<{
  value: string;
  name: string;
  description?: string;
}> = [
  {
    value: 'grok-4.5',
    name: 'Grok 4.5',
    description: 'Default full model',
  },
  {
    value: 'grok-composer-2.5-fast',
    name: 'Composer 2.5',
    description: "Cursor's latest coding model (fast)",
  },
  {
    value: 'grok-4',
    name: 'Grok 4',
    description: 'Grok 4',
  },
  {
    value: 'grok-4-fast',
    name: 'Grok 4 Fast',
    description: 'Faster Grok 4 variant',
  },
  {
    value: 'grok-4-0709',
    name: 'Grok 4 (0709)',
    description: 'Grok 4 snapshot',
  },
  {
    value: 'grok-3',
    name: 'Grok 3',
    description: 'Grok 3',
  },
  {
    value: 'grok-3-mini',
    name: 'Grok 3 Mini',
    description: 'Smaller / faster Grok 3',
  },
  {
    value: 'grok-code-fast-1',
    name: 'Grok Code Fast 1',
    description: 'Fast coding model',
  },
  {
    value: 'grok-build',
    name: 'Grok Build',
    description: 'Build-oriented model id (ui fork_secondary)',
  },
  {
    value: 'grok-2',
    name: 'Grok 2',
    description: 'Legacy Grok 2',
  },
];

function normalizeConfigOptions(
  raw: unknown
): SessionConfigOption[] | undefined {
  if (!raw) {
    return undefined;
  }
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const out: SessionConfigOption[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const o = item as Record<string, unknown>;
    const id = String(o.id ?? o.configId ?? '');
    if (!id) {
      continue;
    }
    const optionsRaw = o.options ?? o.values ?? o.choices;
    let options: SessionConfigOption['options'];
    if (Array.isArray(optionsRaw)) {
      options = optionsRaw.map((v) => {
        if (typeof v === 'string') {
          return { value: v, name: v };
        }
        const x = v as Record<string, unknown>;
        return {
          value: String(x.value ?? x.id ?? x.name ?? ''),
          name: String(x.name ?? x.label ?? x.value ?? x.id ?? ''),
          description:
            x.description != null ? String(x.description) : undefined,
        };
      }).filter((x) => x.value);
    }
    out.push({
      id,
      name: String(o.name ?? id),
      description: o.description != null ? String(o.description) : undefined,
      category: o.category != null ? String(o.category) : undefined,
      type: o.type != null ? String(o.type) : 'select',
      currentValue: (o.currentValue ?? o.current_value) as
        | string
        | boolean
        | undefined,
      options,
    });
  }
  return out.length ? out : undefined;
}

function findModelConfigOption(
  options: SessionConfigOption[] | undefined
): SessionConfigOption | undefined {
  if (!options?.length) {
    return undefined;
  }
  return (
    options.find((o) => o.category === 'model') ??
    options.find((o) => /^model$/i.test(o.id)) ??
    options.find((o) => /model/i.test(o.id) || /model/i.test(o.name))
  );
}

function buildModelChoices(
  state: SessionState,
  modelOpt: SessionConfigOption | undefined
): Array<vscode.QuickPickItem & { value: string }> {
  const current = state.model ?? (typeof modelOpt?.currentValue === 'string'
    ? modelOpt.currentValue
    : undefined);

  const fromAgent = modelOpt?.options?.length
    ? modelOpt.options.map((o) => ({
        label: o.name || o.value,
        description: o.value,
        detail: o.description,
        value: o.value,
        picked: o.value === current,
      }))
    : [];

  if (fromAgent.length > 0) {
    return fromAgent.map((o) => ({
      ...o,
      label: o.picked ? `$(check) ${o.label}` : o.label,
    }));
  }

  // Merge: live cache (grok models) + extended fallback catalog.
  // Cache wins on display name when the same id appears in both.
  const byId = new Map<
    string,
    { value: string; name: string; description?: string; live?: boolean }
  >();

  for (const m of FALLBACK_MODELS) {
    byId.set(m.value, {
      value: m.value,
      name: m.name,
      description: m.description,
      live: false,
    });
  }

  for (const m of loadModelCatalog()) {
    byId.set(m.id, {
      value: m.id,
      name: m.name || m.id,
      description: m.description
        ? `${m.description} · available`
        : 'Available (grok models)',
      live: true,
    });
  }

  const def = getConfig().defaultModel?.trim();
  if (def && !byId.has(def)) {
    byId.set(def, {
      value: def,
      name: def,
      description: 'Configured default',
      live: false,
    });
  }
  if (current && !byId.has(current)) {
    byId.set(current, {
      value: current,
      name: current,
      description: 'Current session',
      live: true,
    });
  }

  // Live / current first, then the rest alphabetically by name
  const list = [...byId.values()].sort((a, b) => {
    if (a.value === current) {
      return -1;
    }
    if (b.value === current) {
      return 1;
    }
    if (a.live !== b.live) {
      return a.live ? -1 : 1;
    }
    return a.name.localeCompare(b.name);
  });

  return list.map((m) => ({
    label: m.value === current ? `$(check) ${m.name}` : m.name,
    description: m.value,
    detail: m.description,
    value: m.value,
  }));
}

function sameFsPath(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) {
    return false;
  }
  return path.resolve(a) === path.resolve(b);
}

/** First 8 KB of an existing file look binary (NUL / invalid UTF-8). Missing file → false. */
async function isBinaryFileOnDisk(filePath: string | undefined): Promise<boolean> {
  if (!filePath) {
    return false;
  }
  let fh: import('node:fs').promises.FileHandle | undefined;
  try {
    fh = await fsp.open(filePath, 'r');
    const buf = Buffer.alloc(8192);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    return isProbablyBinary(buf.subarray(0, bytesRead), bytesRead);
  } catch {
    return false;
  } finally {
    await fh?.close().catch(() => undefined);
  }
}
