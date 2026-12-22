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
    const clean = p.trim().toLowerCase().replace(/^https?:\/\//, '').split('/')[0];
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
export function pageFillByLocatorAndSubmit(params: {
  specs: LocatorSpec[];
  submitSpecs?: LocatorSpec[];
  payload: string;
  submit: boolean;
}): { ok: boolean; matched_via?: string; submitted_via?: string; length_ok?: boolean; error?: string } {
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
          return { el: matches[matches.length - 1], via: `semantic(role=${wantedRole ?? '*'},name=${spec.name ?? '*'})` };
        }
      }
      if (spec.attr && Object.keys(spec.attr).length > 0) {
        const entries = Object.entries(spec.attr);
        const matches = elements.filter(
          el => isVisible(el) && entries.every(([k, v]) => el.getAttribute(k) === v),
        );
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

  const readBackLen = (): number => {
    if (target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement) {
      return target.value.length;
    }
    return (htmlTarget.textContent ?? '').length;
  };

  // Chunked insertion to avoid >6KB truncation in modern editors
  const chunkSize = 2000;
  if (target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement) {
    const proto = target instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) {
      setter.call(target, params.payload);
    } else {
      target.value = params.payload;
    }
    target.dispatchEvent(new Event('input', { bubbles: true }));
    target.dispatchEvent(new Event('change', { bubbles: true }));
  } else {
    const sel = window.getSelection();
    if (sel) {
      const range = document.createRange();
      range.selectNodeContents(htmlTarget);
      sel.removeAllRanges();
      sel.addRange(range);
    }
    let insertedAll = true;
    for (let i = 0; i < params.payload.length; i += chunkSize) {
      let end = Math.min(i + chunkSize, params.payload.length);
      if (end < params.payload.length) {
        const code = params.payload.charCodeAt(end - 1);
        if (code >= 0xd800 && code <= 0xdbff) end -= 1;
      }
      const chunk = params.payload.slice(i, end);
      const ok = document.execCommand?.('insertText', false, chunk);
      if (!ok) {
        insertedAll = false;
        break;
      }
      i = end - chunkSize;
    }
    if (!insertedAll) {
      htmlTarget.textContent = params.payload;
      htmlTarget.dispatchEvent(
        new InputEvent('input', { bubbles: true, inputType: 'insertText', data: params.payload }),
      );
    }
  }

  const actualLen = readBackLen();
  const minExpected = Math.floor(params.payload.length * 0.95);
  const lengthOk = actualLen >= minExpected;
  if (!lengthOk) {
    return {
      ok: false,
      matched_via: found.via,
      length_ok: false,
      error: `Fill read-back truncated: got ${actualLen}/${params.payload.length} chars (<95%)`,
    };
  }

  let submittedVia: string | undefined;
  if (params.submit) {
    const submitMatch = params.submitSpecs?.length ? findBySpecs(allDeep(document), params.submitSpecs) : null;
    if (submitMatch && !(submitMatch.el as HTMLButtonElement).disabled && submitMatch.el.getAttribute('aria-disabled') !== 'true') {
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

  return { ok: true, matched_via: found.via, submitted_via: submittedVia, length_ok: true };
}

export interface RunBridgeShortcutArgs {
  payload?: string;
  sentinel?: string;
  timeout_ms?: number;
  poll_interval_ms?: number;
  stability_ms?: number;
  tail_items?: number;
  max_chars?: number;
  include_full_urls?: boolean;
}

export interface RunBridgeShortcutResult {
  ok: boolean;
  shortcut_id: string;
  matched_via?: string;
  wait?: WaitIdleResult;
  output?: string;
  matched_containers?: number;
  error?: string;
}

export async function executeBridgeShortcut(
  tabId: number,
  shortcut: Shortcut,
  args: RunBridgeShortcutArgs,
  signal?: AbortSignal,
): Promise<RunBridgeShortcutResult> {
  let matchedVia: string | undefined;
  const composerSpecs = shortcut.locators?.composer;
  const submitSpecs = shortcut.locators?.submit_btn;
  let didSubmit = false;

  if (typeof args.payload === 'string' && args.payload.length > 0 && composerSpecs?.length) {
    const fillRes = await chrome.scripting.executeScript({
      target: { tabId },
      func: pageFillByLocatorAndSubmit,
      args: [{ specs: composerSpecs, submitSpecs, payload: args.payload, submit: true }],
    });
    const out = fillRes?.[0]?.result as { ok: boolean; matched_via?: string; error?: string } | undefined;
    if (!out?.ok) {
      return {
        ok: false,
        shortcut_id: shortcut.name,
        error: out?.error ?? 'Failed to fill composer locator',
      };
    }
    matchedVia = out.matched_via;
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
    if (extracted.matched_count === 0) {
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
    wait: waitRes,
    output,
    ...(matchedContainers !== undefined ? { matched_containers: matchedContainers } : {}),
  };
}
