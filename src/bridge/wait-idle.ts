/**
 * Pause-safe, zero-reflow extension-local 3-Gate DOM idle watcher for long-running dynamic pages
 * (e.g. reasoning LLMs, CI logs, SQL notebooks) without site-specific hardcoding.
 *
 * Gate A: Absence of generic busy signals (aria-busy, progressbar, data-streaming, Stop/Cancel button).
 * Gate B: Optional positive sentinel (until_text) fast-path exit once Gate A is clear.
 * Gate C: Zero-reflow scope textContent.length + tail 16KB FNV-1a hash + childElementCount
 *         unchanged for stability_ms after change/busy transition (or initial grace if require_change=false).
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
  initial_change_timeout_ms?: number;
  require_change?: boolean;
  timeout_ms?: number;
  require_not_busy?: boolean;
  baseline_aria_busy_count?: number;
}

export interface DomProbeSample {
  url: string;
  textLen: number;
  childCount: number;
  hash: string;
  busyReasons: string[];
  strongBusyReasons?: string[];
  ariaBusyReasons?: string[];
  ariaBusyCount?: number;
  sentinelCount: number;
  textMatched: boolean;
  textGoneMatched: boolean;
}

export interface WaitIdleResult {
  status: 'done' | 'still_generating' | 'no_change' | 'timeout';
  reason: string;
  elapsed_ms: number;
  ticks: number;
  text_len: number;
  busy_reasons: string[];
  changed_since_start: boolean;
  ever_saw_busy: boolean;
}

export type ProbeFn = (
  tabId: number,
  args: {
    scopeSelector: string;
    untilText: string;
    text: string;
    textGone: string;
  },
) => Promise<DomProbeSample>;

export function clampWaitIdleOptions(args: WaitIdleArgs) {
  const pollIntervalMs = Math.min(15_000, Math.max(5_000, args.poll_interval_ms ?? 7_000));
  const stabilityMs = Math.min(120_000, Math.max(5_000, args.stability_ms ?? 15_000));
  const minInitialGraceMs = Math.min(30_000, Math.max(0, args.min_initial_grace_ms ?? 2_500));
  const initialChangeTimeoutMs = Math.min(120_000, Math.max(5_000, args.initial_change_timeout_ms ?? 45_000));
  const timeoutMs = Math.min(420_000, Math.max(5_000, args.timeout_ms ?? 120_000));
  const requireNotBusy = args.require_not_busy !== false;
  const requireChange = Boolean(args.require_change);
  return {
    pollIntervalMs,
    stabilityMs,
    minInitialGraceMs,
    initialChangeTimeoutMs,
    timeoutMs,
    requireNotBusy,
    requireChange,
  };
}

/**
 * Pure, self-contained, zero-reflow function injected into the page via chrome.scripting.executeScript.
 * Uses textContent (never document.body.innerText) and a single targeted selector pass per root.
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
    if (rect.width <= 0 || rect.height <= 0) {
      return false;
    }
    // Check ancestor visibility / inert / aria-hidden (opacity does not inherit in getComputedStyle)
    let cur: Node | null = htmlEl;
    while (cur) {
      if (cur instanceof Element) {
        if (cur.hasAttribute('inert') || cur.getAttribute('aria-hidden') === 'true') {
          return false;
        }
        if (cur !== htmlEl) {
          const ps = window.getComputedStyle(cur);
          if (ps.display === 'none' || ps.visibility === 'hidden' || Number(ps.opacity) === 0) {
            return false;
          }
        }
        cur = cur.parentNode;
      } else if (cur instanceof ShadowRoot) {
        cur = cur.host;
      } else {
        break;
      }
    }
    return true;
  };

  // Collect document + open shadow roots (only inspect elements that may host shadow DOM)
  const roots: ParentNode[] = [document];
  const visited = new Set<ParentNode>([document]);
  const collectShadows = (root: ParentNode) => {
    const candidates = root.querySelectorAll('*');
    for (let i = 0; i < candidates.length; i++) {
      const el = candidates[i] as HTMLElement;
      if (el.shadowRoot && !visited.has(el.shadowRoot)) {
        visited.add(el.shadowRoot);
        roots.push(el.shadowRoot);
        collectShadows(el.shadowRoot);
      }
    }
  };
  collectShadows(document);

  let scopeRoot: Element | null = null;
  if (params.scopeSelector) {
    for (const r of roots) {
      try {
        const found = r.querySelectorAll(params.scopeSelector);
        if (found.length > 0) scopeRoot = found[found.length - 1];
      } catch {
        // Ignore invalid selector
      }
    }
  }

  const targetNode: ParentNode = scopeRoot ?? document.body ?? document;
  // Zero-reflow text read: textContent avoids synchronous Blink layout recalculation on ~1 MB pages
  const fullText = (targetNode as Node).textContent ?? '';
  const len = fullText.length;
  const childCount = scopeRoot ? scopeRoot.childElementCount : (document.body?.childElementCount ?? 0);

  // Fast FNV-1a 32-bit hash over the last 16 KB (streaming appends mutate the tail)
  const tailStart = len > 16_384 ? len - 16_384 : 0;
  let h = 0x811c9dc5;
  for (let i = tailStart; i < len; i++) {
    h ^= fullText.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  const hash = (h >>> 0).toString(16).padStart(8, '0');

  // Gate A: Single native selector pass per root for strong busy signals and aria-busy="true".
  // Keep strong signals (Stop/Cancel button, progressbar, data-streaming) separate so stale
  // ambient aria-busy="true" containers can never hide a real Stop button or stop counting.
  const strongBusyReasons: string[] = [];
  const ariaBusyReasons: string[] = [];
  let ariaBusyCount = 0;
  const stopRe = /(?:^|[\s\-_:])(stop|cancel|abort|зупинити|скасувати|abbrechen)(?:$|[\s\-_:])/i;
  const busyQuery =
    '[aria-busy="true"], [role="progressbar"], [data-streaming="true"], [data-is-streaming="true"], button, [role="button"]';

  for (const r of roots) {
    const matched = r.querySelectorAll(busyQuery);
    for (let i = 0; i < matched.length; i++) {
      const el = matched[i];
      const tag = el.tagName.toLowerCase();
      const isControl = tag === 'button' || el.getAttribute('role') === 'button';

      if (!isControl) {
        const role = el.getAttribute('role');
        const isStreaming =
          el.getAttribute('data-streaming') === 'true' || el.getAttribute('data-is-streaming') === 'true';
        const isProgress = role === 'progressbar';
        const isAriaBusy = el.getAttribute('aria-busy') === 'true';
        if (!isVisible(el)) continue;

        if (isProgress || isStreaming) {
          if (strongBusyReasons.length < 3) {
            strongBusyReasons.push(`${tag}:${isProgress ? 'progressbar' : 'streaming'}`);
          }
        } else if (isAriaBusy) {
          ariaBusyCount++;
          if (ariaBusyReasons.length < 3) {
            ariaBusyReasons.push(`${tag}:aria-busy`);
          }
        }
        continue;
      }

      if (strongBusyReasons.length >= 3) continue;
      if ((el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true') continue;
      const rawLabel = (el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent || '')
        .replace(/\s+/g, ' ')
        .trim();
      if (rawLabel && rawLabel.length <= 48 && stopRe.test(rawLabel) && isVisible(el)) {
        strongBusyReasons.push(`button:${rawLabel.slice(0, 24)}`);
      }
    }
  }
  const busyReasons = [...strongBusyReasons, ...ariaBusyReasons].slice(0, 3);

  let sentinelCount = 0;
  if (params.untilText) {
    let idx = 0;
    while ((idx = fullText.indexOf(params.untilText, idx)) !== -1) {
      sentinelCount++;
      idx += params.untilText.length;
    }
  }

  return {
    url: location.href,
    textLen: len,
    childCount,
    hash,
    busyReasons,
    strongBusyReasons,
    ariaBusyReasons,
    ariaBusyCount,
    sentinelCount,
    textMatched: Boolean(params.text && fullText.includes(params.text)),
    textGoneMatched: Boolean(params.textGone && !fullText.includes(params.textGone)),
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

export function getActiveBusyReasons(sample: DomProbeSample, baselineAriaBusyCount?: number): string[] {
  if (sample.strongBusyReasons === undefined || sample.ariaBusyCount === undefined) {
    return sample.busyReasons;
  }
  const ariaActive =
    baselineAriaBusyCount === undefined ? sample.ariaBusyCount > 0 : sample.ariaBusyCount > baselineAriaBusyCount;
  if (!ariaActive) return sample.strongBusyReasons;
  return [...sample.strongBusyReasons, ...(sample.ariaBusyReasons ?? [])].slice(0, 3);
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
  let initialChildren: number | null = null;
  let initialSentinelCount = 0;
  let lastHash = '';
  let lastLen = 0;
  let lastChildren = 0;
  let lastChangeAt = start;
  let changedSinceStart = false;
  let everSawBusy = false;
  let lastSample: DomProbeSample | null = null;
  let lastActiveBusy: string[] = [];

  while (true) {
    if (signal?.aborted) {
      return {
        status: lastActiveBusy.length ? 'still_generating' : 'timeout',
        reason: 'aborted',
        elapsed_ms: Math.max(0, nowFn() - start),
        ticks,
        text_len: lastSample?.textLen ?? 0,
        busy_reasons: lastActiveBusy,
        changed_since_start: changedSinceStart,
        ever_saw_busy: everSawBusy,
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
    const activeBusy = getActiveBusyReasons(sample, args.baseline_aria_busy_count);
    lastActiveBusy = activeBusy;
    const now = nowFn();
    const elapsed = Math.max(0, now - start);
    const isBusy = opts.requireNotBusy && activeBusy.length > 0;
    if (isBusy) {
      everSawBusy = true;
    } else if (everSawBusy) {
      // Transition from busy -> not busy counts as genuine progress even if text stayed brief
      changedSinceStart = true;
    }

    if (initialHash === null) {
      initialHash = sample.hash;
      initialLen = sample.textLen;
      initialChildren = sample.childCount;
      initialSentinelCount = sample.sentinelCount;
      lastHash = sample.hash;
      lastLen = sample.textLen;
      lastChildren = sample.childCount;
      lastChangeAt = now;
    } else {
      if (sample.hash !== initialHash || sample.textLen !== initialLen || sample.childCount !== initialChildren) {
        changedSinceStart = true;
      }
      if (sample.hash !== lastHash || sample.textLen !== lastLen || sample.childCount !== lastChildren) {
        lastHash = sample.hash;
        lastLen = sample.textLen;
        lastChildren = sample.childCount;
        lastChangeAt = now;
      }
    }

    if (mode === 'url' && args.url && sample.url.includes(args.url)) {
      return {
        status: 'done',
        reason: 'url_matched',
        elapsed_ms: elapsed,
        ticks,
        text_len: sample.textLen,
        busy_reasons: activeBusy,
        changed_since_start: changedSinceStart,
        ever_saw_busy: everSawBusy,
      };
    }
    if (mode === 'text' && args.text && sample.textMatched && !isBusy) {
      return {
        status: 'done',
        reason: 'text_matched',
        elapsed_ms: elapsed,
        ticks,
        text_len: sample.textLen,
        busy_reasons: activeBusy,
        changed_since_start: changedSinceStart,
        ever_saw_busy: everSawBusy,
      };
    }
    if (mode === 'text_gone' && args.text_gone && sample.textGoneMatched && !isBusy) {
      return {
        status: 'done',
        reason: 'text_gone',
        elapsed_ms: elapsed,
        ticks,
        text_len: sample.textLen,
        busy_reasons: activeBusy,
        changed_since_start: changedSinceStart,
        ever_saw_busy: everSawBusy,
      };
    }

    // Gate B: Positive sentinel fast-path exit (ignore occurrences already present in prompt)
    const newSentinel = opts.requireChange ? sample.sentinelCount > initialSentinelCount : sample.sentinelCount > 0;
    if (args.until_text && newSentinel && !isBusy) {
      return {
        status: 'done',
        reason: 'sentinel_matched',
        elapsed_ms: elapsed,
        ticks,
        text_len: sample.textLen,
        busy_reasons: activeBusy,
        changed_since_start: changedSinceStart,
        ever_saw_busy: everSawBusy,
      };
    }

    // Gate C: Mutation quiescence
    if (mode === 'idle' && !isBusy) {
      const stableFor = now - lastChangeAt;
      if (opts.requireChange && !changedSinceStart && !everSawBusy) {
        if (elapsed >= opts.initialChangeTimeoutMs) {
          return {
            status: 'no_change',
            reason: 'no_mutation_or_busy_signal',
            elapsed_ms: elapsed,
            ticks,
            text_len: sample.textLen,
            busy_reasons: [],
            changed_since_start: false,
            ever_saw_busy: false,
          };
        }
      } else {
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
            ever_saw_busy: everSawBusy,
          };
        }
      }
    }

    if (elapsed >= opts.timeoutMs) {
      return {
        status: activeBusy.length > 0 ? 'still_generating' : 'timeout',
        reason: activeBusy.length > 0 ? 'busy_at_deadline' : 'deadline_reached',
        elapsed_ms: elapsed,
        ticks,
        text_len: sample.textLen,
        busy_reasons: activeBusy,
        changed_since_start: changedSinceStart,
        ever_saw_busy: everSawBusy,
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
