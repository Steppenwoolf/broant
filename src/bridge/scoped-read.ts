/**
 * Universal scoped DOM text extraction (selector + tail_items) with open Shadow DOM traversal.
 * Works for logs, tables, email threads, articles, or chat replies without site-specific hardcoding.
 */

export interface ScopedReadArgs {
  selector: string;
  tail_items?: number;
  max_chars?: number;
  offset?: number;
  position?: 'top' | 'bottom' | 'viewport';
}

export interface ScopedReadResult {
  selector: string;
  matched_count: number;
  returned_count: number;
  content: string;
  offset: number;
  remaining: number;
  total_chars: number;
}

/**
 * Pure, self-contained DOM extractor injected via chrome.scripting.executeScript.
 */
export function pageScopedExtract(params: {
  selector: string;
  tailItems: number;
  maxChars: number;
  offset: number;
  position: string;
}): ScopedReadResult {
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
        // Ignore invalid selector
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

  const allMatches = queryAllDeep(document, params.selector);
  const selected =
    params.tailItems > 0 && allMatches.length > params.tailItems
      ? allMatches.slice(allMatches.length - params.tailItems)
      : allMatches;

  const fullText = selected
    .map(el => ((el as HTMLElement).innerText ?? el.textContent ?? '').trim())
    .filter(Boolean)
    .join('\n\n---\n\n');

  const maxChars = Math.max(100, params.maxChars);
  let startOffset = Math.max(0, params.offset);
  let slice = '';
  let remaining = 0;

  if (params.position === 'bottom') {
    startOffset = Math.max(0, fullText.length - maxChars);
    slice = fullText.slice(startOffset);
    remaining = 0;
  } else {
    slice = fullText.slice(startOffset, startOffset + maxChars);
    remaining = Math.max(0, fullText.length - (startOffset + slice.length));
  }

  return {
    selector: params.selector,
    matched_count: allMatches.length,
    returned_count: selected.length,
    content: slice,
    offset: startOffset,
    remaining,
    total_chars: fullText.length,
  };
}

export async function chromeScopedExtract(tabId: number, args: ScopedReadArgs): Promise<ScopedReadResult> {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    func: pageScopedExtract,
    args: [
      {
        selector: args.selector,
        tailItems: args.tail_items ?? 0,
        maxChars: args.max_chars ?? 20_000,
        offset: args.offset ?? 0,
        position: args.position ?? 'bottom',
      },
    ],
  });
  const res = results?.[0]?.result as ScopedReadResult | undefined;
  if (!res) {
    throw new Error(`Scoped extraction returned no result for tab ${tabId}`);
  }
  return res;
}
