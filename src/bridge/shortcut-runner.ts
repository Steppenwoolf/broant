/**
 * Universal declarative shortcut runner for MCP Agent Bridge.
 * Keeps BroAnt core 100% domain-agnostic while letting SKILL.md Shortcuts define
 * semantic locators, wait policies, and scoped extractors executed in 1 MCP call.
 */
import type { LocatorSpec, Shortcut, WaitPolicy } from '@src/store/shortcuts';
import { listShortcuts } from '@src/store/shortcuts';
import { chromeProbeDom, runWaitIdle } from './wait-idle';
import type { WaitIdleResult } from './wait-idle';
import { chromeScopedExtract } from './scoped-read';
import type { TextVerificationResult } from './text-integrity';
import type { BridgeAttachment } from './types';

export const MAX_ATTACHMENT_COUNT = 5;
export const MAX_TOTAL_ATTACHMENT_BYTES = 8 * 1024 * 1024;
const MAX_ATTACHMENT_NAME_LEN = 180;
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export function sanitizeAttachmentName(raw: string): string {
  const withoutControls = Array.from(raw)
    .filter(ch => {
      const code = ch.charCodeAt(0);
      return code >= 0x20 && code !== 0x7f;
    })
    .join('');
  const parts = withoutControls.split(/[/\\]+/).filter(Boolean);
  const base = (parts[parts.length - 1] ?? '').trim();
  if (!base || base === '.' || base === '..') {
    throw new Error(`Invalid attachment filename: "${raw}"`);
  }
  if (base.length > MAX_ATTACHMENT_NAME_LEN) {
    throw new Error(`Attachment filename exceeds ${MAX_ATTACHMENT_NAME_LEN} chars: "${base.slice(0, 40)}..."`);
  }
  return base;
}

export function decodeBase64ByteLength(base64: string): number {
  const cleaned = base64.replace(/\s+/g, '');
  if (!cleaned || cleaned.length % 4 !== 0 || !BASE64_RE.test(cleaned)) {
    throw new Error('Attachment base64 payload is empty or invalid');
  }
  const padding = cleaned.endsWith('==') ? 2 : cleaned.endsWith('=') ? 1 : 0;
  return (cleaned.length / 4) * 3 - padding;
}

export function validateAttachments(
  raw: unknown,
): { ok: true; attachments: BridgeAttachment[] } | { ok: false; error: string } {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { ok: false, error: 'attachments must be a non-empty array' };
  }
  if (raw.length > MAX_ATTACHMENT_COUNT) {
    return { ok: false, error: `Too many attachments: ${raw.length} (max ${MAX_ATTACHMENT_COUNT})` };
  }
  const out: BridgeAttachment[] = [];
  let totalBytes = 0;
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i] as Record<string, unknown> | null | undefined;
    if (!item || typeof item !== 'object') {
      return { ok: false, error: `Attachment at index ${i} must be an object` };
    }
    if (typeof item.name !== 'string' || typeof item.base64 !== 'string') {
      return { ok: false, error: `Attachment at index ${i} requires string name and base64 fields` };
    }
    let name: string;
    let bytes: number;
    try {
      name = sanitizeAttachmentName(item.name);
      bytes = decodeBase64ByteLength(item.base64);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    totalBytes += bytes;
    if (totalBytes > MAX_TOTAL_ATTACHMENT_BYTES) {
      return {
        ok: false,
        error: `Total attachment size (${totalBytes} bytes) exceeds limit (${MAX_TOTAL_ATTACHMENT_BYTES} bytes)`,
      };
    }
    out.push({
      name,
      mimeType:
        typeof item.mimeType === 'string' && item.mimeType.trim() ? item.mimeType.trim() : 'application/octet-stream',
      base64: item.base64.replace(/\s+/g, ''),
    });
  }
  return { ok: true, attachments: out };
}

export const BUILTIN_BRIDGE_SKILLS: Shortcut[] = [
  {
    name: 'web-reasoning-relay',
    description:
      'Send a message to an open web AI chat tab, wait pause-safely (3-Gate, 7s ticks), and extract the latest reply in 1 MCP call.',
    text: 'Send payload, wait for completion, and extract the latest response container.',
    kind: 'recipe',
    zeroTool: true,
    domains: ['google.com', 'gemini.google.com', 'claude.ai', 'chatgpt.com', 'chat.deepseek.com'],
    locators: {
      composer: [
        { role: 'textbox', name: 'ask|prompt|message|поставте запитання|написати|send a message' },
        { attr: { contenteditable: 'true', role: 'textbox' } },
        { css: 'rich-textarea [contenteditable=true], textarea' },
      ],
      response_containers: [
        {
          css: "[data-message-author-role='assistant'], message-content, .ds-markdown, main article, [role='article']",
        },
      ],
    },
    waitPolicy: {
      pollMs: 7_000,
      stabilityMs: 15_000,
      maxWaitMs: 420_000,
      minInitialGraceMs: 2_500,
      requireNotBusy: true,
      sentinelOptional: true,
    },
  },
];

export interface BridgeShortcutSummary {
  name: string;
  description: string;
  domains: string[];
  has_locators: boolean;
  has_wait_policy: boolean;
  source: 'builtin' | 'user';
}

export function domainMatches(domain: string | undefined, patterns: string[] | undefined): boolean {
  if (!domain) return true;
  if (!patterns || patterns.length === 0) return true;
  const host = domain.toLowerCase();
  return patterns.some(p => {
    const clean = p
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, '')
      .split('/')[0];
    return clean === '*' || host === clean || host.endsWith(`.${clean}`);
  });
}

export async function listBridgeShortcuts(domain?: string): Promise<BridgeShortcutSummary[]> {
  const userShortcuts = await listShortcuts().catch(() => []);
  const combined: Array<{ shortcut: Shortcut; source: 'builtin' | 'user' }> = [];
  const seen = new Set<string>();

  for (const s of userShortcuts) {
    if (seen.has(s.name)) continue;
    seen.add(s.name);
    combined.push({ shortcut: s, source: 'user' });
  }
  for (const s of BUILTIN_BRIDGE_SKILLS) {
    if (seen.has(s.name)) continue;
    seen.add(s.name);
    combined.push({ shortcut: s, source: 'builtin' });
  }

  return combined
    .filter(({ shortcut }) => domainMatches(domain, shortcut.domains))
    .map(({ shortcut, source }) => ({
      name: shortcut.name,
      description: shortcut.description,
      domains: shortcut.domains ?? [],
      has_locators: Boolean(shortcut.locators && Object.keys(shortcut.locators).length > 0),
      has_wait_policy: Boolean(shortcut.waitPolicy),
      source,
    }));
}

export async function findBridgeShortcut(shortcutId: string): Promise<Shortcut | null> {
  const userShortcuts = await listShortcuts().catch(() => []);
  const foundUser = userShortcuts.find(s => s.name === shortcutId);
  if (foundUser) return foundUser;
  return BUILTIN_BRIDGE_SKILLS.find(s => s.name === shortcutId) ?? null;
}

/**
 * Pure, self-contained page script that resolves semantic LocatorSpec fallbacks
 * (role+name regex -> attribute match -> CSS selector) across open shadow roots,
 * fills the matched editable field, and submits via Enter.
 */
export async function pageFillByLocatorAndSubmit(params: {
  specs: LocatorSpec[];
  submitSpecs?: LocatorSpec[];
  payload: string;
  submit: boolean;
}): Promise<{
  ok: boolean;
  matched_via?: string;
  method?: string;
  submitted_via?: string;
  verification?: TextVerificationResult;
  error?: string;
}> {
  const isVisible = (el: Element): boolean => {
    const htmlEl = el as HTMLElement;
    const style = window.getComputedStyle(htmlEl);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
    const rect = htmlEl.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };

  const compileSafeMatcher = (pattern: string): ((text: string) => boolean) => {
    const unsafeRe = /(\*|\+|\{[^}]+\})\s*\)(\*|\+|\{)/;
    if (!pattern || pattern.length > 120 || unsafeRe.test(pattern)) {
      const needle = pattern.toLowerCase();
      return text => text.toLowerCase().includes(needle);
    }
    try {
      const re = new RegExp(pattern, 'i');
      return text => re.test(text);
    } catch {
      const needle = pattern.toLowerCase();
      return text => text.toLowerCase().includes(needle);
    }
  };

  const allDeep = (root: ParentNode): Element[] => {
    const out: Element[] = [];
    const stack: ParentNode[] = [root];
    const visited = new Set<ParentNode>();
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (visited.has(cur)) continue;
      visited.add(cur);
      const nodes = Array.from(cur.querySelectorAll('*'));
      for (const n of nodes) {
        out.push(n);
        const sr = (n as HTMLElement).shadowRoot;
        if (sr && !visited.has(sr)) stack.push(sr);
      }
    }
    return out;
  };

  const getRole = (el: Element): string => {
    const explicit = el.getAttribute('role');
    if (explicit) return explicit.toLowerCase();
    const tag = el.tagName.toLowerCase();
    if (tag === 'textarea') return 'textbox';
    if (tag === 'input') {
      const t = (el.getAttribute('type') || 'text').toLowerCase();
      if (t === 'button' || t === 'submit') return 'button';
      return 'textbox';
    }
    if (tag === 'button') return 'button';
    if ((el as HTMLElement).isContentEditable) return 'textbox';
    return '';
  };

  const getAccessibleName = (el: Element): string =>
    (
      el.getAttribute('aria-label') ||
      el.getAttribute('placeholder') ||
      el.getAttribute('title') ||
      el.textContent ||
      ''
    )
      .replace(/\s+/g, ' ')
      .trim();

  const findBySpecs = (elements: Element[], specs: LocatorSpec[]): { el: Element; via: string } | null => {
    for (const spec of specs) {
      if (spec.role || spec.name) {
        const wantedRole = spec.role?.toLowerCase();
        const matchName = spec.name ? compileSafeMatcher(spec.name) : null;
        const matches = elements.filter(el => {
          if (!isVisible(el)) return false;
          if (wantedRole && getRole(el) !== wantedRole) return false;
          if (matchName && !matchName(getAccessibleName(el))) return false;
          return true;
        });
        if (matches.length > 0) {
          return {
            el: matches[matches.length - 1],
            via: `semantic(role=${wantedRole ?? '*'},name=${spec.name ?? '*'})`,
          };
        }
      }
      if (spec.attr && Object.keys(spec.attr).length > 0) {
        const entries = Object.entries(spec.attr);
        const matches = elements.filter(el => isVisible(el) && entries.every(([k, v]) => el.getAttribute(k) === v));
        if (matches.length > 0) {
          return { el: matches[matches.length - 1], via: `attr(${entries.map(([k, v]) => `${k}=${v}`).join(',')})` };
        }
      }
      if (spec.css) {
        const matches: Element[] = [];
        for (const el of elements) {
          try {
            if (el.matches(spec.css) && isVisible(el)) matches.push(el);
          } catch {
            // Ignore invalid selector
          }
        }
        if (matches.length > 0) {
          return { el: matches[matches.length - 1], via: `css(${spec.css})` };
        }
      }
    }
    return null;
  };

  const elements = allDeep(document);
  const found = findBySpecs(elements, params.specs);
  if (!found) {
    return { ok: false, error: 'No visible element matched any LocatorSpec fallback' };
  }

  const target = found.el;
  const htmlTarget = target as HTMLElement;
  htmlTarget.focus();

  // Inline pure verification helpers (MV3 executeScript serializes only this function body)
  const fnv1aHex = (text: string): string => {
    let h = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(16).padStart(8, '0');
  };

  const normalizeText = (text: string): string =>
    text
      .replace(/\r\n?/g, '\n')
      .replace(/\u00a0/g, ' ')
      .replace(/\u200b/g, '')
      .trim();

  const verifyText = (expected: string, actual: string): TextVerificationResult => {
    const normExpected = normalizeText(expected);
    const normActual = normalizeText(actual);
    const expectedHash = fnv1aHex(normExpected);
    const actualHash = fnv1aHex(normActual);
    if (normExpected === normActual) {
      return {
        ok: true,
        mode: 'strict',
        expectedLen: normExpected.length,
        actualLen: normActual.length,
        expectedHash,
        actualHash,
        firstDiffIndex: -1,
      };
    }
    if (normExpected.replace(/\n{2,}/g, '\n') === normActual.replace(/\n{2,}/g, '\n')) {
      return {
        ok: true,
        mode: 'collapsed_newlines',
        expectedLen: normExpected.length,
        actualLen: normActual.length,
        expectedHash,
        actualHash,
        firstDiffIndex: -1,
      };
    }
    const minLen = Math.min(normExpected.length, normActual.length);
    let diffIdx = normExpected.length === normActual.length ? -1 : minLen;
    for (let i = 0; i < minLen; i++) {
      if (normExpected.charCodeAt(i) !== normActual.charCodeAt(i)) {
        diffIdx = i;
        break;
      }
    }
    return {
      ok: false,
      mode: 'mismatch',
      expectedLen: normExpected.length,
      actualLen: normActual.length,
      expectedHash,
      actualHash,
      firstDiffIndex: diffIdx,
    };
  };

  const readBack = (): string => {
    if (target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement) {
      return target.value;
    }
    return htmlTarget.innerText || htmlTarget.textContent || '';
  };

  const yieldMs = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

  const isTextInput = target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement;

  const collapseToEnd = (): void => {
    if (isTextInput) {
      try {
        const input = target as HTMLInputElement | HTMLTextAreaElement;
        const len = input.value.length;
        input.setSelectionRange(len, len);
      } catch {
        // Ignore non-selectable inputs
      }
      return;
    }
    const sel = window.getSelection();
    if (!sel) return;
    const range = document.createRange();
    range.selectNodeContents(htmlTarget);
    range.collapse(false);
    sel.removeAllRanges();
    sel.addRange(range);
  };

  const clearField = (): void => {
    htmlTarget.focus();
    if (isTextInput) {
      try {
        (target as HTMLInputElement | HTMLTextAreaElement).select();
        document.execCommand?.('delete', false);
      } catch {
        // Fall through to direct clear
      }
      if ((target as HTMLInputElement | HTMLTextAreaElement).value.length > 0) {
        const proto =
          target instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter) setter.call(target, '');
        else (target as HTMLInputElement | HTMLTextAreaElement).value = '';
      }
      return;
    }
    const sel = window.getSelection();
    if (sel) {
      const range = document.createRange();
      range.selectNodeContents(htmlTarget);
      sel.removeAllRanges();
      sel.addRange(range);
    }
    document.execCommand?.('delete', false);
    if ((htmlTarget.textContent ?? '').length > 0) {
      htmlTarget.textContent = '';
    }
  };

  let verified = false;
  let usedMethod = 'none';
  let lastVerification: TextVerificationResult = verifyText(params.payload, '');

  // Strategy 1: atomic ClipboardEvent('paste') via DataTransfer('text/plain')
  try {
    clearField();
    collapseToEnd();
    const dt = new DataTransfer();
    dt.setData('text/plain', params.payload);
    htmlTarget.dispatchEvent(
      new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        clipboardData: dt,
      }),
    );
    await yieldMs(20);
    usedMethod = 'paste';
    lastVerification = verifyText(params.payload, readBack());
    verified = lastVerification.ok;
  } catch {
    // Fall through to execCommand_atomic
  }

  // Strategy 2: single-shot atomic execCommand('insertText') (no chunking)
  if (!verified) {
    try {
      clearField();
      collapseToEnd();
      document.execCommand?.('insertText', false, params.payload);
      await yieldMs(20);
      usedMethod = 'execCommand_atomic';
      lastVerification = verifyText(params.payload, readBack());
      verified = lastVerification.ok;
    } catch {
      // Fall through to native_setter / textContent_atomic
    }
  }

  // Strategy 3: native prototype value setter (input / textarea only)
  if (!verified && isTextInput) {
    try {
      clearField();
      const proto = target instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(target, params.payload);
      else (target as HTMLInputElement | HTMLTextAreaElement).value = params.payload;
      target.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste', data: null }));
      target.dispatchEvent(new Event('change', { bubbles: true }));
      await yieldMs(10);
      usedMethod = 'native_setter';
      lastVerification = verifyText(params.payload, readBack());
      verified = lastVerification.ok;
    } catch {
      // Verification below will report failure
    }
  }

  // Strategy 4: atomic textContent fallback (contenteditable last resort)
  if (!verified && !isTextInput) {
    clearField();
    htmlTarget.textContent = params.payload;
    htmlTarget.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: params.payload }));
    await yieldMs(20);
    usedMethod = 'textContent_atomic';
    lastVerification = verifyText(params.payload, readBack());
    verified = lastVerification.ok;
  }

  if (!verified) {
    return {
      ok: false,
      matched_via: found.via,
      method: usedMethod,
      verification: lastVerification,
      error: `payload_integrity_mismatch: method=${usedMethod} expectedLen=${lastVerification.expectedLen} actualLen=${lastVerification.actualLen} expectedHash=${lastVerification.expectedHash} actualHash=${lastVerification.actualHash} firstDiffIndex=${lastVerification.firstDiffIndex}`,
    };
  }

  let submittedVia: string | undefined;
  if (params.submit) {
    const submitMatch = params.submitSpecs?.length ? findBySpecs(allDeep(document), params.submitSpecs) : null;
    if (
      submitMatch &&
      !(submitMatch.el as HTMLButtonElement).disabled &&
      submitMatch.el.getAttribute('aria-disabled') !== 'true'
    ) {
      (submitMatch.el as HTMLElement).click();
      submittedVia = `click:${submitMatch.via}`;
    } else {
      htmlTarget.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          code: 'Enter',
          keyCode: 13,
          which: 13,
          bubbles: true,
          cancelable: true,
          composed: true,
        }),
      );
      htmlTarget.dispatchEvent(
        new KeyboardEvent('keyup', {
          key: 'Enter',
          code: 'Enter',
          keyCode: 13,
          which: 13,
          bubbles: true,
          cancelable: true,
          composed: true,
        }),
      );
      submittedVia = 'synthetic_enter';
    }
  }

  return {
    ok: true,
    matched_via: found.via,
    method: usedMethod,
    submitted_via: submittedVia,
    verification: lastVerification,
  };
}

export async function pageAttachFiles(params: {
  attachments: BridgeAttachment[];
  selector?: string;
  composerSpecs?: LocatorSpec[];
}): Promise<{ ok: boolean; method?: string; count?: number; error?: string }> {
  const collectRoots = (root: ParentNode): ParentNode[] => {
    const roots: ParentNode[] = [root];
    const visited = new Set<ParentNode>([root]);
    const walk = (cur: ParentNode) => {
      const nodes = cur.querySelectorAll('*');
      for (let i = 0; i < nodes.length; i++) {
        const sr = (nodes[i] as HTMLElement).shadowRoot;
        if (sr && !visited.has(sr)) {
          visited.add(sr);
          roots.push(sr);
          walk(sr);
        }
      }
    };
    walk(root);
    return roots;
  };

  const dt = new DataTransfer();
  for (const a of params.attachments) {
    const bin = atob(a.base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    dt.items.add(new File([bytes], a.name, { type: a.mimeType || 'application/octet-stream' }));
  }

  const roots = collectRoots(document);
  const query = params.selector?.trim() || 'input[type="file"]';
  let fileInput: HTMLInputElement | null = null;
  for (const r of roots) {
    try {
      const found = r.querySelector(query);
      if (found instanceof HTMLInputElement && found.type === 'file') {
        fileInput = found;
        break;
      }
    } catch {
      // Ignore invalid selector on branch
    }
  }

  if (fileInput) {
    try {
      fileInput.files = dt.files;
      fileInput.dispatchEvent(new Event('input', { bubbles: true }));
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise(resolve => setTimeout(resolve, 40));
      if (fileInput.files && fileInput.files.length >= params.attachments.length) {
        return { ok: true, method: 'file_input', count: fileInput.files.length };
      }
      return { ok: false, method: 'file_input', error: 'file_input_rejected_files' };
    } catch (err) {
      return { ok: false, method: 'file_input', error: err instanceof Error ? err.message : String(err) };
    }
  }

  // Fallback: dispatch paste/drop DataTransfer onto resolved composer element
  let target: Element | null = null;
  for (const spec of params.composerSpecs ?? []) {
    if (!spec.css) continue;
    for (const r of roots) {
      try {
        const matches = r.querySelectorAll(spec.css);
        if (matches.length > 0) {
          target = matches[matches.length - 1];
          break;
        }
      } catch {
        // Ignore invalid selector
      }
    }
    if (target) break;
  }
  if (!target) {
    return { ok: false, error: 'no_file_input_found' };
  }

  try {
    (target as HTMLElement).focus?.();
    const pasteEvent = new ClipboardEvent('paste', {
      bubbles: true,
      cancelable: true,
      clipboardData: dt,
    });
    const pasteAccepted = !target.dispatchEvent(pasteEvent);
    if (pasteAccepted) {
      return { ok: true, method: 'composer_paste', count: params.attachments.length };
    }
    const dropEvent = new DragEvent('drop', {
      bubbles: true,
      cancelable: true,
      dataTransfer: dt,
    });
    const dropAccepted = !target.dispatchEvent(dropEvent);
    if (dropAccepted) {
      return { ok: true, method: 'composer_drop', count: params.attachments.length };
    }
  } catch {
    // Fall through to no_file_input_found
  }

  return { ok: false, error: 'no_file_input_found' };
}

export interface RunBridgeShortcutArgs {
  payload?: string;
  attachments?: BridgeAttachment[];
  attachmentSelector?: string;
  sentinel?: string;
  timeout_ms?: number;
  poll_interval_ms?: number;
  stability_ms?: number;
  tail_items?: number;
  max_chars?: number;
  include_full_urls?: boolean;
}

export interface ExecuteBridgeShortcutOptions {
  uploadAttachments?: (
    tabId: number,
    attachments: BridgeAttachment[],
    selector?: string,
  ) => Promise<{ ok: boolean; method?: string; error?: string }>;
  attachSettleMs?: number;
}

export interface RunBridgeShortcutResult {
  ok: boolean;
  shortcut_id: string;
  matched_via?: string;
  method?: string;
  attachments_uploaded?: string[];
  attachment_method?: string;
  verification?: TextVerificationResult;
  wait?: WaitIdleResult;
  output?: string;
  matched_containers?: number;
  error?: string;
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function executeBridgeShortcut(
  tabId: number,
  shortcut: Shortcut,
  args: RunBridgeShortcutArgs,
  signal?: AbortSignal,
  opts?: ExecuteBridgeShortcutOptions,
): Promise<RunBridgeShortcutResult> {
  let matchedVia: string | undefined;
  let fillMethod: string | undefined;
  let verification: TextVerificationResult | undefined;
  let attachmentsUploaded: string[] | undefined;
  let attachmentMethod: string | undefined;
  let baselineAriaBusyCount: number | undefined;
  const composerSpecs = shortcut.locators?.composer;
  const submitSpecs = shortcut.locators?.submit_btn;
  let didSubmit = false;

  // Capture pre-submit ambient aria-busy count so stale permanent aria-busy="true" containers
  // (e.g. SPA wrappers) do not mask real Stop buttons or stall Gate B/Gate C at the deadline.
  if (
    (args.attachments && args.attachments.length > 0) ||
    (typeof args.payload === 'string' && args.payload.length > 0 && composerSpecs?.length)
  ) {
    try {
      const pre = await chromeProbeDom(tabId, {
        scopeSelector: '',
        untilText: '',
        text: '',
        textGone: '',
      });
      if ((pre.strongBusyReasons?.length ?? 0) === 0 && typeof pre.ariaBusyCount === 'number') {
        baselineAriaBusyCount = pre.ariaBusyCount;
      }
    } catch {
      // Best-effort baseline; fall back to counting all aria-busy signals
    }
  }

  if (args.attachments && args.attachments.length > 0) {
    try {
      let uploadOut: { ok: boolean; method?: string; error?: string } | undefined;
      if (opts?.uploadAttachments) {
        uploadOut = await opts.uploadAttachments(tabId, args.attachments, args.attachmentSelector);
      } else {
        const res = await chrome.scripting.executeScript({
          target: { tabId },
          func: pageAttachFiles,
          args: [
            {
              attachments: args.attachments,
              selector: args.attachmentSelector,
              composerSpecs,
            },
          ],
        });
        uploadOut = res?.[0]?.result as { ok: boolean; method?: string; error?: string } | undefined;
      }
      if (!uploadOut?.ok) {
        return {
          ok: false,
          shortcut_id: shortcut.name,
          error: `attachment_upload_failed: ${uploadOut?.error ?? 'unknown upload error'}`,
        };
      }
      attachmentsUploaded = args.attachments.map(a => a.name);
      attachmentMethod = uploadOut.method;
      await abortableSleep(opts?.attachSettleMs ?? 400, signal);
    } catch (err) {
      return {
        ok: false,
        shortcut_id: shortcut.name,
        error: `attachment_upload_failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  if (typeof args.payload === 'string' && args.payload.length > 0 && composerSpecs?.length) {
    const fillRes = await chrome.scripting.executeScript({
      target: { tabId },
      func: pageFillByLocatorAndSubmit,
      args: [{ specs: composerSpecs, submitSpecs, payload: args.payload, submit: true }],
    });
    const out = fillRes?.[0]?.result as
      | {
          ok: boolean;
          matched_via?: string;
          method?: string;
          verification?: TextVerificationResult;
          error?: string;
        }
      | undefined;
    if (!out?.ok) {
      return {
        ok: false,
        shortcut_id: shortcut.name,
        ...(out?.matched_via ? { matched_via: out.matched_via } : {}),
        ...(out?.method ? { method: out.method } : {}),
        ...(out?.verification ? { verification: out.verification } : {}),
        error: out?.error ?? 'Failed to fill composer locator',
      };
    }
    matchedVia = out.matched_via;
    fillMethod = out.method;
    verification = out.verification;
    didSubmit = true;
  }

  const wp: WaitPolicy = shortcut.waitPolicy ?? {};
  const waitRes = await runWaitIdle(
    tabId,
    {
      mode: 'idle',
      until_text: args.sentinel,
      poll_interval_ms: args.poll_interval_ms ?? wp.pollMs ?? 7_000,
      stability_ms: args.stability_ms ?? wp.stabilityMs ?? 15_000,
      min_initial_grace_ms: wp.minInitialGraceMs ?? 2_500,
      require_change: didSubmit,
      timeout_ms: args.timeout_ms ?? wp.maxWaitMs ?? 120_000,
      require_not_busy: wp.requireNotBusy !== false,
      baseline_aria_busy_count: baselineAriaBusyCount,
    },
    chromeProbeDom,
    signal,
  );

  const responseCss = shortcut.locators?.response_containers?.find(l => l.css)?.css;
  const includeFullUrls = Boolean(args.include_full_urls);
  let output = '';
  let matchedContainers: number | undefined;

  if (responseCss) {
    let extracted = await chromeScopedExtract(tabId, {
      selector: responseCss,
      tail_items: args.tail_items ?? 1,
      max_chars: args.max_chars ?? 20_000,
      position: 'bottom',
      include_full_urls: includeFullUrls,
    });
    if (extracted.matched_count === 0 || !extracted.content.trim()) {
      extracted = await chromeScopedExtract(tabId, {
        selector: "main, [role='main'], body",
        tail_items: 1,
        max_chars: args.max_chars ?? 20_000,
        position: 'bottom',
        include_full_urls: includeFullUrls,
      });
    }
    matchedContainers = extracted.matched_count;
    output = extracted.content;
  }

  return {
    ok: true,
    shortcut_id: shortcut.name,
    ...(matchedVia ? { matched_via: matchedVia } : {}),
    ...(fillMethod ? { method: fillMethod } : {}),
    ...(attachmentsUploaded ? { attachments_uploaded: attachmentsUploaded } : {}),
    ...(attachmentMethod ? { attachment_method: attachmentMethod } : {}),
    ...(verification ? { verification } : {}),
    wait: waitRes,
    output,
    ...(matchedContainers !== undefined ? { matched_containers: matchedContainers } : {}),
  };
}
