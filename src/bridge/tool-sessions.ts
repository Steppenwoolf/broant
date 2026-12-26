// Sticky Tool Sessions for Direct Tool RPC via Agent Bridge.
// Keeps Controller sessions alive across sequential calls (observe -> act -> fill),
// preserving element refs and CDP attachment without reconnect overhead.

import type { Capability, Controller, Session, UrlPolicy } from '@src/browser-control';
import { bridgeActivityStore } from '@src/store/bridge-activity';
import { settingsStorage, siteRulesStorage } from '@src/store/settings';

export interface ManagedToolSession {
  sessionId: string;
  tabId: number;
  session: Session;
  lastUsedAt: number;
  busy: boolean;
}

const DEFAULT_IDLE_TTL_MS = 60 * 1000; // 1 minute (auto-release sticky lock after inactivity)
const DEFAULT_BINDING_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours (preserve session_id -> tab_id binding)

export interface SessionTabBinding {
  tabId: number;
  label?: string;
  lastUsedAt: number;
}

export const FILE_UPLOADS_DISABLED_ERROR =
  "file_uploads_disabled: Enable 'Allow file uploads' in BroAnt Options -> Bridge.";

export async function isBridgeFileUploadAllowed(): Promise<boolean> {
  try {
    const settings = await settingsStorage.get();
    return Boolean(settings.bridgeAllowFileUploads);
  } catch {
    return false;
  }
}

export class BridgeToolSessionManager {
  private sessions = new Map<string, ManagedToolSession>();
  private tabToSession = new Map<number, string>();
  private sessionTabBindings = new Map<string, SessionTabBinding>();
  private gcTimer?: ReturnType<typeof setInterval>;
  private controller: Controller | null = null;

  constructor(
    private readonly idleTtlMs = DEFAULT_IDLE_TTL_MS,
    private readonly controllerProvider?: () => Promise<Controller>,
    private readonly bindingTtlMs = DEFAULT_BINDING_TTL_MS,
  ) {
    if (typeof chrome !== 'undefined' && chrome.tabs?.onRemoved) {
      chrome.tabs.onRemoved.addListener(tabId => {
        const sid = this.tabToSession.get(tabId);
        if (sid) void this.close(sid);
      });
    }
    this.gcTimer = setInterval(() => void this.evictExpired(), 10_000);
  }

  private async getController(): Promise<Controller> {
    if (!this.controller) {
      if (this.controllerProvider) {
        this.controller = await this.controllerProvider();
      } else {
        const { controllerReady } = await import('@src/extension/layer');
        this.controller = await controllerReady;
      }
    }
    return this.controller;
  }

  private async resolveCapabilities(): Promise<Capability[]> {
    return (await isBridgeFileUploadAllowed()) ? ['files'] : [];
  }

  private async resolveUrlPolicy(): Promise<UrlPolicy> {
    try {
      const rules = await siteRulesStorage.get();
      const blocked = Object.entries(rules)
        .filter(([, entry]) => entry.rule === 'block')
        .map(([site]) => site);
      return { allow: [], deny: [], blocked };
    } catch {
      return { allow: [], deny: [], blocked: [] };
    }
  }

  async acquire(sessionId: string | undefined, resolveTabId: () => Promise<number>): Promise<ManagedToolSession> {
    const [capabilities, urlPolicy] = await Promise.all([this.resolveCapabilities(), this.resolveUrlPolicy()]);

    if (sessionId && this.sessions.has(sessionId)) {
      const existing = this.sessions.get(sessionId)!;
      existing.session.setCapabilities(capabilities);
      existing.lastUsedAt = Date.now();
      this.sessionTabBindings.set(sessionId, { tabId: existing.tabId, lastUsedAt: Date.now() });
      return existing;
    }

    let tabId: number | undefined;
    const bound = sessionId ? this.sessionTabBindings.get(sessionId) : undefined;
    if (bound) {
      if (Date.now() - bound.lastUsedAt <= this.bindingTtlMs) {
        if (typeof chrome !== 'undefined' && chrome.tabs?.get) {
          try {
            await chrome.tabs.get(bound.tabId);
          } catch {
            this.sessionTabBindings.delete(sessionId!);
            const err = new Error(`Pinned tab ${bound.tabId} for session ${sessionId} was closed`);
            Object.assign(err, { code: 'PINNED_TAB_CLOSED' });
            throw err;
          }
        }
        tabId = bound.tabId;
      } else {
        this.sessionTabBindings.delete(sessionId!);
      }
    }

    if (tabId === undefined) {
      tabId = await resolveTabId();
    }
    const existingSid = this.tabToSession.get(tabId);
    if (existingSid && this.sessions.has(existingSid)) {
      const existing = this.sessions.get(existingSid)!;
      existing.session.setCapabilities(capabilities);
      existing.lastUsedAt = Date.now();
      if (sessionId) {
        this.sessionTabBindings.set(sessionId, { tabId, lastUsedAt: Date.now() });
      }
      return existing;
    }

    const controller = await this.getController();
    const allowFileUploads = capabilities.includes('files');
    const session = controller.createSession({
      capabilities,
      urlPolicy,
      confirm: 'sensitive',
      decideWrite: async question => {
        if (question.category === 'submit') {
          return { decision: 'run', by: 'auto', canRemember: false };
        }
        if (question.category === 'upload' && allowFileUploads) {
          return { decision: 'run', by: 'auto', canRemember: false };
        }
        return { decision: 'ask', canRemember: false };
      },
    });
    session.shareTab(tabId);

    const managed: ManagedToolSession = {
      sessionId: session.id,
      tabId,
      session,
      lastUsedAt: Date.now(),
      busy: false,
    };

    this.sessions.set(session.id, managed);
    this.tabToSession.set(tabId, session.id);
    this.sessionTabBindings.set(session.id, { tabId, lastUsedAt: Date.now() });
    if (sessionId && sessionId !== session.id) {
      this.sessionTabBindings.set(sessionId, { tabId, lastUsedAt: Date.now() });
    }

    bridgeActivityStore.update({
      phase: 'held',
      activeSessions: this.sessions.size,
      activeTabId: tabId,
    });

    if (typeof chrome !== 'undefined' && typeof chrome.scripting?.executeScript === 'function') {
      void import('@src/extension/border')
        .then(({ injectBorder }) => {
          void injectBorder(tabId, 'on').catch(() => undefined);
        })
        .catch(() => undefined);
    }

    return managed;
  }

  async runExclusive<T>(
    managed: ManagedToolSession,
    fn: (session: Session) => Promise<T>,
    toolName?: string,
  ): Promise<T> {
    if (managed.busy) {
      const err = new Error('Tab session is busy with another tool call');
      Object.assign(err, { code: 'TAB_BUSY', retryable: true });
      throw err;
    }

    managed.busy = true;
    managed.lastUsedAt = Date.now();
    bridgeActivityStore.update({
      phase: 'executing',
      currentTool: toolName,
      activeTabId: managed.tabId,
      activeSessions: this.sessions.size,
    });
    try {
      return await fn(managed.session);
    } finally {
      managed.busy = false;
      managed.lastUsedAt = Date.now();
      bridgeActivityStore.update({
        phase: this.sessions.size > 0 ? 'held' : 'idle',
        currentTool: undefined,
        activeTabId: managed.tabId,
        activeSessions: this.sessions.size,
      });
    }
  }

  getBinding(sessionId: string): SessionTabBinding | undefined {
    return this.sessionTabBindings.get(sessionId);
  }

  async closeAll(): Promise<boolean> {
    const res = await this.close();
    this.sessionTabBindings.clear();
    bridgeActivityStore.reset();
    return res;
  }

  async close(sessionId?: string, preserveBinding = false): Promise<boolean> {
    if (!sessionId) {
      const all = Array.from(this.sessions.keys());
      if (!all.length) return false;
      let closedAny = false;
      for (const sid of all) {
        if (await this.close(sid, preserveBinding)) closedAny = true;
      }
      return closedAny;
    }
    const bound = this.sessionTabBindings.get(sessionId);
    if (!preserveBinding) {
      this.sessionTabBindings.delete(sessionId);
    }
    const entry = this.sessions.get(sessionId);
    if (!entry) {
      if (!preserveBinding && bound) {
        if (typeof chrome !== 'undefined' && typeof chrome.scripting?.executeScript === 'function') {
          void import('@src/extension/border')
            .then(({ injectBorder }) => {
              void injectBorder(bound.tabId, 'off').catch(() => undefined);
            })
            .catch(() => undefined);
        }
        return true;
      }
      return false;
    }
    this.sessions.delete(sessionId);
    this.tabToSession.delete(entry.tabId);
    bridgeActivityStore.update({
      activeSessions: this.sessions.size,
      phase: this.sessions.size > 0 ? 'held' : 'idle',
    });

    if (typeof chrome !== 'undefined' && typeof chrome.scripting?.executeScript === 'function') {
      const borderState = preserveBinding ? 'pinned-idle' : 'off';
      void import('@src/extension/border')
        .then(({ injectBorder }) => {
          void injectBorder(entry.tabId, borderState).catch(() => undefined);
        })
        .catch(() => undefined);
    }

    try {
      const controller = await this.getController();
      await controller.closeSession(entry.session);
    } catch {
      // Ignore cleanup error if already closed
    }
    return true;
  }

  private async evictExpired(): Promise<void> {
    const now = Date.now();
    for (const [sid, entry] of this.sessions.entries()) {
      if (!entry.busy && now - entry.lastUsedAt > this.idleTtlMs) {
        await this.close(sid, true);
      }
    }
    for (const [sid, binding] of this.sessionTabBindings.entries()) {
      if (now - binding.lastUsedAt > this.bindingTtlMs) {
        this.sessionTabBindings.delete(sid);
        if (typeof chrome !== 'undefined' && typeof chrome.scripting?.executeScript === 'function') {
          void import('@src/extension/border')
            .then(({ injectBorder }) => {
              void injectBorder(binding.tabId, 'off').catch(() => undefined);
            })
            .catch(() => undefined);
        }
      }
    }
  }

  dispose() {
    if (this.gcTimer) {
      clearInterval(this.gcTimer);
      this.gcTimer = undefined;
    }
    for (const sid of Array.from(this.sessions.keys())) {
      void this.close(sid);
    }
  }
}
