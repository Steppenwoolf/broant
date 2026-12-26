/**
 * Universal scoped DOM text extraction (selector + tail_items) with open Shadow DOM traversal.
 * Compacts long inline URLs BEFORE position/max_chars slicing so prose is never starved by URL bloat.
 */
import { compactUrlsInText } from './url-compact';

export interface ScopedReadArgs {
  selector: string;
  tail_items?: number;
  max_chars?: number;
  offset?: number;
  position?: 'top' | 'bottom' | 'viewport';
  include_full_urls?: boolean;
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
 * Returns full selected text so URL compaction can run BEFORE slicing.
 */
export function pageScopedExtractRaw(params: {
  selector: string;
  tailItems: number;
}): { selector: string; matched_count: number; returned_count: number; fullText: string } {
  const collectRoots = (root: ParentNode): ParentNode[] => {
    const roots: ParentNode[] = [root];
    const visited = new Set<ParentNode>([root]);
    const queue: ParentNode[] = [root];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      const els = cur.querySelectorAll('*');
      for (let i = 0; i < els.length; i++) {
        const sr = (els[i] as HTMLElement).shadowRoot;
        if (sr && !visited.has(sr)) {
          visited.add(sr);
          roots.push(sr);
          queue.push(sr);
        }
      }
    }
    return roots;
  };

  const allMatches: Element[] = [];
  for (const r of collectRoots(document)) {
    try {
      const found = r.querySelectorAll(params.selector);
      for (let i = 0; i < found.length; i++) {
        if ((found[i].textContent ?? '').trim().length > 0) {
          allMatches.push(found[i]);
        }
      }
    } catch {
      // Ignore invalid selector on a branch
    }
  }

  const selected =
    params.tailItems > 0 && allMatches.length > params.tailItems
      ? allMatches.slice(allMatches.length - params.tailItems)
      : allMatches;

  const fullText = selected
    .map(el => (el.textContent ?? '').trim())
    .filter(Boolean)
    .join('\n\n---\n\n');

  return {
    selector: params.selector,
    matched_count: allMatches.length,
    returned_count: selected.length,
    fullText,
  };
}

export async function chromeScopedExtract(tabId: number, args: ScopedReadArgs): Promise<ScopedReadResult> {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    func: pageScopedExtractRaw,
    args: [
      {
        selector: args.selector,
        tailItems: args.tail_items ?? 0,
      },
    ],
  });
  const raw = results?.[0]?.result as
    | { selector: string; matched_count: number; returned_count: number; fullText: string }
    | undefined;
  if (!raw) {
    throw new Error(`Scoped extraction returned no result for tab ${tabId}`);
  }

  // Compact long URLs BEFORE slicing so position="bottom" never loses prose to giant URL tails
  const compacted = args.include_full_urls ? raw.fullText : compactUrlsInText(raw.fullText, 160);
  const maxChars = Math.max(100, args.max_chars ?? 20_000);
  let startOffset = Math.max(0, args.offset ?? 0);
  let slice = '';
  let remaining = 0;

  if ((args.position ?? 'bottom') === 'bottom') {
    startOffset = Math.max(0, compacted.length - maxChars);
    slice = compacted.slice(startOffset);
    remaining = 0;
  } else {
    slice = compacted.slice(startOffset, startOffset + maxChars);
    remaining = Math.max(0, compacted.length - (startOffset + slice.length));
  }

  return {
    selector: raw.selector,
    matched_count: raw.matched_count,
    returned_count: raw.returned_count,
    content: slice,
    offset: startOffset,
    remaining,
    total_chars: compacted.length,
  };
}
