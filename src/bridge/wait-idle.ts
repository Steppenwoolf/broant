/**
 * Pause-safe, extension-local 3-Gate DOM idle watcher for long-running dynamic pages
 * (e.g. reasoning LLMs, CI logs, SQL notebooks) without site-specific hardcoding.
 *
 * Gate A: Absence of generic busy signals (aria-busy, progressbar, data-streaming, Stop/Cancel button).
 * Gate B: Optional positive sentinel (until_text) fast-path exit once Gate A is clear.
 * Gate C: Scope text length + FNV-1a hash unchanged for stability_ms after initial grace or change.
 */

export interface WaitIdleArgs {
  mode?: 'idle' | 'text' | 'text_gone' | 'url';
  text?: string;
  text_gone?: string;
  url?: string;
  until_text?: string;
  scope_selector?: string;
  poll_interval_ms?: number;
  stability_ms?: number;
  min_initial_grace_ms?: number;
  timeout_ms?: number;
  require_not_busy?: boolean;
}

export interface DomProbeSample {
  url: string;
  textLen: number;
  hash: string;
  busyReasons: string[];
  sentinelMatched: boolean;
  textMatched: boolean;
  textGoneMatched: boolean;
}

export interface WaitIdleResult {
  status: 'done' | 'still_generating' | 'timeout';
  reason: string;
  elapsed_ms: number;
  ticks: number;
  text_len: number;
  busy_reasons: string[];
  changed_since_start: boolean;
}

export type ProbeFn = (tabId: number, args: {
  scopeSelector: string;
  untilText: string;
  text: string;
  textGone: string;
}) => Promise<DomProbeSample>;

export function clampWaitIdleOptions(args: WaitIdleArgs) {
  const pollIntervalMs = Math.min(15_000, Math.max(5_000, args.poll_interval_ms ?? 7_000));
  const stabilityMs = Math.min(120_000, Math.max(5_000, args.stability_ms ?? 15_000));
  const minInitialGraceMs = Math.min(30_000, Math.max(0, args.min_initial_grace_ms ?? 2_500));
  const timeoutMs = Math.min(420_000, Math.max(5_000, args.timeout_ms ?? 120_000));
  const requireNotBusy = args.require_not_busy !== false;
  return { pollIntervalMs, stabilityMs, minInitialGraceMs, timeoutMs, requireNotBusy };
}

/**
 * Pure, self-contained function injected into the page via chrome.scripting.executeScript.
 * Must not reference any outer module symbols.
 */
export function pageDomProbe(params: {
  scopeSelector: string;
  untilText: string;
  text: string;
  textGone: string;
}): DomProbeSample {
  const isVisible = (el: Element): boolean => {
    const htmlEl = el as HTMLElement;
    const style = window.getComputedStyle(htmlEl);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) {
      return false;
    }
    const rect = htmlEl.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };

  const queryAllDeep = (root: ParentNode, selector: string): Element[] => {
    const results: Element[] = [];
    const stack: ParentNode[] = [root];
    const visited = new Set<ParentNode>();
    while (stack.length > 0) {
      const current = stack.pop()!;
      if (visited.has(current)) continue;
      visited.add(current);
      try {
        results.push(...Array.from(current.querySelectorAll(selector)));
      } catch {
        // Ignore invalid selector on a branch
      }
      const all = current.querySelectorAll('*');
      for (let i = 0; i < all.length; i++) {
        const sr = (all[i] as HTMLElement).shadowRoot;
        if (sr && !visited.has(sr)) {
          stack.push(sr);
        }
      }
    }
    return results;
  };

  let scopeNodes: Element[] = [];
  if (params.scopeSelector) {
    scopeNodes = queryAllDeep(document, params.scopeSelector);
  }
  const scopeRoot: ParentNode = scopeNodes.length > 0 ? scopeNodes[scopeNodes.length - 1] : document;
  const scopeText =
    scopeNodes.length > 0
      ? scopeNodes.map(n => (n.textContent ?? '')).join('\n')
      : (document.body?.innerText ?? document.body?.textContent ?? '');

  // FNV-1a 32-bit hash over normalized length + head/mid/tail slices for fast change detection
  let h = 0x811c9dc5;
  const len = scopeText.length;
  const step = len > 16_000 ? Math.floor(len / 8_000) : 1;
  for (let i = 0; i < len; i += step) {
    h ^= scopeText.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  const hash = (h >>> 0).toString(16).padStart(8, '0');

  // Gate A: Universal busy indicators
  const busyReasons: string[] = [];
  const busyEls = queryAllDeep(
    scopeRoot,
    '[aria-busy="true"], [role="progressbar"], [data-streaming="true"], [data-is-streaming="true"]',
  );
  for (const el of busyEls) {
    if (isVisible(el)) {
      const tag = el.tagName.toLowerCase();
      const role = el.getAttribute('role') || el.getAttribute('aria-busy') || 'streaming';
      busyReasons.push(`${tag}:${role}`);
      if (busyReasons.length >= 3) break;
    }
  }

  if (busyReasons.length < 3) {
    const stopRe = /^(stop|cancel|abort|зупинити|скасувати|abbrechen)\b/i;
    const buttons = queryAllDeep(document, 'button, [role="button"]');
    for (const btn of buttons) {
      if (!isVisible(btn)) continue;
      if ((btn as HTMLButtonElement).disabled || btn.getAttribute('aria-disabled') === 'true') continue;
      const label = (btn.getAttribute('aria-label') || btn.getAttribute('title') || btn.textContent || '').trim();
      if (label && label.length <= 40 && stopRe.test(label)) {
        busyReasons.push(`button:${label.slice(0, 24)}`);
        break;
      }
    }
  }

  return {
    url: location.href,
    textLen: len,
    hash,
    busyReasons,
    sentinelMatched: Boolean(params.untilText && scopeText.includes(params.untilText)),
    textMatched: Boolean(params.text && scopeText.includes(params.text)),
    textGoneMatched: Boolean(params.textGone && !scopeText.includes(params.textGone)),
  };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal?.aborted) return resolve();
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

export async function runWaitIdle(
  tabId: number,
  args: WaitIdleArgs,
  probeFn: ProbeFn,
  signal?: AbortSignal,
  nowFn: () => number = Date.now,
  sleepFn: (ms: number, sig?: AbortSignal) => Promise<void> = sleep,
): Promise<WaitIdleResult> {
  const mode = args.mode ?? 'idle';
  const opts = clampWaitIdleOptions(args);
  const start = nowFn();

  let ticks = 0;
  let initialHash: string | null = null;
  let initialLen: number | null = null;
  let lastHash = '';
  let lastLen = 0;
  let lastChangeAt = start;
  let changedSinceStart = false;
  let lastSample: DomProbeSample | null = null;

  while (true) {
    if (signal?.aborted) {
      return {
        status: lastSample?.busyReasons.length ? 'still_generating' : 'timeout',
        reason: 'aborted',
        elapsed_ms: Math.max(0, nowFn() - start),
        ticks,
        text_len: lastSample?.textLen ?? 0,
        busy_reasons: lastSample?.busyReasons ?? [],
        changed_since_start: changedSinceStart,
      };
    }

    const sample = await probeFn(tabId, {
      scopeSelector: args.scope_selector ?? '',
      untilText: args.until_text ?? '',
      text: args.text ?? '',
      textGone: args.text_gone ?? '',
    });
    ticks++;
    lastSample = sample;
    const now = nowFn();
    const elapsed = Math.max(0, now - start);
    const isBusy = opts.requireNotBusy && sample.busyReasons.length > 0;

    if (initialHash === null) {
      initialHash = sample.hash;
      initialLen = sample.textLen;
      lastHash = sample.hash;
      lastLen = sample.textLen;
      lastChangeAt = now;
    } else {
      if (sample.hash !== initialHash || sample.textLen !== initialLen) {
        changedSinceStart = true;
      }
      if (sample.hash !== lastHash || sample.textLen !== lastLen) {
        lastHash = sample.hash;
        lastLen = sample.textLen;
        lastChangeAt = now;
      }
    }

    // Direct non-idle modes
    if (mode === 'url' && args.url && sample.url.includes(args.url)) {
      return {
        status: 'done',
        reason: 'url_matched',
        elapsed_ms: elapsed,
        ticks,
        text_len: sample.textLen,
        busy_reasons: sample.busyReasons,
        changed_since_start: changedSinceStart,
      };
    }
    if (mode === 'text' && args.text && sample.textMatched && !isBusy) {
      return {
        status: 'done',
        reason: 'text_matched',
        elapsed_ms: elapsed,
        ticks,
        text_len: sample.textLen,
        busy_reasons: sample.busyReasons,
        changed_since_start: changedSinceStart,
      };
    }
    if (mode === 'text_gone' && args.text_gone && sample.textGoneMatched && !isBusy) {
      return {
        status: 'done',
        reason: 'text_gone',
        elapsed_ms: elapsed,
        ticks,
        text_len: sample.textLen,
        busy_reasons: sample.busyReasons,
        changed_since_start: changedSinceStart,
      };
    }

    // Gate B: Positive sentinel fast-path exit
    if (args.until_text && sample.sentinelMatched && !isBusy) {
      return {
        status: 'done',
        reason: 'sentinel_matched',
        elapsed_ms: elapsed,
        ticks,
        text_len: sample.textLen,
        busy_reasons: sample.busyReasons,
        changed_since_start: changedSinceStart,
      };
    }

    // Gate C: Mutation quiescence (only after Gate A clear and initial grace / change)
    if (mode === 'idle' && !isBusy) {
      const stableFor = now - lastChangeAt;
      const pastGrace = changedSinceStart || elapsed >= opts.minInitialGraceMs;
      if (pastGrace && stableFor >= opts.stabilityMs) {
        return {
          status: 'done',
          reason: 'quiescent',
          elapsed_ms: elapsed,
          ticks,
          text_len: sample.textLen,
          busy_reasons: [],
          changed_since_start: changedSinceStart,
        };
      }
    }

    if (elapsed >= opts.timeoutMs) {
      return {
        status: sample.busyReasons.length > 0 ? 'still_generating' : 'timeout',
        reason: sample.busyReasons.length > 0 ? 'busy_at_deadline' : 'deadline_reached',
        elapsed_ms: elapsed,
        ticks,
        text_len: sample.textLen,
        busy_reasons: sample.busyReasons,
        changed_since_start: changedSinceStart,
      };
    }

    const remainingMs = Math.max(0, opts.timeoutMs - elapsed);
    await sleepFn(Math.min(opts.pollIntervalMs, remainingMs), signal);
  }
}

export async function chromeProbeDom(
  tabId: number,
  params: { scopeSelector: string; untilText: string; text: string; textGone: string },
): Promise<DomProbeSample> {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    func: pageDomProbe,
    args: [params],
  });
  const sample = results?.[0]?.result as DomProbeSample | undefined;
  if (!sample) {
    throw new Error(`DOM probe returned no result for tab ${tabId}`);
  }
  return sample;
}
