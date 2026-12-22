/**
 * Universal declarative shortcut runner for MCP Agent Bridge.
 * Keeps BroAnt core 100% domain-agnostic while letting SKILL.md Shortcuts define
 * semantic locators, wait policies, and scoped extractors executed in 1 MCP call.
 */
import type { LocatorSpec, Shortcut, WaitPolicy } from '@src/store/shortcuts';
import { listShortcuts } from '@src/store/shortcuts';
import { compactUrlsInText } from './url-compact';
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
        { css: "[data-message-author-role='assistant'], message-content, main article, [role='article']" },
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
  payload: string;
  submit: boolean;
}): { ok: boolean; matched_via?: string; error?: string } {
  const isVisible = (el: Element): boolean => {
    const htmlEl = el as HTMLElement;
    const style = window.getComputedStyle(htmlEl);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
    const rect = htmlEl.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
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

  const elements = allDeep(document);
  let target: Element | null = null;
  let matchedVia = '';

  for (const spec of params.specs) {
    if (spec.role || spec.name) {
      const wantedRole = spec.role?.toLowerCase();
      const nameRe = spec.name ? new RegExp(spec.name, 'i') : null;
      const matches = elements.filter(el => {
        if (!isVisible(el)) return false;
        if (wantedRole && getRole(el) !== wantedRole) return false;
        if (nameRe && !nameRe.test(getAccessibleName(el))) return false;
        return true;
      });
      if (matches.length > 0) {
        target = matches[matches.length - 1];
        matchedVia = `semantic(role=${wantedRole ?? '*'},name=${spec.name ?? '*'})`;
        break;
      }
    }
    if (spec.attr && Object.keys(spec.attr).length > 0) {
      const entries = Object.entries(spec.attr);
      const matches = elements.filter(
        el => isVisible(el) && entries.every(([k, v]) => el.getAttribute(k) === v),
      );
      if (matches.length > 0) {
        target = matches[matches.length - 1];
        matchedVia = `attr(${entries.map(([k, v]) => `${k}=${v}`).join(',')})`;
        break;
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
        target = matches[matches.length - 1];
        matchedVia = `css(${spec.css})`;
        break;
      }
    }
  }

  if (!target) {
    return { ok: false, error: 'No visible element matched any LocatorSpec fallback' };
  }

  const htmlTarget = target as HTMLElement;
  htmlTarget.focus();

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
    // contenteditable / rich-textarea
    const sel = window.getSelection();
    if (sel) {
      const range = document.createRange();
      range.selectNodeContents(htmlTarget);
      sel.removeAllRanges();
      sel.addRange(range);
    }
    const inserted = document.execCommand?.('insertText', false, params.payload);
    if (!inserted) {
      htmlTarget.textContent = params.payload;
      htmlTarget.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: params.payload }));
    }
  }

  if (params.submit) {
    htmlTarget.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }),
    );
    htmlTarget.dispatchEvent(
      new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }),
    );
  }

  return { ok: true, matched_via: matchedVia };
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

  if (typeof args.payload === 'string' && args.payload.length > 0 && composerSpecs?.length) {
    const fillRes = await chrome.scripting.executeScript({
      target: { tabId },
      func: pageFillByLocatorAndSubmit,
      args: [{ specs: composerSpecs, payload: args.payload, submit: true }],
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
    const extracted = await chromeScopedExtract(tabId, {
      selector: responseCss,
      tail_items: args.tail_items ?? 1,
      max_chars: args.max_chars ?? 20_000,
      position: 'bottom',
    });
    matchedContainers = extracted.matched_count;
    output = includeFullUrls ? extracted.content : compactUrlsInText(extracted.content, 160);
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
